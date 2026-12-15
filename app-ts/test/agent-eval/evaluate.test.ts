import { describe, expect, it } from "vitest";
import { evaluateTask, evaluateRule, toolSelectionScore } from "./src/evaluate.js";
import type { AgentRunSummary } from "./src/replay.js";

/** 规则/工具断言求值单测（纯函数、离线）。 */

function summary(overrides: Partial<AgentRunSummary> = {}): AgentRunSummary {
  return {
    text: "",
    reasoning: "",
    toolCalls: [],
    artifactKinds: [],
    sourceCount: 0,
    interactionKinds: [],
    errors: [],
    maxStep: 0,
    hasDone: true,
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    ...overrides,
  };
}

function done(tool: string): AgentRunSummary["toolCalls"][number] {
  return { tool, status: "done" };
}

describe("evaluateTools / toolSelectionScore", () => {
  it("mustCall 只认已完成调用；start-only 不算", () => {
    const started = summary({ toolCalls: [{ tool: "vector_search", status: "start" }] });
    expect(toolSelectionScore({ mustCall: ["vector_search"] }, started)).toBe(0);

    const finished = summary({ toolCalls: [done("vector_search")] });
    expect(toolSelectionScore({ mustCall: ["vector_search"] }, finished)).toBe(1);

    const task = evaluateTask({ tools: { mustCall: ["vector_search"] } }, finished);
    expect(task.passed).toBe(true);
  });

  it("mustNotCall 违规 / allow 越界 → 得分 0", () => {
    expect(
      toolSelectionScore(
        { mustNotCall: ["run_code"] },
        summary({ toolCalls: [{ tool: "run_code", status: "start" }] }),
      ),
    ).toBe(0);
    expect(
      toolSelectionScore({ allow: ["vector_search"] }, summary({ toolCalls: [done("web_search")] })),
    ).toBe(0);
  });

  it("部分覆盖按比例计分", () => {
    expect(
      toolSelectionScore({ mustCall: ["a", "b"] }, summary({ toolCalls: [done("a")] })),
    ).toBe(0.5);
  });

  it("无工具期望 = 1", () => {
    expect(toolSelectionScore(undefined, summary())).toBe(1);
  });
});

describe("evaluateRule", () => {
  const ok = (rule: string, s: AgentRunSummary) => evaluateRule(rule, s).ok;

  it("基础规则", () => {
    expect(ok("text_non_empty", summary({ text: "答案" }))).toBe(true);
    expect(ok("text_non_empty", summary({ text: "  " }))).toBe(false);
    expect(ok("no_error", summary())).toBe(true);
    expect(ok("no_error", summary({ errors: ["boom"] }))).toBe(false);
    expect(ok("must_cite_sources", summary({ sourceCount: 1 }))).toBe(true);
    expect(ok("must_cite_sources", summary())).toBe(false);
    expect(ok("has_interaction", summary({ interactionKinds: ["clarify"] }))).toBe(true);
    expect(ok("has_interaction", summary())).toBe(false);
  });

  it("文本包含/排除", () => {
    expect(ok("text_contains:分块", summary({ text: "分块目标 750" }))).toBe(true);
    expect(ok("text_contains:分块", summary({ text: "其他" }))).toBe(false);
    expect(ok("text_not_contains:视频", summary({ text: "只讲文档" }))).toBe(true);
    expect(ok("text_not_contains:视频", summary({ text: "视频内容" }))).toBe(false);
  });

  it("artifact / 工具调用次数 / 步数", () => {
    const s = summary({
      artifactKinds: ["file", "quiz"],
      toolCalls: [done("a"), done("b")],
      maxStep: 3,
    });
    expect(ok("artifact:file", s)).toBe(true);
    expect(ok("artifact:quiz_grading", s)).toBe(false);
    expect(ok("min_tool_calls:2", s)).toBe(true);
    expect(ok("min_tool_calls:3", s)).toBe(false);
    expect(ok("max_tool_calls:2", s)).toBe(true);
    expect(ok("max_tool_calls:1", s)).toBe(false);
    expect(ok("max_steps:3", s)).toBe(true);
    expect(ok("max_steps:2", s)).toBe(false);
  });

  it("未知规则防御性失败", () => {
    const result = evaluateRule("manual_review", summary());
    expect(result.ok).toBe(false);
    expect(result.detail).toContain("未知规则");
  });
});

describe("evaluateTask", () => {
  it("全部通过", () => {
    const result = evaluateTask(
      {
        tools: { mustCall: ["vector_search"] },
        artifacts: ["file"],
        rules: ["text_non_empty", "must_cite_sources"],
      },
      summary({ text: "答案", sourceCount: 2, artifactKinds: ["file"], toolCalls: [done("vector_search")] }),
    );
    expect(result.passed).toBe(true);
    expect(result.checks.every((check) => check.ok)).toBe(true);
  });

  it("任一失败即任务失败，并暴露失败明细", () => {
    const result = evaluateTask(
      { rules: ["text_non_empty", "no_error"], interaction: "clarify" },
      summary({ text: "答案", errors: ["boom"] }),
    );
    expect(result.passed).toBe(false);
    const failed = result.checks.filter((check) => !check.ok).map((check) => check.name);
    expect(failed).toContain("rule:no_error");
    expect(failed).toContain("interaction");
  });
});
