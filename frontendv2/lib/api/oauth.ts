/**
 * OAuth 2.1 authorization consent API (app-user Authorization Server).
 *
 * The consent page (/oauth/authorize) only collects the user's decision; it
 * forwards the client's query parameters to app-user under the public API
 * base (see docs/architecture/mcp-oauth.md「授权码 + PKCE 流程」):
 *
 *   GET  /oauth/authorize?response_type=code&...   → client name + requested scopes
 *   POST /oauth/authorize  { ...params, decision } → redirect_uri (code/error + state built)
 *
 * Both calls authenticate with the MindBase session token injected by
 * request() (Authorization: Bearer). 401 is preserved (preserveAuthOn401) so
 * the page can re-open the inline LoginModal without losing the OAuth query
 * string, instead of the global 401 handler bouncing to "/".
 */
import { getAuthHeaders, request } from "./client";

/** Query parameters of GET/POST /oauth/authorize (snake_case wire contract). */
export interface OAuthAuthorizeParams {
    response_type?: string;
    client_id?: string;
    redirect_uri?: string;
    scope?: string;
    state?: string;
    code_challenge?: string;
    code_challenge_method?: string;
    resource?: string;
    [key: string]: string | undefined;
}

/** GET /oauth/authorize 200 — validated client + scopes the user is asked to grant. */
export interface OAuthAuthorizeInfo {
    client_id: string;
    client_name: string;
    redirect_uri: string;
    state?: string;
    resource?: string;
    scopes: string[];
}

export type OAuthAuthorizeDecision = "approve" | "deny";

/** POST /oauth/authorize 200 — ready-to-navigate callback URL (code/error + state included). */
export interface OAuthAuthorizeResult {
    redirect_uri: string;
}

function appendParams(search: URLSearchParams, params: OAuthAuthorizeParams): void {
    for (const [key, value] of Object.entries(params)) {
        if (typeof value === "string") search.append(key, value);
    }
}

function buildQuery(params: OAuthAuthorizeParams): string {
    const search = new URLSearchParams();
    appendParams(search, params);
    const qs = search.toString();
    return qs ? `?${qs}` : "";
}

function buildDecisionBody(params: OAuthAuthorizeParams, decision: OAuthAuthorizeDecision): string {
    const body: Record<string, string> = {};
    for (const [key, value] of Object.entries(params)) {
        if (typeof value === "string") body[key] = value;
    }
    // decision always wins over a stray query parameter of the same name.
    body.decision = decision;
    return JSON.stringify(body);
}

export const oauthApi = {
    /**
     * Validate the authorization request and load the client + scope list.
     * 400 (invalid client / redirect_uri / scope / PKCE) surfaces as request()'s
     * Error message; the page shows it and keeps the user on the consent URL.
     */
    inspect: (params: OAuthAuthorizeParams, options: { signal?: AbortSignal } = {}) =>
        request<OAuthAuthorizeInfo>(`/oauth/authorize${buildQuery(params)}`, {
            headers: getAuthHeaders(),
            preserveAuthOn401: true,
            signal: options.signal,
        }),

    /**
     * Submit the consent decision. The backend re-validates every parameter,
     * builds the final redirect URI (code on approve / error=access_denied on
     * deny, state echoed) and returns it; the caller navigates there.
     */
    decide: (params: OAuthAuthorizeParams, decision: OAuthAuthorizeDecision) =>
        request<OAuthAuthorizeResult>("/oauth/authorize", {
            method: "POST",
            headers: { "Content-Type": "application/json", ...getAuthHeaders() },
            body: buildDecisionBody(params, decision),
            preserveAuthOn401: true,
        }),
};
