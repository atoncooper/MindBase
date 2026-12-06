/**
 * MongoDB connection lifecycle (plan/1.0.26 InfraDI).
 *
 * The single place that reads `config.mongo`, creates the driver client, verifies
 * connectivity and closes it. Repositories receive the resulting MongoConnection
 * by dependency injection (bootstrap/container.ts) and never read connection
 * config or construct clients themselves — connection/ping/close live here only.
 */
import { MongoClient, type Db } from "mongodb";
import { config, type AppConfig } from "../config/index.js";
import { createLogger } from "../logger.js";

const log = createLogger("MONGO");

/** Injected Mongo handle: one client/database pair shared by every Mongo adapter. */
export interface MongoConnection {
  client: MongoClient;
  db: Db;
  close(): Promise<void>;
}

/**
 * Connects to MongoDB and pings the server.
 *
 * Returns null when the URI is unset or the server is unreachable; a half-open
 * client is always closed before returning null so the composition root can
 * degrade to the in-memory implementations without leaking sockets.
 */
export async function connectMongo(cfg: AppConfig["mongo"] = config.mongo): Promise<MongoConnection | null> {
  if (!cfg.uri) return null;
  const client = new MongoClient(cfg.uri, {
    serverSelectionTimeoutMS: cfg.timeoutMs,
    connectTimeoutMS: cfg.timeoutMs,
  });
  try {
    await client.connect();
    await client.db("admin").command({ ping: 1 });
    const db = client.db(cfg.database);
    log.info(`[MONGO] connected db=${cfg.database}`);
    return {
      client,
      db,
      close: async () => {
        await client.close();
      },
    };
  } catch (err) {
    log.warn(`[MONGO] connect failed: ${err instanceof Error ? err.message : err}`);
    await client.close().catch(() => undefined);
    return null;
  }
}
