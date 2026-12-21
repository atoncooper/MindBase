import { afterEach, describe, expect, it } from "vitest";
import { config } from "../../src/config/index.js";
import type { PostgresConnection } from "../../src/infra/postgres.js";
import { PgVectorStore } from "../../src/rag/pgvector-store.js";
import type { InsertDocumentRow, InsertNodeRow, InsertRow } from "../../src/rag/types.js";

interface RecordedQuery {
  sql: string;
  params: unknown[];
}

class FakeClient {
  readonly queries: RecordedQuery[] = [];
  private readonly pool: FakePool;

  constructor(pool: FakePool) {
    this.pool = pool;
  }

  async query(sql: string, params?: unknown[]) {
    this.queries.push({ sql, params: params ?? [] });
    return this.pool.respond(sql);
  }

  release(): void {}
}

class FakePool {
  readonly queries: RecordedQuery[] = [];
  readonly clients: FakeClient[] = [];
  nodeDenseRows: Record<string, unknown>[] = [];
  nodeLexicalRows: Record<string, unknown>[] = [];
  grepDocumentRows: Record<string, unknown>[] = [];
  grepRows: Record<string, unknown>[] = [];
  summaryRows: Record<string, unknown>[] = [];
  failMarkers: string[] = [];
  invalidRegexError = false;
  failConnect = false;

  async connect(): Promise<FakeClient> {
    if (this.failConnect) throw new Error("connect refused");
    const client = new FakeClient(this);
    this.clients.push(client);
    return client;
  }

  async query(sql: string, params?: unknown[]) {
    this.queries.push({ sql, params: params ?? [] });
    return this.respond(sql);
  }

  respond(sql: string): { rows: Record<string, unknown>[] } {
    for (const marker of this.failMarkers) {
      if (sql.includes(marker)) throw new Error("injected failure: " + marker);
    }
    if (sql.includes("format_type")) return { rows: [] };
    if (sql.includes("pg_extension")) return { rows: [{ present: 1 }] };
    if (sql.includes("SELECT summary_hash")) return { rows: this.summaryRows };
    if (sql.includes("similarity(title")) return { rows: this.nodeLexicalRows };
    if (sql.includes("cloud_drive_nodes") && sql.includes("1 - (embedding")) {
      return { rows: this.nodeDenseRows };
    }
    if (this.invalidRegexError && sql.includes("~* $1::text")) {
      const error = new Error("invalid regular expression: invalid argument for regexp") as Error & { code?: string };
      error.code = "2201B";
      throw error;
    }
    if (sql.includes("count(*) OVER() AS total_matches")) {
      if (sql.includes("CROSS JOIN LATERAL")) return { rows: this.grepDocumentRows };
      return { rows: this.grepRows };
    }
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

function makeStore(pool = new FakePool()) {
  return { pool, store: new PgVectorStore(pool.connection()) };
}

function clientQueries(pool: FakePool): RecordedQuery[] {
  return pool.clients.flatMap((client) => client.queries);
}

function chunkRow(): InsertRow {
  return {
    uploadUuid: "u1",
    uid: "42",
    chunkIndex: 0,
    chunkId: "u1:1:0",
    title: "文档",
    sectionTitle: "第一章",
    bodyText: "原始正文",
    sectionPath: "第一章",
    text: "文档 | 第一章\n原始正文",
    embedding: [0.1, 0.2],
  };
}

function nodeRow(overrides: Partial<InsertNodeRow> = {}): InsertNodeRow {
  return {
    uid: "42",
    uploadUuid: "u1",
    nodeId: "n0",
    title: "文档",
    sectionPath: "第一章",
    chunkStart: 0,
    chunkEnd: 1,
    summary: "章节摘要",
    keywords: ["关键词"],
    entities: ["实体"],
    questions: ["能回答什么"],
    summaryHash: "a".repeat(64),
    summaryModel: "m",
    contentVersion: "v1",
    embedding: [0.1, 0.2],
    ...overrides,
  };
}

function documentRow(overrides: Partial<InsertDocumentRow> = {}): InsertDocumentRow {
  return {
    uid: "42",
    uploadUuid: "u1",
    title: "文档",
    contentVersion: "v1",
    bodyText: "第一行\n第二行正文",
    ...overrides,
  };
}

describe("PgVectorStore schema extensions", () => {
  it("adds body_text/section_path columns and the section-node table", async () => {
    const { pool, store } = makeStore();
    await store.initialize();
    const sql = pool.clients[0].queries.map((q) => q.sql);
    expect(sql.some((s) => s.includes("ADD COLUMN IF NOT EXISTS body_text"))).toBe(true);
    expect(sql.some((s) => s.includes("ADD COLUMN IF NOT EXISTS section_path"))).toBe(true);
    expect(sql.some((s) => s.includes("CREATE TABLE IF NOT EXISTS") && s.includes('"cloud_drive_nodes"'))).toBe(true);
    expect(sql.some((s) => s.includes("CREATE TABLE IF NOT EXISTS") && s.includes('"cloud_drive_documents"'))).toBe(true);
    expect(sql.some((s) => s.includes("idx_cdc_body_trgm"))).toBe(true);
    expect(sql.some((s) => s.includes("idx_cdd_body_trgm"))).toBe(true);
  });

  it("replaces chunks and section nodes in one transaction", async () => {
    const { pool, store } = makeStore();
    await store.initialize();
    await store.replaceDocument([chunkRow()], [nodeRow()]);
    const client = pool.clients[1];
    const sql = client.queries.map((q) => q.sql);
    expect(sql.some((s) => s.includes('DELETE FROM "cloud_drive_nodes"'))).toBe(true);
    const nodeInsert = client.queries.find((q) => q.sql.includes('INSERT INTO "cloud_drive_nodes"'));
    expect(nodeInsert?.params.length).toBe(15);
    expect(nodeInsert?.params[0]).toBe("42");
    expect(nodeInsert?.params[14]).toBe("[0.1,0.2]");
    expect(nodeInsert?.sql).toContain("::text[]");
    const chunkInsert = client.queries.find(
      (q) => q.sql.includes('INSERT INTO "cloud_drive_chunks"') && q.sql.includes("body_text"),
    );
    expect(chunkInsert?.params[10]).toBe("原始正文");
    expect(chunkInsert?.params[11]).toBe("第一章");
  });

  it("writes NULL node embeddings when absent", async () => {
    const { pool, store } = makeStore();
    await store.initialize();
    await store.replaceDocument([chunkRow()], [nodeRow({ embedding: undefined })]);
    const nodeInsert = pool.clients[1].queries.find((q) => q.sql.includes('INSERT INTO "cloud_drive_nodes"'));
    expect(nodeInsert?.params[14]).toBeNull();
  });

  it("upserts the full parsed document text alongside chunks", async () => {
    const { pool, store } = makeStore();
    await store.initialize();
    await store.replaceDocument([chunkRow()], [], documentRow());
    const docInsert = pool.clients[1].queries.find((q) => q.sql.includes('INSERT INTO "cloud_drive_documents"'));
    expect(docInsert?.sql).toContain("ON CONFLICT (uid, upload_uuid) DO UPDATE");
    expect(docInsert?.params).toEqual(["42", "u1", "文档", "v1", "第一行\n第二行正文"]);
  });
});

describe("PgVectorStore.searchNodes", () => {
  it("fuses dense and lexical node hits and maps node fields", async () => {
    const { pool, store } = makeStore();
    await store.initialize();
    pool.nodeDenseRows = [
      {
        node_id: "n0",
        upload_uuid: "u1",
        title: "文档",
        section_path: "第一章",
        summary: "第一章摘要",
        keywords: ["a"],
        chunk_start: 0,
        chunk_end: 1,
        score: 0.8,
      },
      {
        node_id: "n1",
        upload_uuid: "u1",
        title: "文档",
        section_path: "第二章",
        summary: "第二章摘要",
        keywords: ["b"],
        chunk_start: 2,
        chunk_end: 3,
        score: 0.7,
      },
    ];
    pool.nodeLexicalRows = [
      {
        node_id: "n1",
        upload_uuid: "u1",
        title: "文档",
        section_path: "第二章",
        summary: "第二章摘要",
        keywords: ["b"],
        chunk_start: 2,
        chunk_end: 3,
        lex_score: 0.4,
      },
    ];
    const result = await store.searchNodes([0.1, 0.2], {
      k: 2,
      uid: "42",
      queryText: "方法",
      uploadUuids: ["u1"],
    });
    expect(result.nodes.map((node) => node.nodeId)).toEqual(["n1", "n0"]);
    expect(result.nodes[0]).toMatchObject({
      uploadUuid: "u1",
      title: "文档",
      sectionPath: "第二章",
      summary: "第二章摘要",
      keywords: ["b"],
      chunkStart: 2,
      chunkEnd: 3,
    });
    const denseQuery = pool.queries.find(
      (q) => q.sql.includes("cloud_drive_nodes") && q.sql.includes("1 - (embedding"),
    );
    expect(denseQuery?.sql).toContain("WHERE uid = $2::bigint");
    expect(denseQuery?.sql).toContain("embedding IS NOT NULL");
    expect(denseQuery?.params[0]).toBe("[0.1,0.2]");
    expect(denseQuery?.params[1]).toBe("42");
    expect(denseQuery?.params[2]).toEqual(["u1"]);
    const lexicalQuery = pool.queries.find((q) => q.sql.includes("similarity(title"));
    expect(lexicalQuery?.sql).toContain("WHERE uid = $2::bigint");
    expect(lexicalQuery?.params[0]).toBe("方法");
  });

  it("returns no nodes (not degraded) when the node query fails", async () => {
    const { pool, store } = makeStore();
    await store.initialize();
    pool.failMarkers.push('cloud_drive_nodes" WHERE uid = $2::bigint AND embedding IS NOT NULL');
    await expect(
      store.searchNodes([0.1], { k: 2, uid: "42", queryText: "q" }),
    ).resolves.toEqual({ nodes: [] });
  });
});

describe("PgVectorStore.grep", () => {
  it("searches full documents and legacy chunks within scope, with totals and timeout", async () => {
    const { pool, store } = makeStore();
    await store.initialize();
    pool.grepDocumentRows = [
      {
        upload_uuid: "u1",
        title: "文档",
        line_no: 2,
        line_text: "包含 Error-42 错误码",
        total_matches: "2",
      },
    ];
    pool.grepRows = [
      {
        chunk_id: "u1:1:1",
        chunk_index: 1,
        title: "文档",
        section_title: "第一章",
        section_path: "第一章",
        body_text: "第一行\n包含 Error-42 错误码",
        text: "文档 | 第一章\n第一行...",
        upload_uuid: "u1",
        uid: "42",
        total_matches: "3",
      },
    ];
    const result = await store.grep({
      uid: "42",
      pattern: "error-42",
      uploadUuids: ["u1"],
      excludeUploadUuid: "u9",
      maxResults: 10,
      offset: 5,
    });
    expect(result.degraded).toBe(false);
    expect(result.documents[0]).toEqual({
      uploadUuid: "u1",
      title: "文档",
      line: 2,
      bodyText: "包含 Error-42 错误码",
    });
    expect(result.totalDocumentMatches).toBe(2);
    expect(result.totalChunkMatches).toBe(3);
    expect(result.rows[0]).toMatchObject({
      uploadUuid: "u1",
      chunkId: "u1:1:1",
      chunkIndex: 1,
      title: "文档",
      sectionPath: "第一章",
      bodyText: "第一行\n包含 Error-42 错误码",
    });
    const queries = clientQueries(pool);
    expect(queries.some((q) => q.sql === "BEGIN")).toBe(true);
    expect(queries.some((q) => q.sql.includes("SET LOCAL statement_timeout = 5000"))).toBe(true);
    expect(queries.some((q) => q.sql === "COMMIT")).toBe(true);
    const docQuery = queries.find(
      (q) => q.sql.includes('FROM "cloud_drive_documents" d') && q.sql.includes("CROSS JOIN LATERAL"),
    );
    expect(docQuery?.sql).toContain("uid = $2::bigint");
    expect(docQuery?.sql).toContain("upload_uuid = ANY($3::text[])");
    expect(docQuery?.sql).toContain("upload_uuid <> $4::text");
    expect(docQuery?.sql).toContain("ESCAPE '\\'");
    expect(docQuery?.sql).toContain("lower(t.line_text) LIKE");
    expect(docQuery?.sql).toContain("lower(d.body_text) LIKE");
    expect(docQuery?.sql).toContain("string_to_array(d.body_text");
    expect(docQuery?.params).toEqual(["%error-42%", "42", ["u1"], "u9", 10, 5]);
    const chunkQuery = queries.find((q) => q.sql.includes("SELECT c.chunk_id"));
    expect(chunkQuery?.sql).toContain("NOT EXISTS");
    expect(chunkQuery?.sql).toContain("lower(COALESCE(NULLIF(body_text, ''), text)) LIKE");
    expect(chunkQuery?.params).toEqual(["%error-42%", "42", ["u1"], "u9", 10, 5]);
  });

  it("uses regex mode, reports invalid PostgreSQL regex, and degrades on query failure", async () => {
    const { pool, store } = makeStore();
    await store.initialize();
    await store.grep({ uid: "42", pattern: "Error-\\d+", regex: true, maxResults: 5 });
    const regex = clientQueries(pool).find((q) => q.sql.includes("~* $1::text"));
    expect(regex?.sql).toContain("~* $1::text");
    expect(regex?.sql).toContain("t.line_text ~* $1::text");
    expect(regex?.params[0]).toBe("Error-\\d+");
    pool.invalidRegexError = true;
    await expect(
      store.grep({ uid: "42", pattern: "(?=x)", regex: true, maxResults: 5 }),
    ).resolves.toEqual({
      documents: [],
      rows: [],
      totalDocumentMatches: 0,
      totalChunkMatches: 0,
      degraded: false,
      invalidPattern: true,
    });
    pool.invalidRegexError = false;
    pool.failMarkers.push("~* $1::text");
    await expect(
      store.grep({ uid: "42", pattern: "Error-\\d+", regex: true, maxResults: 5 }),
    ).resolves.toEqual({
      documents: [],
      rows: [],
      totalDocumentMatches: 0,
      totalChunkMatches: 0,
      degraded: true,
    });
  });

  it("is degraded without a connection", async () => {
    const store = new PgVectorStore(null);
    await expect(store.grep({ uid: "42", pattern: "x", maxResults: 5 })).resolves.toEqual({
      documents: [],
      rows: [],
      totalDocumentMatches: 0,
      totalChunkMatches: 0,
      degraded: true,
    });
  });
});

describe("PgVectorStore node-range scope and summaries", () => {
  it("pushes node ranges into the chunk search filter", async () => {
    const { pool, store } = makeStore();
    await store.initialize();
    await store.search([0.1], {
      k: 5,
      uid: "42",
      queryText: "q",
      nodeRanges: [{ uploadUuid: "u1", chunkStart: 1, chunkEnd: 3 }],
    });
    const rangeQuery = pool.queries.find((q) => q.sql.includes("unnest("));
    expect(rangeQuery?.sql).toContain("chunk_index BETWEEN nr.s AND nr.e");
    expect(rangeQuery?.params).toContainEqual(["u1"]);
    expect(rangeQuery?.params).toContainEqual([1]);
    expect(rangeQuery?.params).toContainEqual([3]);
  });

  it("loads existing node summaries for reuse", async () => {
    const { pool, store } = makeStore();
    await store.initialize();
    pool.summaryRows = [
      {
        summary_hash: "h".repeat(64),
        summary: "旧摘要",
        keywords: ["k"],
        entities: [],
        questions: ["q"],
        summary_model: "m",
      },
    ];
    const rows = await store.loadNodeSummaries("u1", "42");
    expect(rows).toEqual([
      {
        summaryHash: "h".repeat(64),
        summary: "旧摘要",
        keywords: ["k"],
        entities: [],
        questions: ["q"],
        summaryModel: "m",
      },
    ]);
    const query = pool.queries.find((q) => q.sql.includes("SELECT summary_hash"));
    expect(query?.params).toEqual(["u1", "42"]);
  });
});
