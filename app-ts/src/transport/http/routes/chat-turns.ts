import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { getRequestContext } from "../../../context/request-context.js";
import type { ChatTurnManager } from "../../../services/chat-turn-manager.js";
import { turnWire } from "../../../services/chat-turn-manager.js";
import type { ChatTurnNotificationRepository } from "../../../repository/chat-turns.js";
import { streamChatTurn } from "../turn-stream.js";

function requireUid(reply: FastifyReply): string | undefined {
  const uid = getRequestContext()?.uid;
  if (!uid) {
    void reply.status(401).send({ detail: "缺少用户身份（X-Uid）" });
    return undefined;
  }
  return uid;
}

function parseAfter(raw: unknown): number {
  const value = typeof raw === "string" ? Number.parseInt(raw, 10) : NaN;
  return Number.isFinite(value) && value > 0 ? value : 0;
}

/** Durable turn endpoints: resume / status / cancel / active lookup / notifications. */
export function registerChatTurnRoutes(
  app: FastifyInstance,
  deps: {
    turns: ChatTurnManager;
    notifications?: ChatTurnNotificationRepository | null;
  },
): void {
  app.get("/chat/turns/:turn_id", async (req: FastifyRequest, reply: FastifyReply) => {
    const uid = requireUid(reply);
    if (!uid) return;
    const { turn_id } = req.params as { turn_id: string };
    const turn = await deps.turns.getTurn(turn_id, uid);
    if (!turn) return reply.status(404).send({ detail: "轮次不存在或已过期" });
    return turnWire(turn);
  });

  // Resume: replay events after ?after=N (a reconnecting client sends its last
  // received seq; a fresh page load sends 0 and rebuilds the whole turn).
  app.get("/chat/turns/:turn_id/stream", async (req: FastifyRequest, reply: FastifyReply) => {
    const uid = requireUid(reply);
    if (!uid) return;
    const { turn_id } = req.params as { turn_id: string };
    const after = parseAfter((req.query as { after?: unknown } | undefined)?.after);
    await streamChatTurn(deps.turns, turn_id, uid, after, reply);
  });

  app.post("/chat/turns/:turn_id/cancel", async (req: FastifyRequest, reply: FastifyReply) => {
    const uid = requireUid(reply);
    if (!uid) return;
    const { turn_id } = req.params as { turn_id: string };
    const turn = await deps.turns.cancel(turn_id, uid);
    if (!turn) return reply.status(404).send({ detail: "轮次不存在或已过期" });
    return { ...turnWire(turn), cancelled: true };
  });

  // Refresh recovery: after a page reload the chat view asks whether the session
  // still has a queued/running turn, then attaches to its stream from seq 0.
  app.get("/chat/sessions/:session_id/active-turn", async (req: FastifyRequest, reply: FastifyReply) => {
    const uid = requireUid(reply);
    if (!uid) return;
    const { session_id } = req.params as { session_id: string };
    const turn = await deps.turns.activeTurn(session_id, uid);
    return turn ? { turn: turnWire(turn) } : { turn: null };
  });

  app.get("/chat/notifications", async (req: FastifyRequest, reply: FastifyReply) => {
    const uid = requireUid(reply);
    if (!uid) return;
    if (!deps.notifications) return { notifications: [], unread: 0 };
    const query = (req.query ?? {}) as { unread?: unknown; limit?: unknown };
    const unreadOnly = query.unread === "1" || query.unread === "true";
    const limitRaw = typeof query.limit === "string" ? Number.parseInt(query.limit, 10) : 20;
    const limit = Math.min(Math.max(Number.isFinite(limitRaw) ? limitRaw : 20, 1), 100);
    const items = await deps.notifications.list(uid, { unreadOnly, limit });
    const unread = (await deps.notifications.list(uid, { unreadOnly: true, limit: 100 })).length;
    return { notifications: items, unread };
  });

  app.post("/chat/notifications/read", async (req: FastifyRequest, reply: FastifyReply) => {
    const uid = requireUid(reply);
    if (!uid) return;
    if (!deps.notifications) return { marked: 0 };
    const body = (req.body ?? {}) as { ids?: unknown; all?: unknown };
    const ids = Array.isArray(body.ids) ? body.ids.filter((id): id is string => typeof id === "string") : [];
    const all = body.all === true || body.all === "true";
    if (!all && ids.length === 0) return reply.status(400).send({ detail: "ids 或 all 至少提供一个" });
    const marked = await deps.notifications.markRead(uid, all ? "all" : ids);
    return { marked };
  });
}
