import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { config } from "../../src/config/index.js";
import type { EmbeddingsClient } from "../../src/llm/embeddings.js";
import type { PgVectorStore } from "../../src/rag/pgvector-store.js";
import { RAGService, RagScopeRequiredError } from "../../src/rag/service.js";
import type {
  Document,
  GrepOptions,
  NodeSearchOptions,
  RagNodeHit,
  VectorSearchOptions,
  VectorSearchResult,
} from "../../src/rag/types.js";

const embed: EmbeddingsClient = {
  embedDocuments: async (texts: string[]) => texts.map(() => [0.1, 0.2]),
  embedQuery: async () => [0.1, 0.2],
  probeDimension: async () => 2,
};

const savedVector = structuredClone(config.vector);
const savedSearch = structuredClone(config.search);
const savedRerank = structuredClone(config.rerank);

beforeEach(() => {
  config.rerank.enabled = false;
  config.vector.dedupe.enabled = false;
  config.vector.neighborExpansion.enabled = false;
  config.vector.searchCacheTtlMs = 0;
  config.vector.nodes.enabled = true;
  config.vector.nodes.routeTopN = 8;
  config.vector.nodes.fallbackMinHits = 2;
});
afterEach(() => {
  config.vector = structuredClone(savedVector);
  config.search = structuredClone(savedSearch);
  config.rerank = structuredClone(savedRerank);
});

function doc(chunkId: string, uploadUuid: string, chunkIndex: number): Document {
  return { text: chunkId, metadata: { chunkId, uploadUuid, chunkIndex, uid: "42" } };
}

function nodeHit(overrides: Partial<RagNodeHit> = {}): RagNodeHit {
  return {
    uploadUuid: "u1",
    nodeId: "n0",
    title: "文档",
    sectionPath: "第一章",
    summary: "摘要",
    keywords: ["关键词"],
    chunkStart: 0,
    chunkEnd: 1,
    score: 0.5,
    ...overrides,
  };
}

interface FakeStoreOptions {
  nodes?: RagNodeHit[];
  searchNodesError?: boolean;
  searchImpl?: (vector: number[], opts: VectorSearchOptions) => Promise<VectorSearchResult>;
  grepImpl?: (opts: GrepOptions) => Promise<{ rows: Array<Record<string, unknown>>; degraded: boolean }>;
}

function makeService(opts: FakeStoreOptions = {}) {
  const searchCalls: VectorSearchOptions[] = [];
  const nodeCalls: NodeSearchOptions[] = [];
  const grepCalls: GrepOptions[] = [];
  const store = {
    table: "cloud_drive_chunks",
    available: true,
    async search(vector: number[], searchOpts: VectorSearchOptions): Promise<VectorSearchResult> {
      searchCalls.push(searchOpts);
      if (opts.searchImpl) return opts.searchImpl(vector, searchOpts);
      return { docs: [], degraded: false };
    },
    async searchNodes(_vector: number[], nodeOpts: NodeSearchOptions): Promise<{ nodes: RagNodeHit[] }> {
      nodeCalls.push(nodeOpts);
      if (opts.searchNodesError) throw new Error("node store down");
      return { nodes: opts.nodes ?? [] };
    },
    async expandNeighbors(docs: Document[]): Promise<Document[]> {
      return docs;
    },
    async grep(grepOpts: GrepOptions): Promise<{ rows: Array<Record<string, unknown>>; degraded: boolean }> {
      grepCalls.push(grepOpts);
      if (opts.grepImpl) return opts.grepImpl(grepOpts);
      return { rows: [], degraded: false };
    },
    async replaceDocument(rows: unknown[]): Promise<number> {
      return rows.length;
    },
    async loadNodeSummaries(): Promise<unknown[]> {
      return [];
    },
    async deleteByUploadUuid(): Promise<void> {},
    invalidateStats(): void {},
    async getStats() {
      return { totalChunks: 0, totalDocuments: 0, available: true };
    },
  } as unknown as PgVectorStore;
  const rag = new RAGService(embed, store, undefined, { nodes: {} });
  return { rag, searchCalls, nodeCalls, grepCalls };
}

describe("RAGService section-node routing", () => {
  it("routes to node ranges and falls back to global when scoped hits are sparse", async () => {
    const scoped = doc("u1:0", "u1", 0);
    const global = doc("u2:9", "u2", 9);
    const { rag, searchCalls, nodeCalls } = makeService({
      nodes: [nodeHit()],
      searchImpl: async (_vector, opts) =>
        opts.nodeRanges ? { docs: [scoped], degraded: false } : { docs: [global], degraded: false },
    });
    const outcome = await rag.search("query", 5, { uid: "42" });
    expect(nodeCalls).toHaveLength(1);
    expect(nodeCalls[0]).toEqual({ k: 8, uid: "42", queryText: "query" });
    expect(searchCalls).toHaveLength(2);
    expect(searchCalls[0].nodeRanges).toEqual([{ uploadUuid: "u1", chunkStart: 0, chunkEnd: 1 }]);
    expect(searchCalls[1].nodeRanges).toBeUndefined();
    expect(outcome.degraded).toBe(false);
    expect(outcome.documents.map((item) => item.metadata.chunkId)).toEqual(["u1:0", "u2:9"]);
  });

  it("does not run the global fallback when scoped hits reach the threshold", async () => {
    const scoped = [doc("u1:0", "u1", 0), doc("u1:1", "u1", 1)];
    const { rag, searchCalls } = makeService({
      nodes: [nodeHit()],
      searchImpl: async (_vector, opts) =>
        opts.nodeRanges ? { docs: scoped, degraded: false } : { docs: [doc("u9:0", "u9", 0)], degraded: false },
    });
    const outcome = await rag.search("query", 5, { uid: "42" });
    expect(searchCalls).toHaveLength(1);
    expect(outcome.documents.map((item) => item.metadata.chunkId)).toEqual(["u1:0", "u1:1"]);
  });

  it("falls back to global retrieval when node routing throws", async () => {
    const { rag, searchCalls } = makeService({
      searchNodesError: true,
      searchImpl: async () => ({ docs: [doc("u1:0", "u1", 0)], degraded: false }),
    });
    const outcome = await rag.search("query", 5, { uid: "42" });
    expect(searchCalls).toHaveLength(1);
    expect(searchCalls[0].nodeRanges).toBeUndefined();
    expect(outcome.documents).toHaveLength(1);
  });

  it("uses the global result when the scoped search reports degraded", async () => {
    const global = doc("u2:0", "u2", 0);
    const { rag, searchCalls } = makeService({
      nodes: [nodeHit()],
      searchImpl: async (_vector, opts) =>
        opts.nodeRanges ? { docs: [], degraded: true } : { docs: [global], degraded: false },
    });
    const outcome = await rag.search("query", 5, { uid: "42" });
    expect(searchCalls).toHaveLength(2);
    expect(outcome).toEqual({ documents: [global], degraded: false });
  });
});

describe("RAGService.grep", () => {
  it("rejects a missing uid and short-circuits an empty pattern", async () => {
    const { rag, grepCalls } = makeService();
    await expect(rag.grep("x", {})).rejects.toBeInstanceOf(RagScopeRequiredError);
    await expect(rag.grep("   ", { uid: "42" })).resolves.toEqual({ hits: [], degraded: false });
    expect(grepCalls).toHaveLength(0);
  });

  it("passes scope filters and formats line/snippet hits", async () => {
    const rows = [
      {
        uploadUuid: "u1",
        chunkId: "c1",
        chunkIndex: 1,
        title: "文档",
        sectionPath: "第一章",
        bodyText: "第一行\n包含 Error-42 错误码",
      },
    ];
    const { rag, grepCalls } = makeService({ grepImpl: async () => ({ rows, degraded: false }) });
    const outcome = await rag.grep("error-42", {
      uid: "42",
      uploadUuids: ["u1"],
      excludeUploadUuid: "u9",
      maxResults: 7,
    });
    expect(grepCalls[0]).toEqual({
      uid: "42",
      pattern: "error-42",
      regex: false,
      maxResults: 7,
      offset: 0,
      uploadUuids: ["u1"],
      excludeUploadUuid: "u9",
    });
    expect(outcome).toEqual({
      degraded: false,
      totalMatches: 1,
      hits: [
        {
          uploadUuid: "u1",
          chunkId: "c1",
          chunkIndex: 1,
          title: "文档",
          sectionPath: "第一章",
          line: 2,
          snippet: "包含 Error-42 错误码",
        },
      ],
    });
  });

  it("expands document-level matches, reports totals and truncation, and passes offset", async () => {
    const { rag, grepCalls } = makeService({
      grepImpl: async () => ({
        documents: [
          {
            uploadUuid: "u1",
            title: "文档",
            line: 1,
            bodyText: "第一行 needle",
          },
        ],
        rows: [],
        totalDocumentMatches: 3,
        totalChunkMatches: 0,
        degraded: false,
      }),
    });
    const outcome = await rag.grep("needle", { uid: "42", maxResults: 1, offset: 2 });
    expect(grepCalls[0]).toMatchObject({ offset: 2, maxResults: 1 });
    expect(outcome).toEqual({
      degraded: false,
      totalMatches: 3,
      truncated: true,
      hits: [
        {
          uploadUuid: "u1",
          title: "文档",
          line: 1,
          snippet: "第一行 needle",
        },
      ],
    });
  });

  it("rejects invalid regex and propagates degraded grep results", async () => {
    const { rag } = makeService({
      grepImpl: async () => ({ rows: [], degraded: true }),
    });
    await expect(rag.grep("(bad", { uid: "42", regex: true })).rejects.toThrow("正则表达式无效");
    await expect(rag.grep("needle", { uid: "42" })).resolves.toEqual({ hits: [], degraded: true });

    const { rag: invalidRag } = makeService({
      grepImpl: async () => ({
        documents: [],
        rows: [],
        totalDocumentMatches: 0,
        totalChunkMatches: 0,
        degraded: false,
        invalidPattern: true,
      }),
    });
    await expect(invalidRag.grep("x(?=y)", { uid: "42", regex: true })).rejects.toThrow(
      "PostgreSQL 不支持",
    );
  });
});
