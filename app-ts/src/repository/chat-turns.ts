import type { SseFrame } from "../transport/sse.js";

/**
 * Chat turn continuity contracts.
 *
 * A "turn" is one user message → one assistant answer. Historically the turn was
 * bound to the HTTP SSE connection (client disconnect aborted generation). Since
 * 2026-12 a turn is a durable entity: the runner keeps producing while nobody is
 * listening, every SSE frame is appended to an ordered event log, and a client
 * may re-attach at any seq (resume after refresh / network drop / device switch).
 *
 * The event log is the replay source; turn.seq is the highest written seq and is
 * allocated atomically ($inc) so concurrent appends cannot collide.
 */
export const CHAT_TURN_STATUSES = ["queued", "running", "done", "failed", "cancelled"] as const;
export type ChatTurnStatus = (typeof CHAT_TURN_STATUSES)[number];

export interface ChatTurn {
  id: string;
  sessionId: string;
  uid: string;
  status: ChatTurnStatus;
  /** highest appended event seq (monotonic); 0 = no events yet */
  seq: number;
  /** client-visible query preview (first ~120 chars), used for notifications */
  queryPreview: string;
  createdAt: number;
  updatedAt: number;
  startedAt?: number;
  finishedAt?: number;
  /** message ids created by ChatService.beginTurn (for stale-recovery finalize) */
  userMessageId?: string;
  assistantMessageId?: string;
  /** last error text for failed/cancelled turns */
  error?: string;
}

export interface ChatTurnPatch {
  status?: ChatTurnStatus;
  startedAt?: number;
  finishedAt?: number;
  userMessageId?: string;
  assistantMessageId?: string;
  error?: string | null;
}

export interface ChatTurnEvent {
  turnId: string;
  seq: number;
  frame: SseFrame;
  createdAt: number;
}

export interface ChatTurnRepository {
  create(turn: ChatTurn): Promise<ChatTurn>;
  get(turnId: string): Promise<ChatTurn | undefined>;
  /** ownership check lives in the manager (uid must match). */
  getForUid(turnId: string, uid: string): Promise<ChatTurn | undefined>;
  update(turnId: string, patch: ChatTurnPatch): Promise<ChatTurn | undefined>;
  /** atomically allocate the next event seq; also bumps updatedAt. */
  nextSeq(turnId: string): Promise<number>;
  /** newest queued/running turn of a session (undefined when idle). */
  findActiveBySession(sessionId: string): Promise<ChatTurn | undefined>;
  /** queued/running turns older than cutoff (boot + periodic stale recovery). */
  listStale(cutoffMs: number, limit: number): Promise<ChatTurn[]>;
}

export interface ChatTurnEventRepository {
  append(turnId: string, seq: number, frame: SseFrame): Promise<void>;
  listAfter(turnId: string, afterSeq: number, limit: number, maxSeq?: number): Promise<ChatTurnEvent[]>;
  deleteByTurn(turnId: string): Promise<void>;
}

export const CHAT_NOTIFICATION_TYPES = ["turn_done", "turn_failed", "turn_cancelled"] as const;
export type ChatNotificationType = (typeof CHAT_NOTIFICATION_TYPES)[number];

export interface ChatTurnNotification {
  id: string;
  uid: string;
  turnId: string;
  sessionId: string;
  type: ChatNotificationType;
  title: string;
  /** short assistant answer preview (or error text) */
  preview: string;
  read: boolean;
  createdAt: number;
}

export interface ChatTurnNotificationRepository {
  create(notification: ChatTurnNotification): Promise<ChatTurnNotification>;
  list(uid: string, options: { unreadOnly?: boolean; limit: number }): Promise<ChatTurnNotification[]>;
  markRead(uid: string, ids: string[] | "all"): Promise<number>;
  deleteByTurn(turnId: string): Promise<void>;
}
