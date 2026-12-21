import { afterEach, describe, expect, it } from "vitest";
import { config } from "../../src/config/index.js";
import type { PostgresConnection } from "../../src/infra/postgres.js";
import { PgVectorStore } from "../../src/rag/pgvector-store.js";
import type { InsertRow } from "../../src/rag/types.js";

/**
 * PgVectorStore against a fake pg Pool/Client: SQL text, bind parameters,
 * statement order and result mapping are asserted without a live PostgreSQL.
 * Real engine semantics (vector ops, DDL) stay in the integration/eval layer.
 */

interface RecordedQuery {
  sql: string;
  params: unknown[];
}

interface FakeResult {
  rows: Record<string, unknown>[];
}

class FakeClient {
  readonly queries: RecordedQuery[] = [];
  private readonly pool: FakePool;

  constructor(pool: FakePool) {
    this.pool = pool;
  }

  async query(sql: string, params?: unknown[]): Promise<FakeResult> {
    this.queries.push({ sql, params: params ?? [] });
    return this.pool.respond(sql);
  }

  release(): void {
    // no-op: the fake pool does not own real connections
  }
}

class FakePool {
  readonly queries: RecordedQuery[] = [];
  readonly clients: FakeClient[] = [];
  failConnect = false;
  failMarkers: string[] = [];
  embeddingType: string | null = null;
  trigramAvailable = false;
  indexRows: Record<string, unknown>[] = [];
  searchRows: Record<string, unknown>[] = [];
  lexicalRows: Record<string, unknown>[] = [];
  neighborRows: Record<string, unknown>[] = [];
  statsRow: Record<string, unknown> = { total_chunks: "5", total_documents: "2" };

  async connect(): Promise<FakeClient> {
    if (this.failConnect) throw new Error("connect refused");
    const client = new FakeClient(this);
    this.clients.push(client);
    return client;
  }

  async query(sql: string, params?: unknown[]): Promise<FakeResult> {
    this.queries.push({ sql, params: params ?? [] });
    return this.respond(sql);
  }

  respond(sql: string): FakeResult {
    for (const marker of this.failMarkers) {
      if (sql.includes(marker)) throw new Error("injected failure: " + marker);
    }
    if (sql.includes("format_type")) {
      return { rows: this.embeddingType === null ? [] : [{ type: this.embeddingType }] };
    }
    if (sql.includes("pg_extension")) {
      return { rows: this.trigramAvailable ? [{ present: 1 }] : [] };
    }
    if (sql.includes("pg_indexes")) return { rows: this.indexRows };
    if (sql.includes("count(*)::bigint")) return { rows: [this.statsRow] };
    if (sql.includes("similarity(text")) return { rows: this.lexicalRows };
    if (sql.includes("1 - (embedding")) return { rows: this.searchRows };
    if (sql.includes("unnest(")) return { rows: this.neighborRows };
    return { rows: [] };
  }

  connection(): PostgresConnection {
    return { pool: this as unknown as PostgresConnection["pool"] };
  }
}

const savedVector = structuredClone(config.vector);
afterEach(() => {
  config.vector = structuredClone(savedVector);
});

function makeStore(pool = new FakePool(), overrides?: { tableName?: string; dimension?: number }) {
  return { pool, store: new PgVectorStore(pool.connection(), overrides) };
}

function insertRow(overrides: Partial<InsertRow> = {}): InsertRow {
  return {
    uploadUuid: "u1",
    uid: "42",
    chunkIndex: 0,
    chunkId: "u1:1:0",
    title: "文档",
    sectionTitle: "第一节",
    contentType: "content",
    text: "正文",
    embedding: [0.1, 0.2, 0.3],
    ...overrides,
  };
}

function searchRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    chunk_id: "u1:0",
    chunk_index: 0,
    title: "t",
    section_title: "s",
    content_type: "content",
    text: "hello",
    upload_uuid: "u1",
    uid: "42",
    source_type: "document",
    score: 0.87,
    ...overrides,
  };
}

function lexicalRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    chunk_id: "u2:0",
    chunk_index: 3,
    title: "t2",
    section_title: "",
    content_type: "content",
    text: "lexical hit",
    upload_uuid: "u2",
    uid: "42",
    source_type: "document",
    lex_score: 0.42,
    ...overrides,
  };
}

describe("PgVectorStore — degraded mode (no connection)", () => {
  it("stays unavailable and reports degraded instead of throwing", async () => {
    const store = new PgVectorStore(null);
    expect(store.available).toBe(false);
    expect(store.wasRecreated).toBe(false);
    expect(store.table).toBe(config.vector.table);
    await expect(store.initialize()).resolves.toBeUndefined();
    expect(store.available).toBe(false);
    await expect(store.replaceDocument([insertRow()])).resolves.toBe(0);
    await expect(store.search([0.1], { k: 3, uid: "42", queryText: "q" })).resolves.toEqual({
      docs: [],
      degraded: true,
    });
    await expect(store.expandNeighbors([], { radius: 1, maxChunks: 5 })).resolves.toEqual([]);
    await expect(store.getStats()).resolves.toEqual({ totalChunks: 0, totalDocuments: 0, available: false });
    await expect(store.deleteByUploadUuid("u1")).resolves.toBeUndefined();
    await expect(store.clear()).resolves.toBeUndefined();
  });
});

describe("PgVectorStore.initialize — idempotent DDL + dimension red line", () => {
  it("creates extension/table/indexes in one transaction and becomes available", async () => {
    const { pool, store } = makeStore();
    await store.initialize();
    expect(store.available).toBe(true);
    expect(store.wasRecreated).toBe(false);
    const sql = pool.clients[0].queries.map((q) => q.sql);
    expect(sql[0]).toBe("BEGIN");
    expect(sql.some((s) => s.includes("SET LOCAL statement_timeout = 0"))).toBe(true);
    expect(sql.some((s) => s.includes("CREATE EXTENSION IF NOT EXISTS vector"))).toBe(true);
    const tableSql = sql.find((s) => s.includes("CREATE TABLE IF NOT EXISTS")) ?? "";
    expect(tableSql).toContain('"cloud_drive_chunks"');
    expect(tableSql).toContain("vector(1024)");
    expect(tableSql).toContain("upload_uuid varchar(64)");
    // fillfactor leaves room for in-page HOT updates on the append-heavy chunk table.
    expect(tableSql).toContain("WITH (fillfactor = 90)");
    expect(sql.some((s) => s.includes("CREATE INDEX IF NOT EXISTS") && s.includes("(uid, upload_uuid)"))).toBe(true);
    expect(
      sql.some((s) => s.includes("CREATE UNIQUE INDEX IF NOT EXISTS") && s.includes("(upload_uuid, chunk_id)")),
    ).toBe(true);
    expect(sql).toContain("COMMIT");
    // exact scan by default: no HNSW index
    expect(sql.some((s) => s.includes("USING hnsw"))).toBe(false);
  });

  it("adds the pg_trgm extension/index when available (lexical leg)", async () => {
    const { pool, store } = makeStore();
    pool.trigramAvailable = true;
    await store.initialize();
    expect(store.available).toBe(true);
    const sql = pool.clients[0].queries.map((q) => q.sql);
    expect(sql.some((s) => s.includes("SAVEPOINT trgm_ext"))).toBe(true);
    expect(sql.some((s) => s.includes("CREATE EXTENSION IF NOT EXISTS pg_trgm"))).toBe(true);
    expect(sql.some((s) => s.includes("USING gin (text gin_trgm_ops)"))).toBe(true);
  });

  it("stays available (dense-only) when pg_trgm is unavailable", async () => {
    const { pool, store } = makeStore();
    pool.failMarkers.push("CREATE EXTENSION IF NOT EXISTS pg_trgm");
    await store.initialize();
    expect(store.available).toBe(true);
    const sql = pool.clients[0].queries.map((q) => q.sql);
    expect(sql.some((s) => s.includes("ROLLBACK TO SAVEPOINT trgm_ext"))).toBe(true);
    expect(sql.some((s) => s.includes("USING gin (text gin_trgm_ops)"))).toBe(false);
  });

  it("renames an incompatible table (keepRecreatedTable=true) and frees its index names", async () => {
    const { pool, store } = makeStore();
    pool.embeddingType = "vector(768)";
    pool.indexRows = [{ indexname: "idx_cdc_tenant_doc" }, { indexname: "uq_cdc_chunk" }];
    await store.initialize();
    expect(store.wasRecreated).toBe(true);
    const sql = pool.clients[0].queries.map((q) => q.sql);
    // the incompatible chunk table is preserved; only derived section nodes are reset
    expect(sql.some((s) => s.includes('DROP TABLE IF EXISTS "cloud_drive_chunks"'))).toBe(false);
    expect(sql.some((s) => s.includes('DROP TABLE IF EXISTS "cloud_drive_nodes"'))).toBe(true);
    const rename = sql.find((s) => s.includes("ALTER TABLE") && s.includes("RENAME TO")) ?? "";
    expect(rename).toContain('"cloud_drive_chunks"');
    expect(rename).toMatch(/cloud_drive_chunks_backup_\d+/);
    expect(sql.some((s) => s.includes("ALTER INDEX") && s.includes("RENAME TO"))).toBe(true);
    // the new table is still created with its own indexes
    const createdIndexes = sql.filter(
      (s) => s.includes("CREATE INDEX IF NOT EXISTS") || s.includes("CREATE UNIQUE INDEX IF NOT EXISTS"),
    );
    expect(createdIndexes.length).toBeGreaterThanOrEqual(2);
  });

  it("drops an incompatible table when keepRecreatedTable=false", async () => {
    config.vector.keepRecreatedTable = false;
    const { pool, store } = makeStore();
    pool.embeddingType = "vector(768)";
    await store.initialize();
    expect(store.wasRecreated).toBe(true);
    const sql = pool.clients[0].queries.map((q) => q.sql);
    expect(sql.some((s) => s.includes("DROP TABLE IF EXISTS"))).toBe(true);
    expect(sql.some((s) => s.includes("ALTER TABLE") && s.includes("RENAME TO"))).toBe(false);
  });

  it("keeps a compatible table untouched", async () => {
    const { pool, store } = makeStore();
    pool.embeddingType = "vector(1024)";
    await store.initialize();
    expect(store.wasRecreated).toBe(false);
    const sql = pool.clients[0].queries.map((q) => q.sql);
    expect(sql.some((s) => s.includes("DROP TABLE IF EXISTS"))).toBe(false);
    expect(sql.some((s) => s.includes("ALTER TABLE") && s.includes("RENAME TO"))).toBe(false);
  });

  it("honours the probed-dimension override against the stored table type", async () => {
    const pool = new FakePool();
    pool.embeddingType = "vector(1024)";
    const store = new PgVectorStore(pool.connection(), { dimension: 768 });
    await store.initialize();
    expect(store.wasRecreated).toBe(true);
    const create = pool.clients[0].queries.find((q) => q.sql.includes("CREATE TABLE IF NOT EXISTS"));
    expect(create?.sql).toContain("vector(768)");
  });

  it("suffixes index names for an override (eval) table so they never collide", async () => {
    const pool = new FakePool();
    const store = new PgVectorStore(pool.connection(), { tableName: "cloud_drive_chunks_eval" });
    await store.initialize();
    const sql = pool.clients[0].queries.map((q) => q.sql);
    expect(sql.some((s) => s.includes("idx_cdc_tenant_doc_cloud_drive_chunks_eval"))).toBe(true);
    expect(sql.some((s) => s.includes("uq_cdc_chunk_cloud_drive_chunks_eval"))).toBe(true);
  });

  it("fails degraded (available=false) when the database is unreachable", async () => {
    const { pool, store } = makeStore();
    pool.failConnect = true;
    await expect(store.initialize()).resolves.toBeUndefined();
    expect(store.available).toBe(false);
  });

  it("builds an HNSW index when vector.indexMode=hnsw", async () => {
    config.vector.indexMode = "hnsw";
    const { pool, store } = makeStore();
    await store.initialize();
    const hnsw = pool.clients[0].queries.find((q) => q.sql.includes("USING hnsw"));
    expect(hnsw?.sql).toContain("vector_cosine_ops");
    expect(hnsw?.sql).toContain("m = 16");
    expect(hnsw?.sql).toContain("ef_construction = 64");
  });
});

describe("PgVectorStore.replaceDocument — atomic version switch", () => {
  it("runs DELETE + INSERT + COMMIT in one transaction", async () => {
    const { pool, store } = makeStore();
    await store.initialize();
    const written = await store.replaceDocument([
      insertRow({ chunkId: "u1:1:0" }),
      insertRow({ chunkId: "u1:1:1", chunkIndex: 1 }),
    ]);
    expect(written).toBe(2);
    const client = pool.clients[1];
    const sql = client.queries.map((q) => q.sql);
    expect(sql[0]).toBe("BEGIN");
    expect(sql[1]).toContain("DELETE FROM");
    expect(sql[1]).toContain("WHERE upload_uuid = $1");
    expect(client.queries[1].params).toEqual(["u1"]);
    const insert = client.queries.find((q) => q.sql.includes("INSERT INTO"));
    expect(insert?.sql).toContain("VALUES");
    expect(insert?.sql).toContain("::vector");
    // 13 bind params per row: uid first, raw body/section path before embedding last as a pgvector literal string
    expect(insert?.params[0]).toBe("42");
    expect(insert?.params[1]).toBe("u1");
    expect(insert?.params[10]).toBe("正文");
    expect(insert?.params[11]).toBe("第一节");
    expect(insert?.params[12]).toBe("[0.1,0.2,0.3]");
    expect(sql[sql.length - 1]).toBe("COMMIT");
  });

  it("batches inserts (<=200 rows per statement)", async () => {
    const { pool, store } = makeStore();
    await store.initialize();
    const rows = Array.from({ length: 201 }, (_, i) => insertRow({ chunkIndex: i, chunkId: "u1:1:" + i }));
    await store.replaceDocument(rows);
    const inserts = pool.clients[1].queries.filter((q) => q.sql.includes("INSERT INTO"));
    expect(inserts).toHaveLength(2);
    expect(inserts[1].params.length).toBe(13);
  });

  it("rolls back and rethrows when the insert fails", async () => {
    const { pool, store } = makeStore();
    await store.initialize();
    pool.failMarkers.push("INSERT INTO");
    await expect(store.replaceDocument([insertRow()])).rejects.toThrow("injected failure");
    const sql = pool.clients[1].queries.map((q) => q.sql);
    expect(sql).toContain("ROLLBACK");
    expect(sql).not.toContain("COMMIT");
  });
});

describe("PgVectorStore.search — uid scope, uploadUuids, mapping", () => {
  it("filters by uid and maps rows (score = cosine similarity)", async () => {
    const { pool, store } = makeStore();
    await store.initialize();
    pool.searchRows = [searchRow()];
    const result = await store.search([0.1, 0.2], { k: 5, uid: "42", queryText: "RNN" });
    expect(result.degraded).toBe(false);
    expect(pool.queries).toHaveLength(1);
    const { sql, params } = pool.queries[0];
    expect(sql).toContain("WHERE uid = $2::bigint");
    expect(sql).toContain("ORDER BY embedding <=> $1::vector");
    expect(sql).toContain("LIMIT $3");
    expect(params).toEqual(["[0.1,0.2]", "42", 5]);
    expect(result.docs).toEqual([
      {
        text: "hello",
        score: 0.87,
        metadata: {
          chunkId: "u1:0",
          chunkIndex: 0,
          title: "t",
          sectionTitle: "s",
          contentType: "content",
          uploadUuid: "u1",
          uid: "42",
          sourceType: "document",
        },
      },
    ]);
  });

  it("pushes uploadUuids and excludeUploadUuid into the SQL filter", async () => {
    const { pool, store } = makeStore();
    await store.initialize();
    await store.search([0.1], {
      k: 8,
      uid: "42",
      queryText: "RNN",
      uploadUuids: ["u1", "u2"],
      excludeUploadUuid: "u9",
    });
    const { sql, params } = pool.queries[0];
    expect(sql).toContain("upload_uuid = ANY($3::text[])");
    expect(sql).toContain("upload_uuid <> $4::text");
    expect(sql).toContain("LIMIT $5");
    expect(params).toEqual(["[0.1]", "42", ["u1", "u2"], "u9", 8]);
  });

  it("reports degraded (never a silent empty list) when the query fails", async () => {
    const { pool, store } = makeStore();
    await store.initialize();
    pool.failMarkers.push("1 - (embedding");
    await expect(store.search([0.1], { k: 3, uid: "42", queryText: "q" })).resolves.toEqual({
      docs: [],
      degraded: true,
    });
  });
});

describe("PgVectorStore.search — dense + lexical RRF fusion", () => {
  it("runs the lexical leg under the same tenant filters and fuses by chunkId", async () => {
    const { pool, store } = makeStore();
    pool.trigramAvailable = true;
    await store.initialize();
    pool.searchRows = [searchRow()];
    pool.lexicalRows = [lexicalRow()];
    const result = await store.search([0.1], { k: 5, uid: "42", queryText: "向量检索" });
    expect(result.degraded).toBe(false);
    expect(result.docs.map((d) => d.metadata.chunkId)).toEqual(["u1:0", "u2:0"]);
    // fused scores replace the per-leg scores
    for (const doc of result.docs) expect(doc.score).toBeCloseTo(1 / 61, 10);

    const lexical = pool.queries.find((q) => q.sql.includes("similarity(text"));
    expect(lexical?.sql).toContain("AS lex_score");
    expect(lexical?.sql).toContain("position(lower($1::text) in lower(text)) > 0");
    expect(lexical?.sql).toContain("WHERE uid = $2::bigint");
    expect(lexical?.sql).toContain("ORDER BY lex_score DESC");
    expect(lexical?.params).toEqual(["向量检索", "42", 0.05, 30]);
  });

  it("boosts a chunk returned by both legs to a single fused hit", async () => {
    const { pool, store } = makeStore();
    pool.trigramAvailable = true;
    await store.initialize();
    pool.searchRows = [searchRow()];
    pool.lexicalRows = [lexicalRow({ chunk_id: "u1:0", upload_uuid: "u1" })];
    const result = await store.search([0.1], { k: 5, uid: "42", queryText: "hello" });
    expect(result.docs).toHaveLength(1);
    expect(result.docs[0].score).toBeCloseTo(2 / 61, 10);
  });

  it("keeps answering dense-only (warn once) when the lexical leg fails", async () => {
    const { pool, store } = makeStore();
    pool.trigramAvailable = true;
    await store.initialize();
    pool.searchRows = [searchRow()];
    pool.failMarkers.push("similarity(text");
    const first = await store.search([0.1], { k: 5, uid: "42", queryText: "q" });
    expect(first.degraded).toBe(false);
    expect(first.docs).toHaveLength(1);
    const queriesAfterFirst = pool.queries.length;
    const second = await store.search([0.1], { k: 5, uid: "42", queryText: "q" });
    expect(second.degraded).toBe(false);
    expect(second.docs).toHaveLength(1);
    // the failed lexical leg is disabled after the first warning: dense query only
    expect(pool.queries.length - queriesAfterFirst).toBe(1);
  });

  it("skips the lexical leg when vector.lexical.enabled=false", async () => {
    config.vector.lexical.enabled = false;
    const { pool, store } = makeStore();
    pool.trigramAvailable = true;
    await store.initialize();
    pool.searchRows = [searchRow()];
    await store.search([0.1], { k: 5, uid: "42", queryText: "q" });
    expect(pool.queries.some((q) => q.sql.includes("similarity(text"))).toBe(false);
  });
});

describe("PgVectorStore.search — HNSW session settings", () => {
  it("sets ef_search/iterative_scan inside a transaction when indexMode=hnsw", async () => {
    config.vector.indexMode = "hnsw";
    const { pool, store } = makeStore();
    pool.searchRows = [searchRow()];
    await store.initialize();
    const result = await store.search([0.1], { k: 3, uid: "42", queryText: "q" });
    expect(result.docs).toHaveLength(1);
    const client = pool.clients[1];
    const sql = client.queries.map((q) => q.sql);
    expect(sql).toContain("SET LOCAL hnsw.ef_search = 100");
    expect(sql).toContain("SET LOCAL hnsw.iterative_scan = relaxed_order");
    expect(sql[0]).toBe("BEGIN");
    expect(sql[sql.length - 1]).toBe("COMMIT");
  });

  it("falls back to the default scan when the settings are unsupported (pgvector <0.8)", async () => {
    config.vector.indexMode = "hnsw";
    const { pool, store } = makeStore();
    pool.searchRows = [searchRow()];
    await store.initialize();
    pool.failMarkers.push("SET LOCAL hnsw.ef_search");
    const result = await store.search([0.1], { k: 3, uid: "42", queryText: "q" });
    expect(result.docs).toHaveLength(1);
    expect(pool.queries.some((q) => q.sql.includes("1 - (embedding"))).toBe(true);
  });
});

describe("PgVectorStore.getStats — SQL counts + TTL cache", () => {
  it("maps count(*) / count(DISTINCT upload_uuid) as numbers", async () => {
    const { pool, store } = makeStore();
    await store.initialize();
    await expect(store.getStats()).resolves.toEqual({ totalChunks: 5, totalDocuments: 2, available: true });
    expect(pool.queries[0].sql).toContain("count(DISTINCT upload_uuid)");
  });

  it("serves repeated statistics from the TTL cache and invalidateStats() clears it", async () => {
    config.vector.statsCacheTtlMs = 60000;
    const { pool, store } = makeStore();
    await store.initialize();
    await store.getStats();
    await store.getStats();
    expect(pool.queries.filter((q) => q.sql.includes("count(*)::bigint"))).toHaveLength(1);
    store.invalidateStats();
    await store.getStats();
    expect(pool.queries.filter((q) => q.sql.includes("count(*)::bigint"))).toHaveLength(2);
  });

  it("does not cache when vector.statsCacheTtlMs=0", async () => {
    config.vector.statsCacheTtlMs = 0;
    const { pool, store } = makeStore();
    await store.initialize();
    await store.getStats();
    await store.getStats();
    expect(pool.queries.filter((q) => q.sql.includes("count(*)::bigint"))).toHaveLength(2);
  });

  it("invalidates the statistics cache after a write or delete", async () => {
    config.vector.statsCacheTtlMs = 60000;
    const { pool, store } = makeStore();
    await store.initialize();
    await store.getStats();
    await store.replaceDocument([insertRow()]);
    await store.getStats();
    await store.deleteByUploadUuid("u1");
    await store.getStats();
    expect(pool.queries.filter((q) => q.sql.includes("count(*)::bigint"))).toHaveLength(3);
  });

  it("returns available=false when the query fails", async () => {
    const { pool, store } = makeStore();
    await store.initialize();
    pool.failMarkers.push("count(*)::bigint");
    await expect(store.getStats()).resolves.toEqual({ totalChunks: 0, totalDocuments: 0, available: false });
  });
});

describe("PgVectorStore.expandNeighbors — adjacent-chunk context", () => {
  function doc(chunkId: string, uploadUuid: string, chunkIndex: number): {
    text: string;
    metadata: { chunkId: string; uploadUuid: string; chunkIndex: number; uid: string };
  } {
    return { text: chunkId, metadata: { chunkId, uploadUuid, chunkIndex, uid: "42" } };
  }

  it("inserts neighbors right after each hit in chunk order", async () => {
    const { pool, store } = makeStore();
    await store.initialize();
    pool.neighborRows = [
      searchRow({ chunk_id: "u1:1", upload_uuid: "u1", chunk_index: 1 }),
      searchRow({ chunk_id: "u2:4", upload_uuid: "u2", chunk_index: 4 }),
      searchRow({ chunk_id: "u2:6", upload_uuid: "u2", chunk_index: 6 }),
    ];
    const docs = [doc("u1:0", "u1", 0), doc("u2:5", "u2", 5)];
    const expanded = await store.expandNeighbors(docs, { radius: 1, maxChunks: 12 });
    expect(expanded.map((d) => d.metadata.chunkId)).toEqual(["u1:0", "u1:1", "u2:5", "u2:4", "u2:6"]);
    expect(expanded[0].metadata.chunkId).toBe("u1:0");
    const query = pool.queries.find((q) => q.sql.includes("unnest("));
    expect(query?.sql).toContain("(upload_uuid, chunk_index) IN");
    expect(query?.params).toEqual([["u1", "u2", "u2"], [1, 4, 6], "42"]);
  });

  it("does not duplicate hits returned as neighbors", async () => {
    const { pool, store } = makeStore();
    await store.initialize();
    pool.neighborRows = [searchRow({ chunk_id: "u1:1", upload_uuid: "u1", chunk_index: 1 })];
    const docs = [doc("u1:0", "u1", 0), doc("u1:1", "u1", 1)];
    const expanded = await store.expandNeighbors(docs, { radius: 1, maxChunks: 12 });
    expect(expanded.map((d) => d.metadata.chunkId)).toEqual(["u1:0", "u1:1"]);
  });

  it("caps the expanded result at maxChunks", async () => {
    const { pool, store } = makeStore();
    await store.initialize();
    pool.neighborRows = [searchRow({ chunk_id: "u1:1", upload_uuid: "u1", chunk_index: 1 })];
    const expanded = await store.expandNeighbors([doc("u1:0", "u1", 0)], { radius: 1, maxChunks: 2 });
    expect(expanded).toHaveLength(2);
    const expandedAbove = await store.expandNeighbors(
      [doc("u1:0", "u1", 0), doc("u1:1", "u1", 1), doc("u1:2", "u1", 2)],
      { radius: 1, maxChunks: 2 },
    );
    expect(expandedAbove.map((d) => d.metadata.chunkId)).toEqual(["u1:0", "u1:1"]);
  });

  it("returns the original docs when the neighbor query fails", async () => {
    const { pool, store } = makeStore();
    await store.initialize();
    pool.failMarkers.push("unnest(");
    const docs = [doc("u1:0", "u1", 0)];
    await expect(store.expandNeighbors(docs, { radius: 1, maxChunks: 12 })).resolves.toEqual(docs);
  });
});

describe("PgVectorStore.clear — rag-eval reset", () => {
  it("truncates the store table", async () => {
    const { pool, store } = makeStore();
    await store.initialize();
    await store.clear();
    expect(pool.queries[0].sql).toContain("TRUNCATE TABLE");
    expect(pool.queries[0].sql).toContain('"cloud_drive_chunks"');
  });
});
