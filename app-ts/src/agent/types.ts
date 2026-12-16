import type { SearchScope } from "../context/types.js";
import type { SseFrame } from "../transport/sse.js";

/** Common agent contract: streaming execution, emits SSE frames. */
export interface AgentInvokeInput {
  query: string;
  uid?: string;
  chatSessionId?: string;
  /** Academic project context for this turn (research workbench); propagated to tools (plan_and_run tags its run). */
  academicProjectId?: string;
  scope: SearchScope;
  /**
   * Regeneration: suppress derived context (rolling conversation/agent summaries,
   * pre-anchor agent memory) and do not append new agent-context entries; the
   * branch becomes committed only when the caller replaces the old turn.
   */
  suppressDerivedContext?: boolean;
  /** Message-history version of the current turn; recorded with agent-context appends. */
  historyVersion?: number;
  /** Recent conversation history (excluding the current query) */
  history: Array<{ role: "user" | "assistant"; content: string; images?: string[] }>;
  /** Client-supplied system directives appended to the agent's own system prompt (OpenAI-compat endpoint) */
  extraSystem?: string;
  /** Attached images for this turn (data URLs, vision-gated upstream) */
  images?: string[];
  /** User-selected installed skills forced into the system prompt this turn */
  skillIds?: string[];
  /**
   * Resolved model for this turn (Coding Plan or caller-supplied). When present,
   * every agent in the turn (main + delegated) uses it; absent = gateway model.
   */
  model?: import("ai").LanguageModel;
  /** Turn-level cancellation (client disconnect / aborted turn). Forwarded to
   * streamText (abortSignal) and to every tool via ToolRunContext.signal. */
  signal?: AbortSignal;
  /**
   * Step-boundary checkpoint hook (durable-turn recovery): called synchronously
   * after every completed ReAct step with a JSON-safe snapshot of the run so far.
   * `messages` is the cumulative model-message array of COMPLETED steps
   * (assistant/tool messages); a resume replays it after the base history, so a
   * retried attempt never re-executes finished tool steps. `stepIndex` is 1-based
   * and monotonic across provider retries; `savedAt` is epoch ms. The hook is
   * fire-and-forget: the agent loop swallows any exception so a persistence
   * failure can never abort generation.
   */
  onCheckpoint?: (checkpoint: { messages: unknown[]; stepIndex: number; savedAt: number }) => void;
  /** Turn-level reasoning effort (composer slider, continuous 0–100). */
  reasoningEffort?: number;
}

export interface Agent {
  name: string;
  description: string;
  run(input: AgentInvokeInput): AsyncGenerator<SseFrame>;
}

export type AgentFactory = () => Agent;
