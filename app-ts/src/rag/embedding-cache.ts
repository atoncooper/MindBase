import { createHash } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { config } from "../config/index.js";
import type { PostgresConnection } from "../infra/postgres.js";
import { createLogger } from "../logger.js";
import type { EmbeddingCachePort } from "./types.js";

const log = createLogger("RAG-EMBED-CACHE");

/** Cache table: one row per (model, dimension, sha256(embedding text)). */
export const CHUNK_EMBEDDING_CACHE_TABLE = "chunk_embedding_cache";

/** Maximum rows per multi-row upsert (4 bind parameters per row). */
const UPSERT_BATCH_SIZE = 100;

/** sha256 hex digests are the only accepted lookup/store keys. */
const SHA256_HEX = /^[0-9a-f]{64}$/u;

/** Stable cache key for one chunk's embedding text. */
export function chunkTextHash(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export interface ChunkEmbeddingCacheOptions {
  /** Embedding model name; part of the cache key so model swaps never mix vectors. */
  model: string;
  /** Vector dimension; part of the cache key and of the DDL column type. */
  dimension: number;
}

/** pgvector literals must be strings ('[0.1,0.2]'); node-postgres cannot bind JS arrays as vector. */
function vectorLiteral(values: number[]): string {
  const parts: string[] = [];
  for (const value of values) {
    parts.push(Number.isFinite(value) ? String(value) : "0");
  }
  return `[${parts.join(",")}]`;
}

/** Parse a pgvector value returned by node-postgres (either a text literal or an array). */
function parseVector(value: unknown): number[] | null {
  if (Array.isArray(value)) {
    const vec = value.map((item) => Number(item));
    return vec.every((item) => Number.isFinite(item)) ? vec : null;
  }
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (!text.startsWith("[") || !text.endsWith("]")) return null;
  const vec = text
    .slice(1, -1)
    .split(",")
    .filter((part) => part.trim().length > 0)
    .map((part) => Number(part.trim()));
  return vec.every((item) => Number.isFinite(item)) ? vec : null;
}

/**
 * Chunk-level embedding reuse cache backed by PostgreSQL (pgvector).
 *
 * Ingestion hashes every chunk's embedding text; an unchanged chunk (re-indexed
 * document, shared boilerplate across files) reuses its stored vector instead of
 * paying for a gateway call. The cache is strictly best-effort: a missing
 * connection, a disabled config switch, or any SQL failure only disables the
 * reuse path (lookup returns nothing, store is skipped) and never fails the
 * ingestion itself.
 *
 * Keys are (model, dimension, text_sha256): a model or dimension swap can never
 * return a vector from an incompatible embedding space. Rows are disposable
 * derived data, so a dimension change rebuilds the table instead of becoming a
 * red-line like the chunk table.
 */
export class ChunkEmbeddingCache implements EmbeddingCachePort {
  private readonly pool: Pool | null;
  private readonly model: string;
  private readonly dimension: number;
  private readonly dimensionValid: boolean;
  private _enabled: boolean;
  private initPromise: Promise<void> | null = null;

  constructor(connection: PostgresConnection | null, opts: ChunkEmbeddingCacheOptions) {
    this.pool = connection?.pool ?? null;
    this.model = String(opts.model ?? "").trim() || config.embedding.model;
    this.dimension = Math.trunc(Number(opts.dimension));
    this.dimensionValid = Number.isFinite(this.dimension) && this.dimension > 0;
    this._enabled = this.pool !== null && this.dimensionValid && config.embedding.chunkCacheEnabled;
    if (!this._enabled) {
      log.warn(
        `[RAG-EMBED-CACHE] disabled (postgres=${this.pool !== null}, dimension=${this.dimension}, chunkCacheEnabled=${config.embedding.chunkCacheEnabled})`,
      );
    }
  }

  get enabled(): boolean {
    return this._enabled;
  }

  /** Create the cache table (idempotent). Failure only disables reuse. */
  async initialize(): Promise<void> {
    this.initPromise ??= this.doInitialize();
    return this.initPromise;
  }

  private async doInitialize(): Promise<void> {
    const pool = this.pool;
    if (!this._enabled || !pool) return;
    let client: PoolClient | null = null;
    try {
      client = await pool.connect();
      await client.query("CREATE EXTENSION IF NOT EXISTS vector");
      // Cache rows are disposable: a dimension change drops and rebuilds the
      // table so the reuse path keeps working after an embedding model swap.
      const expectedType = `vector(${this.dimension})`;
      const existing = await client.query(
        "SELECT format_type(atttypid, atttypmod) AS type FROM pg_attribute " +
          "WHERE attrelid = to_regclass($1) AND attname = 'embedding' AND NOT attisdropped",
        [CHUNK_EMBEDDING_CACHE_TABLE],
      );
      const currentType =
        existing.rows.length > 0 ? String((existing.rows[0] as Record<string, unknown>).type ?? "").trim() : "";
      if (currentType.length > 0 && currentType !== expectedType) {
        log.warn(
          `[RAG-EMBED-CACHE] table ${CHUNK_EMBEDDING_CACHE_TABLE} dim=${currentType} != ${expectedType} — rebuilding the disposable cache`,
        );
        await client.query(`DROP TABLE IF EXISTS ${CHUNK_EMBEDDING_CACHE_TABLE}`);
      }
      await client.query(this.createTableSql());
      log.info(
        `[RAG-EMBED-CACHE] initialized table=${CHUNK_EMBEDDING_CACHE_TABLE} model=${this.model} dim=${this.dimension}`,
      );
    } catch (err) {
      this._enabled = false;
      log.warn(
        `[RAG-EMBED-CACHE] initialize failed, chunk embedding reuse disabled: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      client?.release();
    }
  }

  private createTableSql(): string {
    return `CREATE TABLE IF NOT EXISTS ${CHUNK_EMBEDDING_CACHE_TABLE} (
  model varchar(128) NOT NULL,
  dimension integer NOT NULL,
  text_sha256 char(64) NOT NULL,
  embedding vector(${this.dimension}) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (model, dimension, text_sha256)
)`;
  }

  /**
   * Batch lookup by embedding-text hashes. Returns only hits; invalid or
   * foreign/absent keys are simply missing (caller embeds them). Any failure is
   * a warn + empty result, never an exception.
   */
  async lookup(hashes: string[]): Promise<Map<string, number[]>> {
    const found = new Map<string, number[]>();
    await this.initialize();
    const pool = this.pool;
    if (!this._enabled || !pool) return found;
    const unique = [...new Set(hashes.filter((hash) => SHA256_HEX.test(hash)))];
    if (unique.length === 0) return found;
    try {
      const result = await pool.query(
        `SELECT text_sha256, embedding FROM ${CHUNK_EMBEDDING_CACHE_TABLE} ` +
          "WHERE model = $1 AND dimension = $2 AND text_sha256 = ANY($3::text[])",
        [this.model, this.dimension, unique],
      );
      for (const row of result.rows as Array<Record<string, unknown>>) {
        const hash = String(row.text_sha256 ?? "").trim();
        const vec = parseVector(row.embedding);
        if (SHA256_HEX.test(hash) && vec !== null && vec.length === this.dimension) {
          found.set(hash, vec);
        }
      }
    } catch (err) {
      log.warn(
        `[RAG-EMBED-CACHE] lookup failed, embedding all chunks: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return found;
  }

  /**
   * Batch upsert (ON CONFLICT DO NOTHING: the first writer wins, identical
   * vectors need no update). Failures are best-effort warns.
   */
  async store(items: Array<{ hash: string; embedding: number[] }>): Promise<void> {
    await this.initialize();
    const pool = this.pool;
    if (!this._enabled || !pool) return;
    const rows = items.filter(
      (item) =>
        SHA256_HEX.test(item.hash) &&
        Array.isArray(item.embedding) &&
        item.embedding.length === this.dimension,
    );
    if (rows.length === 0) return;
    try {
      for (let offset = 0; offset < rows.length; offset += UPSERT_BATCH_SIZE) {
        const batch = rows.slice(offset, offset + UPSERT_BATCH_SIZE);
        const params: unknown[] = [];
        const tuples: string[] = [];
        for (const item of batch) {
          const base = params.length;
          params.push(this.model, this.dimension, item.hash, vectorLiteral(item.embedding));
          tuples.push(`($${base + 1},${base + 2},${base + 3},${base + 4}::vector)`);
        }
        await pool.query(
          `INSERT INTO ${CHUNK_EMBEDDING_CACHE_TABLE} (model, dimension, text_sha256, embedding) ` +
            `VALUES ${tuples.join(", ")} ON CONFLICT (model, dimension, text_sha256) DO NOTHING`,
          params,
        );
      }
    } catch (err) {
      log.warn(
        `[RAG-EMBED-CACHE] store failed, embeddings stay reusable only in-process: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}
