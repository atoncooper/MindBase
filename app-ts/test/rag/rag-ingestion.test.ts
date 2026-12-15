import { describe, expect, it } from "vitest";
import { RagIngestionError, RagIngestionService } from "../../src/services/rag-ingestion.js";
import { RagScopeRequiredError } from "../../src/rag/service.js";
import type { CloudContent } from "../../src/rag/service.js";
import type { Document } from "../../src/rag/types.js";
import type { CloudDocumentText } from "../../src/clients/app-cloud-client.js";
import { config } from "../../src/config/index.js";

/**
 * RagIngestionService (app-cloud → app-ts orchestration) with fake ports:
 *  - ingest: pull full text from app-cloud → shared RAG core → chunk count
 *  - short/empty text → 422; app-cloud failure → 502; vector store down → 503
 *  - delete / search are thin pass-throughs; search maps hits and drops
 *    excludeUploadUuid (similar-files semantics)
 */

interface RagFakeOptions {
  available?: boolean;
  chunks?: number;
  docs?: Document[];
  degraded?: boolean;
  addError?: Error;
  searchError?: Error;
  deleteError?: Error;
}

function fakeRag(opts: RagFakeOptions = {}) {
  const addCalls: CloudContent[] = [];
  const searchCalls: Array<{ query: string; k: number; filter: Record<string, unknown> }> = [];
  const deleteCalls: string[] = [];
  const rag = {
    cloudStore: { available: opts.available ?? true },
    async addCloudContent(doc: CloudContent) {
      addCalls.push(doc);
      if (opts.addError) throw opts.addError;
      return opts.chunks ?? 3;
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
      if (opts.deleteError) throw opts.deleteError;
    },
  };
  return { rag, addCalls, searchCalls, deleteCalls };
}

function fakeAppCloud(text: string | Error, meta: Partial<CloudDocumentText> = {}) {
  const calls: Array<{ uid: string; uploadUuid: string }> = [];
  return {
    calls,
    async getDocumentText(uid: string, uploadUuid: string): Promise<CloudDocumentText> {
      calls.push({ uid, uploadUuid });
      if (text instanceof Error) throw text;
      return {
        uploadUuid,
        uid,
        filename: "架构说明.pdf",
        title: "架构说明",
        mimeType: "application/pdf",
        text,
        ...meta,
      };
    },
  };
}

const LONG_TEXT = "这是一篇足够长的云盘文档正文，用于触发入库核心的切块与向量写入流程。".repeat(5);

function makeService(opts: { rag?: RagFakeOptions; appCloud?: string | Error } = {}) {
  const fake = fakeRag(opts.rag);
  const cloud = fakeAppCloud(opts.appCloud ?? LONG_TEXT);
  const service = new RagIngestionService({ rag: fake.rag, appCloud: cloud });
  return { service, ...fake, cloud };
}

async function failure(promise: Promise<unknown>): Promise<RagIngestionError> {
  const err = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(RagIngestionError);
  return err as RagIngestionError;
}

describe("RagIngestionService.ingest", () => {
  it("pulls the full text from app-cloud then writes it through the shared core", async () => {
    const { service, addCalls, cloud } = makeService({ rag: { chunks: 5 } });

    const result = await service.ingest({ uid: "42", uploadUuid: "u1", sourceType: "pdf" });

    expect(cloud.calls).toEqual([{ uid: "42", uploadUuid: "u1" }]);
    expect(result).toEqual({ uploadUuid: "u1", chunks: 5 });
    expect(addCalls).toHaveLength(1);
    expect(addCalls[0]).toEqual({
      uploadUuid: "u1",
      uid: "42",
      title: "架构说明",
      content: LONG_TEXT.trim(),
      sourceType: "pdf",
    });
  });

  it("falls back to the file name when the drive reports no title", async () => {
    const fake = fakeRag();
    const cloud = fakeAppCloud(LONG_TEXT, { title: "", filename: "原始文件名.pdf" });
    const service = new RagIngestionService({ rag: fake.rag, appCloud: cloud });

    await service.ingest({ uid: "42", uploadUuid: "u1" });

    expect(fake.addCalls[0].title).toBe("原始文件名.pdf");
  });

  it("rejects an empty/too-short document with 422 without touching the RAG core", async () => {
    const { service, addCalls } = makeService({ appCloud: "   短   " });
    const err = await failure(service.ingest({ uid: "42", uploadUuid: "u1" }));
    expect(err.status).toBe(422);
    expect(err.code).toBe("document_too_short");
    expect(addCalls).toHaveLength(0);
  });

  it("maps app-cloud document-text failures to 502", async () => {
    const { service } = makeService({ appCloud: new Error("app-cloud 404") });
    const err = await failure(service.ingest({ uid: "42", uploadUuid: "u1" }));
    expect(err.status).toBe(502);
    expect(err.code).toBe("cloud_unavailable");
    expect(err.message).toContain("app-cloud 404");
  });

  it("fails closed with 503 when the vector store is unavailable", async () => {
    const { service, addCalls, cloud } = makeService({ rag: { available: false } });
    const err = await failure(service.ingest({ uid: "42", uploadUuid: "u1" }));
    expect(err.status).toBe(503);
    expect(err.code).toBe("rag_unavailable");
    // the text is pulled first (a permanent 422 must win over a retryable 503),
    // but the RAG core is never invoked
    expect(cloud.calls).toHaveLength(1);
    expect(addCalls).toHaveLength(0);
  });

  it("maps embedding/write failures to 503", async () => {
    const { service } = makeService({ rag: { addError: new Error("gateway down") } });
    const err = await failure(service.ingest({ uid: "42", uploadUuid: "u1" }));
    expect(err.status).toBe(503);
    expect(err.message).toContain("gateway down");
  });
});

describe("RagIngestionService.delete", () => {
  it("deletes every vector row of one upload", async () => {
    const { service, deleteCalls } = makeService();
    const result = await service.delete("u1");
    expect(result).toEqual({ deleted: true });
    expect(deleteCalls).toEqual(["u1"]);
  });

  it("fails closed with 503 when the store is unavailable", async () => {
    const { service, deleteCalls } = makeService({ rag: { available: false } });
    const err = await failure(service.delete("u1"));
    expect(err.status).toBe(503);
    expect(deleteCalls).toEqual([]);
  });
});

describe("RagIngestionService.search", () => {
  const docs: Document[] = [
    {
      text: "云盘上传后异步解析",
      score: 0.9,
      rerankScore: 0.8,
      metadata: { chunkId: "u1:0", uploadUuid: "u1", title: "架构" },
    },
    {
      text: "向量库存储向量",
      score: 0.7,
      metadata: { chunkId: "u2:1", uploadUuid: "u2", title: "架构" },
    },
    {
      text: "同文件的其他块",
      score: 0.5,
      metadata: { chunkId: "u2:2", uploadUuid: "u2", title: "架构" },
    },
  ];

  it("searches with the mandatory uid scope and maps hits", async () => {
    const { service, searchCalls } = makeService({ rag: { docs } });
    const result = await service.search({ uid: "42", query: "RNN", limit: 3 });

    expect(searchCalls).toHaveLength(1);
    expect(searchCalls[0].query).toBe("RNN");
    expect(searchCalls[0].k).toBe(3);
    expect(searchCalls[0].filter).toEqual({ uid: "42" });
    expect(result.hits).toEqual([
      { uploadUuid: "u1", chunkId: "u1:0", text: "云盘上传后异步解析", score: 0.9, rerankScore: 0.8 },
      { uploadUuid: "u2", chunkId: "u2:1", text: "向量库存储向量", score: 0.7 },
      { uploadUuid: "u2", chunkId: "u2:2", text: "同文件的其他块", score: 0.5 },
    ]);
  });

  it("defaults the limit to config.search.defaultK and passes uploadUuids through", async () => {
    const { service, searchCalls } = makeService({ rag: { docs: [] } });
    await service.search({ uid: "42", query: "RNN", uploadUuids: ["u1", "u2"] });
    expect(searchCalls[0].k).toBe(config.search.defaultK);
    expect(searchCalls[0].filter).toEqual({ uid: "42", uploadUuids: ["u1", "u2"] });
  });

  it("pushes excludeUploadUuid into the filter (similar files)", async () => {
    const { service, searchCalls } = makeService({ rag: { docs } });
    const result = await service.search({ uid: "42", query: "RNN", excludeUploadUuid: "u1" });
    expect(searchCalls[0].filter).toEqual({ uid: "42", excludeUploadUuid: "u1" });
    expect(result.hits.map((hit) => hit.uploadUuid)).toEqual(["u2", "u2"]);
  });

  it("maps degraded retrieval to 503 instead of an empty hit list", async () => {
    const { service } = makeService({ rag: { docs, degraded: true } });
    const err = await failure(service.search({ uid: "42", query: "RNN" }));
    expect(err.status).toBe(503);
    expect(err.code).toBe("rag_unavailable");
    expect(err.message).toContain("检索暂不可用");
  });

  it("maps an unscoped search to 400 and other retrieval failures to 503", async () => {
    const scope = makeService({ rag: { searchError: new RagScopeRequiredError() } });
    const scopeErr = await failure(scope.service.search({ uid: "", query: "RNN" }));
    expect(scopeErr.status).toBe(400);

    const down = makeService({ rag: { searchError: new Error("vector store down") } });
    const downErr = await failure(down.service.search({ uid: "42", query: "RNN" }));
    expect(downErr.status).toBe(503);
  });

  it("fails closed with 503 when the store is unavailable", async () => {
    const { service, searchCalls } = makeService({ rag: { available: false } });
    const err = await failure(service.search({ uid: "42", query: "RNN" }));
    expect(err.status).toBe(503);
    expect(searchCalls).toHaveLength(0);
  });
});
