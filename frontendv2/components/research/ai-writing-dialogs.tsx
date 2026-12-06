"use client";

/**
 * AI 写作助手弹窗（写作 Tab / document-checks，plan/1.0.27 Research Copilot）：
 * - AiDocumentReviewDialog：AI 章节审阅（summary / issues / citationGaps），只读不改稿；
 * - AiDocumentCitationDialog：AI 引用推荐，点「插入」把 [@citeKey] 交给父组件写入
 *   当前章节光标处（复用现有插入引用逻辑，不直接改库）。
 *
 * 无 AI 网关（后端 503）或接口未部署时显示「AI 未启用」，绝不伪造内容。
 */
import { useCallback, useEffect, useState } from "react";
import { BookOpenCheck, Check, Copy, Quote, Sparkles } from "lucide-react";
import {
    academicApi,
    aiFailureMessage,
    aiUnavailableMessage,
    type AcademicAiCitationSuggestions,
    type AcademicAiReview,
} from "@/lib/api";
import { ErrorBanner, LoadingBlock, Modal, Pill, copyText } from "./research-ui";
import { AiDialogActions, AiUnavailableNotice } from "./ai-assist-shared";

/** 严重程度 → 中文标签与配色（兼容后端返回 high/medium/low 或中文）。 */
function severityStyle(severity: string): { label: string; className: string } {
    switch (severity.trim().toLowerCase()) {
        case "high":
        case "critical":
        case "严重":
        case "高":
            return { label: "严重", className: "bg-danger/10 text-danger" };
        case "medium":
        case "中等":
        case "中":
            return { label: "中等", className: "bg-warning/10 text-warning" };
        case "low":
        case "轻微":
        case "低":
            return { label: "轻微", className: "bg-border-subtle text-secondary" };
        default:
            return { label: severity || "提示", className: "bg-border-subtle text-secondary" };
    }
}

/** 问题类别中文标签（后端为 logic/evidence/... 固定枚举；未知原样展示）。 */
function categoryLabel(category: string): string {
    switch (category.trim().toLowerCase()) {
        case "logic":
            return "逻辑";
        case "evidence":
            return "证据";
        case "expression":
            return "表达";
        case "citation":
            return "引用";
        case "structure":
            return "结构";
        case "other":
            return "其他";
        default:
            return category || "其他";
    }
}

/** 审阅范围说明：指定章节时显示章节名，否则为全文。 */
function reviewScope(sectionTitle?: string): string {
    return sectionTitle ? `当前章节：${sectionTitle}` : "审阅范围：全文";
}

/** AI 章节审阅弹窗（只输出问题清单与引用缺口，不改稿）。 */
export function AiDocumentReviewDialog({
    open,
    documentId,
    documentTitle,
    sectionKey,
    sectionTitle,
    onClose,
}: {
    open: boolean;
    documentId: string;
    documentTitle: string;
    /** 当前编辑章节 key（可选；缺省审阅全文） */
    sectionKey?: string;
    /** 当前编辑章节标题（仅用于展示范围） */
    sectionTitle?: string;
    onClose: () => void;
}) {
    const [review, setReview] = useState<AcademicAiReview | null>(null);
    const [loading, setLoading] = useState(false);
    const [unavailable, setUnavailable] = useState<string | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [copyHint, setCopyHint] = useState<string | null>(null);

    const load = useCallback(async () => {
        if (!documentId) return;
        setLoading(true);
        setError(null);
        setUnavailable(null);
        setReview(null);
        setCopyHint(null);
        try {
            setReview(
                await academicApi.reviewDocument(documentId, {
                    ...(sectionKey ? { sectionKey } : {}),
                }),
            );
        } catch (e) {
            const reason = aiUnavailableMessage(e);
            if (reason) setUnavailable(reason);
            else setError(aiFailureMessage(e, "AI 审阅失败"));
        } finally {
            setLoading(false);
        }
    }, [documentId, sectionKey]);

    useEffect(() => {
        if (!open) return;
        // eslint-disable-next-line react-hooks/set-state-in-effect -- 打开弹窗时发起 AI 请求（结果异步落状态）
        void load();
    }, [open, load]);

    async function copyQuery(query: string) {
        const ok = await copyText(query);
        setCopyHint(ok ? `已复制检索词：${query}` : "复制失败，请手动选择");
        window.setTimeout(() => setCopyHint(null), 2500);
    }

    return (
        <Modal
            open={open}
            title="AI 章节审阅"
            icon={BookOpenCheck}
            onClose={onClose}
            width="max-w-[820px]"
            footer={
                <AiDialogActions
                    loading={loading}
                    onRetry={() => void load()}
                    onClose={onClose}
                    hint="只读审阅意见：不会修改正文；如需修改请自行编辑并保存章节。"
                />
            }
        >
            <div className="space-y-3">
                <div className="rounded-lg border border-border-subtle px-3 py-2">
                    <p className="break-words text-[13px] font-medium text-foreground">
                        《{documentTitle || "当前文档"}》
                    </p>
                    <p className="mt-0.5 text-[11px] text-tertiary">
                        {reviewScope(sectionTitle)}｜输出问题清单（逻辑 / 证据 / 表达 / 引用缺口），不改稿
                    </p>
                </div>

                {unavailable ? (
                    <AiUnavailableNotice message={unavailable} />
                ) : loading ? (
                    <LoadingBlock label="AI 审阅中…（最长约 1 分钟）" />
                ) : error ? (
                    <ErrorBanner message={error} onRetry={() => void load()} />
                ) : review ? (
                    <div className="space-y-3">
                        {review.summary && (
                            <div className="rounded-lg border border-border-subtle px-3 py-2">
                                <p className="text-[11px] font-medium text-tertiary">总评</p>
                                <p className="mt-0.5 whitespace-pre-wrap break-words text-[12px] leading-relaxed text-foreground">
                                    {review.summary}
                                </p>
                            </div>
                        )}

                        <div>
                            <p className="text-[11px] font-medium text-tertiary">
                                问题清单（{review.issues.length} 条）
                            </p>
                            {review.issues.length === 0 ? (
                                <p className="mt-1 rounded-lg bg-success/5 px-3 py-2 text-[12px] text-success">
                                    AI 未发现明显问题。
                                </p>
                            ) : (
                                <ul className="mt-1.5 max-h-[38vh] space-y-2 overflow-y-auto pr-1">
                                    {review.issues.map((issue, index) => {
                                        const severity = severityStyle(issue.severity);
                                        return (
                                            <li
                                                key={index}
                                                className="rounded-lg border border-border-subtle px-3 py-2"
                                            >
                                                <div className="flex flex-wrap items-center gap-1.5">
                                                    <span
                                                        className={`rounded-full px-1.5 py-0.5 text-[10px] font-medium ${severity.className}`}
                                                    >
                                                        {severity.label}
                                                    </span>
                                                    <Pill>{categoryLabel(issue.category)}</Pill>
                                                    <span className="text-[10px] text-tertiary">
                                                        #{index + 1}
                                                    </span>
                                                </div>
                                                {issue.quote && (
                                                    <blockquote className="mt-1.5 border-l-2 border-border pl-2 text-[11px] leading-relaxed text-tertiary">
                                                        “{issue.quote}”
                                                    </blockquote>
                                                )}
                                                <p className="mt-1 break-words text-[12px] leading-relaxed text-foreground">
                                                    {issue.issue || "（无问题描述）"}
                                                </p>
                                                {issue.suggestion && (
                                                    <p className="mt-1 break-words text-[11px] leading-relaxed text-accent">
                                                        建议：{issue.suggestion}
                                                    </p>
                                                )}
                                            </li>
                                        );
                                    })}
                                </ul>
                            )}
                        </div>

                        <div>
                            <p className="text-[11px] font-medium text-tertiary">
                                引用缺口（{review.citationGaps.length} 处）
                            </p>
                            {review.citationGaps.length === 0 ? (
                                <p className="mt-1 rounded-lg bg-border-subtle/40 px-3 py-2 text-[11px] text-tertiary">
                                    未发现缺少引用支撑的论断。
                                </p>
                            ) : (
                                <ul className="mt-1.5 space-y-1.5">
                                    {review.citationGaps.map((gap, index) => (
                                        <li
                                            key={index}
                                            className="rounded-lg border border-warning/30 bg-warning/5 px-3 py-2"
                                        >
                                            <p className="break-words text-[11px] leading-relaxed text-foreground">
                                                论断：{gap.claim || "（未返回论断原文）"}
                                            </p>
                                            {gap.query && (
                                                <div className="mt-1 flex flex-wrap items-center justify-between gap-1.5">
                                                    <p className="min-w-0 break-words font-mono text-[11px] text-secondary">
                                                        建议检索词：{gap.query}
                                                    </p>
                                                    <button
                                                        type="button"
                                                        onClick={() => void copyQuery(gap.query)}
                                                        className="inline-flex shrink-0 items-center gap-1 rounded-full border border-border px-2 py-0.5 text-[10px] font-medium text-secondary transition-colors hover:bg-border-subtle hover:text-foreground"
                                                    >
                                                        <Copy className="h-2.5 w-2.5" />
                                                        复制
                                                    </button>
                                                </div>
                                            )}
                                        </li>
                                    ))}
                                </ul>
                            )}
                        </div>
                        {copyHint && <p className="text-[11px] text-success">{copyHint}</p>}
                    </div>
                ) : null}
            </div>
        </Modal>
    );
}

/** AI 引用推荐弹窗：插入 [@citeKey] 由父组件写入当前章节光标处。 */
export function AiDocumentCitationDialog({
    open,
    documentId,
    documentTitle,
    sectionKey,
    sectionTitle,
    onInsert,
    onClose,
}: {
    open: boolean;
    documentId: string;
    documentTitle: string;
    /** 当前编辑章节 key（可选；缺省按全文推荐） */
    sectionKey?: string;
    /** 当前编辑章节标题（展示 / 插入目标提示） */
    sectionTitle?: string;
    /** 在当前章节光标处插入 [@citeKey]（父组件负责定位 textarea） */
    onInsert: (text: string) => void;
    onClose: () => void;
}) {
    const [result, setResult] = useState<AcademicAiCitationSuggestions | null>(null);
    const [loading, setLoading] = useState(false);
    const [unavailable, setUnavailable] = useState<string | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [inserted, setInserted] = useState<Record<string, boolean>>({});

    const load = useCallback(async () => {
        if (!documentId) return;
        setLoading(true);
        setError(null);
        setUnavailable(null);
        setResult(null);
        setInserted({});
        try {
            setResult(
                await academicApi.suggestDocumentCitations(documentId, {
                    ...(sectionKey ? { sectionKey } : {}),
                }),
            );
        } catch (e) {
            const reason = aiUnavailableMessage(e);
            if (reason) setUnavailable(reason);
            else setError(aiFailureMessage(e, "AI 引用推荐失败"));
        } finally {
            setLoading(false);
        }
    }, [documentId, sectionKey]);

    useEffect(() => {
        if (!open) return;
        // eslint-disable-next-line react-hooks/set-state-in-effect -- 打开弹窗时发起 AI 请求（结果异步落状态）
        void load();
    }, [open, load]);

    function insert(citeKey: string) {
        if (!citeKey.trim()) return;
        onInsert(`[@${citeKey.trim()}]`);
        setInserted((current) => ({ ...current, [citeKey]: true }));
    }

    const suggestions = result?.suggestions ?? [];
    const insertedCount = Object.keys(inserted).length;
    const insertHint = sectionTitle
        ? `插入到章节「${sectionTitle}」的当前光标处；插入后需点「保存章节」。`
        : "请先在左侧选择一个章节，插入才会生效。";

    return (
        <Modal
            open={open}
            title="AI 引用推荐"
            icon={Sparkles}
            onClose={onClose}
            width="max-w-[760px]"
            footer={
                <AiDialogActions
                    loading={loading}
                    onRetry={() => void load()}
                    onClose={onClose}
                    hint={
                        suggestions.length > 0
                            ? `已插入 ${insertedCount} / ${suggestions.length} 条；${insertHint}`
                            : insertHint
                    }
                />
            }
        >
            <div className="space-y-3">
                <div className="rounded-lg border border-border-subtle px-3 py-2">
                    <p className="break-words text-[13px] font-medium text-foreground">
                        《{documentTitle || "当前文档"}》
                    </p>
                    <p className="mt-0.5 text-[11px] text-tertiary">
                        {reviewScope(sectionTitle)}｜只推荐项目文献库内 citeKey，插入格式 [@citeKey]
                    </p>
                </div>

                {unavailable ? (
                    <AiUnavailableNotice message={unavailable} />
                ) : loading ? (
                    <LoadingBlock label="AI 推荐引用中…（最长约 1 分钟）" />
                ) : error ? (
                    <ErrorBanner message={error} onRetry={() => void load()} />
                ) : result ? (
                    <div className="space-y-3">
                        {suggestions.length === 0 ? (
                            <p className="rounded-lg bg-border-subtle/40 px-3 py-2 text-[12px] text-tertiary">
                                AI 未找到可推荐的库内文献。请先补充项目文献库，或调整章节内容后重试。
                            </p>
                        ) : (
                            <ul className="max-h-[46vh] space-y-2 overflow-y-auto pr-1">
                                {suggestions.map((suggestion, index) => {
                                    const isInserted = Boolean(inserted[suggestion.citeKey]);
                                    return (
                                        <li
                                            key={`${suggestion.citeKey}-${index}`}
                                            className="rounded-lg border border-border-subtle px-3 py-2"
                                        >
                                            <div className="flex flex-col gap-1.5 sm:flex-row sm:items-start">
                                                <div className="min-w-0 flex-1">
                                                    <div className="flex flex-wrap items-center gap-1.5">
                                                        <span className="rounded bg-border-subtle px-1.5 py-0.5 font-mono text-[10px] text-secondary">
                                                            {suggestion.citeKey || "—"}
                                                        </span>
                                                        <span className="min-w-0 break-words text-[12px] font-medium text-foreground">
                                                            《{suggestion.title || "未命名文献"}》
                                                        </span>
                                                        {suggestion.year && (
                                                            <span className="text-[10px] text-tertiary">
                                                                {suggestion.year}
                                                            </span>
                                                        )}
                                                    </div>
                                                    {suggestion.reason && (
                                                        <p className="mt-1 break-words text-[11px] leading-relaxed text-secondary">
                                                            理由：{suggestion.reason}
                                                        </p>
                                                    )}
                                                </div>
                                                <button
                                                    type="button"
                                                    onClick={() => insert(suggestion.citeKey)}
                                                    disabled={isInserted || !suggestion.citeKey.trim()}
                                                    className="inline-flex shrink-0 items-center gap-1 self-start rounded-full border border-border px-3 py-1 text-[11px] font-medium text-foreground transition-colors hover:bg-border-subtle disabled:opacity-40"
                                                    title={insertHint}
                                                >
                                                    <Quote className="h-3 w-3" />
                                                    {isInserted ? "已插入" : "插入 [@key]"}
                                                </button>
                                            </div>
                                        </li>
                                    );
                                })}
                            </ul>
                        )}

                        {result.missingCitations.length > 0 && (
                            <div className="rounded-lg border border-warning/30 bg-warning/5 px-3 py-2">
                                <p className="text-[11px] font-medium text-warning">
                                    已过滤库外引用（{result.missingCitations.length} 个，不提供插入）
                                </p>
                                <p className="mt-0.5 break-words text-[11px] leading-relaxed text-secondary">
                                    AI 推荐了文献库中不存在的 citeKey，已自动丢弃（不会插入正文）。
                                    如需引用这些文献，请先在「文献库」检索并入库：
                                </p>
                                <p className="mt-1 break-words font-mono text-[11px] text-secondary">
                                    {result.missingCitations.join("、")}
                                </p>
                            </div>
                        )}

                        {insertedCount > 0 && (
                            <p className="flex items-center gap-1 text-[11px] text-success">
                                <Check className="h-3 w-3" />
                                已插入 {insertedCount} 条引用，记得点击「保存章节」。
                            </p>
                        )}
                    </div>
                ) : null}
            </div>
        </Modal>
    );
}
