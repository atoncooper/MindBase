import { type Collection } from "mongodb";
import { createLogger } from "../../logger.js";
import type { MongoConnection } from "../../infra/mongo.js";
import type {
  ChatTurn,
  ChatTurnEvent,
  ChatTurnEventRepository,
  ChatTurnNotification,
  ChatTurnNotificationRepository,
  ChatTurnPatch,
  ChatTurnRepository,
} from "../chat-turns.js";
import { splitChatTurnPatch } from "../chat-turns.js";

const log = createLogger("MONGO");

/** MongoDB adapter: mind_base_ts.chat_turns / chat_turn_events / chat_turn_notifications. */
export class MongoChatTurnRepository implements ChatTurnRepository {
  private constructor(private readonly turns: Collection<ChatTurn>) {}

  /**
   * Binds the injected Mongo connection and creates the turn indexes.
   */
  static async connect(conn: MongoConnection): Promise<MongoChatTurnRepository> {
    const turns = conn.db.collection<ChatTurn>("chat_turns");
    try {
      await Promise.all([
        turns.createIndex({ id: 1 }, { unique: true }),
        turns.createIndex({ sessionId: 1, status: 1, createdAt: -1 }),
        turns.createIndex({ uid: 1, status: 1 }),
        turns.createIndex({ status: 1, startedAt: 1 }),
      ]);
    } catch (err) {
      log.warn("[CHAT_TURNS] Mongo index creation failed (queries stay correct): " + (err instanceof Error ? err.message : String(err)));
    }
    return new MongoChatTurnRepository(turns);
  }

  async create(turn: ChatTurn): Promise<ChatTurn> {
    await this.turns.insertOne({ ...turn });
    return { ...turn };
  }

  async get(turnId: string): Promise<ChatTurn | undefined> {
    return (await this.turns.findOne({ id: turnId })) ?? undefined;
  }

  async getForUid(turnId: string, uid: string): Promise<ChatTurn | undefined> {
    return (await this.turns.findOne({ id: turnId, uid })) ?? undefined;
  }

  async update(turnId: string, patch: ChatTurnPatch): Promise<ChatTurn | undefined> {
    // Shared with the memory adapter: undefined = unchanged, null = clear
    // ($unset), otherwise $set. The opaque checkpoint value is written verbatim
    // (the runner guarantees JSON/BSON-safe payloads; null clears the snapshot).
    const { set, unset } = splitChatTurnPatch(patch);
    const updated = await this.turns.findOneAndUpdate(
      { id: turnId },
      {
        $set: { ...set, updatedAt: Date.now() },
        ...(unset.length > 0 ? { $unset: Object.fromEntries(unset.map((key) => [key, ""])) } : {}),
      },
      { returnDocument: "after" },
    );
    return updated ?? undefined;
  }

  async nextSeq(turnId: string): Promise<number> {
    const updated = await this.turns.findOneAndUpdate(
      { id: turnId },
      { $inc: { seq: 1 }, $set: { updatedAt: Date.now() } },
      { returnDocument: "after" },
    );
    if (!updated) throw new Error("turn not found: " + turnId);
    return updated.seq;
  }

  async findActiveBySession(sessionId: string): Promise<ChatTurn | undefined> {
    return (
      (await this.turns
        .find({ sessionId, status: { $in: ["queued", "running"] } })
        .sort({ createdAt: -1 })
        .limit(1)
        .next()) ?? undefined
    );
  }

  async listStale(cutoffMs: number, limit: number): Promise<ChatTurn[]> {
    return this.turns
      .find({
        status: { $in: ["queued", "running"] },
        $or: [{ startedAt: { $lt: cutoffMs } }, { startedAt: { $exists: false }, createdAt: { $lt: cutoffMs } }],
      } as never)
      .sort({ createdAt: 1 })
      .limit(limit)
      .toArray();
  }
}

export class MongoChatTurnEventRepository implements ChatTurnEventRepository {
  private constructor(
    private readonly events: Collection<ChatTurnEvent & { expiresAt?: Date }>,
    private readonly ttlMs: number,
  ) {}

  /**
   * Binds the injected Mongo connection + creates the event/TTL indexes.
   * Original extra parameter order is preserved: eventTtlHours comes after the
   * injected connection.
   */
  static async connect(conn: MongoConnection, eventTtlHours: number): Promise<MongoChatTurnEventRepository> {
    const events = conn.db.collection<ChatTurnEvent & { expiresAt?: Date }>("chat_turn_events");
    try {
      await Promise.all([
        events.createIndex({ turnId: 1, seq: 1 }, { unique: true }),
        // TTL needs a Date field (numeric createdAt never expires).
        events.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
      ]);
    } catch (err) {
      log.warn("[CHAT_TURNS] Mongo events index creation failed (queries stay correct): " + (err instanceof Error ? err.message : String(err)));
    }
    return new MongoChatTurnEventRepository(events, Math.max(3600, eventTtlHours * 3600) * 1000);
  }

  async append(turnId: string, seq: number, frame: ChatTurnEvent["frame"]): Promise<void> {
    try {
      await this.events.insertOne({
        turnId,
        seq,
        frame,
        createdAt: Date.now(),
        expiresAt: new Date(Date.now() + this.ttlMs),
      } as never);
    } catch (err) {
      // (turnId, seq) unique: a retried append after a crash is a no-op.
      if ((err as { code?: number }).code !== 11000) throw err;
    }
  }

  async listAfter(turnId: string, afterSeq: number, limit: number, maxSeq?: number): Promise<ChatTurnEvent[]> {
    const filter: Record<string, unknown> = { turnId, seq: { $gt: afterSeq } };
    if (maxSeq !== undefined) (filter.seq as Record<string, unknown>).$lte = maxSeq;
    return this.events.find(filter as never).sort({ seq: 1 }).limit(limit).toArray();
  }

  async deleteByTurn(turnId: string): Promise<void> {
    await this.events.deleteMany({ turnId });
  }
}

export class MongoChatTurnNotificationRepository implements ChatTurnNotificationRepository {
  private constructor(
    private readonly items: Collection<ChatTurnNotification & { expiresAt?: Date }>,
    private readonly ttlMs: number,
  ) {}

  /**
   * Binds the injected Mongo connection + creates the notification/TTL indexes.
   * Original extra parameter order is preserved: retentionHours comes after the
   * injected connection.
   */
  static async connect(conn: MongoConnection, retentionHours: number): Promise<MongoChatTurnNotificationRepository> {
    const items = conn.db.collection<ChatTurnNotification & { expiresAt?: Date }>("chat_turn_notifications");
    try {
      await Promise.all([
        items.createIndex({ id: 1 }, { unique: true }),
        items.createIndex({ uid: 1, read: 1, createdAt: -1 }),
        items.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
      ]);
    } catch (err) {
      log.warn("[CHAT_TURNS] Mongo notifications index creation failed (queries stay correct): " + (err instanceof Error ? err.message : String(err)));
    }
    return new MongoChatTurnNotificationRepository(items, Math.max(3600, retentionHours * 3600) * 1000);
  }

  async create(notification: ChatTurnNotification): Promise<ChatTurnNotification> {
    await this.items.insertOne({ ...notification, expiresAt: new Date(Date.now() + this.ttlMs) } as never);
    return { ...notification };
  }

  async list(uid: string, options: { unreadOnly?: boolean; limit: number }): Promise<ChatTurnNotification[]> {
    return this.items
      .find({ uid, ...(options.unreadOnly ? { read: false } : {}) } as never)
      .sort({ createdAt: -1 })
      .limit(options.limit)
      .toArray();
  }

  async markRead(uid: string, ids: string[] | "all"): Promise<number> {
    const filter = ids === "all" ? { uid, read: false } : { uid, read: false, id: { $in: ids } };
    const result = await this.items.updateMany(filter as never, { $set: { read: true } });
    return result.modifiedCount;
  }

  async deleteByTurn(turnId: string): Promise<void> {
    await this.items.deleteMany({ turnId });
  }
}
