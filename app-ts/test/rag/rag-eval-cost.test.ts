import { afterEach, describe, expect, it } from "vitest";
import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EmbeddingsClient } from "../../src/llm/embeddings.js";
import { CachingEmbeddings } from "../rag-eval/src/embedding-cache.js";
import { currentChunkParams, hashContent, shouldSkipIngest, stableUploadUuid } from "../rag-eval/src/ingest.js";
import type { IngestManifest } from "../rag-eval/src/types.js";

/**
 * 评测成本控制契约（离线）：
 *  - embedding 磁盘缓存：同模型同文本只真实调用一次；跨实例复用；模型隔离；
 *  - 增量入库指纹：语料/模型/切块参数/维度都没变才跳过（零 embedding、零向量写入）。
 */

const tempDirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "rag-eval-cost-"));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fakeInner(): { inner: EmbeddingsClient; calls: () => number; texts: () => string[] } {
  let calls = 0;
  const texts: string[] = [];
  const inner: EmbeddingsClient = {
    async embedDocuments(batch: string[]): Promise<number[][]> {
      calls += 1;
      texts.push(...batch);
      return batch.map(() => [0.1, 0.2]);
    },
    async embedQuery(text: string): Promise<number[]> {
      calls += 1;
      texts.push(text);
      return [0.1, 0.2];
    },
    async probeDimension(): Promise<number> {
      return 2;
    },
  };
  return { inner, calls: () => calls, texts: () => texts };
}

describe("CachingEmbeddings（省钱核心）", () => {
  it("首次真实调用，二次同文本全部命中缓存（不再调用网关）", async () => {
    const dir = tempDir();
    const fake = fakeInner();
    const cache = new CachingEmbeddings({ dir, model: "model-a", inner: fake.inner });

    const first = await cache.embedDocuments(["文本一", "文本二"]);
    expect(first).toHaveLength(2);
    expect(fake.calls()).toBe(1);
    expect(cache.cacheStats).toMatchObject({ hits: 0, misses: 2, embeddedTexts: 2 });

    const second = await cache.embedDocuments(["文本一", "文本二"]);
    expect(second).toHaveLength(2);
    expect(fake.calls()).toBe(1); // 没有新增真实调用
    expect(cache.cacheStats).toMatchObject({ hits: 2, misses: 2, embeddedTexts: 2 });
  });

  it("embedQuery 命中已有文本缓存（多检索变体复用 query 向量）", async () => {
    const dir = tempDir();
    const fake = fakeInner();
    const cache = new CachingEmbeddings({ dir, model: "model-a", inner: fake.inner });
    await cache.embedDocuments(["同一个 query"]);
    expect(fake.calls()).toBe(1);
    await cache.embedQuery("同一个 query");
    expect(fake.calls()).toBe(1);
  });

  it("缓存可跨实例复用（重启/重复跑不重复付费）", async () => {
    const dir = tempDir();
    const firstFake = fakeInner();
    const first = new CachingEmbeddings({ dir, model: "model-a", inner: firstFake.inner });
    await first.embedDocuments(["持久化文本"]);

    const secondFake = fakeInner();
    const second = new CachingEmbeddings({ dir, model: "model-a", inner: secondFake.inner });
    const vectors = await second.embedDocuments(["持久化文本"]);
    expect(vectors).toEqual([[0.1, 0.2]]);
    expect(secondFake.calls()).toBe(0); // 全命中
  });

  it("不同模型分文件、不串用向量", async () => {
    const dir = tempDir();
    const a = new CachingEmbeddings({ dir, model: "model-a", inner: fakeInner().inner });
    const b = new CachingEmbeddings({ dir, model: "model-b", inner: fakeInner().inner });
    expect(a.cacheFile).not.toBe(b.cacheFile);
    await a.embedDocuments(["x"]);
    const bFake = fakeInner();
    const b2 = new CachingEmbeddings({ dir, model: "model-b", inner: bFake.inner });
    await b2.embedDocuments(["x"]);
    expect(bFake.calls()).toBe(1); // 换模型必须真实调用
  });

  it("缓存文件损坏的行被忽略，不影响评测", async () => {
    const dir = tempDir();
    const cache = new CachingEmbeddings({ dir, model: "model-a", inner: fakeInner().inner });
    await cache.embedDocuments(["y"]);
    appendFileSync(cache.cacheFile, "this-is-not-json\n", "utf8");

    const fake = fakeInner();
    const reloaded = new CachingEmbeddings({ dir, model: "model-a", inner: fake.inner });
    const vectors = await reloaded.embedDocuments(["y"]);
    expect(vectors).toEqual([[0.1, 0.2]]);
    expect(fake.calls()).toBe(0);
  });
});

describe("shouldSkipIngest（增量入库）", () => {
  const chunkParams = currentChunkParams();
  const files = [
    {
      file: "a.md",
      uploadUuid: stableUploadUuid("a.md"),
      title: "a",
      chunks: 2,
      contentHash: hashContent("alpha"),
      mime: "text/plain",
    },
  ];
  const manifest = (overrides: Partial<IngestManifest> = {}): IngestManifest => ({
    version: 1,
    collection: "cloud_drive_eval",
    uid: "990001",
    embedding: { model: "text-embedding-v4", dimension: 8 },
    chunkParams,
    generatedAt: "2026-01-01T00:00:00.000Z",
    files,
    ...overrides,
  });
  const current = (overrides: Partial<Parameters<typeof shouldSkipIngest>[1]> = {}) => ({
    collection: "cloud_drive_eval",
    uid: "990001",
    embeddingModel: "text-embedding-v4",
    embeddingDimension: 0,
    chunkParams,
    files: [{ file: "a.md", contentHash: hashContent("alpha") }],
    ...overrides,
  });

  it("语料/模型/切块参数都没变 → 跳过（零调用）", () => {
    expect(shouldSkipIngest(manifest(), current())).toBe(true);
  });

  it("正文变化 / 切块参数变化 / 模型变化 / 维度不符 / upload_uuid 规则变化 → 不跳过", () => {
    expect(shouldSkipIngest(manifest(), current({ files: [{ file: "a.md", contentHash: hashContent("beta") }] }))).toBe(false);
    expect(
      shouldSkipIngest(manifest(), current({ chunkParams: { ...chunkParams, overlap: chunkParams.overlap + 1 } })),
    ).toBe(false);
    expect(shouldSkipIngest(manifest(), current({ embeddingModel: "bge-m3" }))).toBe(false);
    expect(shouldSkipIngest(manifest(), current({ embeddingDimension: 16 }))).toBe(false);
    expect(
      shouldSkipIngest(manifest({ files: [{ ...files[0]!, uploadUuid: "eval-broken" }] }), current()),
    ).toBe(false);
  });

  it("没有 manifest（首次/旧格式）→ 不跳过", () => {
    expect(shouldSkipIngest(null, current())).toBe(false);
  });

  it("hashContent 稳定且区分内容", () => {
    expect(hashContent("abc")).toBe(hashContent("abc"));
    expect(hashContent("abc")).not.toBe(hashContent("abd"));
    expect(hashContent("abc")).toHaveLength(64);
  });
});
