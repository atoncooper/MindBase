"use client";

/**
 * OAuth 2.1 consent page — /oauth/authorize?response_type=code&client_id=...
 *
 * Flow (docs/architecture/mcp-oauth.md「授权码 + PKCE 流程」):
 *  1. The MCP client opens this Next.js page with the standard authorization
 *     query string. The page is a public route (RouteGuard) so the full query
 *     is kept while the user logs in via the shared LoginModal.
 *  2. Once authenticated, GET {API base}/oauth/authorize (same query params)
 *     loads the validated client name, scopes and callback URL.
 *  3. 「允许授权」/「拒绝」 → POST {API base}/oauth/authorize with the same
 *     params + decision; the backend returns a ready-made redirect_uri
 *     (code + state, or error=access_denied + state) and we navigate to it.
 *
 * All network calls go through lib/api (oauthApi → request()); this page never
 * calls fetch directly. 401s are preserved (preserveAuthOn401) so an expired
 * session falls back to the inline login modal on the same URL instead of
 * being bounced to "/" and losing the authorization request.
 */
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import {
    oauthApi,
    requestErrorStatus,
    type OAuthAuthorizeDecision,
    type OAuthAuthorizeInfo,
    type OAuthAuthorizeParams,
    type UserInfo,
} from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { LoginModal } from "@/components/login-modal";
import {
    AuthorizeConsentView,
    AuthorizePageFallback,
    type ConsentViewState,
} from "@/components/oauth/authorize-consent";
import { parseRedirectTarget, validateAuthorizeQuery } from "@/components/oauth/authorize-utils";

/** One inspection attempt, keyed by query string + retry counter. */
type InspectResult =
    | { key: string; kind: "info"; info: OAuthAuthorizeInfo }
    | { key: string; kind: "error"; message: string; status?: number };

interface PendingRedirect {
    uri: string;
    decision: OAuthAuthorizeDecision;
}

/** Flatten the URL query into snake_case params (forwarded verbatim; last value wins). */
function readQuery(search: URLSearchParams): OAuthAuthorizeParams {
    const params: OAuthAuthorizeParams = {};
    for (const [key, value] of search.entries()) params[key] = value;
    return params;
}

/**
 * Drop the stored bearer token before AuthProvider.logout(). logout() fires a
 * best-effort DELETE /auth/token with the (possibly stale) token; without this
 * the generic 401 handler would dispatch auth:unauthorized and AuthProvider
 * would router.replace("/"), dropping the OAuth query string. logout() still
 * clears every other auth key and resets React state to unauthenticated.
 */
function clearStoredSessionToken(): void {
    try {
        localStorage.removeItem("session_token");
    } catch {
        /* storage unavailable (private mode): logout() still clears React state */
    }
}

function describeInspectError(err: unknown): { message: string; status?: number } {
    const status = requestErrorStatus(err);
    const raw = err instanceof Error ? err.message.trim() : "";
    if (status === 400) {
        // request() only passes through short, user-safe detail strings; when it
        // falls back to the generic status message, give OAuth-specific guidance.
        const generic = !raw || raw === "请求参数有误";
        return {
            status,
            message: generic
                ? "授权请求未通过校验（客户端、回调地址、scope 或 PKCE 参数无效），或请求已失效。"
                : `授权请求未通过校验：${raw.replace(/[.。]+$/, "")}。`,
        };
    }
    if (status === undefined) {
        return {
            message: /超时|timeout/i.test(raw) ? "请求超时，请重试。" : "网络连接失败，请检查网络后重试。",
        };
    }
    return { status, message: raw || "加载授权信息失败，请稍后重试。" };
}

function describeDecisionError(err: unknown, decision: OAuthAuthorizeDecision): string {
    const action = decision === "approve" ? "授权" : "拒绝";
    const status = requestErrorStatus(err);
    const raw = err instanceof Error ? err.message.trim() : "";
    if (status === 400) {
        const detail = raw && raw !== "请求参数有误" ? `${raw.replace(/[.。]+$/, "")}。` : "";
        return `${action}未完成：${detail}授权请求可能已失效或参数已变更，请重新加载授权信息后重试。`;
    }
    if (status === undefined) {
        return `${action}未完成：网络连接失败，请检查网络后重试。`;
    }
    return `${action}未完成：${raw || "服务暂时不可用，请稍后重试。"}`;
}

function OAuthAuthorizeContent() {
    const { status, login, logout } = useAuth();
    const searchParams = useSearchParams();
    const queryString = searchParams.toString();
    const query = useMemo(() => readQuery(new URLSearchParams(queryString)), [queryString]);
    const validation = useMemo(() => validateAuthorizeQuery(query), [query]);

    const [attempt, setAttempt] = useState(0);
    const [result, setResult] = useState<InspectResult | null>(null);
    const [busy, setBusy] = useState<OAuthAuthorizeDecision | null>(null);
    const [submitError, setSubmitError] = useState("");
    const [pendingRedirect, setPendingRedirect] = useState<PendingRedirect | null>(null);
    const [loginDismissed, setLoginDismissed] = useState(false);
    const [loginNotice, setLoginNotice] = useState("");

    const resultKey = `${queryString}|${attempt}`;
    const expiringRef = useRef(false);
    const submitLockRef = useRef(false);

    /**
     * Session expired / stale token: clear local auth and return to the
     * unauthenticated state on the SAME URL so the inline LoginModal opens and
     * the OAuth query string survives. Status then flips to unauthenticated,
     * which re-opens the modal (loginDismissed reset) and re-runs the flow
     * automatically after the next successful login.
     */
    const expireSession = useCallback(async () => {
        if (expiringRef.current) return;
        expiringRef.current = true;
        try {
            clearStoredSessionToken();
            await logout();
            setResult(null);
            setSubmitError("");
            setPendingRedirect(null);
            setBusy(null);
            submitLockRef.current = false;
            setLoginDismissed(false);
            setLoginNotice("登录状态已失效，请重新登录后继续授权。");
        } finally {
            expiringRef.current = false;
        }
    }, [logout]);

    // While this consent page is mounted, keep the global 401 redirect from
    // navigating to "/" (which would discard the OAuth parameters). Capture
    // phase on window runs before AuthProvider's bubble listener.
    useEffect(() => {
        const onUnauthorized = (event: Event) => {
            event.stopImmediatePropagation();
            void expireSession();
        };
        window.addEventListener("auth:unauthorized", onUnauthorized, { capture: true });
        return () => window.removeEventListener("auth:unauthorized", onUnauthorized, { capture: true });
    }, [expireSession]);

    // Load (and re-validate) the authorization request whenever the user is
    // authenticated and the query / retry counter changes.
    useEffect(() => {
        if (status !== "authenticated" || !validation.ok) return;
        const controller = new AbortController();
        const key = `${queryString}|${attempt}`;
        let live = true;
        void (async () => {
            try {
                const data = await oauthApi.inspect(query, { signal: controller.signal });
                if (!live) return;
                if (!data || typeof data.redirect_uri !== "string" || !data.redirect_uri.trim()) {
                    setResult({ key, kind: "error", message: "授权服务返回了无法识别的响应，请稍后重试。" });
                    return;
                }
                setResult({ key, kind: "info", info: data });
            } catch (err) {
                if (!live || controller.signal.aborted) return;
                if (requestErrorStatus(err) === 401) {
                    live = false;
                    await expireSession();
                    return;
                }
                if (controller.signal.aborted) return;
                setResult({ key, kind: "error", ...describeInspectError(err) });
            }
        })();
        return () => {
            live = false;
            controller.abort();
        };
    }, [status, validation.ok, query, queryString, attempt, expireSession]);

    // Back/forward-cache restore after the callback navigation: leave the
    // "redirecting" state and reload the authorization info fresh.
    useEffect(() => {
        const onPageShow = (event: PageTransitionEvent) => {
            if (!event.persisted) return;
            submitLockRef.current = false;
            setPendingRedirect(null);
            setBusy(null);
            setSubmitError("");
            setResult(null);
            setAttempt((n) => n + 1);
        };
        window.addEventListener("pageshow", onPageShow);
        return () => window.removeEventListener("pageshow", onPageShow);
    }, []);

    const handleLogin = useCallback(
        (token: string, user: UserInfo) => {
            login(token, user);
            setLoginDismissed(false);
            setLoginNotice("");
            setSubmitError("");
        },
        [login],
    );

    const handleRetry = () => {
        if (status !== "authenticated") return;
        setResult(null);
        setSubmitError("");
        setAttempt((n) => n + 1);
    };

    const handleDecision = async (decision: OAuthAuthorizeDecision) => {
        if (!validation.ok || busy !== null || pendingRedirect !== null || submitLockRef.current) return;
        submitLockRef.current = true;
        setBusy(decision);
        setSubmitError("");
        try {
            const res = await oauthApi.decide(query, decision);
            const redirectUri = typeof res?.redirect_uri === "string" ? res.redirect_uri : "";
            if (!parseRedirectTarget(redirectUri)) {
                submitLockRef.current = false;
                setBusy(null);
                setSubmitError("授权服务返回的回跳地址无效或不符合安全要求，已取消跳转。请返回 MCP 客户端重新发起授权。");
                return;
            }
            // Keep the lock + busy state held: the page is navigating away.
            setPendingRedirect({ uri: redirectUri, decision });
            window.location.assign(redirectUri);
        } catch (err) {
            submitLockRef.current = false;
            setBusy(null);
            if (requestErrorStatus(err) === 401) {
                await expireSession();
                return;
            }
            setSubmitError(describeDecisionError(err, decision));
        }
    };

    const currentResult = result && result.key === resultKey ? result : null;

    let view: ConsentViewState;
    if (!validation.ok) {
        view = { kind: "invalid", message: validation.message ?? "授权请求参数无效。", missing: validation.missing };
    } else if (status === "loading") {
        view = { kind: "auth-loading" };
    } else if (status === "unauthenticated") {
        view = { kind: "login-required", notice: loginNotice };
    } else if (pendingRedirect) {
        view = { kind: "redirecting", uri: pendingRedirect.uri, decision: pendingRedirect.decision };
    } else if (!currentResult) {
        view = { kind: "loading" };
    } else if (currentResult.kind === "error") {
        view = { kind: "error", message: currentResult.message, status: currentResult.status };
    } else {
        view = { kind: "ready", info: currentResult.info };
    }

    // Unauthenticated: open the shared LoginModal on this page automatically
    // (it can be dismissed and re-opened from the card). Invalid requests do
    // not ask the user to log in. Re-login after expiry re-arms automatically.
    const loginOpen = validation.ok && status === "unauthenticated" && !loginDismissed;

    return (
        <>
            <AuthorizeConsentView
                state={view}
                busy={busy}
                submitError={submitError}
                onLogin={() => setLoginDismissed(false)}
                onRetry={handleRetry}
                onApprove={() => void handleDecision("approve")}
                onDeny={() => void handleDecision("deny")}
            />
            <LoginModal
                isOpen={loginOpen}
                onClose={() => setLoginDismissed(true)}
                onSuccess={handleLogin}
            />
        </>
    );
}

export default function OAuthAuthorizePage() {
    return (
        <Suspense fallback={<AuthorizePageFallback />}>
            <OAuthAuthorizeContent />
        </Suspense>
    );
}
