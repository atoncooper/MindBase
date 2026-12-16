import { describe, it, beforeAll, afterAll, expect } from "vitest";
import { randomUUID } from "node:crypto";
import type { MongoAgentContextStore } from "../../src/repository/mongo/agent-context.js";
import type { MongoChatStore } from "../../src/repository/mongo/chat-store.js";
import type { MongoConnection } from "../../src/infra/mongo.js";

/**
 * Closed-loop Mongo agent-context test: runs when local MongoDB is reachable,
 * otherwise skips (same pattern as mongo-chat-store.test.ts). Uses the test DB.
 */
process.env.MONGO__URI ||= "mongodb://127.0.0.1:27017";
process.env.MONGO__DB ||= "mind_base_ts_test";

let contexts: MongoAgentContextStore | null = null;
let sessions: MongoChatStore | null = null;
let conn: MongoConnection | null = null;

beforeAll(async () => {
  const { connectMongo } = await import("../../src/infra/mongo.js");
  const { MongoAgentContextStore: ContextCls } = await import("../../src/repository/mongo/agent-context.js");
  const { MongoChatStore: ChatCls } = await import("../../src/repository/mongo/chat-store.js");
  conn = await connectMongo();
  if (conn) {
    contexts = await ContextCls.connect(conn);
    sessions = await ChatCls.connect(conn);
  }
}, 15_000);

afterAll(async () => {
  await conn?.close();
});

async function appendPair(store: MongoAgentContextStore, sessionId: string, agentName: string, from: number, historyVersion?: number) {
  for (let i = from; i < from + 2; i += 1) {
    const options = historyVersion !== undefined ? { historyVersion } : undefined;
    await store.append(sessionId, agentName, { role: "user", content: `任务 ${i}`, createdAt: i }, options);
    await store.append(sessionId, agentName, { role: "assistant", content: `结果 ${i}`, createdAt: i }, options);
  }
}

describe("MongoAgentContextStore cursor compression", () => {
  it("assigns monotonic seq, commits summary+cursor atomically, and keeps concurrent appends", async (ctx) => {
    if (!contexts || !sessions) return ctx.skip();
    const sessionId = `agent-s-${randomUUID()}`;
    const agentName = "note";
    await sessions.getOrCreate(sessionId, 1);
    const version = await sessions.bumpHistoryVersion(sessionId);
    const store = contexts;

    const first = await store.append(sessionId, agentName, { role: "user", content: "任务 0", createdAt: 0 }, { historyVersion: version });
    expect(first.seq).toBe(1);
    await appendPair(store, sessionId, agentName, 1, version);
    await appendPair(store, sessionId, agentName, 3, version);
    await appendPair(store, sessionId, agentName, 5, version);
    await appendPair(store, sessionId, agentName, 7, version); // 17 entries total (seq 1..17)

    // The commit prunes only entries covered by the cursor and keeps every
    // newer entry (including those appended around the compression window).
    const committed = await store.commitCompression(sessionId, agentName, {
      summary: {
        summary: "S1",
        summarizedCount: 4,
        summarizedSeq: 4,
        historyVersion: version,
        sessionId,
        agentName,
        updatedAt: 100,
      },
      expectedCursor: 0,
      expectedHistoryVersion: version,
    });
    expect(committed).toBe(true);
    expect((await store.listEntries(sessionId, agentName, 0, 100)).map((e) => e.seq)).toEqual([
      5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17,
    ]);
    const summary = await store.getSummary(sessionId, agentName);
    expect(summary).toMatchObject({
      summary: "S1",
      summarizedCount: 4,
      summarizedSeq: 4,
      historyVersion: version,
      sessionId,
      agentName,
    });

    // Stale cursor or stale history version must not overwrite the committed summary.
    const staleCursor = await store.commitCompression(sessionId, agentName, {
      summary: { summary: "STALE", summarizedCount: 8, summarizedSeq: 8, updatedAt: 200 },
      expectedCursor: 0,
      expectedHistoryVersion: version,
    });
    expect(staleCursor).toBe(false);
    const staleVersion = await store.commitCompression(sessionId, agentName, {
      summary: { summary: "STALE", summarizedCount: 8, summarizedSeq: 8, updatedAt: 200 },
      expectedCursor: 4,
      expectedHistoryVersion: version + 99,
    });
    expect(staleVersion).toBe(false);
    expect((await store.getSummary(sessionId, agentName))?.summary).toBe("S1");

    // A second valid round advances the cursor to seq 8 and prunes 5..8.
    const second = await store.commitCompression(sessionId, agentName, {
      summary: {
        summary: "S2",
        summarizedCount: 8,
        summarizedSeq: 8,
        historyVersion: version,
        sessionId,
        agentName,
        updatedAt: 300,
      },
      expectedCursor: 4,
      expectedHistoryVersion: version,
    });
    expect(second).toBe(true);
    expect((await store.listEntries(sessionId, agentName, 0, 100)).map((e) => e.seq)).toEqual([
      9, 10, 11, 12, 13, 14, 15, 16, 17,
    ]);
    expect((await store.getSummary(sessionId, agentName))?.summarizedSeq).toBe(8);

    await store.clear(sessionId);
    await sessions.delete(sessionId, 1);
  });

  it("rejects stale commits after clear and preserves new-version entries", async (ctx) => {
    if (!contexts || !sessions) return ctx.skip();
    const sessionId = `agent-s-${randomUUID()}`;
    const agentName = "code";
    await sessions.getOrCreate(sessionId, 1);
    const version = await sessions.bumpHistoryVersion(sessionId);
    const store = contexts;
    await appendPair(store, sessionId, agentName, 0, version);
    await appendPair(store, sessionId, agentName, 2, version);
    await appendPair(store, sessionId, agentName, 4, version);

    await store.clear(sessionId);
    const stale = await store.commitCompression(sessionId, agentName, {
      summary: { summary: "S", summarizedCount: 4, summarizedSeq: 4, updatedAt: 1 },
      expectedCursor: 0,
      expectedHistoryVersion: version,
    });
    expect(stale).toBe(false);
    expect(await store.getSummary(sessionId, agentName)).toBeUndefined();

    const nextVersion = await sessions.bumpHistoryVersion(sessionId);
    await store.append(sessionId, agentName, { role: "user", content: "新任务", createdAt: 9 }, { historyVersion: nextVersion });
    expect(await store.listEntries(sessionId, agentName, 0, 10)).toHaveLength(1);
    const oldVersionCommit = await store.commitCompression(sessionId, agentName, {
      summary: { summary: "S", summarizedCount: 1, summarizedSeq: 1, updatedAt: 1 },
      expectedCursor: 0,
      expectedHistoryVersion: version,
    });
    expect(oldVersionCommit).toBe(false);

    await store.clear(sessionId);
    await sessions.delete(sessionId, 1);
  });
});
