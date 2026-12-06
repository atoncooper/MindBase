import type { FastifyReply } from "fastify";
import { HEARTBEAT, HEARTBEAT_INTERVAL_MS } from "../sse.js";
import type { ChatTurnManager } from "../../services/chat-turn-manager.js";

const SSE_HEADERS = {
  "Content-Type": "text/event-stream; charset=utf-8",
  "Cache-Control": "no-cache",
  Connection: "keep-alive",
  "X-Accel-Buffering": "no",
};

/**
 * Shared SSE attachment for chat turns: hijacks the reply, replays events after
 * afterSeq, then follows live frames with heartbeat + backpressure. Used by the
 * initial POST stream and by GET /chat/turns/:id/stream (resume).
 */
export async function streamChatTurn(
  turns: ChatTurnManager,
  turnId: string,
  uid: string,
  afterSeq: number,
  reply: FastifyReply,
): Promise<void> {
  // 404 before hijacking: a foreign/expired turn must not look like a broken stream.
  const turn = await turns.getTurn(turnId, uid);
  if (!turn) {
    reply.status(404).send({ detail: "轮次不存在或已过期" });
    return;
  }
  reply.hijack();
  reply.raw.writeHead(200, { ...SSE_HEADERS, "X-Turn-Id": turnId });
  let closed = false;
  reply.raw.on("close", () => {
    closed = true;
  });
  const heartbeat = setInterval(() => {
    if (closed) return;
    try {
      reply.raw.write(HEARTBEAT);
    } catch {
      closed = true;
    }
  }, HEARTBEAT_INTERVAL_MS);
  const write = (chunk: string): boolean => {
    if (closed) return false;
    try {
      return reply.raw.write(chunk);
    } catch {
      closed = true;
      return false;
    }
  };
  const waitDrain = () =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 5000);
      reply.raw.once("drain", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  try {
    await turns.attach(turnId, uid, afterSeq, write, waitDrain, () => closed);
  } catch (err) {
    if (!closed) {
      write(
        'id: 0\ndata: ' +
          JSON.stringify({ type: "error", message: err instanceof Error && err.message === "turn_not_found" ? "轮次不存在或已过期" : "流式连接异常" }) +
          "\n\n",
      );
      write('id: 0\ndata: {"type":"done"}\n\n');
    }
  } finally {
    clearInterval(heartbeat);
    if (!reply.raw.writableEnded) reply.raw.end();
  }
}
