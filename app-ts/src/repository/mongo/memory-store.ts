import { type Collection } from "mongodb";
import { randomUUID } from "node:crypto";
import { createLogger } from "../../logger.js";
import type { MongoConnection } from "../../infra/mongo.js";
import { scoreMemoryText, type MemoryEntry, type MemoryRepository } from "../memory-store.js";

const log = createLogger("MONGO");

/** Own database (mind_base_ts) — same collection name as the retired Python memory store. */
const COLLECTION = "memory_entries";

/**
 * Retrieval scans the uid's most recent N entries and scores them in the
 * application layer with the shared scorer (scoreMemoryText) instead of a Mongo
 * text index: relevance semantics stay identical to MemoryMemoryStore, and CJK
 * 2-gram matching works without a language-specific index. The bounded scan keeps
 * one turn's lookup O(scan) rather than O(all memories).
 */
const SEARCH_SCAN_LIMIT = 500;

interface MemoryDoc {
  _id: string;
  uid: string;
  content: string;
  tags?: string[];
  createdAt: number;
}

function toEntry(doc: MemoryDoc): MemoryEntry {
  return {
    id: doc._id,
    uid: doc.uid,
    content: doc.content,
    tags: doc.tags ?? [],
    createdAt: doc.createdAt,
  };
}

/**
 * MongoDB implementation of long-term memory (durable across restarts).
 * Contract + scoring are unchanged from the memory implementation; the
 * composition root injects the Mongo connection and falls back to memory when
 * that connection is unavailable.
 */
export class MongoMemoryStore implements MemoryRepository {
  private constructor(private readonly coll: Collection<MemoryDoc>) {}

  /**
   * Binds the injected Mongo connection and creates the memory index.
   */
  static async connect(conn: MongoConnection): Promise<MongoMemoryStore> {
    const coll = conn.db.collection<MemoryDoc>(COLLECTION);
    try {
      await coll.createIndex({ uid: 1, createdAt: -1 });
    } catch (err) {
      log.warn(`[MONGO] memory store index creation failed (queries stay correct): ${err instanceof Error ? err.message : err}`);
    }
    return new MongoMemoryStore(coll);
  }

  async add(uid: string, content: string, tags: string[] = []): Promise<MemoryEntry> {
    const entry: MemoryEntry = {
      id: randomUUID(),
      uid,
      content: content.trim(),
      tags,
      createdAt: Date.now(),
    };
    await this.coll.insertOne({
      _id: entry.id,
      uid: entry.uid,
      content: entry.content,
      tags: entry.tags,
      createdAt: entry.createdAt,
    });
    return entry;
  }

  async search(uid: string, query: string, limit = 5): Promise<MemoryEntry[]> {
    const docs = await this.coll
      .find({ uid }, { sort: { createdAt: -1 }, limit: SEARCH_SCAN_LIMIT })
      .toArray();
    const scored = docs
      .map((doc) => ({
        entry: toEntry(doc),
        score: scoreMemoryText(`${doc.content} ${(doc.tags ?? []).join(" ")}`, query),
      }))
      .filter((x) => x.score > 0);
    // tie-break oldest-first so equal-score ordering matches the memory implementation
    scored.sort((a, b) => b.score - a.score || a.entry.createdAt - b.entry.createdAt);
    return scored.slice(0, limit).map((x) => x.entry);
  }

  async list(uid: string, limit = 20): Promise<MemoryEntry[]> {
    const docs = await this.coll.find({ uid }, { sort: { createdAt: -1 }, limit }).toArray();
    return docs.map(toEntry);
  }
}
