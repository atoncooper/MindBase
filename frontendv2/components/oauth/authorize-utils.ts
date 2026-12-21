/**
 * Pure helpers for the OAuth consent page (/oauth/authorize).
 *
 * Kept UI-free so the rules (required params, scope labels, callback safety)
 * are easy to read and test independently of the React view.
 */

export interface AuthorizeQueryValidation {
    ok: boolean;
    /** Missing OAuth parameters (snake_case keys as they appear on the wire). */
    missing: string[];
    /** User-facing explanation when !ok. */
    message?: string;
}

const REQUIRED_PARAMS = [
    "response_type",
    "client_id",
    "code_challenge",
    "code_challenge_method",
] as const;

/**
 * Client-side structural check so a malformed / truncated authorization URL
 * shows a clear error without a pointless login round-trip. Full validation
 * (client lookup, redirect_uri exact match, scope subset, PKCE) stays on the
 * server and surfaces through GET /oauth/authorize's 400 detail.
 * redirect_uri is intentionally left to the server: app-user resolves a
 * missing redirect_uri when the client has exactly one registered URI, so a
 * stricter client-side check would reject a valid request.
 */
export function validateAuthorizeQuery(params: Record<string, string | undefined>): AuthorizeQueryValidation {
    const missing = REQUIRED_PARAMS.filter((key) => !(params[key] ?? "").trim());
    if (missing.length > 0) {
        return {
            ok: false,
            missing: [...missing],
            message: `授权请求缺少必要参数：${missing.join("、")}。`,
        };
    }
    if (params.response_type !== "code") {
        return { ok: false, missing: [], message: "不支持的授权类型：仅支持授权码模式（response_type=code）。" };
    }
    if (params.code_challenge_method !== "S256") {
        return { ok: false, missing: [], message: "不支持的 PKCE 校验方式：仅支持 S256。" };
    }
    return { ok: true, missing: [] };
}

export interface ScopeDescription {
    /** Raw scope string from the authorization server (always shown as-is). */
    scope: string;
    /** Chinese label for known MCP tool scopes; unknown scopes fall back to the raw string. */
    label: string;
    /** Whether this build knows a human description for the scope. */
    known: boolean;
}

/** mcp:tool:<toolName> → 中文权限说明（12 个内容域 MCP 工具；未知 scope 原样显示）。 */
const SCOPE_LABELS: Record<string, string> = {
    "mcp:tool:list_boards": "列出/搜索白板",
    "mcp:tool:get_board": "读取白板",
    "mcp:tool:create_board": "创建白板",
    "mcp:tool:update_board": "更新白板",
    "mcp:tool:delete_board": "删除白板",
    "mcp:tool:pin_board": "置顶白板",
    "mcp:tool:save_note": "保存笔记",
    "mcp:tool:list_notes": "列出笔记",
    "mcp:tool:get_note": "读取笔记",
    "mcp:tool:update_note": "更新笔记",
    "mcp:tool:save_quiz": "保存测验",
    "mcp:tool:save_grading": "保存批改",
};

/** Turn the server scope list into display rows (order preserved, deduped, unknown kept verbatim). */
export function describeScopes(scopes: readonly unknown[] | null | undefined): ScopeDescription[] {
    if (!Array.isArray(scopes)) return [];
    const seen = new Set<string>();
    const rows: ScopeDescription[] = [];
    for (const raw of scopes) {
        if (typeof raw !== "string" || raw.trim() === "" || seen.has(raw)) continue;
        seen.add(raw);
        const label = SCOPE_LABELS[raw];
        rows.push(label ? { scope: raw, label, known: true } : { scope: raw, label: raw, known: false });
    }
    return rows;
}

export interface RedirectTarget {
    /** Normalized absolute URL. */
    href: string;
    /** Host (+ port) highlighted to the user before consenting. */
    host: string;
}

const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/**
 * Parse a callback URL and enforce the AS transport rule for redirect_uris:
 * HTTPS anywhere, plain HTTP only on loopback. Returns null for anything else
 * so the page never navigates to an unverified / unsafe target.
 */
export function parseRedirectTarget(raw: string | null | undefined): RedirectTarget | null {
    if (typeof raw !== "string") return null;
    const value = raw.trim();
    if (!value) return null;
    let url: URL;
    try {
        url = new URL(value);
    } catch {
        return null;
    }
    const https = url.protocol === "https:";
    const loopbackHttp = url.protocol === "http:" && LOOPBACK_HOSTNAMES.has(url.hostname.toLowerCase());
    if (!https && !loopbackHttp) return null;
    return { href: url.href, host: url.host };
}

/** Host (+ port) portion of a callback URL for display; falls back to the raw string. */
export function describeRedirectHost(raw: string): string {
    try {
        return new URL(raw).host || raw;
    } catch {
        return raw;
    }
}
