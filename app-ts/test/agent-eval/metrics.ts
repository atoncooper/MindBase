import type { LoadedAgentEvalConfig } from "./config.js";
import type { JudgeOutcome } from "./judge.js";
import type { CheckResult } from "./evaluate.js";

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
  tokens: { inputTokens: number; outputTokens: number; totalTokens: number };
  durationMs: number;
  recordingPath?: string;
  judge?: JudgeOutcome;
  judgeError?: string;
}

export interface AgentEvalMetrics {
  totalTasks: number;
  passedTasks: number;
  /** 任务成功率（全部断言通过） */
  taskSuccessRate: number;
  /** 工具选择平均得分 */
  toolSelectionRate: number;
  avgSteps: number;
  avgToolCalls: number;
  avgTokens: number;
  /** judge 均值（无 judge case 时为 null） */
  judgeAverage: number | null;
  judgeCases: number;
  /** taskSuccessRate 的 bootstrap 95% CI（确定性种子） */
  successRateCi: { lower: number; upper: number };
  perAgent: Record<string, { total: number; passed: number; successRate: number }>;
  perTag: Record<string, { total: number; passed: number; successRate: number }>;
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

/** 确定性 PRNG（bootstrap 可复现）。 */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** taskSuccessRate 的 bootstrap 95% CI（1000 次、固定种子，重跑可复现）。 */
export function bootstrapSuccessRateCi(
  results: TaskRunResult[],
  iterations = 1000,
  seed = 20260101,
): { lower: number; upper: number } {
  if (results.length === 0) return { lower: 0, upper: 0 };
  const rand = mulberry32(seed);
  const samples: number[] = [];
  for (let i = 0; i < iterations; i += 1) {
    let passed = 0;
    for (let j = 0; j < results.length; j += 1) {
      if (results[Math.floor(rand() * results.length)]?.passed) passed += 1;
    }
    samples.push(passed / results.length);
  }
  samples.sort((a, b) => a - b);
  const pick = (q: number): number => samples[Math.min(samples.length - 1, Math.floor(q * samples.length))] ?? 0;
  return { lower: pick(0.025), upper: pick(0.975) };
}

export function computeMetrics(results: TaskRunResult[]): AgentEvalMetrics {
  const total = results.length;
  const passed = results.filter((result) => result.passed).length;
  const judges = results.filter((result) => result.judge !== undefined).map((result) => result.judge as JudgeOutcome);
  const sum = (pick: (result: TaskRunResult) => number): number =>
    total === 0 ? 0 : results.reduce((acc, result) => acc + pick(result), 0) / total;

  const group = (
    keyOf: (result: TaskRunResult) => string[],
  ): Record<string, { total: number; passed: number; successRate: number }> => {
    const map: Record<string, { total: number; passed: number; successRate: number }> = {};
    for (const result of results) {
      for (const key of keyOf(result)) {
        const bucket = (map[key] ??= { total: 0, passed: 0, successRate: 0 });
        bucket.total += 1;
        if (result.passed) bucket.passed += 1;
      }
    }
    for (const bucket of Object.values(map)) bucket.successRate = rate(bucket.passed, bucket.total);
    return map;
  };

  return {
    totalTasks: total,
    passedTasks: passed,
    taskSuccessRate: rate(passed, total),
    toolSelectionRate: sum((result) => result.toolSelectionScore),
    avgSteps: sum((result) => result.steps),
    avgToolCalls: sum((result) => result.toolCalls),
    avgTokens: sum((result) => result.tokens.totalTokens),
    judgeAverage: judges.length > 0 ? judges.reduce((acc, judge) => acc + judge.score, 0) / judges.length : null,
    judgeCases: judges.length,
    successRateCi: bootstrapSuccessRateCi(results),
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
