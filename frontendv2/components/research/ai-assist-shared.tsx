"use client";

/**
 * AI 助手弹窗共享片段（plan/1.0.27 Research Copilot）。
 *
 * 统一「AI 未启用」提示与底部操作，保证文献库 / 写作两处 AI 弹窗在未配置
 * AI 网关（后端 503）或接口未部署时表现一致：显式提示、禁用生成、绝不伪造结果。
 */
import { RefreshCw, Sparkles } from "lucide-react";

/** AI 不可用提示：统一展示「AI 未启用」+ 原因（不伪造任何结果）。 */
export function AiUnavailableNotice({ message }: { message: string }) {
    const detail = message.replace(/^AI\s*未启用[：:]\s*/, "");
    return (
        <div className="flex items-start gap-2 rounded-lg border border-warning/30 bg-warning/5 px-3 py-2.5">
            <Sparkles className="mt-0.5 h-3.5 w-3.5 shrink-0 text-warning" />
            <div className="min-w-0">
                <p className="text-[12px] font-medium text-warning">AI 未启用</p>
                <p className="mt-0.5 break-words text-[11px] leading-relaxed text-secondary">
                    {detail || "未配置 AI 网关，无法生成建议。"}
                </p>
            </div>
        </div>
    );
}

/** 弹窗底部通用操作：重新生成 + 关闭；hint 说明「只读/需手动确认」。 */
export function AiDialogActions({
    loading,
    onRetry,
    onClose,
    hint,
    retryLabel = "重新生成",
}: {
    loading: boolean;
    onRetry: () => void;
    onClose: () => void;
    hint: string;
    retryLabel?: string;
}) {
    return (
        <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="min-w-0 text-[11px] leading-relaxed text-tertiary">{hint}</span>
            <div className="flex shrink-0 items-center gap-2">
                <button
                    type="button"
                    onClick={onRetry}
                    disabled={loading}
                    className="inline-flex items-center gap-1 rounded-full border border-border px-3 py-1.5 text-[12px] font-medium text-secondary transition-colors hover:bg-border-subtle hover:text-foreground disabled:opacity-40"
                >
                    <RefreshCw className={`h-3 w-3 ${loading ? "animate-spin" : ""}`} />
                    {retryLabel}
                </button>
                <button
                    type="button"
                    onClick={onClose}
                    className="rounded-full bg-foreground px-3 py-1.5 text-[12px] font-medium text-surface transition-opacity hover:opacity-90"
                >
                    关闭
                </button>
            </div>
        </div>
    );
}
