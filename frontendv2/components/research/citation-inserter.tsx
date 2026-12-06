"use client";

/**
 * 正文引用插入器（plan/1.0.25 P1）：从项目文献库选择 citeKey，在编辑光标处插入 [@key]。
 *
 * 只允许引用库内文献（与后端引用渲染/校验一致）：候选来自
 * GET /academic/projects/:id/literature，插入文本形如 [@citeKey]。
 */
import { useEffect, useMemo, useState } from "react";
import { BookOpen, Loader2, Quote, Search } from "lucide-react";
import {
    academicApi,
    type AcademicLiteratureEntry,
} from "@/lib/api";
import { ErrorBanner, LoadingBlock, Modal, Pill, copyText } from "./research-ui";

export function CitationInserter({
    open,
    projectId,
    onClose,
    onInsert,
}: {
    open: boolean;
    projectId: string;
    onClose: () => void;
    /** 在正文光标处插入文本（父组件负责定位 textarea） */
    onInsert: (text: string) => void;
}) {
    const [entries, setEntries] = useState<AcademicLiteratureEntry[]>([]);
    const [total, setTotal] = useState(0);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [keyword, setKeyword] = useState("");
    const [lastInserted, setLastInserted] = useState<string | null>(null);
    const [copyHint, setCopyHint] = useState<string | null>(null);

    useEffect(() => {
        if (!open) return;
        let active = true;
        // eslint-disable-next-line react-hooks/set-state-in-effect -- 打开弹窗时重置加载态与筛选词
        setLoading(true);
        setError(null);
        setKeyword("");
        setLastInserted(null);
        void (async () => {
            try {
                const page = await academicApi.listLiterature(projectId, { limit: 100, offset: 0 });
                if (!active) return;
                setEntries(page.entries);
                setTotal(page.total);
            } catch (e) {
                if (active) setError(e instanceof Error ? e.message : "加载项目文献库失败");
            } finally {
                if (active) setLoading(false);
            }
        })();
        return () => {
            active = false;
        };
    }, [open, projectId]);

    const filtered = useMemo(() => {
        const q = keyword.trim().toLowerCase();
        if (!q) return entries;
        return entries.filter((entry) => {
            const haystack = [entry.citeKey, entry.title, entry.doi ?? "", ...(entry.authors ?? [])]
                .join(" ")
                .toLowerCase();
            return haystack.includes(q);
        });
    }, [entries, keyword]);

    function insert(entry: AcademicLiteratureEntry) {
        onInsert(`[@${entry.citeKey}]`);
        setLastInserted(entry.citeKey);
    }

    async function copyKey(entry: AcademicLiteratureEntry) {
        const ok = await copyText(entry.citeKey);
        setCopyHint(ok ? `已复制 citeKey：${entry.citeKey}` : "复制失败，请手动选择");
        window.setTimeout(() => setCopyHint(null), 2000);
    }

    return (
        <Modal
            open={open}
            title="插入正文引用"
            icon={Quote}
            onClose={onClose}
            width="max-w-[720px]"
            footer={
                <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] text-tertiary">
                        插入格式：[@citeKey]；导出时按项目 citationStyle 渲染为编号/作者年。
                        {lastInserted ? ` 已插入 [@${lastInserted}]。` : ""}
                    </span>
                    <button
                        type="button"
                        onClick={onClose}
                        className="rounded-full bg-foreground px-3 py-1.5 text-[12px] font-medium text-surface transition-opacity hover:opacity-90"
                    >
                        完成
                    </button>
                </div>
            }
        >
            <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="text-[12px] text-secondary">
                        项目文献库共 {total} 篇，引用只能来自库内条目。
                    </p>
                    <div className="relative min-w-[200px] flex-1 sm:max-w-[280px]">
                        <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-tertiary" />
                        <input
                            value={keyword}
                            onChange={(e) => setKeyword(e.target.value)}
                            placeholder="筛选 citeKey / 标题 / 作者"
                            className="field h-9 w-full py-0 pl-8 text-[12px]"
                        />
                    </div>
                </div>

                {error && <ErrorBanner message={error} />}
                {copyHint && <p className="text-[11px] text-success">{copyHint}</p>}

                {loading ? (
                    <LoadingBlock label="加载文献库…" />
                ) : entries.length === 0 ? (
                    <div className="flex flex-col items-center gap-2 py-8 text-center">
                        <BookOpen className="h-6 w-6 text-tertiary" />
                        <p className="text-[12px] text-secondary">
                            项目文献库为空。先在「文献库」Tab 检索/添加文献，或让 agent 导入 BibTeX。
                        </p>
                    </div>
                ) : (
                    <ul className="max-h-[46vh] space-y-1.5 overflow-y-auto pr-1">
                        {filtered.length === 0 ? (
                            <li className="py-6 text-center text-[12px] text-tertiary">
                                没有匹配的文献
                            </li>
                        ) : (
                            filtered.map((entry) => (
                                <li
                                    key={entry.id}
                                    className="flex flex-col gap-1 rounded-lg border border-border-subtle px-2.5 py-2 sm:flex-row sm:items-center"
                                >
                                    <div className="min-w-0 flex-1">
                                        <div className="flex flex-wrap items-center gap-1.5">
                                            <span className="rounded bg-border-subtle px-1.5 py-0.5 font-mono text-[10px] text-secondary">
                                                {entry.citeKey}
                                            </span>
                                            <span className="text-[12px] font-medium text-foreground">
                                                《{entry.title}》
                                            </span>
                                            {entry.verified ? (
                                                <Pill className="bg-success/10 text-success">已核验</Pill>
                                            ) : (
                                                <Pill className="bg-warning/10 text-warning">未核验</Pill>
                                            )}
                                        </div>
                                        <p className="mt-0.5 truncate text-[11px] text-secondary">
                                            {entry.authors.slice(0, 4).join(", ") || "作者未知"}
                                            {entry.year ? `｜${entry.year}` : ""}
                                            {entry.venue ? `｜${entry.venue}` : ""}
                                        </p>
                                    </div>
                                    <div className="flex shrink-0 items-center gap-1">
                                        <button
                                            type="button"
                                            onClick={() => void copyKey(entry)}
                                            className="rounded-full border border-border px-2.5 py-1 text-[11px] font-medium text-secondary transition-colors hover:bg-border-subtle hover:text-foreground"
                                        >
                                            复制 key
                                        </button>
                                        <button
                                            type="button"
                                            onClick={() => insert(entry)}
                                            className="inline-flex items-center gap-1 rounded-full bg-accent px-3 py-1 text-[11px] font-medium text-white transition-opacity hover:opacity-90"
                                        >
                                            <Quote className="h-3 w-3" />
                                            插入 [@key]
                                        </button>
                                    </div>
                                </li>
                            ))
                        )}
                    </ul>
                )}
                {loading && entries.length > 0 && (
                    <p className="flex items-center gap-1 text-[11px] text-tertiary">
                        <Loader2 className="h-3 w-3 animate-spin" /> 加载中…
                    </p>
                )}
            </div>
        </Modal>
    );
}
