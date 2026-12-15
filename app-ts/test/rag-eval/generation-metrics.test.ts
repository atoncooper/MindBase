import { describe, expect, it } from "vitest";
import { computeGenerationSummaries } from "./src/generation-metrics.js";
import type { RagEvalGenerationResult } from "./src/types.js";

function item(overrides: Partial<RagEvalGenerationResult>): RagEvalGenerationResult {
  return {
    variant: "dense",
    caseId: "case",
    answerable: true,
    expectedAnswerPoints: [],
    ...overrides,
  };
}

describe("computeGenerationSummaries", () => {
  it("汇总 F1/ROUGE/要点覆盖/禁止词/拒答", () => {
    const summaries = computeGenerationSummaries([
      item({
        caseId: "a",
        expectedAnswerPoints: ["北京是中国的首都"],
        referenceAnswer: "北京是中国的首都",
        answer: "北京是中国的首都。",
        negativeKeywords: ["上海"],
      }),
      item({
        caseId: "b",
        expectedAnswerPoints: ["上海是直辖市"],
        referenceAnswer: "上海是直辖市",
        answer: "上海是直辖市",
        negativeKeywords: ["上海"],
      }),
      item({
        caseId: "n1",
        answerable: false,
        answer: "资料中没有相关信息，无法回答。",
      }),
    ]);

    expect(summaries).toHaveLength(1);
    const summary = summaries[0]!;
    expect(summary.variant).toBe("dense");
    expect(summary.cases).toBe(3);
    expect(summary.answered).toBe(3);
    expect(summary.answerF1).toBeGreaterThan(0.9);
    expect(summary.answerRougeL).toBeGreaterThan(0.9);
    expect(summary.answerPointCoverage).toBeCloseTo(1, 10);
    expect(summary.negativeKeywordFree).toBeCloseTo(0.5, 10);
    expect(summary.refusalAccuracy).toBeCloseTo(1, 10);
    expect(summary.falseRefusalRate).toBeCloseTo(0, 10);
  });

  it("没有生成数据时所有指标为 null", () => {
    const summary = computeGenerationSummaries([item({ caseId: "x", contextRecall: 0.5 })])[0]!;
    expect(summary.answered).toBe(0);
    expect(summary.answerF1).toBeNull();
    expect(summary.refusalAccuracy).toBeNull();
    expect(summary.contextRecall).toBeCloseTo(0.5, 10);
  });
});
