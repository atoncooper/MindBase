import { describe, expect, it } from "vitest";
import { normalizeAgentEvalConfig } from "./config.js";
import {
  allGatesPassed,
  bootstrapSuccessRateCi,
  computeMetrics,
  evaluateGate,
  type TaskRunResult,
} from "./metrics.js";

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
    expect(metrics.perAgent.main).toEqual({ total: 1, passed: 1, successRate: 1 });
    expect(metrics.perAgent.note).toEqual({ total: 1, passed: 0, successRate: 0 });
    expect(metrics.perTag.rag).toEqual({ total: 1, passed: 1, successRate: 1 });
    expect(metrics.perTag.note).toEqual({ total: 1, passed: 0, successRate: 0 });
  });

  it("空结果集不除零", () => {
    const metrics = computeMetrics([]);
    expect(metrics.totalTasks).toBe(0);
    expect(metrics.taskSuccessRate).toBe(0);
    expect(metrics.judgeAverage).toBeNull();
    expect(metrics.successRateCi).toEqual({ lower: 0, upper: 0 });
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
