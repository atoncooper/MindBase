import { describe, expect, it } from "vitest";
import type { Db, MongoClient } from "mongodb";
import { config } from "../../src/config/index.js";
import { connectMongo, type MongoConnection } from "../../src/infra/mongo.js";
import { MongoQuizResumeStore } from "../../src/repository/mongo/quiz-resume.js";
import { MongoSessionSummaryStore } from "../../src/repository/mongo/session-summaries.js";

/**
 * Offline tests for the Mongo infra layer (plan/1.0.26 InfraDI).
 *
 * No network and no mongodb-memory-server: a fake MongoConnection (the injected
 * Db/Collection surface) proves that adapters can be constructed and used from
 * dependency injection, and connectMongo() returns null without connecting when
 * the URI is unset.
 */

type Doc = Record<string, unknown>;

function matches(doc: Doc, filter: Doc): boolean {
  return Object.entries(filter).every(([key, value]) => doc[key] === value);
}

/** Minimal in-memory Collection surface used by the two adapters under test. */
class FakeCollection {
  readonly docs = new Map<unknown, Doc>();

  async createIndex(): Promise<string> {
    return "fake_index";
  }

  async insertOne(doc: Doc): Promise<{ acknowledged: true; insertedId: unknown }> {
    this.docs.set(doc._id, { ...doc });
    return { acknowledged: true, insertedId: doc._id };
  }

  async replaceOne(
    filter: Doc,
    doc: Doc,
  ): Promise<{ acknowledged: true; modifiedCount: number; upsertedCount: number }> {
    const existed = this.docs.has(filter._id);
    this.docs.set(filter._id, { ...doc });
    return { acknowledged: true, modifiedCount: existed ? 1 : 0, upsertedCount: existed ? 0 : 1 };
  }

  async deleteOne(filter: Doc): Promise<{ acknowledged: true; deletedCount: number }> {
    const deleted = this.docs.delete(filter._id);
    return { acknowledged: true, deletedCount: deleted ? 1 : 0 };
  }

  async findOne(filter: Doc, options?: { sort?: Record<string, 1 | -1> }): Promise<Doc | null> {
    const rows = [...this.docs.values()].filter((doc) => matches(doc, filter));
    const sort = options?.sort;
    if (sort) {
      const [field, direction] = Object.entries(sort)[0] ?? [];
      if (field) {
        rows.sort((a, b) => (Number(a[field]) - Number(b[field])) * Number(direction));
      }
    }
    const first = rows[0];
    return first ? { ...first } : null;
  }
}

class FakeDb {
  private readonly collections = new Map<string, FakeCollection>();

  collection(name: string): FakeCollection {
    let col = this.collections.get(name);
    if (!col) {
      col = new FakeCollection();
      this.collections.set(name, col);
    }
    return col;
  }

  /** Test helper: number of collections touched through the injected handle. */
  get size(): number {
    return this.collections.size;
  }
}

function fakeConnection(): { conn: MongoConnection; db: FakeDb; closed: () => number } {
  const db = new FakeDb();
  let closeCalls = 0;
  const conn: MongoConnection = {
    client: {} as unknown as MongoClient,
    db: db as unknown as Db,
    close: async () => {
      closeCalls += 1;
    },
  };
  return { conn, db, closed: () => closeCalls };
}

describe("infra/mongo", () => {
  it("connectMongo returns null without connecting when the URI is empty", async () => {
    const conn = await connectMongo({ ...config.mongo, uri: "" });
    expect(conn).toBeNull();
  });

  it("injects a fake MongoConnection into MongoQuizResumeStore", async () => {
    const { conn, db } = fakeConnection();
    const store = await MongoQuizResumeStore.connect(conn);
    expect(db.size).toBe(1); // quiz_resume_plans

    await store.save({
      quizUuid: "quiz-1",
      uid: "u-1",
      mode: "free",
      topic: "代数",
      questionCount: 5,
      distribution: { single: 5 },
      difficulty: "medium",
      createdAt: 1,
    });

    expect(await store.get("u-1", "quiz-1")).toMatchObject({
      quizUuid: "quiz-1",
      uid: "u-1",
      topic: "代数",
      questionCount: 5,
    });
    // Scoped by uid: a foreign user cannot read the plan.
    expect(await store.get("u-2", "quiz-1")).toBeNull();

    await store.remove("u-1", "quiz-1");
    expect(await store.get("u-1", "quiz-1")).toBeNull();
  });

  it("injects a fake MongoConnection into MongoSessionSummaryStore (latest wins)", async () => {
    const { conn, db } = fakeConnection();
    const store = await MongoSessionSummaryStore.connect(conn);
    expect(db.size).toBe(1);

    const insert = (content: string) => ({
      chatSessionId: "s-1",
      uid: "u-1",
      content,
      messageCount: 2,
      firstMessageAt: 10,
      lastMessageAt: 20,
    });
    await store.insert(insert("first"));
    // createdAt is assigned by the adapter (Date.now()); wait a tick so the
    // "latest" ordering is observable.
    await new Promise((resolve) => setTimeout(resolve, 5));
    await store.insert(insert("second"));

    const latest = await store.latest("s-1", "u-1");
    expect(latest?.content).toBe("second");
    expect(latest?.summaryId).toBeTruthy();
    expect(await store.latest("s-1", "u-2")).toBeUndefined();
  });

  it("close is owned by the injected connection handle", async () => {
    const { conn, closed } = fakeConnection();
    expect(closed()).toBe(0);
    await conn.close();
    expect(closed()).toBe(1);
  });
});
