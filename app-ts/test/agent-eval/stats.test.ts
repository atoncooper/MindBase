import { describe, expect, it } from "vitest";
import { bootstrapMeanCi, bootstrapSuccessRateCi, percentile } from "./src/stats.js";

describe("stats", () => {
  it("percentile 线性插值；空数组为 0", () => {
    expect(percentile([1, 2, 3], 0.5)).toBe(2);
    expect(percentile([1, 2, 3], 0.95)).toBeCloseTo(2.9, 10);
    expect(percentile([], 0.5)).toBe(0);
  });

  it("bootstrap 均值 CI 可复现且包含均值", () => {
    const first = bootstrapMeanCi([1, 2, 3, 4, 5]);
    const second = bootstrapMeanCi([1, 2, 3, 4, 5]);
    expect(first).toEqual(second);
    expect(first!.lower).toBeLessThanOrEqual(3);
    expect(first!.upper).toBeGreaterThanOrEqual(3);
    expect(bootstrapMeanCi([])).toBeNull();
  });

  it("成功率 CI 空结果为 0–0", () => {
    expect(bootstrapSuccessRateCi([])).toEqual({ lower: 0, upper: 0 });
    const ci = bootstrapSuccessRateCi([{ passed: true }, { passed: false }]);
    expect(ci.lower).toBeLessThanOrEqual(ci.upper);
  });
});
