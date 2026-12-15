import { describe, expect, it } from "vitest";
import { bootstrapMeanCI, mean, percentile, seedFromString } from "./src/stats.js";

/** 统计工具单测：分位数、均值、bootstrap 置信区间与确定性。 */

describe("percentile / mean", () => {
  it("线性插值分位数与空数组", () => {
    expect(percentile([], 0.5)).toBeNull();
    expect(percentile([10], 0.95)).toBe(10);
    expect(percentile([1, 2, 3, 4], 0.5)).toBe(2.5);
    expect(percentile([1, 2, 3, 4], 0.95)).toBeCloseTo(3.85, 10);
    expect(mean([])).toBeNull();
    expect(mean([1, 2, 3])).toBe(2);
  });
});

describe("bootstrapMeanCI", () => {
  it("样本 <2 时返回 null", () => {
    expect(bootstrapMeanCI([])).toBeNull();
    expect(bootstrapMeanCI([0.5])).toBeNull();
  });

  it("区间包住点估计，且相同输入/种子结果可复现", () => {
    const values = [0, 1, 0, 1, 1, 0, 1, 1, 0, 1];
    const first = bootstrapMeanCI(values, { samples: 500, seed: seedFromString("dense|recall@5") });
    const second = bootstrapMeanCI(values, { samples: 500, seed: seedFromString("dense|recall@5") });
    expect(first).not.toBeNull();
    expect(first?.low).toBeLessThanOrEqual(first?.mean ?? 0);
    expect(first?.high).toBeGreaterThanOrEqual(first?.mean ?? 0);
    expect(second).toEqual(first);
  });
});
