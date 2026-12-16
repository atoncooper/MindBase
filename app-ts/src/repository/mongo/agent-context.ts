import { type Collection } from "mongodb";
import { createLogger } from "../../logger.js";
import type { MongoConnection } from "../../infra/mongo.js";
import type {
  AgentContextAppendOptions,
  AgentContextCompressionInput,
  AgentContextEntry,
  AgentContextRepository,
  AgentContextSummary,
} from "../agent-context.js";

const log = createLogger("MONGO");

interface AgentContextDoc {
  _id: string; // `${sessionId}:${agentName}`
  sessionId: string;
  agentName: string;
  entries: AgentContextEntry[];
  /** next sequence number to hand out (monotonic, never reused after prune) */
  nextSeq?: number;
  /** message-history version the entries belong to */
  historyVersion?: number;
  /** flat summary fields kept for compatibility with existing documents */
  summary?: string;
  summarizedCount?: number;
  summarizedSeq?: number;
  summaryUpdatedAt?: number;
  summaryHistoryVersion?: number;
  summarySessionId?: string;
  summaryAgentName?: string;
}

function normalizeEntries(entries: AgentContextEntry[] | undefined): {
  entries: AgentContextEntry[];
  maxSeq: number;
} {
  let maxSeq = 0;
  const out = (entries ?? []).map((entry) => {
    if (typeof entry.seq === "number") {
      maxSeq = Math.max(maxSeq, entry.seq);
      return entry;
    }
    maxSeq += 1;
    return { ...entry, seq: maxSeq };
  });
  return { entries: out, maxSeq };
}

/** MongoDB implementation (collection agent_contexts, db mind_base_ts). */
export class MongoAgentContextStore implements AgentContextRepository {
  private constructor(private readonly collection: Collection<AgentContextDoc>) {}

  /**
   * Binds the injected Mongo connection and creates the collection index.
   */
  static async connect(conn: MongoConnection): Promise<MongoAgentContextStore> {
    const collection = conn.db.collection<AgentContextDoc>("agent_contexts");
    try {
      await collection.createIndex({ sessionId: 1, agentName: 1 });
    } catch (err) {
      log.warn(`[MONGO] agent_contexts index creation failed (queries stay correct): ${err instanceof Error ? err.message : err}`);
    }
    return new MongoAgentContextStore(collection);
  }

  /** read-only variant: never creates the doc (clear() must not count read-created empties) */
  private async peek(sessionId: string, agentName: string): Promise<AgentContextDoc | null> {
    return this.collection.findOne({ _id: `${sessionId}:${agentName}` });
  }

  /**
   * Legacy documents created before monotonic sequence numbers are upgraded in
   * place before a write so cursor pruning stays exact.
   */
  private async normalizeForWrite(sessionId: string, agentName: string): Promise<void> {
    const id = `${sessionId}:${agentName}`;
    const doc = await this.peek(sessionId, agentName);
    if (!doc) return;
    const legacy = (doc.entries ?? []).some((entry) => typeof entry.seq !== "number");
    const { entries, maxSeq } = normalizeEntries(doc.entries);
    const nextSeq = doc.nextSeq ?? 0;
    const expectedNext = Math.max(nextSeq, maxSeq);
    if (legacy || expectedNext !== nextSeq) {
      await this.collection.updateOne(
        { _id: id },
        { $set: { entries, nextSeq: expectedNext } },
      );
    }
  }

  async append(
    sessionId: string,
    agentName: string,
    entry: AgentContextEntry,
    options?: AgentContextAppendOptions,
  ): Promise<AgentContextEntry> {
    const id = `${sessionId}:${agentName}`;
    await this.normalizeForWrite(sessionId, agentName);
    let allocated: AgentContextDoc | null;
    try {
      allocated = await this.collection.findOneAndUpdate(
        { _id: id },
        {
          $inc: { nextSeq: 1 },
          $setOnInsert: { sessionId, agentName, entries: [] },
        },
        { upsert: true, returnDocument: "after" },
      );
    } catch (err) {
      // Two first appends racing on an absent bucket: one upsert wins, the
      // other retries against the now-existing document.
      if ((err as { code?: number }).code !== 11000) throw err;
      allocated = await this.collection.findOneAndUpdate(
        { _id: id },
        { $inc: { nextSeq: 1 } },
        { returnDocument: "after" },
      );
    }
    const seq = allocated?.nextSeq ?? 1;
    const stored: AgentContextEntry = { ...entry, seq };
    await this.collection.updateOne(
      { _id: id },
      {
        $push: { entries: stored },
        ...(options?.historyVersion !== undefined
          ? { $set: { historyVersion: options.historyVersion } }
          : {}),
      },
    );
    return stored;
  }

  async recent(sessionId: string, agentName: string, limit: number): Promise<AgentContextEntry[]> {
    const doc = await this.peek(sessionId, agentName);
    return normalizeEntries(doc?.entries).entries.slice(-limit);
  }

  async countEntries(sessionId: string, agentName: string): Promise<number> {
    const doc = await this.peek(sessionId, agentName);
    return doc?.entries?.length ?? 0;
  }

  async listEntries(sessionId: string, agentName: string, skip: number, limit: number): Promise<AgentContextEntry[]> {
    const doc = await this.peek(sessionId, agentName);
    return normalizeEntries(doc?.entries).entries.slice(skip, skip + limit);
  }

  async getSummary(sessionId: string, agentName: string): Promise<AgentContextSummary | undefined> {
    const doc = await this.peek(sessionId, agentName);
    if (!doc?.summary) return undefined;
    return {
      summary: doc.summary,
      summarizedCount: doc.summarizedCount ?? 0,
      ...(doc.summarizedSeq !== undefined ? { summarizedSeq: doc.summarizedSeq } : {}),
      ...(doc.summaryHistoryVersion !== undefined ? { historyVersion: doc.summaryHistoryVersion } : {}),
      ...(doc.summarySessionId ? { sessionId: doc.summarySessionId } : {}),
      ...(doc.summaryAgentName ? { agentName: doc.summaryAgentName } : {}),
      updatedAt: doc.summaryUpdatedAt ?? 0,
    };
  }

  async saveSummary(sessionId: string, agentName: string, summary: AgentContextSummary): Promise<void> {
    const id = `${sessionId}:${agentName}`;
    await this.collection.updateOne(
      { _id: id },
      {
        $set: {
          summary: summary.summary,
          summarizedCount: summary.summarizedCount,
          summaryUpdatedAt: summary.updatedAt,
          ...(summary.summarizedSeq !== undefined ? { summarizedSeq: summary.summarizedSeq } : {}),
          ...(summary.historyVersion !== undefined ? { summaryHistoryVersion: summary.historyVersion } : {}),
          ...(summary.sessionId !== undefined ? { summarySessionId: summary.sessionId } : {}),
          ...(summary.agentName !== undefined ? { summaryAgentName: summary.agentName } : {}),
        },
        $setOnInsert: { sessionId, agentName, entries: [] },
      },
      { upsert: true },
    );
  }

  async commitCompression(
    sessionId: string,
    agentName: string,
    input: AgentContextCompressionInput,
  ): Promise<boolean> {
    const id = `${sessionId}:${agentName}`;
    const doc = await this.peek(sessionId, agentName);
    if (!doc) return false;
    await this.normalizeForWrite(sessionId, agentName);
    const expectedCursor = input.expectedCursor ?? 0;
    const cursorFilter: Record<string, unknown>[] = [{ summarizedSeq: expectedCursor }];
    if (expectedCursor === 0) cursorFilter.push({ summarizedSeq: { $exists: false } });
    const conditions: Record<string, unknown>[] = [{ $or: cursorFilter }];
    if (input.expectedHistoryVersion !== undefined) {
      const versionFilter: Record<string, unknown>[] = [{ historyVersion: input.expectedHistoryVersion }];
      if (input.expectedHistoryVersion === 0) versionFilter.push({ historyVersion: { $exists: false } });
      conditions.push({ $or: versionFilter });
    }
    const summary = input.summary;
    const cursor = summary.summarizedSeq ?? 0;
    const set: Record<string, unknown> = {
      summary: summary.summary,
      summarizedCount: summary.summarizedCount,
      summarizedSeq: cursor,
      summaryUpdatedAt: summary.updatedAt,
      summarySessionId: summary.sessionId ?? sessionId,
      summaryAgentName: summary.agentName ?? agentName,
    };
    if (summary.historyVersion !== undefined) set.summaryHistoryVersion = summary.historyVersion;
    if (input.expectedHistoryVersion !== undefined) set.historyVersion = input.expectedHistoryVersion;
    const res = await this.collection.updateOne(
      { _id: id, $and: conditions },
      { $set: set, $pull: { entries: { seq: { $lte: cursor } } } },
    );
    return res.matchedCount > 0;
  }

  async trim(sessionId: string, agentName: string, keepLast: number): Promise<void> {
    await this.collection.updateOne(
      { _id: `${sessionId}:${agentName}` },
      [{ $set: { entries: { $slice: [{ $ifNull: ["$entries", []] }, -Math.max(0, keepLast)] } } }],
    );
  }

  async clear(sessionId: string, agentName?: string): Promise<number> {
    const filter = agentName ? { sessionId, agentName } : { sessionId };
    const res = await this.collection.deleteMany(filter);
    return res.deletedCount;
  }
}
