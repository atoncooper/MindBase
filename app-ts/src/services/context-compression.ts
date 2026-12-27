import { generateText } from "ai";
import { aiTelemetry } from "../llm/tracing.js";
import { config } from "../config/index.js";
import { createGatewayModel } from "../llm/provider.js";
import { createLogger } from "../logger.js";
import type { PromptRegistry } from "../agent/prompts/loader.js";
import type { ChatSessionRepository, MessageRepository } from "../repository/persistence.js";

const log = createLogger("COMPRESS");

/** Split full messages into bounded UTF-8 batches without discarding tails. */
function transcriptBatches(entries: ReadonlyArray<{ label: string; content: string }>, maxBytes: number): string[] {
  const limit = Number.isFinite(maxBytes) ? Math.max(128, Math.floor(maxBytes)) : 12000;
  const batches: string[] = [];
  let batch = "";
  for (const entry of entries) {
    const prefix = `${entry.label}：`;
    const bodyLimit = Math.max(1, limit - Buffer.byteLength(prefix, "utf8"));
    let piece = "", pieceBytes = 0;
    const push = () => {
      const text = prefix + piece;
      if (batch && Buffer.byteLength(batch, "utf8") + 2 + Buffer.byteLength(text, "utf8") > limit) {
        batches.push(batch);
        batch = "";
      }
      batch += (batch ? "\n\n" : "") + text;
      piece = "";
      pieceBytes = 0;
    };
    for (const point of entry.content) {
      const size = Buffer.byteLength(point, "utf8");
      if (piece && pieceBytes + size > bodyLimit) push();
      piece += point;
      pieceBytes += size;
    }
    if (piece || !entry.content) push();
  }
  if (batch) batches.push(batch);
  return batches;
}

/**
 * Context compression service (mirrors Python get_conversation_context + background summarizer):
 * after a turn finishes, if done messages beyond the recent window exceed the threshold,
 * merge [already-summarized → total - recentKeep] into a new rolling summary via one LLM call.
 * Pure business logic — LLM transport is injectable for tests; triggered fire-and-forget by ChatService.
 */
export class ContextCompressionService {
  private readonly inFlight = new Set<string>();

  constructor(
    private readonly sessions: ChatSessionRepository,
    private readonly messages: MessageRepository,
    private readonly prompts: PromptRegistry,
    private readonly summarize: (system: string, prompt: string, maxOutputTokens?: number) => Promise<string> = async (system, prompt, maxOutputTokens) => {
      const result = await generateText({
        model: createGatewayModel("context_compress"),
        system,
        prompt,
        temperature: 0.3,
        ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
        ...aiTelemetry("context.compress"),
        abortSignal: AbortSignal.timeout(30_000),
      });
      if (result.finishReason === "length") throw new Error("context compression output exceeded its model budget");
      return result.text.trim();
    },
    private readonly compressionModelWindow?: () => number | undefined,
  ) {}

  private async summarizeBatches(previous: string, entries: ReadonlyArray<{ label: string; content: string }>): Promise<string> {
    let summary = previous;
    const system = this.prompts.render("chat/compress", {});
    const reported = this.compressionModelWindow?.();
    const fallback = config.context.fallbackWindowTokens || 8192;
    const window = reported && Number.isFinite(reported) && reported >= 1024 ? Math.floor(reported) : fallback;
    const fraction = Number.isFinite(config.context.summaryWindowFraction) ? Math.max(0.05, Math.min(0.4, config.context.summaryWindowFraction)) : 0.2;
    const outputBudget = Math.max(128, Math.floor(window * fraction));
    const overhead = Math.min(1024, Math.floor(window * 0.125));
    const available = window - outputBudget - overhead - Buffer.byteLength(system + previous, "utf8") - 128;
    if (available < 256) throw new Error("context compression input exceeds model window budget");
    const batchBudget = Math.min(config.context.compressionBatchChars || 12000, Math.floor(available * 0.7));
    const batches = transcriptBatches(entries, batchBudget);
    while (batches.length > 0) {
      const transcript = batches.shift()!;
      const prompt = `# 已有摘要\n${summary}\n\n# 新增对话\n${transcript}`;
      if (Buffer.byteLength(system + prompt, "utf8") + outputBudget + overhead > window) {
        const remaining = window - outputBudget - overhead - Buffer.byteLength(system + `# 已有摘要\n${summary}\n\n# 新增对话\n`, "utf8");
        if (remaining < 128) throw new Error("context compression input exceeds model window budget");
        batches.unshift(...transcriptBatches([{ label: "对话片段", content: transcript }], remaining));
        continue;
      }
      const next = (await this.summarize(system, prompt, outputBudget)).trim();
      if (!next) throw new Error("context compression returned an empty summary");
      summary = next;
    }
    return summary;
  }

  /** Fire-and-forget entry point; concurrent runs for the same session are deduplicated. */
  schedule(sessionId: string): void {
    if (this.inFlight.has(sessionId)) return;
    this.inFlight.add(sessionId);
    void this.maybeCompress(sessionId)
      .catch((err) => {
        log.error(`[COMPRESS] session=${sessionId} failed: ${err instanceof Error ? err.message : err}`);
      })
      .finally(() => {
        this.inFlight.delete(sessionId);
      });
  }

  /** Returns the saved summary when compression ran, null when below threshold / nothing to do. */
  async maybeCompress(sessionId: string): Promise<{ summary: string; summarizedCount: number } | null> {
    const { compressThreshold, recentKeep } = config.context;
    // Capture the history version before reading so a clear/truncate/regenerate
    // that lands while the LLM call is in flight rejects this stale summary.
    const expectedVersion = await this.sessions.getHistoryVersion(sessionId);
    const total = await this.messages.countDone(sessionId);
    const prev = await this.sessions.getSummary(sessionId);
    const already = prev?.summarizedCount ?? 0;

    // Compress the slice [already, total - recentKeep). Long messages can
    // trigger compression even when the message-count threshold is not met.
    const target = total - recentKeep;
    if (target <= already) return null;

    const msgs = await this.messages.listDone(sessionId, already, target - already);
    if (msgs.length === 0) return null;
    const charBudget = Number.isFinite(config.context.compressionBatchChars) ? Math.max(512, config.context.compressionBatchChars) : 12000;
    if (msgs.length < compressThreshold && msgs.reduce((sum, m) => sum + m.content.length, 0) < charBudget) return null;

    const previous = prev?.summary ?? "（无）";
    const summary = await this.summarizeBatches(previous, msgs.map((m) => ({ label: m.role === "user" ? "用户" : "助手", content: m.content })));
    const saved = { summary, summarizedCount: target, updatedAt: Date.now() };
    const persisted = await this.sessions.saveSummaryIfVersion(sessionId, saved, expectedVersion, already);
    if (!persisted) {
      log.info(`[COMPRESS] session=${sessionId} discarded stale summary (history version changed)`);
      return null;
    }
    log.info(`[COMPRESS] session=${sessionId} summarized_upto=${target} chars=${summary.length}`);
    return saved;
  }

  /**
   * Per-agent context compression: same rolling-summary flow, but over the agent's own
   * distilled entries (session-scoped, isolated per agentName). After summarizing,
   * raw entries are trimmed so the store stays bounded.
   */
  async maybeCompressAgent(
    sessionId: string,
    agentName: string,
    port: import("../repository/agent-context.js").AgentContextRepository,
  ): Promise<{ summary: string; summarizedCount: number; summarizedSeq: number } | null> {
    const { compressThreshold, recentKeep } = config.context;
    const expectedVersion = await this.sessions.getHistoryVersion(sessionId);
    const total = await port.countEntries(sessionId, agentName);
    const prev = await port.getSummary(sessionId, agentName);
    // Cursor is the only safe offset: summarizedCount is cumulative and stays
    // larger than the retained array after pruning. Legacy summaries without a
    // cursor are rebuilt from the retained entries instead of being extended.
    const cursor = prev?.summarizedSeq ?? 0;
    const legacySummary = prev !== undefined && prev.summarizedSeq === undefined;

    const target = total - recentKeep;
    if (target <= 0) return null;

    const prefix = await port.listEntries(sessionId, agentName, 0, target);
    const entries = prefix.filter((entry) => (entry.seq ?? 0) > cursor);
    const charBudget = Number.isFinite(config.context.compressionBatchChars) ? Math.max(512, config.context.compressionBatchChars) : 12000;
    if (entries.length === 0 || (entries.length < compressThreshold && entries.reduce((sum, entry) => sum + entry.content.length, 0) < charBudget)) return null;

    const previous = prev && !legacySummary ? prev.summary : "（无）";
    const summary = await this.summarizeBatches(previous, entries.map((e) => ({ label: e.role === "user" ? "任务" : "结果", content: e.content })));
    const lastSeq = entries[entries.length - 1].seq ?? cursor + entries.length;
    const saved = {
      summary,
      summarizedCount: (legacySummary ? 0 : (prev?.summarizedCount ?? 0)) + entries.length,
      summarizedSeq: lastSeq,
      historyVersion: expectedVersion,
      sessionId,
      agentName,
      updatedAt: Date.now(),
    };
    // The bucket version is updated by agent appends; a history mutation that
    // only bumped the session version (new turn, cleared history) must also
    // invalidate this in-flight summary before the atomic commit.
    const currentVersion = await this.sessions.getHistoryVersion(sessionId);
    if (currentVersion !== expectedVersion) {
      log.info(`[COMPRESS] agent=${agentName} session=${sessionId} discarded stale summary (history version changed)`);
      return null;
    }
    // Atomic commit: prune only entries with seq <= cursor and reject the write
    // when the cursor/history version moved while the LLM call was running.
    const persisted = await port.commitCompression(sessionId, agentName, {
      summary: saved,
      expectedCursor: cursor,
      expectedHistoryVersion: expectedVersion,
    });
    if (!persisted) {
      log.info(`[COMPRESS] agent=${agentName} session=${sessionId} discarded stale summary (cursor/history changed)`);
      return null;
    }
    log.info(`[COMPRESS] agent=${agentName} session=${sessionId} summarized_seq=${lastSeq} count=${entries.length} chars=${summary.length}`);
    return { summary, summarizedCount: saved.summarizedCount, summarizedSeq: lastSeq };
  }

  /** Fire-and-forget per-agent compression; dedupe key = session:agent. */
  scheduleAgent(sessionId: string, agentName: string, port: import("../repository/agent-context.js").AgentContextRepository): void {
    const key = `${sessionId}:${agentName}`;
    if (this.inFlight.has(key)) return;
    this.inFlight.add(key);
    void this.maybeCompressAgent(sessionId, agentName, port)
      .catch((err) => {
        log.error(`[COMPRESS] agent=${agentName} session=${sessionId} failed: ${err instanceof Error ? err.message : err}`);
      })
      .finally(() => {
        this.inFlight.delete(key);
      });
  }
}
