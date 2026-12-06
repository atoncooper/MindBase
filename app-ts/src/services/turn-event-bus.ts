import type { Redis } from "ioredis";
import type { RedisConnectionPair } from "../infra/redis.js";
import type { ChatTurnEvent } from "../repository/chat-turns.js";
import type { SseFrame } from "../transport/sse.js";
import { createLogger } from "../logger.js";

const log = createLogger("TURN_BUS");

/**
 * Cross-instance live fan-out for durable turn events (Redis Stream).
 * Mongo chat_turn_events is the replay source of truth; the stream only shortens
 * live fan-out latency so an SSE attachment on instance B sees frames produced
 * by instance A immediately instead of polling Mongo. Missing/trimmed entries
 * are recovered by the Mongo replay path, so the stream is an optimization only.
 *
 * The command/reader pair is created by the composition root (infra/redis
 * connectRedisPair) and injected; this class never builds its own connections.
 */
export class TurnEventBus {
  private readonly command: Redis;
  private readonly reader: Redis;
  private readonly connection: RedisConnectionPair;
  private closed = false;

  constructor(connection: RedisConnectionPair) {
    this.connection = connection;
    this.command = connection.command;
    this.reader = connection.reader;
  }

  private key(turnId: string): string {
    return "chat:turn:stream:" + turnId;
  }

  /** Fire-and-forget publish (never blocks the runner). */
  publish(turnId: string, event: ChatTurnEvent): void {
    if (this.closed) return;
    const key = this.key(turnId);
    void this.command
      .multi()
      .xadd(key, "MAXLEN", "~", "5000", "*", "seq", String(event.seq), "frame", JSON.stringify(event.frame))
      .expire(key, 3600)
      .exec()
      .catch((err: unknown) => log.warn("[TURN_BUS] publish failed: " + (err instanceof Error ? err.message : String(err))));
  }

  /** Read events with seq > afterSeq; returns [] on timeout/unavailability. */
  async readAfter(turnId: string, afterSeq: number, blockMs = 1000): Promise<ChatTurnEvent[]> {
    if (this.closed) return [];
    const key = this.key(turnId);
    try {
      // Stream ids are timestamps, not seq numbers: scan the tail (MAXLEN bounded)
      // and filter by seq. The database replay covers anything trimmed.
      const res = (await this.reader.xrevrange(key, "+", "-", "COUNT", 200)) as Array<[string, string[]]>;
      const events: ChatTurnEvent[] = [];
      for (const [, fields] of res) {
        const map = new Map<string, string>();
        for (let i = 0; i + 1 < fields.length; i += 2) map.set(fields[i], fields[i + 1]);
        const seq = Number(map.get("seq"));
        if (!Number.isFinite(seq) || seq <= afterSeq) continue;
        const raw = map.get("frame");
        if (!raw) continue;
        try {
          events.push({ turnId, seq, frame: JSON.parse(raw) as SseFrame, createdAt: Date.now() });
        } catch {
          // malformed entry: ignore; Mongo replay still covers it
        }
      }
      events.sort((a, b) => a.seq - b.seq);
      void blockMs;
      return events;
    } catch (err) {
      log.warn("[TURN_BUS] read failed: " + (err instanceof Error ? err.message : String(err)));
      return [];
    }
  }

  /** Idempotent: stop publishing/reading and release the injected pair. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.connection.close();
  }
}
