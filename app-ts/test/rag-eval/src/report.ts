import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { LoadedRagEvalConfig, RagEvalMetricId } from "./config.js";
import { metricKey, type RagEvalGateResult } from "./metrics.js";
import type { RagEvalCaseResult, RagEvalGroupSummary, RagEvalRunOutcome, RagEvalVariantSummary } from "./runner.js";
import { bootstrapMeanCI, mean, percentile, seedFromString } from "./stats.js";
import { computeGenerationSummaries, type RagEvalGenerationSummary } from "./generation-metrics.js";
import type { RagEvalGenerationResult } from "./types.js";

/**
 * 评估报告：JSON（机器可读、可归档对比）+ Markdown（人读/CI 摘要）。
 *
 * 报告只描述本次离线回放的口径与结果：配置来源、数据集、回放目录、
 * 回放覆盖度、按变体/截断 k 的指标、门禁结论与逐 case 明细；
 * 提供基线报告时额外写入逐变体/逐指标 delta。报告目录不存在时自动创建，文件名固定、覆盖写。
 */

export const REPORT_JSON_NAME = "rag-eval-report.json";
export const REPORT_MD_NAME = "rag-eval-report.md";
export const REPORT_HISTORY_NAME = "history.jsonl";

export interface RagEvalReportCoverage {
  /** 金标 case 总数。 */
  goldenCases: number;
  /** 参与检索指标的 case 数（expected 非空）。 */
  retrievalCases: number;
  /** 只做生成判分、被跳过的 case 数。 */
  generationOnlyCases: number;
  /** 各变体回放中出现的检索 case 数合计。 */
  recordedCases: number;
  /** 各变体回放缺失的检索 case 数合计。 */
  missingCases: number;
  /** 各变体回放中检索失败的 case 数合计。 */
  errorCases: number;
  /** 回放里存在、但当前金标集已不存在的 case 数合计。 */
  unknownRecordedCases: number;
}

/** 变体级上下文/生成成本汇总。 */
export interface RagEvalCostSummary {
  variant: string;
  cases: number;
  contextChars: { mean: number | null; p50: number | null; p95: number | null };
  promptTokens: number | null;
  completionTokens: number | null;
}

/** 变体级延迟汇总（毫秒）。 */
export interface RagEvalLatencySummary {
  variant: string;
  cases: number;
  meanMs: number | null;
  p50Ms: number | null;
  p95Ms: number | null;
}

/** 单个指标的 bootstrap 置信区间。 */
export interface RagEvalConfidenceMetric {
  mean: number;
  low: number;
  high: number;
}

/** 变体级置信区间汇总。 */
export interface RagEvalConfidenceSummary {
  variant: string;
  level: number;
  samples: number;
  metrics: Record<string, RagEvalConfidenceMetric>;
}

export interface RagEvalReport {
  schemaVersion: 1;
  generatedAt: string;
  mode: "offline";
  config: {
    sourcePath: string;
    datasetPath: string;
    recordingsDir: string | null;
    metrics: RagEvalMetricId[];
    k: number[];
    defaultK: number;
    thresholds: Record<string, number>;
    embedding: { model: string; dimension: number };
    judge: { enabled: boolean };
    generation: { enabled: boolean; model: string };
    run: { concurrency: number; ingestConcurrency: number; timeoutMs: number };
    variants: Array<{ id: string; rerank: boolean; hybrid: boolean }>;
  };
  coverage: RagEvalReportCoverage;
  variants: RagEvalVariantSummary[];
  /** 按金标数/分类拆分的指标（定位简单题掩盖问题）。 */
  groups: RagEvalGroupSummary[];
  /** 每个变体的检索耗时汇总（来自回放里的 durationMs；旧回放为空）。 */
  latency: RagEvalLatencySummary[];
  /** 每个变体每个指标的 case 级 bootstrap 95% 置信区间。 */
  confidence: RagEvalConfidenceSummary[];
  /** 生成质量/拒答/上下文覆盖（有 answer/contextRecall 时才有数据）。 */
  generation: RagEvalGenerationSummary[];
  /** 每个变体的上下文字符数与生成 token 成本。 */
  cost: RagEvalCostSummary[];
  gates: RagEvalGateResult[];
  results: RagEvalCaseResult[];
  allPassed: boolean;
  environment: { node: string; platform: string };
  /** 与基线报告的逐变体/逐指标 delta；未提供基线时不写该字段。 */
  baseline?: RagEvalBaselineComparison;
}

// ---------------------------------------------------------------------------
// 基线对比
// ---------------------------------------------------------------------------

/** 基线报告（既往 rag-eval-report.json）中参与对比的字段。 */
export interface RagEvalBaselineReport {
  schemaVersion: number;
  generatedAt: string | null;
  variants: Array<{ variant: string; metrics: Record<string, number | null> }>;
}

export type RagEvalBaselineErrorCode =
  | "baseline_not_found"
  | "baseline_read_failed"
  | "baseline_parse_failed"
  | "baseline_invalid";

/** 基线文件定位/读取/解析/校验失败（CLI 据此给出可操作提示）。 */
export class RagEvalBaselineError extends Error {
  readonly code: RagEvalBaselineErrorCode;
  readonly path?: string;

  constructor(code: RagEvalBaselineErrorCode, message: string, options: { path?: string; cause?: unknown } = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "RagEvalBaselineError";
    this.code = code;
    this.path = options.path;
  }
}

/** 单个「变体 x 指标」的基线与当前值（delta = 当前 - 基线，单位同指标口径）。 */
export interface RagEvalBaselineMetricDelta {
  key: string;
  baseline: number | null;
  current: number | null;
  delta: number | null;
}

export interface RagEvalBaselineVariantDelta {
  variant: string;
  metrics: RagEvalBaselineMetricDelta[];
}

/** 基线对比结果（写入报告 JSON 与 Markdown「与基线对比」段）。 */
export interface RagEvalBaselineComparison {
  /** 基线报告路径（绝对路径）。 */
  path: string;
  generatedAt: string | null;
  /** 基线报告中没有、本次新增的变体（无法对比）。 */
  newVariants: string[];
  /** 基线报告中有、本次未评估的变体（仅提示）。 */
  removedVariants: string[];
  variants: RagEvalBaselineVariantDelta[];
}

function baselineNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * 读取基线 JSON（既往评估报告）并做最小结构校验。
 * 基线只用于对比历史指标、不参与门禁；格式不符直接报错，避免拿错文件产生假对比。
 */
export function loadRagEvalBaseline(path: string): RagEvalBaselineReport {
  const absolute = resolve(path);
  if (!existsSync(absolute)) {
    throw new RagEvalBaselineError("baseline_not_found", "找不到基线报告：" + absolute, { path: absolute });
  }
  let text: string;
  try {
    text = readFileSync(absolute, "utf8");
  } catch (err) {
    throw new RagEvalBaselineError(
      "baseline_read_failed",
      "读取基线报告失败：" + absolute + "（" + (err instanceof Error ? err.message : String(err)) + "）",
      { path: absolute, cause: err },
    );
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new RagEvalBaselineError("baseline_parse_failed", "基线报告 JSON 解析失败：" + absolute, {
      path: absolute,
      cause: err,
    });
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new RagEvalBaselineError("baseline_invalid", "基线报告必须是评估报告 JSON 对象：" + absolute, {
      path: absolute,
    });
  }
  const record = raw as Record<string, unknown>;
  if (record.schemaVersion !== 1) {
    throw new RagEvalBaselineError(
      "baseline_invalid",
      "基线报告 schemaVersion 必须为 1（请用上次 npm run eval:rag 生成的 rag-eval-report.json）：" + absolute,
      { path: absolute },
    );
  }
  if (!Array.isArray(record.variants) || record.variants.length === 0) {
    throw new RagEvalBaselineError("baseline_invalid", "基线报告缺少 variants 数组：" + absolute, { path: absolute });
  }
  const variants: RagEvalBaselineReport["variants"] = [];
  const seen = new Set<string>();
  for (const item of record.variants) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      throw new RagEvalBaselineError("baseline_invalid", "基线报告 variants 存在非对象条目：" + absolute, {
        path: absolute,
      });
    }
    const entry = item as Record<string, unknown>;
    const variant = typeof entry.variant === "string" ? entry.variant.trim() : "";
    if (variant.length === 0) {
      throw new RagEvalBaselineError("baseline_invalid", "基线报告存在缺少 variant 的条目：" + absolute, {
        path: absolute,
      });
    }
    if (seen.has(variant)) {
      throw new RagEvalBaselineError("baseline_invalid", "基线报告变体重复：" + variant + "（" + absolute + "）", {
        path: absolute,
      });
    }
    seen.add(variant);
    const rawMetrics =
      typeof entry.metrics === "object" && entry.metrics !== null
        ? (entry.metrics as Record<string, unknown>)
        : {};
    const metrics: Record<string, number | null> = {};
    for (const [key, value] of Object.entries(rawMetrics)) metrics[key] = baselineNumber(value);
    variants.push({ variant, metrics });
  }
  return {
    schemaVersion: 1,
    generatedAt: typeof record.generatedAt === "string" ? record.generatedAt : null,
    variants,
  };
}

/** 按当前配置的指标口径（metrics × k）逐变体计算与基线的 delta（纯函数）。 */
export function buildRagEvalBaselineComparison(input: {
  path: string;
  baseline: RagEvalBaselineReport;
  variants: RagEvalVariantSummary[];
  metricKeys: string[];
}): RagEvalBaselineComparison {
  const baselineById = new Map(input.baseline.variants.map((item) => [item.variant, item.metrics]));
  const currentIds = new Set(input.variants.map((item) => item.variant));
  return {
    path: input.path,
    generatedAt: input.baseline.generatedAt,
    newVariants: input.variants.filter((item) => !baselineById.has(item.variant)).map((item) => item.variant),
    removedVariants: input.baseline.variants
      .filter((item) => !currentIds.has(item.variant))
      .map((item) => item.variant),
    variants: input.variants.map((variant) => {
      const before = baselineById.get(variant.variant);
      return {
        variant: variant.variant,
        metrics: input.metricKeys.map((key) => {
          const baseline = before?.[key] ?? null;
          const current = baselineNumber(variant.metrics[key]);
          return {
            key,
            baseline,
            current,
            delta: baseline !== null && current !== null ? current - baseline : null,
          };
        }),
      };
    }),
  };
}

export interface BuildRagEvalReportOptions {
  /** 固定生成时间（测试用）；缺省当前时间。 */
  now?: Date;
  /** 已加载的基线报告 + 来源路径；提供后 JSON 带 baseline 字段、Markdown 出「与基线对比」段。 */
  baseline?: { path: string; report: RagEvalBaselineReport };
}

function pct(value: number | null | undefined): string {
  return value === null || value === undefined ? "—" : (value * 100).toFixed(1) + "%";
}

/** 指标 delta 以百分点展示（指标值域 0–1）；缺失任一构成为 —。 */
function formatDelta(value: number | null): string {
  if (value === null) return "—";
  return (value >= 0 ? "+" : "") + (value * 100).toFixed(1) + "pp";
}

function escapeCell(text: string): string {
  return text.replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim();
}

/** 汇总回放覆盖度（各变体求和；单变体口径见 variants[].missing/errors）。 */
function summarizeCoverage(outcome: RagEvalRunOutcome): RagEvalReportCoverage {
  const sum = (pick: (variant: RagEvalVariantSummary) => number): number =>
    outcome.variants.reduce((acc, variant) => acc + pick(variant), 0);
  return {
    goldenCases: outcome.retrievalCases + outcome.generationOnlyCases,
    retrievalCases: outcome.retrievalCases,
    generationOnlyCases: outcome.generationOnlyCases,
    recordedCases: sum((variant) => variant.recorded),
    missingCases: sum((variant) => variant.missing),
    errorCases: sum((variant) => variant.errors),
    unknownRecordedCases: sum((variant) => variant.unknownCases),
  };
}

/** 变体级延迟汇总；只统计有 durationMs 的 case（旧回放没有该字段则返回空数组）。 */
function buildLatency(outcome: RagEvalRunOutcome): RagEvalLatencySummary[] {
  const summaries: RagEvalLatencySummary[] = [];
  for (const variant of outcome.variants) {
    // 只统计成功检索的耗时；失败/超时 case 的 durationMs 会等于超时时间，避免污染 p95
    const durations = outcome.results
      .filter(
        (item) =>
          item.variant === variant.variant &&
          item.recorded &&
          item.error === undefined &&
          typeof item.durationMs === "number",
      )
      .map((item) => item.durationMs as number);
    if (durations.length === 0) continue;
    summaries.push({
      variant: variant.variant,
      cases: durations.length,
      meanMs: mean(durations),
      p50Ms: percentile(durations, 0.5),
      p95Ms: percentile(durations, 0.95),
    });
  }
  return summaries;
}

/** 变体级 case bootstrap 置信区间（固定样本数与种子，报告可复现）。 */
function buildConfidence(
  outcome: RagEvalRunOutcome,
  metricKeys: readonly string[],
): RagEvalConfidenceSummary[] {
  const samples = 1000;
  const level = 0.95;
  const summaries: RagEvalConfidenceSummary[] = [];
  for (const variant of outcome.variants) {
    const metrics: Record<string, RagEvalConfidenceMetric> = {};
    for (const key of metricKeys) {
      const values = outcome.results
        .filter((item) => item.variant === variant.variant && typeof item.metrics[key] === "number")
        .map((item) => item.metrics[key] as number);
      const interval = bootstrapMeanCI(values, {
        level,
        samples,
        seed: seedFromString(variant.variant + "|" + key),
      });
      if (interval !== null) metrics[key] = interval;
    }
    if (Object.keys(metrics).length > 0) summaries.push({ variant: variant.variant, level, samples, metrics });
  }
  return summaries;
}

/** 上下文/生成成本汇总；contextChars 来自回放（retrieve 时记录）。 */
function buildCost(results: readonly RagEvalGenerationResult[]): RagEvalCostSummary[] {
  const byVariant = new Map<string, RagEvalGenerationResult[]>();
  for (const item of results) {
    const bucket = byVariant.get(item.variant);
    if (bucket) bucket.push(item);
    else byVariant.set(item.variant, [item]);
  }
  const summaries: RagEvalCostSummary[] = [];
  for (const [variant, items] of byVariant) {
    const contextChars = items
      .map((item) => item.contextChars)
      .filter((value): value is number => typeof value === "number");
    if (contextChars.length === 0) continue;
    const promptTokens = items
      .map((item) => item.promptTokens)
      .filter((value): value is number => typeof value === "number");
    const completionTokens = items
      .map((item) => item.completionTokens)
      .filter((value): value is number => typeof value === "number");
    summaries.push({
      variant,
      cases: contextChars.length,
      contextChars: {
        mean: mean(contextChars),
        p50: percentile(contextChars, 0.5),
        p95: percentile(contextChars, 0.95),
      },
      promptTokens: promptTokens.length > 0 ? promptTokens.reduce((sum, value) => sum + value, 0) : null,
      completionTokens:
        completionTokens.length > 0 ? completionTokens.reduce((sum, value) => sum + value, 0) : null,
    });
  }
  return summaries;
}

/** 由评估结果构造报告对象（纯函数，不写文件）。 */
export function buildRagEvalReport(
  config: LoadedRagEvalConfig,
  outcome: RagEvalRunOutcome,
  options: BuildRagEvalReportOptions = {},
): RagEvalReport {
  const metricKeys = config.metrics.flatMap((metric) => config.retrieval.k.map((k) => metricKey(metric, k)));
  const baseline = options.baseline
    ? buildRagEvalBaselineComparison({
        path: options.baseline.path,
        baseline: options.baseline.report,
        variants: outcome.variants,
        metricKeys,
      })
    : undefined;
  return {
    schemaVersion: 1,
    generatedAt: (options.now ?? new Date()).toISOString(),
    mode: outcome.mode,
    config: {
      sourcePath: config.sourcePath,
      datasetPath: config.dataset.path,
      recordingsDir: config.dataset.recordingsDir,
      metrics: [...config.metrics],
      k: [...config.retrieval.k],
      defaultK: config.retrieval.defaultK,
      thresholds: { ...config.thresholds },
      embedding: { model: config.embedding.model, dimension: config.embedding.dimension },
      judge: { enabled: config.judge.enabled },
      generation: { enabled: config.generation.enabled, model: config.generation.model },
      run: {
        concurrency: config.run.concurrency,
        ingestConcurrency: config.run.ingestConcurrency,
        timeoutMs: config.run.timeoutMs,
      },
      variants: config.retrieval.variants.map((variant) => ({ ...variant })),
    },
    coverage: summarizeCoverage(outcome),
    variants: outcome.variants,
    groups: outcome.groups ?? [],
    latency: buildLatency(outcome),
    confidence: buildConfidence(outcome, metricKeys),
    generation: computeGenerationSummaries(outcome.generationResults ?? []),
    cost: buildCost(outcome.generationResults ?? []),
    gates: outcome.gates,
    results: outcome.results,
    allPassed: outcome.allPassed,
    environment: { node: process.version, platform: process.platform },
    ...(baseline ? { baseline } : {}),
  };
}

/** 渲染 Markdown 报告（表格列顺序与配置声明一致）。 */
export function renderRagEvalMarkdown(report: RagEvalReport): string {
  const keys = report.config.metrics.flatMap((metric) => report.config.k.map((k) => metricKey(metric, k)));
  const lines: string[] = [];
  lines.push("# RAG 检索质量评估报告", "");
  lines.push("| 项 | 值 |", "|---|---|");
  lines.push("| 生成时间 | " + report.generatedAt + " |");
  lines.push("| 模式 | " + report.mode + "（离线回放，不访问网络） |");
  lines.push("| 配置 | " + escapeCell(report.config.sourcePath) + " |");
  lines.push("| 金标集 | " + escapeCell(report.config.datasetPath) + " |");
  lines.push("| 回放目录 | " + escapeCell(report.config.recordingsDir ?? "(未配置)") + " |");
  lines.push(
    "| embedding | " + (report.config.embedding.model || "(生产配置)") +
      (report.config.embedding.dimension > 0 ? "（" + report.config.embedding.dimension + " 维）" : "") + " |",
  );
  lines.push("| 截断 k | " + report.config.k.join(", ") + "（线上 defaultK=" + report.config.defaultK + "） |");
  lines.push("| 指标 | " + report.config.metrics.join(", ") + " |");
  lines.push(
    "| 并发 | 检索 " + report.config.run.concurrency +
      " / 入库 " + report.config.run.ingestConcurrency +
      (report.config.run.timeoutMs > 0 ? "，单 case 超时 " + report.config.run.timeoutMs + "ms" : "，不限制超时") + " |",
  );
  lines.push("| judge | " + (report.config.judge.enabled ? "开启" : "关闭（本次只评估检索指标）") + " |");
  lines.push(
    "| 生成评测 | " + (report.config.generation.enabled
      ? "开启（" + escapeCell(report.config.generation.model) + "）"
      : "关闭（只记录上下文成本/覆盖率）") + " |",
  );
  lines.push("");

  lines.push("## 覆盖度", "");
  const coverage = report.coverage;
  lines.push("| 项 | 值 |", "|---|---|");
  lines.push("| 金标 case | " + coverage.goldenCases + "（检索 " + coverage.retrievalCases + " / 仅生成判分 " + coverage.generationOnlyCases + "） |");
  lines.push("| 回放命中 | " + coverage.recordedCases + " |");
  lines.push("| 回放缺失（按未命中计） | " + coverage.missingCases + " |");
  lines.push("| 检索失败（按未命中计） | " + coverage.errorCases + " |");
  lines.push("| 陈旧回放（case 已不在金标集） | " + coverage.unknownRecordedCases + " |");
  lines.push("");
  if (report.variants.length > 0) {
    lines.push("| 变体 | 检索 case | 回放命中 | 缺失 | 失败 | 陈旧 |", "|---|---|---|---|---|---|");
    for (const variant of report.variants) {
      lines.push(
        "| " + escapeCell(variant.variant) + " | " + variant.cases + " | " + variant.recorded + " | " +
          variant.missing + " | " + variant.errors + " | " + variant.unknownCases + " |",
      );
    }
    lines.push("");
  }

  lines.push("## 指标（top-K 均值）", "");
  lines.push("| 变体 | " + keys.join(" | ") + " |");
  lines.push("|---|" + keys.map(() => "---").join("|") + "|");
  for (const variant of report.variants) {
    lines.push(
      "| " + escapeCell(variant.variant) + " | " +
        keys.map((key) => pct(variant.metrics[key])).join(" | ") + " |",
    );
  }
  lines.push("");

  if (report.confidence.length > 0) {
    lines.push("## 指标置信区间（case bootstrap 95%）", "");
    lines.push("| 变体 | 指标 | 均值 | 95% CI |", "|---|---|---|---|");
    for (const variant of report.confidence) {
      for (const [key, interval] of Object.entries(variant.metrics)) {
        lines.push(
          "| " + escapeCell(variant.variant) + " | " + key + " | " + pct(interval.mean) + " | " +
            pct(interval.low) + " – " + pct(interval.high) + " |",
        );
      }
    }
    lines.push("");
  }

  if (report.groups.length > 0) {
    lines.push("## 分组指标", "");
    const groupLabels: Record<string, string> = {
      goldCount: "按金标文档数",
      category: "按分类",
    };
    for (const groupBy of ["goldCount", "category"] as const) {
      const rows = report.groups.filter((group) => group.groupBy === groupBy);
      if (rows.length === 0) continue;
      lines.push("### " + (groupLabels[groupBy] ?? groupBy), "");
      lines.push("| 变体 | 分组 | cases | " + keys.join(" | ") + " |");
      lines.push("|---|---|---|" + keys.map(() => "---").join("|") + "|");
      for (const row of rows) {
        lines.push(
          "| " + escapeCell(row.variant) + " | " + escapeCell(row.group) + " | " + row.cases + " | " +
            keys.map((key) => pct(row.metrics[key])).join(" | ") + " |",
        );
      }
      lines.push("");
    }
  }

  if (report.latency.length > 0) {
    lines.push("## 检索延迟", "");
    lines.push("| 变体 | cases | 均值 | p50 | p95 |", "|---|---|---|---|---|");
    const formatMs = (value: number | null): string => (value === null ? "—" : Math.round(value) + "ms");
    for (const row of report.latency) {
      lines.push(
        "| " + escapeCell(row.variant) + " | " + row.cases + " | " + formatMs(row.meanMs) + " | " +
          formatMs(row.p50Ms) + " | " + formatMs(row.p95Ms) + " |",
      );
    }
    lines.push("");
  }

  const generationRows = report.generation.filter(
    (row) =>
      row.answerF1 !== null ||
      row.answerRougeL !== null ||
      row.answerPointCoverage !== null ||
      row.contextRecall !== null ||
      row.negativeKeywordFree !== null ||
      row.refusalAccuracy !== null ||
      row.falseRefusalRate !== null,
  );
  if (generationRows.length > 0) {
    lines.push("## 生成质量 / 拒答 / 上下文覆盖", "");
    lines.push(
      "| 变体 | cases | 已生成 | 生成失败 | answerF1 | ROUGE-L | 要点覆盖 | contextRecall | 无禁止词 | 拒答准确率 | 误拒答率 |",
      "|---|---|---|---|---|---|---|---|---|---|---|",
    );
    for (const row of generationRows) {
      lines.push(
        "| " + escapeCell(row.variant) + " | " + row.cases + " | " + row.answered + " | " +
          row.generationErrors + " | " +
          pct(row.answerF1) + " | " + pct(row.answerRougeL) + " | " +
          pct(row.answerPointCoverage) + " | " + pct(row.contextRecall) + " | " +
          pct(row.negativeKeywordFree) + " | " + pct(row.refusalAccuracy) + " | " +
          pct(row.falseRefusalRate) + " |",
      );
    }
    lines.push("");
  }

  if (report.cost.length > 0) {
    lines.push("## 上下文 / 生成成本", "");
    lines.push("| 变体 | cases | 上下文均值 | 上下文 p50 | 上下文 p95 | promptTokens | completionTokens |");
    lines.push("|---|---|---|---|---|---|---|");
    const formatChars = (value: number | null): string => (value === null ? "—" : Math.round(value) + " 字符");
    for (const row of report.cost) {
      lines.push(
        "| " + escapeCell(row.variant) + " | " + row.cases + " | " +
          formatChars(row.contextChars.mean) + " | " + formatChars(row.contextChars.p50) + " | " +
          formatChars(row.contextChars.p95) + " | " +
          (row.promptTokens === null ? "—" : String(row.promptTokens)) + " | " +
          (row.completionTokens === null ? "—" : String(row.completionTokens)) + " |",
      );
    }
    lines.push("");
  }

  if (report.baseline) {
    lines.push("## 与基线对比", "");
    lines.push(
      "基线：" + escapeCell(report.baseline.path) +
        (report.baseline.generatedAt ? "（生成于 " + report.baseline.generatedAt + "）" : ""),
    );
    lines.push("");
    lines.push("| 变体 | 指标 | 基线 | 当前 | 变化 |", "|---|---|---|---|---|");
    for (const variant of report.baseline.variants) {
      for (const delta of variant.metrics) {
        lines.push(
          "| " + escapeCell(variant.variant) + " | " + delta.key + " | " + pct(delta.baseline) + " | " +
            pct(delta.current) + " | " + formatDelta(delta.delta) + " |",
        );
      }
    }
    lines.push("");
    if (report.baseline.newVariants.length > 0) {
      lines.push("> 基线中没有的变体（无法对比）：" + report.baseline.newVariants.join(", ") + "。", "");
    }
    if (report.baseline.removedVariants.length > 0) {
      lines.push("> 基线中存在、本次未评估的变体：" + report.baseline.removedVariants.join(", ") + "。", "");
    }
  }

  lines.push("## 门禁", "");
  if (report.gates.length === 0) {
    lines.push("未配置门禁（只出报告，不卡合并）。", "");
  } else {
    lines.push("| 变体 | 指标 | 阈值 | 实际 | 结果 |", "|---|---|---|---|---|");
    for (const gate of report.gates) {
      lines.push(
        "| " + escapeCell(gate.variant) + " | " + gate.key + " | " + gate.threshold.toFixed(3) + " | " +
          pct(gate.actual) + " | " + (gate.ok ? "PASS" : "FAIL") + " |",
      );
    }
    lines.push("");
    lines.push("> 门禁要求每个变体都达到阈值；未配置门禁时整体视为通过。", "");
  }

  lines.push("## 逐 case 明细", "");
  const detailKeys = keys;
  lines.push(
    "| 变体 | case | 金标数 | 回放 | 首个命中排名 | " + detailKeys.join(" | ") + " |",
  );
  lines.push("|---|---|---|---|---|" + detailKeys.map(() => "---").join("|") + "|");
  for (const result of report.results) {
    const firstHit = report.config.k
      .map((k) => {
        const rank = result.firstHitRank[String(k)];
        return "@" + k + "=" + (rank === null || rank === undefined ? "—" : String(rank));
      })
      .join(" ");
    lines.push(
      "| " + escapeCell(result.variant) + " | " + escapeCell(result.caseId) + " | " + result.expectedCount + " | " +
        (result.recorded ? (result.error === undefined ? "是" : "失败") : "缺失") + " | " + firstHit + " | " +
        detailKeys.map((key) => pct(result.metrics[key])).join(" | ") + " |",
    );
  }
  lines.push("");
  lines.push("> 指标口径：文档级（upload_uuid 去重，首次出现位置即排名）；缺失回放与检索失败按未命中计；金标 expected 为空的 case 不参与检索指标。", "");
  return lines.join("\n") + "\n";
}

/**
 * 追加一条报告历史（reports/history.jsonl）：主报告覆盖写，但每次运行的趋势
 * 追加保存，便于比较不同 commit/配置下的指标变化。
 */
export function appendRagEvalHistory(config: LoadedRagEvalConfig, report: RagEvalReport): string {
  const dir = config.report.dir;
  mkdirSync(dir, { recursive: true });
  const path = join(dir, REPORT_HISTORY_NAME);
  const entry = {
    schemaVersion: 1,
    generatedAt: report.generatedAt,
    mode: report.mode,
    configPath: report.config.sourcePath,
    datasetPath: report.config.datasetPath,
    variants: report.variants,
    gates: report.gates,
    coverage: report.coverage,
    generation: report.generation,
    cost: report.cost,
    thresholds: report.config.thresholds,
  };
  appendFileSync(path, JSON.stringify(entry) + "\n", "utf8");
  return path;
}

/** 按 config.report.formats 写出报告（目录不存在则创建）；同时追加 history.jsonl。 */
export function writeRagEvalReport(
  config: LoadedRagEvalConfig,
  report: RagEvalReport,
): { jsonPath: string | null; markdownPath: string | null } {
  const dir = config.report.dir;
  mkdirSync(dir, { recursive: true });
  let jsonPath: string | null = null;
  let markdownPath: string | null = null;
  if (config.report.formats.includes("json")) {
    jsonPath = join(dir, REPORT_JSON_NAME);
    writeFileSync(jsonPath, JSON.stringify(report, null, 2) + "\n", "utf8");
  }
  if (config.report.formats.includes("markdown")) {
    markdownPath = join(dir, REPORT_MD_NAME);
    writeFileSync(markdownPath, renderRagEvalMarkdown(report), "utf8");
  }
  appendRagEvalHistory(config, report);
  return { jsonPath, markdownPath };
}
