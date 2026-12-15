import { describe, expect, it } from "vitest";
import { normalizeAgentEvalConfig } from "./src/config.js";
import {
  allGatesPassed,
  computeMetrics,
  evaluateGate,
  type TaskRunResult,
} from "./src/metrics.js";
import { bootstrapSuccessRateCi } from "./src/stats.js";

/** 指标聚合 + 门禁单测（纯函数）。 */

function result(overrides: Partial<TaskRunResult> = {}): TaskRunResult {
  return {
    taskId: "t-1",
    agent: "main",
    tags: ["rag"],
    passed: true,
    checks: [],
    toolSelectionScore: 1,
    steps: 2,
    toolCalls: 1,
    toolCallsStarted: 1,
    unfinishedToolCalls: 0,
    runErrorCount: 0,
    tokens: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
    durationMs: 100,
    ...overrides,
  };
}

function config(overrides: Record<string, unknown> = {}) {
  return normalizeAgentEvalConfig(
    { version: 1, dataset: { path: "tasks.jsonl", replayDir: "replay" }, ...overrides },
    { configPath: "/tmp/agent-eval.config.yaml" },
  );
}

const base = { version: 1, dataset: { path: "tasks.jsonl", replayDir: "replay" } };

describe("computeMetrics", () => {
  it("聚合成功率/工具选择/步数/token/judge", () => {
    const results = [
      result({ taskId: "a", agent: "main", tags: ["rag"], judge: { score: 4, reason: "ok" } }),
      result({ taskId: "b", agent: "note", tags: ["note"], passed: false, toolSelectionScore: 0.5, steps: 4, tokens: { inputTokens: 200, outputTokens: 40, totalTokens: 240 }, judge: { score: 2, reason: "bad" } }),
    ];
    const metrics = computeMetrics(results);
    expect(metrics.totalTasks).toBe(2);
    expect(metrics.passedTasks).toBe(1);
    expect(metrics.taskSuccessRate).toBe(0.5);
    expect(metrics.toolSelectionRate).toBe(0.75);
    expect(metrics.avgSteps).toBe(3);
    expect(metrics.avgToolCalls).toBe(1);
    expect(metrics.avgTokens).toBe(180);
    expect(metrics.judgeAverage).toBe(3);
    expect(metrics.judgeCases).toBe(2);
    expect(metrics.perAgent.main).toMatchObject({ total: 1, passed: 1, successRate: 1 });
    expect(metrics.perAgent.note).toMatchObject({ total: 1, passed: 0, successRate: 0 });
    expect(metrics.perTag.rag).toMatchObject({ total: 1, passed: 1, successRate: 1 });
    expect(metrics.perTag.note).toMatchObject({ total: 1, passed: 0, successRate: 0 });
    expect(metrics.perAgent.main?.avgTokens).toBe(120);
    expect(metrics.perTag.note?.toolSelectionRate).toBeCloseTo(0.5, 10);
    expect(metrics.judgeErrors).toBe(0);
    expect(metrics.latency.p50Ms).toBe(100);
    expect(metrics.tokens.avgInputTokens).toBe(150);
    expect(metrics.tokens.totalOutputTokens).toBe(60);
  });

  it("空结果集不除零", () => {
    const metrics = computeMetrics([]);
    expect(metrics.totalTasks).toBe(0);
    expect(metrics.taskSuccessRate).toBe(0);
    expect(metrics.judgeAverage).toBeNull();
    expect(metrics.successRateCi).toEqual({ lower: 0, upper: 0 });
    expect(metrics.judgeCi).toBeNull();
    expect(metrics.latency).toEqual({ meanMs: 0, p50Ms: 0, p95Ms: 0 });
    expect(metrics.tokens.avgTotalTokens).toBe(0);
  });

  it("延迟/token/judgeErrors/CI 汇总", () => {
    const results = [
      result({ taskId: "a", durationMs: 100, tokens: { inputTokens: 10, outputTokens: 5, totalTokens: 15 }, judge: { score: 4, reason: "" } }),
      result({ taskId: "b", durationMs: 300, tokens: { inputTokens: 30, outputTokens: 15, totalTokens: 45 }, judgeError: "judge 失败" }),
    ];
    const metrics = computeMetrics(results);
    expect(metrics.latency.meanMs).toBe(200);
    expect(metrics.latency.p50Ms).toBe(200);
    expect(metrics.latency.p95Ms).toBeCloseTo(290, 6);
    expect(metrics.tokens.totalInputTokens).toBe(40);
    expect(metrics.tokens.totalOutputTokens).toBe(20);
    expect(metrics.tokens.avgTotalTokens).toBe(30);
    expect(metrics.judgeErrors).toBe(1);
    expect(metrics.judgeCi).not.toBeNull();
    expect(metrics.toolSelectionCi.lower).toBeLessThanOrEqual(metrics.toolSelectionCi.upper);
  });

  it("bootstrap CI 覆盖成功率且可复现", () => {
    const results = [result({ taskId: "a" }), result({ taskId: "b", passed: false })];
    const ci1 = bootstrapSuccessRateCi(results);
    const ci2 = bootstrapSuccessRateCi(results);
    expect(ci1).toEqual(ci2);
    expect(ci1.lower).toBeGreaterThanOrEqual(0);
    expect(ci1.upper).toBeLessThanOrEqual(1);
    expect(ci1.lower).toBeLessThanOrEqual(0.5);
    expect(ci1.upper).toBeGreaterThanOrEqual(0.5);
  });
});

describe("evaluateGate", () => {
  it("thresholds 按 taskSuccess/toolSelection 判定", () => {
    const metrics = computeMetrics([result(), result({ taskId: "b", passed: false, toolSelectionScore: 0.5 })]);
    const gates = evaluateGate(config({ thresholds: { taskSuccess: 0.6, toolSelection: 0.8 } }), metrics);
    expect(gates).toHaveLength(2);
    expect(gates[0]).toMatchObject({ metric: "taskSuccess", actual: 0.5, ok: false });
    expect(gates[1]).toMatchObject({ metric: "toolSelection", actual: 0.75, ok: false });
    expect(allGatesPassed(gates)).toBe(false);
  });

  it("judge.minScore 作为独立门禁；无 judge case 不通过", () => {
    const metrics = computeMetrics([result()]);
    const gates = evaluateGate(config({ judge: { enabled: true, model: "m", apiKey: "sk", minScore: 3 } }), metrics);
    expect(gates).toHaveLength(1);
    expect(gates[0]).toMatchObject({ metric: "judge", threshold: 3, actual: 0, ok: false });
  });

  it("judge 均值达标则通过", () => {
    const metrics = computeMetrics([result({ judge: { score: 4, reason: "" } })]);
    const gates = evaluateGate(config({ judge: { enabled: true, model: "m", apiKey: "sk", minScore: 3 } }), metrics);
    expect(gates[0]?.ok).toBe(true);
  });
});

describe("工具完成率 / 断言通过率 / 失败分类", () => {
  it("汇总 start-done 差、error 帧、check 通过率与失败分类", () => {
    const results = [
      result({
        taskId: "a",
        passed: false,
        toolCallsStarted: 2,
        toolCalls: 1,
        unfinishedToolCalls: 1,
        runErrorCount: 1,
        failureCategory: "rule",
        checks: [
          { name: "rule:text_non_empty", ok: false },
          { name: "tools.mustCall", ok: true },
        ],
      }),
      result({
        taskId: "b",
        toolCallsStarted: 1,
        toolCalls: 1,
        checks: [{ name: "rule:text_non_empty", ok: true }],
      }),
    ];
    const metrics = computeMetrics(results);
    expect(metrics.toolCompletionRate).toBeCloseTo(2 / 3, 6);
    expect(metrics.unfinishedToolCalls).toBe(1);
    expect(metrics.runErrorTasks).toBe(1);
    expect(metrics.errorFrameCount).toBe(1);
    expect(metrics.checkPassRate["rule:text_non_empty"]).toMatchObject({ total: 2, passed: 1, rate: 0.5 });
    expect(metrics.checkPassRate["tools.mustCall"]).toMatchObject({ total: 1, passed: 1, rate: 1 });
    expect(metrics.failureTaxonomy.rule).toBe(1);
  });
});

describe("基础设施失败与有效任务口径", () => {
  it("run/error 任务不计入 validTasks，成功率为有效任务口径", () => {
    const results = [
      result({ taskId: "a", passed: true }),
      result({ taskId: "b", passed: false, failureCategory: "run", runErrorCount: 1 }),
      result({ taskId: "c", passed: false, failureCategory: "tool" }),
    ];
    const metrics = computeMetrics(results);
    expect(metrics.infraErrorTasks).toBe(1);
    expect(metrics.validTasks).toBe(2);
    expect(metrics.validPassedTasks).toBe(1);
    expect(metrics.validTaskSuccessRate).toBe(0.5);
    expect(metrics.failureTaxonomy).toEqual({ run: 1, tool: 1 });
  });

  it("全部 infra 失败时 validTasks=0 不除零", () => {
    const metrics = computeMetrics([result({ passed: false, failureCategory: "run", runErrorCount: 1 })]);
    expect(metrics.validTasks).toBe(0);
    expect(metrics.validTaskSuccessRate).toBe(0);
  });

  it("judge 均值排除 infra 任务（失败跑没有有效答案）", () => {
    const metrics = computeMetrics([
      result({ judge: { score: 4, reason: "ok" } }),
      result({
        taskId: "b",
        passed: false,
        failureCategory: "run",
        runErrorCount: 1,
        judge: { score: 0, reason: "no answer" },
      }),
    ]);
    expect(metrics.judgeAverage).toBe(4);
    expect(metrics.judgeCases).toBe(1);
  });
});
