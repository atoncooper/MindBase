"use client";

/**
 * AI 批量总结文献弹窗（plan/1.0.28）：从「项目文献」工具栏打开。
 *
 * - 自动筛选尚未总结的文献，每批 5 篇串行调用批量接口，显示 已总结/总数 进度；
 * - 逐篇展示 标题 + findings/limitations 摘要，失败项单列且不拖垮整批；
 * - metadata 行可「补全摘要」或「抓取全文」（plan/1.0.28/1.0.29），成功后自动
 *   重新生成该篇总结并替换行内容；
 * - 全部批次结束（含部分失败）后由父组件刷新项目文献列表；
 * - 无 AI 网关（后端 503）或接口未部署时显式提示「AI 未启用」，绝不伪造结果。
 */
import {
    abstractSourceLabel,
    fullTextFetchedHint,
    fullTextSourceLabel,
    hasMeaningfulAiSummaryText,
} from "./ai-literature-dialogs";
import { useCallback, useEffect, useRef, useState } from "react";
import {
    AlertCircle,
    CheckCircle2,
    FileText,
    Globe,
    Loader2,
    RefreshCw,
    Sparkles,
} from "lucide-react";
import {
    academicApi,
    aiFailureMessage,
    aiUnavailableMessage,
    isEndpointUnavailable,
    type AcademicAiLiteratureSummaryBatchItem,
    type AcademicAiLiteratureSummaryFailure,
    type AcademicLiteratureEntry,
} from "@/lib/api";
import { LoadingBlock, Modal, Pill } from "./research-ui";
import { AiUnavailableNotice } from "./ai-assist-shared";

/** 与后端默认 limit 对齐的每批篇数（后端限制 1-10）。 */
const BATCH_SIZE = 5;

/** 把候选文献切成每批 BATCH_SIZE 篇（保持原有顺序）。 */
function chunkEntries(entries: AcademicLiteratureEntry[]): AcademicLiteratureEntry[][] {
    const batches: AcademicLiteratureEntry[][] = [];
    for (let index = 0; index < entries.length; index += BATCH_SIZE) {
        batches.push(entries.slice(index, index + BATCH_SIZE));
    }
    return batches;
}

/** 单行摘要截断；完整内容在「已保存的 AI 总结」弹窗中查看。 */
function clipText(text: string, max = 220): string {
    const normalized = text.replace(/\s+/g, " ").trim();
    return normalized.length > max ? normalized.slice(0, max) + "…" : normalized;
}

/** 摘要中优先展示 findings / limitations（需求要求逐篇显示两段摘要）。 */
function summaryDigest(item: AcademicAiLiteratureSummaryBatchItem): string {
    const parts: string[] = [];
    if (item.findings.trim() !== "") parts.push("发现：" + item.findings.trim());
    if (item.limitations.trim() !== "") parts.push("局限：" + item.limitations.trim());
    if (parts.length === 0) {
        const fallback = [item.problem, item.method, item.relevance].filter((part) => part.trim() !== "");
        return clipText(fallback.join("；"));
    }
    return clipText(parts.join(" ｜ "));
}

/**
 * 批量总结未总结文献弹窗。
 * entries 为项目文献全量（父组件已加载的列表），弹窗自己筛出 aiSummary 为空的候选。
 */
export function AiLiteratureBatchSummaryDialog({
    open,
    projectId,
    entries,
    total,
    onClose,
    onCompleted,
}: {
    open: boolean;
    projectId: string;
    /** 项目文献列表（用于找出尚未总结的候选） */
    entries: AcademicLiteratureEntry[];
    /** 项目文献总数（用于空态文案；缺省 = entries.length） */
    total?: number;
    onClose: () => void;
    /** 所有批次结束（含部分失败）后刷新项目文献列表 */
    onCompleted: () => Promise<void> | void;
}) {
    const [running, setRunning] = useState(false);
    const [finished, setFinished] = useState(false);
    const [progress, setProgress] = useState({ done: 0, total: 0 });
    const [summaries, setSummaries] = useState<AcademicAiLiteratureSummaryBatchItem[]>([]);
    const [failed, setFailed] = useState<AcademicAiLiteratureSummaryFailure[]>([]);
    const [unavailable, setUnavailable] = useState<string | null>(null);
    // metadata 行「补全摘要」：逐行展示 已补全来源 / 未找到原因（不伪造成功）
    const [enrichingId, setEnrichingId] = useState<string | null>(null);
    const [enrichErrors, setEnrichErrors] = useState<Record<string, string>>({});
    const [enrichHints, setEnrichHints] = useState<Record<string, string>>({});
    // metadata 行「抓取全文」（plan/1.0.29）：逐行展示成功字符数/来源 / 未抓到原因
    const [fetchingFullTextId, setFetchingFullTextId] = useState<string | null>(null);
    const [fullTextErrors, setFullTextErrors] = useState<Record<string, string>>({});
    const [fullTextHints, setFullTextHints] = useState<Record<string, string>>({});

    /** 每次运行一个令牌：关闭弹窗后异步结果作废，避免写已卸载状态。 */
    const runTokenRef = useRef(0);
    /** 只在「打开」时自动开始一次；列表刷新导致的 entries 变化不重跑。 */
    const startedRef = useRef(false);

    const run = useCallback(async () => {
        const token = runTokenRef.current + 1;
        runTokenRef.current = token;
        const targets = entries.filter((entry) => !hasMeaningfulAiSummaryText(entry.aiSummary));
        setRunning(true);
        setFinished(false);
        setUnavailable(null);
        setSummaries([]);
        setFailed([]);
        setEnrichingId(null);
        setEnrichErrors({});
        setEnrichHints({});
        setFetchingFullTextId(null);
        setFullTextErrors({});
        setFullTextHints({});
        setProgress({ done: 0, total: targets.length });
        if (targets.length === 0) {
            setRunning(false);
            setFinished(true);
            return;
        }

        let done = 0;
        for (const batch of chunkEntries(targets)) {
            if (runTokenRef.current !== token) return;
            try {
                const result = await academicApi.summarizeLiteratureBatch(projectId, {
                    literatureIds: batch.map((entry) => entry.id),
                    limit: batch.length,
                });
                if (runTokenRef.current !== token) return;
                if (result.summaries.length > 0) {
                    setSummaries((current) => [...current, ...result.summaries]);
                }
                if (result.failed.length > 0) {
                    setFailed((current) => [...current, ...result.failed]);
                }
            } catch (e) {
                if (runTokenRef.current !== token) return;
                const unavailableReason = aiUnavailableMessage(e);
                if (unavailableReason) {
                    // AI 未启用 / 接口未部署：停止后续批次，不假装成功；已成功的批次仍刷新列表。
                    setUnavailable(unavailableReason);
                    setRunning(false);
                    try {
                        await onCompleted();
                    } catch {
                        // 刷新失败不影响「AI 未启用」提示。
                    }
                    return;
                }
                // 整批失败（如全部失败 502 / 网络异常）：记录该批失败项后继续后续批次。
                const message = aiFailureMessage(e, "本批 AI 总结失败");
                setFailed((current) => [
                    ...current,
                    ...batch.map((entry) => ({
                        literatureId: entry.id,
                        citeKey: entry.citeKey,
                        title: entry.title,
                        error: message,
                    })),
                ]);
            }
            done += batch.length;
            if (runTokenRef.current !== token) return;
            setProgress({ done, total: targets.length });
        }

        if (runTokenRef.current !== token) return;
        setRunning(false);
        setFinished(true);
        try {
            await onCompleted();
        } catch {
            // 刷新列表失败不影响已完成的总结结果展示。
        }
    }, [entries, projectId, onCompleted]);

    /**
     * metadata 行的「补全摘要」：先调 enrich 端点把摘要写回文献，再强制重新生成该篇
     * AI 总结并替换行内容。enriched=false / 请求失败只展示原因，绝不伪装成功。
     */
    async function enrichItem(item: AcademicAiLiteratureSummaryBatchItem) {
        const key = item.literatureId || item.citeKey;
        if (key === "") return;
        setEnrichingId(key);
        setEnrichErrors((current) => {
            const next = { ...current };
            delete next[key];
            return next;
        });
        setEnrichHints((current) => {
            const next = { ...current };
            delete next[key];
            return next;
        });
        try {
            const result = await academicApi.enrichLiterature(
                projectId,
                item.literatureId || item.citeKey,
            );
            if (!result.enriched) {
                const reason = result.reason?.trim() ?? "";
                if (reason.includes("已有摘要")) {
                    // 后端已有摘要（列表未及时刷新）：提示无需补全并刷新列表。
                    setEnrichHints((current) => ({
                        ...current,
                        [key]: "该文献已有摘要，无需补全；可稍后重新总结。",
                    }));
                    await onCompleted?.();
                    return;
                }
                setEnrichErrors((current) => ({
                    ...current,
                    [key]: reason || "未能从外部来源补全摘要",
                }));
                return;
            }
            const source = abstractSourceLabel(result.source);
            setEnrichHints((current) => ({
                ...current,
                [key]: source
                    ? `已补全摘要（来源：${source}），正在重新生成 AI 总结…`
                    : "已补全摘要，正在重新生成 AI 总结…",
            }));
            const regenerated = await academicApi.summarizeLiteratureBatch(projectId, {
                literatureIds: [key],
                force: true,
            });
            const fresh =
                regenerated.summaries.find((row) => row.literatureId === key) ??
                regenerated.summaries[0];
            if (fresh) {
                setSummaries((current) =>
                    current.map((row) =>
                        row.literatureId === key ? { ...fresh, literatureId: key } : row,
                    ),
                );
                setEnrichHints((current) => ({
                    ...current,
                    [key]: source
                        ? `已补全摘要（来源：${source}），并已重新生成 AI 总结。`
                        : "已补全摘要，并已重新生成 AI 总结。",
                }));
            } else {
                const failure =
                    regenerated.failed.find((row) => row.literatureId === key) ??
                    regenerated.failed[0];
                setEnrichErrors((current) => ({
                    ...current,
                    [key]:
                        failure?.error?.trim() ||
                        "摘要已补全，但重新生成 AI 总结失败，请稍后重试。",
                }));
            }
            await onCompleted?.();
        } catch (e) {
            const unavailableReason = aiUnavailableMessage(e);
            if (unavailableReason) {
                setUnavailable(unavailableReason);
            } else {
                setEnrichErrors((current) => ({
                    ...current,
                    [key]: aiFailureMessage(e, "补全摘要失败"),
                }));
            }
        } finally {
            setEnrichingId(null);
        }
    }

    /**
     * 强制重新生成单篇 AI 总结并替换列表行内容（补全摘要 / 抓取全文成功后共用）。
     * 返回 null = 成功；否则返回失败原因（由调用方按需展示）。
     */
    async function regenerateRowAfterSupplement(key: string): Promise<string | null> {
        try {
            const regenerated = await academicApi.summarizeLiteratureBatch(projectId, {
                literatureIds: [key],
                force: true,
            });
            const fresh =
                regenerated.summaries.find((row) => row.literatureId === key) ??
                regenerated.summaries[0];
            if (fresh) {
                setSummaries((current) =>
                    current.map((row) =>
                        row.literatureId === key ? { ...fresh, literatureId: key } : row,
                    ),
                );
                return null;
            }
            const failure =
                regenerated.failed.find((row) => row.literatureId === key) ??
                regenerated.failed[0];
            return failure?.error?.trim() || "重新生成 AI 总结失败，请稍后重试。";
        } catch (e) {
            const unavailableReason = aiUnavailableMessage(e);
            if (unavailableReason) {
                setUnavailable(unavailableReason);
                return "AI 未启用，无法重新生成总结。";
            }
            return aiFailureMessage(e, "重新生成 AI 总结失败");
        }
    }

    /**
     * metadata 行的「抓取全文」（plan/1.0.29）：先调 fulltext 端点把开放获取全文
     * 写回文献，再强制重新生成该篇 AI 总结并替换行内容。未抓到 / 请求失败只展示
     * 原因（无开放获取全文 / 无 DOI / 解析失败），绝不伪装成功。
     */
    async function fetchFullTextItem(item: AcademicAiLiteratureSummaryBatchItem) {
        const key = item.literatureId || item.citeKey;
        if (key === "") return;
        setFetchingFullTextId(key);
        setFullTextErrors((current) => {
            const next = { ...current };
            delete next[key];
            return next;
        });
        setFullTextHints((current) => {
            const next = { ...current };
            delete next[key];
            return next;
        });
        try {
            const result = await academicApi.fetchLiteratureFullText(
                projectId,
                item.literatureId || item.citeKey,
            );
            let fetched = "";
            if (!result.enriched) {
                const reason = result.reason?.trim() ?? "";
                if (!reason.includes("已有全文")) {
                    setFullTextErrors((current) => ({
                        ...current,
                        [key]: reason || "未能抓取到开放获取全文",
                    }));
                    return;
                }
                // 已有全文：直接按全文重新生成总结，不报失败。
                setFullTextHints((current) => ({
                    ...current,
                    [key]: "该文献已有全文，正在重新生成 AI 总结…",
                }));
            } else {
                fetched = fullTextFetchedHint(result.chars, result.source);
                setFullTextHints((current) => ({
                    ...current,
                    [key]: `${fetched}，正在重新生成 AI 总结…`,
                }));
            }
            const failure = await regenerateRowAfterSupplement(key);
            if (failure === null) {
                setFullTextHints((current) => ({
                    ...current,
                    [key]: result.enriched
                        ? `${fetched}，并已重新生成 AI 总结。`
                        : "该文献已有全文，并已按全文重新生成 AI 总结。",
                }));
            } else {
                setFullTextHints((current) => {
                    const next = { ...current };
                    delete next[key];
                    return next;
                });
                setFullTextErrors((current) => ({ ...current, [key]: failure }));
            }
            await onCompleted?.();
        } catch (e) {
            if (isEndpointUnavailable(e)) {
                setFullTextErrors((current) => ({
                    ...current,
                    [key]: "全文抓取不可用（接口未部署或服务暂时不可达），请稍后重试。",
                }));
            } else {
                setFullTextErrors((current) => ({
                    ...current,
                    [key]: aiFailureMessage(e, "抓取全文失败"),
                }));
            }
        } finally {
            setFetchingFullTextId(null);
        }
    }

    useEffect(() => {
        if (!open) {
            startedRef.current = false;
            runTokenRef.current += 1;
            return;
        }
        if (startedRef.current) return;
        startedRef.current = true;
        void run();
    }, [open, run]);

    const percent =
        progress.total > 0 ? Math.min(100, Math.round((progress.done / progress.total) * 100)) : 0;
    const successCount = summaries.length;
    const failedCount = failed.length;

    return (
        <Modal
            open={open}
            title="AI 总结未总结文献"
            icon={Sparkles}
            onClose={onClose}
            width="max-w-[820px]"
            footer={
                <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="min-w-0 text-[11px] leading-relaxed text-tertiary">
                        {running
                            ? "正在分批生成，关闭弹窗不会撤销已保存的总结。"
                            : failed.length > 0
                              ? "失败项未写入文献，可稍后再次点击「AI 总结未总结文献」重试。"
                              : "总结会写入文献库，列表中可直接查看。"}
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
                <p className="text-[12px] leading-relaxed text-secondary">
                    为项目中尚未总结的文献逐篇生成结构化总结（研究问题 / 方法 / 主要发现 / 局限 /
                    相关性）并保存到文献库；每批 {BATCH_SIZE} 篇自动串行执行。
                </p>

                {unavailable ? (
                    <AiUnavailableNotice message={unavailable} />
                ) : progress.total > 0 || running || finished ? (
                    <div className="rounded-lg border border-border-subtle px-3 py-2">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="flex items-center gap-1.5 text-[12px] font-medium text-foreground">
                                {running ? (
                                    <Loader2 className="h-3.5 w-3.5 animate-spin text-accent" />
                                ) : (
                                    <CheckCircle2 className="h-3.5 w-3.5 text-success" />
                                )}
                                {running ? "AI 总结中…" : "本轮结束"}
                            </span>
                            <span className="text-[11px] text-secondary">
                                已总结{" "}
                                <span className="font-semibold text-foreground">{successCount}</span> /{" "}
                                {progress.total} 篇
                                {failedCount > 0 && (
                                    <span className="ml-2 text-danger">失败 {failedCount}</span>
                                )}
                                <span className="ml-2 text-tertiary">
                                    （处理 {progress.done}/{progress.total}）
                                </span>
                            </span>
                        </div>
                        <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-border-subtle">
                            <div
                                className="h-full rounded-full bg-accent transition-all"
                                style={{ width: `${percent}%` }}
                            />
                        </div>
                    </div>
                ) : null}

                {!unavailable && progress.total === 0 && finished && (
                    <p className="rounded-lg bg-border-subtle/40 px-3 py-2 text-[12px] text-tertiary">
                        {total !== undefined && total > entries.length
                            ? `已加载的 ${entries.length} 篇都已有 AI 总结（项目共 ${total} 篇，超出单次加载上限的部分未处理）。`
                            : "所有文献都已有 AI 总结，无需批量生成。如需更新个别文献，可在文献行点「重新总结」。"}
                    </p>
                )}

                {!unavailable && running && successCount === 0 && failedCount === 0 && (
                    <LoadingBlock label={`AI 总结中…（${progress.done} / ${progress.total}）`} />
                )}

                {successCount > 0 && (
                    <div className="space-y-2">
                        <p className="text-[11px] font-medium text-tertiary">逐篇摘要</p>
                        <ul className="max-h-[38vh] space-y-2 overflow-y-auto pr-1">
                            {summaries.map((item, index) => (
                                <li
                                    key={`${item.literatureId}-${index}`}
                                    className="rounded-lg border border-border-subtle px-3 py-2"
                                >
                                    <div className="flex flex-wrap items-center gap-1.5">
                                        {item.citeKey && (
                                            <span className="rounded bg-border-subtle px-1.5 py-0.5 font-mono text-[10px] text-secondary">
                                                {item.citeKey}
                                            </span>
                                        )}
                                        <span className="min-w-0 break-words text-[12px] font-medium text-foreground">
                                            《{item.title || "未命名文献"}》
                                        </span>
                                        {item.cached && <Pill>已保存（未重新生成）</Pill>}
                                        {item.informationLevel === "full_text" ? (
                                            <Pill className="bg-success/10 text-success">
                                                {fullTextSourceLabel(item.fullTextSource)
                                                    ? `基于全文（来源：${fullTextSourceLabel(item.fullTextSource)}）`
                                                    : "基于全文"}
                                            </Pill>
                                        ) : item.informationLevel === "abstract" ? (
                                            <Pill className="bg-warning/10 text-warning">
                                                {abstractSourceLabel(item.abstractSource)
                                                    ? `基于摘要（来源：${abstractSourceLabel(item.abstractSource)}）`
                                                    : "基于摘要"}
                                            </Pill>
                                        ) : item.informationLevel === "metadata" ? (
                                            <Pill className="bg-danger/10 text-danger">仅题录信息</Pill>
                                        ) : item.basedOnAbstracts ? (
                                            <Pill className="bg-warning/10 text-warning">基于摘要</Pill>
                                        ) : null}
                                    </div>
                                    <p className="mt-1 break-words text-[11px] leading-relaxed text-secondary">
                                        {summaryDigest(item) || "（模型未返回有效摘要）"}
                                    </p>
                                    {item.informationLevel === "metadata" && (
                                        <div className="mt-1.5 flex flex-wrap items-center gap-1.5 rounded-lg border border-warning/30 bg-warning/5 px-2 py-1.5">
                                            <span className="min-w-0 flex-1 text-[11px] leading-relaxed text-secondary">
                                                仅题录信息（无摘要/全文），结论可靠性较低；可先补全摘要或抓取开放获取全文再重新生成。
                                            </span>
                                            <button
                                                type="button"
                                                onClick={() => void fetchFullTextItem(item)}
                                                disabled={
                                                    fetchingFullTextId !== null || enrichingId !== null || running
                                                }
                                                className="inline-flex shrink-0 items-center gap-1 rounded-full border border-warning/40 bg-warning/10 px-2.5 py-1 text-[11px] font-medium text-warning transition-opacity hover:opacity-90 disabled:opacity-40"
                                                title="按 DOI 从 Unpaywall / OpenAlex / Semantic Scholar / Europe PMC / arXiv 抓取开放获取全文（不绕过付费墙），成功后自动重新生成这篇的 AI 总结"
                                            >
                                                {fetchingFullTextId === (item.literatureId || item.citeKey) ? (
                                                    <RefreshCw className="h-3 w-3 animate-spin" />
                                                ) : (
                                                    <Globe className="h-3 w-3" />
                                                )}
                                                {fetchingFullTextId === (item.literatureId || item.citeKey)
                                                    ? "抓取中…"
                                                    : "抓取全文"}
                                            </button>
                                            <button
                                                type="button"
                                                onClick={() => void enrichItem(item)}
                                                disabled={enrichingId !== null || fetchingFullTextId !== null || running}
                                                className="inline-flex shrink-0 items-center gap-1 rounded-full border border-warning/40 bg-warning/10 px-2.5 py-1 text-[11px] font-medium text-warning transition-opacity hover:opacity-90 disabled:opacity-40"
                                                title="按 DOI / 题录信息从外部来源补全摘要，成功后自动重新生成这篇的 AI 总结"
                                            >
                                                {enrichingId === (item.literatureId || item.citeKey) ? (
                                                    <RefreshCw className="h-3 w-3 animate-spin" />
                                                ) : (
                                                    <FileText className="h-3 w-3" />
                                                )}
                                                {enrichingId === (item.literatureId || item.citeKey)
                                                    ? "补全中…"
                                                    : "补全摘要"}
                                            </button>
                                        </div>
                                    )}
                                    {enrichErrors[item.literatureId || item.citeKey] && (
                                        <p className="mt-1 break-words text-[11px] leading-relaxed text-danger">
                                            {enrichErrors[item.literatureId || item.citeKey]}
                                        </p>
                                    )}
                                    {enrichHints[item.literatureId || item.citeKey] && (
                                        <p className="mt-1 break-words text-[11px] leading-relaxed text-success">
                                            {enrichHints[item.literatureId || item.citeKey]}
                                        </p>
                                    )}
                                    {fullTextErrors[item.literatureId || item.citeKey] && (
                                        <p className="mt-1 break-words text-[11px] leading-relaxed text-warning">
                                            {fullTextErrors[item.literatureId || item.citeKey]}
                                        </p>
                                    )}
                                    {fullTextHints[item.literatureId || item.citeKey] && (
                                        <p className="mt-1 break-words text-[11px] leading-relaxed text-success">
                                            {fullTextHints[item.literatureId || item.citeKey]}
                                        </p>
                                    )}
                                </li>
                            ))}
                        </ul>
                    </div>
                )}

                {failedCount > 0 && (
                    <div className="space-y-2">
                        <p className="flex items-center gap-1 text-[11px] font-medium text-danger">
                            <AlertCircle className="h-3 w-3" />
                            失败列表
                        </p>
                        <ul className="max-h-[22vh] space-y-1.5 overflow-y-auto pr-1">
                            {failed.map((item, index) => (
                                <li
                                    key={`${item.literatureId}-${index}`}
                                    className="rounded-lg border border-danger/30 bg-danger/5 px-3 py-1.5"
                                >
                                    <p className="break-words text-[12px] font-medium text-foreground">
                                        《{item.title || item.citeKey || item.literatureId || "未知文献"}》
                                    </p>
                                    <p className="mt-0.5 break-words text-[11px] leading-relaxed text-danger">
                                        {item.error || "AI 总结失败"}
                                    </p>
                                </li>
                            ))}
                        </ul>
                    </div>
                )}

                {!unavailable && !running && finished && progress.total > 0 && successCount === 0 && failedCount === 0 && (
                    <p className="rounded-lg bg-border-subtle/40 px-3 py-2 text-[12px] text-tertiary">
                        AI 未返回任何总结结果，请稍后重试。
                    </p>
                )}

                {!unavailable && !running && !finished && entries.length === 0 && (
                    <p className="rounded-lg bg-border-subtle/40 px-3 py-2 text-[12px] text-tertiary">
                        {total === 0
                            ? "项目文献库还没有文献，请先入库后再生成 AI 总结。"
                            : "正在加载文献列表…"}
                    </p>
                )}
            </div>
        </Modal>
    );
}
