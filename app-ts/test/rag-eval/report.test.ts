import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeRagEvalConfig, type LoadedRagEvalConfig } from "./src/config.js";
import {
  REPORT_HISTORY_NAME,
  REPORT_JSON_NAME,
  REPORT_MD_NAME,
  RagEvalBaselineError,
  buildRagEvalReport,
  loadRagEvalBaseline,
  renderRagEvalMarkdown,
  writeRagEvalReport,
} from "./src/report.js";
import type { RagEvalRunOutcome } from "./src/runner.js";

/**
 * 报告单测：覆盖度汇总、JSON/Markdown 渲染与落盘（临时目录），
 * 保证报告内容与评估结果一一对应、写文件位置来自 config.report。
 */

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "rag-eval-report-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeConfig(dir: string, reportFormats: Array<"json" | "markdown"> = ["json", "markdown"]): LoadedRagEvalConfig {
  return normalizeRagEvalConfig(
    {
      version: 1,
      dataset: { path: "./dataset/cases.jsonl", recordingsDir: "./dataset/recordings" },
      retrieval: {
        k: [2, 5],
        defaultK: 2,
        variants: [
          { id: "dense" },
          { id: "dense-rerank", rerank: true },
        ],
      },
      metrics: ["recall", "mrr"],
      thresholds: { "recall@2": 0.8 },
      run: { mode: "offline" },
      report: { formats: reportFormats, dir: "./reports" },
    },
    { configPath: join(dir, "rag-eval.config.yaml") },
  );
}

function makeOutcome(): RagEvalRunOutcome {
  return {
    mode: "offline",
    retrievalCases: 2,
    generationOnlyCases: 1,
    variants: [
      {
        variant: "dense",
        rerank: false,
        hybrid: false,
        cases: 2,
        recorded: 2,
        missing: 0,
        errors: 0,
        unknownCases: 1,
        metrics: { "recall@2": 0.5, "recall@5": 0.5, "mrr@2": 0.5, "mrr@5": 0.5 },
      },
      {
        variant: "dense-rerank",
        rerank: true,
        hybrid: false,
        cases: 2,
        recorded: 1,
        missing: 1,
        errors: 0,
        unknownCases: 0,
        metrics: { "recall@2": 1, "recall@5": 1, "mrr@2": 1, "mrr@5": 0.5 },
      },
    ],
    groups: [],
    results: [
      {
        variant: "dense",
        caseId: "q-1",
        query: "查询一",
        recorded: true,
        expectedCount: 1,
        rankedUploadUuids: ["u1"],
        metrics: { "recall@2": 1, "recall@5": 1, "mrr@2": 1, "mrr@5": 1 },
        firstHitRank: { "2": 1, "5": 1 },
        durationMs: 100,
      },
      {
        variant: "dense",
        caseId: "q|2",
        query: "查询二",
        recorded: true,
        expectedCount: 1,
        rankedUploadUuids: [],
        metrics: { "recall@2": 0, "recall@5": 0, "mrr@2": 0, "mrr@5": 0 },
        firstHitRank: { "2": null, "5": null },
        durationMs: 300,
      },
    ],
    gates: [
      { variant: "dense", metric: "recall", k: 2, key: "recall@2", threshold: 0.8, actual: 0.5, ok: false },
      { variant: "dense-rerank", metric: "recall", k: 2, key: "recall@2", threshold: 0.8, actual: 1, ok: true },
    ],
    allPassed: false,
  };
}

describe("buildRagEvalReport", () => {
  it("汇总回放覆盖度并透传配置/环境信息（生成时间可注入）", () => {
    const dir = tempDir();
    const config = makeConfig(dir);
    const report = buildRagEvalReport(config, makeOutcome(), { now: new Date("2026-12-10T00:00:00.000Z") });

    expect(report.schemaVersion).toBe(1);
    expect(report.generatedAt).toBe("2026-12-10T00:00:00.000Z");
    expect(report.mode).toBe("offline");
    expect(report.config.sourcePath).toBe(config.sourcePath);
    expect(report.config.datasetPath).toBe(config.dataset.path);
    expect(report.config.recordingsDir).toBe(config.dataset.recordingsDir);
    expect(report.config.metrics).toEqual(["recall", "mrr"]);
    expect(report.config.k).toEqual([2, 5]);
    expect(report.config.thresholds).toEqual({ "recall@2": 0.8 });
    expect(report.coverage).toEqual({
      goldenCases: 3,
      retrievalCases: 2,
      generationOnlyCases: 1,
      recordedCases: 3,
      missingCases: 1,
      errorCases: 0,
      unknownRecordedCases: 1,
    });
    expect(report.allPassed).toBe(false);
    expect(report.environment.node.length).toBeGreaterThan(0);
  });
});

describe("renderRagEvalMarkdown", () => {
  it("输出指标、覆盖度、门禁与逐 case 明细（表格单元格内的 | 转义）", () => {
    const dir = tempDir();
    const report = buildRagEvalReport(makeConfig(dir), makeOutcome(), {
      now: new Date("2026-12-10T00:00:00.000Z"),
    });
    const markdown = renderRagEvalMarkdown(report);

    expect(markdown).toContain("# RAG 检索质量评估报告");
    expect(markdown).toContain("| 变体 | recall@2 | recall@5 | mrr@2 | mrr@5 |");
    expect(markdown).toContain("| dense | 50.0% | 50.0% | 50.0% | 50.0% |");
    expect(markdown).toContain("| dense | recall@2 | 0.800 | 50.0% | FAIL |");
    expect(markdown).toContain("| dense-rerank | recall@2 | 0.800 | 100.0% | PASS |");
    expect(markdown).toContain("q\\|2");
    expect(markdown).toContain("缺失");
    expect(markdown).toContain("陈旧回放");
    expect(markdown).toContain("embedding");
  });

  it("未配置门禁时显式说明只出报告", () => {
    const dir = tempDir();
    const config = normalizeRagEvalConfig(
      {
        version: 1,
        dataset: { path: "./dataset/cases.jsonl", recordingsDir: "./dataset/recordings" },
        retrieval: { k: [5], variants: [{ id: "dense" }] },
        report: { formats: ["markdown"], dir: "./reports" },
      },
      { configPath: join(dir, "rag-eval.config.yaml") },
    );
    const report = buildRagEvalReport(config, { ...makeOutcome(), gates: [] });
    expect(renderRagEvalMarkdown(report)).toContain("未配置门禁（只出报告，不卡合并）");
  });
});

describe("writeRagEvalReport", () => {
  it("按 config.report.formats 落盘 JSON + Markdown（目录自动创建）", () => {
    const dir = tempDir();
    const config = makeConfig(dir);
    const report = buildRagEvalReport(config, makeOutcome());
    const files = writeRagEvalReport(config, report);

    expect(files.jsonPath).toBe(join(config.report.dir, REPORT_JSON_NAME));
    expect(files.markdownPath).toBe(join(config.report.dir, REPORT_MD_NAME));
    expect(existsSync(files.jsonPath as string)).toBe(true);

    const parsed = JSON.parse(readFileSync(files.jsonPath as string, "utf8")) as typeof report;
    expect(parsed.schemaVersion).toBe(1);
    expect(parsed.variants).toHaveLength(2);
    expect(readFileSync(files.markdownPath as string, "utf8")).toContain("# RAG 检索质量评估报告");
  });

  it("只配置 json 时不写 Markdown", () => {
    const dir = tempDir();
    const config = makeConfig(dir, ["json"]);
    const files = writeRagEvalReport(config, buildRagEvalReport(config, makeOutcome()));
    expect(files.jsonPath).not.toBeNull();
    expect(files.markdownPath).toBeNull();
    expect(existsSync(join(config.report.dir, REPORT_MD_NAME))).toBe(false);
  });

  it("每次写报告追加 history.jsonl（趋势日志，不覆盖）", () => {
    const dir = tempDir();
    const config = makeConfig(dir);
    const first = buildRagEvalReport(config, makeOutcome());
    writeRagEvalReport(config, first);
    writeRagEvalReport(config, { ...first, generatedAt: "2026-12-13T00:00:00.000Z" });

    const historyPath = join(config.report.dir, REPORT_HISTORY_NAME);
    const lines = readFileSync(historyPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(lines).toHaveLength(2);
    expect(lines[1].generatedAt).toBe("2026-12-13T00:00:00.000Z");
    expect(lines[1].variants).toHaveLength(2);
    expect(lines[1].gates).toEqual(first.gates);
  });
});
function writeBaselineFile(dir: string, body: unknown): string {
  const path = join(dir, "baseline.json");
  writeFileSync(path, JSON.stringify(body), "utf8");
  return path;
}

/** 捕获 loadRagEvalBaseline 的错误码（无错误返回 "no-error"）。 */
function baselineErrorCode(load: () => unknown): string {
  try {
    load();
    return "no-error";
  } catch (err) {
    return err instanceof RagEvalBaselineError ? err.code : "unexpected-error";
  }
}

describe("loadRagEvalBaseline", () => {
  it("读取既往报告，归一化 variants/metrics（非数值记为 null）", () => {
    const dir = tempDir();
    const path = writeBaselineFile(dir, {
      schemaVersion: 1,
      generatedAt: "2026-12-01T00:00:00.000Z",
      variants: [{ variant: "dense", metrics: { "recall@2": 0.25, "recall@5": null, broken: "x" } }],
    });
    const baseline = loadRagEvalBaseline(path);
    expect(baseline.schemaVersion).toBe(1);
    expect(baseline.generatedAt).toBe("2026-12-01T00:00:00.000Z");
    expect(baseline.variants).toEqual([
      { variant: "dense", metrics: { "recall@2": 0.25, "recall@5": null, broken: null } },
    ]);
  });

  it("缺失/JSON 损坏/schemaVersion 不符/结构非法时返回明确错误码", () => {
    const dir = tempDir();
    expect(baselineErrorCode(() => loadRagEvalBaseline(join(dir, "missing.json")))).toBe("baseline_not_found");

    const broken = join(dir, "broken.json");
    writeFileSync(broken, "{not json", "utf8");
    expect(baselineErrorCode(() => loadRagEvalBaseline(broken))).toBe("baseline_parse_failed");

    const wrongVersion = writeBaselineFile(dir, { schemaVersion: 2, variants: [{ variant: "dense", metrics: {} }] });
    expect(baselineErrorCode(() => loadRagEvalBaseline(wrongVersion))).toBe("baseline_invalid");

    const emptyVariants = writeBaselineFile(dir, { schemaVersion: 1, variants: [] });
    expect(baselineErrorCode(() => loadRagEvalBaseline(emptyVariants))).toBe("baseline_invalid");

    const duplicate = writeBaselineFile(dir, {
      schemaVersion: 1,
      variants: [{ variant: "dense", metrics: {} }, { variant: "dense", metrics: {} }],
    });
    expect(baselineErrorCode(() => loadRagEvalBaseline(duplicate))).toBe("baseline_invalid");
  });
});

describe("buildRagEvalReport baseline", () => {
  it("按 metrics × k 计算逐变体 delta，并记录基线新增/移除的变体", () => {
    const dir = tempDir();
    const config = makeConfig(dir);
    const path = writeBaselineFile(dir, {
      schemaVersion: 1,
      generatedAt: "2026-12-01T00:00:00.000Z",
      variants: [
        {
          variant: "dense",
          metrics: { "recall@2": 0.25, "recall@5": 0.5, "mrr@2": 0.5, "mrr@5": 0.5 },
        },
        { variant: "legacy", metrics: { "recall@2": 0.9 } },
      ],
    });
    const report = buildRagEvalReport(config, makeOutcome(), {
      baseline: { path, report: loadRagEvalBaseline(path) },
    });

    expect(report.baseline?.path).toBe(path);
    expect(report.baseline?.generatedAt).toBe("2026-12-01T00:00:00.000Z");
    expect(report.baseline?.newVariants).toEqual(["dense-rerank"]);
    expect(report.baseline?.removedVariants).toEqual(["legacy"]);
    expect(report.baseline?.variants[0]).toEqual({
      variant: "dense",
      metrics: [
        { key: "recall@2", baseline: 0.25, current: 0.5, delta: 0.25 },
        { key: "recall@5", baseline: 0.5, current: 0.5, delta: 0 },
        { key: "mrr@2", baseline: 0.5, current: 0.5, delta: 0 },
        { key: "mrr@5", baseline: 0.5, current: 0.5, delta: 0 },
      ],
    });
    // dense-rerank 不在基线里：delta 全部缺失，但仍出现在对比表中
    expect(report.baseline?.variants[1]?.metrics.every((item) => item.baseline === null && item.delta === null)).toBe(true);

    const markdown = renderRagEvalMarkdown(report);
    expect(markdown).toContain("## 与基线对比");
    expect(markdown).toContain("| dense | recall@2 | 25.0% | 50.0% | +25.0pp |");
    expect(markdown).toContain("基线中没有的变体（无法对比）：dense-rerank");
    expect(markdown).toContain("基线中存在、本次未评估的变体：legacy");
  });

  it("未提供基线时不写 baseline 字段、Markdown 不出对比段", () => {
    const dir = tempDir();
    const report = buildRagEvalReport(makeConfig(dir), makeOutcome());
    expect(report.baseline).toBeUndefined();
    expect(renderRagEvalMarkdown(report)).not.toContain("与基线对比");
  });

  it("基线缺指标时 delta 为 null 并用 — 展示", () => {
    const dir = tempDir();
    const config = makeConfig(dir);
    const path = writeBaselineFile(dir, {
      schemaVersion: 1,
      variants: [{ variant: "dense", metrics: {} }],
    });
    const report = buildRagEvalReport(config, makeOutcome(), {
      baseline: { path, report: loadRagEvalBaseline(path) },
    });
    expect(report.baseline?.variants[0]?.metrics[0]).toEqual({
      key: "recall@2",
      baseline: null,
      current: 0.5,
      delta: null,
    });
    expect(renderRagEvalMarkdown(report)).toContain("| dense | recall@2 | — | 50.0% | — |");
  });
});


describe("buildRagEvalReport — 统计与分组增强", () => {
  it("延迟汇总、bootstrap 置信区间与分组指标写入 JSON/Markdown", () => {
    const dir = tempDir();
    const outcome = makeOutcome();
    outcome.groups = [
      {
        variant: "dense",
        groupBy: "goldCount",
        group: "1",
        cases: 2,
        metrics: { "recall@2": 0.5, "recall@5": 0.5, "mrr@2": 0.5, "mrr@5": 0.5 },
      },
    ];
    const report = buildRagEvalReport(makeConfig(dir), outcome, {
      now: new Date("2026-12-10T00:00:00.000Z"),
    });

    expect(report.latency[0]).toMatchObject({ variant: "dense", cases: 2, meanMs: 200, p50Ms: 200 });
    expect(report.latency[0]?.p95Ms).toBeCloseTo(290, 6);
    expect(report.confidence.length).toBeGreaterThan(0);
    expect(report.groups).toHaveLength(1);

    const markdown = renderRagEvalMarkdown(report);
    expect(markdown).toContain("## 指标置信区间");
    expect(markdown).toContain("## 分组指标");
    expect(markdown).toContain("## 检索延迟");
  });
});
describe("buildRagEvalReport — 生成质量与成本", () => {
  it("生成指标/成本写入 JSON 与 Markdown 段", () => {
    const dir = tempDir();
    const outcome = {
      ...makeOutcome(),
      generationResults: [
        {
          variant: "dense",
          caseId: "q-1",
          answerable: true,
          expectedAnswerPoints: ["答案"],
          referenceAnswer: "答案",
          answer: "答案",
          contextChars: 120,
          promptTokens: 10,
          completionTokens: 5,
        },
        {
          variant: "dense",
          caseId: "n-1",
          answerable: false,
          expectedAnswerPoints: [],
          answer: "资料中没有相关信息，无法回答。",
          contextChars: 0,
        },
      ],
    };
    const report = buildRagEvalReport(makeConfig(dir), outcome, {
      now: new Date("2026-12-10T00:00:00.000Z"),
    });

    expect(report.generation[0]?.answerF1).toBeCloseTo(1, 6);
    expect(report.generation[0]?.refusalAccuracy).toBeCloseTo(1, 6);
    expect(report.cost[0]?.contextChars.mean).toBeCloseTo(60, 6);

    const markdown = renderRagEvalMarkdown(report);
    expect(markdown).toContain("## 生成质量");
    expect(markdown).toContain("## 上下文 / 生成成本");
    expect(markdown).toContain("| 生成评测 |");
  });
});
