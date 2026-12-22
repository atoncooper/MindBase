/**
 * Personal MCP API keys — the signed-in user's own access keys (/mcp/keys).
 *
 * A personal key lets a third-party MCP client or script act as the current
 * user. It is always an `external` key named `personal`, bound to the
 * caller's own uid (the request's X-Uid header is ignored), and only its prefix
 * plus SHA-256 digest are stored server-side. The plaintext `secret` is
 * returned once by create / rotate and must never be persisted by callers.
 *
 * All calls go through client.ts request(): app-user exposes the settings
 * proxy at /settings/mcp/api-keys (APISIX /settings/mcp/*); components never
 * fetch directly.
 */
import { getAuthHeaders, request } from "./client";

/** Lifecycle state reported by the server. Expiry is evaluated from expiresAt. */
export type McpApiKeyStatus = "active" | "disabled" | "revoked";

/** Personal keys are always external callers (bound to one fixed user). */
export type McpApiKeyCallerType = "external";

/** One row as returned by the app-user settings proxy (camelCase wire shape). */
export interface McpApiKeyView {
    keyId: string;
    name: string;
    callerType: McpApiKeyCallerType;
    callerName: string;
    /** Display prefix only (e.g. "mcm_AbCdEf12"); never the full secret. */
    keyPrefix: string;
    allowedTools: string[];
    /** Bound user uid as a string; null/absent when not applicable. */
    boundUid?: string | null;
    /** Owner uid of a self-service personal key (omitted on admin-issued keys). */
    ownerUid?: string | number | null;
    status: McpApiKeyStatus;
    expiresAt?: string | null;
    createdAt?: string | null;
    lastUsedAt?: string | null;
    /** Old keyId when this key was created by rotating another key. */
    rotatedFrom?: string | null;
    createdBy?: string | null;
    updatedAt?: string | null;
    revokedAt?: string | null;
}

/** POST /settings/mcp/api-keys body. */
export interface McpApiKeyCreateInput {
    name: string;
    /** 1..64 tool names. */
    allowedTools: string[];
    /** ISO 8601 timestamp in the future; omit / undefined = never expires. */
    expiresAt?: string;
}

/**
 * PATCH /settings/mcp/api-keys/:keyId body.
 * expiresAt: omit to keep the current value, null (or "") to clear it, or an
 * ISO 8601 timestamp in the future to change it.
 */
export interface McpApiKeyUpdateInput {
    name?: string;
    allowedTools?: string[];
    expiresAt?: string | null;
}

/** POST /settings/mcp/api-keys/:keyId/rotate body (default grace = 300s). */
export interface McpApiKeyRotateInput {
    graceSeconds?: number;
}

/** POST /settings/mcp/api-keys/:keyId/revoke body (optional reason). */
export interface McpApiKeyRevokeInput {
    reason?: string;
}

export interface McpApiKeyCreateResult {
    key: McpApiKeyView;
    /** One-time plaintext (`mcm_...`); never returned again. */
    secret: string;
}

export interface McpApiKeyRotateResult {
    key: McpApiKeyView;
    /** One-time plaintext (`mcm_...`) for the replacement key. */
    secret: string;
    /** Old key after its grace-window expiry was set (or revoked immediately). */
    oldKey: McpApiKeyView;
}

export interface McpApiKeyMutationResult {
    key: McpApiKeyView;
}

const BASE_PATH = "/settings/mcp/api-keys";

function keyPath(keyId: string): string {
    return `${BASE_PATH}/${encodeURIComponent(keyId)}`;
}

function jsonHeaders(): Record<string, string> {
    return { "Content-Type": "application/json", ...getAuthHeaders() };
}

export const mcpApiKeysApi = {
    /** List every personal key owned by the signed-in user (newest first). */
    list: () =>
        request<{ items: McpApiKeyView[] }>(BASE_PATH, {
            headers: getAuthHeaders(),
        }),

    /** Create a personal key; the response carries the one-time secret. */
    create: (input: McpApiKeyCreateInput) =>
        request<McpApiKeyCreateResult>(BASE_PATH, {
            method: "POST",
            headers: jsonHeaders(),
            body: JSON.stringify({
                name: input.name,
                allowedTools: input.allowedTools,
                ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
            }),
        }),

    /** Edit name / allowedTools / expiresAt of an active or disabled key. */
    update: (keyId: string, input: McpApiKeyUpdateInput) => {
        const body: Record<string, unknown> = {};
        if (input.name !== undefined) body.name = input.name;
        if (input.allowedTools !== undefined) body.allowedTools = input.allowedTools;
        // null is meaningful (clear expiry) and must be sent explicitly.
        if (input.expiresAt !== undefined) body.expiresAt = input.expiresAt;
        return request<McpApiKeyMutationResult>(keyPath(keyId), {
            method: "PATCH",
            headers: jsonHeaders(),
            body: JSON.stringify(body),
        });
    },

    /**
     * Rotate an active key. A new key + one-time secret are returned; the old
     * key keeps working during the grace window (server default 300s).
     */
    rotate: (keyId: string, input: McpApiKeyRotateInput = {}) =>
        request<McpApiKeyRotateResult>(`${keyPath(keyId)}/rotate`, {
            method: "POST",
            headers: jsonHeaders(),
            body: JSON.stringify(
                input.graceSeconds !== undefined ? { graceSeconds: input.graceSeconds } : {},
            ),
        }),

    /** Revoke a key permanently (irreversible). */
    revoke: (keyId: string, input: McpApiKeyRevokeInput = {}) =>
        request<McpApiKeyMutationResult>(`${keyPath(keyId)}/revoke`, {
            method: "POST",
            headers: jsonHeaders(),
            body: JSON.stringify(input.reason ? { reason: input.reason } : {}),
        }),
};
