/**
 * MikroORM (Mongo) connection lifecycle (plan/1.0.26 InfraDI).
 *
 * Extracted from the former repository/mongo/mikro/orm.ts: config reading, init,
 * connectivity ping and schema/index creation live here. The entity list is
 * injected by the caller (defaults to the academic-evidence pilot entity so the
 * helper stays usable without touching repository internals).
 */
import { MikroORM } from "@mikro-orm/mongodb";
import type { EntitySchema } from "@mikro-orm/core";
import { config, type AppConfig } from "../config/index.js";
import { createLogger } from "../logger.js";
import { AcademicEvidenceRecord } from "../repository/mongo/mikro/entities.js";

const log = createLogger("MONGO");

/** Entities registered when the caller does not pass an explicit list. */
const DEFAULT_ENTITIES: EntitySchema[] = [AcademicEvidenceRecord as EntitySchema];

/**
 * Initialises MikroORM against the configured Mongo database.
 *
 * Returns null when the URI is unset or init/ping/index creation fails; a
 * half-open ORM is always closed before returning null. Standalone Mongo servers
 * cannot provide transactions, so implicitTransactions stays disabled.
 */
export async function connectMikroOrm(
  cfg: AppConfig["mongo"] = config.mongo,
  entities: EntitySchema[] = DEFAULT_ENTITIES,
): Promise<MikroORM | null> {
  if (!cfg.uri) return null;

  let orm: MikroORM | undefined;
  try {
    orm = await MikroORM.init({
      entities,
      clientUrl: cfg.uri,
      dbName: cfg.database,
      implicitTransactions: false,
      // Indexes are created explicitly below so a failed index build is logged
      // here instead of surfacing from the first query.
      ensureIndexes: false,
      driverOptions: {
        serverSelectionTimeoutMS: cfg.timeoutMs,
        connectTimeoutMS: cfg.timeoutMs,
      },
    });
    const client = (orm.em.getConnection() as unknown as { getClient(): { db(name: string): { command(cmd: object): Promise<unknown> } } }).getClient();
    await client.db("admin").command({ ping: 1 });
    await orm.schema.ensureIndexes();
    log.info(`[MONGO] MikroORM ready db=${cfg.database}`);
    return orm;
  } catch (err) {
    log.warn(`[MONGO] MikroORM init failed: ${err instanceof Error ? err.message : err}`);
    await orm?.close(true).catch(() => undefined);
    return null;
  }
}
