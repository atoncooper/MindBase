import type { LoadedAgentEvalConfig } from "./config.js";
import type { JudgeOutcome } from "./judge.js";
import type { CheckResult } from "./evaluate.js";
import { bootstrapMeanCi, bootstrapSuccessRateCi, percentile } from "./stats.js";

/** 指标聚合 + 门禁判定（纯函数）。 */

export interface TaskRunResult {
  taskId: string;
  agent: string;
  tags: string[];
  /** 规则/工具/产物/交互全部通过 */
  passed: boolean;
  checks: CheckResult[];
  /** 工具选择得分 0–1 */
  toolSelectionScore: number;
  /** 最大 step 序号 */
  steps: number;
  /** 已完成工具调用次数 */
  toolCalls: number;
  /** 已开始（start 帧）的工具调用数 */
  toolCallsStarted: number;
  /** 未完成（start 无 done）的工具调用数 */
  unfinishedToolCalls: number;
  /** 运行期间 error 帧数（工具/模型/系统错误都会进 errors） */
  runErrorCount: number;
  /** 失败分类（rule/tool/artifact/interaction/budget/run/timeout）；通过时缺省。 */
  failureCategory?: string;
  tokens: { inputTokens: number; outputTokens: number; totalTokens: number };
  durationMs: number;
  recordingPath?: string;
  judge?: JudgeOutcome;
  judgeError?: string;
}

/** 分组维度指标（agent / tag）。 */
export interface GroupMetrics {
  total: number;
  passed: number;
  successRate: number;
  toolSelectionRate: number;
  avgSteps: number;
  avgTokens: number;
  avgDurationMs: number;
}

/** 任务耗时汇总（毫秒；仅统计 durationMs > 0 的任务）。 */
export interface LatencyMetrics {
  meanMs: number;
  p50Ms: number;
  p95Ms: number;
}

/** token 成本汇总（input/output/total）。 */
export interface TokenMetrics {
  avgInputTokens: number;
  avgOutputTokens: number;
  avgTotalTokens: number;
  p50TotalTokens: number;
  p95TotalTokens: number;
  totalInputTokens: number;
  totalOutputTokens: number;
}

export interface AgentEvalMetrics {
  totalTasks: number;
  passedTasks: number;
  /** 工具调用完成率 = done / started；无工具调用时为 1。 */
  toolCompletionRate: number;
  /** 未完成工具调用数（start 无 done，通常代表中断/异常）。 */
  unfinishedToolCalls: number;
  /** 含 error 帧的任务数。 */
  runErrorTasks: number;
  /** error 帧总数。 */
  errorFrameCount: number;
  /** 基础设施失败任务数（error 帧 / failureCategory=run，例如上游 400、超时）。 */
  infraErrorTasks: number;
  /** 排除基础设施失败后的有效任务数。 */
  validTasks: number;
  /** 有效任务中通过的数量。 */
  validPassedTasks: number;
  /** 有效任务成功率（validTasks=0 时为 0）；排除基础设施失败后的质量口径。 */
  validTaskSuccessRate: number;
  /** 断言通过率（按 check 名称/前缀分组）。 */
  checkPassRate: Record<string, { total: number; passed: number; rate: number }>;
  /** 失败分类计数（rule/tool/artifact/interaction/budget/run/timeout）。 */
  failureTaxonomy: Record<string, number>;
  /** 任务成功率（全部断言通过） */
  taskSuccessRate: number;
  /** 工具选择平均得分 */
  toolSelectionRate: number;
  avgSteps: number;
  avgToolCalls: number;
  avgTokens: number;
  /** 任务耗时分布 */
  latency: LatencyMetrics;
  /** token 成本分布 */
  tokens: TokenMetrics;
  /** judge 均值（无 judge case 时为 null） */
  judgeAverage: number | null;
  judgeCases: number;
  /** judge 调用失败数（answerError/judgeError）。 */
  judgeErrors: number;
  /** taskSuccessRate 的 bootstrap 95% CI（确定性种子） */
  successRateCi: { lower: number; upper: number };
  /** toolSelectionRate 的 bootstrap 95% CI */
  toolSelectionCi: { lower: number; upper: number };
  /** judge 均值的 bootstrap 95% CI；无 judge case 时为 null */
  judgeCi: { lower: number; upper: number } | null;
  perAgent: Record<string, GroupMetrics>;
  perTag: Record<string, GroupMetrics>;
}

export interface GateResult {
  metric: string;
  threshold: number;
  actual: number;
  ok: boolean;
}

function rate(passed: number, total: number): number {
  return total === 0 ? 0 : passed / total;
}

export function computeMetrics(results: TaskRunResult[]): AgentEvalMetrics {
  const total = results.length;
  const passed = results.filter((result) => result.passed).length;
  const isInfra = (result: TaskRunResult): boolean =>
    result.runErrorCount > 0 || result.failureCategory === "run";
  const judges = results
    .filter((result) => result.judge !== undefined && !isInfra(result))
    .map((result) => result.judge as JudgeOutcome);
  const judgeValues = judges.map((judge) => judge.score);
  const sum = (pick: (result: TaskRunResult) => number): number =>
    total === 0 ? 0 : results.reduce((acc, result) => acc + pick(result), 0) / total;

  const durations = results.map((result) => result.durationMs).filter((value) => value > 0);
  const totalTokens = results.map((result) => result.tokens.totalTokens);
  const inputTokens = results.map((result) => result.tokens.inputTokens);
  const outputTokens = results.map((result) => result.tokens.outputTokens);

  const group = (keyOf: (result: TaskRunResult) => string[]): Record<string, GroupMetrics> => {
    const buckets = new Map<
      string,
      { total: number; passed: number; toolSelection: number; steps: number; tokens: number; duration: number }
    >();
    for (const result of results) {
      for (const key of keyOf(result)) {
        const bucket = buckets.get(key) ?? {
          total: 0,
          passed: 0,
          toolSelection: 0,
          steps: 0,
          tokens: 0,
          duration: 0,
        };
        bucket.total += 1;
        if (result.passed) bucket.passed += 1;
        bucket.toolSelection += result.toolSelectionScore;
        bucket.steps += result.steps;
        bucket.tokens += result.tokens.totalTokens;
        bucket.duration += result.durationMs;
        buckets.set(key, bucket);
      }
    }
    const map: Record<string, GroupMetrics> = {};
    for (const [key, bucket] of buckets) {
      const count = Math.max(1, bucket.total);
      map[key] = {
        total: bucket.total,
        passed: bucket.passed,
        successRate: rate(bucket.passed, bucket.total),
        toolSelectionRate: bucket.toolSelection / count,
        avgSteps: bucket.steps / count,
        avgTokens: bucket.tokens / count,
        avgDurationMs: bucket.duration / count,
      };
    }
    return map;
  };

  const checksByKey = new Map<string, { total: number; passed: number }>();
  const checkKey = (name: string): string => {
    const parts = name.split(":");
    if (parts[0] === "rule" && parts.length > 1) return "rule:" + parts[1];
    if (parts[0] === "tools") return name;
    return name;
  };
  for (const result of results) {
    for (const check of result.checks) {
      const key = checkKey(check.name);
      const bucket = checksByKey.get(key) ?? { total: 0, passed: 0 };
      bucket.total += 1;
      if (check.ok) bucket.passed += 1;
      checksByKey.set(key, bucket);
    }
  }
  const checkPassRate: Record<string, { total: number; passed: number; rate: number }> = {};
  for (const [key, bucket] of checksByKey) {
    checkPassRate[key] = { total: bucket.total, passed: bucket.passed, rate: rate(bucket.passed, bucket.total) };
  }

  const failureTaxonomy: Record<string, number> = {};
  for (const result of results) {
    if (result.passed) continue;
    const category = result.failureCategory ?? "unknown";
    failureTaxonomy[category] = (failureTaxonomy[category] ?? 0) + 1;
  }

  const startedCalls = results.reduce((acc, result) => acc + result.toolCallsStarted, 0);
  const completedCalls = results.reduce((acc, result) => acc + result.toolCalls, 0);
  const validResults = results.filter((result) => !isInfra(result));
  const validPassed = validResults.filter((result) => result.passed).length;

  return {
    totalTasks: total,
    passedTasks: passed,
    toolCompletionRate: startedCalls === 0 ? 1 : completedCalls / startedCalls,
    unfinishedToolCalls: results.reduce((acc, result) => acc + result.unfinishedToolCalls, 0),
    runErrorTasks: results.filter((result) => result.runErrorCount > 0).length,
    errorFrameCount: results.reduce((acc, result) => acc + result.runErrorCount, 0),
    infraErrorTasks: total - validResults.length,
    validTasks: validResults.length,
    validPassedTasks: validPassed,
    validTaskSuccessRate: rate(validPassed, validResults.length),
    checkPassRate,
    failureTaxonomy,
    taskSuccessRate: rate(passed, total),
    toolSelectionRate: sum((result) => result.toolSelectionScore),
    avgSteps: sum((result) => result.steps),
    avgToolCalls: sum((result) => result.toolCalls),
    avgTokens: sum((result) => result.tokens.totalTokens),
    latency: {
      meanMs: durations.reduce((acc, value) => acc + value, 0) / Math.max(1, durations.length),
      p50Ms: percentile(durations, 0.5),
      p95Ms: percentile(durations, 0.95),
    },
    tokens: {
      avgInputTokens: inputTokens.reduce((acc, value) => acc + value, 0) / Math.max(1, total),
      avgOutputTokens: outputTokens.reduce((acc, value) => acc + value, 0) / Math.max(1, total),
      avgTotalTokens: sum((result) => result.tokens.totalTokens),
      p50TotalTokens: percentile(totalTokens, 0.5),
      p95TotalTokens: percentile(totalTokens, 0.95),
      totalInputTokens: inputTokens.reduce((acc, value) => acc + value, 0),
      totalOutputTokens: outputTokens.reduce((acc, value) => acc + value, 0),
    },
    judgeAverage: judges.length > 0 ? judgeValues.reduce((acc, score) => acc + score, 0) / judges.length : null,
    judgeCases: judges.length,
    judgeErrors: results.filter((result) => result.judgeError !== undefined).length,
    successRateCi: bootstrapSuccessRateCi(results),
    toolSelectionCi: bootstrapMeanCi(
      results.map((result) => result.toolSelectionScore),
      1000,
      20260102,
    ) ?? { lower: 0, upper: 0 },
    judgeCi: judgeValues.length > 0 ? bootstrapMeanCi(judgeValues, 1000, 20260103) : null,
    perAgent: group((result) => [result.agent]),
    perTag: group((result) => (result.tags.length > 0 ? result.tags : ["(untagged)"])),
  };
}

/**
 * 门禁：
 *  - thresholds（只允许 taskSuccess/toolSelection，config 已校验）：实际 ≥ 阈值;
 *  - judge.enabled 且 minScore > 0：判分均值 ≥ minScore 且至少有一个 case。
 */
export function evaluateGate(config: LoadedAgentEvalConfig, metrics: AgentEvalMetrics): GateResult[] {
  const gates: GateResult[] = [];
  for (const [metric, threshold] of Object.entries(config.thresholds)) {
    const actual =
      metric === "taskSuccess"
        ? metrics.taskSuccessRate
        : metric === "toolSelection"
          ? metrics.toolSelectionRate
          : metric === "toolCompletion"
            ? metrics.toolCompletionRate
            : 0;
    gates.push({ metric, threshold, actual, ok: actual >= threshold });
  }
  if (config.judge.enabled && config.judge.minScore > 0) {
    const actual = metrics.judgeAverage ?? 0;
    gates.push({
      metric: "judge",
      threshold: config.judge.minScore,
      actual,
      ok: metrics.judgeCases > 0 && actual >= config.judge.minScore,
    });
  }
  return gates;
}

export function allGatesPassed(gates: GateResult[]): boolean {
  return gates.every((gate) => gate.ok);
}
