import type { AgentEvalRunMode, LoadedAgentEvalConfig } from "./config.js";
import { loadAgentTasks, type AgentEvalTask } from "./dataset.js";
import { evaluateTask } from "./evaluate.js";
import { AgentEvalJudge } from "./judge.js";
import {
  allGatesPassed,
  computeMetrics,
  evaluateGate,
  type AgentEvalMetrics,
  type GateResult,
  type TaskRunResult,
} from "./metrics.js";
import {
  readAgentRecording,
  recordingPath,
  summarizeAgentRecording,
  writeAgentRecording,
  type AgentRunSummary,
} from "./replay.js";
import { createHttpAgentRunner, type AgentRunner } from "./live.js";

/**
 * 执行器：replay（读录制，确定性、零 token）与 live（调已运行的 app-ts 并录制）。
 *
 * 每个任务：取帧流 -> 摘要 -> 规则/工具/产物/交互断言 ->（可选）judge；
 * 全部完成后聚合指标并按 config.thresholds / judge.minScore 判定门禁。
 */

export interface RunAgentEvalOptions {
  config: LoadedAgentEvalConfig;
  /** 缺省 = 从 config.dataset.path 加载 */
  tasks?: AgentEvalTask[];
  /** 覆盖 config.run.mode（CLI --mode） */
  mode?: AgentEvalRunMode;
  /** live 执行器注入（测试 / 自定义 HTTP 客户端）；缺省 = createHttpAgentRunner */
  runner?: AgentRunner;
  /** judge 注入（测试）；缺省按 config.judge 构造 */
  judge?: AgentEvalJudge;
  signal?: AbortSignal;
  onProgress?: (result: TaskRunResult, index: number, total: number) => void;
}

export interface AgentEvalRunOutcome {
  mode: AgentEvalRunMode;
  results: TaskRunResult[];
  metrics: AgentEvalMetrics;
  gates: GateResult[];
  /**
   * 门禁通过 且 所有任务通过。
   * 说明：即使 thresholds 为空（不额外卡成功率），失败任务也会让本值为 false
   * （CI 语义）；只想出报告可用 CLI --report-only。
   */
  allPassed: boolean;
}

function doneToolCount(summary: AgentRunSummary): number {
  return summary.toolCalls.filter((call) => call.status === "done").length;
}

function failedResult(
  task: AgentEvalTask,
  agentName: string,
  checkName: string,
  detail: string,
  recordingPathValue?: string,
): TaskRunResult {
  return {
    taskId: task.id,
    agent: agentName,
    tags: task.tags ?? [],
    passed: false,
    checks: [{ name: checkName, ok: false, detail }],
    toolSelectionScore: 0,
    steps: 0,
    toolCalls: 0,
    tokens: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    durationMs: 0,
    ...(recordingPathValue ? { recordingPath: recordingPathValue } : {}),
  };
}

async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      results[index] = await worker(items[index] as T, index);
    }
  });
  await Promise.all(workers);
  return results;
}

export async function runAgentEval(options: RunAgentEvalOptions): Promise<AgentEvalRunOutcome> {
  const { config } = options;
  const tasks = options.tasks ?? loadAgentTasks(config);
  const mode = options.mode ?? config.run.mode;
  const runner = mode === "live" ? options.runner ?? createHttpAgentRunner({ config }) : null;
  const judge =
    options.judge ??
    (config.judge.enabled && config.metrics.includes("judge") ? new AgentEvalJudge({ config }) : null);

  let judgeUsed = 0;

  const runTask = async (task: AgentEvalTask): Promise<TaskRunResult> => {
    const startedAt = Date.now();
    const agentName = task.agent ?? config.agent.name;

    let frames;
    let summary: AgentRunSummary;
    let recordingPathValue: string | undefined;
    try {
      if (mode === "replay") {
        if (!config.dataset.replayDir) {
          throw new Error("run.mode=replay 但 dataset.replayDir 未配置");
        }
        recordingPathValue = recordingPath(config, task.id);
        frames = readAgentRecording(config, task.id);
        summary = summarizeAgentRecording(frames);
      } else {
        if (!runner) throw new Error("live 模式缺少 AgentRunner");
        const collected: Parameters<typeof summarizeAgentRecording>[0] = [];
        try {
          for await (const frame of runner.run(task, options.signal)) collected.push(frame);
        } finally {
          if (config.dataset.replayDir && collected.length > 0) {
            recordingPathValue = writeAgentRecording(config, task.id, collected);
          }
        }
        summary = summarizeAgentRecording(collected);
      }
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      return {
        ...failedResult(task, agentName, mode === "replay" ? "recording" : "run", detail, recordingPathValue),
        durationMs: Date.now() - startedAt,
      };
    }

    const evaluation = evaluateTask(task.expect, summary);
    const result: TaskRunResult = {
      taskId: task.id,
      agent: agentName,
      tags: task.tags ?? [],
      passed: evaluation.passed,
      checks: evaluation.checks,
      toolSelectionScore: evaluation.toolSelectionScore,
      steps: summary.maxStep,
      toolCalls: doneToolCount(summary),
      tokens: { ...summary.usage },
      durationMs: Date.now() - startedAt,
      ...(recordingPathValue ? { recordingPath: recordingPathValue } : {}),
    };

    const shouldJudge =
      judge !== null &&
      judge.enabled &&
      config.metrics.includes("judge") &&
      task.expect.judge?.enabled !== false &&
      (config.judge.maxCases === 0 || judgeUsed < config.judge.maxCases);
    if (shouldJudge) {
      judgeUsed += 1;
      try {
        result.judge = await judge.judge(task, summary);
      } catch (err) {
        result.judgeError = err instanceof Error ? err.message : String(err);
      }
    }
    return result;
  };

  const results: TaskRunResult[] = [];
  const total = tasks.length;
  let finished = 0;
  const collected = await mapWithConcurrency(tasks, config.run.concurrency, async (task) => {
    const result = await runTask(task);
    finished += 1;
    options.onProgress?.(result, finished, total);
    return result;
  });
  results.push(...collected);

  const metrics = computeMetrics(results);
  const gates = evaluateGate(config, metrics);
  const allPassed = allGatesPassed(gates) && results.every((result) => result.passed);
  return { mode, results, metrics, gates, allPassed };
}
