import { describe, expect, it } from "vitest";
import {
  checkLanguage,
  findSimilarityHits,
  type LanguageCheckReference,
  type LanguageCheckSection,
} from "../../src/services/research/language-check.js";

/** Section helper. */
function section(title: string, content: string): LanguageCheckSection {
  return { key: title.toLowerCase(), title, content };
}

const LONG_ZH = "这是一个非常长的句子".repeat(6) + "。";

describe("checkLanguage: sentence statistics", () => {
  it("flags long sentences and reports sentence statistics", () => {
    const report = checkLanguage({
      title: "测试",
      sections: [section("引言", LONG_ZH + "短句。")],
      options: { language: "zh", maxSentenceLength: 30 },
    });
    expect(report.language).toBe("zh");
    expect(report.summary.sentences).toBe(2);
    expect(report.summary.longSentenceCount).toBe(1);
    expect(report.issues.some((issue) => issue.category === "long-sentence")).toBe(true);
    expect(report.generatedAt).toBeTypeOf("number");
  });

  it("detects English long sentences by word count", () => {
    const sentence = Array.from({ length: 40 }, (_, index) => "word" + index).join(" ") + ".";
    const report = checkLanguage({
      title: "T",
      sections: [section("Intro", sentence)],
      options: { language: "en" },
    });
    expect(report.summary.longSentenceCount).toBe(1);
  });
});

describe("checkLanguage: passive voice", () => {
  it("warns when passive ratio exceeds the threshold", () => {
    const text = "结果被验证。数据被清洗。模型被训练。我们做了实验。";
    const report = checkLanguage({
      title: "T",
      sections: [section("方法", text)],
      options: { language: "zh", passiveRatioThreshold: 0.3, maxSentenceLength: 100 },
    });
    expect(report.summary.passiveRatio).toBeGreaterThan(0.3);
    expect(report.issues.some((issue) => issue.category === "passive-voice")).toBe(true);
  });
});

describe("checkLanguage: repetition and terminology", () => {
  it("flags adjacent repeated words (Chinese and English)", () => {
    const report = checkLanguage({
      title: "T",
      sections: [section("方法", "研究研究方法，the the model.")],
      options: { language: "zh", maxSentenceLength: 200 },
    });
    const repetition = report.issues.filter((issue) => issue.category === "repetition");
    expect(repetition.length).toBeGreaterThan(0);
  });

  it("flags glossary variants used alongside the canonical term", () => {
    const report = checkLanguage({
      title: "T",
      sections: [section("引言", "深度学习与深度神经网络均被使用。")],
      options: {
        language: "zh",
        maxSentenceLength: 200,
        glossary: [{ canonical: "深度学习", variants: ["深度神经网络"] }],
      },
    });
    const terminology = report.issues.find((issue) => issue.rule === "terminology");
    expect(terminology).toBeDefined();
    expect(terminology?.message).toContain("深度学习");
  });
});

describe("checkLanguage: mixed language and citation density", () => {
  it("flags missing spaces between Chinese and Latin text", () => {
    const report = checkLanguage({
      title: "T",
      sections: [section("方法", "使用Python和TensorFlow以及PyTorch和NumPy做实验，再用Pandas分析。")],
      options: { language: "zh", maxSentenceLength: 200 },
    });
    expect(report.issues.some((issue) => issue.category === "mixed-language")).toBe(true);
  });

  it("warns when a long document has no citations", () => {
    const report = checkLanguage({
      title: "T",
      sections: [section("引言", "研".repeat(400))],
      options: { language: "zh", maxSentenceLength: 1000 },
    });
    expect(report.issues.some((issue) => issue.rule === "citation-density-empty")).toBe(true);
    expect(report.summary.citationDensity).toBe(0);
  });

  it("counts citations for density and accepts precomputed keys", () => {
    const report = checkLanguage({
      title: "T",
      sections: [section("引言", "短正文。")],
      citationKeys: ["a", "b", "a"],
      options: { language: "zh" },
    });
    expect(report.summary.citationDensity).toBeGreaterThan(0);
  });
});

describe("findSimilarityHits / similarity integration", () => {
  it("ranks the closest abstract first with a high score", () => {
    const abstract =
      "We propose a deep learning method for citation recommendation using graph neural networks and evaluate it on three public datasets.";
    const references: LanguageCheckReference[] = [
      { id: "l1", citeKey: "a2024", title: "Graph Citation Recommendation", abstract },
      { id: "l2", citeKey: "b2020", title: "Unrelated Work", abstract: "A study of marine biology in the Pacific ocean." },
    ];
    const hits = findSimilarityHits(abstract + " " + abstract, references, { topN: 5, minSimilarity: 0.01 });
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0]?.citeKey).toBe("a2024");
    expect(hits[0]?.score).toBeGreaterThan(0.8);
  });

  it("reports similarity.enabled=false when similarity is disabled", () => {
    const report = checkLanguage({
      title: "T",
      sections: [section("引言", "正文。")],
      references: [{ title: "Ref", abstract: "some abstract text" }],
      options: { similarity: false },
    });
    expect(report.similarity.enabled).toBe(false);
    expect(report.similarity.top).toEqual([]);
  });

  it("adds a warning when the top hit is unusually similar", () => {
    const abstract = "deep learning citation recommendation graph neural networks public datasets evaluation";
    const report = checkLanguage({
      title: "T",
      sections: [section("引言", abstract + " " + abstract)],
      references: [{ id: "l1", title: "Ref", abstract }],
      options: { language: "en", similarity: true, minSimilarity: 0.01 },
    });
    expect(report.similarity.top[0]?.score).toBeGreaterThan(0.35);
    expect(report.issues.some((issue) => issue.category === "similarity")).toBe(true);
  });
});
