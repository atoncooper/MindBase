import type { Pool, PoolClient, QueryResult, QueryResultRow } from "pg";
import { config } from "../config/index.js";
import type { PostgresConnection } from "../infra/postgres.js";
import { createLogger } from "../logger.js";
import { rrfMerge } from "./rrf.js";
import type {
  Document,
  DocumentMetadata,
  InsertRow,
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
        this._wasRecreated = true;
      }
      await client.query(this.createTableSql());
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
  embedding vector(${this.dimension}) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
) WITH (fillfactor = 90)`;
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
  async replaceDocument(rows: InsertRow[]): Promise<number> {
    const pool = this.pool;
    if (!pool || !this._available || rows.length === 0) return 0;
    const table = quoteIdent(this.tableName);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`DELETE FROM ${table} WHERE upload_uuid = $1`, [rows[0].uploadUuid]);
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
            vectorLiteral(row.embedding),
          );
          tuples.push(
            `($${base + 1},$${base + 2},$${base + 3},$${base + 4},$${base + 5},$${base + 6},$${base + 7},$${base + 8},$${base + 9},$${base + 10},$${base + 11}::vector)`,
          );
        }
        await client.query(
          `INSERT INTO ${table} (uid, upload_uuid, chunk_id, chunk_index, title, source, section_title, content_type, source_type, text, embedding) ` +
            `VALUES ${tuples.join(", ")}`,
          params,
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
      "SELECT chunk_id, chunk_index, title, section_title, content_type, text, upload_uuid, uid, source_type, " +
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
      "SELECT chunk_id, chunk_index, title, section_title, content_type, text, upload_uuid, uid, source_type, " +
      `similarity(text, $1::text) AS lex_score ` +
      `FROM ${quoteIdent(this.tableName)} WHERE uid = $2::bigint${scope} ` +
      `AND (position(lower($1::text) in lower(text)) > 0 OR similarity(text, $1::text) >= ${minParam}::float8) ` +
      `ORDER BY lex_score DESC LIMIT ${limitParam}`;
    return { sql, params };
  }

  /** Shared tenant/file filters (uploadUuids ANY + excludeUploadUuid <>) appended to params. */
  private buildScope(opts: VectorSearchOptions, params: unknown[]): string {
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
        "SELECT chunk_id, chunk_index, title, section_title, content_type, text, upload_uuid, uid, source_type " +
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
      const score = r.score ?? r.lex_score;
      return {
        text: String(r.text ?? ""),
        score: score !== undefined && score !== null ? Number(score) : undefined,
        metadata,
      };
    });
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
