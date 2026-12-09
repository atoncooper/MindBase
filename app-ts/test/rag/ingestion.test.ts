import { afterEach, describe, expect, it, vi } from "vitest";
import { ingestCloudDocument } from "../../src/rag/ingestion.js";
import type { InsertRow, MilvusStore } from "../../src/rag/milvus.js";
import type { EmbeddingsClient } from "../../src/llm/embeddings.js";

/**
 * Shared ingestion core (extracted from RAGService.addCloudContent):
 *  - chunk → embed → versioned write → clean old versions
 *  - idempotent reindex for one upload_uuid (insert FIRST, delete old after)
 *  - embedding count mismatch / incomplete write fail loudly
 *  - short content is a no-op (0 chunks, nothing written)
 * Everything is a fake: no Milvus, no gateway, no network.
 */

/** Long enough to produce several semantic chunks under the default chunk config. */
const LONG_CONTENT = Array.from(
  { length: 40 },
  (_, i) =>
    `第${i + 1}段：这是一段用于测试切块与入库流程的中文正文内容，包含足够多的字符以产生多个语义块，并验证版本化写入与旧版本清理。`,
).join("\n\n");

interface EmbeddingsFake {
  client: EmbeddingsClient;
  calls: string[][];
}

function fakeEmbeddings(returnCount?: number): EmbeddingsFake {
  const calls: string[][] = [];
  const client: EmbeddingsClient = {
    async embedDocuments(texts: string[]) {
      calls.push([...texts]);
      const vectors = texts.map(() => [0.1, 0.2, 0.3]);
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
  store: MilvusStore;
  events: string[];
  inserts: Array<{ rows: InsertRow[]; partitionDt?: Date }>;
  deletes: string[];
}

function fakeStore(opts: { written?: number; monthlyPartitions?: boolean } = {}): StoreFake {
  const events: string[] = [];
  const inserts: Array<{ rows: InsertRow[]; partitionDt?: Date }> = [];
  const deletes: string[] = [];
  const store = {
    available: true,
    useMonthlyPartitions: opts.monthlyPartitions ?? false,
    async insert(rows: InsertRow[], partitionDt?: Date) {
      events.push("insert");
      inserts.push({ rows, partitionDt });
      return opts.written ?? rows.length;
    },
    async deleteByFilter(filter: string) {
      events.push("delete");
      deletes.push(filter);
    },
  } as unknown as MilvusStore;
  return { store, events, inserts, deletes };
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
  it("chunks, embeds and writes a new version, then cleans old versions", async () => {
    const embeddings = fakeEmbeddings();
    const store = fakeStore();
    const result = await ingestCloudDocument(
      { embeddings: embeddings.client, store: store.store },
      doc({ sourceType: "pdf" }),
    );

    const rows = store.inserts[0].rows;
    expect(rows.length).toBeGreaterThan(1);
    expect(result.chunks).toBe(rows.length);
    expect(embeddings.calls).toHaveLength(1);
    expect(embeddings.calls[0]).toHaveLength(rows.length);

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
      expect(row.embedding).toHaveLength(3);
    });

    // insert happens BEFORE the old-version cleanup (a failed insert must not erase the index)
    expect(store.events).toEqual(["insert", "delete"]);
    expect(store.deletes[0]).toBe(
      `upload_uuid == "upload-1" && chunk_id not like "${prefix}%"`,
    );
  });

  it("keeps the previous version searchable until the new insert has succeeded (reindex)", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    const embeddings = fakeEmbeddings();
    const store = fakeStore();

    await ingestCloudDocument({ embeddings: embeddings.client, store: store.store }, doc());
    const firstRows = store.inserts[0].rows;
    const firstPrefix = firstRows[0].chunkId.slice(0, firstRows[0].chunkId.lastIndexOf(":") + 1);

    vi.setSystemTime(new Date("2026-01-02T00:00:00.000Z"));
    await ingestCloudDocument({ embeddings: embeddings.client, store: store.store }, doc());
    const secondRows = store.inserts[1].rows;
    const secondPrefix = secondRows[0].chunkId.slice(0, secondRows[0].chunkId.lastIndexOf(":") + 1);

    expect(secondPrefix).not.toBe(firstPrefix);
    expect(store.events).toEqual(["insert", "delete", "insert", "delete"]);
    // the second cleanup only removes rows outside the NEW prefix
    expect(store.deletes[1]).toContain(secondPrefix);
    expect(store.deletes[1]).not.toContain(`${firstPrefix}%`);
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

  it("throws when the store reports an incomplete write (no cleanup)", async () => {
    const embeddings = fakeEmbeddings();
    const store = fakeStore({ written: 1 });
    const err = await ingestCloudDocument(
      { embeddings: embeddings.client, store: store.store },
      doc(),
    ).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain("云盘索引写入不完整");
    expect(store.events).toEqual(["insert"]);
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

  it("writes to a monthly partition when the store enables partitions", async () => {
    const embeddings = fakeEmbeddings();
    const store = fakeStore({ monthlyPartitions: true });
    await ingestCloudDocument({ embeddings: embeddings.client, store: store.store }, doc());
    expect(store.inserts[0].partitionDt).toBeInstanceOf(Date);
  });
});
