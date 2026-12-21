import type { Pool, PoolClient, QueryResult, QueryResultRow } from "pg";
import { config } from "../config/index.js";
import type { PostgresConnection } from "../infra/postgres.js";
import { createLogger } from "../logger.js";
import { escapeLikePattern } from "./grep.js";
import { rrfMerge } from "./rrf.js";
import type {
  Document,
  DocumentMetadata,
  GrepDocumentRow,
  GrepOptions,
  GrepRow,
  GrepStoreResult,
  InsertDocumentRow,
  InsertNodeRow,
  InsertRow,
  NodeRange,
  NodeSearchOptions,
  NodeSummaryRow,
  RagNodeHit,
  VectorSearchOptions,
  VectorSearchResult,
} from "./types.js";

const log = createLogger("PGVECTOR");

/** Max rows per INSERT statement (well under the 65535 bind-parameter ceiling). */
const INSERT_BATCH_SIZE = 200;

/** RRF constant (1 / (k + rank)); shared by the dense and lexical fusion. */
const RRF_K = 60;

export interface PgVectorStoreStats {
  totalChunks: number;
  totalDocuments: number;
  available: boolean;
}

function quoteIdent(identifier: string): string {
  return `"${identifier.replace(/"/g, '""')}"`;
}

/** PostgreSQL identifier ceiling in bytes; longer names are truncated (never below 1 char). */
const MAX_IDENT_LENGTH = 63;

/** Append a suffix to an identifier, truncating the base so the suffix always survives. */
function withSuffix(base: string, suffix: string): string {
  const keep = Math.max(1, MAX_IDENT_LENGTH - suffix.length);
  return `${base.slice(0, keep)}${suffix}`;
}

/** pgvector literals must be strings ('[0.1,0.2]'); node-postgres cannot bind JS arrays as vector. */
function vectorLiteral(values: number[]): string {
  const parts: string[] = [];
  for (const value of values) {
    parts.push(Number.isFinite(value) ? String(value) : "0");
  }
  return `[${parts.join(",")}]`;
}

function toNumber(value: unknown, fallback = 0): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function toPositiveInt(value: unknown, fallback: number): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : fallback;
}

function toStringArray(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === "string");
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      return trimmed
        .slice(1, -1)
        .split(",")
        .map((item) => item.trim().replace(/^"|"$/g, ""))
        .filter((item) => item.length > 0);
    }
  }
  return [];
}

/** RRF fusion for node routing lists (keyed by upload_uuid + node_id). */
function fuseNodeHits(a: RagNodeHit[], b: RagNodeHit[], k = 60): RagNodeHit[] {
  const scores = new Map<string, number>();
  const nodes = new Map<string, RagNodeHit>();
  const add = (list: RagNodeHit[]) => {
    list.forEach((node, index) => {
      const key = `${node.uploadUuid}:${node.nodeId}`;
      scores.set(key, (scores.get(key) ?? 0) + 1 / (k + index + 1));
      if (!nodes.has(key)) nodes.set(key, node);
    });
  };
  add(a);
  add(b);
  return [...scores.entries()]
    .sort((x, y) => y[1] - x[1])
    .map(([key, score]) => ({ ...(nodes.get(key) as RagNodeHit), score }));
}

/** PostgreSQL SQLSTATE 2201B = invalid_regular_expression. */
function isInvalidRegexError(err: unknown): boolean {
  if (err === null || typeof err !== "object") return false;
  const record = err as { code?: unknown; message?: unknown };
  return record.code === "2201B" || /invalid regular expression/i.test(String(record.message ?? ""));
}

function normalizeIterativeScan(value: unknown): "off" | "relaxed_order" | "strict_order" {
  return value === "relaxed_order" || value === "strict_order" ? value : "off";
}

/**
 * pgvector store for the cloud-drive chunk table (the only RAG corpus since the
 * Bilibili domain was dropped).
 *
 * Startup: initialize() is idempotent — creates the extensions/table/indexes, and
 * recreates the table when the stored embedding dimension differs from the
 * configured/probed one (RED LINE: stored vectors are incompatible, re-ingest is
 * mandatory). vector.keepRecreatedTable keeps the incompatible table as
 * `<table>_backup_<epoch>` instead of dropping it. Failures degrade to
 * available=false (retrieval reports degraded, ingestion is skipped) instead of
 * crashing the process.
 *
 * Write: replaceDocument() swaps one document's whole chunk set in a single
 * transaction (DELETE old + INSERT new), so there is no "both versions
 * searchable" / "old index erased by a failed write" window.
 *
 * Read: uid scope is mandatory (tenant isolation); optional uploadUuids narrows
 * to specific cloud files and excludeUploadUuid drops one file — all pushed into
 * SQL. The dense leg (cosine) is fused with a lexical pg_trgm leg via RRF when
 * configured and available; a failed lexical leg only warns once and the dense
 * leg keeps answering. Exact scan by default; vector.indexMode=hnsw adds an HNSW
 * index and per-search session knobs (best-effort, older pgvector versions keep
 * working with defaults).
 */
export class PgVectorStore {
  private readonly pool: Pool | null;
  private readonly tableName: string;
  private readonly nodeTableName: string;
  private readonly documentTableName: string;
  private readonly dimension: number;
  private readonly indexMode: "none" | "hnsw";
  private readonly hnswM: number;
  private readonly hnswEfConstruction: number;
  private readonly hnswEfSearch: number;
  private readonly iterativeScan: "off" | "relaxed_order" | "strict_order";
  private _available = false;
  private _wasRecreated = false;
  private initPromise: Promise<void> | null = null;
  private warnedHnswSettings = false;
  private warnedTrigram = false;
  private warnedLexicalFailure = false;
  private lexicalExtensionReady = false;
  private statsCache: { value: PgVectorStoreStats; expiresAt: number } | null = null;

  /**
   * The infra connection is injected (null = PostgreSQL not configured →
   * degraded mode: no retrieval, no ingestion). Overrides let the bootstrap
   * recreate the store with the embedding dimension probed at startup, and let
   * rag-eval point the same store at an independent `<table>_eval` table; the
   * dimension vs schema red-line guard still lives in initialize().
   */
  constructor(connection: PostgresConnection | null, overrides?: { tableName?: string; dimension?: number }) {
    this.pool = connection?.pool ?? null;
    this.tableName = overrides?.tableName ?? config.vector.table;
    const baseNodeTable = (config.vector.nodes.table || "cloud_drive_nodes").trim();
    this.nodeTableName =
      this.tableName === config.vector.table
        ? baseNodeTable
        : withSuffix(baseNodeTable, `_${this.tableName.replace(/[^a-zA-Z0-9_]/g, "_")}`);
    const baseDocumentTable = `${baseNodeTable.replace(/nodes$/u, "documents")}`;
    this.documentTableName =
      this.tableName === config.vector.table
        ? baseDocumentTable
        : withSuffix(baseDocumentTable, `_${this.tableName.replace(/[^a-zA-Z0-9_]/g, "_")}`);
    this.dimension = toPositiveInt(overrides?.dimension ?? config.embedding.dimension, config.embedding.dimension);
    this.indexMode = config.vector.indexMode === "hnsw" ? "hnsw" : "none";
    this.hnswM = toPositiveInt(config.vector.hnswM, 16);
    this.hnswEfConstruction = toPositiveInt(config.vector.hnswEfConstruction, 64);
    this.hnswEfSearch = toPositiveInt(config.vector.hnswEfSearch, 100);
    this.iterativeScan = normalizeIterativeScan(config.vector.iterativeScan);
  }

  get available(): boolean {
    return this._available;
  }

  /** Vector table name (former vector-store collection semantics). */
  get table(): string {
    return this.tableName;
  }

  /** true when initialize() recreated an existing incompatible table. */
  get wasRecreated(): boolean {
    return this._wasRecreated;
  }

  /** Startup init: create extension/table/indexes. Failure → degraded mode. */
  async initialize(): Promise<void> {
    this.initPromise ??= this.doInitialize();
    return this.initPromise;
  }

  private async doInitialize(): Promise<void> {
    const pool = this.pool;
    if (!pool) {
      log.warn("[PGVECTOR] no postgres connection configured, degraded mode (no retrieval, ingestion skipped)");
      return;
    }
    let client: PoolClient | null = null;
    try {
      client = await pool.connect();
      // statement_timeout (15s) would abort big HNSW builds; DDL runs with no
      // statement deadline inside ONE transaction (so the GUC never leaks onto
      // the pooled client, and a failed DDL leaves no half-created table).
      await client.query("BEGIN");
      await client.query("SET LOCAL statement_timeout = 0");
      await client.query("CREATE EXTENSION IF NOT EXISTS vector");
      this.lexicalExtensionReady = await this.ensureTrigramExtension(client);
      const expectedType = `vector(${this.dimension})`;
      const existing = await client.query(
        "SELECT format_type(atttypid, atttypmod) AS type FROM pg_attribute " +
          "WHERE attrelid = to_regclass($1) AND attname = 'embedding' AND NOT attisdropped",
        [quoteIdent(this.tableName)],
      );
      const currentType =
        existing.rows.length > 0
          ? String((existing.rows[0] as Record<string, unknown>).type ?? "").trim()
          : "";
      if (currentType.length > 0 && currentType !== expectedType) {
        log.error(
          `[PGVECTOR] RED LINE: table ${this.tableName} dim=${currentType} != ${expectedType} — recreating (stored vectors are incompatible and must be re-ingested)`,
        );
        if (config.vector.keepRecreatedTable) {
          await this.backupTable(client);
        } else {
          await client.query(`DROP TABLE IF EXISTS ${quoteIdent(this.tableName)}`);
        }
        // Section-node embeddings share the same model dimension; rebuild them with
        // the chunks instead of leaving vectors from the incompatible space behind.
        await client.query(`DROP TABLE IF EXISTS ${quoteIdent(this.nodeTableName)}`);
        this._wasRecreated = true;
      }
      await client.query(this.createTableSql());
      await client.query(
        `ALTER TABLE ${quoteIdent(this.tableName)} ADD COLUMN IF NOT EXISTS body_text text NOT NULL DEFAULT ''`,
      );
      await client.query(
        `ALTER TABLE ${quoteIdent(this.tableName)} ADD COLUMN IF NOT EXISTS section_path text NOT NULL DEFAULT ''`,
      );
      await client.query(this.createNodeTableSql());
      await client.query(this.createDocumentTableSql());
      await client.query(
        `CREATE INDEX IF NOT EXISTS ${this.indexName("idx_cdc_tenant_doc")} ON ${quoteIdent(this.tableName)} (uid, upload_uuid)`,
      );
      await client.query(
        `CREATE UNIQUE INDEX IF NOT EXISTS ${this.indexName("uq_cdc_chunk")} ON ${quoteIdent(this.tableName)} (upload_uuid, chunk_id)`,
      );
      if (config.vector.lexical.enabled && config.vector.lexical.indexEnabled && this.lexicalExtensionReady) {
        await client.query(
          `CREATE INDEX IF NOT EXISTS ${this.indexName("idx_cdc_trgm")} ON ${quoteIdent(this.tableName)} USING gin (text gin_trgm_ops)`,
        );
        await client.query(
          `CREATE INDEX IF NOT EXISTS ${this.indexName("idx_cdc_body_trgm")} ON ${quoteIdent(this.tableName)} USING gin (lower(COALESCE(NULLIF(body_text, ''), text)) gin_trgm_ops)`,
        );
        await client.query(
          `CREATE INDEX IF NOT EXISTS ${this.indexName("idx_cdd_body_trgm")} ON ${quoteIdent(this.documentTableName)} USING gin (lower(body_text) gin_trgm_ops)`,
        );
      }
      if (this.indexMode === "hnsw") {
        await client.query(
          `CREATE INDEX IF NOT EXISTS ${this.indexName("idx_cdc_hnsw")} ON ${quoteIdent(this.tableName)} ` +
            `USING hnsw (embedding vector_cosine_ops) WITH (m = ${this.hnswM}, ef_construction = ${this.hnswEfConstruction})`,
        );
      }
      await client.query("COMMIT");
      this._available = true;
    } catch (err) {
      try {
        await client?.query("ROLLBACK");
      } catch {
        // connection already broken; the transaction died with it
      }
      log.error(
        `[PGVECTOR] initialize failed, degraded mode: ${err instanceof Error ? err.message : String(err)}`,
      );
      this._available = false;
    } finally {
      client?.release();
    }
  }

  /**
   * pg_trgm backs the lexical leg. CREATE EXTENSION needs privileges the app role
   * may lack, so it runs under a savepoint: failure is a warning (dense-only
   * retrieval), never an initialization failure. The live catalog is then probed
   * so a pre-installed extension is still detected.
   */
  private async ensureTrigramExtension(client: PoolClient): Promise<boolean> {
    try {
      await client.query("SAVEPOINT trgm_ext");
      try {
        await client.query("CREATE EXTENSION IF NOT EXISTS pg_trgm");
      } catch (err) {
        try {
          await client.query("ROLLBACK TO SAVEPOINT trgm_ext");
        } catch {
          // aborted transaction; the outer initialize() catch reports it
        }
        this.warnTrigramOnce(err);
      }
      try {
        await client.query("RELEASE SAVEPOINT trgm_ext");
      } catch {
        // already released by the rollback path
      }
    } catch (err) {
      this.warnTrigramOnce(err);
    }
    try {
      const result = await client.query("SELECT 1 FROM pg_extension WHERE extname = 'pg_trgm'");
      return result.rows.length > 0;
    } catch (err) {
      this.warnTrigramOnce(err);
      return false;
    }
  }

  private warnTrigramOnce(err: unknown): void {
    if (this.warnedTrigram) return;
    this.warnedTrigram = true;
    log.warn(
      `[PGVECTOR] pg_trgm extension unavailable, lexical retrieval disabled: ` +
        `${err instanceof Error ? err.message : String(err)}`,
    );
  }

  /**
   * Preserve an incompatible table as `<table>_backup_<epoch>`. Its indexes are
   * renamed with it (PostgreSQL index names are schema-global: leaving them would
   * make CREATE INDEX IF NOT EXISTS on the new table a silent no-op); if renaming
   * an index fails it is dropped instead so the new table always gets its own.
   */
  private async backupTable(client: PoolClient): Promise<void> {
    const epoch = Date.now();
    const backup = withSuffix(this.tableName, `_backup_${epoch}`);
    await client.query(`ALTER TABLE ${quoteIdent(this.tableName)} RENAME TO ${quoteIdent(backup)}`);
    try {
      const indexes = await client.query(
        "SELECT indexname FROM pg_indexes WHERE schemaname = current_schema() AND tablename = $1",
        [backup],
      );
      for (const row of indexes.rows) {
        const indexName = String((row as Record<string, unknown>).indexname ?? "");
        if (indexName.length === 0) continue;
        try {
          await client.query(
            `ALTER INDEX ${quoteIdent(indexName)} RENAME TO ${quoteIdent(withSuffix(indexName, `_backup_${epoch}`))}`,
          );
        } catch (err) {
          try {
            await client.query(`DROP INDEX IF EXISTS ${quoteIdent(indexName)}`);
          } catch {
            // best effort: the new table still gets its indexes below
          }
          log.warn(
            `[PGVECTOR] could not rename backup index ${indexName}, dropped it: ` +
              `${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    } catch (err) {
      log.warn(
        `[PGVECTOR] could not rename indexes of backup table ${backup}: ` +
          `${err instanceof Error ? err.message : String(err)}`,
      );
    }
    log.warn(`[PGVECTOR] incompatible table kept as ${backup} (keepRecreatedTable=true)`);
  }

  private createTableSql(): string {
    return `CREATE TABLE IF NOT EXISTS ${quoteIdent(this.tableName)} (
  id bigserial PRIMARY KEY,
  uid bigint NOT NULL,
  upload_uuid varchar(64) NOT NULL,
  chunk_id varchar(128) NOT NULL,
  chunk_index integer NOT NULL DEFAULT 0,
  title varchar(512) NOT NULL DEFAULT '',
  source varchar(32) NOT NULL DEFAULT '',
  section_title varchar(256) NOT NULL DEFAULT '',
  content_type varchar(32) NOT NULL DEFAULT 'content',
  source_type varchar(16) NOT NULL DEFAULT 'document',
  text text NOT NULL,
  body_text text NOT NULL DEFAULT '',
  section_path text NOT NULL DEFAULT '',
  embedding vector(${this.dimension}) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
) WITH (fillfactor = 90)`;
  }

  private createNodeTableSql(): string {
    return `CREATE TABLE IF NOT EXISTS ${quoteIdent(this.nodeTableName)} (
  uid bigint NOT NULL,
  upload_uuid varchar(64) NOT NULL,
  node_id varchar(128) NOT NULL,
  title varchar(512) NOT NULL DEFAULT '',
  section_path text NOT NULL DEFAULT '',
  chunk_start integer NOT NULL DEFAULT 0,
  chunk_end integer NOT NULL DEFAULT 0,
  summary text NOT NULL DEFAULT '',
  keywords text[] NOT NULL DEFAULT '{}',
  entities text[] NOT NULL DEFAULT '{}',
  questions text[] NOT NULL DEFAULT '{}',
  summary_hash varchar(64) NOT NULL DEFAULT '',
  summary_model varchar(64) NOT NULL DEFAULT '',
  content_version varchar(128) NOT NULL DEFAULT '',
  embedding vector,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (uid, upload_uuid, node_id)
)`;
  }

  private createDocumentTableSql(): string {
    return `CREATE TABLE IF NOT EXISTS ${quoteIdent(this.documentTableName)} (
  uid bigint NOT NULL,
  upload_uuid varchar(64) NOT NULL,
  title varchar(512) NOT NULL DEFAULT '',
  content_version varchar(128) NOT NULL DEFAULT '',
  body_text text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (uid, upload_uuid)
)`;
  }

  /**
   * Index names are global per schema. The production table keeps the contracted
   * names; an override table (rag-eval `<table>_eval`) gets a suffixed name so it
   * never collides with — or silently reuses — the production indexes.
   */
  private indexName(base: string): string {
    if (this.tableName === config.vector.table) return base;
    const suffix = this.tableName.replace(/[^a-zA-Z0-9_]/g, "_");
    return `${base}_${suffix}`.slice(0, MAX_IDENT_LENGTH);
  }

  // ---------- Write ----------

  /**
   * Atomically replace one document's chunk set: DELETE all rows of the
   * upload_uuid + INSERT the new rows inside a single transaction. Returns the
   * number of rows written; a failure rolls back and rethrows (never leaves a
   * half-written document, and never erases the previous version on failure).
   */
  async replaceDocument(
    rows: InsertRow[],
    nodes?: InsertNodeRow[],
    document?: InsertDocumentRow,
  ): Promise<number> {
    const pool = this.pool;
    if (!pool || !this._available || rows.length === 0) return 0;
    const table = quoteIdent(this.tableName);
    const nodeTable = quoteIdent(this.nodeTableName);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`DELETE FROM ${table} WHERE upload_uuid = $1`, [rows[0].uploadUuid]);
      if (nodes !== undefined) {
        await client.query(`DELETE FROM ${nodeTable} WHERE upload_uuid = $1`, [rows[0].uploadUuid]);
      }
      for (let offset = 0; offset < rows.length; offset += INSERT_BATCH_SIZE) {
        const batch = rows.slice(offset, offset + INSERT_BATCH_SIZE);
        const params: unknown[] = [];
        const tuples: string[] = [];
        for (const row of batch) {
          const base = params.length;
          params.push(
            row.uid,
            row.uploadUuid,
            row.chunkId,
            row.chunkIndex,
            row.title ?? "",
            "",
            row.sectionTitle ?? "",
            row.contentType ?? "content",
            row.sourceType ?? "document",
            row.text,
            row.bodyText ?? row.text,
            row.sectionPath ?? row.sectionTitle ?? "",
            vectorLiteral(row.embedding),
          );
          tuples.push(
            `($${base + 1},$${base + 2},$${base + 3},$${base + 4},$${base + 5},$${base + 6},$${base + 7},$${base + 8},$${base + 9},$${base + 10},$${base + 11},$${base + 12},$${base + 13}::vector)`,
          );
        }
        await client.query(
          `INSERT INTO ${table} (uid, upload_uuid, chunk_id, chunk_index, title, source, section_title, content_type, source_type, text, body_text, section_path, embedding) ` +
            `VALUES ${tuples.join(", ")}`,
          params,
        );
      }
      if (nodes !== undefined && nodes.length > 0) {
        for (let offset = 0; offset < nodes.length; offset += 100) {
          const batch = nodes.slice(offset, offset + 100);
          const params: unknown[] = [];
          const tuples: string[] = [];
          for (const node of batch) {
            const base = params.length;
            params.push(
              node.uid,
              node.uploadUuid,
              node.nodeId,
              node.title,
              node.sectionPath,
              node.chunkStart,
              node.chunkEnd,
              node.summary,
              node.keywords,
              node.entities,
              node.questions,
              node.summaryHash,
              node.summaryModel,
              node.contentVersion,
              node.embedding ? vectorLiteral(node.embedding) : null,
            );
            tuples.push(
              `($${base + 1},$${base + 2},$${base + 3},$${base + 4},$${base + 5},$${base + 6},$${base + 7},$${base + 8},` +
                `$${base + 9}::text[],$${base + 10}::text[],$${base + 11}::text[],$${base + 12},$${base + 13},$${base + 14},$${base + 15}::vector)`,
            );
          }
          await client.query(
            `INSERT INTO ${nodeTable} (uid, upload_uuid, node_id, title, section_path, chunk_start, chunk_end, summary, keywords, entities, questions, summary_hash, summary_model, content_version, embedding) ` +
              `VALUES ${tuples.join(", ")}`,
            params,
          );
        }
      }
      if (document !== undefined) {
        await client.query(
          `INSERT INTO ${quoteIdent(this.documentTableName)} (uid, upload_uuid, title, content_version, body_text) ` +
            "VALUES ($1, $2, $3, $4, $5) " +
            "ON CONFLICT (uid, upload_uuid) DO UPDATE SET " +
            "title = EXCLUDED.title, content_version = EXCLUDED.content_version, body_text = EXCLUDED.body_text, updated_at = now()",
          [document.uid, document.uploadUuid, document.title, document.contentVersion, document.bodyText],
        );
      }
      await client.query("COMMIT");
      this.invalidateStats();
      return rows.length;
    } catch (err) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // connection already broken; the transaction is gone with it
      }
      throw err;
    } finally {
      client.release();
    }
  }

  /** Delete every vector row of one upload (physical cleanup / recycle purge). */
  async deleteByUploadUuid(uploadUuid: string): Promise<void> {
    const pool = this.pool;
    if (!pool || !this._available) return;
    try {
      await pool.query(`DELETE FROM ${quoteIdent(this.tableName)} WHERE upload_uuid = $1`, [uploadUuid]);
      await pool.query(`DELETE FROM ${quoteIdent(this.nodeTableName)} WHERE upload_uuid = $1`, [uploadUuid]);
      await pool.query(`DELETE FROM ${quoteIdent(this.documentTableName)} WHERE upload_uuid = $1`, [uploadUuid]);
      this.invalidateStats();
    } catch (err) {
      log.error(`[PGVECTOR] delete failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** rag-eval only: truncate this (non-production) table before a full re-ingest. */
  async clear(): Promise<void> {
    const pool = this.pool;
    if (!pool || !this._available) return;
    await pool.query(`TRUNCATE TABLE ${quoteIdent(this.tableName)} RESTART IDENTITY`);
    await pool.query(`TRUNCATE TABLE ${quoteIdent(this.nodeTableName)} RESTART IDENTITY`);
    await pool.query(`TRUNCATE TABLE ${quoteIdent(this.documentTableName)} RESTART IDENTITY`);
    this.invalidateStats();
  }

  // ---------- Search ----------

  /**
   * Dense + lexical retrieval. Returns degraded=true (never a silent empty list)
   * when the store is unavailable or the dense leg fails. The lexical leg is
   * best-effort: a failure warns once and retrieval continues dense-only.
   */
  async search(queryVector: number[], opts: VectorSearchOptions): Promise<VectorSearchResult> {
    const pool = this.pool;
    if (!pool || !this._available) return { docs: [], degraded: true };
    let dense: Document[];
    try {
      dense = await this.searchDense(pool, queryVector, opts);
    } catch (err) {
      log.error(`[PGVECTOR] search failed: ${err instanceof Error ? err.message : String(err)}`);
      return { docs: [], degraded: true };
    }
    const lexical = await this.searchLexical(pool, opts);
    const docs = lexical.length > 0 ? rrfMerge(dense, lexical, RRF_K) : dense;
    return { docs, degraded: false };
  }

  private async searchDense(pool: Pool, queryVector: number[], opts: VectorSearchOptions): Promise<Document[]> {
    const { sql, params } = this.buildDenseQuery(queryVector, opts);
    const result: QueryResult =
      this.indexMode === "hnsw"
        ? await this.searchWithHnswSettings(sql, params)
        : await pool.query(sql, params);
    return this.mapRows(result.rows);
  }

  /** Lexical leg result (empty when disabled/failed); failures disable the leg after one warning. */
  private async searchLexical(pool: Pool, opts: VectorSearchOptions): Promise<Document[]> {
    if (!config.vector.lexical.enabled || !this.lexicalExtensionReady || this.warnedLexicalFailure) {
      return [];
    }
    const queryText = (opts.queryText ?? "").trim();
    if (queryText.length === 0) return [];
    const { sql, params } = this.buildLexicalQuery(queryText, opts);
    try {
      const result = await pool.query(sql, params);
      return this.mapRows(result.rows);
    } catch (err) {
      this.warnedLexicalFailure = true;
      log.warn(
        `[PGVECTOR] lexical retrieval failed, continuing dense-only: ` +
          `${err instanceof Error ? err.message : String(err)}`,
      );
      return [];
    }
  }

  private buildDenseQuery(
    queryVector: number[],
    opts: VectorSearchOptions,
  ): { sql: string; params: unknown[] } {
    const params: unknown[] = [vectorLiteral(queryVector), opts.uid];
    const scope = this.buildScope(opts, params);
    params.push(Math.max(1, Math.trunc(opts.k)));
    const limitParam = `$${params.length}`;
    const sql =
      "SELECT chunk_id, chunk_index, title, section_title, content_type, text, body_text, section_path, upload_uuid, uid, source_type, " +
      `1 - (embedding <=> $1::vector) AS score ` +
      `FROM ${quoteIdent(this.tableName)} WHERE uid = $2::bigint${scope} ` +
      `ORDER BY embedding <=> $1::vector LIMIT ${limitParam}`;
    return { sql, params };
  }

  /**
   * Lexical SQL over the same table and the same tenant/file filters: trigram
   * similarity plus a literal substring hit (short Chinese queries often score
   * below the trigram threshold while still being an exact substring).
   */
  private buildLexicalQuery(
    queryText: string,
    opts: VectorSearchOptions,
  ): { sql: string; params: unknown[] } {
    const params: unknown[] = [queryText, opts.uid];
    const scope = this.buildScope(opts, params);
    params.push(Math.max(0, Number(config.vector.lexical.minSimilarity) || 0));
    const minParam = `$${params.length}`;
    params.push(Math.max(1, toPositiveInt(config.vector.lexical.candidateLimit, 30)));
    const limitParam = `$${params.length}`;
    const sql =
      "SELECT chunk_id, chunk_index, title, section_title, content_type, text, body_text, section_path, upload_uuid, uid, source_type, " +
      `similarity(text, $1::text) AS lex_score ` +
      `FROM ${quoteIdent(this.tableName)} WHERE uid = $2::bigint${scope} ` +
      `AND (position(lower($1::text) in lower(text)) > 0 OR similarity(text, $1::text) >= ${minParam}::float8) ` +
      `ORDER BY lex_score DESC LIMIT ${limitParam}`;
    return { sql, params };
  }

  /** Shared tenant/file filters (uploadUuids ANY + excludeUploadUuid <> + node ranges) appended to params. */
  private buildScope(
    opts: { uploadUuids?: string[]; excludeUploadUuid?: string; nodeRanges?: NodeRange[] },
    params: unknown[],
  ): string {
    let scope = "";
    if (opts.uploadUuids && opts.uploadUuids.length > 0) {
      params.push(opts.uploadUuids);
      scope += ` AND upload_uuid = ANY($${params.length}::text[])`;
    }
    const exclude = typeof opts.excludeUploadUuid === "string" ? opts.excludeUploadUuid.trim() : "";
    if (exclude.length > 0) {
      params.push(exclude);
      scope += ` AND upload_uuid <> $${params.length}::text`;
    }
    if (opts.nodeRanges && opts.nodeRanges.length > 0) {
      const ranges = opts.nodeRanges.filter(
        (range) =>
          typeof range.uploadUuid === "string" &&
          range.uploadUuid.trim().length > 0 &&
          Number.isFinite(range.chunkStart) &&
          Number.isFinite(range.chunkEnd),
      );
      if (ranges.length > 0) {
        params.push(ranges.map((range) => range.uploadUuid.trim()));
        const uploadsParam = params.length;
        params.push(ranges.map((range) => Math.trunc(range.chunkStart)));
        const startsParam = params.length;
        params.push(ranges.map((range) => Math.trunc(range.chunkEnd)));
        const endsParam = params.length;
        scope +=
          ` AND EXISTS (SELECT 1 FROM unnest($${uploadsParam}::text[], $${startsParam}::int[], $${endsParam}::int[]) AS nr(u, s, e) ` +
          "WHERE nr.u = upload_uuid AND chunk_index BETWEEN nr.s AND nr.e)";
      }
    }
    return scope;
  }

  /**
   * HNSW search knobs are session-local (`SET LOCAL`), so they need a transaction.
   * pgvector < 0.8 rejects them; warn once and fall back to the default exact
   * scan with a plain query (never fail the search because of an optional knob).
   */
  private async searchWithHnswSettings(sql: string, params: unknown[]): Promise<QueryResult> {
    const pool = this.pool;
    if (!pool) throw new Error("postgres pool not configured");
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      try {
        await client.query(`SET LOCAL hnsw.ef_search = ${this.hnswEfSearch}`);
        if (this.iterativeScan !== "off") {
          await client.query(`SET LOCAL hnsw.iterative_scan = ${this.iterativeScan}`);
        }
      } catch (err) {
        this.warnHnswSettingsOnce(err);
        try {
          await client.query("ROLLBACK");
        } catch {
          // broken connection; the fallback query will surface it
        }
        return await pool.query(sql, params);
      }
      const result = await client.query(sql, params);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // connection already broken
      }
      throw err;
    } finally {
      client.release();
    }
  }

  private warnHnswSettingsOnce(err: unknown): void {
    if (this.warnedHnswSettings) return;
    this.warnedHnswSettings = true;
    log.warn(
      `[PGVECTOR] hnsw session settings unsupported (pgvector < 0.8?), continuing with defaults: ` +
        `${err instanceof Error ? err.message : String(err)}`,
    );
  }

  /**
   * Append adjacent chunks (chunk_index within ±radius) right after each hit to
   * restore context that chunking split apart. Fetching is one batched query over
   * (upload_uuid, chunk_index) pairs; any failure returns the original docs.
   */
  async expandNeighbors(docs: Document[], options: { radius: number; maxChunks: number }): Promise<Document[]> {
    const pool = this.pool;
    if (!pool || !this._available || docs.length === 0) return docs;
    const radius = Math.max(1, toPositiveInt(options.radius, 1));
    const maxChunks = Math.max(1, toPositiveInt(options.maxChunks, docs.length));
    if (docs.length >= maxChunks) return docs.slice(0, maxChunks);

    const keys = new Map<string, { uploadUuid: string; chunkIndex: number }>();
    for (const doc of docs) {
      const uploadUuid = doc.metadata.uploadUuid;
      const chunkIndex = doc.metadata.chunkIndex;
      if (!uploadUuid || chunkIndex === undefined || !Number.isFinite(chunkIndex)) continue;
      for (let delta = -radius; delta <= radius; delta += 1) {
        if (delta === 0) continue;
        const index = chunkIndex + delta;
        if (index < 0) continue;
        keys.set(`${uploadUuid}:${index}`, { uploadUuid, chunkIndex: index });
      }
    }
    if (keys.size === 0) return docs;

    try {
      const uploadUuids: string[] = [];
      const chunkIndexes: number[] = [];
      for (const key of keys.values()) {
        uploadUuids.push(key.uploadUuid);
        chunkIndexes.push(key.chunkIndex);
      }
      const params: unknown[] = [uploadUuids, chunkIndexes];
      let uidScope = "";
      const uid = typeof docs[0]?.metadata.uid === "string" ? docs[0].metadata.uid.trim() : "";
      if (uid.length > 0) {
        params.push(uid);
        uidScope = ` AND uid = $${params.length}::bigint`;
      }
      const result = await pool.query(
        "SELECT chunk_id, chunk_index, title, section_title, content_type, text, body_text, section_path, upload_uuid, uid, source_type " +
          `FROM ${quoteIdent(this.tableName)} ` +
          "WHERE (upload_uuid, chunk_index) IN " +
          "(SELECT u, i FROM unnest($1::text[], $2::int[]) AS req(u, i))" +
          `${uidScope}`,
        params,
      );
      const hitIds = new Set(docs.map((doc) => doc.metadata.chunkId));
      const byUpload = new Map<string, Document[]>();
      for (const doc of this.mapRows(result.rows)) {
        const uploadUuid = doc.metadata.uploadUuid ?? "";
        if (uploadUuid.length === 0 || hitIds.has(doc.metadata.chunkId)) continue;
        const list = byUpload.get(uploadUuid) ?? [];
        list.push(doc);
        byUpload.set(uploadUuid, list);
      }
      if (byUpload.size === 0) return docs;
      for (const list of byUpload.values()) {
        list.sort((a, b) => (a.metadata.chunkIndex ?? 0) - (b.metadata.chunkIndex ?? 0));
      }

      const out: Document[] = [];
      const emitted = new Set<string>();
      for (const doc of docs) {
        if (out.length >= maxChunks) break;
        out.push(doc);
        emitted.add(doc.metadata.chunkId);
        const center = doc.metadata.chunkIndex;
        const uploadUuid = doc.metadata.uploadUuid;
        if (center === undefined || !uploadUuid) continue;
        for (const neighbor of byUpload.get(uploadUuid) ?? []) {
          if (out.length >= maxChunks) break;
          const index = neighbor.metadata.chunkIndex;
          if (index === undefined || Math.abs(index - center) > radius) continue;
          if (emitted.has(neighbor.metadata.chunkId)) continue;
          out.push(neighbor);
          emitted.add(neighbor.metadata.chunkId);
        }
      }
      return out;
    } catch (err) {
      log.warn(
        `[PGVECTOR] neighbor expansion failed, returning hits only: ` +
          `${err instanceof Error ? err.message : String(err)}`,
      );
      return docs;
    }
  }

  private mapRows(rows: QueryResultRow[]): Document[] {
    return rows.map((row) => {
      const r = row as Record<string, unknown>;
      const metadata: DocumentMetadata = {
        chunkId: String(r.chunk_id ?? ""),
        chunkIndex: r.chunk_index !== undefined && r.chunk_index !== null ? Number(r.chunk_index) : undefined,
        title: (r.title as string) || undefined,
        sectionTitle: (r.section_title as string) || undefined,
        contentType: (r.content_type as string) || undefined,
        uploadUuid: (r.upload_uuid as string) || undefined,
        uid: r.uid !== undefined && r.uid !== null ? String(r.uid) : undefined,
        sourceType: (r.source_type as string) || undefined,
      };
      if (typeof r.body_text === "string" && r.body_text.length > 0) metadata.bodyText = r.body_text;
      if (typeof r.section_path === "string" && r.section_path.length > 0) metadata.sectionPath = r.section_path;
      const score = r.score ?? r.lex_score;
      return {
        text: String(r.text ?? ""),
        score: score !== undefined && score !== null ? Number(score) : undefined,
        metadata,
      };
    });
  }

  // ---------- Section nodes ----------

  /** Existing cached section summaries for one upload (used to reuse unchanged sections on re-ingest). */
  async loadNodeSummaries(uploadUuid: string, uid?: string): Promise<NodeSummaryRow[]> {
    const pool = this.pool;
    if (!pool || !this._available) return [];
    try {
      const params: unknown[] = [uploadUuid];
      let uidScope = "";
      if (typeof uid === "string" && uid.trim().length > 0) {
        params.push(uid.trim());
        uidScope = ` AND uid = $${params.length}::bigint`;
      }
      const result = await pool.query(
        "SELECT summary_hash, summary, keywords, entities, questions, summary_model " +
          `FROM ${quoteIdent(this.nodeTableName)} WHERE upload_uuid = $1::text${uidScope}`,
        params,
      );
      return result.rows.map((row) => {
        const r = row as Record<string, unknown>;
        return {
          summaryHash: String(r.summary_hash ?? ""),
          summary: String(r.summary ?? ""),
          keywords: toStringArray(r.keywords),
          entities: toStringArray(r.entities),
          questions: toStringArray(r.questions),
          summaryModel: String(r.summary_model ?? ""),
        };
      });
    } catch (err) {
      log.warn(
        `[PGVECTOR] load node summaries failed upload=${uploadUuid}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return [];
    }
  }

  /**
   * Coarse section routing: dense (summary embedding) + lexical (title/summary/keywords)
   * fused with RRF. Failures are non-fatal and return no nodes so chunk retrieval falls
   * back to the global search path.
   */
  async searchNodes(queryVector: number[], opts: NodeSearchOptions): Promise<{ nodes: RagNodeHit[] }> {
    const pool = this.pool;
    if (!pool || !this._available) return { nodes: [] };
    const candidateLimit = Math.max(
      1,
      toPositiveInt(config.vector.nodes.routeCandidateLimit, 16),
      toPositiveInt(opts.k, 8),
    );
    try {
      const denseParams: unknown[] = [vectorLiteral(queryVector), opts.uid];
      const denseScope = this.buildScope(opts, denseParams);
      denseParams.push(candidateLimit);
      const dense = await pool.query(
        "SELECT node_id, upload_uuid, title, section_path, summary, keywords, chunk_start, chunk_end, " +
          "1 - (embedding <=> $1::vector) AS score " +
          `FROM ${quoteIdent(this.nodeTableName)} WHERE uid = $2::bigint${denseScope} AND embedding IS NOT NULL ` +
          `ORDER BY embedding <=> $1::vector LIMIT $${denseParams.length}`,
        denseParams,
      );
      let lexicalRows: QueryResultRow[] = [];
      const queryText = (opts.queryText ?? "").trim();
      if (queryText.length > 0 && config.vector.lexical.enabled && this.lexicalExtensionReady) {
        try {
          const lexicalParams: unknown[] = [queryText, opts.uid];
          const lexicalScope = this.buildScope(opts, lexicalParams);
          lexicalParams.push(Math.max(0, Number(config.vector.lexical.minSimilarity) || 0));
          const minParam = `$${lexicalParams.length}`;
          lexicalParams.push(candidateLimit);
          const lexicalResult = await pool.query(
            "SELECT node_id, upload_uuid, title, section_path, summary, keywords, chunk_start, chunk_end, " +
              "greatest(similarity(title, $1::text), similarity(summary, $1::text)) AS lex_score " +
              `FROM ${quoteIdent(this.nodeTableName)} WHERE uid = $2::bigint${lexicalScope} ` +
              "AND (position(lower($1::text) in lower(title || ' ' || section_path || ' ' || summary || ' ' || array_to_string(keywords, ' '))) > 0 " +
              `OR greatest(similarity(title, $1::text), similarity(summary, $1::text)) >= ${minParam}::float8) ` +
              `ORDER BY lex_score DESC LIMIT $${lexicalParams.length}`,
            lexicalParams,
          );
          lexicalRows = lexicalResult.rows;
        } catch (err) {
          log.warn(
            `[PGVECTOR] node lexical search failed, using dense only: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
      const denseHits = dense.rows.map((row) => this.mapNodeRow(row));
      const lexicalHits = lexicalRows.map((row) => this.mapNodeRow(row));
      const fused = lexicalHits.length > 0 ? fuseNodeHits(denseHits, lexicalHits) : denseHits;
      return { nodes: fused.slice(0, Math.max(1, toPositiveInt(opts.k, 8))) };
    } catch (err) {
      log.warn(
        `[PGVECTOR] node search failed, chunk routing skipped: ${err instanceof Error ? err.message : String(err)}`,
      );
      return { nodes: [] };
    }
  }

  private mapNodeRow(row: QueryResultRow): RagNodeHit {
    const r = row as Record<string, unknown>;
    const score = r.score ?? r.lex_score;
    return {
      uploadUuid: String(r.upload_uuid ?? ""),
      nodeId: String(r.node_id ?? ""),
      title: String(r.title ?? ""),
      sectionPath: String(r.section_path ?? ""),
      summary: String(r.summary ?? ""),
      keywords: toStringArray(r.keywords),
      chunkStart: Number(r.chunk_start ?? 0),
      chunkEnd: Number(r.chunk_end ?? 0),
      ...(score !== undefined && score !== null ? { score: Number(score) } : {}),
    };
  }

  // ---------- Exact grep ----------

  /**
   * Exact literal/regex search: full parsed document text first (document-level
   * matches with original line numbers), then chunk bodies of legacy documents
   * that have no full-text row yet. Always scope-filtered by uid; returns
   * degraded=true when the store/query failed and invalidPattern=true when
   * PostgreSQL rejects the regex syntax.
   */
  async grep(opts: GrepOptions): Promise<GrepStoreResult> {
    const pool = this.pool;
    const empty = { documents: [], rows: [], totalDocumentMatches: 0, totalChunkMatches: 0 };
    if (!pool || !this._available) return { ...empty, degraded: true };
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const timeoutMs = Math.max(
        100,
        Math.min(30000, Math.trunc(Number(config.search.grep.timeoutMs) || 5000)),
      );
      await client.query(`SET LOCAL statement_timeout = ${timeoutMs}`);
      const limit = Math.max(1, Math.min(100, toPositiveInt(opts.maxResults, 20)));
      const offset = Math.max(0, Math.min(10000, Math.trunc(Number(opts.offset) || 0)));
      const parameter = opts.regex
        ? opts.pattern
        : `%${escapeLikePattern(opts.pattern.toLowerCase())}%`;

      // Document-level search: line-oriented over the full parsed text (no chunk-boundary
      // misses, document line numbers, and matching stays entirely inside PostgreSQL so
      // POSIX-only regex syntax is evaluated by the same engine as the filter).
      const docParams: unknown[] = [parameter, opts.uid];
      const docScope = this.buildScope(opts, docParams);
      docParams.push(limit);
      const docLimitParam = docParams.length;
      docParams.push(offset);
      const docOffsetParam = docParams.length;
      const lineMatch = opts.regex
        ? "t.line_text ~* $1::text"
        : "lower(t.line_text) LIKE $1::text ESCAPE '\\'";
      const bodyPrefilter = opts.regex
        ? ""
        : " AND lower(d.body_text) LIKE $1::text ESCAPE '\\'";
      const docSql =
        "SELECT d.upload_uuid, d.title, l.line_no, l.line_text, count(*) OVER() AS total_matches " +
        `FROM ${quoteIdent(this.documentTableName)} d ` +
        "CROSS JOIN LATERAL (" +
        "SELECT ordinality AS line_no, t.line_text " +
        "FROM unnest(string_to_array(d.body_text, E'\\n')) WITH ORDINALITY AS t(line_text, ordinality) " +
        `WHERE ${lineMatch}` +
        ") l " +
        `WHERE d.uid = $2::bigint${docScope}${bodyPrefilter} ` +
        `ORDER BY d.upload_uuid, l.line_no LIMIT $${docLimitParam} OFFSET $${docOffsetParam}`;
      const docResult = await client.query(docSql, docParams);
      const documents: GrepDocumentRow[] = docResult.rows.map((row) => {
        const r = row as Record<string, unknown>;
        return {
          uploadUuid: String(r.upload_uuid ?? ""),
          ...(typeof r.title === "string" && r.title.length > 0 ? { title: r.title } : {}),
          line: Number(r.line_no ?? 1),
          bodyText: String(r.line_text ?? ""),
        };
      });
      const totalDocumentMatches =
        docResult.rows.length > 0
          ? toNumber((docResult.rows[0] as Record<string, unknown>).total_matches)
          : 0;

      // Legacy chunk fallback: documents ingested before full-text rows existed.
      const chunkParams: unknown[] = [parameter, opts.uid];
      const chunkScope = this.buildScope(opts, chunkParams);
      chunkParams.push(limit);
      const chunkLimitParam = chunkParams.length;
      chunkParams.push(offset);
      const chunkOffsetParam = chunkParams.length;
      const bodyExpr = "COALESCE(NULLIF(body_text, ''), text)";
      const chunkMatch = opts.regex
        ? `${bodyExpr} ~* $1::text`
        : `lower(${bodyExpr}) LIKE $1::text ESCAPE '\\'`;
      const chunkSql =
        "SELECT c.chunk_id, c.chunk_index, c.title, c.section_title, c.section_path, c.body_text, c.text, c.upload_uuid, c.uid, " +
        "count(*) OVER() AS total_matches " +
        `FROM ${quoteIdent(this.tableName)} c WHERE c.uid = $2::bigint${chunkScope} AND ${chunkMatch} ` +
        `AND NOT EXISTS (SELECT 1 FROM ${quoteIdent(this.documentTableName)} d ` +
        "WHERE d.uid = c.uid AND d.upload_uuid = c.upload_uuid) " +
        `ORDER BY c.upload_uuid, c.chunk_index LIMIT $${chunkLimitParam} OFFSET $${chunkOffsetParam}`;
      const chunkResult = await client.query(chunkSql, chunkParams);
      const rows: GrepRow[] = chunkResult.rows.map((row) => {
        const r = row as Record<string, unknown>;
        const bodyText =
          typeof r.body_text === "string" && r.body_text.length > 0 ? r.body_text : String(r.text ?? "");
        return {
          uploadUuid: String(r.upload_uuid ?? ""),
          chunkId: String(r.chunk_id ?? ""),
          ...(r.chunk_index !== undefined && r.chunk_index !== null
            ? { chunkIndex: Number(r.chunk_index) }
            : {}),
          ...(typeof r.title === "string" && r.title.length > 0 ? { title: r.title } : {}),
          ...(typeof r.section_title === "string" && r.section_title.length > 0
            ? { sectionTitle: r.section_title }
            : {}),
          ...(typeof r.section_path === "string" && r.section_path.length > 0
            ? { sectionPath: r.section_path }
            : {}),
          bodyText,
        };
      });
      const totalChunkMatches =
        chunkResult.rows.length > 0
          ? toNumber((chunkResult.rows[0] as Record<string, unknown>).total_matches)
          : 0;
      await client.query("COMMIT");
      return { documents, rows, totalDocumentMatches, totalChunkMatches, degraded: false };
    } catch (err) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // connection already broken
      }
      if (opts.regex && isInvalidRegexError(err)) {
        return { ...empty, degraded: false, invalidPattern: true };
      }
      log.error(`[PGVECTOR] grep failed: ${err instanceof Error ? err.message : String(err)}`);
      return { ...empty, degraded: true };
    } finally {
      client.release();
    }
  }

  // ---------- Stats ----------

  /** Chunk/document statistics for /health, TTL-cached; writes/deletes invalidate the cache. */
  async getStats(): Promise<PgVectorStoreStats> {
    const ttl = Number(config.vector.statsCacheTtlMs);
    const now = Date.now();
    if (ttl > 0 && this.statsCache && this.statsCache.expiresAt > now) {
      return { ...this.statsCache.value };
    }
    const pool = this.pool;
    if (!pool || !this._available) {
      return { totalChunks: 0, totalDocuments: 0, available: false };
    }
    try {
      const result = await pool.query(
        `SELECT count(*)::bigint AS total_chunks, count(DISTINCT upload_uuid)::bigint AS total_documents FROM ${quoteIdent(this.tableName)}`,
      );
      const row = (result.rows[0] ?? {}) as Record<string, unknown>;
      const stats: PgVectorStoreStats = {
        totalChunks: toNumber(row.total_chunks),
        totalDocuments: toNumber(row.total_documents),
        available: true,
      };
      if (ttl > 0) this.statsCache = { value: stats, expiresAt: now + ttl };
      return stats;
    } catch (err) {
      log.error(`[PGVECTOR] stats failed: ${err instanceof Error ? err.message : String(err)}`);
      return { totalChunks: 0, totalDocuments: 0, available: false };
    }
  }

  /** Drop the cached statistics (after writes/deletes so /health sees fresh counts). */
  invalidateStats(): void {
    this.statsCache = null;
  }
}
