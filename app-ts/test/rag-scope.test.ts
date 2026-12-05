import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { RAGService, RagScopeRequiredError } from "../src/rag/service.js";
import type { MilvusStore, SearchOptions } from "../src/rag/milvus.js";
import type { Document } from "../src/rag/types.js";
import type { EmbeddingsClient } from "../src/llm/embeddings.js";
import { createVectorSearchTool, NO_SCOPE_MESSAGE } from "../src/tools/chat/vector-search.js";
import { createDelegateTool } from "../src/tools/harness/delegate.js";
import { ResultCollector, type ToolRunContext } from "../src/context/types.js";
import type { ToolOutput } from "../src/tools/base.js";
import { config } from "../src/config/index.js";
import { buildServer } from "../src/transport/http/server.js";
import type { ChatService } from "../src/services/chat.js";
import type { AgentHarness } from "../src/harness/app.js";
import type { SessionDocumentRepository } from "../src/repository/session-docs.js";
import type { AgentLifecycleManager } from "../src/agent/lifecycle.js";

/**
 * T4 — 视频 RAG 租户隔离（fail-closed）。
 *
 * The video collection is shared across tenants, so a retrieval call without a
 * bvid scope must be REJECTED (never "empty filter = all rows"). These tests pin
 * the RAG-layer guard, the tool-layer refusal, the delegate scope inheritance and
 * the HTTP entry points (/chat/search + /chat/ask/stream scope resolution).
 */

const embed: EmbeddingsClient = {
  embedDocuments: async (texts: string[]) => texts.map(() => [0.1, 0.2]),
  embedQuery: async () => [0.1, 0.2],
  probeDimension: async () => 2,
};

interface FakeStore {
  calls: SearchOptions[];
  store: MilvusStore;
}

/** Minimal MilvusStore stand-in: captures search opts and mirrors buildFilterExpr. */
function fakeStore(docs: Document[] = []): FakeStore {
  const calls: SearchOptions[] = [];
  const store = {
    collection: "fake",
    available: true,
    async search(_vector: number[], opts: SearchOptions): Promise<Document[]> {
      calls.push(opts);
      return docs;
    },
    buildFilterExpr(filters: Record<string, string[] | string | number>): string {
      const parts: string[] = [];
      for (const [key, value] of Object.entries(filters)) {
        if (Array.isArray(value)) {
          if (value.length === 0) continue;
          parts.push(`${key} in [${value.map((v) => `"${v}"`).join(", ")}]`);
        } else if (typeof value === "number") {
          parts.push(`${key} == ${value}`);
        } else if (value) {
          parts.push(`${key} == "${value}"`);
        }
      }
      return parts.join(" && ");
    },
  } as unknown as MilvusStore;
  return { calls, store };
}

function makeRag(videoDocs: Document[] = [], cloudDocs: Document[] = []) {
  const video = fakeStore(videoDocs);
  const cloud = fakeStore(cloudDocs);
  const rag = new RAGService(embed, video.store, cloud.store);
  return { rag, video, cloud };
}

const savedRerank = structuredClone(config.rerank);
beforeEach(() => {
  // rerank would hit the gateway; scope behavior is independent of it
  config.rerank.enabled = false;
});
afterEach(() => {
  config.rerank = structuredClone(savedRerank);
});

describe("RAGService.search — tenant scope is required (fail-closed)", () => {
  it("rejects a search with neither bvid nor uid scope and touches no store", async () => {
    const { rag, video, cloud } = makeRag();
    await expect(rag.search("RNN", 5, {})).rejects.toBeInstanceOf(RagScopeRequiredError);
    await expect(rag.search("RNN", 5)).rejects.toBeInstanceOf(RagScopeRequiredError);
    expect(video.calls).toHaveLength(0);
    expect(cloud.calls).toHaveLength(0);
  });

  it("rejects an explicitly empty bvid list (never an empty Milvus filter)", async () => {
    const { rag, video } = makeRag();
    await expect(rag.search("RNN", 5, { bvids: [] })).rejects.toBeInstanceOf(RagScopeRequiredError);
    await expect(rag.search("RNN", 5, { bvids: ["", "  "] })).rejects.toBeInstanceOf(RagScopeRequiredError);
    expect(video.calls).toHaveLength(0);
  });

  it("queries the video store with a bvid IN filter when the scope exists", async () => {
    const hit: Document = { text: "chunk", metadata: { chunkId: "BV1:0", bvid: "BV1", title: "t" } };
    const { rag, video, cloud } = makeRag([hit]);
    const docs = await rag.search("RNN", 5, { bvids: ["BV1", "BV2"] });
    expect(docs).toHaveLength(1);
    expect(video.calls).toHaveLength(1);
    expect(video.calls[0]?.filterExpr).toBe('bvid in ["BV1", "BV2"]');
    expect(cloud.calls).toHaveLength(0); // no uid → cloud leg not scoped, not queried
  });

  it("skips the video leg for a cloud-only (uid) scope and keeps the cloud filter unchanged", async () => {
    const hit: Document = { text: "cloud", metadata: { chunkId: "u1:0", uploadUuid: "u1" } };
    const { rag, video, cloud } = makeRag([], [hit]);
    const docs = await rag.search("RNN", 5, { uid: "42" });
    expect(docs).toHaveLength(1);
    expect(video.calls).toHaveLength(0);
    expect(cloud.calls).toHaveLength(1);
    expect(cloud.calls[0]?.filterExpr).toBe("uid == 42");
  });

  it("narrows the cloud leg by upload_uuid without touching the video leg", async () => {
    const { rag, video, cloud } = makeRag();
    await rag.search("RNN", 5, { uid: "42", uploadUuids: ["u1"] });
    expect(video.calls).toHaveLength(0);
    expect(cloud.calls[0]?.filterExpr).toBe('uid == 42 && upload_uuid in ["u1"]');
  });
});

describe("vector_search tool — refuses without a scope", () => {
  const ctx = (scope: ToolRunContext["scope"], uid: string | undefined = "7"): ToolRunContext => ({
    uid,
    chatSessionId: "s1",
    scope,
    collector: new ResultCollector(),
  });

  it("returns an explicit refusal and never calls the RAG service", async () => {
    let called = 0;
    const rag = {
      search: async () => {
        called += 1;
        return [];
      },
    } as unknown as RAGService;
    const tool = createVectorSearchTool(rag);
    const out = (await tool.execute({ query: "RNN 是什么" }, ctx({}))) as ToolOutput;
    expect(out.content).toBe(NO_SCOPE_MESSAGE);
    expect(out.content).toContain("已拒绝检索");
    expect(called).toBe(0);
  });

  it("passes the bvid scope + uid down to the RAG service", async () => {
    const captured: Array<Record<string, unknown>> = [];
    const rag = {
      search: async (_q: string, _k: number, filter: Record<string, unknown>) => {
        captured.push(filter);
        return [{ text: "chunk", metadata: { chunkId: "BV1:0", bvid: "BV1", title: "t" } }];
      },
    } as unknown as RAGService;
    const tool = createVectorSearchTool(rag);
    const out = (await tool.execute({ query: "RNN" }, ctx({ bvids: ["BV1"] }))) as ToolOutput;
    expect(out.content).toContain("检索到 1 条相关内容");
    expect(captured[0]).toEqual({ bvids: ["BV1"], uid: "7" });
  });

  it("keeps a cloud-file scope usable and passes uploadUuids down", async () => {
    const captured: Array<Record<string, unknown>> = [];
    const rag = {
      search: async (_q: string, _k: number, filter: Record<string, unknown>) => {
        captured.push(filter);
        return [];
      },
    } as unknown as RAGService;
    const tool = createVectorSearchTool(rag);
    await tool.execute({ query: "总结这份文档" }, ctx({ uploadUuids: ["u1"] }));
    expect(captured[0]).toEqual({ uploadUuids: ["u1"], uid: "7" });
  });

  it("surfaces a RAG-layer scope error as a tool message", async () => {
    const rag = {
      search: async () => {
        throw new RagScopeRequiredError();
      },
    } as unknown as RAGService;
    const tool = createVectorSearchTool(rag);
    const out = (await tool.execute({ query: "RNN" }, ctx({ uploadUuids: ["u1"] }))) as ToolOutput;
    expect(out.content).toContain("知识库检索失败");
    expect(out.sources).toEqual([]);
  });
});

describe("delegate_to_agent — child inherits the parent scope", () => {
  function delegateTool(captured: Array<Record<string, unknown>>) {
    const fakeLifecycle = {
      has: () => true,
      invokeReentrant: async (_agent: string, _session: string, input: Record<string, unknown>) => {
        captured.push(input);
        return { content: "ok", sources: [], failed: false, artifacts: [], interactions: [] };
      },
    } as unknown as AgentLifecycleManager;
    return createDelegateTool(fakeLifecycle, [{ name: "quiz", description: "出题" }]);
  }

  it("forwards bvids and uploadUuids to the sub-agent (no longer cleared)", async () => {
    const captured: Array<Record<string, unknown>> = [];
    const tool = delegateTool(captured);
    const ctx: ToolRunContext = {
      uid: "u1",
      chatSessionId: "s1",
      scope: { bvids: ["BV1", "BV2"], uploadUuids: ["u1"] },
      collector: new ResultCollector(),
    };
    await tool.execute({ agent: "quiz", message: "出 5 道题" }, ctx);
    const scope = captured[0]?.scope as Record<string, unknown>;
    expect(scope).toEqual({ bvids: ["BV1", "BV2"], uploadUuids: ["u1"] });
  });

  it("keeps an empty parent scope empty (no widening to the whole collection)", async () => {
    const captured: Array<Record<string, unknown>> = [];
    const tool = delegateTool(captured);
    const ctx: ToolRunContext = { uid: "u1", chatSessionId: "s1", scope: {}, collector: new ResultCollector() };
    await tool.execute({ agent: "quiz", message: "出题" }, ctx);
    expect(captured[0]?.scope).toEqual({});
  });
});

// ---------- HTTP entry points ----------

function fakeSessionDocs(): SessionDocumentRepository {
  return {
    save: async () => ({ id: "1", sessionId: "s", filename: "f", sizeBytes: 0, chunkCount: 0, createdAt: 0 }),
    list: async () => [],
    delete: async () => false,
  } as unknown as SessionDocumentRepository;
}

function makeRouteApp(opts: {
  resolveFolderScope?: (uid: string, folderIds: number[]) => Promise<string[]>;
  rag?: { search: (...args: unknown[]) => Promise<Document[]> };
  chat?: ChatService;
}) {
  const searchCalls: unknown[][] = [];
  const rag = {
    getCollectionStats: async () => ({ collectionName: "c", totalChunks: 0, totalVideos: 0, available: true }),
    search: async (...args: unknown[]) => {
      searchCalls.push(args);
      return opts.rag?.search(...args) ?? [];
    },
  } as unknown as RAGService;
  const chat =
    opts.chat ??
    ({
      askStream: async function* () {
        yield { type: "done" };
      },
    } as unknown as ChatService);
  const harness = { runtimeStatus: () => ({}) } as unknown as AgentHarness;
  return {
    searchCalls,
    build: () =>
      buildServer({
        chat,
        harness,
        rag,
        sessionDocs: fakeSessionDocs(),
        ...(opts.resolveFolderScope ? { resolveFolderScope: opts.resolveFolderScope } : {}),
      } as Parameters<typeof buildServer>[0]),
  };
}

describe("POST /chat/search — scope required (fail-closed)", () => {
  it("returns 400 when no scope resolver is wired (never a global search)", async () => {
    const { build, searchCalls } = makeRouteApp({});
    const app = await build();
    try {
      const res = await app.inject({ method: "POST", url: "/chat/search", payload: { query: "RNN" }, headers: { "x-uid": "7" } });
      expect(res.statusCode).toBe(400);
      expect(searchCalls).toHaveLength(0);
    } finally {
      await app.close();
    }
  });

  it("returns 503 when app-kg scope resolution fails", async () => {
    const { build, searchCalls } = makeRouteApp({
      resolveFolderScope: async () => {
        throw new Error("kg down");
      },
    });
    const app = await build();
    try {
      const res = await app.inject({ method: "POST", url: "/chat/search", payload: { query: "RNN" }, headers: { "x-uid": "7" } });
      expect(res.statusCode).toBe(503);
      expect(searchCalls).toHaveLength(0);
    } finally {
      await app.close();
    }
  });

  it("returns 422 when the user has no synced favorite videos", async () => {
    const { build, searchCalls } = makeRouteApp({ resolveFolderScope: async () => [] });
    const app = await build();
    try {
      const res = await app.inject({ method: "POST", url: "/chat/search", payload: { query: "RNN" }, headers: { "x-uid": "7" } });
      expect(res.statusCode).toBe(422);
      expect(res.json().detail).toContain("没有已同步的收藏视频");
      expect(searchCalls).toHaveLength(0);
    } finally {
      await app.close();
    }
  });

  it("searches with the uid-derived bvid scope", async () => {
    const { build, searchCalls } = makeRouteApp({
      resolveFolderScope: async () => ["BV1"],
      rag: { search: async () => [{ text: "a".repeat(300), metadata: { chunkId: "BV1:0", bvid: "BV1", title: "t", url: "u" } }] },
    });
    const app = await build();
    try {
      const res = await app.inject({ method: "POST", url: "/chat/search", payload: { query: "RNN" }, headers: { "x-uid": "7" } });
      expect(res.statusCode).toBe(200);
      expect(res.json().results).toHaveLength(1);
      expect(res.json().results[0].content_preview.endsWith("...")).toBe(true);
      expect(searchCalls[0]?.[2]).toEqual({ bvids: ["BV1"], uid: "7" });
    } finally {
      await app.close();
    }
  });
});

describe("POST /chat/ask/stream — scope resolution before the stream opens", () => {
  function capturingChat(): { chat: ChatService; scopes: unknown[] } {
    const scopes: unknown[] = [];
    const chat = {
      askStream: async function* (req: { scope?: unknown }) {
        scopes.push(req.scope);
        yield { type: "chunk", content: "ok" };
        yield { type: "done" };
      },
    } as unknown as ChatService;
    return { chat, scopes };
  }

  it("rejects an explicit folder scope that app-kg cannot resolve (503, no stream)", async () => {
    const { chat } = capturingChat();
    const { build } = makeRouteApp({
      chat,
      resolveFolderScope: async () => {
        throw new Error("kg down");
      },
    });
    const app = await build();
    try {
      const res = await app.inject({
        method: "POST",
        url: "/chat/ask/stream",
        payload: { query: "hi", folder_ids: [5] },
        headers: { "x-uid": "7" },
      });
      expect(res.statusCode).toBe(503);
      expect(res.headers["content-type"]).toContain("application/json");
    } finally {
      await app.close();
    }
  });

  it("rejects an explicit folder scope that resolved to no videos (422, no stream)", async () => {
    const { chat } = capturingChat();
    const { build } = makeRouteApp({ chat, resolveFolderScope: async () => [] });
    const app = await build();
    try {
      const res = await app.inject({
        method: "POST",
        url: "/chat/ask/stream",
        payload: { query: "hi", folder_ids: [5] },
        headers: { "x-uid": "7" },
      });
      expect(res.statusCode).toBe(422);
    } finally {
      await app.close();
    }
  });

  it("resolves the caller's own favorites when no folder_ids are sent", async () => {
    const { chat, scopes } = capturingChat();
    const calls: Array<{ uid: string; folderIds: number[] }> = [];
    const { build } = makeRouteApp({
      chat,
      resolveFolderScope: async (uid, folderIds) => {
        calls.push({ uid, folderIds });
        return ["BV1"];
      },
    });
    const app = await build();
    try {
      const res = await app.inject({ method: "POST", url: "/chat/ask/stream", payload: { query: "hi" }, headers: { "x-uid": "7" } });
      expect(res.statusCode).toBe(200);
      expect(calls[0]).toEqual({ uid: "7", folderIds: [] });
      expect(scopes[0]).toEqual({ bvids: ["BV1"] });
    } finally {
      await app.close();
    }
  });

  it("never lets the request body widen the bvid scope", async () => {
    const { chat, scopes } = capturingChat();
    const { build } = makeRouteApp({ chat, resolveFolderScope: async () => ["BV1"] });
    const app = await build();
    try {
      const res = await app.inject({
        method: "POST",
        url: "/chat/ask/stream",
        // attacker-supplied bvids must be ignored; only the server-derived scope is used
        payload: { query: "hi", scope: { bvids: ["BV999"], uploadUuids: ["u1"] } },
        headers: { "x-uid": "7" },
      });
      expect(res.statusCode).toBe(200);
      expect(scopes[0]).toEqual({ uploadUuids: ["u1"], bvids: ["BV1"] });
    } finally {
      await app.close();
    }
  });

  it("leaves the turn scope-less when default resolution fails (tool layer then refuses)", async () => {
    const { chat, scopes } = capturingChat();
    const { build } = makeRouteApp({
      chat,
      resolveFolderScope: async () => {
        throw new Error("kg down");
      },
    });
    const app = await build();
    try {
      const res = await app.inject({ method: "POST", url: "/chat/ask/stream", payload: { query: "hi" }, headers: { "x-uid": "7" } });
      expect(res.statusCode).toBe(200);
      expect(scopes[0]).toEqual({});
    } finally {
      await app.close();
    }
  });

  it("requires an identity for an explicit folder scope", async () => {
    const { chat } = capturingChat();
    const { build } = makeRouteApp({ chat, resolveFolderScope: async () => ["BV1"] });
    const app = await build();
    try {
      const res = await app.inject({
        method: "POST",
        url: "/chat/ask/stream",
        payload: { query: "hi", folder_ids: [5] },
      });
      expect(res.statusCode).toBe(401);
    } finally {
      await app.close();
    }
  });
});
