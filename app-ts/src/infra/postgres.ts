import { readFileSync } from "node:fs";
import { Pool, type PoolConfig } from "pg";
import { config, type AppConfig } from "../config/index.js";
import { createLogger } from "../logger.js";

const log = createLogger("INFRA_PG");

/** Connection handle handed to data adapters (they never read connection config or dial). */
export interface PostgresConnection {
  pool: Pool;
}

/** node-postgres `ssl` option: false = plaintext, object = TLS with an explicit trust model. */
export type PostgresSslConfig =
  | false
  | {
      /** PEM contents of the dev CA (`config.postgres.tlsRootCert`). */
      ca?: string;
      /** TLS SNI / certificate SAN to verify (docker service alias, not an IP). */
      servername?: string;
      rejectUnauthorized: boolean;
    };

/** Boolean coercion that tolerates YAML/env placeholders ("true"/"false"/"1"/"0"). */
function toBool(value: unknown, fallback: boolean): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (["true", "1", "yes", "on"].includes(normalized)) return true;
    if (["false", "0", "no", "off"].includes(normalized)) return false;
  }
  return fallback;
}

/** Positive-integer coercion that tolerates YAML/env placeholders ("10"). */
function toPositiveInt(value: unknown, fallback: number): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : fallback;
}

/**
 * Map `config.postgres` → node-postgres `ssl`. The ONLY config→SDK mapping for
 * this connection: one-way TLS (server cert verified against the shared dev CA,
 * SAN pinned to the docker service alias). Missing CA material throws here so
 * connectPostgres() can degrade instead of dialing with a half-configured TLS.
 */
export function postgresSslConfig(
  cfg: AppConfig["postgres"] = config.postgres,
): PostgresSslConfig {
  if (!toBool(cfg.ssl, false)) return false;
  const caPath = typeof cfg.tlsRootCert === "string" ? cfg.tlsRootCert.trim() : "";
  const serverName = typeof cfg.tlsServerName === "string" ? cfg.tlsServerName.trim() : "";
  const ssl: Exclude<PostgresSslConfig, false> = { rejectUnauthorized: true };
  if (caPath.length > 0) ssl.ca = readFileSync(caPath, "utf8");
  if (serverName.length > 0) ssl.servername = serverName;
  return ssl;
}

/**
 * Build the PostgreSQL connection pool. Null when no host is configured OR the
 * pool cannot be constructed (bad TLS material etc.) — startup stays degraded
 * instead of crashing; the RAG store then serves empty results and skips
 * ingestion. `pg.Pool` connects lazily, so server reachability is decided by
 * store.initialize().
 */
export function connectPostgres(
  cfg: AppConfig["postgres"] = config.postgres,
): PostgresConnection | null {
  if (!cfg || String(cfg.host ?? "").trim().length === 0) return null;
  try {
    const poolConfig: PoolConfig = {
      host: String(cfg.host).trim(),
      port: toPositiveInt(cfg.port, 5432),
      database: String(cfg.database ?? "").trim() || undefined,
      user: String(cfg.user ?? "").trim() || undefined,
      password: typeof cfg.password === "string" && cfg.password.length > 0 ? cfg.password : undefined,
      ssl: postgresSslConfig(cfg),
      max: toPositiveInt(cfg.poolMax, 10),
      connectionTimeoutMillis: toPositiveInt(cfg.connectionTimeoutMs, 5000),
      statement_timeout: toPositiveInt(cfg.statementTimeoutMs, 15000),
      application_name: "mindbase-app-ts",
    };
    const pool = new Pool(poolConfig);
    // Idle clients can emit errors (server restart); without a listener Node would
    // crash the process. Log and let the pool discard the broken client.
    pool.on("error", (err) => {
      log.error(`[INFRA_PG] idle client error: ${err instanceof Error ? err.message : String(err)}`);
    });
    return { pool };
  } catch (err) {
    log.error(
      `[INFRA_PG] pool construction failed, degraded mode: ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }
}

/** Release the pool (shutdown, container-owned). Never throws. */
export async function closePostgres(connection: PostgresConnection | null): Promise<void> {
  if (!connection) return;
  try {
    await connection.pool.end();
  } catch {
    // pool already closed / never connected
  }
}
