import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { LoadedAgentEvalConfig, AgentEvalRunMode } from "./config.js";
import type { AgentEvalMetrics, GateResult, TaskRunResult } from "./metrics.js";

/** 报告构建与输出：JSON（机器可读）+ Markdown（人读/CI 摘要）。 */

export const REPORT_JSON_NAME = "agent-eval-report.json";
export const REPORT_MD_NAME = "agent-eval-report.md";
export const REPORT_HISTORY_NAME = "history.jsonl";

export interface AgentEvalReport {
  schemaVersion: 1;
  generatedAt: string;
  mode: AgentEvalRunMode;
  config: {
    sourcePath: string;
    agentName: string;
    model: string;
    judge: { enabled: boolean; model: string; minScore: number; maxCases: number };
  };
  datasetPath: string;
  /** 本次实际选中的任务（过滤后）与数据集总数；7/17 这类口径必须可追溯。 */
  selection?: AgentEvalSelection;
  metrics: AgentEvalMetrics;
  gates: GateResult[];
  results: TaskRunResult[];
  environment: { node: string; platform: string };
  baseline?: {
    path: string;
    deltas: Record<string, { before: number | null; after: number | null; delta: number | null }>;
  };
}

export interface BuildReportInput {
  config: LoadedAgentEvalConfig;
  mode: AgentEvalRunMode;
  results: TaskRunResult[];
  metrics: AgentEvalMetrics;
  gates: GateResult[];
  baselinePath?: string | null;
  baselineMetrics?: Partial<AgentEvalMetrics> | null;
  selection?: AgentEvalSelection;
  now?: Date;
}

export interface AgentEvalSelection {
  selectedTaskIds: string[];
  totalDatasetTasks: number;
  only?: string[];
  tags?: string[];
  agent?: string;
}

function metricValue(metrics: Partial<AgentEvalMetrics>, key: string): number | null {
  const value = (metrics as Record<string, unknown>)[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** 读取基线报告里的 metrics（接受完整 report 或裸 metrics JSON）。 */
export function loadBaselineMetrics(path: string): Partial<AgentEvalMetrics> | null {
  if (!existsSync(path)) return null;
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as { metrics?: unknown } | Record<string, unknown>;
    const metrics = (raw as { metrics?: unknown }).metrics ?? raw;
    if (typeof metrics !== "object" || metrics === null) return null;
    return metrics as Partial<AgentEvalMetrics>;
  } catch {
    return null;
  }
}

export function buildAgentEvalReport(input: BuildReportInput): AgentEvalReport {
  const deltas: Record<string, { before: number | null; after: number | null; delta: number | null }> = {};
  const keys = ["taskSuccessRate", "toolSelectionRate", "avgSteps", "avgTokens", "judgeAverage"];
  if (input.baselineMetrics) {
    for (const key of keys) {
      const before = metricValue(input.baselineMetrics, key);
      const after = metricValue(input.metrics as unknown as Partial<AgentEvalMetrics>, key);
      deltas[key] = {
        before,
        after,
        delta: before !== null && after !== null ? after - before : null,
      };
    }
  }
  return {
    schemaVersion: 1,
    generatedAt: (input.now ?? new Date()).toISOString(),
    mode: input.mode,
    config: {
      sourcePath: input.config.sourcePath,
      agentName: input.config.agent.name,
      model: input.config.agent.model,
      judge: {
        enabled: input.config.judge.enabled,
        model: input.config.judge.model,
        minScore: input.config.judge.minScore,
        maxCases: input.config.judge.maxCases,
      },
    },
    datasetPath: input.config.dataset.path,
    ...(input.selection ? { selection: input.selection } : {}),
    metrics: input.metrics,
    gates: input.gates,
    results: input.results,
    environment: { node: process.version, platform: process.platform },
    ...(input.baselinePath && input.baselineMetrics
      ? { baseline: { path: input.baselinePath, deltas } }
      : {}),
  };
}

function pct(value: number | null): string {
  return value === null ? "—" : (value * 100).toFixed(1) + "%";
}

function num(value: number | null, digits = 2): string {
  return value === null ? "—" : value.toFixed(digits);
}

function failureReasons(result: TaskRunResult): string {
  const failed = result.checks.filter((check) => !check.ok);
  if (failed.length === 0) return result.passed ? "" : "未通过（无失败明细）";
  return failed.map((check) => check.name + (check.detail ? "：" + check.detail : "")).join(";");
}

/** 渲染 Markdown 报告。 */
export function renderAgentEvalMarkdown(report: AgentEvalReport): string {
  const m = report.metrics;
  const lines: string[] = [];
  lines.push("# Agent 质量评估报告", "");
  lines.push("| 项 | 值 |", "|---|---|");
  lines.push("| 生成时间 | " + report.generatedAt + " |");
  lines.push("| 模式 | " + report.mode + " |");
  lines.push("| 配置 | " + report.config.sourcePath + " |");
  lines.push("| 数据集 | " + report.datasetPath + " |");
  if (report.selection) {
    const selection = report.selection;
    const filters = [
      selection.only && selection.only.length > 0 ? "--only " + selection.only.join(",") : "",
      selection.tags && selection.tags.length > 0 ? "--tag " + selection.tags.join(",") : "",
      selection.agent ? "--agent " + selection.agent : "",
    ].filter((item) => item.length > 0).join(" ");
    lines.push(
      "| 任务选择 | " + selection.selectedTaskIds.length + "/" + selection.totalDatasetTasks +
        (filters.length > 0 ? "（" + filters + "）" : "") + " |",
    );
  }
  lines.push("| 默认 agent / 模型 | " + report.config.agentName + " / " + (report.config.model || "(平台默认)") + " |");
  lines.push("| judge | " + (report.config.judge.enabled ? report.config.judge.model + "（minScore=" + report.config.judge.minScore + "）" : "关闭") + " |");
  lines.push("");
  lines.push("## 指标", "");
  lines.push("| 指标 | 值 |", "|---|---|");
  lines.push("| 任务成功率 | " + pct(m.taskSuccessRate) + "（" + m.passedTasks + "/" + m.totalTasks + "，95% CI " + pct(m.successRateCi.lower) + "–" + pct(m.successRateCi.upper) + "） |");
  lines.push(
    "| 有效任务成功率 | " + pct(m.validTaskSuccessRate) + "（" + m.validPassedTasks + "/" + m.validTasks +
      "；排除基础设施失败） |",
  );
  lines.push("| 基础设施失败任务 | " + m.infraErrorTasks + " |");
  lines.push(
    "| 工具选择得分 | " + pct(m.toolSelectionRate) +
      "（95% CI " + pct(m.toolSelectionCi.lower) + "–" + pct(m.toolSelectionCi.upper) + "） |",
  );
  lines.push("| 平均步数 | " + num(m.avgSteps) + " |");
  lines.push("| 平均工具调用 | " + num(m.avgToolCalls) + " |");
  lines.push(
    "| 工具调用完成率 | " + pct(m.toolCompletionRate) +
      "（未完成 " + m.unfinishedToolCalls + "，error 任务 " + m.runErrorTasks + "） |",
  );
  lines.push("| error 帧总数 | " + m.errorFrameCount + " |");
  lines.push("| 平均 tokens | " + num(m.avgTokens, 0) + " |");
  lines.push("| judge 均值 | " + (m.judgeAverage === null ? "—" : num(m.judgeAverage) + " / 5（" + m.judgeCases + " 例）") + " |");
  lines.push("| judge 调用失败 | " + m.judgeErrors + " |");
  lines.push(
    "| 任务耗时 | 均值 " + num(m.latency.meanMs, 0) + "ms / p50 " + num(m.latency.p50Ms, 0) +
      "ms / p95 " + num(m.latency.p95Ms, 0) + "ms |",
  );
  lines.push("");
  lines.push("## 延迟 / token 成本", "");
  lines.push("| 项 | 值 |", "|---|---|");
  lines.push("| 延迟 mean / p50 / p95 | " + num(m.latency.meanMs, 0) + " / " + num(m.latency.p50Ms, 0) + " / " + num(m.latency.p95Ms, 0) + " ms |");
  lines.push("| 输入 tokens 平均 / 总计 | " + num(m.tokens.avgInputTokens, 0) + " / " + num(m.tokens.totalInputTokens, 0) + " |");
  lines.push("| 输出 tokens 平均 / 总计 | " + num(m.tokens.avgOutputTokens, 0) + " / " + num(m.tokens.totalOutputTokens, 0) + " |");
  lines.push("| 总 tokens 平均 / p50 / p95 | " + num(m.tokens.avgTotalTokens, 0) + " / " + num(m.tokens.p50TotalTokens, 0) + " / " + num(m.tokens.p95TotalTokens, 0) + " |");
  lines.push("");
  lines.push("## 门禁", "");
  if (report.gates.length === 0) {
    lines.push("未配置门禁（只出报告）。", "");
  } else {
    lines.push("| 指标 | 阈值 | 实际 | 结果 |", "|---|---|---|---|");
    for (const gate of report.gates) {
      lines.push(
        "| " + gate.metric + " | " + num(gate.threshold) + " | " + num(gate.actual) + " | " + (gate.ok ? "✅" : "❌") + " |",
      );
    }
    lines.push("");
  }
  const agentKeys = Object.keys(m.perAgent).sort();
  if (agentKeys.length > 0) {
    lines.push("## 按 agent", "");
    lines.push("| agent | 通过/总数 | 成功率 | 工具选择 | 平均步数 | 平均 tokens | 平均耗时 |", "|---|---|---|---|---|---|---|");
    for (const key of agentKeys) {
      const bucket = m.perAgent[key]!;
      lines.push(
        "| " + key + " | " + bucket.passed + "/" + bucket.total + " | " + pct(bucket.successRate) + " | " +
          pct(bucket.toolSelectionRate) + " | " + num(bucket.avgSteps) + " | " + num(bucket.avgTokens, 0) + " | " +
          num(bucket.avgDurationMs, 0) + "ms |",
      );
    }
    lines.push("");
  }
  const tagKeys = Object.keys(m.perTag).sort();
  if (tagKeys.length > 0) {
    lines.push("## 按 tag", "");
    lines.push("| tag | 通过/总数 | 成功率 | 工具选择 | 平均 tokens |", "|---|---|---|---|---|");
    for (const key of tagKeys) {
      const bucket = m.perTag[key]!;
      lines.push(
        "| " + key + " | " + bucket.passed + "/" + bucket.total + " | " + pct(bucket.successRate) + " | " +
          pct(bucket.toolSelectionRate) + " | " + num(bucket.avgTokens, 0) + " |",
      );
    }
    lines.push("");
  }
  if (Object.keys(m.checkPassRate).length > 0) {
    lines.push("## 断言通过率", "");
    lines.push("| 断言 | 通过/总数 | 通过率 |", "|---|---|---|");
    for (const key of Object.keys(m.checkPassRate).sort()) {
      const bucket = m.checkPassRate[key]!;
      lines.push("| " + key + " | " + bucket.passed + "/" + bucket.total + " | " + pct(bucket.rate) + " |");
    }
    lines.push("");
  }

  if (Object.keys(m.failureTaxonomy).length > 0) {
    lines.push("## 失败分类", "");
    lines.push("| 分类 | 任务数 |", "|---|---|");
    for (const key of Object.keys(m.failureTaxonomy).sort()) {
      lines.push("| " + key + " | " + m.failureTaxonomy[key] + " |");
    }
    lines.push("");
  }

  const failed = report.results.filter((result) => !result.passed);
  lines.push("## 未通过任务", "");
  if (failed.length === 0) {
    lines.push("全部通过。", "");
  } else {
    lines.push("| 任务 | agent | 原因 |", "|---|---|---|");
    for (const result of failed) {
      lines.push("| " + result.taskId + " | " + result.agent + " | " + failureReasons(result).replace(/\|/g, "\\|") + " |");
    }
    lines.push("");
  }
  if (report.baseline) {
    lines.push("## 基线对比（" + report.baseline.path + "）", "");
    lines.push("| 指标 | 基线 | 当前 | Δ |", "|---|---|---|---|");
    for (const [key, delta] of Object.entries(report.baseline.deltas)) {
      lines.push(
        "| " + key + " | " + (delta.before === null ? "—" : num(delta.before, 4)) + " | " +
          (delta.after === null ? "—" : num(delta.after, 4)) + " | " +
          (delta.delta === null ? "—" : (delta.delta >= 0 ? "+" : "") + num(delta.delta, 4)) + " |",
      );
    }
    lines.push("");
  }
  return lines.join("\n") + "\n";
}

/** 追加一条运行历史（reports/history.jsonl）；主报告保持最新完整快照。 */
export function appendAgentEvalHistory(config: LoadedAgentEvalConfig, report: AgentEvalReport): string {
  const dir = config.report.dir;
  mkdirSync(dir, { recursive: true });
  const path = join(dir, REPORT_HISTORY_NAME);
  const entry = {
    schemaVersion: 1,
    generatedAt: report.generatedAt,
    mode: report.mode,
    configPath: report.config.sourcePath,
    datasetPath: report.datasetPath,
    agentName: report.config.agentName,
    model: report.config.model,
    ...(report.selection ? { selection: report.selection } : {}),
    metrics: report.metrics,
    gates: report.gates,
    baselinePath: report.baseline?.path ?? null,
  };
  appendFileSync(path, JSON.stringify(entry) + "\n", "utf8");
  return path;
}

/** 按 config.report.formats 写出报告（目录不存在则创建）；同时追加 history.jsonl。 */
export function writeAgentEvalReport(
  config: LoadedAgentEvalConfig,
  report: AgentEvalReport,
): { jsonPath: string | null; markdownPath: string | null } {
  const dir = config.report.dir;
  mkdirSync(dirname(join(dir, "x")), { recursive: true });
  let jsonPath: string | null = null;
  let markdownPath: string | null = null;
  if (config.report.formats.includes("json")) {
    jsonPath = join(dir, REPORT_JSON_NAME);
    writeFileSync(jsonPath, JSON.stringify(report, null, 2) + "\n", "utf8");
  }
  if (config.report.formats.includes("markdown")) {
    markdownPath = join(dir, REPORT_MD_NAME);
    writeFileSync(markdownPath, renderAgentEvalMarkdown(report), "utf8");
  }
  appendAgentEvalHistory(config, report);
  return { jsonPath, markdownPath };
}
