import { describe, it, expect, afterEach } from "vitest";
import { buildServer } from "../../src/transport/http/server.js";
import { MemoryChatSessionRepository, MemoryMessageRepository } from "../../src/repository/memory/chat-store.js";
import { MemoryChatTurnRepository, MemoryChatTurnEventRepository } from "../../src/repository/memory/chat-turns.js";
import { ChatService } from "../../src/services/chat.js";
import { ChatTurnManager } from "../../src/services/chat-turn-manager.js";
import type { AgentHarness } from "../../src/harness/app.js";
import type { SessionDocumentRepository, SessionDocumentMeta } from "../../src/repository/session-docs.js";
import type { ModelCapabilityRegistry } from "../../src/llm/model-capabilities.js";
import type { RAGService } from "../../src/rag/service.js";
import type { SseFrame } from "../../src/transport/sse.js";

function fakeDocs() {
  const saved: SessionDocumentMeta[] = [];
  const repo: SessionDocumentRepository = {
    async save(sessionId, filename, chunks, sizeBytes) {
      const meta = { id: "d-" + saved.length, sessionId, filename, sizeBytes, chunkCount: chunks.length, createdAt: Date.now() };
      saved.push(meta);
      return meta;
    },
    async list(sessionId) {
      return saved.filter((d) => d.sessionId === sessionId);
    },
    async search() {
      return [];
    },
    async delete(sessionId, id) {
      const idx = saved.findIndex((d) => d.sessionId === sessionId && d.id === id);
      if (idx < 0) return false;
      saved.splice(idx, 1);
      return true;
    },
    async deleteBySession(sessionId) {
      const before = saved.length;
      for (let i = saved.length - 1; i >= 0; i -= 1) if (saved[i].sessionId === sessionId) saved.splice(i, 1);
      return before - saved.length;
    },
  };
  return { repo, saved };
}

function makeHarness() {
  return {
    dispatchStream: async function* (): AsyncGenerator<SseFrame> {
      yield { type: "route", agent: "main" };
      yield { type: "chunk", content: "ok" };
      yield { type: "done" };
    },
  } as unknown as AgentHarness;
}

function multipartBody(fileName: string, content: string, fields: Record<string, string>) {
  const boundary = "----mindbase" + Math.random().toString(16).slice(2);
  const chunks: Buffer[] = [];
  for (const [name, value] of Object.entries(fields)) {
    chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
  }
  chunks.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${fileName}"\r\nContent-Type: text/plain\r\n\r\n`,
    ),
  );
  chunks.push(Buffer.from(content));
  chunks.push(Buffer.from("\r\n"));
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return {
    payload: Buffer.concat(chunks),
    headers: { "content-type": "multipart/form-data; boundary=" + boundary },
  };
}

async function build(withTurns = false) {
  const sessions = new MemoryChatSessionRepository();
  const messages = new MemoryMessageRepository();
  const harness = makeHarness();
  const chat = new ChatService(harness, sessions, messages, undefined, undefined, null);
  const docs = fakeDocs();
  let turns: MemoryChatTurnRepository | undefined;
  let chatTurns: ChatTurnManager | undefined;
  if (withTurns) {
    turns = new MemoryChatTurnRepository();
    chatTurns = new ChatTurnManager({
      turns,
      events: new MemoryChatTurnEventRepository(),
      chat,
    });
  }
  const app = await buildServer({
    chat,
    harness,
    rag: { getCollectionStats: async () => ({ available: false }) } as unknown as RAGService,
    sessionDocs: docs.repo,
    capabilities: { get: () => ({ vision: true, toolCalls: true, source: "default" }) } as unknown as ModelCapabilityRegistry,
    ocr: { enabled: false } as never,
    chatStores: { sessions, messages },
    ...(chatTurns ? { chatTurns } : {}),
  } as Parameters<typeof buildServer>[0]);
  return { app, sessions, messages, docs, turns, chatTurns };
}

describe("chat ownership at the HTTP boundary", () => {
  let app: Awaited<ReturnType<typeof build>>["app"] | null = null;
  afterEach(async () => {
    await app?.close();
    app = null;
  });

  it("rejects foreign session reads/writes on documents and ask routes", async () => {
    const built = await build();
    app = built.app;
    await built.sessions.getOrCreate("s1", "7");
    const anchor = await built.messages.beginTurn("s1", "旧问题");
    await built.messages.finalizeTurn(anchor.assistantMsg.id, { status: "done" });

    // Chat ask with a foreign session id: 404 before any message is persisted.
    const foreignAsk = await app.inject({
      method: "POST",
      url: "/chat/ask/stream",
      headers: { "x-uid": "8" },
      payload: { query: "hijack", chat_session_id: "s1" },
    });
    expect(foreignAsk.statusCode).toBe(404);
    expect(foreignAsk.json()).toEqual({ detail: "会话不存在" });
    expect(await built.messages.countBySession("s1")).toBe(2);

    // Foreign regeneration with the owner's anchor and own session.
    await built.sessions.getOrCreate("s2", "8");
    const foreignRegen = await app.inject({
      method: "POST",
      url: "/chat/ask/stream",
      headers: { "x-uid": "8" },
      payload: { query: "regen", chat_session_id: "s2", regenerate_from_msg_id: anchor.userMsg.id },
    });
    expect(foreignRegen.statusCode).toBe(404);

    // Regeneration without a session id is a request error.
    const noSessionRegen = await app.inject({
      method: "POST",
      url: "/chat/ask/stream",
      headers: { "x-uid": "7" },
      payload: { query: "regen", regenerate_from_msg_id: anchor.userMsg.id },
    });
    expect(noSessionRegen.statusCode).toBe(400);

    // Document list/delete are scoped to the owner.
    const foreignList = await app.inject({ method: "GET", url: "/chat/documents?session_id=s1", headers: { "x-uid": "8" } });
    expect(foreignList.statusCode).toBe(404);
    const foreignDelete = await app.inject({ method: "DELETE", url: "/chat/documents?session_id=s1&id=d1", headers: { "x-uid": "8" } });
    expect(foreignDelete.statusCode).toBe(404);
    const ownerList = await app.inject({ method: "GET", url: "/chat/documents?session_id=s1", headers: { "x-uid": "7" } });
    expect(ownerList.statusCode).toBe(200);

    // Document upload for a foreign session is rejected before parsing/saving.
    const body = multipartBody("notes.txt", "some private document content", { session_id: "s1" });
    const foreignUpload = await app.inject({
      method: "POST",
      url: "/chat/documents",
      headers: { ...body.headers, "x-uid": "8" },
      payload: body.payload,
    });
    expect(foreignUpload.statusCode).toBe(404);
    expect(built.docs.saved).toHaveLength(0);

    // The owner can upload to the same session.
    const ownerUpload = await app.inject({
      method: "POST",
      url: "/chat/documents",
      headers: { ...body.headers, "x-uid": "7" },
      payload: body.payload,
    });
    expect(ownerUpload.statusCode).toBe(200);
    expect(built.docs.saved).toHaveLength(1);

    // The owner's ask still works and streams the answer.
    const ownerAsk = await app.inject({
      method: "POST",
      url: "/chat/ask/stream",
      headers: { "x-uid": "7" },
      payload: { query: "继续", chat_session_id: "s1" },
    });
    expect(ownerAsk.statusCode).toBe(200);
    expect(ownerAsk.body).toContain("ok");
  });

  it("rejects a foreign durable turn before creating turn rows", async () => {
    const built = await build(true);
    app = built.app;
    await built.sessions.getOrCreate("s1", "7");
    const res = await app.inject({
      method: "POST",
      url: "/chat/ask/stream",
      headers: { "x-uid": "8" },
      payload: { query: "hijack", chat_session_id: "s1" },
    });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ detail: "会话不存在" });
    expect(await built.turns?.findActiveBySession("s1")).toBeUndefined();
    built.chatTurns?.stop();
  });
});
