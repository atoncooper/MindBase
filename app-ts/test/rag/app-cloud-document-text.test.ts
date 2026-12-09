import { afterEach, describe, expect, it, vi } from "vitest";
import { AppCloudClient, AppCloudError } from "../../src/clients/app-cloud-client.js";

/**
 * Offline transport tests for AppCloudClient.getDocumentText
 * (app-cloud's GET /internal/cloud/document-text, apikey + X-Uid guarded).
 * fetch is stubbed, so URL/header shape, payload normalization and error
 * mapping are covered without a Go service.
 */

const BASE = "http://cloud.test:8007/";
const UUID = "1f2e3d4c-5b6a-4789-8abc-def012345678";
const TEXT = "第一段：云盘文档全文。\n\n第二段：app-ts 负责切块与向量化。";

function stubFetch(status: number, body: unknown) {
  const fn = vi.fn(async () =>
    new Response(body === undefined ? null : JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    }),
  );
  vi.stubGlobal("fetch", fn);
  return fn;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("AppCloudClient.getDocumentText", () => {
  it("calls /internal/cloud/document-text with encoded query and the identity headers", async () => {
    const fetchMock = stubFetch(200, {
      upload_uuid: UUID,
      uid: "42",
      filename: "架构说明.pdf",
      title: "云盘架构",
      mime_type: "application/pdf",
      content_hash: "abc123",
      text: TEXT,
    });
    const client = new AppCloudClient({ baseUrl: BASE, apiKey: "internal-key", timeoutMs: 800 });
    const doc = await client.getDocumentText("42", UUID);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    const parsed = new URL(url);
    expect(parsed.origin).toBe("http://cloud.test:8007");
    expect(parsed.pathname).toBe("/internal/cloud/document-text");
    expect(parsed.searchParams.get("uid")).toBe("42");
    expect(parsed.searchParams.get("upload_uuid")).toBe(UUID);
    const headers = new Headers(init.headers);
    expect(headers.get("apikey")).toBe("internal-key");
    expect(headers.get("X-Uid")).toBe("42");
    expect(init.method).toBe("GET");

    expect(doc).toEqual({
      uploadUuid: UUID,
      uid: "42",
      filename: "架构说明.pdf",
      title: "云盘架构",
      mimeType: "application/pdf",
      contentHash: "abc123",
      text: TEXT,
    });
  });

  it("omits contentHash when absent and defaults missing display fields", async () => {
    stubFetch(200, { upload_uuid: UUID, text: "正文" });
    const client = new AppCloudClient({ baseUrl: BASE, apiKey: "internal-key", timeoutMs: 800 });
    const doc = await client.getDocumentText("42", UUID);

    expect(doc.uploadUuid).toBe(UUID);
    expect(doc.uid).toBe("42");
    expect(doc.filename).toBe("");
    expect(doc.title).toBe("");
    expect(doc.mimeType).toBe("");
    expect(doc.contentHash).toBeUndefined();
    expect(doc.text).toBe("正文");
  });

  it("tolerates camelCase keys and a numeric uid on the wire", async () => {
    stubFetch(200, {
      uploadUuid: UUID,
      uid: 99,
      filename: "a.md",
      title: "文档",
      mimeType: "text/markdown",
      contentHash: "h1",
      text: "内容",
    });
    const client = new AppCloudClient({ baseUrl: BASE, apiKey: "internal-key", timeoutMs: 800 });
    const doc = await client.getDocumentText("42", UUID);

    expect(doc.uploadUuid).toBe(UUID);
    expect(doc.uid).toBe("99");
    expect(doc.mimeType).toBe("text/markdown");
    expect(doc.contentHash).toBe("h1");
  });

  it("maps a service failure to AppCloudError with status and detail", async () => {
    stubFetch(404, { detail: "文档不存在或未解析" });
    const client = new AppCloudClient({ baseUrl: BASE, apiKey: "internal-key", timeoutMs: 800 });
    const err = await client.getDocumentText("42", UUID).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(AppCloudError);
    expect((err as AppCloudError).status).toBe(404);
    expect((err as AppCloudError).message).toContain("文档不存在或未解析");
  });

  it("wraps network failures in AppCloudError", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("connect ECONNREFUSED")));
    const client = new AppCloudClient({ baseUrl: BASE, apiKey: "internal-key", timeoutMs: 800 });
    const err = await client.getDocumentText("42", UUID).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(AppCloudError);
    expect((err as AppCloudError).message).toContain("ECONNREFUSED");
  });
});
