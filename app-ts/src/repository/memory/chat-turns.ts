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

/** In-process implementation for tests and MongoDB-unreachable boots. */
export class MemoryChatTurnRepository implements ChatTurnRepository {
  private readonly turns = new Map<string, ChatTurn>();

  async create(turn: ChatTurn): Promise<ChatTurn> {
    this.turns.set(turn.id, { ...turn });
    return { ...turn };
  }

  async get(turnId: string): Promise<ChatTurn | undefined> {
    const turn = this.turns.get(turnId);
    return turn ? { ...turn } : undefined;
  }

  async getForUid(turnId: string, uid: string): Promise<ChatTurn | undefined> {
    const turn = this.turns.get(turnId);
    return turn && turn.uid === uid ? { ...turn } : undefined;
  }

  async update(turnId: string, patch: ChatTurnPatch): Promise<ChatTurn | undefined> {
    const current = this.turns.get(turnId);
    if (!current) return undefined;
    // Same patch semantics as the Mongo adapter (shared splitter): undefined =
    // unchanged, null = clear, otherwise overwrite. The opaque checkpoint value
    // is stored verbatim (JSON safety is the caller's contract).
    const { set, unset } = splitChatTurnPatch(patch);
    const next: ChatTurn = { ...current, ...(set as Partial<ChatTurn>), updatedAt: Date.now() };
    for (const key of unset) delete (next as unknown as Record<string, unknown>)[key];
    this.turns.set(turnId, next);
    return { ...next };
  }

  async nextSeq(turnId: string): Promise<number> {
    const current = this.turns.get(turnId);
    if (!current) throw new Error("turn not found: " + turnId);
    current.seq += 1;
    current.updatedAt = Date.now();
    return current.seq;
  }

  async findActiveBySession(sessionId: string): Promise<ChatTurn | undefined> {
    const active = [...this.turns.values()]
      .filter((t) => t.sessionId === sessionId && (t.status === "queued" || t.status === "running"))
      .sort((a, b) => b.createdAt - a.createdAt);
    return active[0] ? { ...active[0] } : undefined;
  }

  async listStale(cutoffMs: number, limit: number): Promise<ChatTurn[]> {
    return [...this.turns.values()]
      .filter(
        (t) =>
          (t.status === "queued" || t.status === "running") &&
          (t.startedAt ?? t.createdAt) < cutoffMs,
      )
      .sort((a, b) => a.createdAt - b.createdAt)
      .slice(0, limit)
      .map((t) => ({ ...t }));
  }
}

export class MemoryChatTurnEventRepository implements ChatTurnEventRepository {
  private readonly events = new Map<string, ChatTurnEvent[]>();

  async append(turnId: string, seq: number, frame: ChatTurnEvent["frame"]): Promise<void> {
    const list = this.events.get(turnId) ?? [];
    // Keep the log ordered and idempotent on (turnId, seq).
    if (list.some((e) => e.seq === seq)) return;
    list.push({ turnId, seq, frame, createdAt: Date.now() });
    list.sort((a, b) => a.seq - b.seq);
    this.events.set(turnId, list);
  }

  async listAfter(turnId: string, afterSeq: number, limit: number, maxSeq?: number): Promise<ChatTurnEvent[]> {
    const list = this.events.get(turnId) ?? [];
    return list
      .filter((e) => e.seq > afterSeq && (maxSeq === undefined || e.seq <= maxSeq))
      .slice(0, limit)
      .map((e) => ({ ...e }));
  }

  async deleteByTurn(turnId: string): Promise<void> {
    this.events.delete(turnId);
  }
}

export class MemoryChatTurnNotificationRepository implements ChatTurnNotificationRepository {
  private readonly items = new Map<string, ChatTurnNotification>();

  async create(notification: ChatTurnNotification): Promise<ChatTurnNotification> {
    this.items.set(notification.id, { ...notification });
    return { ...notification };
  }

  async list(uid: string, options: { unreadOnly?: boolean; limit: number }): Promise<ChatTurnNotification[]> {
    return [...this.items.values()]
      .filter((n) => n.uid === uid && (!options.unreadOnly || !n.read))
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, options.limit)
      .map((n) => ({ ...n }));
  }

  async markRead(uid: string, ids: string[] | "all"): Promise<number> {
    let changed = 0;
    for (const item of this.items.values()) {
      if (item.uid !== uid || item.read) continue;
      if (ids === "all" || ids.includes(item.id)) {
        item.read = true;
        changed += 1;
      }
    }
    return changed;
  }

  async deleteByTurn(turnId: string): Promise<void> {
    for (const [id, item] of this.items) if (item.turnId === turnId) this.items.delete(id);
  }
}
