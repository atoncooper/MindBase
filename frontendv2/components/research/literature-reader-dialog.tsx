"use client";

/**
 * 文献阅读弹窗（plan/1.0.29）：打开时按 id 拉取单篇文献详情（含全文正文），
 * 只读展示题录 / 摘要 / 全文；无全文时可「抓取全文」（开放获取来源），
 * 也可直接跳到「AI 总结」弹窗（总结优先基于全文，其次摘要/题录）。
 *
 * 只读原则：本弹窗除「抓取全文」这一显式写操作外，不修改文献；抓取成功会刷新
 * 阅读弹窗自身与父组件列表。接口未部署/未启用时显式提示，绝不伪造内容。
 */
import { useCallback, useEffect, useState } from "react";
import { BookOpen, ExternalLink, Globe, RefreshCw, Sparkles } from "lucide-react";
import {
    academicApi,
    aiFailureMessage,
    isEndpointUnavailable,
    type AcademicLiteratureEntry,
} from "@/lib/api";
import { ErrorBanner, LoadingBlock, Modal } from "./research-ui";
import { fullTextFetchedHint, fullTextSourceLabel } from "./ai-literature-dialogs";

/** 文献详情元信息（作者/年份/期刊/DOI）。 */
function metaLine(entry: AcademicLiteratureEntry): string {
    return [entry.citeKey, entry.authors.slice(0, 6).join(", "), entry.year, entry.venue]
        .filter((part) => part !== undefined && part !== null && String(part).trim() !== "")
        .join("｜");
}

/** DOI 解析地址（https://doi.org/...）；无 DOI 返回空串。 */
function doiUrlOf(entry: AcademicLiteratureEntry): string {
    const doi = (entry.doi ?? "").trim();
    return doi !== "" ? `https://doi.org/${doi}` : "";
}

export function LiteratureReaderDialog({
    open,
    projectId,
    reference,
    onClose,
    onRequestSummary,
    onChanged,
}: {
    open: boolean;
    projectId: string;
    /** 文献 id / citeKey / DOI（空 = 不加载） */
    reference: string;
    onClose: () => void;
    /** 「AI 总结」：父组件关闭阅读弹窗并打开 AI 总结弹窗 */
    onRequestSummary: (entry: AcademicLiteratureEntry) => void;
    /** 抓取全文成功后刷新项目文献列表（本弹窗自身也会重新拉取详情） */
    onChanged?: () => Promise<void> | void;
}) {
    const [entry, setEntry] = useState<AcademicLiteratureEntry | null>(null);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [fetchingFullText, setFetchingFullText] = useState(false);
    const [fullTextHint, setFullTextHint] = useState<string | null>(null);
    const [fullTextError, setFullTextError] = useState<string | null>(null);

    const load = useCallback(async () => {
        const ref = reference.trim();
        if (ref === "") return;
        setLoading(true);
        setError(null);
        setFullTextError(null);
        setFullTextHint(null);
        try {
            setEntry(await academicApi.getLiterature(projectId, ref));
        } catch (e) {
            if (isEndpointUnavailable(e)) {
                setError("文献详情接口未启用：后端可能尚未部署最新 app-ts。");
            } else {
                setError(aiFailureMessage(e, "加载文献详情失败"));
            }
        } finally {
            setLoading(false);
        }
    }, [projectId, reference]);

    useEffect(() => {
        if (!open) return;
        // 每次打开/切换文献都重新拉取（列表行是轻量投影，不含全文正文）。
        // eslint-disable-next-line react-hooks/set-state-in-effect -- 打开弹窗时发起详情请求（结果异步落状态）
        void load();
    }, [open, load]);

    /**
     * 「抓取全文」：调 fulltext 端点把开放获取全文写回文献；成功重新拉取详情
     * （含正文）并刷新父列表。未抓到只展示后端 reason，绝不假装成功。
     */
    async function fetchFullText() {
        const ref = (entry?.id || entry?.citeKey || reference).trim();
        if (ref === "") {
            setFullTextError("缺少文献标识，无法抓取全文。");
            return;
        }
        setFetchingFullText(true);
        setFullTextError(null);
        setFullTextHint(null);
        try {
            const result = await academicApi.fetchLiteratureFullText(projectId, ref);
            if (!result.enriched) {
                const reason = result.reason?.trim() ?? "";
                if (reason.includes("已有全文")) {
                    // 后端已有全文（本地快照过期）：重新拉取详情即可，不报失败。
                    await load();
                    setFullTextHint("该文献已有全文，已重新加载。");
                    return;
                }
                setFullTextError(
                    reason ||
                        "未能抓取到开放获取全文（可能无 DOI、无开放获取来源或解析失败）。",
                );
                return;
            }
            const fetched = fullTextFetchedHint(result.chars, result.source);
            await load();
            setFullTextHint(`${fetched}，已加载全文。`);
            await onChanged?.();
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

    const abstractText = (entry?.abstract ?? "").trim();
    const fullTextText = (entry?.fullText ?? "").trim();
    const fullTextSource = entry?.fullTextSource ?? "";
    const fullTextChars = fullTextText.length;
    const doiUrl = entry ? doiUrlOf(entry) : "";
    const publisherUrl = (entry?.url ?? "").trim();

    return (
        <Modal
            open={open}
            title="阅读文献"
            icon={BookOpen}
            onClose={onClose}
            width="max-w-[860px]"
            footer={
                <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="min-w-0 text-[11px] leading-relaxed text-tertiary">
                        只读：题录与摘要来自文献库；全文来自开放获取来源（不绕过付费墙）。
                    </span>
                    <div className="flex shrink-0 flex-wrap items-center gap-2">
                        {entry && fullTextText === "" && (
                            <button
                                type="button"
                                onClick={() => void fetchFullText()}
                                disabled={fetchingFullText || loading}
                                className="inline-flex items-center gap-1 rounded-full border border-border px-3 py-1.5 text-[12px] font-medium text-foreground transition-colors hover:bg-border-subtle disabled:opacity-40"
                                title="按 DOI 从 Unpaywall / OpenAlex / Semantic Scholar / Europe PMC / arXiv 抓取开放获取全文并解析为文本（不绕过付费墙）"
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
                            onClick={() => {
                                if (entry) onRequestSummary(entry);
                            }}
                            disabled={!entry || loading}
                            className="inline-flex items-center gap-1 rounded-full bg-accent px-3 py-1.5 text-[12px] font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-40"
                            title="打开 AI 总结弹窗并自动生成（有全文时优先基于全文，会保存到文献）"
                        >
                            <Sparkles className="h-3 w-3" />
                            AI 总结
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
                {loading ? (
                    <LoadingBlock label="加载文献详情…" />
                ) : error ? (
                    <ErrorBanner message={error} onRetry={() => void load()} />
                ) : entry ? (
                    <>
                        <div className="rounded-lg border border-border-subtle px-3 py-2">
                            <p className="break-words text-[14px] font-medium text-foreground">
                                《{entry.title || "未命名文献"}》
                            </p>
                            <p className="mt-0.5 break-words text-[11px] leading-relaxed text-secondary">
                                {metaLine(entry) || "（无题录信息）"}
                            </p>
                            <div className="mt-1.5 flex flex-wrap items-center gap-2 text-[11px]">
                                {entry.doi && doiUrl !== "" && (
                                    <a
                                        href={doiUrl}
                                        target="_blank"
                                        rel="noreferrer"
                                        className="break-all text-tertiary underline-offset-2 hover:text-accent hover:underline"
                                        title="在 doi.org 打开原文"
                                    >
                                        DOI：{entry.doi}
                                    </a>
                                )}
                                {publisherUrl !== "" && publisherUrl !== doiUrl && (
                                    <a
                                        href={publisherUrl}
                                        target="_blank"
                                        rel="noreferrer"
                                        className="inline-flex items-center gap-1 font-medium text-accent underline-offset-2 hover:underline"
                                    >
                                        <ExternalLink className="h-3 w-3" />
                                        打开原文
                                    </a>
                                )}
                            </div>
                        </div>

                        <div className="rounded-lg border border-border-subtle px-3 py-2">
                            <p className="text-[11px] font-medium text-tertiary">摘要</p>
                            {abstractText !== "" ? (
                                <p className="mt-0.5 whitespace-pre-wrap break-words text-[12px] leading-relaxed text-foreground">
                                    {abstractText}
                                </p>
                            ) : (
                                <p className="mt-0.5 text-[11px] leading-relaxed text-secondary">
                                    暂无摘要：可在文献行「更多 → 补全摘要」自动抓取，或手动补充摘要后再生成总结。
                                </p>
                            )}
                        </div>

                        <div className="rounded-lg border border-border-subtle px-3 py-2">
                            <div className="flex flex-wrap items-center justify-between gap-1.5">
                                <p className="text-[11px] font-medium text-tertiary">
                                    全文
                                    {fullTextChars > 0
                                        ? `（${new Intl.NumberFormat("zh-CN").format(fullTextChars)} 字符${
                                              fullTextSourceLabel(fullTextSource) !== ""
                                                  ? `，来源：${fullTextSourceLabel(fullTextSource)}`
                                                  : ""
                                          }）`
                                        : ""}
                                </p>
                                {fullTextChars > 0 && (
                                    <span className="text-[10px] text-tertiary">
                                        只读；开放获取全文，可能不完整
                                    </span>
                                )}
                            </div>
                            {fullTextChars > 0 ? (
                                <div className="mt-1 max-h-[38vh] overflow-y-auto whitespace-pre-wrap break-words rounded bg-border-subtle/40 px-3 py-2 text-[12px] leading-relaxed text-foreground">
                                    {fullTextText}
                                </div>
                            ) : (
                                <p className="mt-0.5 text-[11px] leading-relaxed text-secondary">
                                    暂无全文：可点击下方「抓取全文」从开放获取来源抓取并解析；抓不到时可在文献行「更多 → 补全摘要」自动补全，或手动补充摘要（总结将基于摘要/题录生成）。
                                </p>
                            )}
                        </div>

                        {fullTextError && (
                            <p className="break-words text-[11px] leading-relaxed text-warning">
                                {fullTextError}
                            </p>
                        )}
                        {fullTextHint && (
                            <p className="break-words text-[11px] leading-relaxed text-success">
                                {fullTextHint}
                            </p>
                        )}
                    </>
                ) : (
                    <p className="rounded-lg bg-border-subtle/40 px-3 py-2 text-[12px] text-tertiary">
                        未选择文献。
                    </p>
                )}
            </div>
        </Modal>
    );
}
