import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { config } from "../../src/config/index.js";
import {
  GatewayEmbeddings,
  createGatewayModel,
  defaultModelOptions,
  isAiGatewayConfigured,
  resolveAiGatewayConfig,
  resolveEmbeddingsConfig,
} from "../../src/infra/ai-gateway.js";

/**
 * Offline tests for the AI gateway connection layer: config resolution, the
 * model factory and the embedding HTTP client. No network: the model factory
 * only builds an SDK model object, and the embedding client talks to a stubbed
 * global fetch.
 */

const saved = {
  aiGateway: { ...config.aiGateway },
  llm: { ...config.llm },
  embedding: { ...config.embedding },
};

const GATEWAY = {
  baseUrl: "https://gateway.test/v1",
  apiKey: "test-gateway-key",
};

beforeEach(() => {
  config.aiGateway.baseUrl = GATEWAY.baseUrl;
  config.aiGateway.apiKey = GATEWAY.apiKey;
  config.llm.model = "test/llm-model";
  config.llm.temperature = 0.42;
  config.embedding.model = "test-embedding-model";
  config.embedding.batchSize = 2;
});

afterEach(() => {
  Object.assign(config.aiGateway, saved.aiGateway);
  Object.assign(config.llm, saved.llm);
  Object.assign(config.embedding, saved.embedding);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

interface CapturedCall {
  url: string;
  init?: RequestInit;
}

function stubGateway(handler: (body: { model: string; input: string[] }, call: CapturedCall) => Response) {
  const calls: CapturedCall[] = [];
  const impl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const call: CapturedCall = { url: String(input), init };
    calls.push(call);
    const body = JSON.parse(String(init?.body ?? "{}")) as { model: string; input: string[] };
    return handler(body, call);
  });
  vi.stubGlobal("fetch", impl);
  return { calls, impl };
}

describe("gateway config resolution", () => {
  it("reads baseUrl/apiKey from config and honors explicit overrides", () => {
    expect(resolveAiGatewayConfig()).toEqual(GATEWAY);
    expect(resolveAiGatewayConfig({ baseUrl: "http://override.test/v1" })).toEqual({
      baseUrl: "http://override.test/v1",
      apiKey: GATEWAY.apiKey,
    });
    expect(isAiGatewayConfigured()).toBe(true);

    config.aiGateway.apiKey = "";
    expect(isAiGatewayConfigured()).toBe(false);
    expect(resolveAiGatewayConfig().apiKey).toBe("");
  });

  it("resolves the embedding model/batch knobs together with the gateway endpoint", () => {
    expect(resolveEmbeddingsConfig()).toEqual({
      ...GATEWAY,
      model: "test-embedding-model",
      batchSize: 2,
      timeoutMs: 60_000,
    });
    expect(resolveEmbeddingsConfig({ model: "other-model", batchSize: 5, timeoutMs: 1234 })).toMatchObject({
      model: "other-model",
      batchSize: 5,
      timeoutMs: 1234,
      baseUrl: GATEWAY.baseUrl,
      apiKey: GATEWAY.apiKey,
    });
  });

  it("defaultModelOptions uses llm.temperature and the chat purpose by default", () => {
    expect(defaultModelOptions()).toEqual({ purpose: "chat", uid: undefined, temperature: 0.42 });
    expect(defaultModelOptions({ purpose: "quiz", uid: "7", temperature: 0 })).toEqual({
      purpose: "quiz",
      uid: "7",
      temperature: 0,
    });
  });
});

describe("gateway model factory", () => {
  it("builds an OpenAI-compatible chat model for llm.model", () => {
    const model = createGatewayModel("chat") as unknown as { modelId: string; provider: string };
    expect(model.modelId).toBe("test/llm-model");
    expect(String(model.provider)).toContain("higress");
  });

  it("honors an explicit model override", () => {
    const model = createGatewayModel("quiz", { model: "other/model" }) as unknown as { modelId: string };
    expect(model.modelId).toBe("other/model");
  });
});

describe("GatewayEmbeddings", () => {
  it("batches inputs and posts to the configured gateway /embeddings endpoint", async () => {
    const { calls } = stubGateway((body) => {
      return new Response(
        JSON.stringify({ data: body.input.map((text) => ({ embedding: [text.length] })) }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });
    const embeddings = new GatewayEmbeddings("test-embedding-model", 2, 5000);
    const vectors = await embeddings.embedDocuments(["a", "bb", "ccc"]);

    expect(vectors).toEqual([[1], [2], [3]]);
    expect(calls).toHaveLength(2);
    expect(calls[0]?.url).toBe(GATEWAY.baseUrl + "/embeddings");
    expect(new Headers(calls[0]?.init?.headers).get("authorization")).toBe(`Bearer ${GATEWAY.apiKey}`);
    expect(new Headers(calls[0]?.init?.headers).get("content-type")).toBe("application/json");
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
      model: "test-embedding-model",
      input: ["a", "bb"],
    });
    expect(JSON.parse(String(calls[1]?.init?.body))).toEqual({
      model: "test-embedding-model",
      input: ["ccc"],
    });
  });

  it("embedQuery/probeDimension use one request and read the vector length", async () => {
    stubGateway(() => new Response(JSON.stringify({ data: [{ embedding: [0.1, 0.2, 0.3] }] }), { status: 200 }));
    const embeddings = new GatewayEmbeddings("test-embedding-model", 2, 5000);

    await expect(embeddings.embedQuery("hello")).resolves.toEqual([0.1, 0.2, 0.3]);
    await expect(embeddings.probeDimension()).resolves.toBe(3);
  });

  it("reports an upstream error with the gateway status", async () => {
    stubGateway(() => new Response("upstream down", { status: 502 }));
    const embeddings = new GatewayEmbeddings("test-embedding-model", 2, 5000);
    await expect(embeddings.embedQuery("hello")).rejects.toThrow("[EMBEDDING] gateway 502");
  });

  it("rejects a response whose vector count does not match the batch", async () => {
    stubGateway(() => new Response(JSON.stringify({ data: [{ embedding: [1] }] }), { status: 200 }));
    const embeddings = new GatewayEmbeddings("test-embedding-model", 2, 5000);
    await expect(embeddings.embedDocuments(["a", "b"])).rejects.toThrow("unexpected response shape");
  });
});
