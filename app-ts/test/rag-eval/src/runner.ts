import type { LoadedRagEvalConfig } from "./config.js";
import { loadGoldenCases } from "./dataset.js";
import {
  aggregateMetrics,
  allGatesPassed,
  computeCaseMetrics,
  dedupeRanked,
  evaluateGates,
  metricKeys,
  type CaseMetricResult,
  type RagEvalGateResult,
} from "./metrics.js";
import { RagEvalRecordingsError, readRecordings } from "./recordings.js";
import type { GoldenCase, RagEvalGenerationResult, RecordedCase } from "./types.js";

/**
 * 离线执行器：读 <recordingsDir>/<variant>.jsonl 回放 → 逐 case 计算指标 →
 * 按「变体 x 截断 k」汇总 → 按 config.thresholds 判定门禁。
 *
 * 全程只读本地文件：不连 PostgreSQL、不调 embedding/rerank，因此同一份回放
 * 可在任意机器与 CI 上确定性复算。回放由 live 录制流程（retrieve.ts，需要
 * PostgreSQL + embedding 端点）生成后随数据集提交。
 *
 * 缺失回放、配置矛盾（run.mode=live / judge 未接入）一律显式报错，
 * 不静默输出一份全 0 的假报告。
 */

export type RagEvalRunErrorCode =
  | "live_mode_unsupported"
  | "judge_unsupported"
  | "dataset_empty"
  | "recordings_unconfigured"
  | "recordings_missing"
  | "recordings_invalid"
  | "variant_not_found";

/** 执行前置条件不满足（回放缺失、模式/配置不支持等）。 */
export class RagEvalRunError extends Error {
  readonly code: RagEvalRunErrorCode;

  constructor(code: RagEvalRunErrorCode, message: string, options: { cause?: unknown } = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "RagEvalRunError";
    this.code = code;
  }
}

/** 单个 case 在某变体下的回放与指标结果。 */
export interface RagEvalCaseResult {
  variant: string;
  caseId: string;
  query: string;
  /** 回放文件里是否存在该 case（缺失按未命中计，并在报告里计数）。 */
  recorded: boolean;
  /** 回放行带 error（该 case 检索失败）；按未命中计。 */
  error?: string;
  expectedCount: number;
  /** 去重后的文档级排名（uploadUuid）。 */
  rankedUploadUuids: string[];
  /** "<metric>@<k>" -> 指标值；expected 为空时为空对象。 */
  metrics: Record<string, number>;
  /** "<k>" -> 首个命中排名（1 基；未命中 null）。 */
  firstHitRank: Record<string, number | null>;
  /** 金标 case 的分类（可选），用于分组指标。 */
  category?: string;
  /** 该 case 在录制时的检索耗时（毫秒；旧回放可能没有）。 */
  durationMs?: number;
}

/** 一个检索变体的汇总（回放覆盖 + 指标均值 + 门禁）。 */
export interface RagEvalVariantSummary {
  variant: string;
  rerank: boolean;
  hybrid: boolean;
  /** 金标集中参与检索指标的 case 数（expected 非空）。 */
  cases: number;
  /** 回放中出现的 case 数（含 error 行）。 */
  recorded: number;
  /** 回放缺失的 case 数（按未命中扣分）。 */
  missing: number;
  /** 回放行带 error 的 case 数（按未命中扣分）。 */
  errors: number;
  /** 回放中存在、但金标集已不存在的 case 数（数据集变更后的陈旧回放）。 */
  unknownCases: number;
  /** "<metric>@<k>" -> 均值；无适用 case 时为 null。 */
  metrics: Record<string, number | null>;
}

/** 分组维度：金标文档数 / 金标分类。 */
export type RagEvalGroupBy = "goldCount" | "category";

/** 一个变体在一个分组维度下的一个分组。 */
export interface RagEvalGroupSummary {
  variant: string;
  groupBy: RagEvalGroupBy;
  group: string;
  cases: number;
  /** "<metric>@<k>" -> 该分组均值。 */
  metrics: Record<string, number | null>;
}

/** 一次离线评估的完整结果。 */
export interface RagEvalRunOutcome {
  mode: "offline";
  /** 参与检索指标的金标 case 数。 */
  retrievalCases: number;
  /** 只做生成判分、被跳过的 case 数。 */
  generationOnlyCases: number;
  variants: RagEvalVariantSummary[];
  results: RagEvalCaseResult[];
  /** 生成质量/拒答/上下文覆盖的输入（含 answerable=false 的负例）。 */
  generationResults: RagEvalGenerationResult[];
  /** 按金标数/分类拆分的指标（定位“简单题掩盖问题”）。 */
  groups: RagEvalGroupSummary[];
  gates: RagEvalGateResult[];
  /** 全部门禁通过（未配置门禁视为通过）。 */
  allPassed: boolean;
}

export interface RunRagEvalOptions {
  config: LoadedRagEvalConfig;
  /** 缺省 = 从 config.dataset.path 加载金标集。 */
  cases?: GoldenCase[];
  /** 只评估指定变体 id（缺省 = config.retrieval.variants 全部）。 */
  variants?: string[];
}

/** 选中要评估的变体；未知 id 显式报错而不是静默忽略。 */
function selectVariants(config: LoadedRagEvalConfig, wanted?: string[]): LoadedRagEvalConfig["retrieval"]["variants"] {
  if (!wanted) return config.retrieval.variants;
  const selected = config.retrieval.variants.filter((variant) => wanted.includes(variant.id));
  const missing = wanted.filter((id) => !selected.some((variant) => variant.id === id));
  if (missing.length > 0) {
    throw new RagEvalRunError(
      "variant_not_found",
      "配置里的检索变体不存在：" + missing.join(", ") +
        "（可选：" + config.retrieval.variants.map((variant) => variant.id).join(", ") + "）",
    );
  }
  if (selected.length === 0) {
    throw new RagEvalRunError("variant_not_found", "没有可评估的检索变体");
  }
  return selected;
}

/** 金标数分桶：1 / 2 / 3+（避免把 1-doc 简单题和多文档题混在一起看）。 */
function goldCountGroup(count: number): string {
  if (count <= 1) return "1";
  if (count === 2) return "2";
  return "3+";
}

/** 按金标数/分类拆分变体指标；只统计参与检索指标的 case。 */
function aggregateGroups(
  config: LoadedRagEvalConfig,
  summaries: readonly RagEvalVariantSummary[],
  results: readonly RagEvalCaseResult[],
): RagEvalGroupSummary[] {
  const keys = metricKeys(config.metrics, config.retrieval.k);
  const groups: RagEvalGroupSummary[] = [];
  for (const summary of summaries) {
    const variantResults = results.filter(
      (item) => item.variant === summary.variant && item.expectedCount > 0,
    );
    for (const groupBy of ["goldCount", "category"] as const) {
      const buckets = new Map<string, RagEvalCaseResult[]>();
      for (const item of variantResults) {
        const group = groupBy === "goldCount"
          ? goldCountGroup(item.expectedCount)
          : (item.category?.trim().length ? item.category.trim() : "uncategorized");
        const bucket = buckets.get(group);
        if (bucket) bucket.push(item);
        else buckets.set(group, [item]);
      }
      const ordered = [...buckets.entries()].sort(([left], [right]) => {
        if (groupBy === "goldCount") return left.localeCompare(right, "en", { numeric: true });
        return left.localeCompare(right);
      });
      for (const [group, bucket] of ordered) {
        const metrics: Record<string, number | null> = {};
        for (const key of keys) {
          const values = bucket
            .map((item) => item.metrics[key])
            .filter((value): value is number => typeof value === "number");
          metrics[key] = values.length > 0
            ? values.reduce((sum, value) => sum + value, 0) / values.length
            : null;
        }
        groups.push({ variant: summary.variant, groupBy, group, cases: bucket.length, metrics });
      }
    }
  }
  return groups;
}

/** 读回放；missing 转成带操作提示的执行错误（CLI 直接打印给运维）。 */
function readVariantRecordings(config: LoadedRagEvalConfig, variantId: string): RecordedCase[] {
  try {
    return readRecordings(config, variantId);
  } catch (err) {
    if (err instanceof RagEvalRecordingsError && err.code === "recordings_not_found") {
      throw new RagEvalRunError(
        "recordings_missing",
        "缺少检索变体 " + variantId + " 的离线回放文件：" + (err.path ?? "(路径未知)") +
          "。先跑 live 录制（test/rag-eval 的 retrieve 流程，需要 PostgreSQL/pgvector + embedding 端点），" +
          "把回放文件提交后再离线计算指标。",
        { cause: err },
      );
    }
    throw err;
  }
}

/** 回放文件校验：caseId 必须唯一（重复行会让指标口径产生歧义）。 */
function indexRecordings(config: LoadedRagEvalConfig, variantId: string, items: RecordedCase[]): Map<string, RecordedCase> {
  const byId = new Map<string, RecordedCase>();
  for (const item of items) {
    if (byId.has(item.caseId)) {
      throw new RagEvalRunError(
        "recordings_invalid",
        "检索变体 " + variantId + " 的回放文件 caseId 重复：" + item.caseId + "（" +
          (config.dataset.recordingsDir ?? "") + "）",
      );
    }
    byId.set(item.caseId, item);
  }
  return byId;
}

/**
 * 跑一次离线评估。单个 case 的缺失/失败只计为未命中并记录，不中断整轮；
 * 只有前置条件（模式、配置、回放文件）不满足才抛错。
 */
export async function runRagEval(options: RunRagEvalOptions): Promise<RagEvalRunOutcome> {
  const { config } = options;
  if (config.run.mode === "live") {
    throw new RagEvalRunError(
      "live_mode_unsupported",
      "run.mode=live 是检索录制模式，不是指标计算模式。先跑 live 录制生成 dataset/recordings/*.jsonl，" +
        "再用 run.mode=offline 离线计算指标。",
    );
  }
  if (config.judge.enabled) {
    throw new RagEvalRunError(
      "judge_unsupported",
      "judge 判分尚未接入评估执行器：请把 judge.enabled 置 false（判分需要独立模型与 Key，暂不参与门禁）。",
    );
  }
  if (!config.dataset.recordingsDir) {
    throw new RagEvalRunError(
      "recordings_unconfigured",
      "dataset.recordingsDir 未配置：离线评估需要 <recordingsDir>/<variant>.jsonl 回放文件。",
    );
  }

  const cases = options.cases ?? loadGoldenCases(config);
  if (cases.length === 0) {
    throw new RagEvalRunError("dataset_empty", "金标集为空：" + config.dataset.path);
  }
  const variants = selectVariants(config, options.variants);
  const retrievalCases = cases.filter((item) => item.expected.length > 0);
  const generationOnlyCases = cases.length - retrievalCases.length;
  const allCaseIds = new Set(cases.map((item) => item.id));
  const caseById = new Map(cases.map((item) => [item.id, item]));
  const ks = config.retrieval.k;

  const results: RagEvalCaseResult[] = [];
  const summaries: RagEvalVariantSummary[] = [];
  const gates: RagEvalGateResult[] = [];
  const generationResults: RagEvalGenerationResult[] = [];

  for (const variant of variants) {
    const byId = indexRecordings(config, variant.id, readVariantRecordings(config, variant.id));
    let unknownCases = 0;
    for (const caseId of byId.keys()) {
      if (!allCaseIds.has(caseId)) unknownCases += 1;
    }

    for (const item of cases) {
      const recorded = byId.get(item.id);
      if (!recorded) continue;
      generationResults.push({
        variant: variant.id,
        caseId: item.id,
        answerable: item.answerable ?? true,
        expectedAnswerPoints: item.expectedAnswerPoints ?? [],
        ...(item.referenceAnswer !== undefined ? { referenceAnswer: item.referenceAnswer } : {}),
        ...(item.negativeKeywords !== undefined ? { negativeKeywords: item.negativeKeywords } : {}),
        ...(recorded.answer !== undefined ? { answer: recorded.answer } : {}),
        ...(recorded.answerError !== undefined ? { answerError: recorded.answerError } : {}),
        ...(recorded.contextChars !== undefined ? { contextChars: recorded.contextChars } : {}),
        ...(recorded.contextRecall !== undefined ? { contextRecall: recorded.contextRecall } : {}),
        ...(recorded.promptTokens !== undefined ? { promptTokens: recorded.promptTokens } : {}),
        ...(recorded.completionTokens !== undefined ? { completionTokens: recorded.completionTokens } : {}),
      });
    }

    const caseResults: RagEvalCaseResult[] = [];
    const metricResults: CaseMetricResult[] = [];
    for (const item of retrievalCases) {
      const recorded = byId.get(item.id);
      // 检索失败的行按未命中处理；缺失回放同样视为空排名（报告单独计数）。
      const ranked = recorded && recorded.error === undefined
        ? dedupeRanked(recorded.documents.map((doc) => doc.uploadUuid ?? ""))
        : [];
      const metric = computeCaseMetrics(
        { caseId: item.id, rankedUploadUuids: ranked, expected: item.expected },
        config.metrics,
        ks,
      );
      metricResults.push(metric);
      caseResults.push({
        variant: variant.id,
        caseId: item.id,
        query: item.query,
        recorded: recorded !== undefined,
        ...(recorded?.error !== undefined ? { error: recorded.error } : {}),
        expectedCount: metric.expectedCount,
        rankedUploadUuids: metric.ranked,
        metrics: metric.values,
        firstHitRank: metric.firstHitRank,
        ...(caseById.get(item.id)?.category?.trim().length
          ? { category: caseById.get(item.id)?.category?.trim() }
          : {}),
        ...(recorded?.durationMs !== undefined ? { durationMs: recorded.durationMs } : {}),
      });
    }

    const metrics = aggregateMetrics(metricResults, config.metrics, ks);
    results.push(...caseResults);
    summaries.push({
      variant: variant.id,
      rerank: variant.rerank,
      hybrid: variant.hybrid,
      cases: caseResults.length,
      recorded: caseResults.filter((item) => item.recorded).length,
      missing: caseResults.filter((item) => !item.recorded).length,
      errors: caseResults.filter((item) => item.error !== undefined).length,
      unknownCases,
      metrics: metrics.values,
    });
    gates.push(...evaluateGates(variant.id, config.thresholds, metrics.values));
  }

  return {
    mode: "offline",
    retrievalCases: retrievalCases.length,
    generationOnlyCases,
    variants: summaries,
    results,
    generationResults,
    groups: aggregateGroups(config, summaries, results),
    gates,
    allPassed: allGatesPassed(gates),
  };
}
