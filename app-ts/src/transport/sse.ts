import type { Artifact, InteractionPayload, PlanSnapshot, Source } from "../context/types.js";

/**
 * SSE frame protocol: semantics aligned with Python agent_sse.py.
 * route/chunk/reasoning/step/sources/artifact/interact/plan/error/done + reset + retry.
 *
 * reset: sent when a retryable failure aborts a turn attempt mid-stream — the frontend
 * must clear accumulated text/reasoning; the retried attempt streams fresh content.
 *
 * queue frame: emitted while the turn waits in the admission queue (load at the
 * concurrency cap; see services/admission.ts). `position` is 1-based, delivered
 * periodically (scheduling.queueFrameIntervalMs) until a slot is granted — then the
 * normal stream starts. If the wait exceeds scheduling.queueTimeoutMs an error frame
 * is sent instead and the turn ends. Old frontends that ignore unknown frame types
 * degrade to a silent wait (protocol is additive).
 *
 * delegate frame: brackets a sub-agent execution triggered by delegate_to_agent —
 * `status: "start"` when the sub-agent begins, `"done"` when it finishes. `active`
 * is how many sub-agents are currently running within the turn (starts minus
 * dones) and `index` is the 1-based ordinal of this delegation, so the frontend
 * can show live sub-task status ("子任务执行中：note（1 个）") without polling.
 * The sub-agent's own frames are NOT forwarded — only this bracket.
 *
 * interact frame: a structured interaction produced by the ask_user tool; the frontend
 * renders it as a confirm card / option chips / form. The user's normalized answer
 * (button click → canonical text) is sent as the next ordinary message — the execution
 * model stays round-based (no suspended state, no resume protocol).
 *
 * plan frame: an agent task-plan snapshot produced by the plan tool
 * (create/update/revise). Emitted at the end of every step whose plan version
 * changed — the model updates the plan between tool steps, so the panel advances
 * live — plus one tail fallback if the last mutation never reached a step boundary.
 * Display only: read-only in the frontend, kept in memory for the turn, never
 * persisted to the message store and no resume protocol (a refresh loses it, same
 * as reasoning). Older clients that ignore unknown frame types degrade silently.
 *
 * usage frame: per-turn provider token usage (inputTokens / outputTokens /
 * totalTokens). The chat service persists it on the assistant message AND
 * forwards it to the HTTP layer right before `done` so clients can render the
 * turn's token consumption; it is additive and older clients ignore unknown
 * frames (the OpenAI-compatible endpoint maps it to `usage`).
 *
 * retry frame: emitted right before a provider-disconnect backoff retry (network /
 * connection / rate-limit / 5xx failures, see agent.providerRetry). `attempt` is
 * the 1-based attempt about to start (the initial attempt is 1), `maxAttempts`
 * the configured cap and `delayMs` the backoff about to be slept. It doubles as
 * SSE activity, keeping proxies and the idle watchdog alive during the backoff;
 * the frontend can render "连接中断，正在重试 (2/16)…". Additive: older clients
 * ignore unknown frames.
 *
 * error frame: may carry `code` ("QUOTA_EXCEEDED" | "COST_GUARD") + `detail`
 * {kind, used, limit, resetAt, tier, upgradeSku} — the frontend renders an
 * upgrade card off the code; older clients ignore them.
 *
 * scope frame: the effective retrieval scope of this turn — explicit file
 * selection, inherited from the previous answer's sources, or all cloud files.
 * Emitted before agent output so the UI can show/clear the files in use.
 */
export type SseFrame =
  | { type: "turn"; turn_id: string; session_id: string }
  | { type: "route"; agent: string }
  | { type: "chunk"; content: string }
  | { type: "reasoning"; content: string }
  | {
      type: "step";
      step: {
        step: number;
        action: string;
        status: "start" | "done";
        query?: string;
        /** compact JSON args preview (truncated; LLM-emitted, safe to display) */
        args?: string;
        /** tool execution duration on the done frame */
        durationMs?: number;
        /**
         * Short, trimmed preview of the tool result on the done frame (≤400 chars,
         * ellipsis when truncated). Display-only: the frontend renders it in the
         * step card so the user sees what the tool returned without expanding logs.
         */
        resultPreview?: string;
      };
    }
  | { type: "sources"; sources: Source[] }
  | { type: "artifact"; artifacts: Artifact[] }
  | { type: "interact"; interact: InteractionPayload }
  | { type: "delegate"; agent: string; status: "start" | "done"; active: number; index: number }
  | { type: "plan"; plan: PlanSnapshot }
  | { type: "queue"; position: number; waitedMs: number }
  | {
      type: "scope";
      scope: { uploadUuids: string[]; source: "explicit" | "inherited" | "all" };
    }
  | { type: "reset" }
  | { type: "retry"; attempt: number; maxAttempts: number; delayMs: number; message: string }
  | { type: "usage"; usage: { inputTokens?: number; outputTokens?: number; totalTokens?: number } }
  | { type: "error"; message: string; code?: string; detail?: Record<string, unknown> }
  | { type: "done" };

export const HEARTBEAT = ": ping\n\n";

/** SSE keepalive cadence — all hijacked SSE routes share it (protocol-level constant) */
export const HEARTBEAT_INTERVAL_MS = 15_000;

export function encodeFrame(frame: SseFrame): string {
  return `data: ${JSON.stringify(frame)}\n\n`;
}
