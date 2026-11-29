/**
 * Token 数量的统一展示格式（消费可见性：每轮角标、输入栏今日/本月汇总、
 * 账户与用量页）。纯展示 helper，无任何请求/状态。
 *
 * 规则：< 1 万用千分位精确值（1,234）；>= 1 万用 k/M 紧凑值（12.3k / 1.2M），
 * 与产品文案「今日 12.3k tokens」一致。负值/非法值按 0 处理。
 */
export function formatTokenCount(tokens: number): string {
  if (!Number.isFinite(tokens)) return "0";
  const value = Math.max(0, Math.round(tokens));
  if (value < 10_000) return value.toLocaleString("zh-CN");
  if (value < 1_000_000) {
    const k = value / 1000;
    // 999,999 → 1000k 不合理，直接进位到 M。
    if (k >= 999.5) return "1M";
    return (k >= 100 ? Math.round(k) : Math.round(k * 10) / 10) + "k";
  }
  const m = value / 1_000_000;
  return (m >= 100 ? Math.round(m) : Math.round(m * 10) / 10) + "M";
}

/** 输入/输出拆分文案（缺失一侧时只展示已知侧）。 */
export function formatTokenSplit(inputTokens?: number, outputTokens?: number): string | null {
  const parts: string[] = [];
  if (inputTokens !== undefined) parts.push("输入 " + formatTokenCount(inputTokens));
  if (outputTokens !== undefined) parts.push("输出 " + formatTokenCount(outputTokens));
  return parts.length > 0 ? parts.join(" · ") : null;
}
