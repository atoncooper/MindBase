import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import type { MongoConnection } from "../../src/infra/mongo.js";
import type { MongoAgentContextStore } from "../../src/repository/mongo/agent-context.js";

process.env.MONGO__URI ||= "mongodb://127.0.0.1:27017";
process.env.MONGO__DB ||= "mind_base_ts_test";
let connection: MongoConnection | null = null;
let store: MongoAgentContextStore | null = null;
beforeAll(async () => {
  const { connectMongo } = await import("../../src/infra/mongo.js");
  const { MongoAgentContextStore } = await import("../../src/repository/mongo/agent-context.js");
  connection = await connectMongo();
  if (connection) store = await MongoAgentContextStore.connect(connection);
}, 15_000);
afterAll(async () => { await connection?.close(); });

describe("Mongo agent summary checkpoints", () => {
  it("isolates agents, commits only one concurrent summary and clears the old branch", async (ctx) => {
    if (!store || !connection) return ctx.skip();
    const sessionId = `agent-checkpoints-${randomUUID()}`;
    try {
      for (const name of ["note", "code"]) {
        await store.append(sessionId, name, { role: "user", content: "任务", createdAt: 1 }, { historyVersion: 1 });
        const makeInput = (text: string) => ({ expectedCursor: 0, expectedHistoryVersion: 1, summary: { summary: text, summarizedCount: 1, summarizedSeq: 1, updatedAt: 1 } });
        const results = await Promise.all([store.commitCompression(sessionId, name, makeInput(`${name}-1`)), store.commitCompression(sessionId, name, makeInput(`${name}-2`))]);
        expect(results.filter(Boolean)).toHaveLength(1);
      }
      const note = await store.listSummaryCheckpoints(sessionId, "note", 10);
      const code = await store.listSummaryCheckpoints(sessionId, "code", 10);
      expect(note).toHaveLength(1);
      expect(code).toHaveLength(1);
      expect(note[0].summary).toMatch(/^note-/);
      expect(code[0].summary).toMatch(/^code-/);
      await store.clear(sessionId, "note");
      expect(await store.listSummaryCheckpoints(sessionId, "note", 10)).toEqual([]);
      expect(await store.listSummaryCheckpoints(sessionId, "code", 10)).toHaveLength(1);
      expect(await connection.db.collection("agent_summary_checkpoints").countDocuments({ sessionId, agentName: "note" })).toBe(0);
    } finally {
      await store.clear(sessionId);
    }
  });
});
