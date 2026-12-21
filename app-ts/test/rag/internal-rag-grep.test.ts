import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { registerInternalRagRoutes } from "../../src/transport/http/routes/internal-rag.js";
import { RagIngestionService } from "../../src/services/rag-ingestion.js";
import type { CloudDocumentText } from "../../src/clients/app-cloud-client.js";
import type { GrepFilter, GrepOutcome } from "../../src/rag/types.js";

const API_KEY = "test-internal-key";

interface BuildOptions {
  outcome?: GrepOutcome;
  error?: Error;
}

function buildApp(opts: BuildOptions = {}) {
  const grepCalls: Array<{ pattern: string; filter: GrepFilter }> = [];
  const rag = {
    cloudStore: { available: true },
    async addCloudContent() {
      return 1;
    },
    async search() {
      return { documents: [], degraded: false };
    },
    async deleteCloudVectors() {},
    async grep(pattern: string, filter: GrepFilter): Promise<GrepOutcome> {
      grepCalls.push({ pattern, filter });
      if (opts.error) throw opts.error;
      return opts.outcome ?? { hits: [], degraded: false };
    },
  };
  const appCloud = {
    async getDocumentText(): Promise<CloudDocumentText> {
      throw new Error("not used");
    },
  };
  const service = new RagIngestionService({ rag, appCloud });
  const app = Fastify();
  registerInternalRagRoutes(app, { apiKey: API_KEY, service });
  return { app, grepCalls };
}

describe("POST /internal/rag/grep", () => {
  it("requires the internal key and maps request fields to the RAG filter", async () => {
    const { app, grepCalls } = buildApp({
      outcome: {
        hits: [
          {
            uploadUuid: "u1",
            title: "文档",
            line: 3,
            snippet: "包含 Error-42",
          },
        ],
        degraded: false,
        totalMatches: 5,
        truncated: true,
      },
    });
    try {
      const unauthorized = await app.inject({
        method: "POST",
        url: "/internal/rag/grep",
        payload: { uid: "42", pattern: "Error-42" },
      });
      expect(unauthorized.statusCode).toBe(401);
      expect(grepCalls).toHaveLength(0);

      const res = await app.inject({
        method: "POST",
        url: "/internal/rag/grep",
        headers: { apikey: API_KEY },
        payload: {
          uid: "42",
          pattern: "Error-42",
          regex: false,
          limit: 10,
          offset: 2,
          uploadUuids: ["u1"],
          excludeUploadUuid: "u9",
        },
      });
      expect(res.statusCode).toBe(200);
      expect(grepCalls[0]).toEqual({
        pattern: "Error-42",
        filter: {
          uid: "42",
          regex: false,
          maxResults: 10,
          offset: 2,
          uploadUuids: ["u1"],
          excludeUploadUuid: "u9",
        },
      });
      expect(res.json()).toEqual({
        hits: [{ uploadUuid: "u1", title: "文档", line: 3, snippet: "包含 Error-42" }],
        total: 5,
        truncated: true,
      });
    } finally {
      await app.close();
    }
  });

  it("validates required fields, booleans, and numeric bounds", async () => {
    const { app, grepCalls } = buildApp();
    try {
      const cases: Array<Record<string, unknown>> = [
        { pattern: "x" },
        { uid: "42" },
        { uid: "42", pattern: "x", regex: "yes" },
        { uid: "42", pattern: "x", limit: 0 },
        { uid: "42", pattern: "x", offset: -1 },
        { uid: "42", pattern: "x", uploadUuids: "u1" },
      ];
      for (const payload of cases) {
        const res = await app.inject({
          method: "POST",
          url: "/internal/rag/grep",
          headers: { apikey: API_KEY },
          payload,
        });
        expect(res.statusCode).toBe(400);
      }
      expect(grepCalls).toHaveLength(0);
    } finally {
      await app.close();
    }
  });

  it("maps degraded/search errors to 503 and scope/parameter errors to 400", async () => {
    const degraded = buildApp({ outcome: { hits: [], degraded: true } });
    try {
      const res = await degraded.app.inject({
        method: "POST",
        url: "/internal/rag/grep",
        headers: { apikey: API_KEY },
        payload: { uid: "42", pattern: "x" },
      });
      expect(res.statusCode).toBe(503);
    } finally {
      await degraded.app.close();
    }

    const failing = buildApp({ error: new Error("正则表达式无效") });
    try {
      const res = await failing.app.inject({
        method: "POST",
        url: "/internal/rag/grep",
        headers: { apikey: API_KEY },
        payload: { uid: "42", pattern: "(bad", regex: true },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().detail).toContain("精确检索参数错误");
    } finally {
      await failing.app.close();
    }
  });
});
