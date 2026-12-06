import { Client } from "minio";
import { config, type AppConfig } from "../config/index.js";
import { createLogger } from "../logger.js";

const log = createLogger("INFRA_MINIO");

/**
 * MinIO/S3 connection layer (composition-root owned).
 *
 * One client serves every object consumer (chat images, skill zips, future
 * office artifacts). Factories return null when no endpoint is configured so
 * the container picks the degraded implementation.
 */

/** One MinIO connection plus the derived bucket/display settings consumers need. */
export interface MinioConnection {
  client: Client;
  bucket: string;
  /** base prefixed to signed display URLs (empty = same-origin relative) */
  publicEndpoint: string;
  /** effective TLS flag (config OR an https:// endpoint) */
  secure: boolean;
}

/** host-only endPoint + port split (the minio-js Client rejects host:port in endPoint). */
export interface MinioEndpoint {
  endPoint: string;
  port?: number;
  secure: boolean;
}

/**
 * minio-js contract: endPoint is host ONLY (no scheme, no port) — the port is a
 * separate field. Passing "minio:9000" as endPoint throws InvalidEndPointError.
 */
export function parseMinioEndpoint(endpoint: string, secure = false): MinioEndpoint {
  const clean = endpoint.replace(/^https?:\/\//, "");
  const [host, portRaw] = clean.split(":");
  const port = portRaw !== undefined ? Number(portRaw) : undefined;
  return {
    endPoint: host ?? "",
    ...(port !== undefined && Number.isFinite(port) ? { port } : {}),
    secure: secure || endpoint.startsWith("https://"),
  };
}

/**
 * Build the shared MinIO connection. Empty endpoint = object storage disabled
 * (null; chat images fall back to inline data URLs, skills stay disabled).
 */
export function connectMinio(cfg: AppConfig["minio"] = config.minio): MinioConnection | null {
  if (!cfg.endpoint?.trim()) return null;
  try {
    const endpoint = parseMinioEndpoint(cfg.endpoint, cfg.secure);
    const client = new Client({
      endPoint: endpoint.endPoint,
      port: endpoint.port,
      useSSL: endpoint.secure,
      accessKey: cfg.accessKey,
      secretKey: cfg.secretKey,
      // pin the region: presignedGetObject otherwise performs a bucket-region
      // lookup over the network — which would dial the (browser-only) public
      // endpoint from inside the container and ECONNREFUSED.
      region: "us-east-1",
    });
    return {
      client,
      bucket: cfg.bucket,
      publicEndpoint: (cfg.publicEndpoint || "").replace(/\/$/, ""),
      secure: endpoint.secure,
    };
  } catch (err) {
    log.error(
      `[INFRA_MINIO] client construction failed, object storage disabled: ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }
}
