import { MilvusClient, type ClientConfig } from "@zilliz/milvus2-sdk-node";
import { config, type AppConfig } from "../config/index.js";
import { createLogger } from "../logger.js";

const log = createLogger("INFRA_MILVUS");

/** Connection-time settings snapshot handed to the vector stores (they never read config). */
export interface MilvusSettings {
  database: string;
  /** cloud-drive chunk collection (the only RAG corpus) */
  cloudCollection: string;
  dimension: number;
  /** sparse BM25 + dense dual-path retrieval (schema changes when toggled) */
  hybridSearch: boolean;
  indexType: string;
  metricType: string;
  nlist: number;
  nprobe: number;
  /** monthly partitioning for writes */
  useMonthlyPartitions: boolean;
}

export interface MilvusConnection {
  client: MilvusClient;
  /** Immutable snapshot of config.milvus so rag/ never imports the config section. */
  settings: MilvusSettings;
}

function settingsFor(cfg: AppConfig["milvus"]): MilvusSettings {
  return {
    database: cfg.database,
    cloudCollection: cfg.cloudCollection,
    dimension: cfg.dimension,
    hybridSearch: cfg.hybridSearch,
    indexType: cfg.indexType,
    metricType: cfg.metricType,
    nlist: cfg.nlist,
    nprobe: cfg.nprobe,
    useMonthlyPartitions: cfg.useMonthlyPartitions,
  };
}

/**
 * Milvus gRPC client config — the ONLY place that maps config.milvus to the SDK.
 *
 * Internal Milvus traffic is TLS-only (proxy gRPC, one-way TLS: the server
 * presents a cert issued by the shared dev CA). Keeping the mapping here means
 * every MilvusClient in the process is built from one factory, so TLS trust/SNI
 * cannot drift between stores.
 */
export function milvusClientConfig(cfg: AppConfig["milvus"] = config.milvus): ClientConfig {
  return {
    address: cfg.address,
    token: cfg.token || undefined,
    database: cfg.database,
    timeout: 10_000,
    // `ssl` alone already implies one-way TLS; rootCertPath adds explicit CA
    // trust and serverName pins the SNI/SAN (the address is an IP-less alias).
    ssl: cfg.ssl,
    tls: cfg.ssl
      ? {
          ...(cfg.tlsRootCert ? { rootCertPath: cfg.tlsRootCert } : {}),
          ...(cfg.tlsServerName ? { serverName: cfg.tlsServerName } : {}),
        }
      : undefined,
  };
}

/**
 * Build the Milvus connection. Null when no address is configured OR the SDK
 * client cannot be constructed (e.g. missing TLS material), keeping startup
 * degraded instead of crashing (the RAG store then serves empty results and
 * skips ingestion). The SDK connects lazily, so server reachability is still
 * decided by store.initialize().
 */
export function connectMilvus(cfg: AppConfig["milvus"] = config.milvus): MilvusConnection | null {
  if (!cfg.address?.trim()) return null;
  try {
    return { client: new MilvusClient(milvusClientConfig(cfg)), settings: settingsFor(cfg) };
  } catch (err) {
    log.error(
      `[INFRA_MILVUS] client construction failed, degraded mode: ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }
}

/** Release the gRPC channel (shutdown, container-owned). */
export async function closeMilvus(connection: MilvusConnection | null): Promise<void> {
  if (!connection) return;
  const client = connection.client as unknown as {
    closeConnection?: () => Promise<unknown>;
  };
  try {
    await client.closeConnection?.();
  } catch {
    // channel already closed / never opened
  }
}
