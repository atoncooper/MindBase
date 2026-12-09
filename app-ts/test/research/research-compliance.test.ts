import { describe, expect, it } from "vitest";
import {
  evaluateCompliance,
  mergeRequirements,
  parseVenueRequirements,
  type ComplianceInput,
} from "../../src/services/research/compliance.js";
import type { AcademicLiteratureEntry } from "../../src/repository/academic.js";
import type { ResearchFigure } from "../../src/repository/research-artifacts.js";

/** One library entry with the required contract fields filled in. */
function entry(index: number, overrides: Partial<AcademicLiteratureEntry> = {}): AcademicLiteratureEntry {
  return {
    id: "lit-" + index,
    uid: "u1",
    projectId: "p1",
    citeKey: "ref" + index,
    title: "Paper " + index,
    authors: ["Author " + index],
    year: 2020 + (index % 5),
    source: "manual",
    verified: false,
    importedAt: 1_000,
    ...overrides,
  };
}

/** One figure row for the evaluator. */
function figure(id: string, kind: "figure" | "table"): ResearchFigure {
  return {
    id,
    uid: "u1",
    projectId: "p1",
    kind,
    key: id,
    title: id,
    createdAt: 1_000,
    updatedAt: 1_000,
  };
}

/** Document fixture: sections are plain title/content rows. */
function documentWith(sections: Array<{ key?: string; title: string; content: string }>, title = "稿件") {
  return {
    id: "doc-1",
    projectId: "p1",
    title,
    sections: sections.map((section, index) => ({
      key: section.key ?? "s" + index,
      title: section.title,
      content: section.content,
      order: index,
      updatedAt: 1_000,
    })),
  };
}

describe("parseVenueRequirements", () => {
  it("parses Chinese limits, style and declarations", () => {
    const requirements = parseVenueRequirements(
      "字数不超过 8000 字；页数 ≤ 12；图不超过 6 幅；表最多 3 个；参考文献不少于 30 篇；要求 IEEE 格式；双盲评审；需提供数据可用性声明、利益冲突声明与 CRediT 作者贡献。",
    );
    expect(requirements.wordLimitMax).toBe(8000);
    expect(requirements.pageLimitMax).toBe(12);
    expect(requirements.figureLimitMax).toBe(6);
    expect(requirements.tableLimitMax).toBe(3);
    expect(requirements.referenceLimitMin).toBe(30);
    expect(requirements.citationStyle).toBe("ieee");
    expect(requirements.anonymized).toBe(true);
    expect(requirements.requireDataAvailability).toBe(true);
    expect(requirements.requireConflictOfInterest).toBe(true);
    expect(requirements.requireCredit).toBe(true);
  });

  it("parses English phrasings and minimum word counts", () => {
    const requirements = parseVenueRequirements(
      "Manuscripts should be no more than 12 pages and at least 3000 words; no more than 8 figures; at least 25 references; APA style.",
    );
    expect(requirements.pageLimitMax).toBe(12);
    expect(requirements.wordLimitMin).toBe(3000);
    expect(requirements.figureLimitMax).toBe(8);
    expect(requirements.referenceLimitMin).toBe(25);
    expect(requirements.citationStyle).toBe("apa");
  });

  it("returns empty requirements for blank or rule-free text", () => {
    expect(parseVenueRequirements("")).toEqual({});
    expect(parseVenueRequirements("请按期刊官网要求排版。")).toEqual({});
  });
});

describe("mergeRequirements", () => {
  it("lets explicit values override parsed ones field by field", () => {
    const merged = mergeRequirements({ wordLimitMax: 8000, anonymized: true }, { wordLimitMax: 6000 });
    expect(merged.wordLimitMax).toBe(6000);
    expect(merged.anonymized).toBe(true);
  });
});

describe("evaluateCompliance", () => {
  it("fails length/figure checks and warns on a near reference limit", () => {
    const input: ComplianceInput = {
      document: documentWith([{ title: "引言", content: "[@ref1] " + "字".repeat(9000) }]),
      project: {
        title: "P",
        venueRequirements: "字数不超过 8000 字；图不超过 6 幅；参考文献不少于 30 篇。",
        citationStyle: "plain",
      },
      entries: Array.from({ length: 28 }, (_, index) => entry(index + 1)),
      figures: Array.from({ length: 7 }, (_, index) => figure("f" + index, "figure")),
      generatedAt: 1_700_000_000_000,
    };
    const report = evaluateCompliance(input);
    expect(report.passed).toBe(false);
    expect(report.metrics.wordCount).toBeGreaterThan(8000);
    expect(report.metrics.figureCount).toBe(7);
    expect(report.summary.failed).toBeGreaterThanOrEqual(2);
    const wordCheck = report.checks.find((check) => check.id === "word-count");
    expect(wordCheck?.status).toBe("fail");
    expect(wordCheck?.detail).toContain("8000");
    const figureCheck = report.checks.find((check) => check.id === "figure-count");
    expect(figureCheck?.status).toBe("fail");
    const referenceCheck = report.checks.find((check) => check.id === "reference-count");
    expect(referenceCheck?.status).toBe("fail");
  });

  it("passes when the manuscript satisfies the venue rules", () => {
    const text =
      "本文使用机器学习方法。数据可用性声明：数据可向作者申请。利益冲突声明：无。作者贡献（CRediT）：张三负责方法。";
    const input: ComplianceInput = {
      document: documentWith([
        { key: "abstract", title: "摘要", content: "摘要正文。" },
        { key: "intro", title: "引言", content: text },
        { key: "data", title: "数据可用性", content: "数据可向作者申请。" },
        { key: "coi", title: "利益冲突", content: "无利益冲突。" },
        { key: "credit", title: "作者贡献", content: "张三：方法；李四：实验。" },
      ]),
      project: {
        title: "P",
        venueRequirements:
          "字数不超过 8000 字；图不超过 6 幅；参考文献不少于 10 篇；匿名评审；需提供数据可用性声明、利益冲突声明、CRediT 作者贡献。",
        citationStyle: "plain",
      },
      entries: Array.from({ length: 12 }, (_, index) => entry(index + 1)),
      figures: [figure("f1", "figure")],
    };
    const report = evaluateCompliance(input);
    expect(report.passed).toBe(true);
    expect(report.checks.find((check) => check.id === "word-count")?.status).toBe("pass");
    expect(report.checks.find((check) => check.id === "anonymization")?.status).toBe("pass");
    expect(report.checks.find((check) => check.id === "data-availability")?.status).toBe("pass");
    expect(report.checks.find((check) => check.id === "credit")?.status).toBe("pass");
    expect(report.checks.find((check) => check.id === "reference-count")?.status).toBe("pass");
  });

  it("skips requirements that were never specified", () => {
    const report = evaluateCompliance({
      document: documentWith([{ title: "引言", content: "短正文。" }]),
      project: null,
    });
    expect(report.passed).toBe(true);
    expect(report.requirements).toEqual({});
    expect(report.checks.find((check) => check.id === "word-count")?.status).toBe("skip");
    expect(report.checks.find((check) => check.id === "page-estimate")?.status).toBe("pass");
    expect(report.checks.find((check) => check.id === "reference-count")?.status).toBe("warn");
  });

  it("counts [[fig:]] tokens when no figure rows were loaded", () => {
    const report = evaluateCompliance({
      document: documentWith([{ title: "引言", content: "见 [[fig:a]] 与 [[fig:b]]、[[table:t1]]。" }]),
      project: { title: "P", venueRequirements: "图不超过 1 幅；表不超过 1 个。" },
      figures: [],
    });
    expect(report.metrics.figureCount).toBe(2);
    expect(report.metrics.tableCount).toBe(1);
    expect(report.checks.find((check) => check.id === "figure-count")?.status).toBe("fail");
    expect(report.checks.find((check) => check.id === "table-count")?.status).toBe("pass");
  });

  it("flags suspected non-anonymous manuscripts", () => {
    const report = evaluateCompliance({
      document: documentWith([
        {
          title: "致谢",
          content: "联系邮箱 author@example.com；基金项目：国家自然科学基金（No. 12345）；Acknowledgements: thanks.",
        },
      ]),
      project: { title: "P", venueRequirements: "双盲评审。" },
    });
    const check = report.checks.find((item) => item.id === "anonymization");
    expect(check?.status).toBe("fail");
    expect(check?.detail).toContain("邮箱");
  });
});
