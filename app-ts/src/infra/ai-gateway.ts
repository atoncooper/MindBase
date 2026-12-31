import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { randomUUID } from "node:crypto";
import { config } from "../config/index.js";
import { getRequestContext } from "../context/request-context.js";
import { Semaphore } from "../utils/concurrency.js";
import { observeModel } from "../llm/model-call-observer.js";

/**
 * AI gateway connection layer (infra).
 *
 * All outbound AI traffic (LLM / embedding) goes through the Higress gateway
 * (OpenAI-compatible /v1). This module is the ONLY place that reads
 * `config.aiGateway` / `config.llm` / `config.embedding` for these calls;
 * `src/llm/provider.ts` and `src/llm/embeddings.ts` are compatibility
 * re-exports so the ~20 existing importers keep working unchanged.
 *
 * Mirrors Python `build_platform_llm`: purpose is the billing label, passed via
 * a custom header for gateway-side usage attribution. requestId/uid are taken
 * from the request context first (ALS, propagated through the chain);
 * self-generated when there is no request context (boot/background tasks).
 *
 * Red line: provider keys live only in the gateway; this side only holds the
 * gateway consumer key.
 */

/** Resolved OpenAI-compatible gateway connection. */
export interface AiGatewayConfig {
  baseUrl: string;
  apiKey: string;
}

/**
 * Resolve the gateway connection from config. Explicit overrides win (test
 * seam / per-call BYOK-style callers, though the latter is retired).
 */
export function resolveAiGatewayConfig(overrides: Partial<AiGatewayConfig> = {}): AiGatewayConfig {
  return {
    baseUrl: overrides.baseUrl ?? config.aiGateway.baseUrl,
    apiKey: overrides.apiKey ?? config.aiGateway.apiKey,
  };
}

/** true when the gateway consumer key is configured (boot guards / feature toggles). */
export function isAiGatewayConfigured(): boolean {
  return Boolean(resolveAiGatewayConfig().apiKey);
}

/** Resolved native (non-OpenAI) gateway surface — /api/v1 (rerank, ASR, …). */
export interface NativeGatewayConfig {
  baseUrl: string;
  apiKey: string;
}

/** Resolve the native gateway surface (derived from config.aiGateway.nativeBaseUrl). */
export function resolveNativeGatewayConfig(overrides: Partial<NativeGatewayConfig> = {}): NativeGatewayConfig {
  return {
    baseUrl: overrides.baseUrl ?? config.aiGateway.nativeBaseUrl,
    apiKey: overrides.apiKey ?? config.aiGateway.apiKey,
  };
}

export interface LlmRequestOptions {
  /** Billing label for the business purpose, e.g. chat / rag_summary / quiz */
  purpose: string;
  /** User uid for gateway-side usage attribution; absent = platform call */
  uid?: string;
  requestId?: string;
  temperature?: number;
}

export interface GatewayModelOptions {
  uid?: string;
  temperature?: number;
  requestId?: string;
  model?: string;
  /** per-call key override (retired BYOK path; kept for API compatibility) */
  apiKey?: string;
  /** per-call gateway base URL override; absent = config.aiGateway.baseUrl */
  baseUrl?: string;
}

export function createGatewayModel(purpose: string, opts: GatewayModelOptions = {}) {
  const ctx = getRequestContext();
  const requestId = opts.requestId ?? ctx?.requestId ?? randomUUID();
  const uid = opts.uid ?? ctx?.uid;
  const gateway = resolveAiGatewayConfig({ baseUrl: opts.baseUrl, apiKey: opts.apiKey });
  const provider = createOpenAICompatible({
    name: "higress",
    baseURL: gateway.baseUrl,
    apiKey: gateway.apiKey,
    // generateObject 走 JSON Schema 结构化输出（json_schema response_format）：
    // GLM 对 schema 遵循度好且显著快于默认的 json_object+prompt 内联模式——
    // 后者是出题批次慢/挂起/解析失败的根因。chat/streamText 不传 responseFormat，
    // 不受此开关影响。
    supportsStructuredOutputs: true,
    includeUsage: true,
    headers: {
      "X-Request-Id": requestId,
      "X-Purpose": purpose,
      ...(opts.uid !== undefined ? { "x-uid": String(opts.uid) } : {}),
    },
  });
  return observeModel(provider.chatModel(opts.model ?? config.llm.model), purpose, "gateway", uid);
}

/** Default params for a meta LLM call (low-temperature scenarios like the router) */
export function defaultModelOptions(opts: Partial<LlmRequestOptions> = {}): {
  purpose: string;
  uid?: string;
  temperature?: number;
} {
  return {
    purpose: opts.purpose ?? "chat",
    uid: opts.uid,
    temperature: opts.temperature ?? config.llm.temperature,
  };
}

// ---------------------------------------------------------------------------
// Embeddings (Higress gateway OpenAI-compatible /v1/embeddings)
// ---------------------------------------------------------------------------

export interface EmbeddingsClient {
  embedDocuments(texts: string[]): Promise<number[][]>;
  embedQuery(text: string): Promise<number[]>;
  /** Startup dimension probe: for red-line validation */
  probeDimension(): Promise<number>;
}

/** Resolved embedding client configuration (gateway + model knobs). */
export interface EmbeddingsConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  batchSize: number;
  timeoutMs: number;
}

/**
 * Resolve embedding settings from config (`config.embedding` + the shared
 * gateway endpoint). Explicit overrides win.
 */
export function resolveEmbeddingsConfig(overrides: Partial<EmbeddingsConfig> = {}): EmbeddingsConfig {
  return {
    baseUrl: overrides.baseUrl ?? config.aiGateway.baseUrl,
    apiKey: overrides.apiKey ?? config.aiGateway.apiKey,
    model: overrides.model ?? config.embedding.model,
    batchSize: overrides.batchSize ?? config.embedding.batchSize,
    timeoutMs: overrides.timeoutMs ?? 60_000,
  };
}

/**
 * Embedding client: direct HTTP calls to the Higress gateway OpenAI-compatible
 * /v1/embeddings. Mirrors the call style of the Go side
 * app-cloud/internal/pipeline/embed.go.
 *
 * The gateway connection is resolved per request (config may be patched at
 * runtime); pass `gateway` to pin an explicit endpoint.
 *
 * Throughput and cost:
 *  - embedDocuments splits one document into gateway batches and runs at most
 *    embedding.concurrency of them in parallel (Semaphore); results are written
 *    back by batch index, so vector order always matches the input order.
 *  - embedQuery keeps an in-process LRU of query vectors (embedding.queryCacheSize,
 *    0 disables): the same question within one process reuses its vector.
 */
export class GatewayEmbeddings implements EmbeddingsClient {
  private readonly model: string;
  private readonly batchSize: number;
  private readonly timeoutMs: number;
  private readonly gateway?: AiGatewayConfig;
  /** Query-vector LRU; Map insertion order doubles as recency order. */
  private readonly queryCache = new Map<string, number[]>();

  constructor(
    model: string = config.embedding.model,
    batchSize: number = config.embedding.batchSize,
    timeoutMs = 60_000,
    gateway?: AiGatewayConfig,
  ) {
    this.model = model;
    this.batchSize = batchSize;
    this.timeoutMs = timeoutMs;
    this.gateway = gateway;
  }

  async embedDocuments(texts: string[]): Promise<number[][]> {
    if (texts.length === 0) return [];
    const size = Math.max(1, Math.trunc(this.batchSize) || 1);
    const batches: string[][] = [];
    for (let i = 0; i < texts.length; i += size) {
      batches.push(texts.slice(i, i + size));
    }
    // A single embedDocuments call fans out over one document's batches; the
    // semaphore caps the gateway fan-out and a slot frees within one request
    // timeout, so the wait budget below only guards against a wedged request.
    const limit = Math.max(
      1,
      Math.min(batches.length, Math.trunc(Number(config.embedding.concurrency) || 1)),
    );
    const gate = new Semaphore(limit, "embedding");
    const results: number[][][] = new Array(batches.length);
    await Promise.all(
      batches.map(async (batch, index) => {
        const release = await gate.acquire(this.timeoutMs * 2);
        if (release === null) {
          throw new Error("[EMBEDDING] concurrency slot wait timed out");
        }
        try {
          results[index] = await this.request(batch);
        } finally {
          release();
        }
      }),
    );
    return results.flat();
  }

  async embedQuery(text: string): Promise<number[]> {
    const limit = Math.max(0, Math.trunc(Number(config.embedding.queryCacheSize) || 0));
    if (limit === 0) return this.requestOne(text);
    const cached = this.queryCache.get(text);
    if (cached !== undefined) {
      // Refresh recency: delete + re-insert moves the key to the newest slot.
      this.queryCache.delete(text);
      this.queryCache.set(text, cached);
      return cached;
    }
    const vector = await this.requestOne(text);
    this.queryCache.set(text, vector);
    while (this.queryCache.size > limit) {
      const oldest = this.queryCache.keys().next().value;
      if (oldest === undefined) break;
      this.queryCache.delete(oldest);
    }
    return vector;
  }

  private async requestOne(text: string): Promise<number[]> {
    const [vector] = await this.request([text]);
    return vector;
  }

  async probeDimension(): Promise<number> {
    const vec = await this.embedQuery("dim-probe");
    return vec.length;
  }

  private async request(input: string[]): Promise<number[][]> {
    const { baseUrl, apiKey } = this.gateway ?? resolveAiGatewayConfig();
    const res = await fetch(`${baseUrl}/embeddings`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({ model: this.model, input }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`[EMBEDDING] gateway ${res.status}: ${body.slice(0, 200)}`);
    }
    const json = (await res.json()) as { data?: Array<{ embedding: number[] }> };
    const data = json.data;
    if (!data || data.length !== input.length) {
      throw new Error(`[EMBEDDING] unexpected response shape: got ${data?.length ?? 0}, want ${input.length}`);
    }
    return data.map((d) => d.embedding);
  }
}
