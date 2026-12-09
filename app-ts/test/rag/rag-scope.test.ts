import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { RAGService, RagScopeRequiredError } from "../../src/rag/service.js";
import type { MilvusStore, SearchOptions } from "../../src/rag/milvus.js";
import type { Document } from "../../src/rag/types.js";
import type { EmbeddingsClient } from "../../src/llm/embeddings.js";
import { createVectorSearchTool, NO_SCOPE_MESSAGE } from "../../src/tools/chat/vector-search.js";
import { createDelegateTool } from "../../src/tools/harness/delegate.js";
import { ResultCollector, type ToolRunContext } from "../../src/context/types.js";
import type { ToolOutput } from "../../src/tools/base.js";
import { config } from "../../src/config/index.js";
import { buildServer } from "../../src/transport/http/server.js";
import type { ChatService } from "../../src/services/chat.js";
import type { AgentHarness } from "../../src/harness/app.js";
import type { SessionDocumentRepository } from "../../src/repository/session-docs.js";
import type { AgentLifecycleManager } from "../../src/agent/lifecycle.js";

/**
 * Cloud-only RAG (the Bilibili video corpus was removed):
 *  - retrieval is always uid-scoped (fail-closed without an identity);
 *  - uploadUuids may narrow the search to the turn's files;
 *  - vector_search searches the caller's cloud drive and refuses without an identity;
 *  - delegated sub-agents inherit the cloud-file scope;
 *  - /chat/search is uid-scoped by construction.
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

function fakeStore(docs: Document[] = []): FakeStore {
  const calls: SearchOptions[] = [];
  const store = {
    collection: "cloud_drive",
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

function makeRag(docs: Document[] = []) {
  const cloud = fakeStore(docs);
  const rag = new RAGService(embed, cloud.store);
  return { rag, cloud };
}

const savedRerank = structuredClone(config.rerank);
beforeEach(() => {
  config.rerank.enabled = false;
});
afterEach(() => {
  config.rerank = structuredClone(savedRerank);
});

describe("RAGService.search — uid scope is required (fail-closed)", () => {
  it("rejects a search without uid and touches no store", async () => {
    const { rag, cloud } = makeRag();
    await expect(rag.search("RNN", 5, {})).rejects.toBeInstanceOf(RagScopeRequiredError);
    await expect(rag.search("RNN", 5)).rejects.toBeInstanceOf(RagScopeRequiredError);
    await expect(rag.search("RNN", 5, { uid: "" })).rejects.toBeInstanceOf(RagScopeRequiredError);
    expect(cloud.calls).toHaveLength(0);
  });

  it("queries the cloud store with a uid filter", async () => {
    const hit: Document = { text: "cloud", metadata: { chunkId: "u1:0", uploadUuid: "u1" } };
    const { rag, cloud } = makeRag([hit]);
    const docs = await rag.search("RNN", 5, { uid: "42" });
    expect(docs).toHaveLength(1);
    expect(cloud.calls).toHaveLength(1);
    expect(cloud.calls[0]?.filterExpr).toBe("uid == 42");
  });

  it("narrows the cloud scope by upload_uuid", async () => {
    const { rag, cloud } = makeRag();
    await rag.search("RNN", 5, { uid: "42", uploadUuids: ["u1"] });
    expect(cloud.calls[0]?.filterExpr).toBe('uid == 42 && upload_uuid in ["u1"]');
  });
});

describe("vector_search tool — cloud only", () => {
  const ctx = (scope: ToolRunContext["scope"], uid: string | undefined = "7"): ToolRunContext => ({
    uid,
    chatSessionId: "s1",
    scope,
    collector: new ResultCollector(),
  });

  it("returns an explicit refusal without an identity and never calls RAG", async () => {
    let called = 0;
    const rag = {
      search: async () => {
        called += 1;
        return [];
      },
    } as unknown as RAGService;
    const tool = createVectorSearchTool(rag);
    const out = (await tool.execute({ query: "RNN 是什么" }, { ...ctx({}), uid: undefined })) as ToolOutput;
    expect(out.content).toBe(NO_SCOPE_MESSAGE);
    expect(out.content).toContain("已拒绝检索");
    expect(called).toBe(0);
  });

  it("searches the caller's cloud drive (uid scope)", async () => {
    const captured: Array<Record<string, unknown>> = [];
    const rag = {
      search: async (_q: string, _k: number, filter: Record<string, unknown>) => {
        captured.push(filter);
        return [{ text: "chunk", metadata: { chunkId: "u1:0", uploadUuid: "u1", title: "t" } }];
      },
    } as unknown as RAGService;
    const tool = createVectorSearchTool(rag);
    const out = (await tool.execute({ query: "RNN" }, ctx({}))) as ToolOutput;
    expect(out.content).toContain("检索到 1 条相关内容");
    expect(captured[0]).toEqual({ uid: "7" });
  });

  it("passes an upload_uuid scope down to the RAG service", async () => {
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
    expect(out.content).toContain("云盘检索失败");
    expect(out.sources).toEqual([]);
  });
});

describe("delegate_to_agent — child inherits the cloud-file scope", () => {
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

  it("forwards uploadUuids to the sub-agent", async () => {
    const captured: Array<Record<string, unknown>> = [];
    const tool = delegateTool(captured);
    const ctx: ToolRunContext = {
      uid: "u1",
      chatSessionId: "s1",
      scope: { uploadUuids: ["u1"] },
      collector: new ResultCollector(),
    };
    await tool.execute({ agent: "quiz", message: "出 5 道题" }, ctx);
    expect(captured[0]?.scope).toEqual({ uploadUuids: ["u1"] });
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

function makeRouteApp(opts: { rag?: { search: (...args: unknown[]) => Promise<Document[]> }; chat?: ChatService }) {
  const searchCalls: unknown[][] = [];
  const rag = {
    getCollectionStats: async () => ({ collectionName: "cloud_drive", totalChunks: 0, totalDocuments: 0, available: true }),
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
      } as Parameters<typeof buildServer>[0]),
  };
}

describe("POST /chat/search — uid scoped cloud search", () => {
  it("returns 401 without identity", async () => {
    const { build, searchCalls } = makeRouteApp({});
    const app = await build();
    try {
      const res = await app.inject({ method: "POST", url: "/chat/search", payload: { query: "RNN" } });
      expect(res.statusCode).toBe(401);
      expect(searchCalls).toHaveLength(0);
    } finally {
      await app.close();
    }
  });

  it("searches the caller's cloud documents and dedupes per upload_uuid", async () => {
    const { build, searchCalls } = makeRouteApp({
      rag: {
        search: async () => [
          { text: "a".repeat(300), metadata: { chunkId: "u1:0", uploadUuid: "u1", title: "t" } },
          { text: "b", metadata: { chunkId: "u1:1", uploadUuid: "u1", title: "t" } },
        ],
      },
    });
    const app = await build();
    try {
      const res = await app.inject({ method: "POST", url: "/chat/search", payload: { query: "RNN" }, headers: { "x-uid": "7" } });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.results).toHaveLength(1);
      expect(body.results[0].upload_uuid).toBe("u1");
      expect(body.results[0].content_preview.endsWith("...")).toBe(true);
      expect(searchCalls[0]?.[2]).toEqual({ uid: "7" });
    } finally {
      await app.close();
    }
  });
});

describe("POST /chat/ask/stream — cloud-file scope only", () => {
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

  it("passes the upload_uuid scope through and keeps folder_ids as a no-op", async () => {
    const { chat, scopes } = capturingChat();
    const { build } = makeRouteApp({ chat });
    const app = await build();
    try {
      const res = await app.inject({
        method: "POST",
        url: "/chat/ask/stream",
        payload: { query: "hi", folder_ids: [5], scope: { uploadUuids: ["u1"], bvids: ["BV1"] } },
        headers: { "x-uid": "7" },
      });
      expect(res.statusCode).toBe(200);
      // only the cloud-file scope survives; folder/bvid fields are ignored
      expect(scopes[0]).toEqual({ uploadUuids: ["u1"] });
    } finally {
      await app.close();
    }
  });

  it("allows a scope-less turn (non-retrieval conversation)", async () => {
    const { chat, scopes } = capturingChat();
    const { build } = makeRouteApp({ chat });
    const app = await build();
    try {
      const res = await app.inject({ method: "POST", url: "/chat/ask/stream", payload: { query: "hi" }, headers: { "x-uid": "7" } });
      expect(res.statusCode).toBe(200);
      expect(scopes[0]).toEqual({});
    } finally {
      await app.close();
    }
  });
});
