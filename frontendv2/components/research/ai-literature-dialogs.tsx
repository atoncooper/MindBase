"use client";

/**
 * AI 科研助手弹窗（文献库，plan/1.0.27 Research Copilot）：
 * - AiSearchStrategyDialog：AI 生成检索式 → 一键填入在线检索框（不自动检索）；
 * - AiLiteratureSummaryDialog：单篇文献结构化速读卡（显式标注「基于摘要」）；
 * - AiScreeningSuggestionsDialog：批量筛选建议，逐条「采纳」时调用原 screening
 *   判定端点落库（AI 本身不写库）。
 *
 * 只读原则：弹窗只展示 AI 建议，不直接改文献/不落库；无 AI 网关（后端 503）
 * 或接口未部署时显示「AI 未启用」，绝不伪造结果。
 */
import { useCallback, useEffect, useState } from "react";
import {
    BookOpenCheck,
    Check,
    Copy,
    RefreshCw,
    Sparkles,
    Wand2,
} from "lucide-react";
import {
    academicApi,
    aiFailureMessage,
    aiUnavailableMessage,
    type AcademicAiLiteratureSummary,
    type AcademicAiSearchStrategy,
    type AcademicAiScreeningSuggestion,
    type AcademicAiScreeningSuggestions,
    type AcademicLiteratureEntry,
    type AcademicScreeningDecision,
    type AcademicScreeningDecisionValue,
} from "@/lib/api";
import {
    ErrorBanner,
    LITERATURE_SOURCE_LABELS,
    LoadingBlock,
    Modal,
    Pill,
    copyText,
} from "./research-ui";
import { DecisionPill } from "./screening-decision-dialog";

import { AiDialogActions, AiUnavailableNotice } from "./ai-assist-shared";

/**
 * AI 生成检索式（在线检索区）。
 * 「使用」只把 query/sources 交给父组件填入检索框，是否执行仍由用户点击检索。
 */
export function AiSearchStrategyDialog({
    open,
    projectId,
    onClose,
    onUse,
}: {
    open: boolean;
    projectId: string;
    onClose: () => void;
    /** 「使用」：把检索式填入在线检索框并选中建议的检索源（父组件负责） */
    onUse: (query: string, sources: string[]) => void;
}) {
    const [strategy, setStrategy] = useState<AcademicAiSearchStrategy | null>(null);
    const [loading, setLoading] = useState(false);
    const [unavailable, setUnavailable] = useState<string | null>(null);
    const [error, setError] = useState<string | null>(null);

    const load = useCallback(async () => {
        setLoading(true);
        setError(null);
        setUnavailable(null);
        setStrategy(null);
        try {
            setStrategy(await academicApi.generateSearchStrategy(projectId));
        } catch (e) {
            const reason = aiUnavailableMessage(e);
            if (reason) setUnavailable(reason);
            else setError(aiFailureMessage(e, "AI 检索式生成失败"));
        } finally {
            setLoading(false);
        }
    }, [projectId]);

    useEffect(() => {
        if (!open) return;
        // eslint-disable-next-line react-hooks/set-state-in-effect -- 打开弹窗时发起 AI 请求（结果异步落状态）
        void load();
    }, [open, load]);

    return (
        <Modal
            open={open}
            title="AI 生成检索式"
            icon={Sparkles}
            onClose={onClose}
            width="max-w-[760px]"
            footer={
                <AiDialogActions
                    loading={loading}
                    onRetry={() => void load()}
                    onClose={onClose}
                    hint="只读建议：不会自动检索或保存；点「使用」后仍需手动点「检索」。"
                />
            }
        >
            <div className="space-y-3">
                <p className="text-[12px] leading-relaxed text-secondary">
                    根据项目的研究问题、关键词与目标期刊，生成 3-5 条可直接执行的检索式
                    （PubMed / OpenAlex / Crossref / arXiv 等），并说明每条的理由。
                </p>

                {unavailable ? (
                    <AiUnavailableNotice message={unavailable} />
                ) : loading ? (
                    <LoadingBlock label="AI 生成检索式中…（最长约 1 分钟）" />
                ) : error ? (
                    <ErrorBanner message={error} onRetry={() => void load()} />
                ) : strategy ? (
                    strategy.queries.length === 0 ? (
                        <p className="rounded-lg bg-border-subtle/40 px-3 py-2 text-[12px] text-tertiary">
                            AI 未返回可用检索式。请先在项目概览补充研究问题 / 关键词，或稍后重试。
                        </p>
                    ) : (
                        <div className="space-y-2">
                            {strategy.notes && (
                                <p className="rounded-lg border border-border-subtle px-3 py-2 text-[11px] leading-relaxed text-secondary">
                                    {strategy.notes}
                                </p>
                            )}
                            {strategy.queries.map((query, index) => (
                                <div
                                    key={`${query.label}-${index}`}
                                    className="rounded-lg border border-border-subtle px-3 py-2"
                                >
                                    <div className="flex flex-wrap items-center justify-between gap-1.5">
                                        <span className="text-[12px] font-medium text-foreground">
                                            {query.label || `检索式 ${index + 1}`}
                                        </span>
                                        <button
                                            type="button"
                                            onClick={() => {
                                                onUse(query.query, query.sources);
                                                onClose();
                                            }}
                                            disabled={!query.query.trim()}
                                            className="inline-flex items-center gap-1 rounded-full bg-accent px-3 py-1 text-[11px] font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-40"
                                            title="把该检索式填入在线检索框并选中建议检索源"
                                        >
                                            <Check className="h-3 w-3" />
                                            使用
                                        </button>
                                    </div>
                                    <pre className="mt-1.5 whitespace-pre-wrap break-words rounded bg-border-subtle/40 px-2 py-1.5 font-mono text-[11px] leading-relaxed text-foreground">
                                        {query.query || "（空检索式）"}
                                    </pre>
                                    {query.sources.length > 0 && (
                                        <div className="mt-1.5 flex flex-wrap items-center gap-1">
                                            <span className="text-[10px] text-tertiary">建议源：</span>
                                            {query.sources.map((source) => (
                                                <Pill key={source}>
                                                    {LITERATURE_SOURCE_LABELS[source] ?? source}
                                                </Pill>
                                            ))}
                                        </div>
                                    )}
                                    {query.reason && (
                                        <p className="mt-1 text-[11px] leading-relaxed text-secondary">
                                            理由：{query.reason}
                                        </p>
                                    )}
                                </div>
                            ))}
                        </div>
                    )
                ) : null}
            </div>
        </Modal>
    );
}

/** 速读卡分区（固定顺序，空字段不展示）。 */
const SUMMARY_SECTIONS: Array<{
    key: keyof Pick<
        AcademicAiLiteratureSummary,
        "problem" | "method" | "findings" | "limitations" | "relevance"
    >;
    label: string;
}> = [
    { key: "problem", label: "研究问题" },
    { key: "method", label: "方法" },
    { key: "findings", label: "主要发现" },
    { key: "limitations", label: "局限" },
    { key: "relevance", label: "与本项目相关性" },
];

/** 单篇文献 AI 速读卡（项目文献行「AI 速读」）。 */
export function AiLiteratureSummaryDialog({
    open,
    projectId,
    entry,
    onClose,
}: {
    open: boolean;
    projectId: string;
    /** 目标文献；关闭时可为 null */
    entry: AcademicLiteratureEntry | null;
    onClose: () => void;
}) {
    const [summary, setSummary] = useState<AcademicAiLiteratureSummary | null>(null);
    const [loading, setLoading] = useState(false);
    const [unavailable, setUnavailable] = useState<string | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [copyHint, setCopyHint] = useState<string | null>(null);

    const literatureId = entry?.id ?? "";
    const citeKey = entry?.citeKey ?? "";

    const load = useCallback(async () => {
        if (!literatureId && !citeKey) return;
        setLoading(true);
        setError(null);
        setUnavailable(null);
        setSummary(null);
        setCopyHint(null);
        try {
            setSummary(
                await academicApi.summarizeLiterature(projectId, {
                    ...(literatureId ? { literatureId } : {}),
                    ...(citeKey ? { citeKey } : {}),
                }),
            );
        } catch (e) {
            const reason = aiUnavailableMessage(e);
            if (reason) setUnavailable(reason);
            else setError(aiFailureMessage(e, "AI 速读失败"));
        } finally {
            setLoading(false);
        }
    }, [projectId, literatureId, citeKey]);

    useEffect(() => {
        if (!open) return;
        // eslint-disable-next-line react-hooks/set-state-in-effect -- 打开弹窗时发起 AI 请求（结果异步落状态）
        void load();
    }, [open, load]);

    async function copyCard() {
        if (!summary) return;
        const text = [
            `《${summary.title || entry?.title || "文献"}》 AI 速读卡`,
            ...SUMMARY_SECTIONS.map((section) => `${section.label}：${summary[section.key]}`),
            summary.basedOnAbstracts ? "说明：基于标题/摘要生成，未读取全文。" : "",
        ]
            .filter(Boolean)
            .join("\n");
        const ok = await copyText(text);
        setCopyHint(ok ? "已复制速读卡" : "复制失败，请手动选择");
        window.setTimeout(() => setCopyHint(null), 2000);
    }

    return (
        <Modal
            open={open}
            title="AI 文献速读"
            icon={BookOpenCheck}
            onClose={onClose}
            width="max-w-[720px]"
            footer={
                <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="min-w-0 text-[11px] leading-relaxed text-tertiary">
                        只读速读卡：基于标题 / 摘要 / notes / 标签生成，不会修改文献或项目数据。
                    </span>
                    <div className="flex shrink-0 items-center gap-2">
                        <button
                            type="button"
                            onClick={() => void copyCard()}
                            disabled={!summary}
                            className="inline-flex items-center gap-1 rounded-full border border-border px-3 py-1.5 text-[12px] font-medium text-secondary transition-colors hover:bg-border-subtle hover:text-foreground disabled:opacity-40"
                        >
                            <Copy className="h-3 w-3" />
                            复制卡片
                        </button>
                        <button
                            type="button"
                            onClick={() => void load()}
                            disabled={loading}
                            className="inline-flex items-center gap-1 rounded-full border border-border px-3 py-1.5 text-[12px] font-medium text-secondary transition-colors hover:bg-border-subtle hover:text-foreground disabled:opacity-40"
                        >
                            <RefreshCw className={`h-3 w-3 ${loading ? "animate-spin" : ""}`} />
                            重新生成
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
            }
        >
            <div className="space-y-3">
                <div className="rounded-lg border border-border-subtle px-3 py-2">
                    <p className="break-words text-[13px] font-medium text-foreground">
                        《{entry?.title ?? summary?.title ?? "未选择文献"}》
                    </p>
                    <p className="mt-0.5 break-words text-[11px] text-secondary">
                        {entry ? [entry.citeKey, entry.authors.slice(0, 4).join(", "), entry.year]
                            .filter(Boolean)
                            .join("｜") : ""}
                    </p>
                    {summary?.basedOnAbstracts && (
                        <Pill className="mt-1.5 bg-warning/10 text-warning">
                            基于摘要生成（未读取全文）
                        </Pill>
                    )}
                </div>

                {unavailable ? (
                    <AiUnavailableNotice message={unavailable} />
                ) : loading ? (
                    <LoadingBlock label="AI 速读中…（最长约 1 分钟）" />
                ) : error ? (
                    <ErrorBanner message={error} onRetry={() => void load()} />
                ) : summary ? (
                    <div className="space-y-2">
                        {SUMMARY_SECTIONS.map((section) => {
                            const text = summary[section.key].trim();
                            return text ? (
                                <div
                                    key={section.key}
                                    className="rounded-lg border border-border-subtle px-3 py-2"
                                >
                                    <p className="text-[11px] font-medium text-tertiary">
                                        {section.label}
                                    </p>
                                    <p className="mt-0.5 whitespace-pre-wrap break-words text-[12px] leading-relaxed text-foreground">
                                        {text}
                                    </p>
                                </div>
                            ) : null;
                        })}
                        {copyHint && <p className="text-[11px] text-success">{copyHint}</p>}
                    </div>
                ) : null}
            </div>
        </Modal>
    );
}

/** 置信度显示：统一按 0-1 折算成百分比（缺失显示 —）。 */
function confidenceLabel(confidence?: number): string {
    if (confidence === undefined || !Number.isFinite(confidence)) return "—";
    return `${Math.round(Math.max(0, Math.min(1, confidence)) * 100)}%`;
}

/** 「采纳」被禁用的原因（返回 null = 可采纳）。 */
function adoptBlockedReason(
    suggestion: AcademicAiScreeningSuggestion,
    adopted: boolean,
): string | null {
    if (adopted) return "已采纳";
    if (!suggestion.literatureId.trim()) return "缺少文献 id，无法落库";
    if (suggestion.decision === "exclude" && !suggestion.reason.trim()) {
        return "AI 未给出排除理由，请在「项目文献」手动筛选";
    }
    return null;
}

/**
 * AI 批量筛选建议（综述筛选子 Tab）。
 * 「采纳」复用现有 screening 判定端点（标题摘要阶段）落库，成功后由父组件刷新。
 */
export function AiScreeningSuggestionsDialog({
    open,
    projectId,
    onClose,
    onAdopted,
}: {
    open: boolean;
    projectId: string;
    onClose: () => void;
    /** 采纳成功：父组件 upsert 判定并刷新 PRISMA（AI 自身不写库） */
    onAdopted?: (
        decision: AcademicScreeningDecision,
        suggestion: AcademicAiScreeningSuggestion,
    ) => void;
}) {
    const [result, setResult] = useState<AcademicAiScreeningSuggestions | null>(null);
    const [loading, setLoading] = useState(false);
    const [unavailable, setUnavailable] = useState<string | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [adopting, setAdopting] = useState<string | null>(null);
    const [adopted, setAdopted] = useState<Record<string, AcademicScreeningDecisionValue>>({});
    const [adoptErrors, setAdoptErrors] = useState<Record<string, string>>({});

    const load = useCallback(async () => {
        setLoading(true);
        setError(null);
        setUnavailable(null);
        setResult(null);
        setAdopted({});
        setAdoptErrors({});
        try {
            setResult(await academicApi.suggestScreening(projectId));
        } catch (e) {
            const reason = aiUnavailableMessage(e);
            if (reason) setUnavailable(reason);
            else setError(aiFailureMessage(e, "AI 筛选建议生成失败"));
        } finally {
            setLoading(false);
        }
    }, [projectId]);

    useEffect(() => {
        if (!open) return;
        void load();
    }, [open, load]);

    async function adopt(suggestion: AcademicAiScreeningSuggestion) {
        if (adoptBlockedReason(suggestion, Boolean(adopted[suggestion.literatureId]))) return;
        setAdopting(suggestion.literatureId);
        setAdoptErrors((current) => {
            const next = { ...current };
            delete next[suggestion.literatureId];
            return next;
        });
        try {
            const saved = await academicApi.decideScreening(projectId, suggestion.literatureId, {
                stage: "title_abstract",
                decision: suggestion.decision,
                ...(suggestion.reason.trim() ? { reason: suggestion.reason.trim() } : {}),
            });
            setAdopted((current) => ({ ...current, [suggestion.literatureId]: suggestion.decision }));
            onAdopted?.(saved, suggestion);
        } catch (e) {
            setAdoptErrors((current) => ({
                ...current,
                [suggestion.literatureId]:
                    e instanceof Error ? e.message : "采纳失败，请稍后重试",
            }));
        } finally {
            setAdopting(null);
        }
    }

    const suggestions = result?.suggestions ?? [];
    const adoptedCount = Object.keys(adopted).length;

    return (
        <Modal
            open={open}
            title="AI 筛选建议"
            icon={Wand2}
            onClose={onClose}
            width="max-w-[820px]"
            footer={
                <AiDialogActions
                    loading={loading}
                    onRetry={() => void load()}
                    onClose={onClose}
                    hint={
                        suggestions.length > 0
                            ? `已采纳 ${adoptedCount} / ${suggestions.length} 条；采纳会调用原筛选判定端点落库，可随时修改。`
                            : "AI 只给建议，不会自动落库；纳排标准在「综述筛选」面板维护。"
                    }
                />
            }
        >
            <div className="space-y-3">
                <p className="text-[12px] leading-relaxed text-secondary">
                    依据项目纳排标准与文献摘要，为一批文献给出 纳入 / 排除 / 待定 + 理由 + 置信度；
                    逐条「采纳」后才会写入筛选判定（标题摘要阶段）。
                </p>

                {unavailable ? (
                    <AiUnavailableNotice message={unavailable} />
                ) : loading ? (
                    <LoadingBlock label="AI 生成筛选建议中…（最长约 1 分钟）" />
                ) : error ? (
                    <ErrorBanner message={error} onRetry={() => void load()} />
                ) : suggestions.length === 0 ? (
                    <p className="rounded-lg bg-border-subtle/40 px-3 py-2 text-[12px] text-tertiary">
                        AI 未返回筛选建议（可能文献库为空、缺少摘要，或纳排标准尚未配置）。
                    </p>
                ) : (
                    <ul className="max-h-[52vh] space-y-2 overflow-y-auto pr-1">
                        {suggestions.map((suggestion, index) => {
                            const isAdopted = Boolean(adopted[suggestion.literatureId]);
                            const blocked = adoptBlockedReason(suggestion, isAdopted);
                            const busy = adopting === suggestion.literatureId;
                            return (
                                <li
                                    key={`${suggestion.literatureId}-${index}`}
                                    className="rounded-lg border border-border-subtle px-3 py-2"
                                >
                                    <div className="flex flex-wrap items-center gap-1.5">
                                        <span className="rounded bg-border-subtle px-1.5 py-0.5 font-mono text-[10px] text-secondary">
                                            {suggestion.citeKey || "—"}
                                        </span>
                                        <span className="min-w-0 break-words text-[12px] font-medium text-foreground">
                                            《{suggestion.title || "未命名文献"}》
                                        </span>
                                        {isAdopted ? (
                                            <DecisionPill decision={adopted[suggestion.literatureId]} />
                                        ) : (
                                            <DecisionPill decision={suggestion.decision} />
                                        )}
                                        <span className="text-[10px] text-tertiary">
                                            置信度 {confidenceLabel(suggestion.confidence)}
                                        </span>
                                    </div>
                                    {suggestion.reason && (
                                        <p className="mt-1 break-words text-[11px] leading-relaxed text-secondary">
                                            理由：{suggestion.reason}
                                        </p>
                                    )}
                                    <div className="mt-1.5 flex flex-wrap items-center justify-between gap-1.5">
                                        <span className="text-[10px] text-tertiary">
                                            {blocked ?? "采纳后写入标题摘要阶段判定"}
                                        </span>
                                        <button
                                            type="button"
                                            onClick={() => void adopt(suggestion)}
                                            disabled={Boolean(blocked) || busy || adopting !== null}
                                            className="inline-flex shrink-0 items-center gap-1 rounded-full border border-border px-3 py-1 text-[11px] font-medium text-foreground transition-colors hover:bg-border-subtle disabled:opacity-40"
                                        >
                                            {busy ? (
                                                <RefreshCw className="h-3 w-3 animate-spin" />
                                            ) : (
                                                <Check className="h-3 w-3" />
                                            )}
                                            {isAdopted ? "已采纳" : "采纳"}
                                        </button>
                                    </div>
                                    {adoptErrors[suggestion.literatureId] && (
                                        <p className="mt-1 break-words text-[11px] text-danger">
                                            采纳失败：{adoptErrors[suggestion.literatureId]}
                                        </p>
                                    )}
                                </li>
                            );
                        })}
                    </ul>
                )}
            </div>
        </Modal>
    );
}
