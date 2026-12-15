import { describe, expect, it } from "vitest";
import { formatAgentProgress, formatDuration } from "./src/log.js";

describe("agent-eval log", () => {
  it("formatDuration", () => {
    expect(formatDuration(45_200)).toBe("45.2s");
    expect(formatDuration(83_000)).toBe("1m23s");
  });

  it("formatAgentProgress 含进度/失败/ETA", () => {
    const text = formatAgentProgress(3, 17, 1, 60_000);
    expect(text).toContain("3/17");
    expect(text).toContain("失败=1");
    expect(text).toContain("剩余=");
  });
});
