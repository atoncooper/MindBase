"use client";

import { useEffect, useRef, useState } from "react";
import { ConnectionDetails } from "./connection";
import Dialog from "@mui/material/Dialog";
import DialogContent from "@mui/material/DialogContent";
import DialogTitle from "@mui/material/DialogTitle";
import { AlertTriangle, Check, Copy, Info, KeyRound } from "lucide-react";
import type { McpApiKeyView } from "@/lib/api";
import { describeOldKeyLifetime } from "./key-utils";

/** One-time plaintext key result. Held only in React state; closing drops it. */
export interface SecretReveal {
    mode: "created" | "rotated";
    key: McpApiKeyView;
    /** Plaintext `mcm_...` — never persisted to storage, logs or the list state. */
    secret: string;
    oldKey?: McpApiKeyView | null;
}

interface SecretDialogProps {
    open: boolean;
    reveal: SecretReveal | null;
    onClose: () => void;
}

type CopyState = "idle" | "copied" | "error";

/** Copy with a hidden textarea fallback for non-secure contexts / denied permissions. */
async function writeClipboard(text: string): Promise<boolean> {
    try {
        if (typeof navigator !== "undefined" && navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
            await navigator.clipboard.writeText(text);
            return true;
        }
    } catch {
        // fall through to execCommand
    }
    try {
        const textarea = document.createElement("textarea");
        textarea.value = text;
        textarea.setAttribute("readonly", "");
        textarea.style.position = "fixed";
        textarea.style.top = "-9999px";
        textarea.style.left = "-9999px";
        document.body.appendChild(textarea);
        textarea.select();
        const ok = typeof document.execCommand === "function" && document.execCommand("copy");
        document.body.removeChild(textarea);
        return ok;
    } catch {
        return false;
    }
}

/**
 * One-time secret dialog for create / rotate. The plaintext is shown once,
 * can be copied, and disappears from the DOM as soon as the dialog closes.
 */
export function SecretDialog({ open, reveal, onClose }: SecretDialogProps) {
    const [copyState, setCopyState] = useState<CopyState>("idle");
    const secretRef = useRef<HTMLElement | null>(null);
    const timerRef = useRef<number | null>(null);
    const secret = reveal?.secret ?? "";

    useEffect(
        () => () => {
            if (timerRef.current !== null) window.clearTimeout(timerRef.current);
        },
        [],
    );

    function selectSecret() {
        const el = secretRef.current;
        if (!el || typeof window === "undefined" || !window.getSelection) return;
        try {
            const range = document.createRange();
            range.selectNodeContents(el);
            const selection = window.getSelection();
            selection?.removeAllRanges();
            selection?.addRange(range);
        } catch {
            // Manual selection remains available.
        }
    }

    async function copySecret() {
        if (!secret) return;
        if (timerRef.current !== null) {
            window.clearTimeout(timerRef.current);
            timerRef.current = null;
        }
        const ok = await writeClipboard(secret);
        if (ok) {
            setCopyState("copied");
            timerRef.current = window.setTimeout(() => {
                setCopyState("idle");
                timerRef.current = null;
            }, 2200);
        } else {
            setCopyState("error");
            selectSecret();
        }
    }

    const rotated = reveal?.mode === "rotated";
    const title = rotated ? "密钥已轮换" : "密钥已创建";
    const subtitle = rotated
        ? "新密钥明文只显示这一次，旧密钥将在宽限期后失效。"
        : "明文密钥只显示这一次，关闭后无法再次查看。";

    return (
        <Dialog
            open={open && reveal !== null}
            onClose={onClose}
            maxWidth="sm"
            fullWidth
            aria-labelledby="mcp-secret-dialog-title"
        >
            {reveal && (
                <>
                    <DialogTitle id="mcp-secret-dialog-title" sx={{ pr: 2, pb: 1 }}>
                        <div className="flex items-start gap-3">
                            <span
                                className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-[#e8f0fe] text-[#0b57d0]"
                                aria-hidden="true"
                            >
                                <KeyRound className="h-5 w-5" />
                            </span>
                            <div className="min-w-0 flex-1">
                                <p className="text-[12px] leading-5 text-[#5f6368]">
                                    {rotated ? "轮换成功" : "创建成功"}
                                </p>
                                <h2 className="mt-0.5 break-words text-[18px] font-medium leading-6 text-[#202124]">
                                    {title}
                                </h2>
                                <p className="mt-0.5 text-[12px] leading-5 text-[#5f6368]">{subtitle}</p>
                            </div>
                            <button
                                type="button"
                                onClick={onClose}
                                aria-label="关闭并丢弃密钥明文"
                                className="grid h-8 w-8 shrink-0 place-items-center rounded-full text-[#5f6368] transition-colors hover:bg-[#f1f3f4] hover:text-[#202124]"
                            >
                                <span aria-hidden="true" className="text-[18px] leading-none">
                                    ×
                                </span>
                            </button>
                        </div>
                    </DialogTitle>
                    <DialogContent>
                        <div
                            role="note"
                            className="flex items-start gap-2 rounded-lg border border-[#f6d9a8] bg-[#fef7e0] px-3 py-2.5 text-[12px] leading-5 text-[#8a5a00]"
                        >
                            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                            <p className="min-w-0 break-words">
                                <span className="font-medium">明文密钥只显示这一次。</span>
                                关闭弹窗后无法再次查看；服务端只保存摘要和前缀。请立即复制并妥善保管，不要提交到代码仓库或发给他人。
                            </p>
                        </div>

                        {rotated && reveal.oldKey && (
                            <div
                                role="status"
                                className="mt-3 flex items-start gap-2 rounded-lg border border-[#d2e3fc] bg-[#e8f0fe] px-3 py-2.5 text-[12px] leading-5 text-[#174ea6]"
                            >
                                <Info className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                                <p className="min-w-0 break-words">{describeOldKeyLifetime(reveal.oldKey)}</p>
                            </div>
                        )}

                        <div className="mt-4 flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-[#5f6368]">
                            <span className="min-w-0 break-words">
                                密钥名称：
                                <span className="font-medium text-[#202124]">{reveal.key.name || "未命名密钥"}</span>
                            </span>
                            {reveal.key.keyPrefix && (
                                <span className="inline-flex items-center gap-1.5">
                                    前缀：
                                    <code className="rounded bg-[#f1f3f4] px-1.5 py-0.5 font-mono text-[11px] text-[#3c4043]">
                                        {reveal.key.keyPrefix}
                                    </code>
                                </span>
                            )}
                            {Array.isArray(reveal.key.allowedTools) && reveal.key.allowedTools.length > 0 && (
                                <span>允许工具 {reveal.key.allowedTools.length} 项</span>
                            )}
                        </div>

                        <div className="mt-3">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                                <p className="text-[12px] font-medium text-[#3c4043]">
                                    {rotated ? "新密钥明文" : "密钥明文"}
                                </p>
                                <button
                                    type="button"
                                    onClick={() => void copySecret()}
                                    className={
                                        "inline-flex h-8 min-w-[98px] items-center justify-center gap-1.5 rounded-md px-3 text-[12px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0b57d0] focus-visible:ring-offset-2 " +
                                        (copyState === "copied"
                                            ? "bg-[#e6f4ea] text-[#137333]"
                                            : "bg-[#e8f0fe] text-[#0b57d0] hover:bg-[#d2e3fc]")
                                    }
                                >
                                    {copyState === "copied" ? (
                                        <Check className="h-3.5 w-3.5" aria-hidden="true" />
                                    ) : (
                                        <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                                    )}
                                    {copyState === "copied" ? "已复制" : "复制密钥"}
                                </button>
                            </div>
                            <div className="mt-1.5 rounded-lg border border-[#dadce0] bg-[#f8f9fa] px-3 py-3 sm:px-4">
                                <code
                                    ref={secretRef}
                                    data-testid="mcp-secret-value"
                                    className="block select-all break-all font-mono text-[13px] leading-6 text-[#202124]"
                                >
                                    {reveal.secret}
                                </code>
                            </div>
                            <p className="mt-1.5 text-[11px] leading-5 text-[#80868b]" role="status" aria-live="polite">
                                {copyState === "copied"
                                    ? "已复制到剪贴板，请粘贴到安全的位置保存。"
                                    : copyState === "error"
                                      ? "复制失败，请手动选中上方密钥文本复制。"
                                      : "点击「复制密钥」，或手动选中上方文本复制。"}
                            </p>
                        </div>

                        <ConnectionDetails dialog />

                        <div className="mt-5 flex flex-col-reverse gap-2 sm:flex-row sm:items-center sm:justify-end">
                            <button
                                type="button"
                                onClick={onClose}
                                className="inline-flex h-10 items-center justify-center gap-2 rounded-lg bg-[#0b57d0] px-5 text-[13px] font-medium text-white transition-colors hover:bg-[#0a4cb5] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0b57d0] focus-visible:ring-offset-2"
                            >
                                <Check className="h-3.5 w-3.5" aria-hidden="true" />
                                我已保存，关闭
                            </button>
                        </div>
                    </DialogContent>
                </>
            )}
        </Dialog>
    );
}
