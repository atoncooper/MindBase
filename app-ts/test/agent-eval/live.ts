import type { LoadedAgentEvalConfig } from "./config.js";
import type { AgentEvalTask } from "./dataset.js";
import type { SseFrame } from "../../src/transport/sse.js";

/**
 * live 执行：调用已运行的 app-ts 聊天 SSE 端点，把帧流原样产出。
 *
 * 选型说明：app-ts 的容器（bootstrap/container.ts）是单进程启动器，不导出可复用的
 * harness 实例；因此 live 评测走 HTTP（POST /chat/ask/stream，直连 app-ts、不经
 * APISIX，X-Uid 由网关同等信任）。这样 live 执行器不依赖进程内 DI，可在本机对
 * "已部署的 app-ts" 做黑盒质量评测。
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

export interface HttpAgentRunnerOptions {
  config: LoadedAgentEvalConfig;
  /** 测试注入；默认全局 fetch */
  fetchImpl?: typeof fetch;
}

/** 构造 HTTP live 执行器（POST config.live.path）。 */
export function createHttpAgentRunner(options: HttpAgentRunnerOptions): AgentRunner {
  const { config } = options;
  const fetchImpl = options.fetchImpl ?? fetch;

  return {
    async *run(task: AgentEvalTask, signal?: AbortSignal): AsyncGenerator<SseFrame> {
      const url = config.live.baseUrl.replace(/\/+$/, "") + config.live.path;
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        ...config.live.headers,
        // X-Uid 最后写入：额外 headers 不得覆盖身份（评测 uid 固定，数据隔离）
        "X-Uid": config.live.uid,
      };
      const body: Record<string, unknown> = {
        question: task.task,
        session_id: config.live.sessionIdPrefix + "-" + task.id,
        agent_name: task.agent ?? config.agent.name,
      };
      if (config.agent.model.length > 0) body.model = config.agent.model;

      const timeoutSignal = AbortSignal.timeout(config.live.timeoutMs);
      const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

      let response: Response;
      try {
        response = await fetchImpl(url, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
          signal: combined,
        });
      } catch (err) {
        throw new AgentEvalLiveError(
          "live_request_failed",
          "live 请求失败（app-ts 是否已启动？）：" + (err instanceof Error ? err.message : String(err)),
          { cause: err },
        );
      }
      if (!response.ok) {
        const text = await response.text().catch(() => "");
        throw new AgentEvalLiveError(
          "live_http_error",
          "live 返回 HTTP " + response.status + "：" + text.slice(0, 300),
          { status: response.status },
        );
      }
      if (!response.body) {
        throw new AgentEvalLiveError("live_stream_invalid", "live 响应没有 body（期望 SSE 流）");
      }
      yield* parseSseDataStream(response.body);
    },
  };
}
