"use client";

/**
 * 引用图弹窗（plan/1.0.25 文献 P1 item 8）：按 DOI 查询 OpenAlex 的
 * 被引（citedBy）/ 参考文献（references）/ 相关工作（related）。
 *
 * 后端：GET /academic/literature/citation-graph?doi=&limit=（可选能力；
 * 服务未装配时后端 503，文献库其它功能不受影响）。
 */
import { useCallback, useEffect, useState } from "react";
import { ExternalLink, Loader2, Network, RefreshCw } from "lucide-react";
import {
    academicApi,
    isEndpointUnavailable,
    type AcademicCitationGraph,
    type AcademicLiteratureEntry,
    type AcademicSearchHit,
} from "@/lib/api";
import { Modal } from "./research-ui";

const GRAPH_LIMIT = 15;

function authorsLine(authors: string[] | undefined): string {
    if (!authors || authors.length === 0) return "作者未知";
    const shown = authors.slice(0, 4).join(", ");
    return authors.length > 4 ? `${shown} 等` : shown;
}

function doiHref(doi: string): string {
    return `https://doi.org/${doi.replace(/^https?:\/\/(dx\.)?doi\.org\//i, "")}`;
}

/** 单个分组（被引 / 参考文献 / 相关工作）。 */
function HitGroup({
    label,
    hint,
    hits,
    emptyText,
    tone,
}: {
    label: string;
    hint: string;
    hits: AcademicSearchHit[];
    emptyText: string;
    tone: string;
}) {
    return (
        <section className="rounded-lg border border-border-subtle">
            <div className="flex flex-wrap items-center justify-between gap-1 border-b border-border-subtle px-3 py-2">
                <h4 className="text-[12px] font-semibold text-foreground">
                    {label}
                    <span className="ml-1.5 text-[11px] font-normal text-tertiary">{hits.length} 条</span>
                </h4>
                <span className="text-[10px] text-tertiary">{hint}</span>
            </div>
            {hits.length === 0 ? (
                <p className="px-3 py-3 text-[11px] text-tertiary">{emptyText}</p>
            ) : (
                <ul className="divide-y divide-border-subtle">
                    {hits.map((hit, index) => (
                        <li key={`${hit.doi ?? hit.title}-${index}`} className="flex flex-col gap-0.5 px-3 py-2">
                            <div className="flex flex-wrap items-center gap-1.5">
                                <span className="min-w-0 break-words text-[12px] font-medium text-foreground">
                                    {hit.url ? (
                                        <a
                                            href={hit.url}
                                            target="_blank"
                                            rel="noopener noreferrer"
                                            className="hover:underline"
                                        >
                                            {hit.title}
                                        </a>
                                    ) : (
                                        hit.title
                                    )}
                                </span>
                                {typeof hit.citationCount === "number" && (
                                    <span className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${tone}`}>
                                        被引 {hit.citationCount}
                                    </span>
                                )}
                            </div>
                            <div className="text-[11px] text-secondary">
                                {authorsLine(hit.authors)}
                                {hit.year ? `｜${hit.year}` : ""}
                                {hit.venue ? `｜${hit.venue}` : ""}
                            </div>
                            {hit.doi && (
                                <a
                                    href={doiHref(hit.doi)}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="inline-flex w-fit items-center gap-0.5 text-[10px] text-accent hover:underline"
                                >
                                    DOI: {hit.doi}
                                    <ExternalLink className="h-2.5 w-2.5" />
                                </a>
                            )}
                        </li>
                    ))}
                </ul>
            )}
        </section>
    );
}

export function CitationGraphDialog({
    open,
    entry,
    onClose,
}: {
    open: boolean;
    /** 被查询的文献（DOI 必填；无 DOI 时按钮不展示） */
    entry: AcademicLiteratureEntry | null;
    onClose: () => void;
}) {
    const doi = entry?.doi?.trim() ?? "";
    const [graph, setGraph] = useState<AcademicCitationGraph | null>(null);
    const [loading, setLoading] = useState(false);
    const [unavailable, setUnavailable] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const load = useCallback(async () => {
        if (!doi) return;
        setLoading(true);
        setError(null);
        setUnavailable(false);
        setGraph(null);
        try {
            setGraph(await academicApi.getCitationGraph(doi, GRAPH_LIMIT));
        } catch (e) {
            if (isEndpointUnavailable(e)) setUnavailable(true);
            else setError(e instanceof Error ? e.message : "加载引用图失败");
        } finally {
            setLoading(false);
        }
    }, [doi]);

    useEffect(() => {
        if (!open || !doi) {
            /* eslint-disable-next-line react-hooks/set-state-in-effect -- 关闭弹窗时清空旧查询结果 */
            setGraph(null);
            setError(null);
            setUnavailable(false);
            return;
        }
        void load();
    }, [open, doi, load]);

    return (
        <Modal
            open={open}
            title="引用图（OpenAlex）"
            icon={Network}
            onClose={onClose}
            width="max-w-[760px]"
        >
            <div className="space-y-3">
                <div className="rounded-lg bg-border-subtle/40 px-3 py-2">
                    <p className="text-[12px] font-medium text-foreground">
                        {entry ? `《${entry.title}》` : "未选择文献"}
                    </p>
                    <p className="mt-0.5 break-all text-[11px] text-tertiary">
                        {doi ? `DOI: ${doi}` : "该文献没有 DOI，无法查询引用图"}
                    </p>
                </div>

                {unavailable ? (
                    <div className="rounded-lg border border-border-subtle px-3 py-2.5 text-[12px] text-secondary">
                        引用图服务未启用（后端可选能力：未配置 OpenAlex 引用图接口时不可用）。
                        可稍后重试，或直接用 DOI 打开出版社页面查看引用关系。
                    </div>
                ) : loading ? (
                    <div className="flex items-center justify-center gap-2 py-8 text-[12px] text-secondary">
                        <Loader2 className="h-4 w-4 animate-spin" />
                        正在查询引用图…
                    </div>
                ) : error ? (
                    <div className="space-y-2">
                        <div className="rounded-lg border border-danger/40 bg-danger/5 px-3 py-2 text-[12px] text-danger">
                            {error}
                        </div>
                        <button
                            type="button"
                            onClick={() => void load()}
                            className="inline-flex items-center gap-1 rounded-full border border-border px-3 py-1 text-[11px] font-medium text-secondary transition-colors hover:bg-border-subtle hover:text-foreground"
                        >
                            <RefreshCw className="h-3 w-3" />
                            重试
                        </button>
                    </div>
                ) : graph ? (
                    <div className="space-y-2.5">
                        <HitGroup
                            label="被引"
                            hint="引用了本文的后续工作"
                            hits={graph.citedBy}
                            emptyText="OpenAlex 暂无被引记录（或该文献尚未被收录）。"
                            tone="bg-success/10 text-success"
                        />
                        <HitGroup
                            label="参考文献"
                            hint="本文引用过的工作"
                            hits={graph.references}
                            emptyText="OpenAlex 暂无参考文献记录。"
                            tone="bg-accent-soft text-accent"
                        />
                        <HitGroup
                            label="相关工作"
                            hint="OpenAlex 相关推荐"
                            hits={graph.related}
                            emptyText="OpenAlex 暂无相关工作推荐。"
                            tone="bg-border-subtle text-secondary"
                        />
                        <p className="text-[10px] text-tertiary">
                            数据来源 OpenAlex；引用关系仅供参考，正式引用前请核对原文。
                        </p>
                    </div>
                ) : null}
            </div>
        </Modal>
    );
}
