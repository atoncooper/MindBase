/**
 * 评测进度日志（写 stderr，避免污染 stdout 的 CLI 摘要）。
 *
 * 进度按「时间间隔 + 百分比步长」双阈值触发：默认最多 15 秒或 2% 打一行，
 * 长跑（几千条 case）不会出现长时间无日志；调用方可注入时钟/日志函数做单测。
 */

const PREFIX = "[rag-eval]";

/** 追加一行评测日志。 */
export function logEval(message: string): void {
  process.stderr.write(PREFIX + " " + message + "\n");
}

/** 毫秒 → 人类可读（如 1m23s / 45.2s）。 */
export function formatDuration(ms: number): string {
  const seconds = ms / 1000;
  if (seconds < 60) return seconds.toFixed(1) + "s";
  const minutes = Math.floor(seconds / 60);
  const rest = Math.round(seconds - minutes * 60);
  return minutes + "m" + rest + "s";
}

export interface ProgressReporterOptions {
  /** 两次日志的最小时间间隔（毫秒，默认 15000） */
  intervalMs?: number;
  /** 进度百分比步长（默认 0.02 = 2%） */
  percentStep?: number;
  /** 时钟注入（单测用） */
  now?: () => number;
  /** 日志输出（缺省写 stderr；录制时同时写 reports/record.log） */
  log?: (message: string) => void;
}

/**
 * 创建进度回调：done=已完成数，failed=失败数，detail=额外上下文。
 * 满足「时间到」或「百分比步进」任一条件时输出；完成时必出。
 */
export function createProgressReporter(
  label: string,
  total: number,
  startedAt = Date.now(),
  options: ProgressReporterOptions = {},
): (done: number, failed: number, detail?: string) => void {
  const intervalMs = Math.max(1, options.intervalMs ?? 15000);
  const percentStep = Math.min(1, Math.max(0.001, options.percentStep ?? 0.02));
  const step = Math.max(1, Math.ceil(total * percentStep));
  const now = options.now ?? Date.now;
  const write = options.log ?? logEval;
  let lastLogAt = startedAt;
  let lastDone = 0;

  return (done: number, failed: number, detail?: string): void => {
    const current = now();
    const finished = total === 0 || done >= total;
    if (!finished && done > 0 && done - lastDone < step && current - lastLogAt < intervalMs) return;
    if (!finished && done <= 0) return;
    lastLogAt = current;
    lastDone = done;
    const elapsed = Math.max(0, current - startedAt);
    const rate = done > 0 && elapsed > 0 ? done / (elapsed / 1000) : 0;
    const eta = rate > 0 ? ((total - done) / rate) * 1000 : 0;
    const percent = total > 0 ? ((done / total) * 100).toFixed(1) + "%" : "100%";
    write(
      label +
        " " + done + "/" + total + "（" + percent + "）" +
        " 失败=" + failed +
        " 用时 " + formatDuration(elapsed) +
        (done < total ? " 剩余=" + formatDuration(eta) : "") +
        (detail ? " " + detail : ""),
    );
  };
}
