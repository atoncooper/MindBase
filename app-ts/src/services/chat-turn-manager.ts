import { randomUUID } from "node:crypto";
import type {
  ChatTurn,
  ChatTurnEvent,
  ChatTurnEventRepository,
  ChatTurnNotificationRepository,
  ChatTurnRepository,
} from "../repository/chat-turns.js";
import type { ChatService, AskStreamRequest } from "./chat.js";
import type { MessageRepository } from "../repository/persistence.js";
import type { SseFrame } from "../transport/sse.js";
import { runWithRequestContext } from "../context/request-context.js";
import { createLogger } from "../logger.js";
import { config } from "../config/index.js";
import type { TurnEventBus } from "./turn-event-bus.js";

const log = createLogger("CHAT_TURN");

export interface StartTurnInput extends AskStreamRequest {
  uid: string;
  sessionId: string;
  requestId?: string;
}

interface RunningTurn {
  controller: AbortController;
  cancelled: boolean;
}

export interface ChatTurnManagerOptions {
  turns: ChatTurnRepository;
  events: ChatTurnEventRepository;
  notifications?: ChatTurnNotificationRepository | null;
  chat: ChatService;
  messages?: MessageRepository;
  heartbeatMs?: number;
  staleMs?: number;
  eventBatch?: number;
  /** Cross-instance live fan-out (Redis Stream); null = DB polling only. */
  bus?: TurnEventBus | null;
  chunkFlushMs?: number;
  maxBufferedFrames?: number;
}

/** Public JSON shape (never leaks internal controller state). */
export function turnWire(turn: ChatTurn): Record<string, unknown> {
  return {
    turn_id: turn.id,
    session_id: turn.sessionId,
    status: turn.status,
    seq: turn.seq,
    created_at: turn.createdAt,
    updated_at: turn.updatedAt,
    ...(turn.startedAt ? { started_at: turn.startedAt } : {}),
    ...(turn.finishedAt ? { finished_at: turn.finishedAt } : {}),
    ...(turn.error ? { error: turn.error } : {}),
    ...(turn.assistantMessageId ? { assistant_message_id: turn.assistantMessageId } : {}),
  };
}

/**
 * Durable chat-turn runner: turn survives client disconnect; events are replayed
 * by seq so a refresh / reconnect continues without duplication or gaps.
 */
export class ChatTurnManager {
  private readonly running = new Map<string, RunningTurn>();
  private readonly listeners = new Map<string, Set<(event: ChatTurnEvent) => void>>();
  private readonly appendChains = new Map<string, Promise<void>>();
  private readonly buffers = new Map<string, { frames: SseFrame[]; timer: ReturnType<typeof setTimeout> | null }>();
  private readonly flushChains = new Map<string, Promise<void>>();
  private readonly heartbeatMs: number;
  private readonly staleMs: number;
  private readonly eventBatch: number;
  private readonly chunkFlushMs: number;
  private readonly maxBufferedFrames: number;
  private reaper?: ReturnType<typeof setInterval>;

  constructor(private readonly options: ChatTurnManagerOptions) {
    this.heartbeatMs = options.heartbeatMs ?? config.chatTurns.heartbeatMs;
    this.staleMs = options.staleMs ?? config.chatTurns.staleMs;
    this.eventBatch = options.eventBatch ?? 500;
    this.chunkFlushMs = options.chunkFlushMs ?? config.chatTurns.chunkFlushMs;
    this.maxBufferedFrames = options.maxBufferedFrames ?? config.chatTurns.maxBufferedFrames;
  }

  /** Persist the turn + synthetic turn frame, then start the background run. */
  async start(input: StartTurnInput): Promise<ChatTurn> {
    // Ownership + regenerate-anchor guard before creating any durable rows.
    // Optional call keeps lightweight test doubles without the method working.
    const assertTurnAccess = (
      this.options.chat as {
        assertTurnAccess?: (sessionId: string, uid: string | undefined, regenerateFromMsgId?: string) => Promise<void>;
      }
    ).assertTurnAccess;
    if (typeof assertTurnAccess === "function") {
      await assertTurnAccess.call(this.options.chat, input.sessionId, input.uid, input.regenerateFromMsgId);
    }
    const now = Date.now();
    const turn: ChatTurn = {
      id: randomUUID(),
      sessionId: input.sessionId,
      uid: input.uid,
      status: "queued",
      seq: 0,
      queryPreview: input.query.slice(0, 120),
      createdAt: now,
      updatedAt: now,
    };
    await this.options.turns.create(turn);
    await this.enqueueEvent(turn.id, {
      type: "turn",
      turn_id: turn.id,
      session_id: input.sessionId,
    });
    void this.run(turn.id, input);
    const created = await this.options.turns.get(turn.id);
    return created ?? { ...turn, seq: 1 };
  }

  /**
   * Boot + periodic stale recovery (an in-flight run cannot survive a restart).
   *
   * Checkpoints persisted on a stale turn are intentionally NOT replayed here:
   * this phase still fails the turn and lets the client retry. The snapshot is
   * kept for future process-restart resume and, while a turn is alive, for
   * provider-disconnect retries inside the agent loop.
   */
  startReaper(): void {
    if (this.reaper) return;
    void this.recoverStale().catch((err) =>
      log.warn("[TURN] recover stale failed: " + (err instanceof Error ? err.message : String(err))),
    );
    this.reaper = setInterval(() => {
      void this.recoverStale().catch((err) =>
        log.warn("[TURN] recover stale failed: " + (err instanceof Error ? err.message : String(err))),
      );
    }, Math.max(30_000, this.staleMs));
    this.reaper.unref?.();
  }

  stop(): void {
    if (this.reaper) clearInterval(this.reaper);
    this.reaper = undefined;
    for (const running of this.running.values()) running.controller.abort();
    this.running.clear();
  }

  async recoverStale(): Promise<number> {
    const stale = await this.options.turns.listStale(Date.now() - this.staleMs, 50);
    let recovered = 0;
    for (const turn of stale) {
      if (this.running.has(turn.id)) continue;
      const error = "任务已中断（服务重启或执行器丢失）";
      await this.options.turns.update(turn.id, { status: "failed", error, finishedAt: Date.now() });
      if (turn.assistantMessageId && this.options.messages) {
        await this.options.messages
          .finalizeTurn(turn.assistantMessageId, { status: "failed", error })
          .catch((err) => log.warn("[TURN] stale finalize failed: " + (err instanceof Error ? err.message : String(err))));
      }
      await this.enqueueEvent(turn.id, { type: "error", message: error }).catch(() => undefined);
      await this.enqueueEvent(turn.id, { type: "done" }).catch(() => undefined);
      await this.notify(turn, "failed", error);
      recovered += 1;
    }
    if (recovered > 0) log.warn("[TURN] recovered stale turns: " + recovered);
    return recovered;
  }

  /** Replay events after afterSeq, then follow live until the turn terminates. */
  async attach(
    turnId: string,
    uid: string,
    afterSeq: number,
    write: (chunk: string) => boolean,
    waitDrain: () => Promise<void>,
    isClosed: () => boolean,
  ): Promise<void> {
    const initial = await this.options.turns.getForUid(turnId, uid);
    if (!initial) throw new Error("turn_not_found");

    const pending: ChatTurnEvent[] = [];
    let wake: (() => void) | null = null;
    const listener = (event: ChatTurnEvent) => {
      pending.push(event);
      wake?.();
    };
    const set = this.listeners.get(turnId) ?? new Set<(event: ChatTurnEvent) => void>();
    set.add(listener);
    this.listeners.set(turnId, set);
    const unsubscribe = () => {
      const current = this.listeners.get(turnId);
      current?.delete(listener);
      if (current && current.size === 0) this.listeners.delete(turnId);
    };

    let lastSeq = Math.max(0, afterSeq);
    let sawDone = false;
    try {
      while (!isClosed() && !sawDone) {
        const batch = pending.splice(0);
        if (batch.length === 0) {
          const replayed = await this.options.events.listAfter(turnId, lastSeq, this.eventBatch);
          batch.push(...replayed);
          if (batch.length === 0 && this.options.bus) {
            // Cross-instance live events (produced by another app-ts replica)
            // arrive through the Redis stream; Mongo replay covers any gap.
            batch.push(...(await this.options.bus.readAfter(turnId, lastSeq)));
          }
        }
        if (batch.length === 0) {
          const latest = (await this.options.turns.get(turnId)) ?? initial;
          if (this.isTerminal(latest.status)) {
            if (!sawDone) {
              const chunk = this.frameChunk(lastSeq + 1, { type: "done" });
              if (!write(chunk)) await waitDrain();
              sawDone = true;
            }
            break;
          }
          await new Promise<void>((resolve) => {
            wake = resolve;
            // DB polling interval (multi-instance: the runner may live on another
            // process, so replay is authoritative; 500ms keeps cross-instance lag
            // bounded while an in-process bus delivers same-process events instantly).
            setTimeout(resolve, Math.min(500, this.heartbeatMs));
          });
          wake = null;
          continue;
        }
        for (const event of batch) {
          if (event.seq <= lastSeq) continue;
          lastSeq = event.seq;
          const chunk = this.frameChunk(event.seq, event.frame);
          if (!write(chunk)) await waitDrain();
          if (event.frame.type === "done") {
            sawDone = true;
            break;
          }
        }
      }
    } finally {
      unsubscribe();
    }
  }

  async cancel(turnId: string, uid: string): Promise<ChatTurn | undefined> {
    const turn = await this.options.turns.getForUid(turnId, uid);
    if (!turn) return undefined;
    if (turn.status !== "queued" && turn.status !== "running") return turn;
    const running = this.running.get(turnId);
    if (running) {
      running.cancelled = true;
      running.controller.abort();
      return this.options.turns.get(turnId);
    }
    await this.options.turns.update(turnId, { status: "cancelled", error: "已取消", finishedAt: Date.now() });
    await this.enqueueEvent(turnId, { type: "done" }).catch(() => undefined);
    await this.notify(turn, "cancelled", "已取消");
    return this.options.turns.get(turnId);
  }

  async activeTurn(sessionId: string, uid: string): Promise<ChatTurn | undefined> {
    const turn = await this.options.turns.findActiveBySession(sessionId);
    return turn && turn.uid === uid ? turn : undefined;
  }

  async getTurn(turnId: string, uid: string): Promise<ChatTurn | undefined> {
    return this.options.turns.getForUid(turnId, uid);
  }

  private async run(turnId: string, input: StartTurnInput): Promise<void> {
    const controller = new AbortController();
    const running: RunningTurn = { controller, cancelled: false };
    this.running.set(turnId, running);
    await this.options.turns.update(turnId, { status: "running", startedAt: Date.now() });
    let hadError = false;
    let lastFrame: SseFrame["type"] | undefined;
    let lastText = "";
    // Cross-instance cancellation: the cancel may land on another app-ts replica,
    // which can only update the DB. Re-read the turn status periodically so the
    // owning runner aborts instead of finishing and overwriting "cancelled".
    let lastCancelCheck = Date.now();
    try {
      await runWithRequestContext(
        { requestId: input.requestId ?? randomUUID(), uid: input.uid, turnId, sessionId: input.sessionId, startedAt: Date.now() },
        async () => {
          // Step-boundary checkpoint persistence: the agent loop emits a JSON-safe
          // snapshot after every completed ReAct step. Store the latest one on the
          // durable turn so a provider retry can resume mid-turn and a future
          // process-restart resume has a starting point. Throttled to one write per
          // step and strictly best-effort: a persistence failure (or a payload that
          // cannot be JSON-serialized) must never abort generation.
          let lastCheckpointStep = -1;
          const stream = this.options.chat.askStream({
            ...input,
            signal: controller.signal,
            abortReason: "本轮已停止（用户取消或服务重启）",
            onTurnStarted: (userMessageId, assistantMessageId) => {
              void this.options.turns
                .update(turnId, { userMessageId, assistantMessageId })
                .catch(() => undefined);
            },
            onCheckpoint: (checkpoint) => {
              if (checkpoint.stepIndex <= lastCheckpointStep) return;
              lastCheckpointStep = checkpoint.stepIndex;
              let safe: unknown;
              try {
                safe = JSON.parse(JSON.stringify(checkpoint));
              } catch (err) {
                log.warn(
                  "[TURN] checkpoint dropped (not JSON-serializable) turn=" +
                    turnId +
                    ": " +
                    (err instanceof Error ? err.message : String(err)),
                );
                return;
              }
              void this.options.turns
                .update(turnId, { checkpoint: safe })
                .catch((err) =>
                  log.warn(
                    "[TURN] checkpoint persist failed turn=" +
                      turnId +
                      ": " +
                      (err instanceof Error ? err.message : String(err)),
                  ),
                );
            },
          });
          for await (const frame of stream) {
            if (frame.type === "error") hadError = true;
            if (frame.type === "chunk") lastText += frame.content;
            lastFrame = frame.type;
            await this.queueFrame(turnId, frame);
            if (Date.now() - lastCancelCheck > 2000) {
              lastCancelCheck = Date.now();
              const latest = await this.options.turns.get(turnId);
              if (latest?.status === "cancelled" && !controller.signal.aborted) {
                running.cancelled = true;
                controller.abort();
              }
            }
          }
        },
      );
    } catch (err) {
      hadError = true;
      const message = err instanceof Error ? err.message : String(err);
      log.warn("[TURN] runner failed turn=" + turnId + ": " + message);
      await this.enqueueEvent(turnId, { type: "error", message }).catch(() => undefined);
      lastFrame = "error";
    }
    await this.flushBuffer(turnId).catch(() => undefined);
    const status = running.cancelled ? "cancelled" : hadError ? "failed" : "done";
    const error = running.cancelled ? "已取消" : hadError ? "生成失败" : undefined;
    await this.options.turns.update(turnId, { status, ...(error ? { error } : {}), finishedAt: Date.now() });
    if (lastFrame !== "done") await this.enqueueEvent(turnId, { type: "done" }).catch(() => undefined);
    const turn = await this.options.turns.get(turnId);
    if (turn) await this.notify(turn, status, status === "done" ? lastText.slice(0, 120) : error ?? "");
    this.running.delete(turnId);
    this.appendChains.delete(turnId);
  }

  /**
   * Coalesce high-frequency chunk/reasoning frames before persisting them.
   * Token deltas arrive far faster than persistence needs to; merging adjacent
   * same-type deltas cuts Mongo writes and Redis XADDs by an order of magnitude
   * while keeping SSE smoothness (the client already throttles rendering).
   * Any non-delta frame flushes first so frame ordering is preserved.
   */
  private async queueFrame(turnId: string, frame: SseFrame): Promise<void> {
    if (frame.type !== "chunk" && frame.type !== "reasoning") {
      await this.flushBuffer(turnId);
      await this.enqueueEvent(turnId, frame);
      return;
    }
    const buffer = this.buffers.get(turnId) ?? { frames: [], timer: null };
    buffer.frames.push(frame);
    if (buffer.frames.length >= this.maxBufferedFrames) {
      this.buffers.set(turnId, buffer);
      await this.flushBuffer(turnId);
      return;
    }
    this.buffers.set(turnId, buffer);
    if (!buffer.timer) {
      buffer.timer = setTimeout(() => {
        void this.flushBuffer(turnId).catch(() => undefined);
      }, this.chunkFlushMs);
      buffer.timer.unref?.();
    }
  }

  /**
   * Flush one coalescing window. Serialized per turn: the timer flush and an
   * explicit flush (triggered by a non-delta frame / turn end) must never
   * splice the same buffer concurrently, otherwise frames could be reordered.
   */
  private flushBuffer(turnId: string): Promise<void> {
    const previous = this.flushChains.get(turnId) ?? Promise.resolve();
    const next = previous
      .catch(() => undefined)
      .then(async () => {
        const buffer = this.buffers.get(turnId);
        if (!buffer) return;
        if (buffer.timer) {
          clearTimeout(buffer.timer);
          buffer.timer = null;
        }
        const frames = buffer.frames.splice(0);
        if (frames.length === 0) return;
        const merged: SseFrame[] = [];
        for (const frame of frames) {
          const last = merged[merged.length - 1];
          if (frame.type === "chunk" && last?.type === "chunk") {
            last.content += frame.content;
          } else if (frame.type === "reasoning" && last?.type === "reasoning") {
            last.content += frame.content;
          } else {
            merged.push({ ...frame });
          }
        }
        for (const frame of merged) await this.enqueueEvent(turnId, frame);
      });
    this.flushChains.set(turnId, next.catch(() => undefined));
    return next;
  }

  /** Serialize appends per turn so seq allocation, writes and broadcasts stay ordered. */
  private enqueueEvent(turnId: string, frame: SseFrame): Promise<void> {
    const previous = this.appendChains.get(turnId) ?? Promise.resolve();
    const next = previous
      .catch(() => undefined)
      .then(async () => {
        const seq = await this.options.turns.nextSeq(turnId);
        await this.options.events.append(turnId, seq, frame);
        const event: ChatTurnEvent = { turnId, seq, frame, createdAt: Date.now() };
        this.options.bus?.publish(turnId, event);
        for (const listener of this.listeners.get(turnId) ?? []) listener(event);
      })
      .catch((err) => {
        log.warn("[TURN] append failed turn=" + turnId + ": " + (err instanceof Error ? err.message : String(err)));
        throw err;
      });
    this.appendChains.set(turnId, next.catch(() => undefined));
    return next;
  }

  private async notify(turn: ChatTurn, status: "done" | "failed" | "cancelled", preview: string): Promise<void> {
    if (!config.chatTurns.notify || !this.options.notifications) return;
    const title = status === "done" ? "对话已完成" : status === "cancelled" ? "对话已取消" : "对话生成失败";
    const type = status === "done" ? "turn_done" : status === "cancelled" ? "turn_cancelled" : "turn_failed";
    await this.options.notifications
      .create({
        id: randomUUID(),
        uid: turn.uid,
        turnId: turn.id,
        sessionId: turn.sessionId,
        type,
        title,
        preview: preview.replace(/\s+/g, " ").trim().slice(0, 120),
        read: false,
        createdAt: Date.now(),
      })
      .catch((err) => log.warn("[TURN] notification write failed: " + (err instanceof Error ? err.message : String(err))));
  }

  private isTerminal(status: ChatTurn["status"]): boolean {
    return status === "done" || status === "failed" || status === "cancelled";
  }

  private frameChunk(seq: number, frame: SseFrame): string {
    return "id: " + seq + "\ndata: " + JSON.stringify(frame) + "\n\n";
  }
}
