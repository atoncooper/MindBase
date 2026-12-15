/**
 * 有界并发执行工具（纯函数，无 I/O）。
 *
 * 用于评测录制/入库等 I/O 密集阶段：按输入顺序返回结果，单任务异常/超时
 * 不会中断其他任务；调用方据 TaskResult.error 决定是否记为失败。
 */

export interface TaskResult<R> {
  /** 输入数组下标。 */
  index: number;
  /** 成功时的返回值；失败时为 null。 */
  value: R | null;
  /** 失败原因；成功时为 null。 */
  error: unknown | null;
  /** 该任务耗时（毫秒）。 */
  durationMs: number;
}

export interface RunWithConcurrencyOptions {
  /** 同时在飞的任务数上限（>=1）。 */
  concurrency: number;
  /** 单任务超时（毫秒，<=0 = 不限制）。 */
  timeoutMs?: number;
  /** 每个任务完成时回调（用于进度日志）。 */
  onTaskDone?: (done: number, total: number, failed: number, result: TaskResult<unknown>) => void;
  /** 超时错误文案前缀。 */
  timeoutMessage?: string;
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return promise;
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(message + "（>" + timeoutMs + "ms）")), timeoutMs);
    // 超时后底层请求可能仍会落定；挂一个空 catch，避免 unhandledRejection。
    promise.catch(() => undefined);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

/**
 * 以固定并发度执行任务，结果按输入下标返回。
 * 任务失败/超时只记录在对应 TaskResult，不影响其他任务。
 */
export async function runWithConcurrency<T, R>(
  items: readonly T[],
  worker: (item: T, index: number) => Promise<R>,
  options: RunWithConcurrencyOptions,
): Promise<Array<TaskResult<R>>> {
  const total = items.length;
  const limit = Math.max(1, Math.min(Math.trunc(options.concurrency) || 1, total || 1));
  const results = new Array<TaskResult<R>>(total);
  const timeoutMs = options.timeoutMs ?? 0;
  const timeoutMessage = options.timeoutMessage ?? "任务超时";
  let nextIndex = 0;
  let done = 0;
  let failed = 0;

  async function runOne(): Promise<void> {
    for (;;) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= total) return;
      const startedAt = Date.now();
      let value: R | null = null;
      let error: unknown | null = null;
      try {
        value = await withTimeout(
          worker(items[index] as T, index),
          timeoutMs,
          timeoutMessage,
        );
      } catch (err) {
        error = err;
        failed += 1;
      }
      const result: TaskResult<R> = {
        index,
        value,
        error,
        durationMs: Date.now() - startedAt,
      };
      results[index] = result;
      done += 1;
      options.onTaskDone?.(done, total, failed, result as TaskResult<unknown>);
    }
  }

  await Promise.all(Array.from({ length: limit }, () => runOne()));
  return results;
}
