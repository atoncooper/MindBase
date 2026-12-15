import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeRagEvalConfig, type LoadedRagEvalConfig } from "./src/config.js";
import { metricKey } from "./src/metrics.js";
import { RagEvalRunError, runRagEval } from "./src/runner.js";
import type { GoldenCase, RecordedCase, RecordedDoc } from "./src/types.js";

/**
 * 离线执行器单测：临时目录里写金标集 + 回放文件，覆盖
 * 汇总口径（缺失/失败/陈旧回放）、门禁、变体筛选与前置错误。
 * 全程不连 PostgreSQL、不访问网络。
 */

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "rag-eval-runner-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const CASES: GoldenCase[] = [
  { id: "q-1", query: "查询一", expected: [{ uploadUuid: "u1", grade: 3 }] },
  { id: "q-2", query: "查询二", expected: [{ uploadUuid: "u2" }, { uploadUuid: "u3" }] },
  { id: "q-3", query: "查询三", expected: [{ uploadUuid: "u4" }] },
  { id: "q-4", query: "总结", expected: [], expectedAnswerPoints: ["要点"] },
];

const VARIANTS = [
  { id: "dense", rerank: false, hybrid: false },
  { id: "dense-rerank", rerank: true, hybrid: false },
];

function doc(caseId: string, uploadUuid: string, index: number): RecordedDoc {
  return { chunkId: caseId + "-c" + index, uploadUuid, score: 1 - index * 0.1 };
}

function recorded(caseId: string, uploadUuids: string[], error?: string): RecordedCase {
  return {
    caseId,
    query: caseId,
    documents: uploadUuids.map((uuid, index) => doc(caseId, uuid, index)),
    ...(error !== undefined ? { error } : {}),
  };
}

/** dense：q-1 命中、q-2 部分命中、q-3 缺失回放；另有一条金标集里已不存在的陈旧回放。 */
const RECORDINGS: Record<string, RecordedCase[]> = {
  dense: [recorded("q-1", ["u1"]), recorded("q-2", ["u5", "u2"]), recorded("q-old", ["u1"])],
  "dense-rerank": [
    recorded("q-1", ["u1"]),
    recorded("q-2", ["u2", "u3"]),
    recorded("q-3", [], "检索超时"),
  ],
};

interface SetupOptions {
  cases?: GoldenCase[];
  recordings?: Record<string, RecordedCase[]>;
  thresholds?: Record<string, number>;
  variants?: Array<{ id: string; rerank?: boolean; hybrid?: boolean }>;
  k?: number[];
  judge?: { enabled: boolean; model?: string; apiKey?: string };
  mode?: "offline" | "live";
}

/** 在临时目录写配置 + 金标集 + 回放，返回已解析的配置。 */
function setup(options: SetupOptions = {}): LoadedRagEvalConfig {
  const dir = tempDir();
  const cases = options.cases ?? CASES;
  const datasetDir = join(dir, "dataset");
  mkdirSync(datasetDir, { recursive: true });
  writeFileSync(
    join(datasetDir, "cases.jsonl"),
    cases.map((item) => JSON.stringify(item)).join("\n") + "\n",
    "utf8",
  );
  const recordings = options.recordings ?? RECORDINGS;
  const recordingsDir = join(dir, "recordings");
  mkdirSync(recordingsDir, { recursive: true });
  for (const [variantId, items] of Object.entries(recordings)) {
    writeFileSync(
      join(recordingsDir, variantId + ".jsonl"),
      items.map((item) => JSON.stringify(item)).join("\n") + "\n",
      "utf8",
    );
  }
  return normalizeRagEvalConfig(
    {
      version: 1,
      dataset: { path: "./dataset/cases.jsonl", recordingsDir: "./recordings" },
      retrieval: { k: options.k ?? [2, 5], defaultK: 2, variants: options.variants ?? VARIANTS },
      metrics: ["recall", "hitRate", "mrr", "ndcg"],
      thresholds: options.thresholds ?? {},
      ...(options.judge ? { judge: options.judge } : {}),
      run: { mode: options.mode ?? "offline" },
      report: { formats: ["json", "markdown"], dir: "./reports" },
    },
    { configPath: join(dir, "rag-eval.config.yaml") },
  );
}

async function expectRunError(promise: Promise<unknown>, code: string): Promise<RagEvalRunError> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(RagEvalRunError);
    expect((err as RagEvalRunError).code).toBe(code);
    return err as RagEvalRunError;
  }
  throw new Error("期望抛出 RagEvalRunError，但执行成功返回了");
}

describe("runRagEval — 离线回放汇总", () => {
  it("按变体汇总回放覆盖与指标均值，跳过仅生成判分的 case", async () => {
    const outcome = await runRagEval({ config: setup() });

    expect(outcome.mode).toBe("offline");
    expect(outcome.retrievalCases).toBe(3);
    expect(outcome.generationOnlyCases).toBe(1);
    expect(outcome.results).toHaveLength(6);
    expect(outcome.gates).toEqual([]);
    expect(outcome.allPassed).toBe(true);

    const dense = outcome.variants.find((variant) => variant.variant === "dense");
    expect(dense).toMatchObject({
      cases: 3,
      recorded: 2,
      missing: 1,
      errors: 0,
      unknownCases: 1,
      rerank: false,
      hybrid: false,
    });
    // q-1 命中、q-2 命中一半、q-3 缺失（未命中计分）
    expect(dense?.metrics[metricKey("recall", 2)]).toBeCloseTo(0.5, 10);
    expect(dense?.metrics[metricKey("recall", 5)]).toBeCloseTo(0.5, 10);
    expect(dense?.metrics[metricKey("mrr", 2)]).toBeCloseTo(0.5, 10);
    expect(dense?.metrics[metricKey("hitRate", 5)]).toBeCloseTo(2 / 3, 10);

    const rerank = outcome.variants.find((variant) => variant.variant === "dense-rerank");
    expect(rerank).toMatchObject({ cases: 3, recorded: 3, missing: 0, errors: 1, unknownCases: 0, rerank: true });
    expect(rerank?.metrics[metricKey("recall", 2)]).toBeCloseTo(2 / 3, 10);
    expect(rerank?.metrics[metricKey("mrr", 2)]).toBeCloseTo(2 / 3, 10);

    const missingCase = outcome.results.find(
      (item) => item.variant === "dense" && item.caseId === "q-3",
    );
    expect(missingCase).toMatchObject({ recorded: false, expectedCount: 1, rankedUploadUuids: [] });
    const errorCase = outcome.results.find(
      (item) => item.variant === "dense-rerank" && item.caseId === "q-3",
    );
    expect(errorCase?.error).toBe("检索超时");
    expect(errorCase?.rankedUploadUuids).toEqual([]);
  });

  it("只评估指定变体（缺省跑配置里的全部变体）", async () => {
    const outcome = await runRagEval({ config: setup(), variants: ["dense"] });
    expect(outcome.variants.map((variant) => variant.variant)).toEqual(["dense"]);
    expect(outcome.results).toHaveLength(3);
  });

  it("回放文件里的 caseId 重复 → 显式报错", async () => {
    const config = setup({
      recordings: { dense: [recorded("q-1", ["u1"]), recorded("q-1", ["u2"])] },
      variants: [{ id: "dense" }],
    });
    const err = await expectRunError(runRagEval({ config }), "recordings_invalid");
    expect(err.message).toContain("q-1");
  });
});

describe("runRagEval — 门禁", () => {
  it("阈值按变体分别判定；任一变体未达标则整体不通过", async () => {
    const outcome = await runRagEval({ config: setup({ thresholds: { "recall@2": 0.6 } }) });
    expect(outcome.gates).toHaveLength(2);
    const dense = outcome.gates.find((gate) => gate.variant === "dense");
    const rerank = outcome.gates.find((gate) => gate.variant === "dense-rerank");
    expect(dense).toMatchObject({ key: "recall@2", threshold: 0.6, ok: false });
    expect(dense?.actual).toBeCloseTo(0.5, 10);
    expect(rerank).toMatchObject({ key: "recall@2", threshold: 0.6, ok: true });
    expect(outcome.allPassed).toBe(false);
  });

  it("没有适用的金标 case 时门禁不通过（无数据不能算通过）", async () => {
    const config = setup({
      cases: [CASES[3] as GoldenCase],
      recordings: { dense: [recorded("q-4", ["u1"])] },
      variants: [{ id: "dense" }],
      thresholds: { "recall@2": 0 },
    });
    const outcome = await runRagEval({ config });
    expect(outcome.retrievalCases).toBe(0);
    expect(outcome.generationOnlyCases).toBe(1);
    expect(outcome.variants[0]?.cases).toBe(0);
    expect(outcome.variants[0]?.metrics[metricKey("recall", 2)]).toBeNull();
    expect(outcome.gates[0]?.ok).toBe(false);
    expect(outcome.allPassed).toBe(false);
  });
});

describe("runRagEval — 前置错误", () => {
  it("缺回放文件 → recordings_missing，并提示先跑 live 录制", async () => {
    const config = setup({ recordings: { dense: RECORDINGS.dense as RecordedCase[] } });
    const err = await expectRunError(runRagEval({ config, variants: ["dense-rerank"] }), "recordings_missing");
    expect(err.message).toContain("先跑 live 录制");
    expect(err.message).toContain("dense-rerank.jsonl");
  });

  it("未知变体 id → variant_not_found", async () => {
    const err = await expectRunError(runRagEval({ config: setup(), variants: ["nope"] }), "variant_not_found");
    expect(err.message).toContain("nope");
  });

  it("judge 开启 → judge_unsupported（判分未接入执行器）", async () => {
    const config = setup({ judge: { enabled: true, model: "judge-model", apiKey: "sk-test" } });
    await expectRunError(runRagEval({ config }), "judge_unsupported");
  });

  it("run.mode=live → live_mode_unsupported（录制与指标计算分离）", async () => {
    const config = setup({ mode: "live" });
    await expectRunError(runRagEval({ config }), "live_mode_unsupported");
  });
});

describe("runRagEval — 分组指标", () => {
  it("按金标数与分类拆分，方便识别简单题掩盖问题", async () => {
    const cases: GoldenCase[] = [
      { id: "g-1", query: "单文档", expected: [{ uploadUuid: "u1", grade: 3 }], category: "basic" },
      { id: "g-2", query: "多文档", expected: [{ uploadUuid: "u2" }, { uploadUuid: "u3" }], category: "multi" },
    ];
    const config = setup({
      cases,
      recordings: { dense: [recorded("g-1", ["u1"]), recorded("g-2", ["u2", "u3"])] },
      variants: [{ id: "dense" }],
      k: [2],
    });
    const outcome = await runRagEval({ config });

    const oneDoc = outcome.groups.find(
      (item) => item.variant === "dense" && item.groupBy === "goldCount" && item.group === "1",
    );
    expect(oneDoc).toMatchObject({ cases: 1 });
    expect(oneDoc?.metrics[metricKey("recall", 2)]).toBeCloseTo(1, 10);

    const multiDoc = outcome.groups.find(
      (item) => item.variant === "dense" && item.groupBy === "goldCount" && item.group === "2",
    );
    expect(multiDoc).toMatchObject({ cases: 1 });
    expect(multiDoc?.metrics[metricKey("recall", 2)]).toBeCloseTo(1, 10);

    const byCategory = outcome.groups.find(
      (item) => item.variant === "dense" && item.groupBy === "category" && item.group === "multi",
    );
    expect(byCategory).toMatchObject({ cases: 1 });
  });
});
describe("runRagEval — 生成/拒答结果", () => {
  it("把 answer/answerable/上下文成本带到 generationResults", async () => {
    const cases: GoldenCase[] = [
      {
        id: "a-1",
        query: "可回答",
        expected: [{ uploadUuid: "u1" }],
        expectedAnswerPoints: ["答案"],
        category: "basic",
      },
      { id: "n-1", query: "负例", expected: [], answerable: false, category: "negative" },
    ];
    const recordings: Record<string, RecordedCase[]> = {
      dense: [
        {
          ...recorded("a-1", ["u1"]),
          answer: "答案",
          contextChars: 100,
          contextRecall: 0.8,
          promptTokens: 10,
          completionTokens: 5,
        },
        {
          ...recorded("n-1", []),
          answer: "资料中没有相关信息，无法回答。",
          contextChars: 0,
        },
      ],
    };
    const config = setup({ cases, recordings, variants: [{ id: "dense" }], k: [2] });
    const outcome = await runRagEval({ config });

    expect(outcome.generationResults).toHaveLength(2);
    const answerable = outcome.generationResults.find((item) => item.caseId === "a-1");
    expect(answerable).toMatchObject({
      answerable: true,
      answer: "答案",
      contextChars: 100,
      contextRecall: 0.8,
      promptTokens: 10,
      completionTokens: 5,
    });
    const negative = outcome.generationResults.find((item) => item.caseId === "n-1");
    expect(negative?.answerable).toBe(false);
    expect(negative?.answer).toContain("无法回答");
  });
});

