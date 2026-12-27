import { type Collection } from "mongodb";
import { randomUUID } from "node:crypto";
import { createLogger } from "../../logger.js";
import type { MongoConnection } from "../../infra/mongo.js";
import type {
  ChatMessage,
  ChatSession,
  ChatSessionRepository,
  ConversationSummary,
  ConversationSummaryCheckpoint,
  MessageRepository,
  StoredChatImage,
} from "../persistence.js";
import { SessionOwnershipError } from "../persistence.js";
import type { Source } from "../../context/types.js";

const log = createLogger("MONGO");

/** Collection names (config values can be injected by the composition root). */
const DEFAULT_SESSIONS_COLLECTION = "chat_sessions";
const DEFAULT_MESSAGES_COLLECTION = "chat_messages";
const SUMMARY_CHECKPOINTS_COLLECTION = "chat_summary_checkpoints";

interface SessionDoc {
  _id: string;
  uid?: string;
  title?: string;
  summary?: string;
  summarizedCount?: number;
  summaryUpdatedAt?: number;
  createdAt: number;
  updatedAt: number;
  lastMessageAt?: number;
  /** Monotonic message-history version; bumped on turn start / destructive history edits. */
  historyVersion?: number;
  /** History version the rolling summary was built against. */
  summaryHistoryVersion?: number;
  summaryCheckpointHead?: string;
  summaryEpoch?: number;
  /** 科研项目绑定（会话级；undef = 普通对话） */
  academicProjectId?: string;
}

interface SummaryCheckpointDoc {
  _id: string;
  sessionId: string;
  parentId?: string;
  summary: string;
  summarizedCount: number;
  updatedAt: number;
  historyVersion: number;
  epoch: number;
}

interface MessageDoc {
  _id: string;
  sessionId: string;
  role: "user" | "assistant";
  content: string;
  images?: string[];
  /** durable attachments (MinIO chat-images/*); display signs these, context hydrates these */
  imageRefs?: StoredChatImage[];
  /** Chunks during streaming (joined into content and cleared at finalize); recoverable after a crash */
  chunks?: string[];
  sources?: Source[];
  /** structured UI artifacts (plot / diagram / quiz / ...) — re-sent on history reload */
  artifacts?: import("../../context/types.js").Artifact[];
  usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number };
  error?: string;
  status: "pending" | "done" | "failed";
  createdAt: number;
}

function toSession(doc: SessionDoc): ChatSession {
  return {
    id: doc._id,
    uid: doc.uid,
    title: doc.title,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
    lastMessageAt: doc.lastMessageAt,
    academicProjectId: doc.academicProjectId,
    historyVersion: doc.historyVersion,
  };
}

function toMessage(doc: MessageDoc): ChatMessage {
  return {
    id: doc._id,
    sessionId: doc.sessionId,
    role: doc.role,
    content: doc.content,
    sources: doc.sources,
    artifacts: doc.artifacts,
    usage: doc.usage,
    error: doc.error,
    images: doc.images,
    imageRefs: doc.imageRefs,
    status: doc.status,
    createdAt: doc.createdAt,
  };
}

/**
 * MongoDB implementation of chat history (database mind_base_ts, isolated from Python/Go backend data).
 * Implements both ChatSessionRepository and MessageRepository.
 *
 * Streaming write strategy: appendChunk only $pushes small chunks into the chunks array (one atomic small write per delta,
 * avoiding the O(n²) of repeatedly rewriting the whole content string and content loss on crash); finalizeTurn joins into content.
 */
export class MongoChatStore implements ChatSessionRepository, MessageRepository {
  private constructor(
    private readonly sessions: Collection<SessionDoc>,
    private readonly messages: Collection<MessageDoc>,
    private readonly checkpoints: Collection<SummaryCheckpointDoc>,
  ) {}

  /** Connect + create indexes; returns null on failure (the caller falls back to the in-memory implementation). */
  /**
   * Binds the injected Mongo connection and creates the indexes (index DDL is
   * best-effort; the connection itself is already verified).
   */
  static async connect(
    conn: MongoConnection,
    sessionsCollection: string = DEFAULT_SESSIONS_COLLECTION,
    messagesCollection: string = DEFAULT_MESSAGES_COLLECTION,
  ): Promise<MongoChatStore> {
    const store = new MongoChatStore(
      conn.db.collection<SessionDoc>(sessionsCollection),
      conn.db.collection<MessageDoc>(messagesCollection),
      conn.db.collection<SummaryCheckpointDoc>(SUMMARY_CHECKPOINTS_COLLECTION),
    );
    try {
      await store.ensureIndexes();
    } catch (err) {
      log.warn(`[MONGO] chat persistence index creation failed (queries stay correct): ${err instanceof Error ? err.message : err}`);
    }
    return store;
  }

  private async ensureIndexes(): Promise<void> {
    await this.sessions.createIndex({ uid: 1, updatedAt: -1 });
    await this.messages.createIndex({ sessionId: 1, createdAt: 1 });
    await this.messages.createIndex({ status: 1, createdAt: 1 }, { sparse: true });
    await this.checkpoints.createIndex({ sessionId: 1 });
  }

  // ---------- ChatSessionRepository ----------

  async getOrCreate(sessionId: string, uid?: string): Promise<ChatSession> {
    const now = Date.now();
    const existing = await this.sessions.findOne({ _id: sessionId });
    if (existing) {
      if (existing.uid !== uid) throw new SessionOwnershipError(sessionId);
      await this.sessions.updateOne({ _id: sessionId }, { $set: { updatedAt: now } });
      return toSession({ ...existing, updatedAt: now });
    }
    const created: SessionDoc = {
      _id: sessionId,
      ...(uid !== undefined ? { uid } : {}),
      createdAt: now,
      updatedAt: now,
      historyVersion: 0,
    };
    try {
      await this.sessions.insertOne(created);
      return toSession(created);
    } catch (err) {
      // Concurrent create on the same id: re-read and enforce ownership.
      if ((err as { code?: number }).code === 11000) {
        const raced = await this.sessions.findOne({ _id: sessionId });
        if (raced && raced.uid === uid) {
          await this.sessions.updateOne({ _id: sessionId }, { $set: { updatedAt: now } });
          return toSession({ ...raced, updatedAt: now });
        }
        throw new SessionOwnershipError(sessionId);
      }
      throw err;
    }
  }

  async touch(sessionId: string): Promise<void> {
    const now = Date.now();
    await this.sessions.updateOne({ _id: sessionId }, { $set: { updatedAt: now, lastMessageAt: now } });
  }

  async rename(sessionId: string, title: string): Promise<void> {
    await this.sessions.updateOne({ _id: sessionId }, { $set: { title, updatedAt: Date.now() } });
  }

  async setAcademicProject(sessionId: string, projectId: string | undefined): Promise<void> {
    const now = Date.now();
    if (projectId === undefined) {
      await this.sessions.updateOne({ _id: sessionId }, { $unset: { academicProjectId: "" }, $set: { updatedAt: now } });
      return;
    }
    await this.sessions.updateOne({ _id: sessionId }, { $set: { academicProjectId: projectId, updatedAt: now } });
  }

  /** Recent user message texts across the user's sessions (research/profiling signals). */
  async recentUserTexts(uid: string, limit: number): Promise<string[]> {
    const sessions = await this.sessions
      .find({ uid }, { sort: { updatedAt: -1 }, limit: 20, projection: { _id: 1 } })
      .toArray();
    if (sessions.length === 0) return [];
    const docs = await this.messages
      .find(
        { sessionId: { $in: sessions.map((s) => s._id) }, role: "user" },
        { sort: { createdAt: -1 }, limit, projection: { content: 1 } },
      )
      .toArray();
    return docs.map((d) => d.content).filter((c): c is string => typeof c === "string" && c.length > 0);
  }

  async list(uid?: string): Promise<ChatSession[]> {
    const filter = uid !== undefined ? { uid } : {};
    const docs = await this.sessions
      .find(filter, { sort: { updatedAt: -1 }, limit: 100 })
      .toArray();
    return docs.map(toSession);
  }

  async get(sessionId: string, uid?: string): Promise<ChatSession | undefined> {
    const doc = await this.sessions.findOne({ _id: sessionId });
    if (!doc) return undefined;
    if (uid !== undefined && doc.uid !== uid) return undefined;
    return toSession(doc);
  }

  async assertOwnedOrAbsent(sessionId: string, uid?: string): Promise<ChatSession | undefined> {
    const doc = await this.sessions.findOne({ _id: sessionId });
    if (!doc) return undefined;
    if (doc.uid !== uid) throw new SessionOwnershipError(sessionId);
    return toSession(doc);
  }

  async delete(sessionId: string, uid?: string): Promise<boolean> {
    const filter: Record<string, unknown> = { _id: sessionId };
    if (uid !== undefined) filter.uid = uid;
    const res = await this.sessions.deleteOne(filter);
    if (res.deletedCount > 0) await this.checkpoints.deleteMany({ sessionId });
    return res.deletedCount > 0;
  }

  async getHistoryVersion(sessionId: string): Promise<number> {
    const doc = await this.sessions.findOne({ _id: sessionId }, { projection: { historyVersion: 1 } });
    return doc?.historyVersion ?? 0;
  }

  async bumpHistoryVersion(sessionId: string): Promise<number> {
    const doc = await this.sessions.findOneAndUpdate(
      { _id: sessionId },
      { $inc: { historyVersion: 1 } },
      { returnDocument: "after", projection: { historyVersion: 1 } },
    );
    return doc?.historyVersion ?? 0;
  }

  async clearSummary(sessionId: string): Promise<void> {
    const before = await this.sessions.findOneAndUpdate(
      { _id: sessionId },
      { $unset: { summary: "", summarizedCount: "", summaryUpdatedAt: "", summaryHistoryVersion: "", summaryCheckpointHead: "" }, $inc: { summaryEpoch: 1, historyVersion: 1 } },
      { returnDocument: "before", projection: { summaryEpoch: 1 } },
    );
    if (before) await this.checkpoints.deleteMany({ sessionId, epoch: before.summaryEpoch ?? 0 });
  }

  async saveSummaryIfVersion(
    sessionId: string,
    summary: ConversationSummary,
    expectedVersion: number,
    expectedSummarizedCount?: number,
  ): Promise<boolean> {
    const current = await this.sessions.findOne({ _id: sessionId }, { projection: { summaryCheckpointHead: 1, summaryEpoch: 1 } });
    if (!current) return false;
    const checkpoint: SummaryCheckpointDoc = {
      _id: randomUUID(), sessionId, ...(current.summaryCheckpointHead ? { parentId: current.summaryCheckpointHead } : {}),
      summary: summary.summary, summarizedCount: summary.summarizedCount, updatedAt: summary.updatedAt, historyVersion: expectedVersion, epoch: current.summaryEpoch ?? 0,
    };
    await this.checkpoints.insertOne(checkpoint);
    const versionFilter: Record<string, unknown>[] = [{ historyVersion: expectedVersion }];
    if (expectedVersion === 0) versionFilter.push({ historyVersion: { $exists: false } });
    const countFilter = expectedSummarizedCount === undefined ? {} : expectedSummarizedCount === 0
      ? { $or: [{ summarizedCount: 0 }, { summarizedCount: { $exists: false } }] }
      : { summarizedCount: expectedSummarizedCount };
    let rejected = false;
    try {
    const res = await this.sessions.updateOne(
      { _id: sessionId, $and: [{ $or: versionFilter }, countFilter, current.summaryCheckpointHead ? { summaryCheckpointHead: current.summaryCheckpointHead } : { summaryCheckpointHead: { $exists: false } }, current.summaryEpoch === undefined ? { summaryEpoch: { $exists: false } } : { summaryEpoch: current.summaryEpoch }] },
      {
        $set: {
          summary: summary.summary,
          summarizedCount: summary.summarizedCount,
          summaryUpdatedAt: summary.updatedAt,
          summaryHistoryVersion: expectedVersion,
          summaryCheckpointHead: checkpoint._id,
        },
      },
    );
    rejected = res.matchedCount === 0;
    return !rejected;
    } finally {
      // A network error can hide a successful update. Only delete a staged
      // record after the server explicitly reports that the CAS did not match.
      if (rejected) await this.checkpoints.deleteOne({ _id: checkpoint._id }).catch(() => undefined);
    }
  }

  async listSummaryCheckpoints(sessionId: string, limit: number, beforeId?: string): Promise<ConversationSummaryCheckpoint[]> {
    const session = await this.sessions.findOne({ _id: sessionId }, { projection: { summaryCheckpointHead: 1, summaryEpoch: 1 } });
    let id = session?.summaryCheckpointHead;
    let pastCursor = !beforeId;
    const result: ConversationSummaryCheckpoint[] = [];
    const max = Math.max(1, Math.min(100, Math.floor(limit) || 1));
    const seen = new Set<string>();
    while (id && !seen.has(id) && result.length < max) {
      seen.add(id);
      const row = await this.checkpoints.findOne({ _id: id, sessionId });
      if (!row) break;
      if (pastCursor) result.push({ id: row._id, ...(row.parentId ? { parentId: row.parentId } : {}), summary: row.summary, summarizedCount: row.summarizedCount, updatedAt: row.updatedAt, historyVersion: row.historyVersion });
      if (id === beforeId) pastCursor = true;
      id = row.parentId;
    }
    const current = await this.sessions.findOne({ _id: sessionId }, { projection: { summaryEpoch: 1 } });
    if (!current || (current.summaryEpoch ?? 0) !== (session?.summaryEpoch ?? 0)) return [];
    return result;
  }

  // ---------- MessageRepository ----------

  async beginTurn(
    sessionId: string,
    userMessage: string,
    images?: string[],
    imageRefs?: StoredChatImage[],
  ): Promise<{ userMsg: ChatMessage; assistantMsg: ChatMessage }> {
    // Strictly increasing timestamps keep user/assistant ordering and the
    // regenerate/truncate ranges deterministic even within one millisecond.
    const latest = await this.messages.findOne(
      { sessionId },
      { sort: { createdAt: -1 }, projection: { createdAt: 1 } },
    );
    const now = Math.max(Date.now(), (latest?.createdAt ?? 0) + 1);
    const userDoc: MessageDoc = {
      _id: randomUUID(),
      sessionId,
      role: "user",
      content: userMessage,
      // durable refs win: the doc keeps only keys, data URLs are never persisted
      ...(imageRefs?.length ? { imageRefs } : {}),
      ...(images?.length ? { images } : {}),
      status: "done",
      createdAt: now,
    };
    const assistantDoc: MessageDoc = {
      _id: randomUUID(),
      sessionId,
      role: "assistant",
      content: "",
      chunks: [],
      status: "pending",
      createdAt: now + 1,
    };
    // Batch-write the two messages of the same turn
    await this.messages.insertMany([userDoc, assistantDoc]);
    await this.touch(sessionId);
    return { userMsg: toMessage(userDoc), assistantMsg: toMessage(assistantDoc) };
  }

  async appendChunk(assistantMsgId: string, delta: string): Promise<void> {
    if (!delta) return;
    await this.messages.updateOne(
      { _id: assistantMsgId },
      { $push: { chunks: delta }, $set: { updatedAt: Date.now() } },
    );
  }

  async resetContent(assistantMsgId: string): Promise<void> {
    await this.messages.updateOne(
      { _id: assistantMsgId },
      { $set: { content: "" }, $unset: { chunks: "" } },
    );
  }

  async finalizeTurn(
    assistantMsgId: string,
    patch: {
      sources?: Source[];
      usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number };
      artifacts?: import("../persistence.js").ChatMessage["artifacts"];
      status: "done" | "failed";
      error?: string;
    },
  ): Promise<void> {
    const doc = await this.messages.findOne({ _id: assistantMsgId });
    if (!doc) return;
    const fullContent = (doc.chunks ?? []).join("") || doc.content;
    await this.messages.updateOne(
      { _id: assistantMsgId },
      {
        $set: {
          content: fullContent,
          status: patch.status,
          ...(patch.sources ? { sources: patch.sources } : {}),
          ...(patch.artifacts && patch.artifacts.length > 0 ? { artifacts: patch.artifacts } : {}),
          ...(patch.usage ? { usage: patch.usage } : {}),
          ...(patch.error ? { error: patch.error } : {}),
        },
        $unset: { chunks: "" },
      },
    );
  }

  async getSummary(sessionId: string): Promise<ConversationSummary | undefined> {
    const doc = await this.sessions.findOne({ _id: sessionId });
    if (!doc?.summary) return undefined;
    return {
      summary: doc.summary,
      summarizedCount: doc.summarizedCount ?? 0,
      updatedAt: doc.summaryUpdatedAt ?? 0,
      ...(doc.summaryHistoryVersion !== undefined ? { historyVersion: doc.summaryHistoryVersion } : {}),
    };
  }

  async saveSummary(sessionId: string, summary: ConversationSummary): Promise<void> {
    await this.sessions.updateOne(
      { _id: sessionId },
      {
        $set: {
          summary: summary.summary,
          summarizedCount: summary.summarizedCount,
          summaryUpdatedAt: summary.updatedAt,
        },
      },
    );
  }

  async countDone(sessionId: string): Promise<number> {
    return this.messages.countDocuments({ sessionId, status: "done" });
  }

  async listDone(sessionId: string, skip: number, limit: number): Promise<ChatMessage[]> {
    const docs = await this.messages
      .find({ sessionId, status: "done" }, { sort: { createdAt: 1 }, skip, limit })
      .toArray();
    return docs.map(toMessage);
  }

  async recentMessages(sessionId: string, limit: number): Promise<ChatMessage[]> {
    // Fetching the last N: read in reverse order, return in order
    const docs = await this.messages
      .find({ sessionId, status: "done" }, { sort: { createdAt: -1 }, limit })
      .toArray();
    return docs.reverse().map(toMessage);
  }

  async recentMessagesBefore(
    sessionId: string,
    anchorMsgId: string,
    limit: number,
  ): Promise<ChatMessage[] | undefined> {
    const anchor = await this.messages.findOne({ _id: anchorMsgId, sessionId }, { projection: { createdAt: 1 } });
    if (!anchor) return undefined;
    const docs = await this.messages
      .find(
        { sessionId, status: "done", createdAt: { $lt: anchor.createdAt } },
        { sort: { createdAt: -1 }, limit },
      )
      .toArray();
    return docs.reverse().map(toMessage);
  }

  async getMessage(messageId: string): Promise<ChatMessage | undefined> {
    const doc = await this.messages.findOne({ _id: messageId });
    return doc ? toMessage(doc) : undefined;
  }

  async listBySession(sessionId: string): Promise<ChatMessage[]> {
    const docs = await this.messages
      .find({ sessionId }, { sort: { createdAt: 1 } })
      .toArray();
    return docs.map(toMessage);
  }

  async listBySessionPage(sessionId: string, skip: number, limit: number): Promise<ChatMessage[]> {
    // DB-level pagination for /chat/history: never load a long session in full.
    const docs = await this.messages
      .find({ sessionId }, { sort: { createdAt: 1 } })
      .skip(Math.max(0, skip))
      .limit(Math.max(0, limit))
      .toArray();
    return docs.map(toMessage);
  }

  async countBySession(sessionId: string): Promise<number> {
    return this.messages.countDocuments({ sessionId });
  }

  async deleteBySession(sessionId: string): Promise<number> {
    const res = await this.messages.deleteMany({ sessionId });
    return res.deletedCount;
  }

  async truncateFrom(sessionId: string, anchorMsgId: string): Promise<number | undefined> {
    const anchor = await this.messages.findOne({ _id: anchorMsgId, sessionId });
    if (!anchor) return undefined;
    const res = await this.messages.deleteMany({ sessionId, createdAt: { $gte: anchor.createdAt } });
    return res.deletedCount;
  }

  async deleteRange(sessionId: string, fromMsgId: string, beforeMsgId: string): Promise<number | undefined> {
    const from = await this.messages.findOne({ _id: fromMsgId, sessionId });
    const before = await this.messages.findOne({ _id: beforeMsgId, sessionId });
    if (!from || !before) return undefined;
    const docs = await this.messages
      .find(
        { sessionId, createdAt: { $gte: from.createdAt, $lt: before.createdAt } },
        { projection: { _id: 1 } },
      )
      .toArray();
    if (docs.length === 0) return 0;
    const ids = docs.map((doc) => doc._id);
    const res = await this.messages.deleteMany({ _id: { $in: ids } });
    return res.deletedCount;
  }

  /** Ops helper: clean up orphaned pending messages (placeholders from cut-off streams, useless after the timeout) */
  async purgeStalePending(olderThanMs: number): Promise<number> {
    const res = await this.messages.deleteMany({
      status: "pending",
      createdAt: { $lt: Date.now() - olderThanMs },
    });
    if (res.deletedCount > 0) {
      log.info(`[MONGO] purged stale pending messages count=${res.deletedCount}`);
    }
    return res.deletedCount;
  }
}
