import { describe, expect, it } from "vitest";
import { runWithConcurrency } from "./src/concurrency.js";

/** 有界并发执行器单测：并发上限、结果顺序、失败/超时隔离。 */

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("runWithConcurrency", () => {
  it("遵守并发上限且结果按输入顺序返回", async () => {
    let active = 0;
    let peak = 0;
    const items = [30, 5, 20, 10, 1, 15];
    const results = await runWithConcurrency(
      items,
      async (ms, index) => {
        active += 1;
        peak = Math.max(peak, active);
        await sleep(ms);
        active -= 1;
        return index * 10;
      },
      { concurrency: 3 },
    );

    expect(peak).toBeLessThanOrEqual(3);
    expect(peak).toBeGreaterThan(1);
    expect(results.map((result) => result.value)).toEqual([0, 10, 20, 30, 40, 50]);
    expect(results.every((result) => result.error === null)).toBe(true);
  });

  it("单个任务抛错不影响其他任务，错误记录在对应下标", async () => {
    const results = await runWithConcurrency(
      ["ok-1", "boom", "ok-2"],
      async (item) => {
        if (item === "boom") throw new Error("boom!");
        return item;
      },
      { concurrency: 2 },
    );
    expect(results.map((result) => result.value)).toEqual(["ok-1", null, "ok-2"]);
    expect(results[1]?.error).toBeInstanceOf(Error);
    expect((results[1]?.error as Error).message).toBe("boom!");
  });

  it("单任务超时被隔离：超时项有 error，其余项正常完成", async () => {
    const results = await runWithConcurrency(
      [10, 200],
      async (ms) => {
        await sleep(ms);
        return ms;
      },
      { concurrency: 2, timeoutMs: 50, timeoutMessage: "任务超时" },
    );
    expect(results[0]?.error).toBeNull();
    expect(results[0]?.value).toBe(10);
    expect(results[1]?.error).toBeInstanceOf(Error);
    expect((results[1]?.error as Error).message).toContain("任务超时");
  });

  it("空数组直接返回空结果", async () => {
    const results = await runWithConcurrency([], async () => 1, { concurrency: 4 });
    expect(results).toEqual([]);
  });
});
