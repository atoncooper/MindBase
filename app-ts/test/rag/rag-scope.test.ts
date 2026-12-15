import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RAGService, RagScopeRequiredError } from "../../src/rag/service.js";
import type { PgVectorStore } from "../../src/rag/pgvector-store.js";
import { Reranker } from "../../src/rag/rerank.js";
import type {
  Document,
  SearchOutcome,
  VectorSearchOptions,
  VectorSearchResult,
} from "../../src/rag/types.js";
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
 *  - uploadUuids narrows the search to the turn's files, excludeUploadUuid drops one;
 *  - store degradation surfaces as degraded=true (never a silent empty list);
 *  - adaptive over-recall, dedupe/per-document quota, neighbor expansion and the
 *    result cache shape the returned documents;
 *  - vector_search searches the caller's cloud drive and refuses without an identity;
 *  - /chat/search is uid-scoped by construction and answers 503 when degraded.
 */

const embed: EmbeddingsClient = {
  embedDocuments: async (texts: string[]) => texts.map(() => [0.1, 0.2]),
  embedQuery: async () => [0.1, 0.2],
  probeDimension: async () => 2,
};

interface FakeStore {
  calls: VectorSearchOptions[];
  deleteCalls: string[];
  expansionCalls: Array<{ radius: number; maxChunks: number }>;
  writes: number;
  store: PgVectorStore;
}

function fakeStore(
  docs: Document[] = [],
  options: { degraded?: boolean; expanded?: Document[]; failEmbedding?: boolean } = {},
): FakeStore {
  const calls: VectorSearchOptions[] = [];
  const deleteCalls: string[] = [];
  const expansionCalls: Array<{ radius: number; maxChunks: number }> = [];
  let writes = 0;
  const store = {
    table: "cloud_drive_chunks",
    available: true,
    async search(_vector: number[], opts: VectorSearchOptions): Promise<VectorSearchResult> {
      calls.push(opts);
      return { docs, degraded: options.degraded ?? false };
    },
    async expandNeighbors(hits: Document[], opts: { radius: number; maxChunks: number }): Promise<Document[]> {
      expansionCalls.push(opts);
      return options.expanded ?? hits;
    },
    async deleteByUploadUuid(uploadUuid: string): Promise<void> {
      deleteCalls.push(uploadUuid);
    },
    async replaceDocument(rows: unknown[]): Promise<number> {
      writes += 1;
      return rows.length;
    },
    invalidateStats(): void {},
    async getStats() {
      return { totalChunks: 0, totalDocuments: 0, available: true };
    },
  } as unknown as PgVectorStore;
  return {
    calls,
    deleteCalls,
    expansionCalls,
    get writes() {
      return writes;
    },
    store,
  };
}

function makeRag(
  docs: Document[] = [],
  options: { degraded?: boolean; expanded?: Document[]; failingEmbeddings?: boolean } = {},
) {
  const cloud = fakeStore(docs, {
    ...(options.degraded !== undefined ? { degraded: options.degraded } : {}),
    ...(options.expanded !== undefined ? { expanded: options.expanded } : {}),
  });
  const embeddings: EmbeddingsClient = options.failingEmbeddings
    ? {
        embedDocuments: async () => {
          throw new Error("gateway down");
        },
        embedQuery: async () => {
          throw new Error("gateway down");
        },
        probeDimension: async () => 2,
      }
    : embed;
  const rag = new RAGService(embeddings, cloud.store);
  return { rag, cloud };
}

function doc(chunkId: string, uploadUuid: string, chunkIndex: number, text = chunkId): Document {
  return { text, metadata: { chunkId, uploadUuid, chunkIndex, uid: "42" } };
}

const savedRerank = structuredClone(config.rerank);
const savedVector = structuredClone(config.vector);
const savedSearch = structuredClone(config.search);
beforeEach(() => {
  config.rerank.enabled = false;
  config.vector.dedupe.enabled = false;
  config.vector.neighborExpansion.enabled = false;
  config.vector.searchCacheTtlMs = 0;
});
afterEach(() => {
  config.rerank = structuredClone(savedRerank);
  config.vector = structuredClone(savedVector);
  config.search = structuredClone(savedSearch);
  vi.restoreAllMocks();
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
    const outcome = await rag.search("RNN", 5, { uid: "42" });
    expect(outcome).toEqual({ documents: [hit], degraded: false });
    expect(cloud.calls).toHaveLength(1);
    expect(cloud.calls[0]).toEqual({ k: 5, uid: "42", queryText: "RNN" });
  });

  it("narrows the cloud scope by upload_uuid and pushes excludeUploadUuid down", async () => {
    const { rag, cloud } = makeRag();
    await rag.search("RNN", 5, { uid: "42", uploadUuids: ["u1"], excludeUploadUuid: "u9" });
    expect(cloud.calls[0]).toEqual({
      k: 5,
      uid: "42",
      uploadUuids: ["u1"],
      excludeUploadUuid: "u9",
      queryText: "RNN",
    });
  });
});

describe("RAGService.search — degraded retrieval", () => {
  it("propagates store degradation instead of returning an empty list", async () => {
    const { rag, cloud } = makeRag([], { degraded: true });
    const outcome = await rag.search("RNN", 5, { uid: "42" });
    expect(outcome).toEqual({ documents: [], degraded: true });
    // degraded outcomes are not cached: the next call retries the store
    await rag.search("RNN", 5, { uid: "42" });
    expect(cloud.calls).toHaveLength(2);
  });

  it("reports degraded when the query embedding fails", async () => {
    const { rag, cloud } = makeRag([], { failingEmbeddings: true });
    const outcome = await rag.search("RNN", 5, { uid: "42" });
    expect(outcome).toEqual({ documents: [], degraded: true });
    expect(cloud.calls).toHaveLength(0);
  });
});

describe("RAGService.search — adaptive over-recall, dedupe, neighbors, cache", () => {
  it("recalls clamp(k*topNPerK, topNMin, topN) and reranks before slicing k", async () => {
    config.rerank.enabled = true;
    const rerankSpy = vi
      .spyOn(Reranker.prototype, "rerank")
      .mockImplementation(async (_query: string, docs: Document[], topK: number) => docs.slice(0, topK));
    const hits = Array.from({ length: 30 }, (_, i) => doc("u" + i + ":0", "u" + i, 0));
    const { rag, cloud } = makeRag(hits);

    const outcome = await rag.search("RNN", 8, { uid: "42" });
    expect(cloud.calls[0]?.k).toBe(24); // clamp(8*3, 20, 30)
    expect(rerankSpy).toHaveBeenCalledWith("RNN", hits, 24);
    expect(outcome.documents).toHaveLength(8);

    await rag.search("RNN small", 2, { uid: "42" });
    expect(cloud.calls[1]?.k).toBe(20); // clamp(2*3, 20, 30)

    await rag.search("RNN large", 100, { uid: "42" });
    expect(cloud.calls[2]?.k).toBe(30); // clamp(100*3, 20, 30)
  });

  it("drops duplicate chunkIds, near-duplicate texts and excess chunks per document", async () => {
    config.vector.dedupe.enabled = true;
    config.vector.dedupe.maxChunksPerDocument = 3;
    config.vector.dedupe.minTextSimilarity = 0.9;
    const baseText = "云盘上传后异步解析文档并写入向量库用于检索";
    const docs: Document[] = [
      doc("u1:0", "u1", 0, baseText),
      doc("u1:0", "u1", 0, baseText), // duplicate chunkId
      doc("u1:1", "u1", 1, "云盘上传后异步解析文档，并写入向量库！用于检索。"), // near-duplicate text
      doc("u1:2", "u1", 2, "完全不同的另一段正文，讲的是向量索引与召回"),
      doc("u1:3", "u1", 3, "第三段正文，讨论重排阈值与结果去重"),
      doc("u1:4", "u1", 4, "第四段正文，超过每文档配额后应被丢弃"),
      doc("u2:0", "u2", 0, "另一份文档的正文内容"),
    ];
    const { rag } = makeRag(docs);
    const outcome = await rag.search("云盘", 10, { uid: "42" });
    expect(outcome.documents.map((d) => d.metadata.chunkId)).toEqual(["u1:0", "u1:2", "u1:3", "u2:0"]);
  });

  it("expands neighbors around the surviving hits and slices the requested k", async () => {
    config.vector.neighborExpansion.enabled = true;
    config.vector.neighborExpansion.radius = 2;
    config.vector.neighborExpansion.maxChunks = 12;
    const hits = [doc("u1:0", "u1", 0), doc("u1:5", "u1", 5)];
    const expanded = [...hits, doc("u1:1", "u1", 1), doc("u1:6", "u1", 6)];
    const { rag, cloud } = makeRag(hits, { expanded });
    const outcome = await rag.search("RNN", 5, { uid: "42" });
    expect(cloud.expansionCalls).toEqual([{ radius: 2, maxChunks: 12 }]);
    expect(outcome.documents.map((d) => d.metadata.chunkId)).toEqual([
      "u1:0",
      "u1:5",
      "u1:1",
      "u1:6",
    ]);
  });

  it("caches identical searches (TTL/LRU) and clears the cache on write/delete", async () => {
    config.vector.searchCacheTtlMs = 60000;
    config.vector.searchCacheMaxEntries = 8;
    const hit = doc("u1:0", "u1", 0);
    const { rag, cloud } = makeRag([hit]);

    await rag.search("RNN", 5, { uid: "42" });
    const cached = await rag.search("RNN", 5, { uid: "42" });
    expect(cached).toEqual({ documents: [hit], degraded: false });
    expect(cloud.calls).toHaveLength(1);

    // different scope → different cache key
    await rag.search("RNN", 5, { uid: "43" });
    expect(cloud.calls).toHaveLength(2);

    // a write invalidates the cache
    await rag.addCloudContent({
      uploadUuid: "u2",
      uid: "42",
      title: "新文档",
      content: "这是一篇足够长的云盘文档正文，用于触发切块与向量写入流程。".repeat(4),
    });
    await rag.search("RNN", 5, { uid: "42" });
    expect(cloud.calls).toHaveLength(3);

    // a delete invalidates the cache too
    await rag.search("RNN", 5, { uid: "42" });
    expect(cloud.calls).toHaveLength(3);
    await rag.deleteCloudVectors("u2");
    expect(cloud.deleteCalls).toEqual(["u2"]);
    await rag.search("RNN", 5, { uid: "42" });
    expect(cloud.calls).toHaveLength(4);
  });

  it("stores nothing in the cache when vector.searchCacheTtlMs=0", async () => {
    config.vector.searchCacheTtlMs = 0;
    const { rag, cloud } = makeRag([doc("u1:0", "u1", 0)]);
    await rag.search("RNN", 5, { uid: "42" });
    await rag.search("RNN", 5, { uid: "42" });
    expect(cloud.calls).toHaveLength(2);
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
        return { documents: [], degraded: false };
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
        return {
          documents: [{ text: "chunk", metadata: { chunkId: "u1:0", uploadUuid: "u1", title: "t" } }],
          degraded: false,
        };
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
        return { documents: [], degraded: false };
      },
    } as unknown as RAGService;
    const tool = createVectorSearchTool(rag);
    await tool.execute({ query: "总结这份文档" }, ctx({ uploadUuids: ["u1"] }));
    expect(captured[0]).toEqual({ uploadUuids: ["u1"], uid: "7" });
  });

  it("reports degraded retrieval instead of 'no relevant documents'", async () => {
    const rag = {
      search: async () => ({ documents: [], degraded: true }),
    } as unknown as RAGService;
    const tool = createVectorSearchTool(rag);
    const out = (await tool.execute({ query: "RNN" }, ctx({}))) as ToolOutput;
    expect(out.content).toContain("检索暂不可用");
    expect(out.sources).toEqual([]);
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

function makeRouteApp(opts: {
  rag?: { outcome?: SearchOutcome; search?: (...args: unknown[]) => Promise<SearchOutcome> };
  chat?: ChatService;
}) {
  const searchCalls: unknown[][] = [];
  const rag = {
    getCollectionStats: async () => ({ collectionName: "cloud_drive", totalChunks: 0, totalDocuments: 0, available: true }),
    search: async (...args: unknown[]) => {
      searchCalls.push(args);
      if (opts.rag?.search) return opts.rag.search(...args);
      return opts.rag?.outcome ?? { documents: [], degraded: false };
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
        outcome: {
          documents: [
            { text: "a".repeat(config.search.previewChars + 100), metadata: { chunkId: "u1:0", uploadUuid: "u1", title: "t" } },
            { text: "b", metadata: { chunkId: "u1:1", uploadUuid: "u1", title: "t" } },
          ],
          degraded: false,
        },
      },
    });
    const app = await build();
    try {
      const res = await app.inject({ method: "POST", url: "/chat/search", payload: { query: "RNN" }, headers: { "x-uid": "7" } });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.results).toHaveLength(1);
      expect(body.results[0].upload_uuid).toBe("u1");
      // preview length comes from config.search.previewChars
      expect(body.results[0].content_preview.length).toBe(config.search.previewChars + 3);
      expect(body.results[0].content_preview.endsWith("...")).toBe(true);
      expect(searchCalls[0]?.[2]).toEqual({ uid: "7" });
    } finally {
      await app.close();
    }
  });

  it("answers 503 when retrieval is degraded", async () => {
    const { build } = makeRouteApp({ rag: { outcome: { documents: [], degraded: true } } });
    const app = await build();
    try {
      const res = await app.inject({
        method: "POST",
        url: "/chat/search",
        payload: { query: "RNN" },
        headers: { "x-uid": "7" },
      });
      expect(res.statusCode).toBe(503);
      expect(res.json().detail).toContain("检索服务暂不可用");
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
      const res = await app.inject({
        method: "POST",
        url: "/chat/ask/stream",
        payload: { query: "hi" },
        headers: { "x-uid": "7" },
      });
      expect(res.statusCode).toBe(200);
      expect(scopes[0]).toEqual({});
    } finally {
      await app.close();
    }
  });
});
