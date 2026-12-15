import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeRagEvalConfig, type LoadedRagEvalConfig } from "./src/config.js";
import { retrieveRecordings } from "./src/retrieve.js";
import { recordingsPath } from "./src/recordings.js";
import type { GoldenCase } from "./src/types.js";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const CASES: GoldenCase[] = [
  { id: "q-1", query: "one", expected: [{ uploadUuid: "u1" }], category: "questanswer_1doc" },
  { id: "q-2", query: "bad", expected: [{ uploadUuid: "u1" }], category: "questanswer_1doc" },
];

function setup(): { config: LoadedRagEvalConfig; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "rag-eval-retrieve-"));
  tempDirs.push(dir);
  writeFileSync(join(dir, "golden.jsonl"), JSON.stringify({ id: "q-1", query: "one" }) + "\n", "utf8");
  const config = normalizeRagEvalConfig(
    {
      version: 1,
      dataset: { path: "./golden.jsonl", recordingsDir: "./recordings" },
      retrieval: { k: [5, 10], variants: [{ id: "dense" }] },
      run: { mode: "live", concurrency: 2 },
    },
    { configPath: join(dir, "rag-eval.config.yaml") },
  );
  return { config, dir };
}

function fakeRuntime(onSearch?: (query: string) => void) {
  const document = {
    text: "doc",
    score: 1,
    metadata: {
      chunkId: "chunk-1",
      uploadUuid: "u1",
      title: "t",
      sectionTitle: "s",
      contentType: "text/markdown",
    },
  };
  return {
    searchCalls: 0,
    rag: {
      search: async (query: string) => {
        onSearch?.(query);
        return { documents: [document], degraded: false };
      },
    },
    close: async () => undefined,
  } as never;
}

describe("retrieveRecordings — append + 断点续录", () => {
  it("每个 case 完成后 append；第二次运行跳过已完成 case", async () => {
    const { config } = setup();
    const runtime = fakeRuntime();
    const first = await retrieveRecordings({ config, cases: CASES, runtime, write: true });
    expect(first[0]).toMatchObject({ variant: "dense", cases: 2, failed: 0, newlyRecorded: 2, resumed: 0 });
    const path = recordingsPath(config, "dense");
    expect(readFileSync(path, "utf8").trim().split("\n")).toHaveLength(2);
    expect(readFileSync(join(config.report.dir, "record.log"), "utf8")).toContain("检索录制完成");

    const second = await retrieveRecordings({ config, cases: CASES, runtime, write: true });
    expect(second[0]).toMatchObject({ cases: 2, failed: 0, newlyRecorded: 0, resumed: 2 });
  });

  it("失败的 case 落盘后下次自动重跑，成功后文件恢复为全量", async () => {
    const { config } = setup();
    const failing = fakeRuntime((query) => {
      if (query === "bad") throw new Error("boom");
    });
    const first = await retrieveRecordings({ config, cases: CASES, runtime: failing, write: true });
    expect(first[0]?.failed).toBe(1);
    expect(readFileSync(recordingsPath(config, "dense"), "utf8").trim().split("\n")).toHaveLength(2);

    const healthy = fakeRuntime();
    const second = await retrieveRecordings({ config, cases: CASES, runtime: healthy, write: true });
    expect(second[0]).toMatchObject({ failed: 0, newlyRecorded: 1, resumed: 1, retriedErrors: 1 });
    expect(readFileSync(recordingsPath(config, "dense"), "utf8").trim().split("\n")).toHaveLength(2);
  });
});
