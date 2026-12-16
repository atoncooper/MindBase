import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CompatibilityCallToolResultSchema, McpError } from "@modelcontextprotocol/sdk/types.js";
import { createLogger } from "../logger.js";
import { createEgressFetch, McpEgressError, type EgressSession, type McpEgressPolicy } from "./egress.js";

/**
 * MCP client facade over the **official TypeScript SDK** (`@modelcontextprotocol/sdk`):
 * protocol + streamable-http transport live in the SDK; this module owns only the
 * integration policy our tools rely on —
 *
 *   - short-session mode: every operation opens a fresh Client+transport
 *     (SDK handshake) and tears it down after (terminateSession DELETE → close),
 *     matching app-content-mcp's per-session state model;
 *   - never-throw facade with mapped error messages (tool layers render them
 *     straight back to the LLM); `errorKind` separates transport failures
 *     (throwable → feeds the runtime circuit breaker) from server-side tool
 *     errors (isError → text for the model to reason about) and egress-policy
 *     rejections (forbidden address, denied redirect, response size cap);
 *   - identity rides the `X-Uid` header per operation (§2.12 red line: uid never
 *     enters LLM-visible tool arguments); auth headers are static per instance;
 *   - cancellation: `signal` aborts the in-flight request (TimeoutManager /
 *     user stop), while teardown still runs so the session is GC'd server-side;
 *   - egress hardening: when a policy is supplied (user-configured servers), the
 *     transport fetch pins DNS to a validated address, enforces HTTPS by default,
 *     denies redirects unless explicitly enabled and refuses to read a response
 *     body beyond `maxResponseBytes` (cap enforced at stream time);
 *   - observability: `[MCP]` logs + per-instance call metrics (`mcpClientStats`,
 *     surfaced on /agent/runtime). Log/metric policy: tool name, duration,
 *     content size, uid — **never** tool arguments, result content or auth headers.
 *
 * Deliberate stances: no client-side auto-retry (tools/call is not idempotent;
 * retries belong to the agent loop and the tool-level breaker); no long-lived
 * sessions (construct an SDK `Client` directly at the composition root if a
 * server ever needs one); server→client notifications are logged at debug and
 * otherwise ignored (short sessions leave them no lifetime to matter).
 */

const log = createLogger("MCP");

const MCP_CLIENT_INFO = { name: "mindbase-app-ts", version: "0.1.0" } as const;
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_LOGGED_ERROR = 200;
/** Default response-body ceiling: generous for third-party MCP payloads, still bounded. */
export const DEFAULT_MAX_RESPONSE_BYTES = 10 * 1024 * 1024;

export interface McpClientOptions {
  /** instance name for logs/metrics (e.g. "board") */
  name?: string;
  url: string;
  /** per-request + handshake timeout (SDK RequestOptions.timeout), default 30s */
  timeoutMs?: number;
  /** static headers sent with every request (auth: Bearer token / apikey — MCP server 服务模式认 `apikey` 头) */
  defaultHeaders?: Record<string, string>;
  /** Hard cap on bytes read from any response body (enforced while streaming; default 10MB; <=0 disables). */
  maxResponseBytes?: number;
  /**
   * SSRF-safe pinned egress policy for user-configured MCP servers. Omitted =
   * plain fetch (content-domain internal server and injected test fetch keep
   * their existing behaviour).
   */
  egress?: McpEgressPolicy;
  /** injectable for tests; defaults to global fetch */
  fetchImpl?: typeof fetch;
}

export interface McpToolCallOptions {
  /** forwarded as the X-Uid request header */
  uid?: string;
  /** aborts the in-flight request (tool budget / user stop); teardown still runs */
  signal?: AbortSignal;
}

export type McpErrorKind = "transport" | "tool" | "egress";

/** Tool-facing result — the facade never throws. */
export interface McpCallResult {
  ok: boolean;
  /** text content blocks concatenated */
  content: string;
  error?: string;
  /**
   * transport = client/network/timeout/cancel (callers may throw so the runtime
   * breaker sees it); tool = server-side isError result (business error, keep
   * as text for the LLM); egress = local SSRF/redirect/size policy rejection.
   */
  errorKind?: McpErrorKind;
  /** MCP structuredContent passthrough when the tool provides one */
  structuredContent?: unknown;
}

export interface McpToolInfo {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

export interface McpToolListCallResult {
  ok: boolean;
  tools: McpToolInfo[];
  nextCursor?: string;
  error?: string;
  errorKind?: McpErrorKind;
}

export interface McpPingResult {
  ok: boolean;
  error?: string;
}

export interface McpClientStat {
  name: string;
  url: string;
  calls: number;
  ok: number;
  /** transport-level failures (client/network/timeout) */
  failed: number;
  /** server-side isError results (business errors, not infrastructure) */
  toolErrors: number;
  cancelled: number;
  totalDurationMs: number;
  lastDurationMs?: number;
  /** truncated to MAX_LOGGED_ERROR chars; never contains args or content */
  lastError?: string;
  lastCallAt?: string;
  // ---- additive observability fields (no arguments, content or keys) ----
  /** operations (callTool/listTools/ping) currently in flight */
  activeCalls: number;
  /** handshake (initialize round trip) attempts */
  handshakes: number;
  /** handshake attempts that failed */
  handshakeFailures: number;
  /** cumulative handshake duration in ms */
  totalHandshakeDurationMs: number;
  lastHandshakeDurationMs?: number;
  /** request/handshake timeouts observed */
  timeouts: number;
  /** caller/runtime cancellations observed (signal aborts, excluding timeouts) */
  cancels: number;
  /** response body bytes read across operations */
  responseBytes: number;
  /** upstream HTTP 429 responses observed */
  upstream429: number;
  /** upstream HTTP 503 responses observed */
  upstream503: number;
}

const statRegistry = new Map<string, McpClientStat>();

/** Per-instance call metrics snapshot (surfaced on /agent/runtime). */
export function mcpClientStats(): McpClientStat[] {
  return [...statRegistry.values()].map((s) => ({ ...s }));
}

export class McpClient {
  readonly name: string;

  constructor(private readonly opts: McpClientOptions) {
    this.name = opts.name ?? "mcp";
  }

  async callTool(name: string, args: Record<string, unknown>, opts: McpToolCallOptions = {}): Promise<McpCallResult> {
    if (!this.opts.url) {
      return { ok: false, content: "", error: "MCP 端点未配置", errorKind: "transport" };
    }
    const startedAt = Date.now();
    const stat = this.begin();
    let session: McpClientSession | null = null;
    try {
      session = await this.connect(opts.uid);
      // Compatibility schema: tolerates servers that return loose content shapes
      const result = await session.client.callTool(
        { name, arguments: args },
        CompatibilityCallToolResultSchema,
        { timeout: this.timeoutMs(), signal: opts.signal },
      );
      const text = textFromContent(result.content);
      if (result.isError) {
        const error = text || "MCP 工具返回错误";
        this.record(`tool=${name}`, opts.uid, startedAt, "tool_error", error);
        return { ok: false, content: text, error, errorKind: "tool" };
      }
      this.record(`tool=${name} content_bytes=${text.length}`, opts.uid, startedAt, "ok");
      return { ok: true, content: text, structuredContent: result.structuredContent };
    } catch (err) {
      const outcome = classifyAbort(err);
      const cancelled = isCancelError(err);
      const error = errorMessage(err);
      const errorKind: McpErrorKind = isEgressFailure(err) ? "egress" : "transport";
      this.record(`tool=${name}`, opts.uid, startedAt, cancelled ? "cancelled" : "failed", error, outcome);
      return { ok: false, content: "", error, errorKind };
    } finally {
      stat.activeCalls -= 1;
      if (session) await teardown(session, this.timeoutMs());
    }
  }

  /**
   * Single capability-discovery page (tools/list with cursor pagination).
   * Callers that discover a server's full catalog must use listAllMcpTools so
   * pages, total tools and total elapsed time are bounded.
   */
  async listTools(opts: McpToolCallOptions & { cursor?: string } = {}): Promise<McpToolListCallResult> {
    if (!this.opts.url) {
      return { ok: false, tools: [], error: "MCP 端点未配置" };
    }
    const startedAt = Date.now();
    const stat = this.begin();
    let session: McpClientSession | null = null;
    try {
      session = await this.connect(opts.uid);
      const params = opts.cursor === undefined ? undefined : { cursor: opts.cursor };
      const result = await session.client.listTools(params, { timeout: this.timeoutMs(), signal: opts.signal });
      this.record(`op=tools/list tools=${result.tools.length}`, opts.uid, startedAt, "ok");
      return { ok: true, tools: result.tools, nextCursor: result.nextCursor };
    } catch (err) {
      const outcome = classifyAbort(err);
      const cancelled = isCancelError(err);
      const error = errorMessage(err);
      this.record(`op=tools/list`, opts.uid, startedAt, cancelled ? "cancelled" : "failed", error, outcome);
      return { ok: false, tools: [], error, ...(isEgressFailure(err) ? { errorKind: "egress" as const } : {}) };
    } finally {
      stat.activeCalls -= 1;
      if (session) await teardown(session, this.timeoutMs());
    }
  }

  /** Liveness probe: full short-session round trip (handshake → ping → close). Never throws. */
  async ping(opts: McpToolCallOptions = {}): Promise<McpPingResult> {
    if (!this.opts.url) {
      return { ok: false, error: "MCP 端点未配置" };
    }
    const stat = this.begin();
    let session: McpClientSession | null = null;
    try {
      session = await this.connect(opts.uid);
      await session.client.ping({ timeout: this.timeoutMs() });
      return { ok: true };
    } catch (err) {
      return { ok: false, error: errorMessage(err) };
    } finally {
      stat.activeCalls -= 1;
      if (session) await teardown(session, this.timeoutMs());
    }
  }

  private timeoutMs(): number {
    return this.opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  private maxResponseBytes(): number {
    const configured = this.opts.maxResponseBytes;
    if (configured === undefined) return DEFAULT_MAX_RESPONSE_BYTES;
    return Number.isFinite(configured) ? Math.floor(configured) : DEFAULT_MAX_RESPONSE_BYTES;
  }

  private stat(): McpClientStat {
    let stat = statRegistry.get(this.name);
    if (!stat) {
      stat = {
        name: this.name,
        url: this.opts.url,
        calls: 0,
        ok: 0,
        failed: 0,
        toolErrors: 0,
        cancelled: 0,
        totalDurationMs: 0,
        activeCalls: 0,
        handshakes: 0,
        handshakeFailures: 0,
        totalHandshakeDurationMs: 0,
        timeouts: 0,
        cancels: 0,
        responseBytes: 0,
        upstream429: 0,
        upstream503: 0,
      };
      statRegistry.set(this.name, stat);
    }
    return stat;
  }

  private begin(): McpClientStat {
    const stat = this.stat();
    stat.activeCalls += 1;
    return stat;
  }

  private recordHandshake(durationMs: number, ok: boolean): void {
    const stat = this.stat();
    stat.handshakes += 1;
    if (!ok) stat.handshakeFailures += 1;
    stat.totalHandshakeDurationMs += durationMs;
    stat.lastHandshakeDurationMs = durationMs;
  }

  /**
   * Wrap the transport fetch with response-side guards shared by every MCP
   * client (third-party and content-domain):
   *   - redirects are disabled at the fetch layer (3xx is a clean error);
   *   - upstream HTTP 429/503 counts are observed (when the server reports them
   *     as HTTP status; JSON-RPC business errors are not observable here);
   *   - response bodies are read through a byte-counting stream that cancels
   *     and errors as soon as maxResponseBytes is exceeded — never after a
   *     full buffered read.
   */
  private buildGuardedFetch(baseFetch: typeof fetch): typeof fetch {
    const maxBytes = this.maxResponseBytes();
    return (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const response = await baseFetch(input, { ...(init ?? {}), redirect: "manual" });
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel().catch(() => undefined);
        throw new McpEgressError(`MCP 端点返回重定向（HTTP ${response.status}），默认禁止跟随`, "redirect");
      }
      if (response.status === 429 || response.status === 503) {
        const stat = this.stat();
        if (response.status === 429) stat.upstream429 += 1;
        else stat.upstream503 += 1;
      }
      if (!response.body || maxBytes <= 0) return response;
      const declared = Number(response.headers.get("content-length") ?? Number.NaN);
      if (Number.isFinite(declared) && declared > maxBytes) {
        await response.body.cancel().catch(() => undefined);
        throw new McpEgressError(`MCP 响应超过大小上限（上限 ${maxBytes} 字节），已中止读取`, "response_limit");
      }
      return this.wrapResponseBody(response, maxBytes);
    }) as typeof fetch;
  }

  private wrapResponseBody(response: Response, maxBytes: number): Response {
    const reader = response.body!.getReader();
    const stat = this.stat();
    let total = 0;
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (done) {
            controller.close();
            return;
          }
          total += value.byteLength;
          stat.responseBytes += value.byteLength;
          if (total > maxBytes) {
            await reader.cancel().catch(() => undefined);
            controller.error(new McpEgressError(`MCP 响应超过大小上限（上限 ${maxBytes} 字节），已中止读取`, "response_limit"));
            return;
          }
          controller.enqueue(value);
        } catch (err) {
          controller.error(err);
        }
      },
      cancel(reason) {
        return reader.cancel(reason).catch(() => undefined);
      },
    });
    return new Response(stream, { status: response.status, statusText: response.statusText, headers: response.headers });
  }

  /**
   * Fresh Client + transport per operation. The SDK runs the initialize
   * handshake inside connect(); a failure there still tears the transport
   * down (DELETE fires when the server already assigned a session id).
   */
  private async connect(uid?: string): Promise<McpClientSession> {
    const headers: Record<string, string> = { ...this.opts.defaultHeaders };
    if (uid !== undefined) headers["X-Uid"] = String(uid);
    let egressSession: EgressSession | undefined;
    let transport: StreamableHTTPClientTransport | undefined;
    const client = new Client(MCP_CLIENT_INFO);
    let attemptingHandshake = false;
    const handshakeStartedAt = Date.now();
    try {
      let baseFetch: typeof fetch;
      if (this.opts.egress) {
        egressSession = createEgressFetch(this.opts.url, {
          ...this.opts.egress,
          sensitiveHeaders: [...Object.keys(this.opts.defaultHeaders ?? {}), ...(this.opts.egress.sensitiveHeaders ?? [])],
        });
        baseFetch = egressSession.fetch;
      } else {
        baseFetch = this.opts.fetchImpl ?? fetch;
      }
      const guardedFetch = this.buildGuardedFetch(baseFetch);
      transport = new StreamableHTTPClientTransport(new URL(this.opts.url), {
        requestInit: { headers },
        fetch: guardedFetch,
      });
      // server→client notifications are meaningless in a short session; log and drop
      client.fallbackNotificationHandler = (notification) => {
        log.debug(`[MCP] ${this.name} notification ${notification.method} (session-scoped, ignored)`);
        return Promise.resolve();
      };
      attemptingHandshake = true;
      await client.connect(transport, { timeout: this.timeoutMs() });
      this.recordHandshake(Date.now() - handshakeStartedAt, true);
      return { transport, client, closeEgress: egressSession?.close };
    } catch (err) {
      if (attemptingHandshake) this.recordHandshake(Date.now() - handshakeStartedAt, false);
      if (transport) {
        await teardown(
          { transport, client, ...(egressSession ? { closeEgress: egressSession.close } : {}) },
          this.timeoutMs(),
        );
      } else if (egressSession) {
        await egressSession.close().catch(() => undefined);
      }
      throw err;
    }
  }

  /** Metrics + logs. Policy: names/sizes/durations only — never args, content or auth headers. */
  private record(
    detail: string,
    uid: string | undefined,
    startedAt: number,
    kind: "ok" | "failed" | "tool_error" | "cancelled",
    error?: string,
    outcome?: "timeout" | "cancel",
  ): void {
    const stat = this.stat();
    const durationMs = Date.now() - startedAt;
    stat.calls += 1;
    if (kind === "ok") stat.ok += 1;
    else if (kind === "tool_error") stat.toolErrors += 1;
    else if (kind === "cancelled") stat.cancelled += 1;
    else stat.failed += 1;
    if (outcome === "timeout") stat.timeouts += 1;
    else if (outcome === "cancel") stat.cancels += 1;
    stat.totalDurationMs += durationMs;
    stat.lastDurationMs = durationMs;
    stat.lastCallAt = new Date().toISOString();
    if (error) stat.lastError = error.length > MAX_LOGGED_ERROR ? error.slice(0, MAX_LOGGED_ERROR) + "…" : error;

    const line = `[MCP] ${this.name} ${detail} kind=${kind} duration=${durationMs}ms uid=${uid ?? "-"}`;
    if (kind === "ok") log.info(line);
    else log.warn(error ? `${line} error=${error}` : line);
  }
}

interface McpClientSession {
  transport: StreamableHTTPClientTransport;
  client: Client;
  closeEgress?: () => Promise<void>;
}

/**
 * Session teardown, order matters: `terminateSession()` must run BEFORE
 * `client.close()` — close() aborts the transport's AbortController, which is
 * the signal the DELETE request would use, so a post-close DELETE can never
 * leave the gate. The whole teardown races a timeout so a hung endpoint never
 * stalls the tool result. Pinned-egress pooled sockets are released last.
 */
async function teardown(session: McpClientSession, timeoutMs: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      (async () => {
        await session.transport.terminateSession().catch(() => undefined);
        await session.client.close();
        if (session.closeEgress) await session.closeEgress().catch(() => undefined);
      })(),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } catch {
    // best effort: server-side session GC handles the rest
  } finally {
    if (timer) clearTimeout(timer);
    // If the race timed out before the DELETE finished, destroy the egress
    // connector so sockets do not outlive the session.
    if (session.closeEgress) void session.closeEgress().catch(() => undefined);
  }
}

/** Compatibility result's content is loosely typed — narrow at runtime. */
function textFromContent(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content
    .map((c) => {
      if (typeof c === "string") return c;
      if (c && typeof c === "object" && (c as { type?: string }).type === "text" && typeof (c as { text?: unknown }).text === "string") {
        return (c as { text: string }).text;
      }
      return undefined;
    })
    .filter((t): t is string => t !== undefined)
    .join("\n");
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError");
}

/** The SDK wraps an aborted fetch in an McpError whose message names "AbortError". */
function isCancelError(err: unknown): boolean {
  return isAbortError(err) || (err instanceof McpError && err.message.includes("AbortError"));
}

/**
 * Distinguish cancellation from timeout for the additive metrics counters.
 * SDK protocol-level timeout errors (McpError "Request timed out") are timeouts;
 * wrapped AbortError messages from the SDK's notification/cancel path are
 * cancellations. Callers keep using isAbortError for the legacy `cancelled`
 * counter so existing semantics stay intact.
 */
function classifyAbort(err: unknown): "timeout" | "cancel" | undefined {
  if (err instanceof McpError) {
    if (/timed out|timeout/i.test(err.message)) return "timeout";
    if (err.message.includes("AbortError")) return "cancel";
    return undefined;
  }
  if (err instanceof Error) {
    if (err.name === "TimeoutError") return "timeout";
    if (err.name === "AbortError") return "cancel";
  }
  return undefined;
}

/** True when an error originated in the local MCP egress/response policy layer. */
function isEgressFailure(err: unknown): boolean {
  if (err instanceof McpEgressError) return true;
  if (err instanceof Error) {
    if (err.name === "McpEgressError") return true;
    const cause = (err as { cause?: unknown }).cause;
    if (cause instanceof McpEgressError) return true;
  }
  return false;
}

function errorMessage(err: unknown): string {
  if (isEgressFailure(err)) {
    if (err instanceof McpEgressError) return err.message;
    const cause = (err as { cause?: unknown }).cause;
    if (cause instanceof McpEgressError) return cause.message;
    return err instanceof Error ? err.message : "MCP 请求被拒绝";
  }
  if (isAbortError(err) || (err instanceof McpError && err.message.includes("AbortError"))) {
    return "MCP 调用已取消";
  }
  if (err instanceof McpError) return err.message;
  const msg = err instanceof Error ? err.message : String(err);
  return `MCP 调用失败: ${msg}`;
}
