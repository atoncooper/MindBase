import { type Collection } from "mongodb";
import { randomUUID } from "node:crypto";
import { createLogger } from "../../logger.js";
import type { MongoConnection } from "../../infra/mongo.js";
import type {
  SessionSummaryDoc,
  SessionSummaryInsert,
  SessionSummaryRepository,
} from "../session-summaries.js";

const log = createLogger("MONGO");

/** Collection name kept identical to Python's (different database mind_base_ts). */
const COLLECTION = "session_summaries";

interface SummaryDoc {
  _id: string;
  chatSessionId: string;
  uid: string;
  content: string;
  messageCount: number;
  firstMessageAt: number | null;
  lastMessageAt: number | null;
  createdAt: number;
}

function toDoc(d: SummaryDoc): SessionSummaryDoc {
  return {
    summaryId: d._id,
    chatSessionId: d.chatSessionId,
    uid: d.uid,
    content: d.content,
    messageCount: d.messageCount,
    firstMessageAt: d.firstMessageAt,
    lastMessageAt: d.lastMessageAt,
    createdAt: d.createdAt,
  };
}

/** MongoDB implementation (injected Mongo connection; memory fallback is chosen by the composition root). */
export class MongoSessionSummaryStore implements SessionSummaryRepository {
  private constructor(private readonly coll: Collection<SummaryDoc>) {}

  /**
   * Binds the injected Mongo connection and creates the summary index.
   */
  static async connect(conn: MongoConnection): Promise<MongoSessionSummaryStore> {
    const coll = conn.db.collection<SummaryDoc>(COLLECTION);
    try {
      await coll.createIndex({ chatSessionId: 1, uid: 1, createdAt: -1 });
    } catch (err) {
      log.warn("[MONGO] session-summaries index creation failed (queries stay correct): " + (err instanceof Error ? err.message : String(err)));
    }
    return new MongoSessionSummaryStore(coll);
  }

  async insert(input: SessionSummaryInsert): Promise<SessionSummaryDoc> {
    const doc: SummaryDoc = { _id: randomUUID(), createdAt: Date.now(), ...input };
    await this.coll.insertOne(doc);
    log.info(
      "[MONGO_SUMMARY] inserted summary_id=" + doc._id +
        " session=" + input.chatSessionId.slice(0, 8) + " messages=" + input.messageCount,
    );
    return toDoc(doc);
  }

  async latest(chatSessionId: string, uid: string): Promise<SessionSummaryDoc | undefined> {
    const doc = await this.coll.findOne({ chatSessionId, uid }, { sort: { createdAt: -1 } });
    return doc ? toDoc(doc) : undefined;
  }

  async deleteBySession(chatSessionId: string): Promise<number> {
    const res = await this.coll.deleteMany({ chatSessionId });
    return res.deletedCount;
  }
}
