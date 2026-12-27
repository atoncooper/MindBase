import type { ConversationSummary } from "../repository/persistence.js";

/** Conservative estimated budget; UTF-8 bytes approximate tokens and over-reserve CJK. */
export function summaryBudgetFor(window: number, fraction: number, reserved: number, used: number): number {
  const safeWindow = Number.isFinite(window) && window > 0 ? Math.floor(window) : 8192;
  const safeFraction = Number.isFinite(fraction) ? Math.max(0, Math.min(1, fraction)) : 0.2;
  const safeReserved = Number.isFinite(reserved) ? Math.max(0, reserved) : 4096;
  const safeUsed = Number.isFinite(used) ? Math.max(0, used) : safeWindow;
  return Math.max(0, Math.min(Math.floor(safeWindow * safeFraction), safeWindow - safeReserved - safeUsed));
}

/** Conservative UTF-8-byte estimate; preserve the full stored summary. */
export function summaryWithinBudget(summary: string, budget: number, marker = "\n（摘要按本轮预算截断；可查找历史摘要检查点。）"): string {
  if (Buffer.byteLength(summary, "utf8") <= budget) return summary;
  if (budget < Buffer.byteLength(marker, "utf8")) return "";
  const available = Math.max(0, budget - Buffer.byteLength(marker, "utf8"));
  const points = Array.from(summary);
  let lo = 0, hi = points.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (Buffer.byteLength(points.slice(0, mid).join(""), "utf8") <= available) lo = mid;
    else hi = mid - 1;
  }
  return points.slice(0, lo).join("") + marker;
}

/**
 * Conversation-context recall belongs to the context layer (same philosophy as memory
 * and session docs): the rolling compressed summary of older turns is injected into the
 * system prompt, while the recent window is provided as raw history messages.
 */
export async function buildConversationSection(
  getSummary: (sessionId: string) => Promise<ConversationSummary | undefined>,
  sessionId: string | undefined,
  tokenBudget?: number,
): Promise<string> {
  if (!sessionId) return "";
  const s = await getSummary(sessionId).catch(() => undefined);
  if (!s?.summary) return "";
  const budget = tokenBudget === undefined ? Number.POSITIVE_INFINITY : Math.max(0, Math.floor(tokenBudget));
  const prefix = "\n## 对话上下文（更早轮次的摘要）\n";
  const suffix = "\n（最近几轮对话以原始消息另行提供）";
  const available = budget - Buffer.byteLength(prefix + suffix, "utf8");
  if (available <= 0) return "";
  const text = summaryWithinBudget(s.summary, available);
  if (!text) return "";
  return [
    prefix, text, suffix,
  ].join("");
}
