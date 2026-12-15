import { afterEach, describe, expect, it, vi } from "vitest";
import { ingestCloudDocument } from "../../src/rag/ingestion.js";
import { chunkTextHash } from "../../src/rag/embedding-cache.js";
import type { PgVectorStore } from "../../src/rag/pgvector-store.js";
import type { EmbeddingCachePort, InsertRow } from "../../src/rag/types.js";
import type { EmbeddingsClient } from "../../src/llm/embeddings.js";

/**
 * Shared ingestion core (extracted from RAGService.addCloudContent):
 *  - chunk → embedding cache lookup → embed misses → atomic version switch
 *  - idempotent reindex for one upload_uuid (one transaction replaces the old rows)
 *  - embedding count mismatch / incomplete write fail loudly
 *  - short content is a no-op (0 chunks, nothing written)
 *  - cache failures only degrade to "embed everything", never fail the ingest
 * Everything is a fake: no PostgreSQL, no gateway, no network.
 */

/** Long enough to produce several semantic chunks under the default chunk config. */
const LONG_CONTENT = Array.from(
  { length: 40 },
  (_, i) =>
    `第${i + 1}段：这是一段用于测试切块与入库流程的中文正文内容，包含足够多的字符以产生多个语义块，并验证原子版本切换。`,
).join("\n\n");

interface EmbeddingsFake {
  client: EmbeddingsClient;
  calls: string[][];
}

/** Fake gateway: one vector per text, derived from the text length so rows stay identifiable. */
function fakeEmbeddings(returnCount?: number): EmbeddingsFake {
  const calls: string[][] = [];
  const client: EmbeddingsClient = {
    async embedDocuments(texts: string[]) {
      calls.push([...texts]);
      const vectors = texts.map((text) => [text.length]);
      return returnCount === undefined ? vectors : vectors.slice(0, returnCount);
    },
    async embedQuery() {
      return [0.1, 0.2, 0.3];
    },
    async probeDimension() {
      return 3;
    },
  };
  return { client, calls };
}

interface StoreFake {
  store: PgVectorStore;
  events: string[];
  writes: InsertRow[][];
}

function fakeStore(opts: { written?: number } = {}): StoreFake {
  const events: string[] = [];
  const writes: InsertRow[][] = [];
  const store = {
    available: true,
    async replaceDocument(rows: InsertRow[]) {
      events.push("replace");
      writes.push(rows);
      return opts.written ?? rows.length;
    },
  } as unknown as PgVectorStore;
  return { store, events, writes };
}

interface CacheFake {
  port: EmbeddingCachePort;
  lookups: string[][];
  stores: Array<Array<{ hash: string; embedding: number[] }>>;
}

function fakeCache(
  opts: {
    enabled?: boolean;
    hits?: Map<string, number[]>;
    lookupError?: Error;
    storeError?: Error;
  } = {},
): CacheFake {
  const lookups: string[][] = [];
  const stores: Array<Array<{ hash: string; embedding: number[] }>> = [];
  const hits = opts.hits ?? new Map<string, number[]>();
  const port: EmbeddingCachePort = {
    enabled: opts.enabled ?? true,
    async lookup(hashes: string[]) {
      lookups.push([...hashes]);
      if (opts.lookupError) throw opts.lookupError;
      const found = new Map<string, number[]>();
      for (const hash of hashes) {
        const vector = hits.get(hash);
        if (vector) found.set(hash, vector);
      }
      return found;
    },
    async store(items) {
      stores.push(items.map((item) => ({ hash: item.hash, embedding: [...item.embedding] })));
      if (opts.storeError) throw opts.storeError;
    },
  };
  return { port, lookups, stores };
}

function doc(overrides: Partial<Parameters<typeof ingestCloudDocument>[1]> = {}) {
  return {
    uploadUuid: "upload-1",
    uid: "42",
    title: "云盘架构说明",
    content: LONG_CONTENT,
    ...overrides,
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("ingestCloudDocument", () => {
  it("chunks, embeds and atomically replaces the document in one store call", async () => {
    const embeddings = fakeEmbeddings();
    const store = fakeStore();
    const result = await ingestCloudDocument(
      { embeddings: embeddings.client, store: store.store },
      doc({ sourceType: "pdf" }),
    );

    const rows = store.writes[0];
    expect(rows.length).toBeGreaterThan(1);
    expect(result.chunks).toBe(rows.length);
    expect(embeddings.calls).toHaveLength(1);
    expect(embeddings.calls[0]).toHaveLength(rows.length);
    // one atomic write per document (DELETE old + INSERT new lives inside the store)
    expect(store.events).toEqual(["replace"]);

    // version prefix: uploadUuid:Date.now():
    const prefix = rows[0].chunkId.slice(0, rows[0].chunkId.lastIndexOf(":") + 1);
    expect(prefix).toMatch(/^upload-1:\d+:$/);
    rows.forEach((row, i) => {
      expect(row.chunkId).toBe(prefix + i);
      expect(row.uploadUuid).toBe("upload-1");
      expect(row.uid).toBe("42");
      expect(row.sourceType).toBe("pdf");
      expect(row.chunkIndex).toBe(i);
      expect(row.title).toBe("云盘架构说明");
      expect(row.text.length).toBeGreaterThan(5);
      expect(row.embedding).toHaveLength(1);
    });
  });

  it("uses a fresh version prefix on every reindex (old rows are replaced, not merged)", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    const embeddings = fakeEmbeddings();
    const store = fakeStore();

    await ingestCloudDocument({ embeddings: embeddings.client, store: store.store }, doc());
    const firstPrefix = store.writes[0][0].chunkId.slice(0, store.writes[0][0].chunkId.lastIndexOf(":") + 1);

    vi.setSystemTime(new Date("2026-01-02T00:00:00.000Z"));
    await ingestCloudDocument({ embeddings: embeddings.client, store: store.store }, doc());
    const secondPrefix = store.writes[1][0].chunkId.slice(0, store.writes[1][0].chunkId.lastIndexOf(":") + 1);

    expect(secondPrefix).not.toBe(firstPrefix);
    expect(store.events).toEqual(["replace", "replace"]);
  });

  it("throws when the embedding provider returns a different number of vectors", async () => {
    const embeddings = fakeEmbeddings(1);
    const store = fakeStore();
    const err = await ingestCloudDocument(
      { embeddings: embeddings.client, store: store.store },
      doc(),
    ).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain("embedding 数量不一致");
    expect(store.events).toEqual([]);
  });

  it("throws when the store reports an incomplete write", async () => {
    const embeddings = fakeEmbeddings();
    const store = fakeStore({ written: 1 });
    const err = await ingestCloudDocument(
      { embeddings: embeddings.client, store: store.store },
      doc(),
    ).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain("云盘索引写入不完整");
    expect(store.events).toEqual(["replace"]);
  });

  it("returns 0 chunks and touches nothing for too-short content", async () => {
    const embeddings = fakeEmbeddings();
    const store = fakeStore();
    const result = await ingestCloudDocument(
      { embeddings: embeddings.client, store: store.store },
      doc({ content: "  太短  " }),
    );

    expect(result.chunks).toBe(0);
    expect(embeddings.calls).toEqual([]);
    expect(store.events).toEqual([]);
  });
});

describe("ingestCloudDocument embedding cache", () => {
  /** Warm run without a cache, returning the written rows (one per unique chunk text). */
  async function warmRows(): Promise<{ rows: InsertRow[]; embeddings: EmbeddingsFake; store: StoreFake }> {
    const embeddings = fakeEmbeddings();
    const store = fakeStore();
    await ingestCloudDocument({ embeddings: embeddings.client, store: store.store }, doc());
    return { rows: store.writes[0], embeddings, store };
  }

  it("passes sha256(embeddingText) keys to the cache", async () => {
    const embeddings = fakeEmbeddings();
    const store = fakeStore();
    const cache = fakeCache();

    await ingestCloudDocument(
      { embeddings: embeddings.client, store: store.store, embeddingCache: cache.port },
      doc(),
    );

    const rows = store.writes[0];
    const expected = [...new Set(rows.map((row) => chunkTextHash(row.text)))];
    expect(cache.lookups).toHaveLength(1);
    expect(new Set(cache.lookups[0])).toEqual(new Set(expected));
    for (const hash of cache.lookups[0]) {
      expect(hash).toMatch(/^[0-9a-f]{64}$/);
    }
    // cold cache: everything embedded once and written back once
    expect(embeddings.calls[0]).toHaveLength(expected.length);
    expect(cache.stores).toHaveLength(1);
    expect(cache.stores[0]).toHaveLength(expected.length);
  });

  it("reuses cached vectors, embeds only misses and keeps chunk order", async () => {
    const { rows, embeddings, store } = await warmRows();
    const hits = new Map<string, number[]>();
    rows.forEach((row, i) => {
      if (i % 2 === 0) hits.set(chunkTextHash(row.text), [500 + i]);
    });
    const cache = fakeCache({ hits });
    embeddings.calls.length = 0;
    store.writes.length = 0;

    const result = await ingestCloudDocument(
      { embeddings: embeddings.client, store: store.store, embeddingCache: cache.port },
      doc(),
    );

    expect(result.chunks).toBe(rows.length);
    expect(cache.lookups).toHaveLength(1);
    const misses = rows.filter((_, i) => i % 2 !== 0);
    expect(embeddings.calls).toHaveLength(1);
    expect(embeddings.calls[0]).toHaveLength(misses.length);
    expect(cache.stores).toHaveLength(1);
    expect(cache.stores[0]).toHaveLength(misses.length);

    const written = store.writes[0];
    expect(written).toHaveLength(rows.length);
    written.forEach((row, i) => {
      expect(row.text).toBe(rows[i].text);
      expect(row.chunkIndex).toBe(i);
      const expected = i % 2 === 0 ? [500 + i] : [rows[i].text.length];
      expect(row.embedding).toEqual(expected);
    });
  });

  it("skips the gateway entirely when every chunk is cached", async () => {
    const { rows, embeddings, store } = await warmRows();
    const hits = new Map(rows.map((row, i) => [chunkTextHash(row.text), [700 + i]]));
    const cache = fakeCache({ hits });
    embeddings.calls.length = 0;
    store.writes.length = 0;

    const result = await ingestCloudDocument(
      { embeddings: embeddings.client, store: store.store, embeddingCache: cache.port },
      doc(),
    );

    expect(result.chunks).toBe(rows.length);
    expect(embeddings.calls).toEqual([]);
    expect(cache.stores).toEqual([]);
    store.writes[0].forEach((row, i) => {
      expect(row.embedding).toEqual([700 + i]);
    });
  });

  it("embeds identical chunk texts once and reuses the vector for every occurrence", async () => {
    // ~450 chars per paragraph: each one forms its own chunk under the default
    // target/max size, so the same paragraph repeated yields identical chunk text.
    const template = `这是一段重复出现的模板段落，用于验证相同文本只嵌入一次。`.repeat(15);
    const content = [template, template, template, template].join("\n\n");
    const embeddings = fakeEmbeddings();
    const store = fakeStore();
    const cache = fakeCache();

    const result = await ingestCloudDocument(
      { embeddings: embeddings.client, store: store.store, embeddingCache: cache.port },
      doc({ content }),
    );

    expect(result.chunks).toBe(4);
    expect(embeddings.calls).toHaveLength(1);
    expect(embeddings.calls[0]).toHaveLength(1);
    expect(cache.stores[0]).toHaveLength(1);
    const rows = store.writes[0];
    for (const row of rows) {
      expect(row.embedding).toEqual([row.text.length]);
    }
  });

  it("falls back to embedding everything when cache lookup fails", async () => {
    const embeddings = fakeEmbeddings();
    const store = fakeStore();
    const cache = fakeCache({ lookupError: new Error("pg down") });

    const result = await ingestCloudDocument(
      { embeddings: embeddings.client, store: store.store, embeddingCache: cache.port },
      doc(),
    );

    expect(result.chunks).toBeGreaterThan(0);
    expect(store.writes).toHaveLength(1);
    expect(embeddings.calls).toHaveLength(1);
    expect(embeddings.calls[0]).toHaveLength(result.chunks);
    // fresh vectors are still written back so later ingests can reuse them
    expect(cache.stores).toHaveLength(1);
  });

  it("keeps the ingest successful when writing the cache fails", async () => {
    const embeddings = fakeEmbeddings();
    const store = fakeStore();
    const cache = fakeCache({ storeError: new Error("insert failed") });

    const result = await ingestCloudDocument(
      { embeddings: embeddings.client, store: store.store, embeddingCache: cache.port },
      doc(),
    );

    expect(result.chunks).toBeGreaterThan(0);
    expect(store.writes).toHaveLength(1);
    expect(store.events).toEqual(["replace"]);
  });

  it("bypasses a disabled cache", async () => {
    const embeddings = fakeEmbeddings();
    const store = fakeStore();
    const cache = fakeCache({ enabled: false, hits: new Map([["a".repeat(64), [1]]]) });

    const result = await ingestCloudDocument(
      { embeddings: embeddings.client, store: store.store, embeddingCache: cache.port },
      doc(),
    );

    expect(result.chunks).toBeGreaterThan(0);
    expect(cache.lookups).toEqual([]);
    expect(cache.stores).toEqual([]);
    expect(embeddings.calls).toHaveLength(1);
    expect(embeddings.calls[0]).toHaveLength(result.chunks);
  });
});
