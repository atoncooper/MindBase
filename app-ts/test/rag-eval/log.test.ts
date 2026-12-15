import { describe, expect, it } from "vitest";
import { createProgressReporter, formatDuration } from "./src/log.js";

describe("createProgressReporter", () => {
  it("按百分比/时间阈值输出，完成时必出", () => {
    const lines: string[] = [];
    let now = 0;
    const report = createProgressReporter("variant=dense", 100, 0, {
      now: () => now,
      log: (line) => lines.push(line),
      intervalMs: 15000,
      percentStep: 0.02,
    });
    now = 1000;
    report(1, 0);
    expect(lines).toHaveLength(0);

    now = 2000;
    report(2, 0, "case=c-1");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("2/100");
    expect(lines[0]).toContain("2.0%");
    expect(lines[0]).toContain("剩余=");

    now = 5000;
    report(100, 0);
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain("100/100");
  });

  it("时间到也会输出（不必等百分比）", () => {
    const lines: string[] = [];
    let now = 0;
    const report = createProgressReporter("x", 10000, 0, {
      now: () => now,
      log: (line) => lines.push(line),
      intervalMs: 10000,
      percentStep: 0.5,
    });
    now = 20000;
    report(3, 1, "case=x");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("失败=1");
  });

  it("formatDuration", () => {
    expect(formatDuration(45_200)).toBe("45.2s");
    expect(formatDuration(83_000)).toBe("1m23s");
  });
});
