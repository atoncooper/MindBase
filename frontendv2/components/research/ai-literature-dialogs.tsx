"use client";

/**
 * AI 科研助手弹窗（文献库，plan/1.0.27 Research Copilot）：
 * - AiSearchStrategyDialog：AI 生成检索式 → 一键填入在线检索框（不自动检索）；
 * - AiLiteratureSummaryDialog：单篇文献结构化总结（显式标注「基于全文 / 摘要 /
 *   题录」；可「保存摘要到文献」，即用户点击后以 persist=true 写回 aiSummary；
 *   未基于全文时可「抓取全文」，成功后自动重新生成总结，plan/1.0.29）；
 * - AiSavedLiteratureSummaryDialog：查看已保存到文献库的 AI 总结（行内摘要预览点击打开）；
 * - AiScreeningSuggestionsDialog：批量筛选建议，逐条「采纳」时调用原 screening
 *   判定端点落库（AI 本身不写库）。
 *
 * 只读原则：除「保存摘要到文献」这一显式写操作外，弹窗只展示 AI 建议，不自动改
 * 文献/不落库；无 AI 网关（后端 503）或接口未部署时显示「AI 未启用」，绝不伪造结果。
 */
import { useCallback, useEffect, useState } from "react";
import {
    BookOpenCheck,
    Check,
    Copy,
    FileText,
    Globe,
    RefreshCw,
    Save,
    Sparkles,
    Wand2,
} from "lucide-react";
import {
    academicApi,
    aiFailureMessage,
    aiUnavailableMessage,
    hasLiteratureFullText,
    isEndpointUnavailable,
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
    formatDateTime,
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

/** 总结分区（固定顺序，空字段不展示）。 */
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

/** 单篇文献 AI 总结（项目文献行「AI 总结」）。 */
/** True when a persisted/summary text carries real prose (not only "…" placeholders). */
export function hasMeaningfulAiSummaryText(text: string | undefined | null): boolean {
    if (!text || text.trim() === "") return false;
    const values = text
        .split(/\r?\n/)
        .map((line) => line.replace(/^[^：:]{1,12}[：:]/, "").trim())
        .filter((value) => value !== "");
    return values.some((value) => !/^[…\u2026\.。·\-\s]+$/.test(value) && value.length > 0);
}

/**
 * 摘要来源展示名：后端返回小写 source id（crossref / openalex / europepmc /
 * semantic_scholar），映射为 Crossref / OpenAlex 等展示名；未知值原样展示。
 */
export function abstractSourceLabel(source: string | undefined | null): string {
    const key = (source ?? "").trim();
    if (key === "") return "";
    return LITERATURE_SOURCE_LABELS[key] ?? LITERATURE_SOURCE_LABELS[key.toLowerCase()] ?? key;
}

/**
 * 开放获取全文来源展示名（plan/1.0.29）：后端返回小写 source id（unpaywall /
 * openalex / semantic_scholar / europepmc / arxiv），未知值原样展示。
 * 与摘要来源共用六源标签，额外补 Unpaywall（摘要来源不使用，只在全文链路出现）。
 */
export function fullTextSourceLabel(source: string | undefined | null): string {
    const key = (source ?? "").trim();
    if (key === "") return "";
    if (key.toLowerCase() === "unpaywall") return "Unpaywall";
    const known = LITERATURE_SOURCE_LABELS[key] ?? LITERATURE_SOURCE_LABELS[key.toLowerCase()];
    return known ?? key;
}

/** 「已抓取全文（N 字符，来源 X）」的成功提示文案（缺字符数/来源时降级）。 */
export function fullTextFetchedHint(
    chars: number | undefined,
    source: string | undefined,
): string {
    const parts: string[] = [];
    if (typeof chars === "number" && Number.isFinite(chars) && chars > 0) {
        parts.push(`${new Intl.NumberFormat("zh-CN").format(Math.trunc(chars))} 字符`);
    }
    const label = fullTextSourceLabel(source);
    if (label !== "") parts.push(`来源 ${label}`);
    return parts.length > 0 ? `已抓取全文（${parts.join("，")}）` : "已抓取全文";
}

export function AiLiteratureSummaryDialog({
    open,
    projectId,
    entry,
    onClose,
    onSaved,
}: {
    open: boolean;
    projectId: string;
    /** 目标文献；关闭时可为 null */
    entry: AcademicLiteratureEntry | null;
    onClose: () => void;
    /** 「保存摘要到文献」成功后刷新项目文献列表 */
    onSaved?: () => Promise<void> | void;
}) {
    const [summary, setSummary] = useState<AcademicAiLiteratureSummary | null>(null);
    const [loading, setLoading] = useState(false);
    const [unavailable, setUnavailable] = useState<string | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [copyHint, setCopyHint] = useState<string | null>(null);
    const [saving, setSaving] = useState(false);
    const [saved, setSaved] = useState(false);
    const [saveHint, setSaveHint] = useState<string | null>(null);
    const [saveError, setSaveError] = useState<string | null>(null);
    // 「尝试补全摘要」（plan/1.0.28）：enrich 端点 + 自动重新生成总结
    const [enriching, setEnriching] = useState(false);
    const [enrichError, setEnrichError] = useState<string | null>(null);
    const [enrichHint, setEnrichHint] = useState<string | null>(null);
    // 「抓取全文」（plan/1.0.29）：开放获取全文端点 + 成功后自动重新生成总结
    const [fetchingFullText, setFetchingFullText] = useState(false);
    const [fullTextError, setFullTextError] = useState<string | null>(null);
    const [fullTextHint, setFullTextHint] = useState<string | null>(null);
    // 手动补充摘要（付费/未开放题录的论文自动补全可能失败）
    const [manualOpen, setManualOpen] = useState(false);
    const [manualAbstract, setManualAbstract] = useState("");
    const [manualSaving, setManualSaving] = useState(false);
    const [manualError, setManualError] = useState<string | null>(null);

    const literatureId = entry?.id ?? "";
    const citeKey = entry?.citeKey ?? "";

    /**
     * 生成/重新生成总结（persist=true 自动写回文献）。
     * 返回 true = 生成并保存成功；false = 失败（原因已写入 error / unavailable）。
     */
    const generate = useCallback(async (): Promise<boolean> => {
        if (!literatureId && !citeKey) return false;
        setLoading(true);
        setError(null);
        setUnavailable(null);
        setSummary(null);
        setCopyHint(null);
        setSaving(false);
        setSaved(false);
        setSaveHint(null);
        setSaveError(null);
        setEnrichError(null);
        setEnrichHint(null);
        setFullTextError(null);
        setFullTextHint(null);
        setManualOpen(false);
        setManualError(null);
        try {
            // AI 总结默认直接写入文献库（persist=true）：用户不需要再点一次“保存”，
            // 列表里会立即出现摘要；失败时仍展示已生成的总结但不谎报已保存。
            const loaded = await academicApi.summarizeLiterature(
                projectId,
                {
                    ...(literatureId ? { literatureId } : {}),
                    ...(citeKey ? { citeKey } : {}),
                },
                { persist: true },
            );
            setSummary(loaded);
            if (loaded.persisted !== false) {
                setSaved(true);
                setSaveHint("已自动保存到文献，列表中可直接查看。");
                await onSaved?.();
            }
            return true;
        } catch (e) {
            const reason = aiUnavailableMessage(e);
            if (reason) setUnavailable(reason);
            else setError(aiFailureMessage(e, "AI 总结失败"));
            return false;
        } finally {
            setLoading(false);
        }
    }, [projectId, literatureId, citeKey, onSaved]);

    const load = useCallback(async () => {
        await generate();
    }, [generate]);

    useEffect(() => {
        if (!open) return;
        // eslint-disable-next-line react-hooks/set-state-in-effect -- 打开弹窗时发起 AI 请求（结果异步落状态）
        void load();
    }, [open, load]);

    /** metadata = 无摘要/全文，总结结论可靠性低，需要提供「尝试补全摘要」入口。 */
    const metadataOnly = summary?.informationLevel === "metadata";
    /** 列表带回的全文状态（plan/1.0.29）：已有全文时不再显示「抓取全文」入口。 */
    const hasFullText = hasLiteratureFullText(entry);
    /** 总结未基于全文（abstract/metadata）且条目还没有全文：提供「抓取全文」入口。 */
    const canFetchFullText =
        summary !== null && summary.informationLevel !== "full_text" && !hasFullText;

    /**
     * 「尝试补全摘要」：调 enrich 端点从 Crossref / OpenAlex 等来源抓取摘要并写回
     * 文献；成功后刷新列表并自动重新生成总结（新摘要参与生成）。
     * enriched=false 或请求失败只展示原因，绝不假装已补全。
     */
    async function enrichAndRegenerate() {
        const reference = literatureId || citeKey;
        if (reference === "") {
            setEnrichError("缺少文献标识（literatureId / citeKey / DOI），无法补全摘要。");
            return;
        }
        setEnriching(true);
        setEnrichError(null);
        setEnrichHint(null);
        try {
            const result = await academicApi.enrichLiterature(projectId, reference);
            if (!result.enriched) {
                const reason = result.reason?.trim() ?? "";
                if (reason.includes("已有摘要")) {
                    // 后端判定文献已有摘要（本地列表未及时刷新）：按已有摘要重新生成，不报失败。
                    setEnrichHint("该文献已有摘要，无需补全；正在按现有摘要重新生成总结…");
                    await generate();
                    return;
                }
                setEnrichError(reason || "未能从外部来源补全摘要。");
                return;
            }
            const source = abstractSourceLabel(result.source);
            // generate 内部会在保存成功后刷新列表；失败时也会展示原因，不谎报成功。
            const regenerated = await generate();
            if (regenerated) {
                setEnrichHint(
                    source
                        ? `已补全摘要（来源：${source}），并已重新生成总结。`
                        : "已补全摘要，并已重新生成总结。",
                );
            } else {
                // 摘要已写回文献，但总结重新生成失败：仍刷新列表，避免界面停留在旧数据。
                await onSaved?.();
            }
        } catch (e) {
            const reason = aiUnavailableMessage(e);
            if (reason) setUnavailable(reason);
            else setEnrichError(aiFailureMessage(e, "补全摘要失败"));
        } finally {
            setEnriching(false);
        }
    }

    /**
     * 「抓取全文」（plan/1.0.29）：调 fulltext 端点按 DOI 从开放获取来源抓取
     * PDF/XML 并解析为文本写回文献；成功后自动重新生成总结（后端会优先用全文）。
     * enriched=false 或请求失败只展示原因（无开放获取全文 / 无 DOI / 解析失败），
     * 绝不假装成功。
     */
    async function fetchFullTextAndRegenerate() {
        const reference = literatureId || citeKey;
        if (reference === "") {
            setFullTextError("缺少文献标识（literatureId / citeKey / DOI），无法抓取全文。");
            return;
        }
        setFetchingFullText(true);
        setFullTextError(null);
        setFullTextHint(null);
        try {
            const result = await academicApi.fetchLiteratureFullText(projectId, reference);
            if (!result.enriched) {
                const reason = result.reason?.trim() ?? "";
                if (reason.includes("已有全文")) {
                    // 本地列表未及时刷新：按已有全文直接重新生成，不报失败。
                    await onSaved?.();
                    const regenerated = await generate();
                    setFullTextHint(
                        regenerated
                            ? "该文献已有全文，已按全文重新生成总结。"
                            : "该文献已有全文；总结重新生成失败，见上方提示。",
                    );
                    return;
                }
                setFullTextError(
                    reason ||
                        "未能抓取到开放获取全文（可能无 DOI、无开放获取来源或 PDF 解析失败）。",
                );
                return;
            }
            const fetched = fullTextFetchedHint(result.chars, result.source);
            const regenerated = await generate();
            setFullTextHint(
                regenerated
                    ? `${fetched}，已按全文重新生成总结。`
                    : `${fetched}；总结重新生成失败，见上方提示。`,
            );
            if (!regenerated) {
                // 全文已写回文献，但重新生成失败：仍刷新列表，避免界面停留在旧数据。
                await onSaved?.();
            }
        } catch (e) {
            if (isEndpointUnavailable(e)) {
                setFullTextError("全文抓取不可用（接口未部署或服务暂时不可达），请稍后重试。");
            } else {
                setFullTextError(aiFailureMessage(e, "抓取全文失败"));
            }
        } finally {
            setFetchingFullText(false);
        }
    }

    /** 手动粘贴摘要：写回文献后自动重新生成总结。 */
    async function saveManualAbstract() {
        const reference = literatureId || citeKey;
        const text = manualAbstract.trim();
        if (reference === "") {
            setManualError("缺少文献标识，无法保存。");
            return;
        }
        if (text === "") {
            setManualError("请先粘贴摘要正文。");
            return;
        }
        setManualSaving(true);
        setManualError(null);
        try {
            await academicApi.updateLiterature(projectId, reference, { abstract: text });
            setManualOpen(false);
            await onSaved?.();
            await generate();
        } catch (e) {
            setManualError(aiFailureMessage(e, "保存摘要失败"));
        } finally {
            setManualSaving(false);
        }
    }

    async function copyCard() {
        if (!summary) return;
        const levelNote =
            summary.informationLevel === "full_text"
                ? fullTextSourceLabel(summary.fullTextSource)
                    ? `说明：基于全文生成（来源：${fullTextSourceLabel(summary.fullTextSource)}）。`
                    : "说明：基于全文生成。"
                : summary.informationLevel === "abstract"
                  ? abstractSourceLabel(summary.abstractSource)
                      ? `说明：基于摘要生成（来源：${abstractSourceLabel(summary.abstractSource)}），未读取全文。`
                      : "说明：基于摘要生成，未读取全文。"
                  : summary.informationLevel === "metadata"
                    ? "说明：仅题录信息（无摘要/全文），结论可靠性较低。"
                    : summary.basedOnAbstracts
                      ? "说明：基于标题/摘要生成，未读取全文。"
                      : "";
        const text = [
            `《${summary.title || entry?.title || "文献"}》 AI 总结`,
            ...SUMMARY_SECTIONS.map((section) => `${section.label}：${summary[section.key]}`),
            levelNote,
        ]
            .filter(Boolean)
            .join("\n");
        const ok = await copyText(text);
        setCopyHint(ok ? "已复制总结" : "复制失败，请手动选择");
        window.setTimeout(() => setCopyHint(null), 2000);
    }

    /**
     * 保存当前总结到文献（persist=true）：必须由用户显式点击才写库。
     * 失败时保留已生成的总结，只展示保存错误，不谎报成功。
     */
    async function saveToLiterature() {
        if (!summary) return;
        setSaving(true);
        setSaveHint(null);
        setSaveError(null);
        try {
            const persisted = await academicApi.summarizeLiterature(
                projectId,
                {
                    ...(literatureId ? { literatureId } : {}),
                    ...(citeKey ? { citeKey } : {}),
                },
                { persist: true },
            );
            if (persisted.persisted === false) {
                setSaveError("后端未确认保存，请稍后重试或确认 app-ts 已更新到支持持久化的版本。");
                return;
            }
            // 用已保存的那份卡片替换展示，确保弹窗内容与写入 aiSummary 的一致。
            setSummary(persisted);
            setSaved(true);
            setSaveHint("已保存到文献，列表中可查看完整摘要。");
            await onSaved?.();
        } catch (e) {
            const reason = aiUnavailableMessage(e);
            if (reason) setUnavailable(reason);
            else setSaveError(aiFailureMessage(e, "保存摘要失败"));
        } finally {
            setSaving(false);
        }
    }

    return (
        <Modal
            open={open}
            title="AI 总结"
            icon={BookOpenCheck}
            onClose={onClose}
            width="max-w-[720px]"
            footer={
                <div className="space-y-1.5">
                    {(saveHint || saveError) && (
                        <p
                            className={`text-[11px] leading-relaxed ${saveError ? "text-danger" : "text-success"}`}
                        >
                            {saveError ?? saveHint}
                        </p>
                    )}
                    <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="min-w-0 text-[11px] leading-relaxed text-tertiary">
                            总结生成后会自动保存到文献库；可随时点「重新生成」更新（有开放获取全文时优先基于全文，否则基于标题 / 摘要 / notes / 标签）。
                        </span>
                        <div className="flex shrink-0 flex-wrap items-center gap-2">
                            <button
                                type="button"
                                onClick={() => void saveToLiterature()}
                                disabled={!summary || loading || saving || saved}
                                className="inline-flex items-center gap-1 rounded-full bg-accent px-3 py-1.5 text-[12px] font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-40"
                                title="把当前总结保存到文献库（persist=true），之后列表会显示 AI 总结"
                            >
                                {saving ? (
                                    <RefreshCw className="h-3 w-3 animate-spin" />
                                ) : (
                                    <Save className="h-3 w-3" />
                                )}
                                {saved ? "已保存到文献" : "保存摘要到文献"}
                            </button>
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
                    {summary?.informationLevel === "full_text" ? (
                        <span className="mt-1.5 flex flex-wrap items-center gap-1.5">
                            <Pill className="bg-success/10 text-success">
                                <Globe className="h-2.5 w-2.5" />
                                {fullTextSourceLabel(summary.fullTextSource)
                                    ? `基于全文生成（来源：${fullTextSourceLabel(summary.fullTextSource)}）`
                                    : "基于全文生成"}
                            </Pill>
                            {summary.fullTextChars !== undefined && summary.fullTextChars > 0 ? (
                                <span className="text-[10px] text-tertiary">
                                    参考全文{" "}
                                    {new Intl.NumberFormat("zh-CN").format(summary.fullTextChars)} 字符
                                </span>
                            ) : null}
                        </span>
                    ) : summary?.informationLevel === "abstract" ? (
                        <Pill className="mt-1.5 bg-warning/10 text-warning">
                            {abstractSourceLabel(summary.abstractSource)
                                ? `基于摘要生成（来源：${abstractSourceLabel(summary.abstractSource)}）`
                                : "基于摘要生成（未读取全文）"}
                        </Pill>
                    ) : metadataOnly ? (
                        <Pill className="mt-1.5 bg-danger/10 text-danger">
                            仅题录信息（无摘要/全文），结论可靠性较低
                        </Pill>
                    ) : summary?.basedOnAbstracts ? (
                        <Pill className="mt-1.5 bg-warning/10 text-warning">
                            基于摘要生成（未读取全文）
                        </Pill>
                    ) : null}
                    {metadataOnly && !unavailable && (
                        <div className="mt-2 flex flex-wrap items-center gap-2 rounded-lg border border-warning/30 bg-warning/5 px-2.5 py-1.5">
                            <span className="min-w-0 flex-1 text-[11px] leading-relaxed text-secondary">
                                该文献没有摘要/全文，总结仅依据题录信息，结论可靠性较低；可先补全摘要或抓取开放获取全文再重新生成。
                            </span>
                            {canFetchFullText && (
                                <button
                                    type="button"
                                    onClick={() => void fetchFullTextAndRegenerate()}
                                    disabled={fetchingFullText || loading || enriching}
                                    className="inline-flex shrink-0 items-center gap-1 rounded-full border border-warning/40 bg-warning/10 px-2.5 py-1 text-[11px] font-medium text-warning transition-opacity hover:opacity-90 disabled:opacity-40"
                                    title="按 DOI 从 Unpaywall / OpenAlex / Semantic Scholar / Europe PMC / arXiv 抓取开放获取全文并解析为文本（不绕过付费墙）；成功后自动刷新并重新生成总结"
                                >
                                    {fetchingFullText ? (
                                        <RefreshCw className="h-3 w-3 animate-spin" />
                                    ) : (
                                        <Globe className="h-3 w-3" />
                                    )}
                                    {fetchingFullText ? "抓取中…" : "抓取全文"}
                                </button>
                            )}
                            <button
                                type="button"
                                onClick={() => void enrichAndRegenerate()}
                                disabled={enriching || loading}
                                className="inline-flex shrink-0 items-center gap-1 rounded-full border border-warning/40 bg-warning/10 px-2.5 py-1 text-[11px] font-medium text-warning transition-opacity hover:opacity-90 disabled:opacity-40"
                                title="按 DOI / 题录信息从 Crossref、OpenAlex、Europe PMC、Semantic Scholar 抓取摘要；成功后自动刷新并重新生成总结"
                            >
                                {enriching ? (
                                    <RefreshCw className="h-3 w-3 animate-spin" />
                                ) : (
                                    <FileText className="h-3 w-3" />
                                )}
                                {enriching ? "补全中…" : "尝试补全摘要"}
                            </button>
                        </div>
                    )}
                    {enrichError && (
                        <p className="mt-1 break-words text-[11px] leading-relaxed text-danger">
                            {enrichError}
                        </p>
                    )}
                    {enrichHint && (
                        <p className="mt-1 break-words text-[11px] leading-relaxed text-success">
                            {enrichHint}
                        </p>
                    )}
                    {summary?.informationLevel === "abstract" && canFetchFullText && !unavailable && (
                        <div className="mt-2 flex flex-wrap items-center gap-2 rounded-lg border border-border-subtle bg-border-subtle/30 px-2.5 py-1.5">
                            <span className="min-w-0 flex-1 text-[11px] leading-relaxed text-secondary">
                                该总结基于摘要生成（未读取全文）；可尝试抓取开放获取全文，成功后自动按全文重新生成（不绕过付费墙）。
                            </span>
                            <button
                                type="button"
                                onClick={() => void fetchFullTextAndRegenerate()}
                                disabled={fetchingFullText || loading || enriching}
                                className="inline-flex shrink-0 items-center gap-1 rounded-full border border-border bg-surface px-2.5 py-1 text-[11px] font-medium text-foreground transition-colors hover:bg-border-subtle disabled:opacity-40"
                                title="按 DOI 从 Unpaywall / OpenAlex / Semantic Scholar / Europe PMC / arXiv 抓取开放获取全文并解析为文本；成功后自动刷新并重新生成总结"
                            >
                                {fetchingFullText ? (
                                    <RefreshCw className="h-3 w-3 animate-spin" />
                                ) : (
                                    <Globe className="h-3 w-3" />
                                )}
                                {fetchingFullText ? "抓取中…" : "抓取全文"}
                            </button>
                        </div>
                    )}
                    {fullTextError && (
                        <p className="mt-1 break-words text-[11px] leading-relaxed text-warning">
                            {fullTextError}
                        </p>
                    )}
                    {fullTextHint && (
                        <p className="mt-1 break-words text-[11px] leading-relaxed text-success">
                            {fullTextHint}
                        </p>
                    )}
                    {metadataOnly && !unavailable && (
                        <div className="mt-2">
                            <button
                                type="button"
                                onClick={() => {
                                    setManualOpen((value) => !value);
                                    setManualError(null);
                                    if (!manualOpen) setManualAbstract("");
                                }}
                                className="text-[11px] font-medium text-accent underline-offset-2 hover:underline"
                            >
                                {manualOpen ? "收起手动填写" : "自动补全失败？手动填写摘要"}
                            </button>
                            {manualOpen && (
                                <div className="mt-1.5 space-y-1.5">
                                    <textarea
                                        value={manualAbstract}
                                        onChange={(event) => setManualAbstract(event.target.value)}
                                        rows={5}
                                        placeholder="从期刊页面/PDF 复制论文摘要粘贴到这里，保存后会重新生成总结"
                                        className="field w-full resize-y py-2 text-[12px]"
                                    />
                                    {manualError && (
                                        <p className="break-words text-[11px] text-danger">{manualError}</p>
                                    )}
                                    <button
                                        type="button"
                                        onClick={() => void saveManualAbstract()}
                                        disabled={manualSaving || manualAbstract.trim() === ""}
                                        className="inline-flex items-center gap-1 rounded-full bg-accent px-3 py-1 text-[11px] font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-40"
                                    >
                                        {manualSaving ? (
                                            <RefreshCw className="h-3 w-3 animate-spin" />
                                        ) : null}
                                        保存摘要并重新生成
                                    </button>
                                </div>
                            )}
                        </div>
                    )}
                </div>

                {unavailable ? (
                    <AiUnavailableNotice message={unavailable} />
                ) : loading ? (
                    <LoadingBlock label="AI 总结中…（最长约 1 分钟）" />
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

/**
 * 已保存到文献库的 AI 总结（plan/1.0.28）。
 * 行内摘要预览点击后打开：完整展示 entry.aiSummary 与保存时间；只读。
 */
export function AiSavedLiteratureSummaryDialog({
    open,
    entry,
    onClose,
}: {
    open: boolean;
    entry: AcademicLiteratureEntry | null;
    onClose: () => void;
}) {
    const content = entry?.aiSummary?.trim() ?? "";
    return (
        <Modal
            open={open}
            title="AI 总结（已保存）"
            icon={Sparkles}
            onClose={onClose}
            width="max-w-[760px]"
            footer={
                <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="min-w-0 text-[11px] leading-relaxed text-tertiary">
                        该总结已保存在文献库中（aiSummary），可直接用于写作参考；需要更新时点文献行的「总结」。
                    </span>
                    <button
                        type="button"
                        onClick={onClose}
                        className="rounded-full bg-foreground px-3 py-1.5 text-[12px] font-medium text-surface transition-opacity hover:opacity-90"
                    >
                        关闭
                    </button>
                </div>
            }
        >
            <div className="space-y-3">
                <div className="rounded-lg border border-border-subtle px-3 py-2">
                    <p className="break-words text-[13px] font-medium text-foreground">
                        《{entry?.title ?? "未选择文献"}》
                    </p>
                    <p className="mt-0.5 break-words text-[11px] text-secondary">
                        {entry
                            ? [entry.citeKey, entry.authors.slice(0, 4).join(", "), entry.year]
                                  .filter(Boolean)
                                  .join("｜")
                            : ""}
                    </p>
                    {entry?.aiSummaryAt ? (
                        <p className="mt-1 text-[10px] text-tertiary">
                            保存于 {formatDateTime(entry.aiSummaryAt)}
                        </p>
                    ) : null}
                </div>
                {hasMeaningfulAiSummaryText(content) ? (
                    <div className="whitespace-pre-wrap break-words rounded-lg bg-border-subtle/40 px-3 py-2 text-[12px] leading-relaxed text-foreground">
                        {content}
                    </div>
                ) : (
                    <p className="rounded-lg bg-border-subtle/40 px-3 py-2 text-[12px] text-tertiary">
                        {content
                            ? "这条已保存的总结没有有效内容（只有占位符），请点文献行的「总结」重新生成。"
                            : "这篇文献还没有已保存的 AI 总结。可在文献行点「AI 总结」生成并保存。"}
                    </p>
                )}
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
