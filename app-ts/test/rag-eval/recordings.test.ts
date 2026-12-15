import { afterEach, describe, expect, it } from "vitest";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeRagEvalConfig, type LoadedRagEvalConfig } from "./src/config.js";
import {
  appendRecordedCase,
  finalizeRecordings,
  prepareRecordingsForResume,
  readRecordings,
  recordingsMetaPath,
  recordingsPath,
} from "./src/recordings.js";
import { RagEvalRecordingsError } from "./src/recordings.js";
import type { RecordedCase } from "./src/types.js";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup(overrides: Record<string, unknown> = {}): { dir: string; config: LoadedRagEvalConfig } {
  const dir = mkdtempSync(join(tmpdir(), "rag-eval-recordings-"));
  tempDirs.push(dir);
  writeFileSync(join(dir, "golden.jsonl"), "{\"id\":\"q-1\"}\n", "utf8");
  const config = normalizeRagEvalConfig(
    {
      version: 1,
      dataset: { path: "./golden.jsonl", recordingsDir: "./recordings" },
      retrieval: { k: [5, 10], variants: [{ id: "dense" }] },
      ...overrides,
    },
    { configPath: join(dir, "rag-eval.config.yaml") },
  );
  return { dir, config };
}

function record(caseId: string, overrides: Partial<RecordedCase> = {}): RecordedCase {
  return { caseId, query: "query-" + caseId, documents: [], ...overrides };
}

describe("recordings — 追加 + 断点续录", () => {
  it("首次准备写 meta；append 后再次准备可复用", () => {
    const { config } = setup();
    const first = prepareRecordingsForResume(config, "dense");
    expect(first.fresh).toBe(true);
    expect(existsSync(recordingsMetaPath(config, "dense"))).toBe(true);

    appendRecordedCase(config, "dense", record("c-1"));
    appendRecordedCase(config, "dense", record("c-2"));

    const second = prepareRecordingsForResume(config, "dense");
    expect(second.fresh).toBe(false);
    expect(second.reusable.map((item) => item.caseId)).toEqual(["c-1", "c-2"]);
    expect(second.retriedErrors).toBe(0);
  });

  it("失败记录会从文件剔除并重跑，损坏行被丢弃修复", () => {
    const { config } = setup();
    prepareRecordingsForResume(config, "dense");
    appendRecordedCase(config, "dense", record("ok"));
    appendRecordedCase(config, "dense", record("failed", { error: "timeout" }));
    appendFileSync(recordingsPath(config, "dense"), "not-json\n", "utf8");

    const state = prepareRecordingsForResume(config, "dense");
    expect(state.reusable.map((item) => item.caseId)).toEqual(["ok"]);
    expect(state.retriedErrors).toBe(1);
    expect(state.corruptLines).toBe(1);
    const lines = readFileSync(recordingsPath(config, "dense"), "utf8").trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!).caseId).toBe("ok");
  });

  it("配置指纹变化会归档旧回放并重新开始", () => {
    const { config } = setup();
    prepareRecordingsForResume(config, "dense");
    appendRecordedCase(config, "dense", record("old"));

    const changed = normalizeRagEvalConfig(
      {
        version: 1,
        dataset: { path: "./golden.jsonl", recordingsDir: "./recordings" },
        retrieval: { k: [5, 10], variants: [{ id: "dense" }] },
        generation: { enabled: true, model: "m", baseUrl: "http://127.0.0.1:11434/v1", apiKey: "k" },
      },
      { configPath: join(config.configDir, "rag-eval.config.yaml") },
    );
    const state = prepareRecordingsForResume(changed, "dense");
    expect(state.fresh).toBe(true);
    expect(state.archivedPath).not.toBeNull();
    expect(existsSync(state.archivedPath as string)).toBe(true);
    expect(existsSync(recordingsPath(changed, "dense"))).toBe(false);
  });

  it("force 归档旧文件；finalize 按输入顺序原子重写", () => {
    const { config } = setup();
    prepareRecordingsForResume(config, "dense");
    appendRecordedCase(config, "dense", record("b"));
    appendRecordedCase(config, "dense", record("a"));

    finalizeRecordings(config, "dense", [record("a"), record("b")]);
    expect(readRecordings(config, "dense").map((item) => item.caseId)).toEqual(["a", "b"]);

    const forced = prepareRecordingsForResume(config, "dense", { force: true });
    expect(forced.fresh).toBe(true);
    expect(forced.archivedPath).not.toBeNull();
  });

  it("严格读取缺失文件抛 recordings_not_found", () => {
    const { config } = setup();
    expect(() => readRecordings(config, "dense")).toThrow(RagEvalRecordingsError);
    try {
      readRecordings(config, "dense");
    } catch (err) {
      expect((err as RagEvalRecordingsError).code).toBe("recordings_not_found");
    }
  });

  it("generationMs 等新字段可通过严格校验", () => {
    const { config } = setup();
    const path = finalizeRecordings(config, "dense", [
      record("g-1", { generationMs: 123, contextChars: 456, answer: "a", contextRecall: 0.5 }),
    ]);
    expect(path).toBe(recordingsPath(config, "dense"));
    const [item] = readRecordings(config, "dense");
    expect(item?.generationMs).toBe(123);
  });
});
