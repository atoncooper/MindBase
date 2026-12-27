import type { AgentContextSummary } from "../repository/agent-context.js";
import type { ConversationSummary } from "../repository/persistence.js";
import { summaryWithinBudget } from "../context/conversation.js";

/**
 * Standard context sections appended by the ReactAgent shell (sub-agents):
 * - own per-agent rolling summary (this agent's earlier runs)
 * - shared session-level summary (read-only background; pollution control:
 *   sub-agents never receive other agents' raw transcripts)
 * Pure function for testability.
 */
export function buildAgentContextSections(
  own?: AgentContextSummary,
  shared?: ConversationSummary,
  tokenBudget: number = Number.POSITIVE_INFINITY,
): string {
  const ownPrefix = "\n\n## 本任务上下文（本 agent 更早轮次的摘要）\n";
  const ownSuffix = "\n（最近的自身历史以原始消息另行提供）";
  const sharedPrefix = "\n\n## 共享上下文（会话级摘要，仅供参考的背景信息）\n";
  const overhead = (own?.summary ? Buffer.byteLength(ownPrefix + ownSuffix, "utf8") : 0) + (shared?.summary ? Buffer.byteLength(sharedPrefix, "utf8") : 0);
  if (tokenBudget <= overhead) return "";
  const available = tokenBudget - overhead;
  const ownBudget = own?.summary ? (shared?.summary && Number.isFinite(available) ? Math.floor(available * 0.6) : available) : 0;
  const sharedBudget = shared?.summary ? (Number.isFinite(available) ? available - ownBudget : available) : 0;
  let out = "";
  if (own?.summary) {
    const text = summaryWithinBudget(own.summary, ownBudget);
    if (text) out += ownPrefix + text + ownSuffix;
  }
  if (shared?.summary) {
    const text = summaryWithinBudget(shared.summary, sharedBudget, "\n（共享摘要已截断；请向主 agent 请求细节。）");
    if (text) out += sharedPrefix + text;
  }
  return out;
}
