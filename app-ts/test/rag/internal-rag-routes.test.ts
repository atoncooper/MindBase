import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { registerInternalRagRoutes } from "../../src/transport/http/routes/internal-rag.js";
import { RagIngestionService } from "../../src/services/rag-ingestion.js";
import type { CloudDocumentText } from "../../src/clients/app-cloud-client.js";
import type { CloudContent } from "../../src/rag/service.js";
import type { Document } from "../../src/rag/types.js";
import { config } from "../../src/config/index.js";

/**
 * Route-level tests for POST /internal/rag/{ingest,delete,search}.
 * The service is real; its two ports (RAG core + app-cloud) are offline fakes,
 * so auth, validation, mapping and the exclude filter are all exercised without
 * vector store / embedding gateway / app-cloud.
 */

const API_KEY = "test-internal-key";
const LONG_TEXT = "这是一篇足够长的云盘文档正文，用于触发入库核心的切块与向量写入流程。".repeat(5);

interface BuildOptions {
  apiKey?: string;
  available?: boolean;
  chunks?: number;
  docs?: Document[];
  degraded?: boolean;
  text?: string | Error;
  addError?: Error;
  searchError?: Error;
}

function buildApp(opts: BuildOptions = {}) {
  const addCalls: CloudContent[] = [];
  const searchCalls: Array<{ query: string; k: number; filter: Record<string, unknown> }> = [];
  const deleteCalls: string[] = [];
  const rag = {
    cloudStore: { available: opts.available ?? true },
    async addCloudContent(doc: CloudContent) {
      addCalls.push(doc);
      if (opts.addError) throw opts.addError;
      return opts.chunks ?? 4;
    },
    async search(query: string, k: number, filter: Record<string, unknown>) {
      searchCalls.push({ query, k, filter });
      if (opts.searchError) throw opts.searchError;
      const exclude = typeof filter.excludeUploadUuid === "string" ? filter.excludeUploadUuid : "";
      const documents = (opts.docs ?? []).filter(
        (doc) => exclude.length === 0 || doc.metadata.uploadUuid !== exclude,
      );
      return { documents, degraded: opts.degraded ?? false };
    },
    async deleteCloudVectors(uploadUuid: string) {
      deleteCalls.push(uploadUuid);
    },
  };
  const appCloudCalls: Array<{ uid: string; uploadUuid: string }> = [];
  const appCloud = {
    async getDocumentText(uid: string, uploadUuid: string): Promise<CloudDocumentText> {
      appCloudCalls.push({ uid, uploadUuid });
      const text = opts.text ?? LONG_TEXT;
      if (text instanceof Error) throw text;
      return {
        uploadUuid,
        uid,
        filename: "架构说明.pdf",
        title: "架构说明",
        mimeType: "application/pdf",
        text,
      };
    },
  };
  const service = new RagIngestionService({ rag, appCloud });
  const app = Fastify();
  registerInternalRagRoutes(app, { apiKey: opts.apiKey ?? API_KEY, service });
  return { app, addCalls, searchCalls, deleteCalls, appCloudCalls };
}

async function withApp(
  opts: BuildOptions,
  run: (ctx: ReturnType<typeof buildApp>) => Promise<void>,
): Promise<void> {
  const ctx = buildApp(opts);
  try {
    await run(ctx);
  } finally {
    await ctx.app.close();
  }
}

const auth = { apikey: API_KEY };

describe("internal RAG auth", () => {
  it("answers 503 (fail-closed) when the apikey is not configured", async () => {
    await withApp({ apiKey: "" }, async ({ app, addCalls }) => {
      const res = await app.inject({
        method: "POST",
        url: "/internal/rag/ingest",
        headers: { apikey: "anything" },
        payload: { uid: "42", uploadUuid: "u1" },
      });
      expect(res.statusCode).toBe(503);
      expect(res.json().detail).toContain("未配置");
      expect(addCalls).toHaveLength(0);
    });
  });

  it("rejects a wrong or missing apikey with 401 and never calls the service", async () => {
    await withApp({}, async ({ app, appCloudCalls, addCalls }) => {
      const wrong = await app.inject({
        method: "POST",
        url: "/internal/rag/ingest",
        headers: { apikey: "wrong-key" },
        payload: { uid: "42", uploadUuid: "u1" },
      });
      expect(wrong.statusCode).toBe(401);
      expect(wrong.json().detail).toBe("无效的 apikey");

      const missing = await app.inject({
        method: "POST",
        url: "/internal/rag/delete",
        payload: { uploadUuid: "u1" },
      });
      expect(missing.statusCode).toBe(401);

      expect(appCloudCalls).toHaveLength(0);
      expect(addCalls).toHaveLength(0);
    });
  });
});

describe("internal RAG validation (400)", () => {
  it("requires uid and uploadUuid on ingest", async () => {
    await withApp({}, async ({ app, appCloudCalls }) => {
      const noUid = await app.inject({
        method: "POST",
        url: "/internal/rag/ingest",
        headers: auth,
        payload: { uploadUuid: "u1" },
      });
      expect(noUid.statusCode).toBe(400);
      expect(noUid.json().detail).toContain("uid");

      const noUpload = await app.inject({
        method: "POST",
        url: "/internal/rag/ingest",
        headers: auth,
        payload: { uid: "42" },
      });
      expect(noUpload.statusCode).toBe(400);
      expect(noUpload.json().detail).toContain("uploadUuid");

      const empty = await app.inject({
        method: "POST",
        url: "/internal/rag/ingest",
        headers: auth,
        payload: { uid: "  ", uploadUuid: "u1" },
      });
      expect(empty.statusCode).toBe(400);
      expect(appCloudCalls).toHaveLength(0);
    });
  });

  it("requires uploadUuid on delete", async () => {
    await withApp({}, async ({ app, deleteCalls }) => {
      const res = await app.inject({
        method: "POST",
        url: "/internal/rag/delete",
        headers: auth,
        payload: {},
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().detail).toContain("uploadUuid");
      expect(deleteCalls).toHaveLength(0);
    });
  });

  it("requires uid and query on search", async () => {
    await withApp({}, async ({ app, searchCalls }) => {
      const noQuery = await app.inject({
        method: "POST",
        url: "/internal/rag/search",
        headers: auth,
        payload: { uid: "42" },
      });
      expect(noQuery.statusCode).toBe(400);
      expect(noQuery.json().detail).toContain("query");

      const noUid = await app.inject({
        method: "POST",
        url: "/internal/rag/search",
        headers: auth,
        payload: { query: "RNN" },
      });
      expect(noUid.statusCode).toBe(400);
      expect(noUid.json().detail).toContain("uid");
      expect(searchCalls).toHaveLength(0);
    });
  });

  it("rejects a non-positive limit or malformed uploadUuids", async () => {
    await withApp({}, async ({ app, searchCalls }) => {
      const badLimit = await app.inject({
        method: "POST",
        url: "/internal/rag/search",
        headers: auth,
        payload: { uid: "42", query: "RNN", limit: 0 },
      });
      expect(badLimit.statusCode).toBe(400);

      const badUuids = await app.inject({
        method: "POST",
        url: "/internal/rag/search",
        headers: auth,
        payload: { uid: "42", query: "RNN", uploadUuids: "u1" },
      });
      expect(badUuids.statusCode).toBe(400);
      expect(searchCalls).toHaveLength(0);
    });
  });
});

describe("internal RAG success paths", () => {
  it("ingests a document: pulls text and returns the chunk count", async () => {
    await withApp({ chunks: 4 }, async ({ app, appCloudCalls, addCalls }) => {
      const res = await app.inject({
        method: "POST",
        url: "/internal/rag/ingest",
        headers: auth,
        payload: { uid: "42", uploadUuid: "u1", sourceType: "pdf" },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ uploadUuid: "u1", chunks: 4 });
      expect(appCloudCalls).toEqual([{ uid: "42", uploadUuid: "u1" }]);
      expect(addCalls[0]).toMatchObject({
        uploadUuid: "u1",
        uid: "42",
        title: "架构说明",
        sourceType: "pdf",
      });
    });
  });

  it("deletes the vectors of one upload", async () => {
    await withApp({}, async ({ app, deleteCalls }) => {
      const res = await app.inject({
        method: "POST",
        url: "/internal/rag/delete",
        headers: auth,
        payload: { uploadUuid: "u1" },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ deleted: true });
      expect(deleteCalls).toEqual(["u1"]);
    });
  });

  it("searches with the uid scope, maps hits and drops excludeUploadUuid", async () => {
    const docs: Document[] = [
      {
        text: "被排除的同一个文件",
        score: 0.9,
        metadata: { chunkId: "u1:0", uploadUuid: "u1" },
      },
      {
        text: "相似文件块",
        score: 0.8,
        rerankScore: 0.7,
        metadata: { chunkId: "u2:0", uploadUuid: "u2", title: "相似文档" },
      },
    ];
    await withApp({ docs }, async ({ app, searchCalls }) => {
      const res = await app.inject({
        method: "POST",
        url: "/internal/rag/search",
        headers: auth,
        payload: {
          uid: "42",
          query: "云盘架构",
          limit: 5,
          uploadUuids: ["u1", "u2"],
          excludeUploadUuid: "u1",
        },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({
        hits: [
          {
            uploadUuid: "u2",
            chunkId: "u2:0",
            text: "相似文件块",
            score: 0.8,
            rerankScore: 0.7,
          },
        ],
      });
      expect(searchCalls).toEqual([
        {
          query: "云盘架构",
          k: 5,
          filter: { uid: "42", uploadUuids: ["u1", "u2"], excludeUploadUuid: "u1" },
        },
      ]);
    });
  });

  it("defaults the search limit to config.search.defaultK", async () => {
    await withApp({}, async ({ app, searchCalls }) => {
      const res = await app.inject({
        method: "POST",
        url: "/internal/rag/search",
        headers: auth,
        payload: { uid: "42", query: "RNN" },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ hits: [] });
      expect(searchCalls[0].k).toBe(config.search.defaultK);
      expect(searchCalls[0].filter).toEqual({ uid: "42" });
    });
  });
});

describe("internal RAG failure mapping", () => {
  it("maps a too-short document body to 422", async () => {
    await withApp({ text: "   " }, async ({ app, addCalls }) => {
      const res = await app.inject({
        method: "POST",
        url: "/internal/rag/ingest",
        headers: auth,
        payload: { uid: "42", uploadUuid: "u1" },
      });
      expect(res.statusCode).toBe(422);
      expect(res.json().detail).toContain("过短");
      expect(addCalls).toHaveLength(0);
    });
  });

  it("maps app-cloud document-text failures to 502", async () => {
    await withApp({ text: new Error("boom") }, async ({ app }) => {
      const res = await app.inject({
        method: "POST",
        url: "/internal/rag/ingest",
        headers: auth,
        payload: { uid: "42", uploadUuid: "u1" },
      });
      expect(res.statusCode).toBe(502);
      expect(res.json().detail).toContain("boom");
    });
  });

  it("maps degraded retrieval to 503 (never an empty hit list)", async () => {
    await withApp({ degraded: true }, async ({ app }) => {
      const res = await app.inject({
        method: "POST",
        url: "/internal/rag/search",
        headers: auth,
        payload: { uid: "42", query: "RNN" },
      });
      expect(res.statusCode).toBe(503);
      expect(res.json().detail).toContain("检索暂不可用");
    });
  });

  it("maps an unavailable vector store to 503 on every endpoint", async () => {
    await withApp({ available: false }, async ({ app }) => {
      const ingest = await app.inject({
        method: "POST",
        url: "/internal/rag/ingest",
        headers: auth,
        payload: { uid: "42", uploadUuid: "u1" },
      });
      expect(ingest.statusCode).toBe(503);

      const del = await app.inject({
        method: "POST",
        url: "/internal/rag/delete",
        headers: auth,
        payload: { uploadUuid: "u1" },
      });
      expect(del.statusCode).toBe(503);

      const search = await app.inject({
        method: "POST",
        url: "/internal/rag/search",
        headers: auth,
        payload: { uid: "42", query: "RNN" },
      });
      expect(search.statusCode).toBe(503);
    });
  });

  it("maps embedding/write failures to 503", async () => {
    await withApp({ addError: new Error("embedding gateway down") }, async ({ app }) => {
      const res = await app.inject({
        method: "POST",
        url: "/internal/rag/ingest",
        headers: auth,
        payload: { uid: "42", uploadUuid: "u1" },
      });
      expect(res.statusCode).toBe(503);
      expect(res.json().detail).toContain("embedding gateway down");
    });
  });
});
