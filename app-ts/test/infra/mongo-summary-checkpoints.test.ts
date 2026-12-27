import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import type { MongoConnection } from "../../src/infra/mongo.js";
import type { MongoChatStore } from "../../src/repository/mongo/chat-store.js";

process.env.MONGO__URI ||= "mongodb://127.0.0.1:27017";
process.env.MONGO__DB ||= "mind_base_ts_test";
let connection: MongoConnection | null = null;
let store: MongoChatStore | null = null;

beforeAll(async () => {
  const { connectMongo } = await import("../../src/infra/mongo.js");
  const { MongoChatStore } = await import("../../src/repository/mongo/chat-store.js");
  connection = await connectMongo();
  if (connection) store = await MongoChatStore.connect(connection);
}, 15_000);
afterAll(async () => { await connection?.close(); });

describe("Mongo summary checkpoints", () => {
  it("commits one concurrent snapshot, paginates and clears its old branch", async (ctx) => {
    if (!store || !connection) return ctx.skip();
    const sessionId = `summary-checkpoints-${randomUUID()}`;
    await store.getOrCreate(sessionId, "owner");
    try {
      const first = { summary: "first", summarizedCount: 4, updatedAt: 1 };
      const result = await Promise.all([
        store.saveSummaryIfVersion(sessionId, first, 0, 0),
        store.saveSummaryIfVersion(sessionId, { ...first, summary: "competitor" }, 0, 0),
      ]);
      expect(result.filter(Boolean)).toHaveLength(1);
      expect(await store.saveSummaryIfVersion(sessionId, { summary: "second", summarizedCount: 8, updatedAt: 2 }, 0, 4)).toBe(true);
      const rows = await store.listSummaryCheckpoints(sessionId, 10);
      expect(rows).toHaveLength(2);
      expect(rows[0].summary).toBe("second");
      expect((await store.listSummaryCheckpoints(sessionId, 10, rows[0].id))[0].id).toBe(rows[1].id);
      await store.clearSummary(sessionId);
      expect(await store.listSummaryCheckpoints(sessionId, 10)).toEqual([]);
      expect(await store.saveSummaryIfVersion(sessionId, first, 0, 0)).toBe(false);
      expect(await connection.db.collection("chat_summary_checkpoints").countDocuments({ sessionId })).toBe(0);
    } finally {
      await store.delete(sessionId, "owner");
    }
  });
});
