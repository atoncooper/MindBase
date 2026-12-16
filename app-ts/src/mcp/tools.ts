import { defineTool, type ToolDefinition } from "../tools/base.js";
import type { ToolRegistry } from "../tools/registry.js";
import { createLogger } from "../logger.js";
import type { McpCallResult, McpToolInfo, McpToolListCallResult } from "./client.js";
import { listAllMcpTools, type McpDiscoveryLimits } from "./discovery.js";
import {
  frameUntrustedToolResult,
  sanitizeUntrustedText,
  UNTRUSTED_MCP_DESCRIPTION_NOTICE,
  untrustedOutputOverhead,
} from "./untrusted.js";

/**
 * Dynamic MCP tool bridge: the **server owns its tools** — name, description
 * and input schema come from `tools/list` and are bridged into the agent tool
 * layer as ToolDefinitions. The client never re-declares a server tool; when the
 * server adds one, it appears here after a restart (no live
 * `tools/list_changed` refresh in v1).
 *
 * What the bridge adds on top of a verbatim passthrough (all client-side
 * policy, none of it tool knowledge):
 *   - identity/cancellation: uid from ToolRunContext → X-Uid header; the
 *     runtime's budget signal aborts the in-flight request;
 *   - bounded pagination: tools/list pages are followed with caps on pages,
 *     total tools and elapsed time (repeated cursors stop the loop);
 *   - untrusted third-party metadata/results: when `untrusted` is set (external
 *     MCP servers), descriptions are sanitized, marked as untrusted metadata and
 *     results are wrapped in an explicit untrusted-output boundary; tool names
 *     and descriptions are length-capped in all modes;
 *   - LLM-view size guard: oversized text results are excerpted with an
 *     explicit no-full-rewrite hint (mirrors the Python _llm_view red line);
 *   - error routing: transport failures throw (runtime breaker + metrics see
 *     them), server-side isError results stay text for the model to reason about.
 */

const log = createLogger("MCP");

const DEFAULT_MAX_CONTENT_CHARS = 8000;
const DEFAULT_MAX_NAME_CHARS = 64;
const DEFAULT_MAX_DESCRIPTION_CHARS = 500;

/** The narrow client surface the bridge consumes (structurally: McpClient). */
export interface McpToolsClient {
  readonly name: string;
  listTools(opts?: { uid?: string; cursor?: string; signal?: AbortSignal }): Promise<McpToolListCallResult>;
  callTool(name: string, args: Record<string, unknown>, opts?: { uid?: string; signal?: AbortSignal }): Promise<McpCallResult>;
}

export interface McpToolsOptions {
  maxContentChars?: number;
  /** Max registered tool-name length (default 64, including toolPrefix). */
  maxNameChars?: number;
  /** Max tool-description length before the server marker (default 500). */
  maxDescriptionChars?: number;
  /**
   * true = the MCP server is a third-party/untrusted source: descriptions are
   * sanitized, marked and prefixed with the untrusted-metadata notice, and tool
   * results (including server-side errors) are wrapped in an untrusted-output
   * boundary. false (default) preserves the first-party content-MCP behaviour
   * (only length caps/sanitization are applied).
   */
  untrusted?: boolean;
  /** Bounded tools/list pagination limits; defaults to 10 pages / 200 tools / 10s. */
  discovery?: Partial<McpDiscoveryLimits>;
  /**
   * Optional allowlist of server tool names to bridge (discovered via
   * tools/list, then filtered). Merged MCP servers expose several domains on
   * one /mcp endpoint; only the board tools are bridged dynamically because
   * note/quiz already have handwritten wrappers — bridging them too would
   * collide on names. Omitted = bridge every discovered tool (legacy behaviour).
   */
  includeToolNames?: readonly string[];
  /**
   * 服务模式网关要求每个请求带正整数 X-Uid（MCP server serve.go 校验，
   * uid<=0 拒绝）；boot 时 tools/list 无用户会话，用该占位 uid 过闸
   * （发现只返回工具元数据，不触达上游、不涉及用户数据）。
   * 真实工具调用仍按 ToolRunContext.uid 注入。
   */
  discoveryUid?: string;
  /** Prefix bridged tool names to avoid collisions between MCP servers. */
  toolPrefix?: string;
}

/** tools/list → ToolDefinition[] (empty when discovery fails — degrade, don't crash boot). */
export async function createMcpTools(client: McpToolsClient, opts: McpToolsOptions = {}): Promise<ToolDefinition<Record<string, unknown>>[]> {
  const maxContentChars = opts.maxContentChars ?? DEFAULT_MAX_CONTENT_CHARS;
  const maxNameChars = positiveInt(opts.maxNameChars, DEFAULT_MAX_NAME_CHARS);
  const maxDescriptionChars = positiveInt(opts.maxDescriptionChars, DEFAULT_MAX_DESCRIPTION_CHARS);
  const listing = await listAllMcpTools(client, {
    ...(opts.discoveryUid !== undefined ? { uid: opts.discoveryUid } : {}),
    ...(opts.discovery ? { limits: opts.discovery } : {}),
    onWarning: (message) => log.warn(`[MCP] ${client.name} ${message}`),
  });
  if (!listing.ok) {
    log.warn(`[MCP] ${client.name} tools/list failed: ${listing.error ?? "unknown"} — no MCP tools registered`);
    return [];
  }
  if (listing.truncated) {
    log.warn(`[MCP] ${client.name} tools/list truncated: pages=${listing.pages} tools=${listing.tools.length} error=${listing.error ?? "-"}`);
  }
  const allow = opts.includeToolNames ? new Set(opts.includeToolNames) : null;
  if (allow) {
    const missing = [...allow].filter((name) => !listing.tools.some((t) => t.name === name));
    if (missing.length > 0) {
      // Partial discovery is not fatal: bridge what showed up, but surface the
      // contract drift (a renamed/removed server tool would otherwise silently
      // vanish from the agent's toolset).
      log.warn(`[MCP] ${client.name} tools/list missing allowlisted tool(s): ${missing.join(", ")}`);
    }
  }
  const prefix = opts.toolPrefix ?? "";
  return listing.tools
    .filter((t) => allow === null || allow.has(t.name))
    .map((t) =>
      bridgeMcpTool(client, t, {
        maxContentChars,
        maxNameChars,
        maxDescriptionChars,
        prefix,
        untrusted: opts.untrusted === true,
      }),
    );
}

/** createMcpTools + registration (duplicates are skipped with a warning, not fatal). */
export async function registerMcpTools(registry: ToolRegistry, client: McpToolsClient, opts: McpToolsOptions = {}): Promise<number> {
  const tools = await createMcpTools(client, opts);
  let registered = 0;
  for (const def of tools) {
    try {
      registry.register(def);
      registered += 1;
    } catch (err) {
      log.warn(`[MCP] ${client.name} skip tool=${def.name}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return registered;
}

interface BridgeToolPolicy {
  maxContentChars: number;
  maxNameChars: number;
  maxDescriptionChars: number;
  prefix: string;
  untrusted: boolean;
}

function bridgeMcpTool(
  client: McpToolsClient,
  tool: McpToolInfo,
  policy: BridgeToolPolicy,
): ToolDefinition<Record<string, unknown>> {
  const serverLabel = sanitizeUntrustedText(client.name, 64) || "mcp";
  const rawDescription = tool.description ?? tool.title ?? `MCP tool ${tool.name}`;
  let description: string;
  if (policy.untrusted) {
    const safeDescription = sanitizeUntrustedText(rawDescription, policy.maxDescriptionChars);
    description = `${UNTRUSTED_MCP_DESCRIPTION_NOTICE}\n${safeDescription}\n\n[MCP server: ${serverLabel}]`;
  } else {
    const capped =
      rawDescription.length <= policy.maxDescriptionChars
        ? rawDescription
        : rawDescription.slice(0, Math.max(0, policy.maxDescriptionChars - 1)).trimEnd() + "…";
    description = `${capped}\n\n[MCP server: ${serverLabel}]`;
  }
  return defineTool<Record<string, unknown>>({
    name: safeToolName(policy.prefix + tool.name, policy.maxNameChars),
    description,
    // server-owned JSON Schema, bridged verbatim (validated server-side; the
    // runtime injects the shared timeoutMs budget field at build time)
    inputSchema: (tool.inputSchema ?? { type: "object", properties: {} }) as Record<string, unknown>,
    async execute(args, ctx, signal) {
      const res = await client.callTool(tool.name, args ?? {}, { uid: ctx.uid, signal });
      if (res.ok) {
        const text = res.content || "(无返回内容)";
        return policy.untrusted ? untrustedResult(text, policy.maxContentChars) : truncateForLlm(res.content, policy.maxContentChars);
      }
      if (res.errorKind === "tool") {
        // server-side business error (e.g. unknown uuid) — text the model can
        // reason about; deliberately NOT thrown, so it never trips the breaker
        const text = res.content || `MCP 工具返回错误：${res.error ?? "未知错误"}`;
        return policy.untrusted ? untrustedResult(text, policy.maxContentChars) : text;
      }
      // transport failure / timeout / cancel — throw so the runtime's breaker
      // and error metrics observe repeated infra failures
      throw new Error(res.error ?? "MCP 调用失败");
    },
  });
}

function positiveInt(value: unknown, fallback: number): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : fallback;
}

/**
 * Registered tool names must be LLM-safe identifiers: replace control
 * characters/whitespace, cap the length and fall back to a stable name. The
 * original server tool name is still used on the wire in execute().
 */
function safeToolName(raw: string, maxChars: number): string {
  const cleaned = String(raw ?? "")
    .replace(/[\u0000-\u001f\u007f\s]+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (!cleaned) return "mcp_tool";
  return cleaned.length <= maxChars ? cleaned : cleaned.slice(0, maxChars);
}

/** Truncate an untrusted result so the framed output (notice + markers + body) stays within maxChars. */
function untrustedResult(content: string, maxChars: number): string {
  const raw = content || "(无返回内容)";
  const overhead = untrustedOutputOverhead();
  if (maxChars <= overhead + 32) return frameUntrustedToolResult(raw, maxChars);
  const budget = maxChars - overhead;
  if (raw.length <= budget) return frameUntrustedToolResult(raw, maxChars);
  const suffix = `\n…[内容过长已截断：共 ${raw.length} 字符，仅展示前 ${Math.max(0, budget - 64)} 字。禁止据此做全量重写；如需其余部分请缩小范围或分段处理]`;
  const body = raw.slice(0, Math.max(0, budget - suffix.length)) + suffix;
  return frameUntrustedToolResult(body, maxChars);
}

function truncateForLlm(content: string, max: number): string {
  if (!content) return "(无返回内容)";
  if (content.length <= max) return content;
  return (
    content.slice(0, max) +
    `\n…[内容过长已截断：共 ${content.length} 字符，仅展示前 ${max} 字。禁止据此做全量重写；如需其余部分请缩小范围或分段处理]`
  );
}
