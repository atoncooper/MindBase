/** Agent 评测日志：格式化与心跳（CLI 写 stderr + reports/agent-eval.log）。 */

export function formatDuration(ms: number): string {
  const seconds = Math.max(0, ms) / 1000;
  if (seconds < 60) return seconds.toFixed(1) + "s";
  const minutes = Math.floor(seconds / 60);
  const rest = Math.round(seconds - minutes * 60);
  return minutes + "m" + rest + "s";
}

/** 长任务心跳文案：进度、失败数、已用时间、ETA。 */
export function formatAgentProgress(
  completed: number,
  total: number,
  failed: number,
  elapsedMs: number,
): string {
  const percent = total > 0 ? ((completed / total) * 100).toFixed(1) + "%" : "100%";
  const rate = completed > 0 && elapsedMs > 0 ? completed / (elapsedMs / 1000) : 0;
  const eta = rate > 0 ? ((total - completed) / rate) * 1000 : 0;
  return (
    "[agent-eval] 进度 " + completed + "/" + total + "（" + percent + "）" +
    " 失败=" + failed +
    " 用时 " + formatDuration(elapsedMs) +
    (completed < total ? " 剩余=" + formatDuration(eta) : "")
  );
}
