import { randomUUID } from "node:crypto";
import type { AgentHarness } from "../harness/app.js";
import {
  SessionOwnershipError,
  type ChatSession,
  type ChatSessionRepository,
  type ChatMessage,
  type MessageRepository,
  type StoredChatImage,
} from "../repository/persistence.js";
import type { ChatImageStorage } from "../repository/chat-images.js";
import type { SseFrame } from "../transport/sse.js";
import type { Artifact, SearchScope, Source } from "../context/types.js";
import { capArtifacts } from "../artifacts/interactive.js";
import type { ContextCompressionService } from "./context-compression.js";
import {
  AdmissionTicket,
  QueueFullError,
  QueueTimeoutError,
  WeightedAdmissionQueue,
  getAdmissionQueue,
} from "./admission.js";
import { resolveTier } from "../utils/membership.js";
import { config } from "../config/index.js";
import { createLogger } from "../logger.js";
import { estimateTokens, isExternalModel, modelQuotaRate, priceFor, type QuotaGate, type QuotaService } from "./quota.js";
import { createStreamIdleWatchdog } from "./stream-idle.js";
import { costMicroYuan, type UsageLedgerRepository } from "../repository/usage-ledger.js";
import { today } from "../utils/datetime.js";
import { historyLimitFor, noteTurnLevel } from "../utils/degrade.js";
import type { PromptRegistry } from "../agent/prompts/loader.js";
import { buildBoardSystemSection, type BoardContextParams } from "./board-context.js";
import type { TempWorkspaceManager } from "../context/temp-workspace.js";
import { getRequestContext } from "../context/request-context.js";
import { createGatewayModel } from "../llm/provider.js";
import type { LanguageModel } from "ai";
import type { ChatHistoryInvalidator } from "./derived-context.js";

/**
 * Endpoint-level orchestration (mirrors Python services/chat/orchestrator.py):
 * begin_turn → weighted admission (scheduling.*) → harness.dispatchStream →
 * finalize/fail_turn. Frame passthrough + accumulating assistant message
 * content and persisting it. Also owns: reset handling (retry), usage capture,
 * title scheduling, scope inheritance.
 */
export interface AskStreamRequest {
  query: string;
  uid?: string;
  sessionId?: string;
  agentName?: string;
  scope?: SearchScope;
  historyLimit?: number;
  /** attached images (data URLs, vision-gated at the HTTP layer) */
  images?: string[];
  /** hashed client IP for anonymous (chat_anon) metering; absent = unattributable */
  clientKey?: string;
  /** user-selected installed skills forced into the system prompt */
  skillIds?: string[];
  /** chat-dialog selected Coding Plan model id; resolved once per turn (mutually exclusive with chatModel). */
  model?: string;
  /**
   * chat-dialog selected model id from the general chat catalog (config/model.json;
   * GET /chat/models). Already validated by the HTTP layer against that catalog.
   * The UI enforces mutual exclusivity with the Coding Plan pick. When present
   * it takes precedence; absent = service default (config.llm.model) via the
   * agent's own provider.
   */
  chatModel?: string;
  /**
   * Board (mindmap/whiteboard) chat context parsed at the HTTP layer: the user
   * asked from inside a board node. Rendered into the agent's system prompt as a
   * controlled section (never into tool args / identity).
   */
  board?: BoardContextParams;
  /**
   * Academic project parsed at the HTTP layer: the user asked from inside a
   * research-workbench project. Resolved against the caller's projects and
   * rendered into the system prompt as a controlled section.
   */
  academicProjectId?: string;
  /** Composer reasoning effort (continuous 0–100); forwarded to the provider. */
  reasoningEffort?: number;
  /** Regenerate: the previous turn's user msg id (excluded from model history). */
  regenerateFromMsgId?: string;
  /** Aborts generation + in-flight tools; the assistant message is finalized. */
  signal?: AbortSignal;
  /** Human-readable abort cause used when finalizing (default: client disconnect). */
  abortReason?: string;
  /** Boundary callback: ChatTurnManager persists the message ids so a crashed
   * runner can finalize the pending assistant message during stale recovery. */
  onTurnStarted?: (userMessageId: string, assistantMessageId: string) => void;
  /**
   * Step-boundary checkpoint callback, forwarded verbatim to the agent loop
   * through harness.dispatchStream. The ReAct loop calls it after each completed
   * step with a JSON-safe snapshot of its model messages
   * ({ messages, stepIndex, savedAt }); ChatTurnManager stores the latest value
   * on the durable turn.
   *
   * Purpose: let a provider disconnect retry resume from the last completed
   * step, and (future) let a fresh process resume the turn. In this phase a
   * process restart is still finalized by the stale-turn reaper — the snapshot
   * is recorded, not replayed. The service treats it as opaque.
   */
  onCheckpoint?: (checkpoint: { messages: unknown[]; stepIndex: number; savedAt: number }) => void;
}

const log = createLogger("CHAT");

/** Error carrying the HTTP status the route should answer with (404 avoids leaking session existence). */
export class ChatAccessError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "ChatAccessError";
  }
}

/** How the effective retrieval scope of a turn was chosen. */
export type ScopeSource = "explicit" | "inherited" | "all";

export interface ResolvedChatScope {
  scope: SearchScope;
  source: ScopeSource;
}

/**
 * Resolve a turn's retrieval scope.
 * - explicit file selection: { uploadUuids: [...] } always wins;
 * - explicit all-cloud request: { inherit: false } with no uploadUuids disables inheritance;
 * - otherwise inherit the files cited by the most recent assistant answer (if any),
 *   falling back to all cloud files when history has no file citations.
 */
export function resolveChatScope(
  requested: SearchScope | undefined,
  history: ChatMessage[],
): ResolvedChatScope {
  const files = requested?.uploadUuids?.filter((u) => typeof u === "string" && u.trim().length > 0) ?? [];
  if (files.length > 0) return { scope: { uploadUuids: files }, source: "explicit" };
  if (requested?.inherit === false) return { scope: {}, source: "all" };
  const inherited = inheritScopeFromHistory(history);
  if (!scopeIsEmpty(inherited)) return { scope: inherited, source: "inherited" };
  return { scope: {}, source: "all" };
}

/**
 * Scope inheritance: with no explicit scope, reuse the cloud files from the most
 * recent assistant message's sources — "keep asking about the same document" keeps
 * working across turns (uid scoping is applied separately, so this only narrows).
 */
export function inheritScopeFromHistory(history: ChatMessage[]): SearchScope {
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i];
    if (m.role !== "assistant" || !m.sources?.length) continue;
    const uploadUuids = [
      ...new Set(m.sources.map((s) => s.uploadUuid).filter((u): u is string => Boolean(u))),
    ];
    if (uploadUuids.length > 0) return { uploadUuids };
  }
  return {};
}

function scopeIsEmpty(scope: SearchScope | undefined): boolean {
  return !scope || !scope.uploadUuids?.length;
}

/** Compact token display: 1234 -> 1234, 12345678 -> 1235 万. */
function formatQuotaTokens(tokens: number): string {
  if (tokens >= 10_000) {
    const wan = tokens / 10_000;
    return (wan >= 100 ? Math.round(wan) : Math.round(wan * 10) / 10) + " 万";
  }
  return String(Math.max(0, Math.round(tokens)));
}

function quotaWindowLabel(window: QuotaGate["window"]): string {
  if (window === "five_hour") return "5 小时滚动";
  if (window === "month") return "本月";
  return "今日";
}

/**
 * QUOTA_EXCEEDED / COST_GUARD SSE error frame: the frontend renders an upgrade
 * card off code + detail (window / used / limit / resetAt / upgradeSku).
 * All AI quotas are measured in normalized tokens, not message counts.
 */
function quotaErrorFrame(gate: QuotaGate): SseFrame {
  const costGuard = gate.verdict === "cost_guard";
  const windowLabel = quotaWindowLabel(gate.window);
  return {
    type: "error",
    code: costGuard ? "COST_GUARD" : "QUOTA_EXCEEDED",
    message: costGuard
      ? "今日 AI 使用成本已达上限，明日 0 点自动恢复"
      : gate.tier === "free" && gate.kind === "chat_anon"
        ? "未登录体验 Credits 额度已用完，登录解锁更多额度"
        : windowLabel + " Credits 额度已用完（" + formatQuotaTokens(gate.used) + " / " + formatQuotaTokens(gate.limit) + "），窗口重置后恢复",
    detail: {
      kind: gate.kind,
      window: gate.window,
      unit: "credit",
      used: gate.used,
      limit: gate.limit,
      resetAt: gate.resetAt,
      tier: gate.tier,
      upgradeSku: gate.tier === "free" ? "VIP_MONTHLY" : gate.tier === "vip" ? "SVIP_MONTHLY" : "PROMAX_MONTHLY",
    },
  };
}

export class ChatService {
  constructor(
    private readonly harness: AgentHarness,
    private readonly sessions: ChatSessionRepository,
    private readonly messages: MessageRepository,
    private readonly compression?: ContextCompressionService,
    /** fire-and-forget title generation for the session's first turn */
    private readonly titleGen?: (sessionId: string, firstQuery: string) => void,
    /** turn-level admission queue; undefined → process singleton, null → disabled */
    private readonly admission?: WeightedAdmissionQueue | null,
    /** durable image attachments (MinIO); undefined → inline data URLs (legacy) */
    private readonly chatImages?: ChatImageStorage,
    /** member usage quota; undefined/null → quota disabled */
    private readonly quota?: QuotaService | null,
    /** usage ledger; absent → cost accounting disabled */
    private readonly ledger?: UsageLedgerRepository | null,
    /** prompt registry for turn-level system directives (board context); absent → no injection */
    private readonly prompts?: PromptRegistry,
    /** renders the academic-project section for a turn; absent/unknown → no injection */
    private readonly academicContextSection?: (
      uid: string | undefined,
      projectId: string,
    ) => Promise<string | undefined>,
    /** resolve the turn's Coding Plan model once (explicit pick or plan default); all agents share it */
    private readonly resolveModel?: (input: {
      uid?: string;
      model?: string;
      sessionId?: string;
    }) => Promise<{ model: LanguageModel; modelId: string } | undefined>,
    /**
     * Turn-scoped scratch files (app-ts/README.md). Only disposeRequest is
     * needed here: the program deletes the turn's directory when the whole
     * harness turn ends — tools/models have no delete path at all.
     */
    private readonly tempWorkspaces?: Pick<TempWorkspaceManager, "disposeRequest">,
    /** derived-state invalidation (conversation summary, agent contexts, manual summaries) */
    private readonly history?: ChatHistoryInvalidator,
  ) {}

  /**
   * Ownership guard for HTTP entry points: absent sessions are allowed (the
   * turn creates them), existing sessions owned by another user are rejected
   * with 404 so existence is not leaked.
   */
  async assertSessionAccess(
    sessionId: string,
    uid: string | undefined,
    opts: { requireExisting?: boolean } = {},
  ): Promise<ChatSession | undefined> {
    let session: ChatSession | undefined;
    try {
      session = await this.sessions.assertOwnedOrAbsent(sessionId, uid);
    } catch (err) {
      if (err instanceof SessionOwnershipError) throw new ChatAccessError(404, "会话不存在");
      throw err;
    }
    if (opts.requireExisting && !session) throw new ChatAccessError(404, "会话不存在");
    return session;
  }

  /**
   * Validate a turn before any durable/persistent side effect: session ownership
   * plus, for regeneration, that the anchor is a user message of this session.
   */
  async assertTurnAccess(
    sessionId: string,
    uid: string | undefined,
    regenerateFromMsgId?: string,
  ): Promise<void> {
    await this.assertSessionAccess(sessionId, uid);
    if (!regenerateFromMsgId) return;
    const anchor = await this.messages.getMessage(regenerateFromMsgId);
    if (!anchor || anchor.sessionId !== sessionId) throw new ChatAccessError(404, "消息不存在");
    if (anchor.role !== "user") throw new ChatAccessError(400, "只能从用户消息重新生成");
  }

  private get admissionQueue(): WeightedAdmissionQueue | null {
    return this.admission === undefined ? getAdmissionQueue() : this.admission;
  }

  async *askStream(req: AskStreamRequest): AsyncGenerator<SseFrame> {
    const sessionId = req.sessionId ?? randomUUID();
    const requestContext = getRequestContext();
    if (requestContext && !requestContext.sessionId) requestContext.sessionId = sessionId;
    // Ownership + regenerate-anchor validation happens before quota, admission
    // or persistence so a foreign session id can never create rows or turn state.
    await this.assertTurnAccess(sessionId, req.uid, req.regenerateFromMsgId);
    // Captured at the turn boundary: scratch files created by tools during this
    // turn are removed in the finally below, once the whole harness turn is over
    // (normal done / error / client disconnect / deadline all unwind through it).
    const tempRequestId = getRequestContext()?.requestId;
    // ---- quota gate: first in line — no persistence, no
    // admission slot, no harness dispatch. gate=null → quota disabled or the
    // request is unattributable (no uid && no clientKey).
    const gate = this.quota
      ? await this.quota.beginChatTurn(req.uid, req.clientKey).catch((err: unknown) => {
          log.warn(`[CHAT] quota gate error (fail-open): ${err instanceof Error ? err.message : err}`);
          return null;
        })
      : null;
    if (gate && gate.verdict !== "allow") {
      log.warn(`[CHAT] quota ${gate.verdict} kind=${gate.kind} uid=${req.uid ?? "-"} used=${gate.used}/${gate.limit}`);
      yield quotaErrorFrame(gate);
      yield { type: "done" };
      return;
    }
    // 降级阶梯登记：工具层（检索条数）与主循环（输出预算）按 uid 读取本轮级别
    if (req.uid) noteTurnLevel(req.uid, gate?.level ?? "L0");
    if (gate && req.images?.length) {
      // attachments check BEFORE storage: over budget → reject before any write
      const imagesOk = await this.quota!
        .canConsume(req.uid, req.clientKey, "chat_images", req.images.length)
        .catch((err: unknown) => {
          log.warn(`[CHAT] image quota check failed (fail-open): ${err instanceof Error ? err.message : err}`);
          return true;
        });
      if (!imagesOk) {
        log.warn(`[CHAT] image quota exceeded uid=${req.uid ?? "-"} n=${req.images.length}`);
        yield {
          type: "error",
          code: "QUOTA_EXCEEDED",
          message: "AI Credits 额度不足以处理这些图片，窗口重置后恢复",
          detail: {
            kind: "chat_images",
            window: gate.window,
            unit: "credit",
            resetAt: gate.resetAt,
            tier: gate.tier,
            upgradeSku: gate.tier === "free" ? "VIP_MONTHLY" : gate.tier === "vip" ? "SVIP_MONTHLY" : "PROMAX_MONTHLY",
          },
        };
        yield { type: "done" };
        return;
      }
    }
    const session = await this.sessions.getOrCreate(sessionId, req.uid);
    const stored = req.images?.length ? await this.storeImages(session.id, req.images) : undefined;
    const { userMsg, assistantMsg } = await this.messages.beginTurn(
      session.id,
      req.query,
      stored?.inlineImages,
      stored?.refs,
    );
    if (requestContext) requestContext.assistantMessageId = assistantMsg.id;
    req.onTurnStarted?.(userMsg.id, assistantMsg.id);
    // Every new turn advances the history version so compression runs started
    // against older history fail their conditional write.
    let historyVersion = 0;
    try {
      historyVersion = await this.sessions.bumpHistoryVersion(session.id);
    } catch (err) {
      log.warn(`[CHAT] history version bump failed session=${sessionId}: ${err instanceof Error ? err.message : err}`);
    }

    const historyLimit = req.historyLimit ?? historyLimitFor(config.context.recentKeep, gate?.level ?? "L0");
    // Build context strictly before the current/anchored turn. Regeneration must
    // not rely on the "most recent N" window: an anchor older than that window
    // still sees only its own prefix, never the answer being replaced or later turns.
    let rawHistory: ChatMessage[] | undefined;
    if (req.regenerateFromMsgId) {
      rawHistory = await this.messages.recentMessagesBefore(session.id, req.regenerateFromMsgId, historyLimit);
      if (rawHistory === undefined) {
        // Anchor disappeared between validation and turn start: drop the new rows
        // and reject instead of silently regenerating against the whole history.
        await this.messages.truncateFrom(session.id, userMsg.id).catch(() => undefined);
        throw new ChatAccessError(404, "消息不存在");
      }
    } else {
      rawHistory = await this.messages.recentMessagesBefore(session.id, userMsg.id, historyLimit);
      if (rawHistory === undefined) {
        rawHistory = await this.messages.recentMessages(session.id, historyLimit);
        rawHistory = rawHistory.filter((m) => m.id !== userMsg.id && m.id !== assistantMsg.id);
      }
    }
    const history = await this.hydrateHistoryImages(rawHistory);
    const resolvedScope = resolveChatScope(req.scope, history);
    const effectiveScope = resolvedScope.scope;
    const isRegenerate = Boolean(req.regenerateFromMsgId);
    if (resolvedScope.source === "inherited") {
      log.info(`[CHAT] scope inherited from previous sources session=${sessionId}`);
    }

    let fullContent = "";
    let finalSources: Source[] = [];
    // Artifacts are streamed to the client today; collecting them here makes the
    // cards survive a history reload (bounded per turn by capArtifacts).
    let finalArtifacts: Artifact[] = [];
    let usage: { inputTokens?: number; outputTokens?: number; totalTokens?: number } | undefined;
    let hadError = false;

    // Finalization must happen on every path, including client disconnect: when
    // the SSE consumer goes away the generator's `return` skips the code after
    // the loop, so the `finally` below still closes the message out.
    let finalized = false;
    let finalizedOk = false;
    const finalizeAssistantTurn = async (patch: {
      sources?: Source[];
      artifacts?: Artifact[];
      usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number };
      status: "done" | "failed";
      error?: string;
    }): Promise<boolean> => {
      if (finalized) return finalizedOk;
      finalized = true;
      try {
        await this.messages.finalizeTurn(assistantMsg.id, patch);
        finalizedOk = true;
      } catch (err) {
        log.warn(`[CHAT] finalize failed session=${sessionId}: ${err instanceof Error ? err.message : err}`);
      }
      return finalizedOk;
    };

    // Academic project: an explicit per-turn id wins (research workbench entry),
    // otherwise fall back to the project the session was created with — that is
    // what keeps "在对话中继续" working after the session is reopened from history.
    const academicProjectId = req.academicProjectId ?? session.academicProjectId;
    if (!req.academicProjectId && academicProjectId) {
      log.info(`[CHAT] academic project inherited from session session=${sessionId} project=${academicProjectId}`);
    }

    // Turn-level context directives (board node / academic project) ride on
    // extraSystem; the agent's own prompt and red lines stay authoritative.
    const extraSystem = await this.buildExtraSystem(req.board, req.uid, academicProjectId);

    const admission = this.admissionQueue;
    let ticket: AdmissionTicket | null = null;

    // Whole-turn cancellation: the same controller carries client disconnect and
    // the turn deadline. A stalled LLM stream therefore cannot keep the turn (and
    // its session lock) alive forever; the two causes are tracked separately so a
    // deadline surfaces an error frame while a disconnect stays silent.
    const turnAbort = new AbortController();
    const onClientAbort = () => turnAbort.abort();
    if (req.signal) {
      if (req.signal.aborted) turnAbort.abort();
      else req.signal.addEventListener("abort", onClientAbort, { once: true });
    }
    // Effective model id of this turn for quota/ledger bookkeeping (prices lookup):
    // explicit chat-catalog pick > Coding Plan pick > service default (the UI
    // sends at most one of the two). Undefined until resolved below; falls back
    // to config.llm.model.
    let turnModelId: string | undefined;
    // Coding Plan turns are paid by the user's third-party plan: they still
    // record usage, but consume no platform token quota.
    let externalBilling = false;
    let deadlineHit = false;
    // Idle-stream abort: no frames for config.agent.streamIdleTimeoutMs with no
    // tool in flight (a stalled gateway must surface an error, not spin forever).
    let idleTimeoutHit = false;
    let idleWatchdog: ReturnType<typeof createStreamIdleWatchdog> | null = null;
    const turnTimer = setTimeout(() => {
      deadlineHit = true;
      turnAbort.abort();
    }, config.agent.turnTimeoutMs);

    try {
      if (admission) {
        // weighted admission: under the cap this is a no-op; at capacity the
        // turn queues (queue progress frames) or throws (full/timeout)
        ticket = yield* this.admitTurn(admission, sessionId, req.uid);
      }

      let resolvedModel: LanguageModel | undefined;
      // Per-turn model resolution. Exactly ONE LanguageModel may reach the harness
      // (`model` there is a LanguageModel, not an id — a string would be treated as
      // a model object). Precedence: explicit chat-catalog pick (config/model.json)
      // > Coding Plan (explicit pick, else the user's plan default) > service
      // default (no model passed; the agent's own gateway provider uses
      // config.llm.model). A configured plan therefore wins over the platform
      // default; a missing/非-VIP/quota-exhausted plan falls back to the gateway.
      if (req.chatModel) {
        resolvedModel = createGatewayModel("chat", { model: req.chatModel, uid: req.uid });
        turnModelId = req.chatModel;
      } else if (this.resolveModel) {
        try {
          const resolved = await this.resolveModel({
            uid: req.uid,
            ...(req.model ? { model: req.model } : {}),
            // stable per-conversation id for OpenCode's x-opencode-session
            sessionId: session.id,
          });
          if (resolved) {
            resolvedModel = resolved.model;
            turnModelId = resolved.modelId;
            externalBilling = true;
          }
        } catch (err) {
          log.warn("[CHAT] resolve coding plan model failed, fallback gateway: " + (err instanceof Error ? err.message : String(err)));
        }
      }

      // Watchdog covers the generation phase (after model resolution): every
      // frame resets it, tool execution (step start→done) is exempt.
      idleWatchdog = createStreamIdleWatchdog({
        timeoutMs: config.agent.streamIdleTimeoutMs,
        onIdle: () => {
          if (turnAbort.signal.aborted) return;
          idleTimeoutHit = true;
          log.warn(
            `[CHAT] stream idle timeout session=${sessionId} uid=${req.uid ?? "-"} model=${turnModelId ?? config.llm.model} idle_ms=${config.agent.streamIdleTimeoutMs} — aborting stalled turn`,
          );
          turnAbort.abort();
        },
      });

      // The checkpoint callback rides on the dispatch input: the ReAct loop emits
      // one snapshot per completed step and ChatTurnManager persists it on the
      // durable turn (provider retry / future process-restart resume).
      // Announce the effective scope when it is narrower than "all cloud files"
      // (explicit files or history inheritance) or the caller explicitly chose
      // all files. Plain turns stay byte-compatible with the old frame sequence.
      if (resolvedScope.source !== "all" || req.scope?.inherit === false) {
        yield {
          type: "scope",
          scope: { uploadUuids: effectiveScope.uploadUuids ?? [], source: resolvedScope.source },
        };
      }
      for await (const frame of this.harness.dispatchStream({
        sessionId: session.id,
        query: req.query,
        uid: req.uid,
        scope: effectiveScope,
        // Regeneration runs against the pre-anchor branch only: derived context
        // (conversation/agent summaries) from the old branch must not leak in,
        // and new agent-context entries for the branch are not persisted.
        suppressDerivedContext: isRegenerate,
        historyVersion,
        history: history.map((m) => ({
          role: m.role,
          content: m.content,
          ...(m.images?.length ? { images: m.images } : {}),
        })),
        agentName: req.agentName,
        skillIds: req.skillIds,
        // Only the resolved LanguageModel goes down; passing the raw id string as
        // `model` used to overwrite this and hand react.ts a non-model value.
        ...(resolvedModel ? { model: resolvedModel } : {}),
        ...(extraSystem ? { extraSystem } : {}),
        ...(academicProjectId ? { academicProjectId } : {}),
        ...(req.reasoningEffort !== undefined ? { reasoningEffort: req.reasoningEffort } : {}),
        signal: turnAbort.signal,
        ...(req.onCheckpoint ? { onCheckpoint: req.onCheckpoint } : {}),
      })) {
        if (turnAbort.signal.aborted) break;
        idleWatchdog?.note(frame);
        if (frame.type === "chunk") {
          fullContent += frame.content;
          await this.messages.appendChunk(assistantMsg.id, frame.content);
        } else if (frame.type === "sources") {
          finalSources = frame.sources;
        } else if (frame.type === "artifact") {
          finalArtifacts = capArtifacts([...finalArtifacts, ...frame.artifacts]);
        } else if (frame.type === "error") {
          hadError = true;
        } else if (frame.type === "reset") {
          // retried attempt streams fresh: clear accumulated content on both sides.
          // The frame itself is forwarded once by the unconditional yield below.
          fullContent = "";
          await this.messages.resetContent(assistantMsg.id);
        } else if (frame.type === "usage") {
          // Still captured here for persistence + quota/ledger accounting, but the
          // frame is no longer swallowed: it is forwarded to the client as an
          // additive SSE frame (`usage`) right before `done` so the UI can show
          // this turn's real token consumption live.
          usage = frame.usage;
        }
        yield frame;
      }
      idleWatchdog?.dispose();
      idleWatchdog = null;
      const aborted = turnAbort.signal.aborted;
      // Drop a failed turn when it produced nothing (no empty bubbles on reload),
      // and always drop it for regenerate (the previous turn stays authoritative).
      // A user stop with partial output / a partial failed answer is kept.
      const dropFailedTurn =
        (hadError || (aborted && (deadlineHit || idleTimeoutHit))) &&
        (isRegenerate || !fullContent.trim());
      if (dropFailedTurn) {
        try {
          await this.messages.truncateFrom(session.id, userMsg.id);
          if (!isRegenerate) {
            // The dropped attempt may have appended sub-agent context entries;
            // clear those while keeping summaries of the earlier committed turns.
            await this.history?.invalidate(session.id, "agents");
          }
        } catch (err) {
          log.warn(`[CHAT] failed-turn cleanup failed session=${sessionId}: ${err instanceof Error ? err.message : err}`);
        }
      }
      const finalizedNewTurn = await finalizeAssistantTurn({
        sources: finalSources,
        ...(finalArtifacts.length > 0 ? { artifacts: finalArtifacts } : {}),
        usage,
        status: aborted || hadError ? "failed" : "done",
        ...(aborted
          ? {
              error: idleTimeoutHit
                ? "长时间无输出，已中止"
                : deadlineHit
                  ? "本轮处理超时，已中止"
                  : req.abortReason ?? "连接已断开，生成已取消",
            }
          : {}),
      });
      if (!aborted && !hadError && req.regenerateFromMsgId) {
        if (finalizedNewTurn) {
          // Success: the new turn is durable, so drop the replaced turn (and any
          // later turns) and invalidate derived state from the old branch. The
          // old rows are removed only after the new answer was persisted.
          try {
            await this.history?.invalidate(session.id);
          } catch (err) {
            log.warn(`[CHAT] regenerate derived-state invalidation failed session=${sessionId}: ${err instanceof Error ? err.message : err}`);
          }
          try {
            await this.messages.deleteRange(session.id, req.regenerateFromMsgId, userMsg.id);
          } catch (err) {
            log.warn(`[CHAT] regenerate cleanup failed session=${sessionId}: ${err instanceof Error ? err.message : err}`);
          }
        } else {
          // Persisting the new answer failed: keep the old branch authoritative
          // and drop the provisional turn instead of losing the previous answer.
          try {
            await this.messages.truncateFrom(session.id, userMsg.id);
          } catch (err) {
            log.warn(`[CHAT] regenerate rollback failed session=${sessionId}: ${err instanceof Error ? err.message : err}`);
          }
        }
      }
      if (aborted) {
        if (idleTimeoutHit) {
          yield {
            type: "error",
            message: `长时间无输出（超过 ${Math.round(config.agent.streamIdleTimeoutMs / 1000)} 秒），已中止本轮生成。请重试。`,
          };
        } else if (deadlineHit) {
          yield { type: "error", message: "本轮处理超时，已中止。请重试，或把任务拆小后分步提问。" };
        }
        // disconnect: the consumer is gone; deadline: the error frame above is the answer
        yield { type: "done" };
        return;
      }
      // Bookkeeping uses the model that actually ran, not the service default:
      // a catalog/Coding-Plan pick must show up in quota cost + ai_usage_daily.
      // Price fallback: an unpriced model is billed at the default model's price
      // (never undefined → cost stays 0 only when the default is unpriced too).
      const billedModel = turnModelId ?? config.llm.model;
      // External = user's Coding Plan (resolver hit) or an explicitly listed
      // external model: usage is recorded, but platform cost/quota are zero.
      const external = externalBilling || isExternalModel(billedModel);
      const prices = external ? undefined : priceFor(billedModel);
      // Providers occasionally omit usage; estimate from the visible prompt +
      // answer so the token window still moves (never silently free).
      let billableUsage = usage;
      let usageSource: "reported" | "estimated" = "reported";
      if (!billableUsage || (!billableUsage.inputTokens && !billableUsage.outputTokens && !billableUsage.totalTokens)) {
        usageSource = "estimated";
        const promptText = [req.query, ...history.map((m) => m.content)].join("\n");
        billableUsage = {
          // Image tokens are normally included in provider usage; add a raw
          // per-image estimate only for the missing-usage fallback.
          inputTokens: estimateTokens(promptText) + (req.images?.length ?? 0) * 1500,
          outputTokens: estimateTokens(fullContent),
        };
        log.info(
          "[CHAT] usage missing, estimated session=" + sessionId +
            " in=" + billableUsage.inputTokens + " out=" + billableUsage.outputTokens,
        );
      }
      if (billableUsage.totalTokens || billableUsage.outputTokens || billableUsage.inputTokens) {
        log.info(
          "[CHAT] turn usage session=" + sessionId + " model=" + billedModel +
            " in=" + (billableUsage.inputTokens ?? "?") +
            " out=" + (billableUsage.outputTokens ?? "?") +
            " total=" + (billableUsage.totalTokens ?? "?"),
        );
      }
      // consume-on-success — normalized token windows + day cost + ledger row.
      // Failed/retried turns never consume (they short-circuit above via hadError).
      // Platform turns charge the shared token windows; Coding Plan (external) turns
      // are paid by the user's own plan, so they only feed the dedicated external
      // counters (same actual-or-estimated usage) and never move platform quota/cost.
      let calculatedCredits: number | null = external ? 0 : null;
      if (this.quota && !hadError) {
        if (external) {
          await this.quota
            .recordExternalTurn(req.uid, req.clientKey, billableUsage, billedModel, "coding_plan")
            .catch((err: unknown) => {
              log.warn("[CHAT] external token accounting failed (ignored): " + (err instanceof Error ? err.message : err));
            });
        } else {
          const result = await this.quota.completeChatTurn(req.uid, req.clientKey, billableUsage, billedModel).catch((err: unknown) => {
            log.warn("[CHAT] quota consume failed (ignored): " + (err instanceof Error ? err.message : err));
            return null;
          });
          calculatedCredits = gate && !gate.storeUnavailable ? result : null;
        }
      }
      if (this.ledger && !hadError) {
        if (req.uid && this.ledger.recordDetail) {
          const rate = external ? { inputWeight: 0, outputWeight: 0 } : modelQuotaRate(billedModel);
          await Promise.race([this.ledger.recordDetail({
            id: assistantMsg.id, uid: req.uid, day: today(), timestamp: Date.now(),
            purpose: external ? "chat_coding_plan" : "chat", model: billedModel,
            inputTokens: billableUsage.inputTokens ?? 0, outputTokens: billableUsage.outputTokens ?? 0,
            totalTokens: billableUsage.totalTokens ?? ((billableUsage.inputTokens ?? 0) + (billableUsage.outputTokens ?? 0)),
            tokensBreakdownAvailable: billableUsage.inputTokens !== undefined && billableUsage.outputTokens !== undefined,
            credits: calculatedCredits, ...rate, usageSource,
            billingSource: external ? "coding_plan" : "platform",
          }).catch((err: unknown) => log.warn("[CHAT] usage detail write failed: " + (err instanceof Error ? err.message : err))),
            new Promise<void>((resolve) => setTimeout(resolve, 1500)),
          ]);
        }
        void this.ledger
          .recordTurn({
            day: today(),
            uid: req.uid ?? "0",
            // External (Coding Plan) rows stay in the ledger with cost 0; a distinct
            // purpose keeps user-paid tokens out of platform chat burn-down analytics.
            purpose: external ? "chat_coding_plan" : "chat",
            model: billedModel,
            inputTokens: billableUsage.inputTokens ?? 0,
            outputTokens: billableUsage.outputTokens ?? 0,
            costMicroYuan: costMicroYuan(billableUsage.inputTokens ?? 0, billableUsage.outputTokens ?? 0, prices),
          })
          .catch((err: unknown) => log.warn("[CHAT] usage ledger write failed: " + (err instanceof Error ? err.message : err)));
      }
      await this.sessions.touch(session.id);
      if (!hadError) {
        this.compression?.schedule(session.id);
        // first turn of a session → generate the title in the background
        if (!session.title) this.titleGen?.(session.id, req.query);
      }
    } catch (err) {
      await finalizeAssistantTurn({ status: "failed" });
      if (req.regenerateFromMsgId) {
        // A thrown failure must leave the pre-anchor branch untouched: drop the
        // provisional regeneration turn; its derived context was suppressed, so
        // the old summaries/agent contexts remain valid.
        try {
          await this.messages.truncateFrom(session.id, userMsg.id);
        } catch (cleanupErr) {
          log.warn(
            `[CHAT] regenerate failure cleanup failed session=${sessionId}: ${cleanupErr instanceof Error ? cleanupErr.message : cleanupErr}`,
          );
        }
      }
      if (err instanceof QueueFullError) {
        // fail fast on an overloaded system — never entered the queue
        log.warn(`[CHAT] admission queue full session=${sessionId} uid=${req.uid ?? "-"}`);
        yield { type: "error", message: "当前使用人数较多，请稍后重试" };
        yield { type: "done" };
        return;
      }
      if (err instanceof QueueTimeoutError) {
        log.warn(`[CHAT] admission queue timeout session=${sessionId} uid=${req.uid ?? "-"} waited=${err.waitedMs}ms`);
        yield { type: "error", message: "当前使用人数较多，排队超时，请稍后重试" };
        yield { type: "done" };
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      log.error(`[CHAT] turn failed session=${sessionId}: ${message}`);
      yield { type: "error", message };
      yield { type: "done" };
    } finally {
      clearTimeout(turnTimer);
      idleWatchdog?.dispose();
      idleWatchdog = null;
      if (req.signal) req.signal.removeEventListener("abort", onClientAbort);
      // Disconnect path: the consumer closed the generator, so the code after
      // the loop never ran. Close the message (partial content is kept) instead
      // of leaving it pending forever.
      if (!finalized) {
        await finalizeAssistantTurn({
          status: "failed",
          error: idleTimeoutHit
            ? "长时间无输出，已中止"
            : deadlineHit
              ? "本轮处理超时，已中止"
              : req.abortReason ?? "连接已断开，生成已取消",
        });
      }
      // `ticket` is non-null only once granted (admitTurn cleans up its own
      // queued ticket on every unwinding path, including disconnect).
      if (admission && ticket) {
        if (ticket.acquired) admission.release(ticket);
        else admission.cancel(ticket); // defensive; unreachable today
      }
      // Whole-turn scratch-file cleanup: ONLY the program lifecycle does this
      // (the agent never sees this method). A failure is a warning — the SSE
      // response must not fail because cleanup did.
      if (tempRequestId && this.tempWorkspaces) {
        try {
          await this.tempWorkspaces.disposeRequest(tempRequestId);
        } catch (err) {
          log.warn(
            `[CHAT] temp workspace dispose failed request=${tempRequestId}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }
  }

  /**
   * Turn-level system directives: board context plus (when the caller came from
   * the research workbench) the academic project section. Returns undefined when
   * the turn carries neither; a failed/foreign project lookup is ignored so a
   * stale project id can never fail the conversation.
   */
  private async buildExtraSystem(
    board: BoardContextParams | undefined,
    uid: string | undefined,
    academicProjectId: string | undefined,
  ): Promise<string | undefined> {
    const sections: string[] = [];
    if (board && this.prompts) {
      sections.push(buildBoardSystemSection(this.prompts, board));
    }
    if (academicProjectId && this.academicContextSection) {
      const section = await this.academicContextSection(uid, academicProjectId).catch((err: unknown) => {
        log.warn(`[CHAT] academic context ignored project=${academicProjectId}: ${err instanceof Error ? err.message : err}`);
        return undefined;
      });
      if (section) sections.push(section);
    }
    return sections.length > 0 ? sections.join("\n\n") : undefined;
  }

  /**
   * Persist turn attachments: durable MinIO refs when storage is available and
   * every image uploaded; otherwise fall back to inline data URLs (the legacy
   * doc shape — also what non-configured deployments keep doing).
   */
  private async storeImages(
    sessionId: string,
    images: string[],
  ): Promise<{ refs?: StoredChatImage[]; inlineImages?: string[] }> {
    const storage = this.chatImages;
    if (!storage) return { inlineImages: images };
    const settled = await Promise.allSettled(images.map((img) => storage.put(sessionId, img)));
    const refs = settled.flatMap((s) => (s.status === "fulfilled" ? [s.value] : []));
    if (storage.durable && refs.length === images.length) return { refs };
    log.warn(
      `[CHAT] image storage fallback to inline data urls (durable=${storage.durable}, ok=${refs.length}/${images.length})`,
    );
    return { inlineImages: images };
  }

  /**
   * Later turns re-attach previous images as model context. MinIO-backed docs
   * keep only refs, so read them back as data URLs here (a remote LLM provider
   * cannot fetch a local MinIO). Legacy docs already carry inline data URLs.
   */
  private async hydrateHistoryImages(history: ChatMessage[]): Promise<ChatMessage[]> {
    if (!this.chatImages) return history;
    return Promise.all(
      history.map(async (m) => {
        if (!m.imageRefs?.length || m.images?.length) return m;
        const urls = await Promise.all(m.imageRefs.map((r) => this.chatImages!.getDataUrl(r.key)));
        const ok = urls.every((u): u is string => Boolean(u));
        return ok ? { ...m, images: urls } : m;
      }),
    );
  }

  /**
   * Acquire an execution slot for this turn (weighted admission, uid → tier
   * via services/membership.ts). Grants immediately under the cap; otherwise
   * queues, emitting `queue` progress frames until granted. Throws
   * QueueFullError / QueueTimeoutError — handled by the askStream catch
   * (persist failed + friendly error frame), so this helper never touches
   * persistence or terminal frames itself.
   *
   * Owns its ticket until it returns one: the finally cancels a still-queued
   * ticket on ANY unwinding — including a generator `.return()` when the
   * client disconnects mid-queue. On the return path askStream's
   * `ticket = yield*` assignment never happens, so the cleanup must live
   * here, not in the caller's finally.
   */
  private async *admitTurn(
    admission: WeightedAdmissionQueue,
    sessionId: string,
    uid: string | undefined,
  ): AsyncGenerator<SseFrame, AdmissionTicket> {
    const tier = await resolveTier(uid);
    const ticket = admission.enqueue(uid ?? "", tier);
    const frameIntervalMs = config.scheduling.queueFrameIntervalMs;
    const deadline = Date.now() + config.scheduling.queueTimeoutMs;

    try {
      while (!ticket.acquired && !ticket.cancelled) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          throw new QueueTimeoutError(ticket.waitedMs);
        }
        const acquired = await ticket.wait(Math.min(frameIntervalMs, remaining));
        if (!acquired && !ticket.cancelled) {
          yield { type: "queue", position: admission.position(ticket), waitedMs: ticket.waitedMs };
        }
      }
      if (!ticket.acquired) {
        // defensive: externally cancelled while queued → same failure path
        throw new QueueTimeoutError(ticket.waitedMs);
      }
      log.info(`[CHAT] admission granted session=${sessionId} uid=${uid ?? "-"} tier=${ticket.tier} waited=${ticket.waitedMs}ms`);
      return ticket;
    } finally {
      if (!ticket.acquired) admission.cancel(ticket);
    }
  }
}
