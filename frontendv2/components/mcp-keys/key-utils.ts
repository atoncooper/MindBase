/**
 * Pure display / validation helpers for the personal MCP API key page.
 * No React and no network: keeps formatting, expiry conversion and error
 * translation easy to reason about (and ready for unit tests).
 */
import { requestErrorStatus, type McpApiKeyView } from "@/lib/api";

/** Server-side default when rotate is called without graceSeconds. */
export const DEFAULT_ROTATE_GRACE_SECONDS = 300;

/** Trimmed name length in Unicode code points (matches the backend rune count). */
export function countCodePoints(value: string): number {
    return Array.from(value.trim()).length;
}

function pad2(n: number): string {
    return n < 10 ? `0${n}` : String(n);
}

/**
 * Format an ISO timestamp in the viewer's local timezone as YYYY-MM-DD HH:mm
 * (optionally with seconds). Invalid input is returned verbatim so the raw
 * server value is still visible instead of "Invalid Date".
 */
export function formatDateTime(iso: string | null | undefined, withSeconds = false): string {
    if (!iso) return "—";
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return iso;
    const base = `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
    return withSeconds ? `${base}:${pad2(date.getSeconds())}` : base;
}

export const EXPIRY_OPTIONS = [30, 60, 90, 120, "never"] as const;
export type ExpiryChoice = typeof EXPIRY_OPTIONS[number] | "keep";

/** PATCH omits unchanged deadlines and clears an existing deadline with null. */
export function expiryValue(choice: ExpiryChoice, now = Date.now()): string | null | undefined {
    if (choice === "keep") return undefined;
    if (choice === "never") return null;
    return new Date(now + choice * 86_400_000).toISOString();
}

/** True when the key carries an expiry timestamp that is not in the future. */
export function isKeyExpired(key: Pick<McpApiKeyView, "expiresAt">, nowMs: number = Date.now()): boolean {
    if (!key.expiresAt) return false;
    const expires = new Date(key.expiresAt).getTime();
    return Number.isFinite(expires) && expires <= nowMs;
}

/**
 * Explain how long the previous key keeps working after a rotate. The server
 * sets the old row's expiresAt to now+grace (or keeps an earlier existing
 * expiry), so the timestamp is the source of truth.
 */
export function describeOldKeyLifetime(
    oldKey: Pick<McpApiKeyView, "keyPrefix" | "status" | "expiresAt">,
    graceSeconds: number = DEFAULT_ROTATE_GRACE_SECONDS,
): string {
    const prefix = oldKey.keyPrefix || "—";
    if (oldKey.status === "revoked") {
        return `旧密钥（前缀 ${prefix}）已立即失效。`;
    }
    if (oldKey.expiresAt) {
        return `旧密钥（前缀 ${prefix}）在宽限期内仍可使用，将于 ${formatDateTime(oldKey.expiresAt, true)} 自动失效（宽限期默认 ${graceSeconds} 秒）；请在此之前完成替换。`;
    }
    return `旧密钥（前缀 ${prefix}）将在宽限期（默认 ${graceSeconds} 秒）后失效；请尽快完成替换。`;
}

const HAS_CJK = /[\u3400-\u9fff]/;

/** Map known English app-admin validation/lifecycle details to user-facing Chinese. */
const DETAIL_TRANSLATIONS: ReadonlyArray<{ pattern: RegExp; text: string }> = [
    { pattern: /name must be 1\.\.64/i, text: "名称需为 1–64 个字符" },
    { pattern: /allowedTools/i, text: "工具权限需至少选择 1 项，且不超过 64 项" },
    { pattern: /expiresAt must be in the future/i, text: "过期时间必须晚于当前时间" },
    { pattern: /expiresAt must be an ISO8601/i, text: "过期时间格式无效，请重新选择" },
    { pattern: /only active MCP API keys can be rotated/i, text: "只有启用中的密钥可以轮换" },
    { pattern: /revoked MCP API key cannot be modified|cannot be modified/i, text: "已撤销的密钥不可修改，请刷新列表" },
    { pattern: /already revoked/i, text: "该密钥已撤销，请刷新列表" },
    { pattern: /changed concurrently/i, text: "密钥状态已变化，请刷新列表后重试" },
    { pattern: /not found/i, text: "密钥不存在或已被删除，请刷新列表" },
    { pattern: /too many|rate.?limit/i, text: "操作过于频繁，请稍后重试" },
    { pattern: /invalid request body|请求参数不合法/i, text: "请求未通过校验，请检查填写内容" },
];

function withFullStop(text: string): string {
    return /[。.!?！？]$/.test(text) ? text : `${text}。`;
}

function translateDetail(raw: string): string {
    const trimmed = raw.trim();
    if (!trimmed) return "";
    for (const { pattern, text } of DETAIL_TRANSLATIONS) {
        if (pattern.test(trimmed)) return withFullStop(text);
    }
    if (HAS_CJK.test(trimmed) && trimmed.length <= 120) return withFullStop(trimmed);
    return "";
}

export interface KeyErrorInfo {
    status?: number;
    /** User-facing, already localized message (safe to render). */
    message: string;
    /** True for HTTP 503: feature disabled or upstream unavailable. */
    unavailable: boolean;
    /** Short server detail for the unavailable card (no trailing punctuation). */
    detail: string;
}

/**
 * Turn a failed API call into a friendly message. 503 is special-cased so the
 * page can show the "not enabled / unavailable" state instead of a generic
 * error. English backend validation details are translated; unknown English
 * details never leak to the UI.
 */
export function describeKeyError(err: unknown, fallback: string): KeyErrorInfo {
    const status = requestErrorStatus(err);
    const raw = err instanceof Error ? err.message.trim() : typeof err === "string" ? err.trim() : "";
    const translated = translateDetail(raw);

    if (status === 503) {
        let detail = translated.replace(/[。.]$/, "");
        if (!detail && /^[\x20-\x7e]{1,120}$/.test(raw) && !/service (temporarily )?unavailable/i.test(raw)) {
            detail = raw.replace(/[.]$/, "");
        }
        return {
            status,
            unavailable: true,
            detail,
            message: detail
                ? `个人访问密钥功能当前不可用：${detail}。`
                : "个人访问密钥功能当前不可用，请稍后重试或联系管理员。",
        };
    }
    if (status === 404) {
        return { status, unavailable: false, detail: "", message: "密钥不存在或已被删除，请刷新列表后重试。" };
    }
    if (status === 409) {
        return { status, unavailable: false, detail: "", message: translated || "密钥状态已变化，请刷新列表后重试。" };
    }
    if (status === 429) {
        return { status, unavailable: false, detail: "", message: "操作过于频繁，请稍后重试。" };
    }
    if (status === 403) {
        return { status, unavailable: false, detail: "", message: "没有权限执行此操作。" };
    }
    if (status === 401) {
        return { status, unavailable: false, detail: "", message: "登录已过期，请重新登录。" };
    }
    if (status === 400) {
        return {
            status,
            unavailable: false,
            detail: "",
            message: translated || `${fallback}：请检查填写内容后重试。`,
        };
    }
    if (status !== undefined && status >= 500) {
        return { status, unavailable: false, detail: "", message: "服务暂时不可用，请稍后重试。" };
    }
    if (status === undefined) {
        return {
            status,
            unavailable: false,
            detail: "",
            message: HAS_CJK.test(raw) && raw.length <= 120 ? withFullStop(raw) : `${fallback}：网络连接失败，请检查网络后重试。`,
        };
    }
    return { status, unavailable: false, detail: "", message: translated || `${fallback}，请稍后重试。` };
}
