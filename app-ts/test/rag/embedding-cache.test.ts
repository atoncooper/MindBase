import { afterEach, describe, expect, it } from "vitest";
import { config } from "../../src/config/index.js";
import type { PostgresConnection } from "../../src/infra/postgres.js";
import {
  CHUNK_EMBEDDING_CACHE_TABLE,
  ChunkEmbeddingCache,
  chunkTextHash,
} from "../../src/rag/embedding-cache.js";

/**
 * Offline tests for the chunk-embedding reuse cache: a fake pg Pool/Client
 * captures the SQL, so the DDL, the ANY-batch lookup and the ON CONFLICT upsert
 * are covered without PostgreSQL. Best-effort semantics are asserted too:
 * a missing connection / failing query only disables reuse, never throws.
 */

type QueryCall = { sql: string; params?: unknown[] };

interface FakePg {
  connection: PostgresConnection;
  calls: QueryCall[];
  releases: () => number;
}

type Handler = (call: QueryCall) => unknown;

function fakePg(handler: Handler = () => ({ rows: [] })): FakePg {
  const calls: QueryCall[] = [];
  let releases = 0;
  const run = async (sql: string, params?: unknown[]) => {
    const call: QueryCall = { sql, params };
    calls.push(call);
    const result = handler(call);
    if (result instanceof Error) throw result;
    return result ?? { rows: [] };
  };
  const client = {
    query: run,
    release() {
      releases += 1;
    },
  };
  const pool = {
    connect: async () => client,
    query: run,
  };
  return {
    connection: { pool } as unknown as PostgresConnection,
    calls,
    releases: () => releases,
  };
}

const H1 = chunkTextHash("hello");
const H2 = chunkTextHash("world");

afterEach(() => {
  config.embedding.chunkCacheEnabled = true;
});

describe("chunkTextHash", () => {
  it("produces a stable 64-char sha256 hex digest", () => {
    expect(chunkTextHash("同一段文本")).toBe(chunkTextHash("同一段文本"));
    expect(chunkTextHash("同一段文本")).toMatch(/^[0-9a-f]{64}$/);
    expect(chunkTextHash("a")).not.toBe(chunkTextHash("b"));
  });
});

describe("ChunkEmbeddingCache", () => {
  it("is disabled without a PostgreSQL connection and never throws", async () => {
    const cache = new ChunkEmbeddingCache(null, { model: "test-model", dimension: 4 });

    expect(cache.enabled).toBe(false);
    await expect(cache.lookup([H1])).resolves.toEqual(new Map());
    await expect(cache.store([{ hash: H1, embedding: [0.1, 0.2, 0.3, 0.4] }])).resolves.toBeUndefined();
  });

  it("is disabled when chunkCacheEnabled is false", () => {
    config.embedding.chunkCacheEnabled = false;
    const pg = fakePg();
    const cache = new ChunkEmbeddingCache(pg.connection, { model: "test-model", dimension: 4 });

    expect(cache.enabled).toBe(false);
  });

  it("creates the cache table with the configured dimension", async () => {
    const pg = fakePg();
    const cache = new ChunkEmbeddingCache(pg.connection, { model: "test-model", dimension: 8 });

    await cache.initialize();

    expect(cache.enabled).toBe(true);
    const sqls = pg.calls.map((call) => call.sql).join("\n");
    expect(sqls).toContain("CREATE EXTENSION IF NOT EXISTS vector");
    expect(sqls).toContain(`CREATE TABLE IF NOT EXISTS ${CHUNK_EMBEDDING_CACHE_TABLE}`);
    expect(sqls).toContain("embedding vector(8)");
    expect(sqls).toContain("PRIMARY KEY (model, dimension, text_sha256)");
    expect(pg.releases()).toBe(1);
  });

  it("initializes at most once", async () => {
    const pg = fakePg();
    const cache = new ChunkEmbeddingCache(pg.connection, { model: "test-model", dimension: 4 });

    await Promise.all([cache.initialize(), cache.initialize()]);
    await cache.initialize();

    const creates = pg.calls.filter((call) => call.sql.startsWith("CREATE TABLE")).length;
    expect(creates).toBe(1);
  });

  it("disables reuse when initialization fails", async () => {
    const pg = fakePg((call) => (call.sql.startsWith("CREATE EXTENSION") ? new Error("db down") : { rows: [] }));
    const cache = new ChunkEmbeddingCache(pg.connection, { model: "test-model", dimension: 4 });

    await cache.initialize();

    expect(cache.enabled).toBe(false);
    await expect(cache.lookup([H1])).resolves.toEqual(new Map());
  });

  it("rebuilds the disposable table when the stored dimension changed", async () => {
    const pg = fakePg((call) => {
      if (call.sql.includes("FROM pg_attribute")) return { rows: [{ type: "vector(4)" }] };
      return { rows: [] };
    });
    const cache = new ChunkEmbeddingCache(pg.connection, { model: "test-model", dimension: 8 });

    await cache.initialize();

    expect(cache.enabled).toBe(true);
    const sqls = pg.calls.map((call) => call.sql);
    const dropIndex = sqls.findIndex((sql) => sql.startsWith("DROP TABLE"));
    const createIndex = sqls.findIndex((sql) => sql.startsWith("CREATE TABLE"));
    expect(dropIndex).toBeGreaterThanOrEqual(0);
    expect(dropIndex).toBeLessThan(createIndex);
  });

  it("looks up a de-duplicated batch and parses pgvector text output", async () => {
    const pg = fakePg((call) => {
      if (call.sql.startsWith("SELECT text_sha256")) {
        return {
          rows: [
            { text_sha256: H1, embedding: "[0.1,0.2,0.3]" },
            { text_sha256: H2, embedding: [0.4, 0.5, 0.6] },
            { text_sha256: "not-a-hash", embedding: "[1,2,3]" },
            { text_sha256: chunkTextHash("short"), embedding: "[1,2]" },
          ],
        };
      }
      return { rows: [] };
    });
    const cache = new ChunkEmbeddingCache(pg.connection, { model: "test-model", dimension: 3 });

    const found = await cache.lookup([H1, H2, "bad-key", H1]);

    expect(found.get(H1)).toEqual([0.1, 0.2, 0.3]);
    expect(found.get(H2)).toEqual([0.4, 0.5, 0.6]);
    expect(found.size).toBe(2);
    const select = pg.calls.find((call) => call.sql.startsWith("SELECT text_sha256"));
    expect(select?.sql).toContain("model = $1 AND dimension = $2 AND text_sha256 = ANY($3::text[])");
    expect(select?.params).toEqual(["test-model", 3, [H1, H2]]);
  });

  it("returns an empty map when a lookup query fails", async () => {
    const pg = fakePg((call) => (call.sql.startsWith("SELECT text_sha256") ? new Error("boom") : { rows: [] }));
    const cache = new ChunkEmbeddingCache(pg.connection, { model: "test-model", dimension: 2 });

    await expect(cache.lookup([H1])).resolves.toEqual(new Map());
    expect(cache.enabled).toBe(true);
  });

  it("upserts only valid same-dimension rows with ON CONFLICT DO NOTHING", async () => {
    const pg = fakePg();
    const cache = new ChunkEmbeddingCache(pg.connection, { model: "test-model", dimension: 2 });

    await cache.store([
      { hash: H1, embedding: [0.1, 0.2] },
      { hash: "not-a-hash", embedding: [1, 2] },
      { hash: H2, embedding: [0.3] },
      { hash: H2, embedding: [0.5, 0.6] },
    ]);

    const inserts = pg.calls.filter((call) => call.sql.startsWith("INSERT INTO"));
    expect(inserts).toHaveLength(1);
    expect(inserts[0].sql).toContain(`INSERT INTO ${CHUNK_EMBEDDING_CACHE_TABLE}`);
    expect(inserts[0].sql).toContain("ON CONFLICT (model, dimension, text_sha256) DO NOTHING");
    expect(inserts[0].params).toEqual(["test-model", 2, H1, "[0.1,0.2]", "test-model", 2, H2, "[0.5,0.6]"]);
  });

  it("keeps store best-effort when the insert fails", async () => {
    const pg = fakePg((call) => (call.sql.startsWith("INSERT INTO") ? new Error("insert failed") : { rows: [] }));
    const cache = new ChunkEmbeddingCache(pg.connection, { model: "test-model", dimension: 2 });

    await expect(cache.store([{ hash: H1, embedding: [0.1, 0.2] }])).resolves.toBeUndefined();
  });
});
