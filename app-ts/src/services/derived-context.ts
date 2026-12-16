import { createLogger } from "../logger.js";
import type { AgentContextRepository } from "../repository/agent-context.js";
import type { ChatSessionRepository } from "../repository/persistence.js";
import type { SessionSummaryRepository } from "../repository/session-summaries.js";

const log = createLogger("CHAT_HISTORY");

/**
 * Derived chat state that must follow message-history mutations:
 * - rolling conversation summary (sessions.getSummary / saveSummary)
 * - per-agent compressed context (agent_contexts)
 * - user-triggered session summaries (session_summaries)
 */
export type HistoryInvalidationScope = "all" | "agents";

export interface ChatHistoryInvalidator {
  /**
   * Bump the session history version (to reject in-flight compression) and
   * clear derived state. "all" (default) clears every derived artifact;
   * "agents" keeps conversation summaries but drops agent contexts.
   */
  invalidate(sessionId: string, scope?: HistoryInvalidationScope): Promise<void>;
}

export class DerivedContextService implements ChatHistoryInvalidator {
  constructor(
    private readonly sessions: Pick<ChatSessionRepository, "bumpHistoryVersion" | "clearSummary">,
    private readonly agentContext?: Pick<AgentContextRepository, "clear">,
    private readonly sessionSummaries?: Pick<SessionSummaryRepository, "deleteBySession">,
  ) {}

  async invalidate(sessionId: string, scope: HistoryInvalidationScope = "all"): Promise<void> {
    // Bump first: any compression that started before this point will fail its
    // conditional write even if it finishes after the cleanup below.
    await this.sessions.bumpHistoryVersion(sessionId);
    const tasks: Array<{ label: string; run: () => Promise<unknown> }> = [];
    if (this.agentContext) {
      tasks.push({ label: "agent-context", run: () => this.agentContext!.clear(sessionId) });
    }
    if (scope === "all") {
      tasks.push({ label: "conversation-summary", run: () => this.sessions.clearSummary(sessionId) });
      if (this.sessionSummaries) {
        tasks.push({ label: "session-summaries", run: () => this.sessionSummaries!.deleteBySession(sessionId) });
      }
    }
    const results = await Promise.allSettled(tasks.map((task) => task.run()));
    results.forEach((result, index) => {
      if (result.status === "rejected") {
        log.warn(
          `[CHAT_HISTORY] clear ${tasks[index].label} failed session=${sessionId}: ` +
            (result.reason instanceof Error ? result.reason.message : String(result.reason)),
        );
      }
    });
  }
}
