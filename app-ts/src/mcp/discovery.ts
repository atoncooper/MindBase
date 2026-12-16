import type { McpErrorKind, McpToolInfo, McpToolListCallResult } from "./client.js";

/**
 * Bounded MCP tools/list pagination.
 *
 * A server controls its own nextCursor, so discovery can never trust it to
 * terminate: pages, total tools and total elapsed time are all capped, and a
 * repeated cursor stops the loop immediately. Callers use this helper for both
 * boot-time tool bridging and user-connection discovery so neither path can
 * hang on a malicious or buggy server.
 */

export interface McpDiscoveryLimits {
  maxPages: number;
  maxTools: number;
  timeoutMs: number;
}

export const DEFAULT_MCP_DISCOVERY_LIMITS: McpDiscoveryLimits = {
  maxPages: 10,
  maxTools: 200,
  timeoutMs: 10_000,
};

export interface McpDiscoveryClient {
  readonly name?: string;
  listTools(opts?: { uid?: string; cursor?: string; signal?: AbortSignal }): Promise<McpToolListCallResult>;
}

export interface McpDiscoveryOptions {
  /** Placeholder uid for boot-time discovery (service-mode gate). */
  uid?: string;
  /** Optional caller cancellation signal. */
  signal?: AbortSignal;
  /** Per-call overrides merged over the defaults. */
  limits?: Partial<McpDiscoveryLimits>;
  /** Called with a short warning when a bound or repeating cursor stops discovery. */
  onWarning?: (message: string) => void;
}

export interface McpDiscoveryResult {
  /** false only when discovery stopped before collecting any tool. */
  ok: boolean;
  tools: McpToolInfo[];
  /** Successfully fetched pages. */
  pages: number;
  /** true when a page/tool/time bound, a repeated cursor, or a mid-way failure stopped discovery. */
  truncated: boolean;
  error?: string;
  errorKind?: McpErrorKind;
}

export function normalizeDiscoveryLimits(input?: Partial<McpDiscoveryLimits>): McpDiscoveryLimits {
  const positive = (value: unknown, fallback: number): number => {
    const n = typeof value === "number" ? value : Number(value);
    return Number.isFinite(n) && n >= 1 ? Math.floor(n) : fallback;
  };
  return {
    maxPages: positive(input?.maxPages, DEFAULT_MCP_DISCOVERY_LIMITS.maxPages),
    maxTools: positive(input?.maxTools, DEFAULT_MCP_DISCOVERY_LIMITS.maxTools),
    timeoutMs: positive(input?.timeoutMs, DEFAULT_MCP_DISCOVERY_LIMITS.timeoutMs),
  };
}

function combineSignals(first?: AbortSignal, second?: AbortSignal): AbortSignal | undefined {
  if (!first && !second) return undefined;
  if (!first) return second;
  if (!second) return first;
  const anyFn = (AbortSignal as unknown as { any?: (signals: AbortSignal[]) => AbortSignal }).any;
  if (typeof anyFn === "function") return anyFn([first, second]);
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (first.aborted || second.aborted) controller.abort();
  first.addEventListener("abort", abort, { once: true });
  second.addEventListener("abort", abort, { once: true });
  return controller.signal;
}

/**
 * Fetch every tools/list page within the configured bounds, following
 * nextCursor. A page failure after some tools were collected returns the
 * partial set with truncated=true and error set; a first-page failure returns
 * ok=false with no tools.
 */
export async function listAllMcpTools(
  client: McpDiscoveryClient,
  opts: McpDiscoveryOptions = {},
): Promise<McpDiscoveryResult> {
  const limits = normalizeDiscoveryLimits(opts.limits);
  const tools: McpToolInfo[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  let pages = 0;
  let truncated = false;
  let error: string | undefined;
  let errorKind: McpErrorKind | undefined;
  let more = false;

  const timeoutController = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    timeoutController.abort();
  }, limits.timeoutMs);
  const deadline = Date.now() + limits.timeoutMs;
  const serverName = client.name ?? "mcp";

  try {
    while (pages < limits.maxPages) {
      if (Date.now() >= deadline) {
        truncated = true;
        opts.onWarning?.(`tools/list time budget exhausted server=${serverName} pages=${pages}`);
        break;
      }
      const signal = combineSignals(opts.signal, timeoutController.signal);
      const page = await client.listTools({
        ...(opts.uid !== undefined ? { uid: opts.uid } : {}),
        ...(cursor !== undefined ? { cursor } : {}),
        ...(signal ? { signal } : {}),
      });
      if (!page.ok) {
        error = timedOut ? "MCP 工具发现超时" : page.error ?? "MCP tools/list 失败";
        errorKind = page.errorKind;
        if (tools.length === 0) {
          return { ok: false, tools, pages, truncated: true, error, ...(errorKind ? { errorKind } : {}) };
        }
        truncated = true;
        break;
      }
      pages += 1;

      let pageConsumed = true;
      for (const tool of page.tools) {
        if (tools.length >= limits.maxTools) {
          pageConsumed = false;
          break;
        }
        tools.push(tool);
      }
      if (!pageConsumed) {
        truncated = true;
        opts.onWarning?.(`tools/list tool cap reached server=${serverName} maxTools=${limits.maxTools}`);
        break;
      }
      const next = page.nextCursor;
      if (tools.length >= limits.maxTools) {
        truncated = Boolean(next);
        if (next) opts.onWarning?.(`tools/list tool cap reached server=${serverName} maxTools=${limits.maxTools}`);
        more = false;
        break;
      }
      if (!next) {
        more = false;
        break;
      }
      if (next === cursor || seenCursors.has(next)) {
        truncated = true;
        more = false;
        opts.onWarning?.(`tools/list cursor repeated, stopping server=${serverName} pages=${pages}`);
        break;
      }
      seenCursors.add(next);
      cursor = next;
      more = true;
    }
    if (more && pages >= limits.maxPages) {
      truncated = true;
      opts.onWarning?.(`tools/list page cap reached server=${serverName} maxPages=${limits.maxPages}`);
    }
  } finally {
    clearTimeout(timer);
  }

  return {
    ok: true,
    tools,
    pages,
    truncated,
    ...(error ? { error } : {}),
    ...(errorKind ? { errorKind } : {}),
  };
}
