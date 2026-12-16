import { generateText } from "ai";
import { aiTelemetry } from "../llm/tracing.js";
import { config } from "../config/index.js";
import { createGatewayModel } from "../llm/provider.js";
import { createLogger } from "../logger.js";
import type { PromptRegistry } from "../agent/prompts/loader.js";
import type { ChatSessionRepository, MessageRepository } from "../repository/persistence.js";

const log = createLogger("COMPRESS");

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
    private readonly summarize: (system: string, prompt: string) => Promise<string> = async (system, prompt) => {
      const result = await generateText({
        model: createGatewayModel("context_compress"),
        system,
        prompt,
        temperature: 0.3,
        ...aiTelemetry("context.compress"),
        abortSignal: AbortSignal.timeout(30_000),
      });
      return result.text.trim();
    },
  ) {}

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

    // compress the slice [already, total - recentKeep); require enough new material
    const target = total - recentKeep;
    if (target - already < compressThreshold) return null;

    const msgs = await this.messages.listDone(sessionId, already, target - already);
    if (msgs.length === 0) return null;

    const transcript = msgs
      .map((m) => `${m.role === "user" ? "用户" : "助手"}：${m.content.slice(0, 2000)}`)
      .join("\n\n");
    const previous = prev?.summary ?? "（无）";
    const prompt = `# 已有摘要\n${previous}\n\n# 新增对话\n${transcript}`;

    const summary = await this.summarize(this.prompts.render("chat/compress", {}), prompt);
    const saved = { summary, summarizedCount: target, updatedAt: Date.now() };
    const persisted = await this.sessions.saveSummaryIfVersion(sessionId, saved, expectedVersion);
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
    if (entries.length < compressThreshold) return null;

    const transcript = entries
      .map((e) => `${e.role === "user" ? "任务" : "结果"}：${e.content.slice(0, 2000)}`)
      .join("\n\n");
    const previous = prev && !legacySummary ? prev.summary : "（无）";
    const prompt = `# 已有摘要\n${previous}\n\n# 新增对话\n${transcript}`;

    const summary = await this.summarize(this.prompts.render("chat/compress", {}), prompt);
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
