import { describe, it, expect, afterEach } from "vitest";
import { buildServer } from "../../src/transport/http/server.js";
import type { ChatService } from "../../src/services/chat.js";
import type { AgentHarness } from "../../src/harness/app.js";
import type { SessionDocumentRepository } from "../../src/repository/session-docs.js";
import type { ModelCapabilityRegistry } from "../../src/llm/model-capabilities.js";
import type { RAGService } from "../../src/rag/service.js";
import type { SseFrame } from "../../src/transport/sse.js";

const fakeSessionDocs: SessionDocumentRepository = {
  save: async () => ({ id: "1", sessionId: "s", filename: "f", sizeBytes: 0, chunkCount: 0, createdAt: 0 }),
  list: async () => [],
  search: async () => [],
  delete: async () => false,
  deleteBySession: async () => 0,
};

async function build() {
  const captured: Array<Record<string, unknown>> = [];
  const chat = {
    assertTurnAccess: async () => undefined,
    assertSessionAccess: async () => undefined,
    askStream: async function* (req: Record<string, unknown>) {
      captured.push(req);
      yield { type: "route", agent: "main" } as SseFrame;
      yield { type: "scope", scope: { uploadUuids: ["u-inherited"], source: "inherited" } } as SseFrame;
      yield { type: "done" } as SseFrame;
    },
  } as unknown as ChatService;
  const app = await buildServer({
    chat,
    harness: {} as AgentHarness,
    rag: { getCollectionStats: async () => ({ available: false }) } as unknown as RAGService,
    sessionDocs: fakeSessionDocs,
    capabilities: { get: () => ({ vision: true, toolCalls: true, source: "default" }) } as unknown as ModelCapabilityRegistry,
    ocr: { enabled: false } as never,
  } as Parameters<typeof buildServer>[0]);
  return { app, captured };
}

describe("chat ask scope parsing", () => {
  let app: Awaited<ReturnType<typeof build>>["app"] | null = null;
  afterEach(async () => {
    await app?.close();
    app = null;
  });

  it("passes explicit files, explicit all-cloud, and auto modes through unchanged", async () => {
    const built = await build();
    app = built.app;
    const ask = (scope?: Record<string, unknown>) =>
      app!.inject({
        method: "POST",
        url: "/chat/ask/stream",
        headers: { "x-uid": "7" },
        payload: { query: "q", ...(scope ? { scope } : {}) },
      });

    const files = await ask({ uploadUuids: ["u1", "u2"] });
    expect(files.statusCode).toBe(200);
    expect(built.captured[0].scope).toEqual({ uploadUuids: ["u1", "u2"] });

    const all = await ask({ uploadUuids: [], inherit: false });
    expect(all.statusCode).toBe(200);
    expect(built.captured[1].scope).toEqual({ inherit: false });

    const auto = await ask({ uploadUuids: [] });
    expect(auto.statusCode).toBe(200);
    expect(built.captured[2].scope).toEqual({});

    // Additive scope frame from the service is forwarded to SSE clients.
    expect(files.body).toContain('"type":"scope"');
    expect(files.body).toContain('"source":"inherited"');
  });
});
