"use client";

import type { ReactNode } from "react";
import {
    AlertCircle,
    AlertTriangle,
    Check,
    ExternalLink,
    Info,
    Loader2,
    LogIn,
    RefreshCw,
    ShieldCheck,
} from "lucide-react";
import type { OAuthAuthorizeDecision, OAuthAuthorizeInfo } from "@/lib/api";
import { describeRedirectHost, describeScopes, parseRedirectTarget } from "./authorize-utils";

/** Every visual state the consent page can be in (derived by app/oauth/authorize/page.tsx). */
export type ConsentViewState =
    | { kind: "auth-loading" }
    | { kind: "login-required"; notice: string }
    | { kind: "invalid"; message: string; missing: string[] }
    | { kind: "loading" }
    | { kind: "error"; message: string; status?: number }
    | { kind: "ready"; info: OAuthAuthorizeInfo }
    | { kind: "redirecting"; uri: string; decision: OAuthAuthorizeDecision };

export interface AuthorizeConsentViewProps {
    state: ConsentViewState;
    /** Which decision request is currently in flight (both buttons disabled). */
    busy: OAuthAuthorizeDecision | null;
    /** Inline error from POST /oauth/authorize; the consent choices stay usable. */
    submitError: string;
    onLogin: () => void;
    onRetry: () => void;
    onApprove: () => void;
    onDeny: () => void;
}

/* ── Shell ──────────────────────────────────────────────────────────────── */

function PageShell({ children }: { children: ReactNode }) {
    return (
        <main className="g-account flex min-h-[100dvh] flex-col items-center justify-center bg-[#f8f9fa] px-4 py-8 sm:px-6 sm:py-10">
            <div className="w-full max-w-[540px]">
                <div className="flex items-center justify-center gap-2.5">
                    <span
                        className="grid h-8 w-8 place-items-center rounded-full bg-[#0b57d0] text-[15px] font-semibold text-white"
                        aria-hidden="true"
                    >
                        M
                    </span>
                    <span className="text-[14px] font-medium text-[#5f6368]">MindBase</span>
                </div>
                <div className="mt-5 rounded-[16px] border border-[#dadce0] bg-white shadow-[0_1px_2px_rgba(60,64,67,0.12),0_12px_36px_rgba(32,33,36,0.08)]">
                    {children}
                </div>
                <p className="mt-5 text-center text-[11px] leading-5 text-[#5f6368]">
                    MindBase 账号授权 · 仅在你确认后才会授予权限，授权结果返回给发起请求的 MCP 客户端。
                </p>
            </div>
        </main>
    );
}

function StatusIcon({
    tone,
    children,
}: {
    tone: "info" | "warning" | "error";
    children: ReactNode;
}) {
    const toneClass =
        tone === "error"
            ? "bg-[#fce8e6] text-[#c5221f]"
            : tone === "warning"
              ? "bg-[#fef7e0] text-[#b06000]"
              : "bg-[#e8f0fe] text-[#0b57d0]";
    return (
        <span
            className={`grid h-11 w-11 shrink-0 place-items-center rounded-xl ${toneClass}`}
            aria-hidden="true"
        >
            {children}
        </span>
    );
}

function CardHeader({
    icon,
    eyebrow,
    title,
}: {
    icon: ReactNode;
    eyebrow?: string;
    title: string;
}) {
    return (
        <div className="flex items-start gap-3.5">
            {icon}
            <div className="min-w-0 flex-1">
                {eyebrow && <p className="text-[12px] leading-5 text-[#5f6368]">{eyebrow}</p>}
                <h1
                    className={`${eyebrow ? "mt-0.5" : ""} break-words text-[20px] font-medium leading-7 text-[#202124]`}
                >
                    {title}
                </h1>
            </div>
        </div>
    );
}

function PrimaryButton({
    children,
    onClick,
    disabled,
    className = "",
}: {
    children: ReactNode;
    onClick: () => void;
    disabled?: boolean;
    className?: string;
}) {
    return (
        <button
            type="button"
            onClick={onClick}
            disabled={disabled}
            className={`inline-flex h-10 items-center justify-center gap-2 rounded-lg bg-[#0b57d0] px-6 text-[13px] font-medium text-white transition-colors hover:bg-[#0a4cb5] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0b57d0] focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-60 ${className}`}
        >
            {children}
        </button>
    );
}

/* ── Loading / redirecting ──────────────────────────────────────────────── */

function LoadingBody({ label, hint }: { label: string; hint?: string }) {
    return (
        <div className="flex flex-col items-center px-6 py-14 text-center sm:px-10" role="status" aria-live="polite">
            <Loader2 className="h-6 w-6 animate-spin text-[#0b57d0]" aria-hidden="true" />
            <p className="mt-3 text-[14px] font-medium text-[#202124]">{label}</p>
            {hint && <p className="mt-1.5 max-w-[360px] text-[12px] leading-5 text-[#5f6368]">{hint}</p>}
        </div>
    );
}

function RedirectingBody({ uri, decision }: { uri: string; decision: OAuthAuthorizeDecision }) {
    const target = parseRedirectTarget(uri);
    const approved = decision === "approve";
    return (
        <div className="flex flex-col items-center px-6 py-12 text-center sm:px-10" role="status" aria-live="polite">
            <span
                className={`grid h-12 w-12 place-items-center rounded-full ${approved ? "bg-[#e6f4ea] text-[#188038]" : "bg-[#f1f3f4] text-[#5f6368]"}`}
                aria-hidden="true"
            >
                {approved ? <Check className="h-5 w-5" strokeWidth={2.5} /> : <ShieldCheck className="h-5 w-5" />}
            </span>
            <h1 className="mt-4 text-[19px] font-medium leading-7 text-[#202124]">
                {approved ? "已允许授权，正在返回应用…" : "已拒绝授权，正在返回应用…"}
            </h1>
            <p className="mt-2 max-w-[380px] text-[13px] leading-6 text-[#5f6368]">
                {approved
                    ? "授权码已生成，页面将自动跳转回你刚才确认的回调地址。"
                    : "不会授予任何权限，页面将自动跳转回应用并告知你已拒绝。"}
            </p>
            {target ? (
                <a
                    href={uri}
                    className="mt-5 inline-flex h-10 items-center justify-center gap-2 rounded-lg bg-[#0b57d0] px-5 text-[13px] font-medium text-white transition-colors hover:bg-[#0a4cb5] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0b57d0] focus-visible:ring-offset-2"
                >
                    继续前往 {target.host}
                </a>
            ) : (
                <p className="mt-4 text-[12px] leading-5 text-[#c5221f]">
                    回跳地址无效，无法自动跳转。请关闭本页并返回 MCP 客户端。
                </p>
            )}
            <p className="mt-3 text-[11px] leading-5 text-[#80868b]">
                若页面未自动跳转，请点击上方按钮手动继续。
            </p>
        </div>
    );
}

/* ── Login required / invalid / load error ──────────────────────────────── */

function LoginRequiredBody({ notice, onLogin }: { notice: string; onLogin: () => void }) {
    return (
        <div className="px-5 py-6 sm:px-8 sm:py-8">
            <CardHeader
                icon={
                    <StatusIcon tone="info">
                        <LogIn className="h-5 w-5" aria-hidden="true" />
                    </StatusIcon>
                }
                eyebrow="需要登录"
                title="登录后继续授权"
            />
            <p className="mt-4 text-[13px] leading-6 text-[#5f6368]">
                请先登录 MindBase 账号，以查看是哪个应用在请求授权，以及它申请了哪些工具权限。登录成功后会自动继续，当前授权请求不会丢失。
            </p>
            {notice && (
                <div
                    role="status"
                    className="mt-4 flex items-start gap-2 rounded-lg border border-[#f6d9a8] bg-[#fef7e0] px-3 py-2.5 text-[12px] leading-5 text-[#8a5a00]"
                >
                    <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    <span className="min-w-0 break-words">{notice}</span>
                </div>
            )}
            <div className="mt-6 flex flex-col gap-2 sm:flex-row">
                <PrimaryButton onClick={onLogin} className="w-full sm:w-auto">
                    <LogIn className="h-3.5 w-3.5" aria-hidden="true" />
                    登录 MindBase 账号
                </PrimaryButton>
            </div>
            <p className="mt-3 text-[11px] leading-5 text-[#80868b]">
                登录窗口会自动弹出；如已关闭，可随时点击上方按钮重新打开，本页地址与授权参数保持不变。
            </p>
        </div>
    );
}

function InvalidRequestBody({ message, missing }: { message: string; missing: string[] }) {
    return (
        <div className="px-5 py-6 sm:px-8 sm:py-8">
            <CardHeader
                icon={
                    <StatusIcon tone="error">
                        <AlertTriangle className="h-5 w-5" aria-hidden="true" />
                    </StatusIcon>
                }
                eyebrow="无法继续授权"
                title="授权请求无效"
            />
            <div
                role="alert"
                className="mt-4 rounded-xl border border-[#f3c7c4] bg-[#fce8e6] px-4 py-3 text-[13px] leading-6 text-[#a50e0e]"
            >
                {message}
            </div>
            {missing.length > 0 && (
                <div className="mt-3 flex flex-wrap items-center gap-1.5">
                    <span className="text-[11px] text-[#5f6368]">缺少的参数：</span>
                    {missing.map((key) => (
                        <code
                            key={key}
                            className="rounded bg-[#f1f3f4] px-1.5 py-0.5 font-mono text-[11px] text-[#3c4043]"
                        >
                            {key}
                        </code>
                    ))}
                </div>
            )}
            <div className="mt-5 rounded-xl border border-[#e8eaed] bg-[#f8f9fa] px-4 py-3.5 text-[12px] leading-6 text-[#5f6368]">
                <p className="font-medium text-[#3c4043]">接下来怎么办？</p>
                <p className="mt-1">
                    授权链接可能不完整、在复制时被截断，或请求参数不被支持。请关闭本页，回到发起授权的 MCP 客户端重新发起连接；不要手工修改回调地址或 PKCE 参数。
                </p>
            </div>
        </div>
    );
}

function LoadErrorBody({
    message,
    status,
    onRetry,
}: {
    message: string;
    status?: number;
    onRetry: () => void;
}) {
    const rejected = status === 400;
    return (
        <div className="px-5 py-6 sm:px-8 sm:py-8">
            <CardHeader
                icon={
                    <StatusIcon tone="error">
                        <AlertCircle className="h-5 w-5" aria-hidden="true" />
                    </StatusIcon>
                }
                eyebrow="授权信息不可用"
                title="无法加载授权信息"
            />
            <div
                role="alert"
                className="mt-4 rounded-xl border border-[#f3c7c4] bg-[#fce8e6] px-4 py-3 text-[13px] leading-6 text-[#a50e0e]"
            >
                {message}
            </div>
            <div className="mt-4 rounded-xl border border-[#e8eaed] bg-[#f8f9fa] px-4 py-3.5 text-[12px] leading-6 text-[#5f6368]">
                {rejected ? (
                    <>
                        <p className="font-medium text-[#3c4043]">授权请求可能已失效</p>
                        <p className="mt-1">
                            可能是客户端、回调地址、scope 或 PKCE 参数未通过校验。请返回发起授权的 MCP 客户端重新连接；若该应用刚更新过配置，也可以先重试一次。
                        </p>
                    </>
                ) : (
                    <>
                        <p className="font-medium text-[#3c4043]">暂时无法连接授权服务</p>
                        <p className="mt-1">
                            请确认网络正常后重试；若问题持续，请稍后再试，或返回发起授权的 MCP 客户端重新发起连接。
                        </p>
                    </>
                )}
            </div>
            <div className="mt-6 flex flex-col-reverse gap-2 sm:flex-row sm:items-center sm:justify-end">
                <PrimaryButton onClick={onRetry} className="w-full sm:w-auto">
                    <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                    重试
                </PrimaryButton>
            </div>
        </div>
    );
}

/* ── Consent (ready) ────────────────────────────────────────────────────── */

function ConsentBody({
    info,
    busy,
    submitError,
    onApprove,
    onDeny,
    onRetry,
}: {
    info: OAuthAuthorizeInfo;
    busy: OAuthAuthorizeDecision | null;
    submitError: string;
    onApprove: () => void;
    onDeny: () => void;
    onRetry: () => void;
}) {
    const clientName = info.client_name?.trim() || info.client_id || "未知应用";
    const scopes = describeScopes(info.scopes);
    const redirectHost = describeRedirectHost(info.redirect_uri ?? "");
    const redirectHref = parseRedirectTarget(info.redirect_uri)?.href ?? info.redirect_uri ?? "";
    const submitting = busy !== null;

    return (
        <div className="px-5 py-6 sm:px-8 sm:py-8">
            <div className="flex items-start gap-3.5">
                <span
                    className="grid h-11 w-11 shrink-0 place-items-center rounded-xl bg-[#e8f0fe] text-[#0b57d0]"
                    aria-hidden="true"
                >
                    <ShieldCheck className="h-5 w-5" />
                </span>
                <div className="min-w-0 flex-1">
                    <p className="text-[12px] leading-5 text-[#5f6368]">第三方应用请求授权</p>
                    <h1 className="mt-0.5 break-words text-[20px] font-medium leading-7 text-[#202124]">
                        {clientName}
                    </h1>
                    <p className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] leading-5 text-[#80868b]">
                        <span>客户端 ID</span>
                        <code className="break-all rounded bg-[#f1f3f4] px-1.5 py-0.5 font-mono text-[10.5px] text-[#5f6368]">
                            {info.client_id || "—"}
                        </code>
                    </p>
                </div>
            </div>

            <p className="mt-4 text-[13px] leading-6 text-[#5f6368]">
                该应用希望连接到你的 MindBase 账号，并代表你调用以下 MCP 工具。授权仅覆盖下列权限，不会获得你的登录密码，也无法调用未列出的工具。
            </p>

            <section
                aria-labelledby="oauth-scope-heading"
                className="mt-5 overflow-hidden rounded-xl border border-[#dadce0]"
            >
                <div className="flex items-center justify-between gap-2 border-b border-[#e8eaed] bg-[#f8f9fa] px-4 py-2.5">
                    <h2
                        id="oauth-scope-heading"
                        className="flex items-center gap-1.5 text-[12px] font-medium text-[#3c4043]"
                    >
                        <ShieldCheck className="h-3.5 w-3.5 text-[#0b57d0]" aria-hidden="true" />
                        请求的工具权限
                    </h2>
                    <span className="shrink-0 text-[11px] text-[#5f6368]">
                        {scopes.length > 0 ? `共 ${scopes.length} 项` : "未请求具体权限"}
                    </span>
                </div>
                {scopes.length > 0 ? (
                    <ul className="divide-y divide-[#f1f3f4]">
                        {scopes.map((row) => (
                            <li key={row.scope} className="flex items-start gap-3 px-4 py-3">
                                <span
                                    className="mt-0.5 grid h-5 w-5 shrink-0 place-items-center rounded-full bg-[#e6f4ea] text-[#188038]"
                                    aria-hidden="true"
                                >
                                    <Check className="h-3 w-3" strokeWidth={2.75} />
                                </span>
                                <div className="min-w-0 flex-1">
                                    {row.known ? (
                                        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                                            <span className="text-[13px] font-medium leading-5 text-[#202124]">
                                                {row.label}
                                            </span>
                                            <code className="break-all rounded bg-[#f1f3f4] px-1.5 py-0.5 font-mono text-[10.5px] leading-4 text-[#5f6368]">
                                                {row.scope}
                                            </code>
                                        </div>
                                    ) : (
                                        <>
                                            <code className="break-all font-mono text-[12px] leading-5 text-[#202124]">
                                                {row.scope}
                                            </code>
                                            <p className="mt-0.5 text-[11px] leading-5 text-[#80868b]">
                                                未内置说明的权限，请确认你是否信任该应用。
                                            </p>
                                        </>
                                    )}
                                </div>
                            </li>
                        ))}
                    </ul>
                ) : (
                    <p className="px-4 py-3.5 text-[12px] leading-5 text-[#5f6368]">
                        此应用未请求具体工具权限：仍可完成基本连接，但无法调用任何工具。若你预期它需要读写数据，请拒绝并联系应用提供方。
                    </p>
                )}
            </section>

            <section
                aria-labelledby="oauth-redirect-heading"
                className="mt-4 rounded-xl border border-[#e8eaed] bg-[#f8f9fa] px-4 py-3.5"
            >
                <h2
                    id="oauth-redirect-heading"
                    className="flex items-center gap-1.5 text-[12px] font-medium text-[#3c4043]"
                >
                    <ExternalLink className="h-3.5 w-3.5 text-[#5f6368]" aria-hidden="true" />
                    授权后将跳转至
                </h2>
                <p className="mt-1.5 flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                    <span className="break-all text-[14px] font-medium leading-5 text-[#202124]">
                        {redirectHost || "未知地址"}
                    </span>
                    <span className="text-[11px] text-[#5f6368]">应用回调地址</span>
                </p>
                <code className="mt-1.5 block break-all rounded-md border border-[#e8eaed] bg-white px-2 py-1.5 font-mono text-[10.5px] leading-4 text-[#5f6368]">
                    {redirectHref}
                </code>
                <p className="mt-2 flex items-start gap-1.5 text-[11px] leading-5 text-[#5f6368]">
                    <Info className="mt-0.5 h-3 w-3 shrink-0 text-[#80868b]" aria-hidden="true" />
                    <span>
                        请确认该地址是你信任的应用；授权结果只会发送到这个回调地址，不会发送给其他站点。
                    </span>
                </p>
            </section>

            {submitError && (
                <>
                    <div
                        role="alert"
                        className="mt-4 flex items-start gap-2 rounded-xl border border-[#f3c7c4] bg-[#fce8e6] px-3.5 py-2.5 text-[12px] leading-5 text-[#a50e0e]"
                    >
                        <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                        <span className="min-w-0 break-words">{submitError}</span>
                    </div>
                    <div className="mt-2 flex justify-end">
                        <button
                            type="button"
                            onClick={onRetry}
                            disabled={submitting}
                            className="text-[11px] font-medium text-[#0b57d0] hover:underline disabled:cursor-not-allowed disabled:opacity-50"
                        >
                            重新加载授权信息
                        </button>
                    </div>
                </>
            )}

            <div className="mt-5 flex flex-col-reverse gap-2 sm:flex-row sm:items-center sm:justify-end">
                <button
                    type="button"
                    onClick={onDeny}
                    disabled={submitting}
                    className="inline-flex h-10 items-center justify-center gap-2 rounded-lg border border-[#dadce0] bg-white px-5 text-[13px] font-medium text-[#3c4043] transition-colors hover:bg-[#f8f9fa] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0b57d0] focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50"
                >
                    {busy === "deny" ? (
                        <>
                            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                            正在拒绝…
                        </>
                    ) : (
                        "拒绝"
                    )}
                </button>
                <button
                    type="button"
                    onClick={onApprove}
                    disabled={submitting}
                    className="inline-flex h-10 items-center justify-center gap-2 rounded-lg bg-[#0b57d0] px-6 text-[13px] font-medium text-white transition-colors hover:bg-[#0a4cb5] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0b57d0] focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-60"
                >
                    {busy === "approve" ? (
                        <>
                            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                            正在授权…
                        </>
                    ) : (
                        <>
                            <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
                            允许授权
                        </>
                    )}
                </button>
            </div>
            <p className="mt-3 text-center text-[11px] leading-5 text-[#80868b] sm:text-right">
                同意后将生成一次性授权码，仅用于本次连接；拒绝不会授予任何权限。
            </p>
        </div>
    );
}

/* ── Public components ──────────────────────────────────────────────────── */

/** Route-level Suspense fallback (useSearchParams requires a Suspense boundary). */
export function AuthorizePageFallback() {
    return (
        <PageShell>
            <LoadingBody label="正在加载授权请求…" hint="正在确认登录状态并读取授权信息。" />
        </PageShell>
    );
}

export function AuthorizeConsentView({
    state,
    busy,
    submitError,
    onLogin,
    onRetry,
    onApprove,
    onDeny,
}: AuthorizeConsentViewProps) {
    let body: ReactNode;
    switch (state.kind) {
        case "auth-loading":
            body = <LoadingBody label="正在确认登录状态…" hint="请稍候，正在准备授权确认页。" />;
            break;
        case "login-required":
            body = <LoginRequiredBody notice={state.notice} onLogin={onLogin} />;
            break;
        case "invalid":
            body = <InvalidRequestBody message={state.message} missing={state.missing} />;
            break;
        case "loading":
            body = <LoadingBody label="正在加载授权信息…" hint="正在向 MindBase 授权服务确认应用与请求的权限。" />;
            break;
        case "error":
            body = <LoadErrorBody message={state.message} status={state.status} onRetry={onRetry} />;
            break;
        case "redirecting":
            body = <RedirectingBody uri={state.uri} decision={state.decision} />;
            break;
        case "ready":
            body = (
                <ConsentBody
                    info={state.info}
                    busy={busy}
                    submitError={submitError}
                    onApprove={onApprove}
                    onDeny={onDeny}
                    onRetry={onRetry}
                />
            );
            break;
    }
    return <PageShell>{body}</PageShell>;
}
