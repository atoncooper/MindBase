import { describe, expect, it } from "vitest";
import {
  aggregateMetrics,
  allGatesPassed,
  computeCaseMetrics,
  dedupeRanked,
  evaluateGates,
  metricKey,
  metricKeys,
  normalizeExpected,
  parseThresholdKey,
} from "./src/metrics.js";
import type { ExpectedDoc } from "./src/types.js";

/**
 * 指标纯函数单测：文档级去重、top-K 截断、nDCG 分级、聚合口径与门禁判定。
 * 全部离线，不依赖回放文件或 PostgreSQL。
 */

const ALL_METRICS = ["recall", "hitRate", "mrr", "ndcg", "precision"] as const;

function expected(...items: Array<[string, number?]>): ExpectedDoc[] {
  return items.map(([uploadUuid, grade]) => (grade === undefined ? { uploadUuid } : { uploadUuid, grade }));
}

describe("dedupeRanked / normalizeExpected", () => {
  it("排名按 upload_uuid 首次出现去重，去掉空值并裁剪空白", () => {
    expect(dedupeRanked([" a ", "a", "", "  ", "b", "a", "c"])).toEqual(["a", "b", "c"]);
    expect(dedupeRanked([])).toEqual([]);
  });

  it("金标按 uploadUuid 去重，grade 缺省记 1", () => {
    const map = normalizeExpected(expected(["u1", 3], ["u1", 1], ["u2"]));
    expect([...map.entries()]).toEqual([
      ["u1", 3],
      ["u2", 1],
    ]);
  });
});

describe("computeCaseMetrics — 单指标口径", () => {
  it("recall / hitRate / mrr / precision 在 top-K 截断上计算，重复 chunk 只算一次", () => {
    const result = computeCaseMetrics(
      {
        caseId: "q",
        // 同一文档多个 chunk：去重后排名 a > b > c，金标只命中 a
        rankedUploadUuids: ["a", "a", "b", "c"],
        expected: expected(["a", 3], ["d", 1]),
      },
      ALL_METRICS,
      [2, 5],
    );

    expect(result.applicable).toBe(true);
    expect(result.expectedCount).toBe(2);
    expect(result.ranked).toEqual(["a", "b", "c"]);
    expect(result.values[metricKey("recall", 2)]).toBe(0.5);
    expect(result.values[metricKey("hitRate", 2)]).toBe(1);
    expect(result.values[metricKey("mrr", 2)]).toBe(1);
    expect(result.values[metricKey("precision", 2)]).toBe(0.5);
    // precision@K 的分母固定为 K（与 IR 口径一致）：top-5 只命中 1 条
    expect(result.values[metricKey("precision", 5)]).toBe(0.2);
    expect(result.firstHitRank).toEqual({ "2": 1, "5": 1 });
  });

  it("首个命中超出截断窗口时 mrr 记 0；窗口内未命中同理", () => {
    const result = computeCaseMetrics(
      { caseId: "q", rankedUploadUuids: ["x", "y", "a"], expected: expected(["a"]) },
      ALL_METRICS,
      [2, 5],
    );
    expect(result.values[metricKey("mrr", 2)]).toBe(0);
    expect(result.values[metricKey("recall", 2)]).toBe(0);
    expect(result.firstHitRank["2"]).toBeNull();
    expect(result.values[metricKey("mrr", 5)]).toBeCloseTo(1 / 3, 10);
    expect(result.values[metricKey("recall", 5)]).toBe(1);
    expect(result.firstHitRank["5"]).toBe(3);
  });

  it("nDCG 用 expected.grade 分级：强相关排在前面得 1，倒序得部分分", () => {
    const ideal = computeCaseMetrics(
      { caseId: "q", rankedUploadUuids: ["b", "a"], expected: expected(["a", 1], ["b", 3]) },
      ["ndcg"],
      [2],
    );
    expect(ideal.values[metricKey("ndcg", 2)]).toBeCloseTo(1, 10);

    const reversed = computeCaseMetrics(
      { caseId: "q", rankedUploadUuids: ["a", "b"], expected: expected(["a", 1], ["b", 3]) },
      ["ndcg"],
      [2],
    );
    // DCG = 1/log2(2) + 7/log2(3)；IDCG = 7/log2(2) + 1/log2(3)
    const dcg = 1 + (2 ** 3 - 1) / Math.log2(3);
    const idcg = (2 ** 3 - 1) + 1 / Math.log2(3);
    expect(reversed.values[metricKey("ndcg", 2)]).toBeCloseTo(dcg / idcg, 10);
  });

  it("金标 expected 为空 = 仅生成判分：不适用、无指标值", () => {
    const result = computeCaseMetrics(
      { caseId: "q-gen", rankedUploadUuids: ["a"], expected: [] },
      ALL_METRICS,
      [2],
    );
    expect(result.applicable).toBe(false);
    expect(result.expectedCount).toBe(0);
    expect(result.values).toEqual({});
    expect(result.firstHitRank).toEqual({});
  });

  it("只返回配置声明的指标 key", () => {
    const result = computeCaseMetrics(
      { caseId: "q", rankedUploadUuids: ["a"], expected: expected(["a"]) },
      ["recall"],
      [2],
    );
    expect(Object.keys(result.values)).toEqual(["recall@2"]);
  });
});

describe("aggregateMetrics", () => {
  it("按适用 case 取均值，跳过仅生成判分的 case", () => {
    const first = computeCaseMetrics({ caseId: "a", rankedUploadUuids: ["u1"], expected: expected(["u1"]) }, ALL_METRICS, [2]);
    const second = computeCaseMetrics({ caseId: "b", rankedUploadUuids: [], expected: expected(["u1"]) }, ALL_METRICS, [2]);
    const skipped = computeCaseMetrics({ caseId: "c", rankedUploadUuids: ["u1"], expected: [] }, ALL_METRICS, [2]);

    const aggregate = aggregateMetrics([first, second, skipped], ALL_METRICS, [2]);
    expect(aggregate.cases).toBe(2);
    expect(aggregate.values[metricKey("recall", 2)]).toBe(0.5);
    expect(aggregate.values[metricKey("hitRate", 2)]).toBe(0.5);
    expect(aggregate.values[metricKey("mrr", 2)]).toBe(0.5);
  });

  it("没有适用 case 时均值为 null（不能默认成 0 通过）", () => {
    const aggregate = aggregateMetrics([], ALL_METRICS, [5]);
    expect(aggregate.cases).toBe(0);
    expect(aggregate.values[metricKey("recall", 5)]).toBeNull();
  });
});

describe("metricKeys / threshold key", () => {
  it("key 按指标优先、k 升序展开", () => {
    expect(metricKeys(["recall", "mrr"], [5, 10])).toEqual(["recall@5", "recall@10", "mrr@5", "mrr@10"]);
  });

  it("parseThresholdKey 接受合法 key，拒绝未知指标/非正 k", () => {
    expect(parseThresholdKey("recall@5")).toEqual({ metric: "recall", k: 5 });
    expect(parseThresholdKey("hitRate@10")).toEqual({ metric: "hitRate", k: 10 });
    expect(parseThresholdKey("bogus@5")).toBeNull();
    expect(parseThresholdKey("recall@0")).toBeNull();
    expect(parseThresholdKey("recall")).toBeNull();
  });
});

describe("evaluateGates", () => {
  it("实际 >= 阈值通过；实际缺失判失败；变体名回填到每条门禁", () => {
    const aggregates = {
      [metricKey("recall", 5)]: 0.75,
      [metricKey("mrr", 10)]: 0.9,
    };
    const gates = evaluateGates("dense", { "mrr@10": 0.75, "recall@5": 0.8 }, aggregates);
    expect(gates.map((gate) => gate.key)).toEqual(["recall@5", "mrr@10"]);
    expect(gates.find((gate) => gate.key === "recall@5")).toMatchObject({
      variant: "dense",
      metric: "recall",
      k: 5,
      threshold: 0.8,
      actual: 0.75,
      ok: false,
    });
    expect(gates.find((gate) => gate.key === "mrr@10")?.ok).toBe(true);

    const missing = evaluateGates("dense", { "ndcg@5": 0 }, {});
    expect(missing[0]?.actual).toBeNull();
    expect(missing[0]?.ok).toBe(false);
  });

  it("未配置门禁视为通过；任一失败则整体不通过", () => {
    expect(allGatesPassed([])).toBe(true);
    const gates = evaluateGates("dense", { "recall@5": 0.8 }, { "recall@5": 0.7 });
    expect(allGatesPassed(gates)).toBe(false);
  });
});

describe("map（平均精度 AP@K）", () => {
  it("全部命中且顺序正确时 AP=1", () => {
    const result = computeCaseMetrics(
      { caseId: "m1", rankedUploadUuids: ["u1", "u2"], expected: expected(["u1"], ["u2"]) },
      ["map"],
      [2],
    );
    expect(result.values[metricKey("map", 2)]).toBeCloseTo(1, 10);
  });

  it("命中位置有间隔时按 AP 公式计算", () => {
    // top-2 = [x, u1]，金标 = u1/u2 → AP@2 = (1/2) / min(2,2) = 0.25
    const result = computeCaseMetrics(
      { caseId: "m2", rankedUploadUuids: ["x", "u1"], expected: expected(["u1"], ["u2"]) },
      ["map"],
      [2],
    );
    expect(result.values[metricKey("map", 2)]).toBeCloseTo(0.25, 10);
  });

  it("金标数大于 K 时除以 K（标准 AP@K）", () => {
    // top-2 = [u1, x]，金标 3 个 → AP@2 = 1 / min(3,2) = 0.5
    const result = computeCaseMetrics(
      { caseId: "m3", rankedUploadUuids: ["u1", "x"], expected: expected(["u1"], ["u2"], ["u3"]) },
      ["map"],
      [2],
    );
    expect(result.values[metricKey("map", 2)]).toBeCloseTo(0.5, 10);
  });
});
