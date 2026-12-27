/**
 * ToolRunContext: explicit per-turn context injected via closure when building the AI
 * SDK tools; uid/session/scope never appears in the LLM's inputSchema.
 */
export interface SearchScope {
  /** Cloud-drive file scope (narrowing the caller's own drive) */
  uploadUuids?: string[];
  /**
   * Explicit client intent for history inheritance. When false and uploadUuids
   * is empty the turn searches the whole cloud drive instead of inheriting the
   * files cited by the last answer. Absent = auto-inherit.
   */
  inherit?: boolean;
}

export interface Source {
  uploadUuid?: string;
  title?: string;
  url?: string;
  chunkId?: string;
  score?: number;
  rerankScore?: number;
}

export interface Artifact {
  kind: string;
  data: unknown;
}

/**
 * Structured user-interaction payload (emitted as an `interact` SSE frame):
 * the model asks via the ask_user tool instead of embedding questions in prose,
 * so the frontend can render dedicated UI (confirm card / option chips / form).
 * The user's answer arrives as the next ordinary message — execution stays round-based.
 */
export interface InteractionOption {
  label: string;
  value: string;
}

export interface InteractionField {
  name: string;
  label: string;
  type: "text" | "email" | "datetime" | "select";
  required: boolean;
  options?: InteractionOption[];
}

export interface InteractionPayload {
  kind: "clarify" | "confirm" | "form";
  question: string;
  options?: InteractionOption[];
  fields?: InteractionField[];
  context?: string;
}

/**
 * One step of the agent's task plan (plan tool). Mirrors the desktop PlanStepView
 * and is serialized verbatim into the `plan` SSE frame.
 */
export type PlanStepStatus = "pending" | "in_progress" | "done" | "failed" | "skipped";

export interface PlanStepView {
  desc: string;
  status: PlanStepStatus;
  note: string;
}

/**
 * Read-only plan snapshot shown to the user. `done` counts done + skipped steps;
 * the frontend keeps it in memory for the turn only (never persisted, no resume
 * protocol, refresh loses it — same nature as the reasoning stream).
 */
export interface PlanNodeView {
  id: string;
  title: string;
  agent: string;
  deps: string[];
  status: PlanStepStatus;
  note?: string;
}

export interface PlanSnapshot {
  /** Durable plan-run id (absent on legacy in-memory plans). */
  runId?: string;
  version: number;
  /** DAG goal (optional: the legacy linear plan tool omits it) */
  goal?: string;
  /** DAG nodes (optional: legacy plans use steps) */
  nodes?: PlanNodeView[];
  steps: PlanStepView[];
  done: number;
  total: number;
}

/** Token usage reported for one model call / sub-agent run. */
export interface TokenUsage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
}

/** Collects tool-produced sources / artifacts / interactions within a single conversation turn, emitted together at the SSE stream tail */
export class ResultCollector {
  readonly sources: Source[] = [];
  readonly artifacts: Artifact[] = [];
  readonly interactions: InteractionPayload[] = [];
  /** Token usage of delegated sub-agents this turn (merged into the turn usage frame). */
  readonly delegatedUsage: TokenUsage[] = [];
  /**
   * Latest plan snapshot produced by the plan tool this turn (source of the
   * `plan` SSE frame). Absent until a plan mutation succeeds; the ReAct loop
   * emits a frame at every step boundary where the version changed.
   */
  plan?: PlanSnapshot;

  /** Register the latest plan snapshot (one per successful plan-tool mutation). */
  setPlan(plan: PlanSnapshot): void {
    this.plan = plan;
  }

  pushSources(sources: Source[] | undefined): void {
    if (!sources) return;
    const seen = new Set(this.sources.map((s) => s.chunkId ?? s.uploadUuid ?? ""));
    for (const s of sources) {
      const key = s.chunkId ?? s.uploadUuid ?? "";
      if (!seen.has(key)) {
        seen.add(key);
        this.sources.push(s);
      }
    }
  }

  pushArtifacts(artifacts: Artifact[] | undefined): void {
    if (artifacts) this.artifacts.push(...artifacts);
  }

  /** Record one delegated run's token usage so the turn frame (and billing) stays complete. */
  addDelegatedUsage(usage: TokenUsage | undefined): void {
    if (usage) this.delegatedUsage.push(usage);
  }

  /** One interaction per turn: returns false when one was already registered. */
  pushInteraction(payload: InteractionPayload): boolean {
    if (this.interactions.length > 0) return false;
    this.interactions.push(payload);
    return true;
  }
}

export interface ToolRunContext {
  /** Assigned by the runtime, never supplied by the model. */
  agentName?: string;
  uid?: string;
  /** Current user message (trusted user intent, never model-visible). Tools that
   * write user-visible state use it to require an explicit user request, which
   * keeps prompt-injected document/web content from triggering writes. */
  userQuery?: string;
  chatSessionId?: string;
  /**
   * Academic research project the turn was asked from (research workbench chat
   * context; same value the chat route parses from academic_project_id). Tools
   * such as plan_and_run use it to tag durable records; it never comes from the
   * model and is never exposed in tool schemas.
   */
  academicProjectId?: string;
  /** Resolved model for this turn (main + delegated agents); absent = gateway. */
  model?: import("ai").LanguageModel;
  /** Shared per-turn conservative allowance for recalled summary-checkpoint text. */
  summaryCheckpointBudget?: { remaining: number };
  scope: SearchScope;
  /** Regeneration: the turn runs against the pre-anchor branch; derived context is suppressed. */
  suppressDerivedContext?: boolean;
  /** Message-history version of the current turn (for agent-context append/commit checks). */
  historyVersion?: number;
  collector: ResultCollector;
  /** Turn-level cancellation (client disconnect / aborted turn). Tools with
   * long-running I/O must forward it; the runtime also uses it to abort the
   * tool's timeout budget and to fail fast on a cancelled turn. */
  signal?: AbortSignal;
}
