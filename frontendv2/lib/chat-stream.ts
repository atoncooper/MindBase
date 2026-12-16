// Shared SSE stream parser for chat responses.
// Centralizes chunk/sources/step/route/reset/artifact/error/done handling so the
// chat view stays free of the decode/parse loop. Mirrors the backend SSE frame
// shapes emitted by app/services/chat/agent_sse.py.

export interface ChatSource {
  title: string;
  url?: string;
  // 云盘文件引用（app-cloud upload_uuid）。有值时按站内深链处理：
  // 点击进入 /cloud-drive/<uuid>。
  uploadUuid?: string;
}

/** How the effective retrieval scope of a turn was chosen. */
export type ChatScopeSource = "explicit" | "inherited" | "all";

/**
 * Effective retrieval scope announced by the optional `scope` SSE frame
 * (emitted before agent output when scope is explicit files, inherited from
 * history, or the caller explicitly requested all cloud files).
 */
export interface ChatScopeInfo {
  uploadUuids: string[];
  source: ChatScopeSource;
}

// File-style artifact (image / downloadable file) produced by a sub-agent or a
// tool (e.g. run_code). This is the legacy/history shape: identity is `name`.
export interface ChatFileArtifact {
  kind?: undefined;
  name: string;
  url?: string;
  minio_key?: string;
  content_type?: string;
  size?: number;
}

// Structured artifact: the app-ts agent emits `{kind, data}` (quiz /
// quiz_grading today — see tools/quiz/index.ts → ResultCollector.pushArtifacts
// → agent/react.ts tail frame). `data` is the domain payload the UI summarizes;
// it is never rendered as free-form HTML.
export interface ChatTypedArtifact {
  kind: string;
  data: unknown;
  /** file-ish fields tolerated on a structured artifact (union ergonomics) */
  name?: string;
  url?: string;
  content_type?: string;
  size?: number;
}

// One artifact carried by an `artifact` SSE frame. The backend sends
// `{ type: "artifact", artifacts: [...] }` (array); older payloads sent a single
// `{ type: "artifact", artifact: {...} }`. Both are normalized here.
export type ChatArtifact = ChatFileArtifact | ChatTypedArtifact;

/** True for the structured `{kind, data}` shape (quiz / quiz_grading / future kinds). */
export function isTypedArtifact(artifact: ChatArtifact): artifact is ChatTypedArtifact {
  return typeof (artifact as ChatTypedArtifact).kind === "string";
}

/** Stable identity per artifact, used to de-duplicate within one turn. */
export function artifactKey(artifact: ChatArtifact): string {
  if (!isTypedArtifact(artifact)) return artifact.url || artifact.name || "";
  // Newer kinds (plot / diagram / academic_*) carry a stable server-generated
  // id; prefer it so two large specs sharing a JSON prefix cannot collide.
  const data = artifact.data;
  if (data && typeof data === "object" && !Array.isArray(data)) {
    const id = (data as Record<string, unknown>).id;
    if (typeof id === "string" && id.length > 0) return `${artifact.kind}:${id}`;
  }
  let payload = "";
  try {
    payload = JSON.stringify(data) ?? "";
  } catch {
    payload = "";
  }
  return `${artifact.kind}:${payload.slice(0, 512)}`;
}

// Normalize an `artifact` frame payload: array form (current backend) or the
// legacy single-artifact form. Unknown/non-object entries are dropped.
function artifactsFromFrame(data: Record<string, unknown>): ChatArtifact[] {
  const raw = Array.isArray(data.artifacts)
    ? data.artifacts
    : data.artifact && typeof data.artifact === "object"
      ? [data.artifact]
      : [];
  return raw.filter(
    (a): a is ChatArtifact => !!a && typeof a === "object" && !Array.isArray(a)
  );
}

// One retrieval/tool step emitted by the agent stream.
// Mirrors the backend `step` SSE frame payload (agent_sse.py).
export interface StreamStep {
  step: number;
  action: string;
  /** step lifecycle: "start" while the tool runs, "done" once it returns */
  status?: "start" | "done";
  query?: string;
  reasoning?: string;
  sources?: ChatSource[];
  content_preview?: string;
  /** compact JSON args preview (truncated; done frames omit it) */
  args?: string;
  /** tool execution duration in ms (done frames only) */
  durationMs?: number;
  /**
   * Truncated tool-result text summary (<= 400 chars) carried by the done
   * frame; optional because older backends do not emit it.
   */
  resultPreview?: string;
}

// Turn is waiting in the backend admission queue (load at the concurrency cap).
// Mirrors the backend `queue` SSE frame payload (app-ts services/admission.ts).
export interface QueueStatus {
  position: number;
  waitedMs: number;
}

// Per-turn token usage carried by the app-ts `usage` SSE frame (provider
// actual usage; emitted right before `done`). The chat view renders it as the
// assistant message's "本次 N tokens" badge.
export interface ChatUsage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
}

// Sub-agent delegation bracket (app-ts `delegate` SSE frame): status start/done,
// `active` = how many sub-agents are currently running, `index` = 1-based ordinal.
export interface DelegateStatus {
  agent: string;
  status: "start" | "done";
  active: number;
  index: number;
}

// Structured AI→user interaction (app-ts `interact` SSE frame, ask_user tool):
// clarify option chips / confirm card / multi-field form. Mirrors the backend
// InteractionPayload (app-ts src/context/types.ts). The user's normalized
// answer is sent back as the next ordinary user message — the backend is
// round-based (the ReAct loop stops on ask_user; no resume protocol).
export interface ChatInteractionOption {
  label: string;
  value: string;
}

export interface ChatInteractionField {
  name: string;
  label: string;
  type?: "text" | "email" | "datetime" | "select";
  required?: boolean;
  options?: ChatInteractionOption[];
}

export interface ChatInteraction {
  kind: "clarify" | "confirm" | "form";
  question: string;
  options?: ChatInteractionOption[];
  fields?: ChatInteractionField[];
  context?: string;
}

// Agent task plan: one step of the legacy linear plan snapshot. Known statuses
// are pending | in_progress | done | failed | skipped; unknown values render as
// "·" so an older/newer backend never breaks the panel.
export interface ChatPlanStep {
  desc: string;
  status: string;
  note: string;
}

/** Node statuses defined by the DAG plan contract ("running" = in_progress). */
export type ChatPlanNodeStatus = "pending" | "in_progress" | "done" | "failed" | "skipped";

// One node of the DAG plan (new `plan` frame shape). `deps` lists the ids of the
// nodes that must finish first; the panel lays the graph out topologically and
// degrades to a flat list when it is cyclic or references missing nodes.
export interface ChatPlanNode {
  id: string;
  title: string;
  /** owning sub-agent name; "" when the backend omits it */
  agent: string;
  deps: string[];
  status: ChatPlanNodeStatus;
  note?: string;
}

// Read-only task plan carried by the `plan` SSE frame (plan tool). The version
// bumps on every mutation, so the same version is never appended twice. The plan
// is display-only: the chat view keeps it in memory on the streaming assistant
// message and a history reload loses it (same nature as the reasoning stream).
//
// Both payload shapes are supported: the legacy linear `steps` and the DAG
// `nodes` (+ optional `goal`). The backend may keep sending `steps` while the
// DAG rolls out; when present, `nodes` is authoritative for rendering.
export interface ChatPlan {
  version: number;
  /** high-level goal of the plan (new DAG payloads) */
  goal?: string;
  /** DAG nodes (new payloads); absent on legacy linear frames */
  nodes?: ChatPlanNode[];
  steps: ChatPlanStep[];
  /** done + skipped steps (or nodes when only nodes are present) */
  done: number;
  total: number;
}

const PLAN_NODE_STATUSES: readonly string[] = [
  "pending",
  "in_progress",
  "done",
  "failed",
  "skipped",
];

// Validate one raw DAG node. Returns null when it has no usable id; other
// fields are normalized defensively so a partial/older node cannot crash the
// panel (missing title falls back to the id, unknown status to "pending").
function normalizePlanNode(entry: unknown): ChatPlanNode | null {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
  const node = entry as Record<string, unknown>;
  const id = typeof node.id === "string" ? node.id.trim() : "";
  if (!id) return null;
  const title = typeof node.title === "string" ? node.title.trim() : "";
  const status =
    typeof node.status === "string" && PLAN_NODE_STATUSES.includes(node.status)
      ? (node.status as ChatPlanNodeStatus)
      : "pending";
  const deps: string[] = [];
  if (Array.isArray(node.deps)) {
    for (const dep of node.deps) {
      if (typeof dep !== "string") continue;
      const value = dep.trim();
      if (value && !deps.includes(value)) deps.push(value);
    }
  }
  const note = typeof node.note === "string" ? node.note.trim() : "";
  return {
    id,
    title: title || id,
    agent: typeof node.agent === "string" ? node.agent.trim() : "",
    deps,
    status,
    ...(note ? { note } : {}),
  };
}

function planNodesFromFrame(raw: unknown): ChatPlanNode[] {
  if (!Array.isArray(raw)) return [];
  const nodes: ChatPlanNode[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    const node = normalizePlanNode(entry);
    // Duplicate ids make the DAG ambiguous; keep the first occurrence.
    if (!node || seen.has(node.id)) continue;
    seen.add(node.id);
    nodes.push(node);
  }
  return nodes;
}

// Normalize a `plan` frame payload; drops malformed steps/nodes so the panel
// never renders a half-parsed plan. A legacy frame needs `steps`; a DAG frame
// with only `nodes` is valid too (done/total are derived from node statuses).
// Returns null when the frame carries neither shape.
function planFromFrame(data: Record<string, unknown>): ChatPlan | null {
  const raw = data.plan;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const payload = raw as Record<string, unknown>;
  const steps: ChatPlanStep[] = (Array.isArray(payload.steps) ? payload.steps : [])
    .filter(
      (step): step is Record<string, unknown> =>
        !!step && typeof step === "object" && !Array.isArray(step)
    )
    .map((step) => ({
      desc: typeof step.desc === "string" ? step.desc : "",
      status: typeof step.status === "string" ? step.status : "pending",
      note: typeof step.note === "string" ? step.note : "",
    }))
    .filter((step) => step.desc.trim().length > 0);
  const nodes = planNodesFromFrame(payload.nodes);
  if (steps.length === 0 && nodes.length === 0) return null;

  const isDone = (status: string) => status === "done" || status === "skipped";
  // When both shapes arrive, nodes describe the same plan at finer grain.
  const computedDone =
    nodes.length > 0
      ? nodes.filter((node) => isDone(node.status)).length
      : steps.filter((step) => isDone(step.status)).length;
  const fallbackTotal = nodes.length > 0 ? nodes.length : steps.length;
  const rawTotal =
    typeof payload.total === "number" && Number.isFinite(payload.total)
      ? payload.total
      : fallbackTotal;
  const total = rawTotal > 0 ? rawTotal : fallbackTotal;
  const rawDone =
    typeof payload.done === "number" && Number.isFinite(payload.done) ? payload.done : computedDone;
  const goal = typeof payload.goal === "string" ? payload.goal.trim() : "";

  return {
    version: typeof payload.version === "number" ? payload.version : 0,
    ...(goal ? { goal } : {}),
    ...(nodes.length > 0 ? { nodes } : {}),
    steps,
    done: Math.min(Math.max(rawDone, 0), total),
    total,
  };
}

export interface StreamCallbacks {
  onChunk: (accumulated: string, delta: string) => void;
  onSources?: (sources: ChatSource[]) => void;
  // `meta` carries the structured error code ("QUOTA_EXCEEDED" | "COST_GUARD")
  // + detail {kind, used, limit, resetAt, tier, upgradeSku} — the chat view
  // renders an upgrade banner off it. Undefined for plain
  // server errors.
  onError?: (message: string, meta?: { code?: string; detail?: Record<string, unknown> }) => void;
  onComplete?: () => void;
  onStep?: (step: StreamStep) => void;
  // Routing decided (backend `route` frame). Kept for protocol compatibility
  // and queue-slot clearing; the routed agent name is NOT shown in the UI.
  onRoute?: (agent: string) => void;
  onReset?: () => void;
  onArtifact?: (artifact: ChatArtifact) => void;
  // Turn queued at the backend (load control); delivered periodically until a
  // slot is granted. The route/chunk frames that follow clear the state.
  onQueueStatus?: (status: QueueStatus) => void;
  // Sub-agent delegation bracket (delegate_to_agent start/done). `active` counts
  // currently-running sub-agents; the done frame with active=0 clears the state.
  onDelegate?: (status: DelegateStatus) => void;
  // Reasoning deltas from thinking models (backend `reasoning` SSE frame).
  // Accumulated here like text. NOT cleared on `reset` frames — the backend
  // does not replay reasoning after reset, so clearing would lose the
  // thinking during ReAct loops.
  onReasoning?: (accumulated: string, delta: string) => void;
  // Structured AI→user interaction (`interact` SSE frame): renders the
  // confirm card / option chips / form. One per turn (ask_user stops the loop).
  onInteract?: (interaction: ChatInteraction) => void;
  // Task plan snapshot (`plan` SSE frame): the plan tool advances it at each
  // mutating step boundary, so the panel updates live while the turn streams.
  onPlan?: (plan: ChatPlan) => void;
  // Per-turn token usage (`usage` SSE frame, emitted right before `done`).
  // Called once per turn with normalized input/output/total token counts.
  onUsage?: (usage: ChatUsage) => void;
  // Effective retrieval scope (`scope` SSE frame, emitted before agent output).
  // Absent on older backends and on plain turns that default to all cloud files.
  onScope?: (scope: ChatScopeInfo) => void;
  // Fired for every parsed SSE frame before dispatch. Used by the chat view's
  // idle watchdog (a stream that goes silent while no tool runs must error out).
  onFrame?: (frame: { type?: string }) => void;
  /** First frame of a durable turn: server-side turn id + session. */
  onTurn?: (info: { turnId: string; sessionId?: string }) => void;
  /** Last SSE id seen. Used by reconnect to resume with after=<seq>. */
  onSeq?: (seq: number) => void;
  /**
   * Stream ended without a terminal frame (network drop/proxy timeout). When
   * provided, the resilient wrapper reconnects instead of surfacing an error.
   */
  onDisconnect?: (lastSeq: number) => void;
}

/**
 * Normalize the `usage` frame payload. Providers occasionally report only the
 * input/output split, so tokens_used/total falls back to their sum. Returns null
 * for an empty/garbage payload (no badge rather than a fake 0).
 */
function usageFromFrame(raw: unknown): ChatUsage | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const payload = raw as Record<string, unknown>;
  const num = (value: unknown): number | undefined =>
    typeof value === "number" && Number.isFinite(value) && value >= 0
      ? Math.round(value)
      : undefined;
  const inputTokens = num(payload.inputTokens);
  const outputTokens = num(payload.outputTokens);
  const reportedTotal = num(payload.totalTokens);
  const splitTotal =
    inputTokens !== undefined || outputTokens !== undefined
      ? (inputTokens ?? 0) + (outputTokens ?? 0)
      : undefined;
  const totalTokens =
    reportedTotal !== undefined && reportedTotal > 0 ? reportedTotal : splitTotal;
  if (inputTokens === undefined && outputTokens === undefined && totalTokens === undefined) return null;
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
  };
}

/**
 * Normalize the optional `scope` frame payload:
 * { uploadUuids: string[]; source: "explicit" | "inherited" | "all" }.
 * Malformed payloads return null so an invalid frame never clears a valid
 * displayed scope; older backends simply never send the frame.
 */
function scopeFromFrame(raw: unknown): ChatScopeInfo | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const payload = raw as Record<string, unknown>;
  const source = payload.source;
  if (source !== "explicit" && source !== "inherited" && source !== "all") return null;
  const rawUuids = Array.isArray(payload.uploadUuids) ? payload.uploadUuids : [];
  const uploadUuids: string[] = [];
  const seen = new Set<string>();
  for (const value of rawUuids) {
    if (typeof value !== "string") continue;
    const uploadUuid = value.trim();
    if (!uploadUuid || seen.has(uploadUuid)) continue;
    seen.add(uploadUuid);
    uploadUuids.push(uploadUuid);
  }
  if (source === "all") return { uploadUuids: [], source };
  if (uploadUuids.length === 0) return null;
  return { uploadUuids, source };
}

/**
 * Client-side idle-stream budget (ms). Slightly above the backend's
 * `agent.streamIdleTimeoutMs` (120s) so the server's structured error frame
 * normally wins; this is only a safety net when the server sends nothing at all.
 * Tool execution time is exempt (see chat-view's active-tool tracking).
 */
export const STREAM_IDLE_TIMEOUT_MS = 310_000;

/**
 * Consume a ReadableStream of SSE `data: {...}` frames and dispatch typed
 * callbacks. Frames are split on blank lines; a trailing partial frame is held
 * in a buffer until the next chunk so JSON is never cut mid-parse.
 *
 * Pass an AbortSignal to support "stop generation": when aborted, the loop
 * breaks cleanly, the reader is cancelled, and onComplete fires - no error is
 * surfaced to the caller (the abort is a user action, not a failure).
 */
export async function streamChat(
  stream: ReadableStream<Uint8Array>,
  callbacks: StreamCallbacks,
  signal?: AbortSignal
): Promise<void> {
  const reader = stream.getReader();
  const decoder = new TextDecoder("utf-8");
  let accumulated = "";
  let reasoningAccumulated = "";
  let buffer = "";
  let done = false;
  // SSE id values are the durable turn event seq; reconnect uses the last one
  // as after=<seq> so replay is gap-free and duplicate-free.
  let lastSeq = 0;
  // Set when the server's terminal frames arrived (`done` / `[DONE]`). If
  // the loop exits without them the stream was cut mid-answer (proxy idle
  // timeout, network drop, server crash) — that must surface as an error,
  // otherwise a dead connection looks exactly like a finished-but-empty
  // reply.
  let completed = false;
  let errored = false;

  try {
    while (!done) {
      if (signal?.aborted) break;
      const { value, done: isDone } = await reader.read();
      done = isDone;
      if (!value) continue;

      buffer += decoder.decode(value, { stream: !done });
      const frames = buffer.split("\n\n");
      // Keep the trailing partial frame in the buffer for the next iteration.
      buffer = frames.pop() ?? "";

      for (const frame of frames) {
        // One SSE frame can carry an id line plus one or more data lines.
        let dataStr = "";
        let frameSeq = 0;
        for (const rawLine of frame.split("\n")) {
          const line = rawLine.trim();
          if (line.startsWith("id: ")) {
            const parsed = Number.parseInt(line.slice(4), 10);
            if (Number.isFinite(parsed) && parsed > 0) frameSeq = parsed;
          } else if (line.startsWith("data: ")) {
            dataStr = line.slice(6);
          }
        }
        if (!dataStr) continue;
        if (frameSeq > 0) {
          lastSeq = frameSeq;
          callbacks.onSeq?.(frameSeq);
        }
        if (dataStr === "[DONE]") {
          completed = true;
          done = true;
          break;
        }

        try {
          const data = JSON.parse(dataStr);
          callbacks.onFrame?.(data as { type?: string });
          if (data.type === "turn") {
            callbacks.onTurn?.({
              turnId: typeof data.turn_id === "string" ? data.turn_id : "",
              sessionId: typeof data.session_id === "string" ? data.session_id : undefined,
            });
          } else if (data.type === "chunk") {
            const delta = typeof data.content === "string" ? data.content : "";
            accumulated += delta;
            callbacks.onChunk(accumulated, delta);
          } else if (data.type === "reasoning") {
            const delta = typeof data.content === "string" ? data.content : "";
            reasoningAccumulated += delta;
            callbacks.onReasoning?.(reasoningAccumulated, delta);
          } else if (data.type === "sources") {
            callbacks.onSources?.(Array.isArray(data.sources) ? data.sources : []);
          } else if (data.type === "step") {
            callbacks.onStep?.(data.step as StreamStep);
          } else if (data.type === "route") {
            callbacks.onRoute?.(data.agent as string);
          } else if (data.type === "reset") {
            // A retried LLM run begins: clear text (backend replays pre-run
            // content as chunks) but preserve reasoning — the backend does
            // NOT replay reasoning after reset, so clearing it would make
            // the thinking "disappear" during ReAct loops.
            accumulated = "";
            callbacks.onReset?.();
          } else if (data.type === "artifact") {
            // Backend frame: { type: "artifact", artifacts: [...] } (one frame per
            // turn, emitted at the stream tail). Legacy: a single data.artifact.
            for (const artifact of artifactsFromFrame(data)) {
              callbacks.onArtifact?.(artifact);
            }
          } else if (data.type === "queue") {
            callbacks.onQueueStatus?.({
              position: typeof data.position === "number" ? data.position : 0,
              waitedMs: typeof data.waitedMs === "number" ? data.waitedMs : 0,
            });
          } else if (data.type === "delegate") {
            callbacks.onDelegate?.({
              agent: typeof data.agent === "string" ? data.agent : "",
              status: data.status === "done" ? "done" : "start",
              active: typeof data.active === "number" ? data.active : 0,
              index: typeof data.index === "number" ? data.index : 0,
            });
          } else if (data.type === "interact") {
            if (data.interact && typeof data.interact === "object") {
              callbacks.onInteract?.(data.interact as ChatInteraction);
            }
          } else if (data.type === "plan") {
            const plan = planFromFrame(data);
            if (plan) callbacks.onPlan?.(plan);
          } else if (data.type === "usage") {
            const usage = usageFromFrame(data.usage);
            if (usage) callbacks.onUsage?.(usage);
          } else if (data.type === "scope") {
            const scope = scopeFromFrame(data.scope);
            if (scope) callbacks.onScope?.(scope);
          } else if (data.type === "error") {
            errored = true;
            callbacks.onError?.(data.message || data.error || "请求失败", {
              code: typeof data.code === "string" ? data.code : undefined,
              detail: (data.detail && typeof data.detail === "object" ? data.detail : undefined) as Record<string, unknown> | undefined,
            });
          } else if (data.type === "done") {
            completed = true;
            done = true;
          }
        } catch {
          // Ignore malformed JSON frames; SSE may split across chunks.
        }
      }
    }

    if (!completed && !errored && !signal?.aborted) {
      if (callbacks.onDisconnect) callbacks.onDisconnect(lastSeq);
      else callbacks.onError?.("回复流中断（连接提前断开），请重试");
    }
  } catch (e) {
    // Aborting the fetch rejects the pending reader.read() with an AbortError.
    // That's an expected stop, not a failure - swallow it. Anything else
    // propagates so the caller can surface a real error.
    if (!signal?.aborted) throw e;
  } finally {
    if (signal?.aborted) {
      try {
        await reader.cancel();
      } catch {
        /* already released or aborted */
      }
    }
    reader.releaseLock();
    callbacks.onComplete?.();
  }
}

export interface ResumeSource {
  turnId: string;
  /** GET /chat/turns/:id/stream?after=<seq> (same auth as the POST stream). */
  resume: (afterSeq: number) => Promise<ReadableStream<Uint8Array>>;
}

export interface ResilientStreamOptions {
  maxAttempts?: number;
  baseDelayMs?: number;
}

/**
 * Consume a turn stream and auto-resume on a mid-stream disconnect.
 * The server appends every SSE frame to a durable event log, so reconnecting
 * with the last seen seq yields exactly the missing frames (no gaps, no dupes).
 * Content already rendered is kept as a prefix and new deltas are appended.
 */
export async function streamChatResilient(
  initialStream: ReadableStream<Uint8Array>,
  source: ResumeSource,
  callbacks: StreamCallbacks,
  signal?: AbortSignal,
  options: ResilientStreamOptions = {},
): Promise<{ reconnected: number }> {
  const maxAttempts = options.maxAttempts ?? 6;
  const baseDelay = options.baseDelayMs ?? 500;
  let priorContent = "";
  let priorReasoning = "";
  let lastSeq = 0;
  let reconnected = 0;
  let stream = initialStream;

  for (let attempt = 0; ; attempt += 1) {
    let attemptContent = "";
    let attemptReasoning = "";
    let disconnected = false;
    let terminal = false;
    const wrapped: StreamCallbacks = {
      ...callbacks,
      onChunk: (acc, delta) => {
        attemptContent = acc;
        callbacks.onChunk(priorContent + acc, delta);
      },
      onReasoning: (acc, delta) => {
        attemptReasoning = acc;
        callbacks.onReasoning?.(priorReasoning + acc, delta);
      },
      onSeq: (seq) => {
        lastSeq = seq;
        callbacks.onSeq?.(seq);
      },
      // The scope describes the turn, not the transport attempt; forward it
      // unchanged (including frames replayed by a resumed stream).
      onScope: (scope) => {
        callbacks.onScope?.(scope);
      },
      onFrame: (frame) => {
        callbacks.onFrame?.(frame);
        if (frame.type === "done") terminal = true;
      },
      onError: (message, meta) => {
        terminal = true;
        callbacks.onError?.(message, meta);
      },
      onReset: () => {
        priorContent = "";
        priorReasoning = "";
        callbacks.onReset?.();
      },
      onDisconnect: (seq) => {
        lastSeq = Math.max(lastSeq, seq);
        disconnected = true;
      },
      onComplete: () => undefined,
    };
    await streamChat(stream, wrapped, signal);
    if (signal?.aborted || !disconnected || terminal) {
      callbacks.onComplete?.();
      return { reconnected };
    }
    if (attempt >= maxAttempts) {
      callbacks.onError?.("连接中断且自动续传失败，请重试");
      callbacks.onComplete?.();
      return { reconnected };
    }
    priorContent += attemptContent;
    priorReasoning += attemptReasoning;
    await new Promise((resolve) => setTimeout(resolve, baseDelay * Math.pow(2, attempt)));
    try {
      stream = await source.resume(lastSeq);
      reconnected += 1;
    } catch {
      callbacks.onError?.("断线重连失败，请重试");
      callbacks.onComplete?.();
      return { reconnected };
    }
  }
}
