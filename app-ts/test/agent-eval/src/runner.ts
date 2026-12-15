import { existsSync } from "node:fs";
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
import { mapWithConcurrency } from "./concurrency.js";
import type { SseFrame } from "../../../src/transport/sse.js";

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
  /** 断点续跑：已完成的 TaskRunResult（CLI 从 results journal 读取） */
  resumeResults?: TaskRunResult[];
  onProgress?: (result: TaskRunResult, index: number, total: number) => void;
  /** 每个新任务完成时回调（CLI 用于 append 结果日志） */
  onTaskResult?: (result: TaskRunResult, completed: number, total: number) => void;
  /** 长任务心跳（live 单任务可能跑几分钟；默认不启用） */
  onHeartbeat?: (completed: number, total: number, failed: number, elapsedMs: number) => void;
  heartbeatIntervalMs?: number;
  /** live 遇到 error 帧且没有任何已完成工具调用时的重试次数（默认 1；0=不重试）。 */
  infraRetries?: number;
  /** 基础设施错误重试间隔（毫秒；默认 500，测试可设 0）。 */
  infraRetryDelayMs?: number;
}

export interface AgentEvalRunOutcome {
  mode: AgentEvalRunMode;
  results: TaskRunResult[];
  metrics: AgentEvalMetrics;
  gates: GateResult[];
  /** 断点续跑复用的任务数。 */
  resumedTasks: number;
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

function categorizeCheck(name: string): string {
  if (name.startsWith("rule:")) return "rule";
  if (name.startsWith("tools.")) return "tool";
  if (name === "artifacts") return "artifact";
  if (name === "interaction") return "interaction";
  if (name === "agent.maxSteps") return "budget";
  return "unknown";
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
    toolCallsStarted: 0,
    unfinishedToolCalls: 0,
    runErrorCount: 0,
    failureCategory: detail.includes("超时") || checkName === "timeout" ? "timeout" : "run",
    tokens: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    durationMs: 0,
    ...(recordingPathValue ? { recordingPath: recordingPathValue } : {}),
  };
}

export async function runAgentEval(options: RunAgentEvalOptions): Promise<AgentEvalRunOutcome> {
  const { config } = options;
  const tasks = options.tasks ?? loadAgentTasks(config);
  const mode = options.mode ?? config.run.mode;
  const runner = mode === "live" ? options.runner ?? createHttpAgentRunner({ config }) : null;
  const maxInfraRetries = mode === "live" ? Math.max(0, options.infraRetries ?? 1) : 0;
  const infraRetryDelayMs = Math.max(0, options.infraRetryDelayMs ?? 500);
  const judge =
    options.judge ??
    (config.judge.enabled && config.metrics.includes("judge") ? new AgentEvalJudge({ config }) : null);

  let judgeUsed = 0;

  const runTask = async (task: AgentEvalTask): Promise<TaskRunResult> => {
    const startedAt = Date.now();
    const agentName = task.agent ?? config.agent.name;

    let summary: AgentRunSummary = summarizeAgentRecording([]);
    let recordingPathValue: string | undefined;
    try {
      if (mode === "replay") {
        if (!config.dataset.replayDir) {
          throw new Error("run.mode=replay 但 dataset.replayDir 未配置");
        }
        recordingPathValue = recordingPath(config, task.id);
        const frames = readAgentRecording(config, task.id);
        summary = summarizeAgentRecording(frames);
      } else {
        if (!runner) throw new Error("live 模式缺少 AgentRunner");
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), config.agent.timeoutMs);
        const signal = options.signal
          ? AbortSignal.any([options.signal, controller.signal])
          : controller.signal;
        let collected: SseFrame[] = [];
        try {
          for (let attempt = 0; ; attempt += 1) {
            collected = [];
            for await (const frame of runner.run(task, signal)) collected.push(frame);
            if (controller.signal.aborted) {
              throw new Error("任务超时（agent.timeoutMs=" + config.agent.timeoutMs + "）");
            }
            const attemptSummary = summarizeAgentRecording(collected);
            const completedTools = attemptSummary.toolCalls.filter((call) => call.status === "done").length;
            const canRetry =
              attemptSummary.errors.length > 0 &&
              completedTools === 0 &&
              attempt < maxInfraRetries &&
              !controller.signal.aborted;
            if (!canRetry) {
              summary = attemptSummary;
              break;
            }
            if (infraRetryDelayMs > 0) {
              await new Promise((resolve) => setTimeout(resolve, infraRetryDelayMs));
            }
          }
        } finally {
          clearTimeout(timer);
        }
        // 只允许"完整结束 + 无 error 帧"的跑覆盖 last-good 回放；
        // 上游 400/超时等失败跑不得污染 replay 基线（否则 replay 会稳定复现该故障）。
        const cleanRecording = summary.hasDone && summary.errors.length === 0;
        if (config.dataset.replayDir) {
          if (cleanRecording && collected.length > 0) {
            recordingPathValue = writeAgentRecording(config, task.id, collected);
          } else if (existsSync(recordingPath(config, task.id))) {
            recordingPathValue = recordingPath(config, task.id);
          }
        }
      }
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      return {
        ...failedResult(task, agentName, mode === "replay" ? "recording" : "run", detail, recordingPathValue),
        durationMs: Date.now() - startedAt,
      };
    }

    const evaluation = evaluateTask(task.expect, summary);
    const checks = [...evaluation.checks];
    let passed = evaluation.passed;
    if (summary.maxStep > config.agent.maxSteps) {
      passed = false;
      checks.push({
        name: "agent.maxSteps",
        ok: false,
        detail: "步数 " + summary.maxStep + " 超过上限 " + config.agent.maxSteps,
      });
    }
    const infraError = summary.errors.length > 0;
    if (infraError) {
      passed = false;
      checks.push({
        name: "run:infra",
        ok: false,
        detail: "运行期错误帧：" + summary.errors.join("; "),
      });
    }
    const startedToolCalls = summary.toolCalls.filter((call) => call.status === "start").length;
    const doneCalls = doneToolCount(summary);
    const firstFailedCheck = checks.find((check) => !check.ok);
    const result: TaskRunResult = {
      taskId: task.id,
      agent: agentName,
      tags: task.tags ?? [],
      passed,
      checks,
      // 基础设施失败不代表工具选择能力：不要用"无 mustCall 任务默认 1 分"抬高指标。
      toolSelectionScore: infraError ? 0 : evaluation.toolSelectionScore,
      steps: summary.maxStep,
      toolCalls: doneCalls,
      toolCallsStarted: startedToolCalls,
      unfinishedToolCalls: Math.max(0, startedToolCalls - doneCalls),
      runErrorCount: summary.errors.length,
      ...(infraError
        ? { failureCategory: "run" }
        : firstFailedCheck
          ? { failureCategory: categorizeCheck(firstFailedCheck.name) }
          : {}),
      tokens: { ...summary.usage },
      durationMs: Date.now() - startedAt,
      ...(recordingPathValue ? { recordingPath: recordingPathValue } : {}),
    };

    const shouldJudge =
      !infraError &&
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

  const total = tasks.length;
  const reusedById = new Map((options.resumeResults ?? []).map((result) => [result.taskId, result]));
  const results = new Array<TaskRunResult | undefined>(total);
  const taskIndex = new Map(tasks.map((task, index) => [task.id, index]));
  for (const result of reusedById.values()) {
    const index = taskIndex.get(result.taskId);
    if (index !== undefined) results[index] = result;
  }
  const pending = tasks.filter((task) => !reusedById.has(task.id));
  const resumedTasks = total - pending.length;
  let finished = resumedTasks;
  let failed = [...reusedById.values()].filter((result) => !result.passed).length;
  const startedAt = Date.now();
  let heartbeat: NodeJS.Timeout | undefined;
  if (options.onHeartbeat && pending.length > 0) {
    const intervalMs = Math.max(1000, options.heartbeatIntervalMs ?? 15000);
    heartbeat = setInterval(() => {
      try {
        options.onHeartbeat?.(finished, total, failed, Date.now() - startedAt);
      } catch {
        // 心跳日志失败不影响评测
      }
    }, intervalMs);
  }

  try {
    await mapWithConcurrency(pending, config.run.concurrency, async (task) => {
      const result = await runTask(task);
      const index = taskIndex.get(task.id);
      if (index !== undefined) results[index] = result;
      finished += 1;
      if (!result.passed) failed += 1;
      try {
        options.onTaskResult?.(result, finished, total);
      } catch {
        // 结果日志落盘失败不应中断评测；调用方负责记录告警
      }
      options.onProgress?.(result, finished, total);
      return result;
    });
  } finally {
    if (heartbeat !== undefined) clearInterval(heartbeat);
  }

  const finalResults = results
    .filter((result): result is TaskRunResult => result !== undefined);
  const metrics = computeMetrics(finalResults);
  const gates = evaluateGate(config, metrics);
  const allPassed = allGatesPassed(gates) && finalResults.every((result) => result.passed);
  return { mode, results: finalResults, metrics, gates, resumedTasks, allPassed };
}
