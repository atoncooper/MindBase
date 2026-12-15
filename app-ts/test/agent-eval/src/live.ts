import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest, type RequestOptions as HttpsRequestOptions } from "node:https";
import { Readable } from "node:stream";
import type { LoadedAgentEvalConfig } from "./config.js";
import type { AgentEvalTask } from "./dataset.js";
import type { SseFrame } from "../../../src/transport/sse.js";

/**
 * live 执行：调用已运行的 app-ts 聊天 SSE 端点，把帧流原样产出。
 *
 * app-ts 的容器（bootstrap/container.ts）是单进程启动器，不导出可复用的 harness 实例；
 * 因此 live 评测走 HTTP（POST /chat/ask/stream，直连 app-ts、不经 APISIX，X-Uid 由网关
 * 同等信任）。这里用 node:http/https 直接发请求而不是全局 fetch：live.baseUrl 可能是
 * 自签 HTTPS，需要注入自定义 CA（live.tls.caFile）或显式关闭证书校验（live.tls.insecure）。
 */

const KNOWN_FRAME_TYPES = new Set<string>([
  "turn",
  "route",
  "chunk",
  "reasoning",
  "step",
  "sources",
  "artifact",
  "interact",
  "delegate",
  "plan",
  "queue",
  "reset",
  "retry",
  "usage",
  "error",
  "done",
]);

export type AgentEvalLiveErrorCode = "live_request_failed" | "live_http_error" | "live_stream_invalid";

export class AgentEvalLiveError extends Error {
  readonly code: AgentEvalLiveErrorCode;
  readonly status?: number;

  constructor(code: AgentEvalLiveErrorCode, message: string, options: { status?: number; cause?: unknown } = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "AgentEvalLiveError";
    this.code = code;
    this.status = options.status;
  }
}

/** 执行器接口：replay 不需要，live 注入（测试可替换）。 */
export interface AgentRunner {
  run(task: AgentEvalTask, signal?: AbortSignal): AsyncIterable<SseFrame>;
}

function nextSseBoundary(text: string): { index: number; length: number } | null {
  const match = /\r?\n\r?\n/.exec(text);
  return match ? { index: match.index, length: match[0].length } : null;
}

function parseSseBlock(block: string): SseFrame[] {
  const frames: SseFrame[] = [];
  for (const rawLine of block.replace(/\r/g, "").split("\n")) {
    const line = rawLine.trimEnd();
    if (!line.startsWith("data:")) continue;
    const payload = line.slice(5).trim();
    if (payload.length === 0 || payload === "[DONE]") continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(payload);
    } catch {
      continue; // 非 JSON 的 data 行忽略（心跳/第三方扩展）
    }
    if (typeof parsed !== "object" || parsed === null) continue;
    const type = (parsed as { type?: unknown }).type;
    if (typeof type !== "string" || !KNOWN_FRAME_TYPES.has(type)) continue;
    frames.push(parsed as SseFrame);
  }
  return frames;
}

/** 解析 application/x-ndjson 风格的 SSE data 帧流（导出供单测）。 */
export async function* parseSseDataStream(body: ReadableStream<Uint8Array>): AsyncGenerator<SseFrame> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let boundary = nextSseBoundary(buffer);
      while (boundary) {
        const block = buffer.slice(0, boundary.index);
        buffer = buffer.slice(boundary.index + boundary.length);
        yield* parseSseBlock(block);
        boundary = nextSseBoundary(buffer);
      }
    }
    buffer += decoder.decode();
    if (buffer.trim().length > 0) yield* parseSseBlock(buffer);
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** 一次 live POST 的 URL 与 node http(s) 请求参数（不发起请求）。 */
export interface AgentEvalLiveRequestSpec {
  url: URL;
  isHttps: boolean;
  options: HttpsRequestOptions;
}

/**
 * 构造 live POST 请求参数。
 *
 * baseUrl 与 path 拼接后必须是 http(s) URL；https 时按 live.tls 注入 ca / rejectUnauthorized，
 * 未配置 TLS（caFile=null、insecure=false）时使用系统 CA 并正常校验证书，与普通 HTTPS 一致。
 */
export function buildAgentEvalLiveRequestSpec(
  config: LoadedAgentEvalConfig,
  body: string,
  signal: AbortSignal,
): AgentEvalLiveRequestSpec {
  const url = new URL(config.live.baseUrl.replace(/\/+$/, "") + config.live.path);
  const isHttps = url.protocol === "https:";
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "text/event-stream",
    ...config.live.headers,
    // X-Uid 最后写入：额外 headers 不得覆盖身份（评测 uid 固定，数据隔离）
    "X-Uid": config.live.uid,
    "Content-Length": String(Buffer.byteLength(body)),
  };
  const options: HttpsRequestOptions = {
    method: "POST",
    hostname: url.hostname,
    port: url.port.length > 0 ? Number(url.port) : isHttps ? 443 : 80,
    path: url.pathname + url.search,
    headers,
    signal,
  };
  if (isHttps) {
    if (config.live.tls.insecure) options.rejectUnauthorized = false;
    if (config.live.tls.caFile) {
      try {
        options.ca = readFileSync(config.live.tls.caFile);
      } catch (err) {
        throw new AgentEvalLiveError(
          "live_request_failed",
          "读取 live.tls.caFile 失败：" + config.live.tls.caFile + "（" + errorMessage(err) + "）",
          { cause: err },
        );
      }
    }
  }
  return { url, isHttps, options };
}

async function readResponseText(response: IncomingMessage, limit: number): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for await (const chunk of response) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      chunks.push(buffer);
      total += buffer.length;
      if (total >= limit) break;
    }
  } catch {
    // 读取失败时返回已收集内容（错误响应通常很小）
  }
  response.destroy();
  return Buffer.concat(chunks).toString("utf8").slice(0, limit);
}

export interface HttpAgentRunnerOptions {
  config: LoadedAgentEvalConfig;
  /**
   * 本次评测运行的隔离标识（同一次 run 内所有任务共用）。
   * 缺省随机生成：live 会话按 <prefix>-<runId>-<taskId> 命名，避免跨轮复用
   * 同一个 session 导致历史消息串场（模型会误以为用户"又重复了一遍"）。
   */
  runId?: string;
}

/** 构造 HTTP live 执行器（POST config.live.path）。 */
export function createHttpAgentRunner(options: HttpAgentRunnerOptions): AgentRunner {
  const { config } = options;
  const runId = options.runId?.trim() || randomUUID().slice(0, 8);

  return {
    async *run(task: AgentEvalTask, signal?: AbortSignal): AsyncGenerator<SseFrame> {
      const body: Record<string, unknown> = {
        question: task.task,
        session_id: config.live.sessionIdPrefix + "-" + runId + "-" + task.id,
        agent_name: task.agent ?? config.agent.name,
      };
      if (config.agent.model.length > 0) body.model = config.agent.model;
      if (config.agent.codingPlanModel.length > 0) body.coding_plan_model = config.agent.codingPlanModel;
      const payload = JSON.stringify(body);

      const timeoutSignal = AbortSignal.timeout(config.live.timeoutMs);
      const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
      const spec = buildAgentEvalLiveRequestSpec(config, payload, combinedSignal);

      let response: IncomingMessage;
      try {
        response = await new Promise<IncomingMessage>((resolve, reject) => {
          const req = spec.isHttps
            ? httpsRequest(spec.options, resolve)
            : httpRequest(spec.options, resolve);
          req.on("error", reject);
          req.end(payload);
        });
      } catch (err) {
        if (combinedSignal.aborted) {
          throw new AgentEvalLiveError(
            "live_request_failed",
            "live 请求超时或被取消（timeoutMs=" + config.live.timeoutMs + "）：" + spec.url,
            { cause: err },
          );
        }
        throw new AgentEvalLiveError(
          "live_request_failed",
          "live 请求失败（app-ts 是否已启动？）：" + errorMessage(err),
          { cause: err },
        );
      }

      const status = response.statusCode ?? 0;
      if (status < 200 || status >= 300) {
        const text = await readResponseText(response, 300);
        throw new AgentEvalLiveError("live_http_error", "live 返回 HTTP " + status + "：" + text, { status });
      }

      const stream = Readable.toWeb(response) as unknown as ReadableStream<Uint8Array>;
      try {
        yield* parseSseDataStream(stream);
      } catch (err) {
        if (combinedSignal.aborted) {
          throw new AgentEvalLiveError(
            "live_request_failed",
            "live 流读取中断（超时或被取消）：" + spec.url,
            { cause: err },
          );
        }
        throw err;
      }
    },
  };
}
