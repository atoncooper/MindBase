"use client";

/**
 * Personal MCP API keys — /mcp/keys.
 *
 * Users create keys for third-party MCP clients / scripts that act as
 * themselves. A key is always an external key bound to the caller's own uid
 * (X-Uid is ignored). Plaintext secrets only ever live in the one-time
 * SecretDialog state: never in localStorage, list state, URL or console.
 *
 * All network calls go through mcpApiKeysApi (lib/api), never fetch().
 */
import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { McpNavigation, ConnectionDetails, GuideLink } from "./connection";
import { NavBar } from "@/components/nav-bar";
import { ConfirmDialog } from "@/components/confirm-dialog";
import {
    mcpApiKeysApi,
    type McpApiKeyUpdateInput,
    type McpApiKeyView,
} from "@/lib/api";
import {
    AlertCircle,

    Ban,
    CheckCircle2,
    Clock,
    Info,
    KeyRound,
    Loader2,
    Pencil,
    Plus,
    RefreshCw,
    Trash2,
    XCircle,
} from "lucide-react";
import { ExpiryPicker, ToolPermissions } from "./key-options";
import { SecretDialog, type SecretReveal } from "./secret-dialog";
import {
    isKnownTool,
    normalizeToolNames,
    orderSelectedTools,
    toolLabel,
} from "./tool-catalog";
import {
    DEFAULT_ROTATE_GRACE_SECONDS,
    countCodePoints,
    describeKeyError,
    formatDateTime,
    expiryValue,
    type ExpiryChoice,
    isKeyExpired,
} from "./key-utils";

type Phase = "loading" | "ready" | "error" | "unavailable";
type ActionKind = "rotate" | "revoke";

interface KeyFormState {
    name: string;
    /** Selected tool names (known + preserved unknown tools from an existing key). */
    tools: string[];
    expiry: ExpiryChoice;
}

function emptyForm(): KeyFormState {
    return { name: "", tools: [], expiry: 30 };
}

function buildEditForm(key: McpApiKeyView): KeyFormState {
    return {
        name: key.name ?? "",
        tools: normalizeToolNames(key.allowedTools),
        expiry: key.expiresAt ? "keep" : "never",
    };
}

const STATUS_BADGE_BASE =
    "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium leading-4 whitespace-nowrap";

function StatusBadge({ item }: { item: McpApiKeyView }) {
    if (item.status === "revoked") {
        return (
            <span className={STATUS_BADGE_BASE + " bg-[#fce8e6] text-[#c5221f]"}>
                <XCircle className="h-3 w-3" aria-hidden="true" />
                已撤销
            </span>
        );
    }
    if (item.status === "disabled") {
        return (
            <span className={STATUS_BADGE_BASE + " bg-[#fef7e0] text-[#8a5a00]"}>
                <Ban className="h-3 w-3" aria-hidden="true" />
                已禁用
            </span>
        );
    }
    if (item.status === "active" && isKeyExpired(item)) {
        return (
            <span
                className={STATUS_BADGE_BASE + " bg-[#fef7e0] text-[#8a5a00]"}
                title="已超过过期时间，这把密钥无法再通过校验"
            >
                <Clock className="h-3 w-3" aria-hidden="true" />
                已过期
            </span>
        );
    }
    if (item.status === "active") {
        return (
            <span className={STATUS_BADGE_BASE + " bg-[#e6f4ea] text-[#188038]"}>
                <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
                启用中
            </span>
        );
    }
    return (
        <span className={STATUS_BADGE_BASE + " bg-[#f1f3f4] text-[#5f6368]"}>
            <Info className="h-3 w-3" aria-hidden="true" />
            {String(item.status || "未知状态")}
        </span>
    );
}

function ToolChips({ tools }: { tools: string[] }) {
    const list = normalizeToolNames(tools);
    if (list.length === 0) {
        return <p className="text-[12px] text-[#c5221f]">未配置允许的工具，这把密钥无法调用任何工具。</p>;
    }
    return (
        <ul className="divide-y divide-[#e8eaed] overflow-hidden rounded-lg border border-[#e8eaed]" aria-label="允许的工具">
            {list.map((name) => {
                const label = toolLabel(name);
                return (
                    <li
                        key={name}
                        className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 bg-white px-3 py-2 text-[12px] leading-4 text-[#3c4043]"
                    >
                        {label ? (
                            <>
                                <span>{label}</span>
                                <code className="break-all font-mono text-[10.5px] text-[#80868b]">{name}</code>
                            </>
                        ) : (
                            <code className="break-all font-mono text-[10.5px] text-[#5f6368]" title="未内置说明的工具名">
                                {name}
                            </code>
                        )}
                    </li>
                );
            })}
        </ul>
    );
}

function MetaItem({ label, children }: { label: string; children: ReactNode }) {
    return (
        <div className="min-w-0">
            <dt className="text-[11px] leading-4 text-[#80868b]">{label}</dt>
            <dd className="mt-0.5 break-words text-[12px] leading-5 text-[#3c4043]">{children}</dd>
        </div>
    );
}

function TimeValue({ iso, fallback, withSeconds = false }: { iso?: string | null; fallback: string; withSeconds?: boolean }) {
    if (!iso) return <span className="text-[#80868b]">{fallback}</span>;
    return (
        <time dateTime={iso} title={iso} className="tabular-nums">
            {formatDateTime(iso, withSeconds)}
        </time>
    );
}

export function McpKeysView() {
    const [phase, setPhase] = useState<Phase>("loading");
    const [keys, setKeys] = useState<McpApiKeyView[]>([]);
    const [disabledReason, setDisabledReason] = useState("");
    const [refreshing, setRefreshing] = useState(false);
    const [error, setError] = useState("");
    const [notice, setNotice] = useState("");

    const [formMode, setFormMode] = useState<"create" | "edit" | null>(null);
    const [editingKey, setEditingKey] = useState<McpApiKeyView | null>(null);
    const [form, setForm] = useState<KeyFormState>(emptyForm);
    const [formError, setFormError] = useState("");
    const [saving, setSaving] = useState(false);

    const [reveal, setReveal] = useState<SecretReveal | null>(null);
    const [rotateTarget, setRotateTarget] = useState<McpApiKeyView | null>(null);
    const [revokeTarget, setRevokeTarget] = useState<McpApiKeyView | null>(null);
    const [actionBusy, setActionBusy] = useState<ActionKind | null>(null);

    const formRef = useRef<HTMLElement | null>(null);
    const nameInputRef = useRef<HTMLInputElement | null>(null);

    const load = useCallback(async (options: { silent?: boolean } = {}) => {
        const silent = options.silent === true;
        setRefreshing(true);
        if (!silent) {
            setPhase((prev) => (prev === "ready" ? prev : "loading"));
            setError("");
        }
        try {
            const data = await mcpApiKeysApi.list();
            const items = Array.isArray(data?.items) ? data.items : [];
            setKeys(items);
            setDisabledReason("");
            setError("");
            setPhase("ready");
        } catch (err) {
            const info = describeKeyError(err, "加载访问密钥失败");
            if (info.unavailable) {
                setKeys([]);
                setDisabledReason(info.detail);
                setError("");
                setPhase("unavailable");
            } else if (silent) {
                setError(info.message);
            } else {
                setKeys([]);
                setError(info.message);
                setPhase("error");
            }
        } finally {
            setRefreshing(false);
        }
    }, []);

    useEffect(() => {
        // Initial list fetch on mount: state updates inside load() are the point
        // of the effect (same pattern as /mcp), so the sync-setState rule is
        // intentionally suppressed here.
        // eslint-disable-next-line react-hooks/set-state-in-effect
        void load();
    }, [load]);

    // Bring the create/edit panel into view below the sticky navbar.
    useEffect(() => {
        if (!formMode) return;
        const raf = window.requestAnimationFrame(() => {
            formRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
        });
        return () => window.cancelAnimationFrame(raf);
    }, [formMode, editingKey?.keyId]);

    function openCreate() {
        if (phase === "unavailable") return;
        setFormMode("create");
        setEditingKey(null);
        setForm(emptyForm());
        setFormError("");
        setError("");
        setNotice("");
        setSaving(false);
    }

    function openEdit(key: McpApiKeyView) {
        if (key.status === "revoked") return;
        setFormMode("edit");
        setEditingKey(key);
        setForm(buildEditForm(key));
        setFormError("");
        setError("");
        setNotice("");
        setSaving(false);
    }

    function closeForm() {
        if (saving) return;
        setFormMode(null);
        setEditingKey(null);
        setForm(emptyForm());
        setFormError("");
    }

    function updateForm(patch: Partial<KeyFormState>) {
        setForm((prev) => ({ ...prev, ...patch }));
        if (formError) setFormError("");
    }

    async function handleSubmit(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
        if (saving || formMode === null) return;
        setFormError("");
        setError("");
        setNotice("");

        const trimmedName = form.name.trim();
        const nameLength = countCodePoints(trimmedName);
        if (nameLength < 1) {
            setFormError("请填写密钥名称。");
            nameInputRef.current?.focus();
            return;
        }
        if (nameLength > 64) {
            setFormError("密钥名称不能超过 64 个字符（当前 " + nameLength + " 个）。");
            nameInputRef.current?.focus();
            return;
        }

        // Known tools in canonical catalog order, then any unknown tools the
        // server returned for this key (kept so editing never silently drops them).
        const extras = form.tools.filter((t) => !isKnownTool(t));
        const allowedTools = [...orderSelectedTools(form.tools), ...extras];
        if (allowedTools.length === 0) {
            setFormError("请至少选择 1 项工具权限。");
            return;
        }
        if (allowedTools.length > 64) {
            setFormError("工具权限最多选择 64 项。");
            return;
        }

        const expiresAtForRequest = expiryValue(form.expiry);

        setSaving(true);
        try {
            if (formMode === "edit" && editingKey) {
                const patch: McpApiKeyUpdateInput = { name: trimmedName, allowedTools };
                if (expiresAtForRequest !== undefined && (expiresAtForRequest !== null || editingKey.expiresAt)) {
                    patch.expiresAt = expiresAtForRequest;
                }
                const res = await mcpApiKeysApi.update(editingKey.keyId, patch);
                if (!res || !res.key) {
                    setFormError("服务端返回异常，请刷新列表确认修改是否已保存。");
                    return;
                }
                const updated = res.key;
                setKeys((prev) => prev.map((k) => (k.keyId === updated.keyId ? updated : k)));
                setFormMode(null);
                setEditingKey(null);
                setForm(emptyForm());
                setError("");
                setNotice("已保存「" + (updated.name || "未命名密钥") + "」的修改。");
                return;
            }

            const createInput = {
                name: trimmedName,
                allowedTools,
                ...(typeof expiresAtForRequest === "string" ? { expiresAt: expiresAtForRequest } : {}),
            };
            const res = await mcpApiKeysApi.create(createInput);
            if (!res || !res.key) {
                setFormError("服务端返回异常，请刷新列表确认密钥是否已创建。");
                return;
            }
            const created = res.key;
            setKeys((prev) => [created, ...prev.filter((k) => k.keyId !== created.keyId)]);
            setFormMode(null);
            setEditingKey(null);
            setForm(emptyForm());
            setError("");
            setNotice("");
            if (typeof res.secret === "string" && res.secret.length > 0) {
                setReveal({ mode: "created", key: created, secret: res.secret });
            } else {
                setNotice("已创建「" + (created.name || "未命名密钥") + "」，但未收到密钥明文；请刷新列表确认后重新创建。");
            }
        } catch (err) {
            const info = describeKeyError(err, formMode === "edit" ? "保存修改失败" : "创建密钥失败");
            if (info.unavailable) {
                setFormError(info.message);
                setKeys([]);
                setDisabledReason(info.detail);
                setPhase("unavailable");
            } else {
                setFormError(info.message);
            }
        } finally {
            setSaving(false);
        }
    }

    async function confirmRotate() {
        const target = rotateTarget;
        if (!target || actionBusy !== null) return;
        setActionBusy("rotate");
        setError("");
        setNotice("");
        try {
            const res = await mcpApiKeysApi.rotate(target.keyId);
            if (!res || !res.key) {
                setRotateTarget(null);
                setError("轮换失败：服务端返回了无法识别的响应，请刷新列表确认密钥状态。");
                return;
            }
            const oldKey = res.oldKey ?? target;
            const newKey = res.key;
            setKeys((prev) => {
                const withOld = prev.map((k) => (k.keyId === oldKey.keyId ? oldKey : k));
                return [newKey, ...withOld.filter((k) => k.keyId !== newKey.keyId)];
            });
            setRotateTarget(null);
            if (typeof res.secret === "string" && res.secret.length > 0) {
                setReveal({ mode: "rotated", key: newKey, secret: res.secret, oldKey });
            } else {
                setNotice("已轮换「" + (newKey.name || target.name || "未命名密钥") + "」，但未收到新密钥明文；请刷新列表确认后重新轮换。");
            }
        } catch (err) {
            setRotateTarget(null);
            const info = describeKeyError(err, "轮换密钥失败");
            if (info.unavailable) {
                setKeys([]);
                setDisabledReason(info.detail);
                setPhase("unavailable");
            } else {
                setError(info.message);
            }
        } finally {
            setActionBusy(null);
        }
    }

    async function confirmRevoke() {
        const target = revokeTarget;
        if (!target || actionBusy !== null) return;
        setActionBusy("revoke");
        setError("");
        setNotice("");
        try {
            const res = await mcpApiKeysApi.revoke(target.keyId);
            if (!res || !res.key) {
                setRevokeTarget(null);
                setError("撤销失败：服务端返回了无法识别的响应，请刷新列表确认密钥状态。");
                return;
            }
            const updated = res.key;
            setKeys((prev) => prev.map((k) => (k.keyId === updated.keyId ? updated : k)));
            if (formMode === "edit" && editingKey && editingKey.keyId === updated.keyId) {
                setFormMode(null);
                setEditingKey(null);
                setForm(emptyForm());
                setFormError("");
            }
            setRevokeTarget(null);
            setNotice("已撤销「" + (updated.name || target.name || "未命名密钥") + "」，该密钥不再可用。");
        } catch (err) {
            setRevokeTarget(null);
            const info = describeKeyError(err, "撤销密钥失败");
            if (info.unavailable) {
                setKeys([]);
                setDisabledReason(info.detail);
                setPhase("unavailable");
            } else {
                setError(info.message);
            }
        } finally {
            setActionBusy(null);
        }
    }

    const unavailable = phase === "unavailable";
    const nameLength = Array.from(form.name).length;
    const editing = formMode === "edit" && editingKey !== null;
    const formTitle = editing ? "编辑访问密钥" : "创建访问密钥";
    const createDisabled = phase === "loading" || unavailable || saving;
    const refreshDisabled = refreshing || phase === "loading";

    return (
        <>
            <NavBar />
            <main className="min-h-[calc(100dvh-3rem)] bg-[#f8f9fa]">
                <div className="mx-auto w-full max-w-[980px] px-4 py-7 sm:px-8 sm:py-10">
                    <McpNavigation personal />
                    <header className="flex flex-wrap items-center justify-between gap-4">
                        <div className="min-w-0">
                            <h1 className="mt-2 break-words text-[26px] font-medium leading-8 text-[#202124]">
                                我的访问密钥
                            </h1>
                            <p className="mt-1 max-w-[660px] text-[13px] leading-relaxed text-[#5f6368]">
                                管理第三方客户端对笔记、白板和测验工具的访问权限。
                            </p>
                        </div>
                        <div className="flex max-w-full shrink-0 flex-wrap items-center gap-2">
                            <GuideLink newTab={Boolean(formMode)} />
                            <button
                                type="button"
                                onClick={() => void load({ silent: phase === "ready" })}
                                disabled={refreshDisabled}
                                aria-label="刷新访问密钥列表" title="刷新密钥"
                                className="inline-flex h-9 items-center gap-1.5 rounded-md border border-[#dadce0] bg-white px-3 text-[12px] font-medium text-[#3c4043] transition-colors hover:bg-[#f1f3f4] disabled:cursor-not-allowed disabled:opacity-50"
                            >
                                <RefreshCw className={"h-3.5 w-3.5" + (refreshing ? " animate-spin" : "") + (phase === "loading" ? " animate-spin" : "")} aria-hidden="true" />
                            </button>
                            {(keys.length > 0 || formMode === "create") && <button
                                type="button"
                                onClick={() => (formMode === "create" ? closeForm() : openCreate())}
                                disabled={createDisabled || (formMode === "create" && saving)}
                                title={unavailable ? "个人访问密钥功能当前不可用" : undefined}
                                className="inline-flex h-9 items-center gap-1.5 rounded-md bg-[#0b57d0] px-3.5 text-[12px] font-medium text-white transition-colors hover:bg-[#0a4cb5] disabled:cursor-not-allowed disabled:opacity-50"
                            >
                                <Plus
                                    className={"h-3.5 w-3.5 transition-transform" + (formMode === "create" ? " rotate-45" : "")}
                                    aria-hidden="true"
                                />
                                {formMode === "create" ? "收起表单" : "创建密钥"}
                            </button>}
                        </div>
                    </header>

                    {phase === "ready" && !formMode && <ConnectionDetails />}

                    {phase === "ready" && notice && (
                        <div
                            role="status"
                            aria-live="polite"
                            className="mt-5 flex items-start gap-2 rounded-xl border border-[#b7e1cd] bg-[#e6f4ea] px-4 py-3 text-[13px] leading-6 text-[#137333]"
                        >
                            <CheckCircle2 className="mt-1 h-4 w-4 shrink-0" aria-hidden="true" />
                            <p className="min-w-0 break-words">{notice}</p>
                        </div>
                    )}
                    {phase === "ready" && error && (
                        <div
                            role="alert"
                            className="mt-5 flex items-start gap-2 rounded-xl border border-[#f3c7c4] bg-[#fce8e6] px-4 py-3 text-[13px] leading-6 text-[#c5221f]"
                        >
                            <AlertCircle className="mt-1 h-4 w-4 shrink-0" aria-hidden="true" />
                            <p className="min-w-0 break-words">{error}</p>
                        </div>
                    )}

                    {formMode !== null && (
                        <section
                            ref={formRef}
                            aria-labelledby="mcp-key-form-title"
                            className="mt-6 scroll-mt-16 rounded-xl border border-[#dadce0] bg-white p-5 sm:p-6"
                        >
                            <div className="flex items-start justify-between gap-3">
                                <div className="min-w-0">
                                    <h2 id="mcp-key-form-title" className="text-[15px] font-medium text-[#202124]">
                                        {formTitle}
                                    </h2>
                                    <p className="mt-1 text-[12px] leading-5 text-[#5f6368]">
                                        {editing
                                            ? "可修改名称、工具权限与过期时间；明文密钥不会再次显示。如需更换密钥，请在列表中点击「轮换」。"
                                            : "密钥固定绑定你的账号；创建成功后将弹出一次性的密钥明文，请立即复制保存。"}
                                    </p>
                                </div>
                                <button
                                    type="button"
                                    onClick={closeForm}
                                    disabled={saving}
                                    aria-label="关闭表单"
                                    className="grid h-8 w-8 shrink-0 place-items-center rounded-full text-[#5f6368] transition-colors hover:bg-[#f1f3f4] hover:text-[#202124] disabled:opacity-50"
                                >
                                    <span aria-hidden="true" className="text-[18px] leading-none">
                                        ×
                                    </span>
                                </button>
                            </div>

                            <form onSubmit={(e) => void handleSubmit(e)} noValidate className="mt-4">
                                <div>
                                    <div className="flex items-center justify-between gap-2">
                                        <label htmlFor="mcp-key-name" className="text-sm font-medium text-[#24364c]">
                                            密钥名称
                                        </label>
                                        <span
                                            className={
                                                "text-[11px] tabular-nums " +
                                                (nameLength > 64 ? "text-[#c5221f]" : "text-[#80868b]")
                                            }
                                            aria-hidden="true"
                                        >
                                            {nameLength}/64
                                        </span>
                                    </div>
                                    <input
                                        id="mcp-key-name"
                                        ref={nameInputRef}
                                        type="text"
                                        autoComplete="off"
                                        spellCheck={false}
                                        value={form.name}
                                        disabled={saving}
                                        onChange={(e) => updateForm({ name: e.target.value })}
                                        placeholder="例如「桌面笔记助手」或「本地脚本」"
                                        aria-invalid={nameLength > 64}
                                        className="mt-1 h-10 w-full rounded-md border border-[#dadce0] bg-white px-3 text-[13px] text-[#202124] outline-none transition-colors placeholder:text-[#9aa0a6] focus:border-[#0b57d0] focus:ring-2 focus:ring-[#0b57d0]/15 disabled:bg-[#f8f9fa]"
                                    />
                                </div>

                                <ExpiryPicker
                                    value={form.expiry}
                                    original={editingKey?.expiresAt}
                                    disabled={saving}
                                    onChange={(expiry) => updateForm({ expiry })}
                                />
                                <ToolPermissions
                                    value={form.tools}
                                    original={editingKey?.allowedTools}
                                    disabled={saving}
                                    onChange={(tools) => updateForm({ tools })}
                                />

                                {formError && (
                                    <div
                                        role="alert"
                                        className="mt-4 flex items-start gap-2 rounded-lg border border-[#f3c7c4] bg-[#fce8e6] px-3 py-2.5 text-[12px] leading-5 text-[#a50e0e]"
                                    >
                                        <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                                        <span className="min-w-0 break-words">{formError}</span>
                                    </div>
                                )}

                                <div className="mt-5 flex flex-col-reverse gap-2 sm:flex-row sm:items-center sm:justify-end">
                                    <button
                                        type="button"
                                        onClick={closeForm}
                                        disabled={saving}
                                        className="inline-flex h-9 items-center justify-center rounded-md border border-[#dadce0] bg-white px-4 text-[12px] font-medium text-[#3c4043] transition-colors hover:bg-[#f1f3f4] disabled:opacity-50"
                                    >
                                        取消
                                    </button>
                                    <button
                                        type="submit"
                                        disabled={saving}
                                        className="inline-flex h-9 items-center justify-center gap-1.5 rounded-md bg-[#0b57d0] px-4 text-[12px] font-medium text-white transition-colors hover:bg-[#0a4cb5] disabled:cursor-not-allowed disabled:opacity-60"
                                    >
                                        {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
                                        {saving
                                            ? editing
                                                ? "正在保存…"
                                                : "正在创建…"
                                            : editing
                                              ? "保存修改"
                                              : "创建密钥"}
                                    </button>
                                </div>
                                <p className="mt-3 text-[11px] leading-5 text-[#80868b]">
                                    {editing
                                        ? "只有启用中或已禁用的密钥可以编辑；已撤销的密钥不可修改，且修改不会重新显示明文密钥。"
                                        : "创建成功后会弹出一次性明文密钥；关闭弹窗后无法再次查看。"}
                                </p>
                            </form>
                        </section>
                    )}

                    {phase === "loading" && (
                        <section
                            className="mt-6 rounded-xl border border-[#dadce0] bg-white p-8 text-center"
                            role="status"
                            aria-live="polite"
                        >
                            <Loader2 className="mx-auto h-6 w-6 animate-spin text-[#0b57d0]" aria-hidden="true" />
                            <p className="mt-3 text-[13px] text-[#5f6368]">正在加载你的访问密钥…</p>
                        </section>
                    )}

                    {phase === "error" && (
                        <section className="mt-6 rounded-xl border border-[#dadce0] bg-white p-6 text-center sm:p-8" role="alert">
                            <span className="mx-auto grid h-11 w-11 place-items-center rounded-full bg-[#fce8e6] text-[#c5221f]" aria-hidden="true">
                                <AlertCircle className="h-5 w-5" />
                            </span>
                            <h2 className="mt-3 text-[15px] font-medium text-[#202124]">加载访问密钥失败</h2>
                            <p className="mx-auto mt-1.5 max-w-[460px] break-words text-[13px] leading-6 text-[#5f6368]">
                                {error || "请稍后重试。"}
                            </p>
                            <button
                                type="button"
                                onClick={() => void load()}
                                disabled={refreshing}
                                className="mt-4 inline-flex h-9 items-center gap-1.5 rounded-md bg-[#0b57d0] px-4 text-[12px] font-medium text-white transition-colors hover:bg-[#0a4cb5] disabled:opacity-50"
                            >
                                <RefreshCw className={"h-3.5 w-3.5" + (refreshing ? " animate-spin" : "")} aria-hidden="true" />
                                重试
                            </button>
                        </section>
                    )}

                    {phase === "unavailable" && (
                        <section className="mt-6 rounded-xl border border-[#dadce0] bg-white p-6 text-center sm:p-8" role="status" aria-live="polite">
                            <span className="mx-auto grid h-12 w-12 place-items-center rounded-full bg-[#fef7e0] text-[#b06000]" aria-hidden="true">
                                <KeyRound className="h-5 w-5" />
                            </span>
                            <h2 className="mt-3 text-[15px] font-medium text-[#202124]">个人访问密钥功能暂未启用</h2>
                            <p className="mx-auto mt-1.5 max-w-[500px] text-[13px] leading-6 text-[#5f6368]">
                                请稍后重试，或联系管理员确认是否已启用个人密钥。
                            </p>
                            {disabledReason && (
                                <p className="mx-auto mt-2.5 max-w-[500px] break-words rounded-md bg-[#f8f9fa] px-2.5 py-1.5 font-mono text-[11px] leading-5 text-[#80868b]">
                                    服务端提示：{disabledReason}
                                </p>
                            )}
                            <button
                                type="button"
                                onClick={() => void load()}
                                disabled={refreshing}
                                className="mt-4 inline-flex h-9 items-center gap-1.5 rounded-md bg-[#0b57d0] px-4 text-[12px] font-medium text-white transition-colors hover:bg-[#0a4cb5] disabled:opacity-50"
                            >
                                <RefreshCw className={"h-3.5 w-3.5" + (refreshing ? " animate-spin" : "")} aria-hidden="true" />
                                重新加载
                            </button>
                        </section>
                    )}

                    {phase === "ready" && !formMode && keys.length === 0 && (
                        <section className="mt-5 flex flex-col-reverse items-center justify-between gap-4 overflow-hidden rounded-[16px] border border-[#dce2eb] bg-white px-6 py-7 text-center sm:flex-row sm:px-10 sm:py-10 sm:text-left">
                            <div>
                                <h2 className="text-lg font-semibold text-[#19283d]">还没有访问密钥</h2>
                                <p className="mt-2 max-w-[380px] text-[14px] leading-6 text-[#58687d]">
                                    为每个客户端单独创建密钥，随时调整权限或撤销访问。初次连接建议只开放读取权限。
                                </p>
                                <button type="button" onClick={openCreate} disabled={createDisabled}
                                    className="mt-5 inline-flex h-10 items-center gap-2 rounded-lg bg-[#0b57d0] px-4 text-[13px] font-medium text-white hover:bg-[#084bb6] disabled:opacity-50">
                                    <Plus size={16} aria-hidden="true" />创建第一把密钥
                                </button>
                            </div>
                            <svg viewBox="0 0 270 176" aria-hidden="true" className="w-40 shrink-0 sm:w-[32%]">
                                <defs>
                                    <pattern id="key-dots" width="14" height="14" patternUnits="userSpaceOnUse">
                                        <circle cx="7" cy="7" r="1.3" fill="#c8dafa" />
                                    </pattern>
                                </defs>
                                <rect x="4" y="4" width="262" height="168" rx="68" fill="url(#key-dots)" />
                                <g transform="rotate(-10 130 84)">
                                    <rect x="53" y="34" width="154" height="101" rx="14" fill="#d6e5ff" stroke="#afcbfa" />
                                    <rect x="46" y="25" width="154" height="101" rx="14" fill="#f8fbff" stroke="#82aaf0" strokeWidth="1.6" />
                                    <path d="M65 48h43M65 59h24" stroke="#9bbaf1" strokeLinecap="round" strokeWidth="5" />
                                    <rect x="64" y="80" width="117" height="26" rx="6" fill="#e4edff" />
                                    {[77,89,101,113,125,137].map(cx => <circle key={cx} cx={cx} cy="93" r="3" fill="#4277d7" />)}
                                </g>
                                <g transform="translate(148 74) rotate(8)">
                                    <circle cx="40" cy="40" r="39" fill="#155ad4" stroke="white" strokeWidth="5" />
                                    <KeyRound x="19" y="19" size={42} strokeWidth={1.8} color="white" />
                                </g>
                            </svg>
                        </section>
                    )}

                    {phase === "ready" && keys.length > 0 && (
                        <>
                            <div className="mt-6 flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                                <h2 className="text-[13px] font-medium text-[#3c4043]">我的密钥</h2>
                                <span className="text-[11px] text-[#80868b]">
                                    共 {keys.length} 把 · 明文密钥仅在创建或轮换时显示一次
                                </span>
                            </div>
                            <div className="mt-3 grid gap-4">
                                {keys.map((item) => {
                                    const tools = normalizeToolNames(item.allowedTools);
                                    const boundUid =
                                        item.boundUid != null && String(item.boundUid) !== ""
                                            ? String(item.boundUid)
                                            : item.ownerUid != null
                                              ? String(item.ownerUid)
                                              : "";
                                    const isRevoked = item.status === "revoked";
                                    const isActive = item.status === "active";
                                    const isDisabled = item.status === "disabled";
                                    return (
                                        <section
                                            key={item.keyId}
                                            aria-label={"访问密钥 " + (item.name || "未命名密钥")}
                                            className={
                                                "rounded-xl border bg-white p-5 sm:p-6 " +
                                                (isRevoked ? "border-[#e8eaed]" : "border-[#dadce0]")
                                            }
                                        >
                                            <div className="flex flex-wrap items-start justify-between gap-3">
                                                <div className="min-w-0 flex-1 basis-[240px]">
                                                    <div className="flex flex-wrap items-center gap-2">
                                                        <h3
                                                            className={
                                                                "min-w-0 break-words text-[15px] font-medium " +
                                                                (isRevoked ? "text-[#5f6368]" : "text-[#202124]")
                                                            }
                                                        >
                                                            {item.name || "未命名密钥"}
                                                        </h3>
                                                        <StatusBadge item={item} />
                                                        <span className="inline-flex items-center gap-1 rounded-full bg-[#f1f3f4] px-2 py-0.5 text-[11px] leading-4 text-[#5f6368]">
                                                            <KeyRound className="h-3 w-3" aria-hidden="true" />
                                                            仅限本人
                                                        </span>
                                                    </div>
                                                    <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11.5px] leading-5 text-[#80868b]">
                                                        <span>密钥前缀</span>
                                                        <code className="break-all rounded bg-[#f1f3f4] px-1.5 py-0.5 font-mono text-[11px] text-[#3c4043]">
                                                            {item.keyPrefix || "—"}
                                                        </code>
                                                        {item.rotatedFrom && (
                                                            <span className="break-all">
                                                                轮换自{" "}
                                                                <code className="rounded bg-[#f1f3f4] px-1.5 py-0.5 font-mono text-[10.5px] text-[#5f6368]">
                                                                    {item.rotatedFrom}
                                                                </code>
                                                            </span>
                                                        )}
                                                    </div>
                                                </div>
                                                <div className="flex max-w-full shrink-0 flex-wrap items-center gap-1.5">
                                                    {isRevoked ? (
                                                        <span className="text-[11px] text-[#80868b]">已撤销，不可恢复</span>
                                                    ) : (
                                                        <>
                                                            <button
                                                                type="button"
                                                                onClick={() => openEdit(item)}
                                                                className="inline-flex h-8 items-center gap-1 rounded-md border border-[#dadce0] bg-white px-2.5 text-[11.5px] font-medium text-[#3c4043] transition-colors hover:bg-[#f1f3f4]"
                                                            >
                                                                <Pencil className="h-3 w-3" aria-hidden="true" />
                                                                编辑
                                                            </button>
                                                            {isActive && (
                                                                <button
                                                                    type="button"
                                                                    onClick={() => {
                                                                        setError("");
                                                                        setNotice("");
                                                                        setRotateTarget(item);
                                                                    }}
                                                                    className="inline-flex h-8 items-center gap-1 rounded-md border border-[#dadce0] bg-white px-2.5 text-[11.5px] font-medium text-[#0b57d0] transition-colors hover:bg-[#f0f5ff]"
                                                                >
                                                                    <RefreshCw className="h-3 w-3" aria-hidden="true" />
                                                                    轮换
                                                                </button>
                                                            )}
                                                            {(isActive || isDisabled) && (
                                                                <button
                                                                    type="button"
                                                                    onClick={() => {
                                                                        setError("");
                                                                        setNotice("");
                                                                        setRevokeTarget(item);
                                                                    }}
                                                                    className="inline-flex h-8 items-center gap-1 rounded-md border border-[#dadce0] bg-white px-2.5 text-[11.5px] font-medium text-[#c5221f] transition-colors hover:border-[#f3c7c4] hover:bg-[#fce8e6]"
                                                                >
                                                                    <Trash2 className="h-3 w-3" aria-hidden="true" />
                                                                    撤销
                                                                </button>
                                                            )}
                                                        </>
                                                    )}
                                                </div>
                                            </div>

                                            <dl className="mt-4 grid grid-cols-1 gap-x-6 gap-y-3 border-t border-[#f1f3f4] pt-4 min-[420px]:grid-cols-2 lg:grid-cols-4">
                                                <MetaItem label="绑定 UID">
                                                    {boundUid ? (
                                                        <span className="break-all font-mono text-[11.5px]">{boundUid}</span>
                                                    ) : (
                                                        <span className="text-[#80868b]">—</span>
                                                    )}
                                                </MetaItem>
                                                <MetaItem label="创建时间">
                                                    <TimeValue iso={item.createdAt} fallback="—" />
                                                </MetaItem>
                                                <MetaItem label="过期时间">
                                                    {item.expiresAt ? (
                                                        <>
                                                            <TimeValue iso={item.expiresAt} fallback="—" />
                                                            {isActive && isKeyExpired(item) && (
                                                                <span className="ml-1.5 text-[11px] text-[#b06000]">已过期</span>
                                                            )}
                                                        </>
                                                    ) : (
                                                        <span className="text-[#80868b]">永不过期</span>
                                                    )}
                                                </MetaItem>
                                                <MetaItem label="最近使用">
                                                    <TimeValue iso={item.lastUsedAt} fallback="从未使用" />
                                                </MetaItem>
                                            </dl>

                                            <details className="mt-4 border-t border-[#e8eaed] pt-3">
                                                <summary className="cursor-pointer text-xs font-medium text-[#0b57d0]">
                                                    查看工具权限（{tools.length} 项）
                                                </summary>
                                                <div className="mt-1.5">
                                                    <ToolChips tools={tools} />
                                                </div>
                                            </details>
                                        </section>
                                    );
                                })}
                            </div>
                        </>
                    )}

                </div>
            </main>

            {/* Keyed by keyId so each new one-time secret mounts a fresh dialog
                (copy feedback resets, no stale secret lingers in state). */}
            <SecretDialog
                key={reveal ? reveal.key.keyId : "closed"}
                open={reveal !== null}
                reveal={reveal}
                onClose={() => setReveal(null)}
            />

            <ConfirmDialog
                open={rotateTarget !== null}
                title={rotateTarget ? "轮换访问密钥 · " + (rotateTarget.name || "未命名密钥") : "轮换访问密钥"}
                message={
                    rotateTarget
                        ? "轮换会为「" +
                          (rotateTarget.name || "未命名密钥") +
                          "」生成一把新密钥，新密钥明文只显示一次。旧密钥（前缀 " +
                          (rotateTarget.keyPrefix || "—") +
                          "）在 " +
                          DEFAULT_ROTATE_GRACE_SECONDS +
                          " 秒宽限期内仍可用，宽限期结束后自动失效；请确保在宽限期内把新密钥更新到第三方客户端或脚本。"
                        : undefined
                }
                confirmLabel="确认轮换"
                busy={actionBusy === "rotate"}
                onCancel={() => {
                    if (actionBusy !== "rotate") setRotateTarget(null);
                }}
                onConfirm={() => void confirmRotate()}
            />

            <ConfirmDialog
                open={revokeTarget !== null}
                danger
                title={revokeTarget ? "撤销访问密钥 · " + (revokeTarget.name || "未命名密钥") : "撤销访问密钥"}
                message={
                    revokeTarget
                        ? "确定撤销「" +
                          (revokeTarget.name || "未命名密钥") +
                          "」（前缀 " +
                          (revokeTarget.keyPrefix || "—") +
                          "）？撤销后不可恢复，使用该密钥的第三方客户端或脚本将无法继续访问；如需继续使用，只能重新创建密钥。"
                        : undefined
                }
                confirmLabel="确认撤销"
                busy={actionBusy === "revoke"}
                onCancel={() => {
                    if (actionBusy !== "revoke") setRevokeTarget(null);
                }}
                onConfirm={() => void confirmRevoke()}
            />
        </>
    );
}
