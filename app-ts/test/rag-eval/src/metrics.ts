import type { RagEvalMetricId } from "./config.js";
import type { ExpectedDoc } from "./types.js";

/**
 * 检索质量指标（纯函数，零 I/O、零副作用）。
 *
 * 口径：文档级——检索结果先按 upload_uuid 去重（首次出现位置即排名），
 * 全部指标按 top-K 截断。k 集合与指标集合来自 rag-eval.config.yaml。
 *
 *   recall@K    = 命中金标文档数 / 金标文档数
 *   hitRate@K   = top-K 是否命中任意金标文档（0/1）
 *   mrr@K       = 1 / 首个命中排名（未命中为 0）
 *   ndcg@K      = DCG@K / IDCG@K，相关度取 expected.grade（缺省 1，1~3 级）
 *   precision@K = 命中金标文档数 / K
 *   map@K       = 平均精度 AP@K = Σ(命中位置 i 的 precision@i) / min(|金标|, K)
 *
 * 输入只有「排名 + 金标」，不读文件、不访问网络：同一份回放可在任意机器复算。
 * 金标 expected 为空（只做生成判分）的 case 不参与检索指标聚合。
 */

/** 指标值按 "<metric>@<k>" 索引，与 config.thresholds 的 key 完全一致。 */
export type MetricKey = string;
export type MetricValueMap = Record<string, number>;

const KNOWN_METRICS: readonly RagEvalMetricId[] = ["recall", "hitRate", "mrr", "ndcg", "precision", "map"];

/** 一条 case 的指标输入。 */
export interface CaseMetricInput {
  caseId: string;
  /** 检索结果按排名顺序展开的 upload_uuid（重复项按首次出现位置去重）。 */
  rankedUploadUuids: readonly string[];
  /** 金标期望命中的文档；为空 = 该 case 只做生成判分。 */
  expected: readonly ExpectedDoc[];
}

/** 一条 case 的指标计算结果。 */
export interface CaseMetricResult {
  caseId: string;
  /** false = expected 为空：检索指标不适用（报告单独计数，不进入均值）。 */
  applicable: boolean;
  /** 去重后的金标文档数。 */
  expectedCount: number;
  /** 去重后的文档级排名。 */
  ranked: string[];
  /** "<metric>@<k>" -> 指标值；applicable=false 时为空对象。 */
  values: MetricValueMap;
  /** "<k>" -> 首个命中排名（1 基；未命中为 null），供逐 case 排查。 */
  firstHitRank: Record<string, number | null>;
}

/** 指标聚合结果。 */
export interface AggregateMetricsResult {
  /** "<metric>@<k>" -> 适用 case 的均值；无适用 case 时为 null。 */
  values: Record<string, number | null>;
  /** 参与聚合的 case 数（expected 非空）。 */
  cases: number;
}

/** 门禁判定结果（每个变体、每个阈值一行）。 */
export interface RagEvalGateResult {
  variant: string;
  metric: RagEvalMetricId;
  k: number;
  key: MetricKey;
  threshold: number;
  /** 实际均值；无适用 case 时为 null（门禁不通过）。 */
  actual: number | null;
  ok: boolean;
}

/** 指标 key（与配置阈值 key 同构）。 */
export function metricKey(metric: RagEvalMetricId, k: number): MetricKey {
  return metric + "@" + k;
}

/** 按指标优先、截断 k 升序展开配置声明的全部指标 key。 */
export function metricKeys(metrics: readonly RagEvalMetricId[], ks: readonly number[]): MetricKey[] {
  return metrics.flatMap((metric) => ks.map((k) => metricKey(metric, k)));
}

/** 文档级去重：去掉空值/空白项，保留每个 upload_uuid 的首次出现位置。 */
export function dedupeRanked(uuids: readonly string[]): string[] {
  const seen = new Set<string>();
  const ranked: string[] = [];
  for (const raw of uuids) {
    const uuid = raw.trim();
    if (uuid.length === 0 || seen.has(uuid)) continue;
    seen.add(uuid);
    ranked.push(uuid);
  }
  return ranked;
}

/** 金标去重（同一 upload_uuid 只保留首个 grade；缺省 grade 记 1）。 */
export function normalizeExpected(expected: readonly ExpectedDoc[]): Map<string, number> {
  const map = new Map<string, number>();
  for (const item of expected) {
    const uuid = item.uploadUuid.trim();
    if (uuid.length === 0 || map.has(uuid)) continue;
    map.set(uuid, item.grade ?? 1);
  }
  return map;
}

/** nDCG 增益：2^rel - 1（rel 取 1~3 级相关度）。 */
function gain(rel: number): number {
  return rel > 0 ? 2 ** rel - 1 : 0;
}

/** DCG：sum(gain(rel) / log2(rank + 1))，rank 从 1 开始。 */
function dcg(grades: readonly number[]): number {
  let sum = 0;
  for (let index = 0; index < grades.length; index += 1) {
    const rel = grades[index] as number;
    if (rel > 0) sum += gain(rel) / Math.log2(index + 2);
  }
  return sum;
}

/** 计算一条 case 在给定指标集合与截断集合上的指标值。 */
export function computeCaseMetrics(
  input: CaseMetricInput,
  metrics: readonly RagEvalMetricId[],
  ks: readonly number[],
): CaseMetricResult {
  const ranked = dedupeRanked(input.rankedUploadUuids);
  const expected = normalizeExpected(input.expected);
  const expectedCount = expected.size;
  const base: CaseMetricResult = {
    caseId: input.caseId,
    applicable: expectedCount > 0,
    expectedCount,
    ranked,
    values: {},
    firstHitRank: {},
  };
  if (expectedCount === 0) return base;

  const idealGrades = [...expected.values()].sort((a, b) => b - a);
  for (const k of ks) {
    const top = ranked.slice(0, k);
    const firstHitIndex = top.findIndex((uuid) => expected.has(uuid));
    const firstHitRank = firstHitIndex >= 0 ? firstHitIndex + 1 : null;
    const hits = top.reduce((acc, uuid) => acc + (expected.has(uuid) ? 1 : 0), 0);
    const idcg = dcg(idealGrades.slice(0, k));
    const ndcg = idcg > 0 ? dcg(top.map((uuid) => expected.get(uuid) ?? 0)) / idcg : 0;

    // AP@K：在每个命中位置累计 precision，再除以 min(金标数, K)
    let hitCount = 0;
    let precisionSum = 0;
    top.forEach((uuid, index) => {
      if (!expected.has(uuid)) return;
      hitCount += 1;
      precisionSum += hitCount / (index + 1);
    });
    const map = precisionSum / Math.min(expectedCount, k);

    const values: Record<RagEvalMetricId, number> = {
      recall: hits / expectedCount,
      hitRate: hits > 0 ? 1 : 0,
      mrr: firstHitRank !== null ? 1 / firstHitRank : 0,
      ndcg,
      precision: hits / k,
      map,
    };
    for (const metric of metrics) base.values[metricKey(metric, k)] = values[metric];
    base.firstHitRank[String(k)] = firstHitRank;
  }
  return base;
}

/** 对适用 case 取均值；无适用 case 时每个 key 均为 null（由门禁判失败）。 */
export function aggregateMetrics(
  results: readonly CaseMetricResult[],
  metrics: readonly RagEvalMetricId[],
  ks: readonly number[],
): AggregateMetricsResult {
  const keys = metricKeys(metrics, ks);
  const applicable = results.filter((result) => result.applicable);
  const values: Record<string, number | null> = {};
  for (const key of keys) {
    if (applicable.length === 0) {
      values[key] = null;
      continue;
    }
    const total = applicable.reduce((acc, result) => acc + (result.values[key] ?? 0), 0);
    values[key] = total / applicable.length;
  }
  return { values, cases: applicable.length };
}

/** 解析阈值 key "<metric>@<k>"；非法 key 返回 null（配置加载器已先行校验）。 */
export function parseThresholdKey(key: string): { metric: RagEvalMetricId; k: number } | null {
  const match = /^([A-Za-z][A-Za-z0-9]*)@(\d+)$/.exec(key.trim());
  if (!match) return null;
  const metric = match[1] as RagEvalMetricId;
  const k = Number(match[2]);
  if (!KNOWN_METRICS.includes(metric) || !Number.isInteger(k) || k <= 0) return null;
  return { metric, k };
}

/** 阈值排序：先按指标声明顺序，再按截断 k 升序，保证报告行稳定。 */
function sortedThresholdKeys(thresholds: Record<string, number>): string[] {
  return Object.keys(thresholds).sort((left, right) => {
    const a = parseThresholdKey(left);
    const b = parseThresholdKey(right);
    if (a === null || b === null) return left.localeCompare(right);
    const metricDelta = KNOWN_METRICS.indexOf(a.metric) - KNOWN_METRICS.indexOf(b.metric);
    return metricDelta !== 0 ? metricDelta : a.k - b.k;
  });
}

/**
 * 门禁：对单个变体的聚合指标逐一核对 config.thresholds。
 * 实际值缺失（没有适用 case）一律判失败——没有数据不能算通过。
 */
export function evaluateGates(
  variant: string,
  thresholds: Record<string, number>,
  aggregates: Record<string, number | null>,
): RagEvalGateResult[] {
  const gates: RagEvalGateResult[] = [];
  for (const key of sortedThresholdKeys(thresholds)) {
    const parsed = parseThresholdKey(key);
    const threshold = thresholds[key] as number;
    if (parsed === null) {
      gates.push({
        variant,
        metric: "recall",
        k: 0,
        key,
        threshold,
        actual: null,
        ok: false,
      });
      continue;
    }
    const actual = aggregates[key] ?? null;
    gates.push({
      variant,
      metric: parsed.metric,
      k: parsed.k,
      key,
      threshold,
      actual,
      ok: actual !== null && actual >= threshold,
    });
  }
  return gates;
}

/** 全部门禁通过（未配置门禁视为通过）。 */
export function allGatesPassed(gates: readonly RagEvalGateResult[]): boolean {
  return gates.every((gate) => gate.ok);
}
