import { Redis } from "ioredis";
import { createLogger } from "../logger.js";

const log = createLogger("INFRA_REDIS");

/**
 * Redis connection layer (composition-root owned).
 *
 * Infra/container call these factories once at startup; every adapter receives
 * the resulting client/connection and NEVER builds (or closes) its own Redis
 * instance. A failed startup probe returns null so the container can pick the
 * in-memory fallback ("connect failure ⇒ memory implementation").
 */

/** One shared command connection (quota counters, future cache). */
export interface RedisConnection {
  client: Redis;
  close(): Promise<void>;
}

/** Command + dedicated reader pair (Redis Stream fan-out needs blocking-free reads). */
export interface RedisConnectionPair {
  command: Redis;
  reader: Redis;
  /** Idempotent: disconnects both instances (safe to call twice). */
  close(): void;
}

/** Bounded startup probe: a refused/misconfigured Redis must fail fast, not stall boot. */
const CONNECT_TIMEOUT_MS = 3_000;
/** Runtime reconnect backoff (same curve the quota counter used while it owned the client). */
const retryStrategy = (times: number): number => Math.min(times * 2_000, 30_000);

function createClient(url: string): Redis {
  const client = new Redis(url, {
    lazyConnect: true,
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
    connectTimeout: CONNECT_TIMEOUT_MS,
    retryStrategy,
  });
  client.on("error", (err: Error) => log.warn(`[INFRA_REDIS] connection error: ${err.message}`));
  return client;
}

function closeClient(client: Redis): void {
  try {
    client.disconnect();
  } catch {
    // already closed
  }
}

/** Shared command connection; null when the URL is empty or Redis is unreachable. */
export async function connectRedis(url: string): Promise<RedisConnection | null> {
  if (!url?.trim()) return null;
  const client = createClient(url);
  let closed = false;
  try {
    await client.connect();
    const pong = await client.ping();
    if (pong !== "PONG") throw new Error(`unexpected ping reply: ${String(pong)}`);
    return {
      client,
      close: async () => {
        if (closed) return;
        closed = true;
        await client.quit().catch(() => closeClient(client));
      },
    };
  } catch (err) {
    log.warn(
      `[INFRA_REDIS] connect failed, caller should fall back: ${err instanceof Error ? err.message : String(err)}`,
    );
    closeClient(client);
    return null;
  }
}

/**
 * Command + reader pair (reader = duplicate, so stream reads never head-of-line
 * block publishes). Null when the URL is empty or either instance fails to
 * connect; on failure both sockets are closed before returning null.
 */
export async function connectRedisPair(url: string): Promise<RedisConnectionPair | null> {
  if (!url?.trim()) return null;
  const command = createClient(url);
  const reader = command.duplicate();
  reader.on("error", (err: Error) => log.warn(`[INFRA_REDIS] reader error: ${err.message}`));
  let closed = false;
  const close = (): void => {
    if (closed) return;
    closed = true;
    closeClient(command);
    closeClient(reader);
  };
  try {
    await Promise.all([command.connect(), reader.connect()]);
    const pong = await command.ping();
    if (pong !== "PONG") throw new Error(`unexpected ping reply: ${String(pong)}`);
    return { command, reader, close };
  } catch (err) {
    log.warn(
      `[INFRA_REDIS] pair connect failed, caller should fall back: ${err instanceof Error ? err.message : String(err)}`,
    );
    close();
    return null;
  }
}
