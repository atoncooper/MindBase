import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeAgentEvalConfig } from "./src/config.js";
import { computeMetrics, evaluateGate, type TaskRunResult } from "./src/metrics.js";
import {
  REPORT_HISTORY_NAME,
  REPORT_JSON_NAME,
  REPORT_MD_NAME,
  buildAgentEvalReport,
  loadBaselineMetrics,
  renderAgentEvalMarkdown,
  writeAgentEvalReport,
} from "./src/report.js";

/** 报告构建/渲染/落盘单测（离线临时目录）。 */

const tempDirs: string[] = [];
function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "agent-eval-report-"));
  tempDirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function result(overrides: Partial<TaskRunResult> = {}): TaskRunResult {
  return {
    taskId: "main-rag-chunking",
    agent: "main",
    tags: ["rag"],
    passed: true,
    checks: [{ name: "rule:text_non_empty", ok: true }],
    toolSelectionScore: 1,
    steps: 2,
    toolCalls: 1,
    toolCallsStarted: 1,
    unfinishedToolCalls: 0,
    runErrorCount: 0,
    tokens: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
    durationMs: 50,
    ...overrides,
  };
}

function config(reportOverrides: Record<string, unknown> = {}) {
  return normalizeAgentEvalConfig(
    {
      version: 1,
      dataset: { path: "tasks.jsonl", replayDir: "replay" },
      thresholds: { taskSuccess: 0.5, toolSelection: 0.5 },
      report: { dir: join(tempDir(), "reports"), ...reportOverrides },
    },
    { configPath: join(tempDir(), "agent-eval.config.yaml") },
  );
}

describe("buildAgentEvalReport / renderAgentEvalMarkdown", () => {
  it("包含配置/指标/门禁/失败任务/基线 delta", () => {
    const cfg = config();
    const results = [
      result(),
      result({ taskId: "note-save-structured", agent: "note", passed: false, toolSelectionScore: 0.5, checks: [{ name: "rule:no_error", ok: false, detail: "错误帧：boom" }] }),
    ];
    const metrics = computeMetrics(results);
    const gates = evaluateGate(cfg, metrics);
    const report = buildAgentEvalReport({
      config: cfg,
      mode: "replay",
      results,
      metrics,
      gates,
      baselinePath: "/tmp/baseline.json",
      baselineMetrics: { taskSuccessRate: 0.9, toolSelectionRate: 0.9 },
      selection: { selectedTaskIds: ["main-rag-chunking"], totalDatasetTasks: 17, only: ["main-rag-chunking"] },
    });

    expect(report.schemaVersion).toBe(1);
    expect(report.mode).toBe("replay");
    expect(report.config.agentName).toBe("main");
    expect(report.baseline?.deltas.taskSuccessRate).toEqual({ before: 0.9, after: 0.5, delta: -0.4 });

    const markdown = renderAgentEvalMarkdown(report);
    expect(markdown).toContain("# Agent 质量评估报告");
    expect(markdown).toContain("任务成功率");
    expect(markdown).toContain("| 任务选择 | 1/17（--only main-rag-chunking） |");
    expect(markdown).toContain("有效任务成功率");
    expect(markdown).toContain("基础设施失败任务");
    expect(markdown).toContain("## 未通过任务");
    expect(markdown).toContain("note-save-structured");
    expect(markdown).toContain("错误帧：boom");
    expect(markdown).toContain("## 延迟 / token 成本");
    expect(markdown).toContain("## 按 tag");
    expect(markdown).toContain("## 断言通过率");
    expect(markdown).toContain("## 失败分类");
    expect(markdown).toContain("## 基线对比");
  });
});

describe("writeAgentEvalReport", () => {
  it("按 formats 写 json/markdown", () => {
    const cfg = config();
    const results = [result()];
    const metrics = computeMetrics(results);
    const report = buildAgentEvalReport({ config: cfg, mode: "replay", results, metrics, gates: [] });
    const files = writeAgentEvalReport(cfg, report);

    expect(files.jsonPath).toBe(join(cfg.report.dir, REPORT_JSON_NAME));
    expect(files.markdownPath).toBe(join(cfg.report.dir, REPORT_MD_NAME));
    expect(existsSync(files.jsonPath as string)).toBe(true);
    expect(JSON.parse(readFileSync(files.jsonPath as string, "utf8")).schemaVersion).toBe(1);
    expect(readFileSync(files.markdownPath as string, "utf8")).toContain("Agent 质量评估报告");
  });

  it("只配置 json 时不写 markdown", () => {
    const cfg = config({ formats: ["json"] });
    const report = buildAgentEvalReport({ config: cfg, mode: "replay", results: [result()], metrics: computeMetrics([result()]), gates: [] });
    const files = writeAgentEvalReport(cfg, report);
    expect(files.markdownPath).toBeNull();
    expect(existsSync(join(cfg.report.dir, REPORT_MD_NAME))).toBe(false);
  });

  it("每次写报告追加 history.jsonl", () => {
    const cfg = config();
    const results = [result()];
    const report = buildAgentEvalReport({ config: cfg, mode: "replay", results, metrics: computeMetrics(results), gates: [] });
    writeAgentEvalReport(cfg, report);
    writeAgentEvalReport(cfg, { ...report, generatedAt: "2026-12-13T00:00:00.000Z" });
    const lines = readFileSync(join(cfg.report.dir, REPORT_HISTORY_NAME), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(lines).toHaveLength(2);
    expect(lines[1].generatedAt).toBe("2026-12-13T00:00:00.000Z");
    expect(lines[1].metrics.totalTasks).toBe(1);
  });
});

describe("loadBaselineMetrics", () => {
  it("接受完整报告或裸 metrics；缺失/损坏返回 null", () => {
    const dirPath = tempDir();
    const reportPath = join(dirPath, "baseline.json");
    writeFileSync(reportPath, JSON.stringify({ metrics: { taskSuccessRate: 0.8 } }), "utf8");
    expect(loadBaselineMetrics(reportPath)).toEqual({ taskSuccessRate: 0.8 });

    const barePath = join(dirPath, "bare.json");
    writeFileSync(barePath, JSON.stringify({ taskSuccessRate: 0.7 }), "utf8");
    expect(loadBaselineMetrics(barePath)).toEqual({ taskSuccessRate: 0.7 });

    const badPath = join(dirPath, "bad.json");
    writeFileSync(badPath, "{not json", "utf8");
    expect(loadBaselineMetrics(badPath)).toBeNull();
    expect(loadBaselineMetrics(join(dirPath, "missing.json"))).toBeNull();
  });
});
