import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { normalizeRagEvalConfig, type LoadedRagEvalConfig } from "./src/config.js";
import { loadGoldenCases } from "./src/dataset.js";
import { resolveCorpusDir, stableUploadUuid, toPosixPath } from "./src/ingest.js";

const EVAL_DIR = dirname(fileURLToPath(import.meta.url));

/** 显式使用 starter 数据集（不依赖默认配置当前指向的数据集）。 */
function starterConfig(): LoadedRagEvalConfig {
  return normalizeRagEvalConfig(
    {
      version: 1,
      dataset: {
        path: "./dataset/cloud-drive.jsonl",
        corpusDir: "./dataset/corpus",
        recordingsDir: "./dataset/recordings",
      },
      retrieval: { k: [5, 10], variants: [{ id: "dense" }] },
    },
    { configPath: join(EVAL_DIR, "rag-eval.config.yaml") },
  );
}

/**
 * 数据集一致性守护：金标引用的 uploadUuid 必须与 corpus 目录一一对应，
 * uploadUuid 必须由相对路径确定性派生（重灌后稳定）。
 * 改语料/金标后 CI 会在这里失败，防止「金标指向不存在的文档」。
 */

function corpusIds(): Map<string, string> {
  const config = starterConfig();
  const root = resolveCorpusDir(config);
  const map = new Map<string, string>();
  for (const name of readdirSync(root).sort()) {
    if (!name.endsWith(".md")) continue;
    const content = readFileSync(join(root, name), "utf8");
    expect(content.trim().length, name + " 内容过短").toBeGreaterThan(100);
    const relativePath = toPosixPath(name);
    const id = stableUploadUuid(relativePath);
    expect(id.startsWith("eval-")).toBe(true);
    expect(id.length).toBe(29);
    expect(map.has(id), "uploadUuid 派生冲突：" + name).toBe(false);
    map.set(id, name);
  }
  return map;
}

const evalConfig = starterConfig();
// 评测数据集与报告不入库：未携带本地数据集的检出（如 CI）跳过一致性守护。
const datasetAvailable =
  existsSync(evalConfig.dataset.path) && existsSync(resolveCorpusDir(evalConfig));

describe.skipIf(!datasetAvailable)("rag-eval 数据集一致性", () => {
  it("corpus 非空且 uploadUuid 由相对路径确定性派生", () => {
    const ids = corpusIds();
    expect(ids.size).toBeGreaterThanOrEqual(3);
  });

  it("金标 case id 唯一，且 expected/uploadUuids 都指向已有语料", () => {
    const config = starterConfig();
    const cases = loadGoldenCases(config);
    const ids = corpusIds();
    expect(cases.length).toBeGreaterThanOrEqual(10);
    expect(new Set(cases.map((item) => item.id)).size).toBe(cases.length);

    let crossDoc = 0;
    for (const item of cases) {
      expect(item.query.trim().length).toBeGreaterThan(0);
      for (const expected of item.expected) {
        expect(ids.has(expected.uploadUuid), item.id + " 引用了不存在的文档：" + expected.uploadUuid).toBe(true);
      }
      for (const scoped of item.uploadUuids ?? []) {
        expect(ids.has(scoped), item.id + " 的 uploadUuids 引用了不存在的文档：" + scoped).toBe(true);
      }
      if (item.expected.length > 1) crossDoc += 1;
    }
    expect(crossDoc, "至少需要一条跨文档 case").toBeGreaterThanOrEqual(1);
  });

  it("存在只做生成判分的 case（expected 为空 + 答案要点）", () => {
    const config = starterConfig();
    const cases = loadGoldenCases(config);
    const generationOnly = cases.filter((item) => item.expected.length === 0);
    expect(generationOnly.length).toBeGreaterThanOrEqual(1);
    expect(generationOnly[0]?.expectedAnswerPoints?.length ?? 0).toBeGreaterThan(0);
  });
});
