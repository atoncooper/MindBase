"use client";

/**
 * 「全部文献」全局文献库面板（plan/1.0.25 文献 P1 item 12）：跨项目复用、
 * 搜索/列表/来源项目、导出 BibTeX/RIS/CSL、粘贴导入（选目标项目）、复制到当前项目。
 *
 * 后端（未部署时 404/405 → 只提示「未启用」，不影响项目文献库）：
 * - GET  /academic/library?q=&projectId=&limit=&offset=
 * - GET  /academic/library/export?format=bibtex|ris|csl
 * - POST /academic/library/import   { format, text, projectId? }
 * - POST /academic/library/copy     { projectId, entryId | citeKey | doi }
 *
 * 展开时才发请求，避免文献库 Tab 首屏为一个可选能力多打一次可能 404 的请求。
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import {
    Check,
    ChevronDown,
    ChevronUp,
    Copy,
    Download,
    ExternalLink,
    FileText,
    Import,
    Library,
    Loader2,
    RefreshCw,
    Search,
} from "lucide-react";
import {
    academicApi,
    isEndpointUnavailable,
    type AcademicGlobalLibraryEntry,
    type AcademicGlobalLibraryExportFormat,
    type AcademicGlobalLibraryImportFormat,
} from "@/lib/api";
import { ErrorBanner, Modal } from "./research-ui";

const PAGE_SIZE = 20;

const EXPORT_OPTIONS: Array<{ value: AcademicGlobalLibraryExportFormat; label: string; ext: string }> = [
    { value: "bibtex", label: "BibTeX", ext: "bib" },
    { value: "ris", label: "RIS", ext: "ris" },
    { value: "csl", label: "CSL JSON", ext: "json" },
];

const IMPORT_FORMATS: Array<{ value: AcademicGlobalLibraryImportFormat; label: string; hint: string }> = [
    { value: "bibtex", label: "BibTeX", hint: "@article{key, title=..., author=..., year=...}" },
    { value: "ris", label: "RIS", hint: "TY  - JOUR / TI  - ... / AU  - ... / ER  -" },
    { value: "csl", label: "CSL JSON", hint: "[{ \"type\": \"article-journal\", \"title\": ... }]" },
];

function authorsLine(authors: string[]): string {
    if (authors.length === 0) return "作者未知";
    const shown = authors.slice(0, 5).join(", ");
    return authors.length > 5 ? `${shown} 等` : shown;
}

function saveBlob(blob: Blob, filename: string) {
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
}

export function GlobalLibraryPanel({
    projectId,
    onNotice,
    onChanged,
    defaultExpanded = false,
}: {
    projectId: string;
    onNotice: (message: string) => void;
    /** 复制到当前项目后刷新项目库与摘要计数 */
    onChanged: () => Promise<void>;
    /** 作为独立子 Tab 展示时默认展开（内嵌折叠面板时保持 false）。 */
    defaultExpanded?: boolean;
}) {
    const [expanded, setExpanded] = useState(defaultExpanded);
    const [entries, setEntries] = useState<AcademicGlobalLibraryEntry[]>([]);
    const [total, setTotal] = useState(0);
    const [offset, setOffset] = useState(0);
    const [query, setQuery] = useState("");
    const [appliedQuery, setAppliedQuery] = useState("");
    const [filterProjectId, setFilterProjectId] = useState("");
    const [projects, setProjects] = useState<Array<{ id: string; title: string }>>([]);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [unavailable, setUnavailable] = useState(false);
    const [busy, setBusy] = useState<string | null>(null);

    // 粘贴导入弹窗
    const [importOpen, setImportOpen] = useState(false);
    const [importFormat, setImportFormat] = useState<AcademicGlobalLibraryImportFormat>("bibtex");
    const [importText, setImportText] = useState("");
    const [importProjectId, setImportProjectId] = useState(projectId);
    const [importing, setImporting] = useState(false);
    const [importError, setImportError] = useState<string | null>(null);

    /** 目标/来源项目下拉：项目列表 + 当前项目兜底。 */
    const projectOptions = useMemo(() => {
        const list = [...projects];
        if (!list.some((item) => item.id === projectId)) {
            list.unshift({ id: projectId, title: "当前项目" });
        }
        return list;
    }, [projects, projectId]);

    const load = useCallback(
        async (targetOffset: number, keyword: string) => {
            setLoading(true);
            setError(null);
            try {
                const page = await academicApi.listGlobalLibrary({
                    q: keyword.trim() || undefined,
                    projectId: filterProjectId || undefined,
                    limit: PAGE_SIZE,
                    offset: targetOffset,
                });
                setEntries(page.entries);
                setTotal(page.total);
                setUnavailable(false);
            } catch (e) {
                if (isEndpointUnavailable(e)) setUnavailable(true);
                else setError(e instanceof Error ? e.message : "加载全局文献库失败");
            } finally {
                setLoading(false);
            }
        },
        [filterProjectId],
    );

    useEffect(() => {
        if (!expanded) return;
        // eslint-disable-next-line react-hooks/set-state-in-effect -- 展开/搜索/切换来源后按新条件重新加载
        setOffset(0);
        void load(0, appliedQuery);
    }, [expanded, load, appliedQuery]);

    // 项目下拉（过滤来源 + 导入目标）；加载失败时只保留当前项目，不报错。
    useEffect(() => {
        if (!expanded) return;
        let cancelled = false;
        void academicApi
            .listProjects()
            .then((result) => {
                if (!cancelled) {
                    setProjects(result.projects.map((item) => ({ id: item.id, title: item.title })));
                }
            })
            .catch(() => {
                // 可选：项目列表不可用时仍可用当前项目
            });
        return () => {
            cancelled = true;
        };
    }, [expanded]);

    // 项目切换时清空面板状态（避免跨项目串数据）。
    useEffect(() => {
        /* eslint-disable react-hooks/set-state-in-effect -- 切换到另一个项目时重置全局库查询状态 */
        setEntries([]);
        setTotal(0);
        setOffset(0);
        setQuery("");
        setAppliedQuery("");
        setFilterProjectId("");
        setError(null);
        setUnavailable(false);
        setExpanded(defaultExpanded);
        setImportOpen(false);
        setImportProjectId(projectId);
        /* eslint-enable react-hooks/set-state-in-effect */
    }, [projectId, defaultExpanded]);

    function submitSearch() {
        setAppliedQuery(query);
    }

    async function exportLibrary(format: AcademicGlobalLibraryExportFormat, ext: string) {
        setBusy(`export-${format}`);
        setError(null);
        try {
            const blob = await academicApi.downloadGlobalLibrary(format);
            saveBlob(blob, `global-library.${ext}`);
            onNotice(`已导出全局文献库（${format.toUpperCase()}）`);
        } catch (e) {
            if (isEndpointUnavailable(e)) setUnavailable(true);
            else setError(e instanceof Error ? e.message : "导出全局文献库失败");
        } finally {
            setBusy(null);
        }
    }

    async function copyToProject(entry: AcademicGlobalLibraryEntry) {
        setBusy(`copy-${entry.id || entry.citeKey}`);
        setError(null);
        try {
            const result = await academicApi.copyGlobalLibraryEntry({
                projectId,
                ...(entry.id ? { entryId: entry.id } : {}),
                ...(entry.citeKey ? { citeKey: entry.citeKey } : {}),
                ...(entry.doi ? { doi: entry.doi } : {}),
            });
            const saved = result.entry ?? entry;
            onNotice(
                result.duplicate
                    ? `当前项目已有该文献：[${saved.citeKey ?? entry.citeKey}]《${saved.title ?? entry.title}》，未重复复制。`
                    : `已复制到当前项目：[${saved.citeKey ?? entry.citeKey}]《${saved.title ?? entry.title}》（未核验）。`,
            );
            await onChanged();
        } catch (e) {
            if (isEndpointUnavailable(e)) {
                setUnavailable(true);
            } else {
                setError(e instanceof Error ? e.message : "复制到当前项目失败");
            }
        } finally {
            setBusy(null);
        }
    }

    function openImport() {
        setImportProjectId(projectId);
        setImportError(null);
        setImportOpen(true);
    }

    async function submitImport() {
        const text = importText.trim();
        if (!text) {
            setImportError("请粘贴 BibTeX / RIS / CSL JSON 文本");
            return;
        }
        setImporting(true);
        setImportError(null);
        try {
            const result = await academicApi.importGlobalLibrary({
                format: importFormat,
                text,
                projectId: importProjectId || projectId,
            });
            const skipped =
                typeof result.skipped === "number" ? `，跳过重复 ${result.skipped} 条` : "";
            onNotice(
                `粘贴导入完成：新增 ${result.imported} 条${skipped}${result.message ? `（${result.message}）` : ""}`,
            );
            setImportText("");
            setImportOpen(false);
            await load(0, appliedQuery);
            await onChanged();
        } catch (e) {
            if (isEndpointUnavailable(e)) {
                setImportError("全局文献库后端未启用（导入端点未部署）。");
            } else {
                setImportError(e instanceof Error ? e.message : "粘贴导入失败");
            }
        } finally {
            setImporting(false);
        }
    }

    const pageIndex = Math.floor(offset / PAGE_SIZE) + 1;
    const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE));

    return (
        <section className="rounded-xl border border-border-subtle bg-surface">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-subtle px-4 py-3">
                <button
                    type="button"
                    onClick={() => setExpanded((open) => !open)}
                    aria-expanded={expanded}
                    className="flex min-w-0 items-center gap-1.5 text-left text-[13px] font-semibold text-foreground"
                >
                    <Library className="h-3.5 w-3.5 shrink-0" />
                    <span className="truncate">全部文献</span>
                    <span className="text-[11px] font-normal text-tertiary">
                        跨项目复用 · 导入/导出
                    </span>
                    {expanded ? (
                        <ChevronUp className="h-3.5 w-3.5 shrink-0 text-tertiary" />
                    ) : (
                        <ChevronDown className="h-3.5 w-3.5 shrink-0 text-tertiary" />
                    )}
                </button>
                <div className="flex items-center gap-1.5">
                    {expanded && !unavailable && !loading && (
                        <span className="text-[11px] text-tertiary">共 {total} 篇</span>
                    )}
                    {!expanded && (
                        <span className="text-[11px] text-tertiary">点击展开全部文献库</span>
                    )}
                </div>
            </div>

            {expanded && (
                <div className="space-y-3 px-4 py-3">
                    {unavailable ? (
                        <p className="rounded-lg bg-border-subtle/40 px-3 py-2 text-[11px] text-tertiary">
                            全局文献库后端未启用（GET /academic/library 未部署）。项目文献库不受影响；
                            该能力上线后可在此跨项目检索、导出与粘贴导入。
                        </p>
                    ) : (
                        <>
                            {error && (
                                <ErrorBanner
                                    message={error}
                                    onRetry={() => void load(offset, appliedQuery)}
                                />
                            )}

                            {/* 搜索 / 过滤 / 操作 */}
                            <form
                                onSubmit={(e) => {
                                    e.preventDefault();
                                    submitSearch();
                                }}
                                className="flex flex-col gap-2 lg:flex-row lg:items-center"
                            >
                                <div className="relative min-w-0 flex-1">
                                    <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-tertiary" />
                                    <input
                                        value={query}
                                        onChange={(e) => setQuery(e.target.value)}
                                        placeholder="在全部项目文献中搜索标题/作者/DOI…"
                                        className="field h-9 w-full py-0 pl-8 text-[12px]"
                                    />
                                </div>
                                <select
                                    value={filterProjectId}
                                    onChange={(e) => setFilterProjectId(e.target.value)}
                                    aria-label="按来源项目过滤"
                                    className="field h-9 w-full shrink-0 py-0 text-[12px] lg:w-[190px]"
                                >
                                    <option value="">全部来源项目</option>
                                    {projectOptions.map((item) => (
                                        <option key={item.id} value={item.id}>
                                            {item.title}
                                        </option>
                                    ))}
                                </select>
                                <div className="flex shrink-0 items-center gap-1.5">
                                    <button
                                        type="submit"
                                        disabled={loading}
                                        className="inline-flex h-9 items-center gap-1 whitespace-nowrap rounded-full bg-foreground px-3.5 text-[12px] font-medium text-surface transition-opacity hover:opacity-90 disabled:opacity-40"
                                    >
                                        {loading ? (
                                            <Loader2 className="h-3 w-3 animate-spin" />
                                        ) : (
                                            <Search className="h-3 w-3" />
                                        )}
                                        搜索
                                    </button>
                                    <button
                                        type="button"
                                        onClick={() => void load(offset, appliedQuery)}
                                        disabled={loading}
                                        aria-label="刷新全局文献库"
                                        className="grid h-9 w-9 place-items-center rounded-full border border-border text-secondary transition-colors hover:bg-border-subtle hover:text-foreground disabled:opacity-40"
                                    >
                                        <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
                                    </button>
                                </div>
                            </form>

                            <div className="flex flex-wrap items-center gap-1.5">
                                <span className="text-[11px] text-tertiary">导出：</span>
                                {EXPORT_OPTIONS.map((option) => (
                                    <button
                                        key={option.value}
                                        type="button"
                                        onClick={() => void exportLibrary(option.value, option.ext)}
                                        disabled={busy !== null}
                                        className="inline-flex items-center gap-1 rounded-full border border-border px-2.5 py-0.5 text-[11px] font-medium text-secondary transition-colors hover:bg-border-subtle hover:text-foreground disabled:opacity-40"
                                    >
                                        {busy === `export-${option.value}` ? (
                                            <Loader2 className="h-3 w-3 animate-spin" />
                                        ) : (
                                            <Download className="h-3 w-3" />
                                        )}
                                        {option.label}
                                    </button>
                                ))}
                                <span className="mx-1 h-4 w-px bg-border" />
                                <button
                                    type="button"
                                    onClick={openImport}
                                    className="inline-flex items-center gap-1 rounded-full border border-border px-2.5 py-0.5 text-[11px] font-medium text-foreground transition-colors hover:bg-border-subtle"
                                >
                                    <Import className="h-3 w-3" />
                                    粘贴导入
                                </button>
                            </div>

                            {loading && entries.length === 0 ? (
                                <div className="flex items-center justify-center gap-2 py-8 text-[12px] text-secondary">
                                    <Loader2 className="h-4 w-4 animate-spin" />
                                    加载全局文献库…
                                </div>
                            ) : entries.length === 0 ? (
                                <p className="py-8 text-center text-[12px] text-secondary">
                                    {appliedQuery.trim()
                                        ? `没有匹配「${appliedQuery.trim()}」的文献（跨全部项目）。`
                                        : "全局文献库暂无文献：可先在项目文献库入库，或使用「粘贴导入」。"}
                                </p>
                            ) : (
                                <ul className="divide-y divide-border-subtle rounded-lg border border-border-subtle">
                                    {entries.map((entry, index) => (
                                        <li
                                            key={`${entry.id || entry.citeKey}-${index}`}
                                            className="flex flex-col gap-1.5 px-3 py-2.5 sm:flex-row sm:items-start"
                                        >
                                            <div className="min-w-0 flex-1">
                                                <div className="flex flex-wrap items-center gap-1.5">
                                                    {entry.citeKey && (
                                                        <span className="rounded bg-border-subtle px-1.5 py-0.5 font-mono text-[10px] text-secondary">
                                                            {entry.citeKey}
                                                        </span>
                                                    )}
                                                    <span className="text-[13px] font-medium text-foreground">
                                                        《{entry.title || "未命名文献"}》
                                                    </span>
                                                    {entry.verified && (
                                                        <span className="inline-flex items-center gap-0.5 rounded bg-success/10 px-1.5 py-0.5 text-[10px] font-medium text-success">
                                                            <Check className="h-2.5 w-2.5" />
                                                            已核验
                                                        </span>
                                                    )}
                                                </div>
                                                <div className="mt-0.5 text-[11px] text-secondary">
                                                    {authorsLine(entry.authors)}
                                                    {entry.year ? `｜${entry.year}` : ""}
                                                    {entry.venue ? `｜${entry.venue}` : ""}
                                                    {entry.doi ? `｜DOI: ${entry.doi}` : ""}
                                                </div>
                                                <div className="mt-1 flex flex-wrap items-center gap-1.5">
                                                    <span className="inline-flex items-center gap-0.5 rounded bg-border-subtle/60 px-1.5 py-0.5 text-[10px] text-tertiary">
                                                        <FileText className="h-2.5 w-2.5" />
                                                        来源：
                                                        {entry.projectTitle ||
                                                            (entry.projectId === projectId
                                                                ? "当前项目"
                                                                : entry.projectId || "未知项目")}
                                                    </span>
                                                    {entry.url && (
                                                        <a
                                                            href={entry.url}
                                                            target="_blank"
                                                            rel="noopener noreferrer"
                                                            className="inline-flex items-center gap-0.5 text-[10px] text-accent hover:underline"
                                                        >
                                                            链接
                                                            <ExternalLink className="h-2.5 w-2.5" />
                                                        </a>
                                                    )}
                                                </div>
                                            </div>
                                            <button
                                                type="button"
                                                onClick={() => void copyToProject(entry)}
                                                disabled={busy !== null}
                                                className="inline-flex shrink-0 items-center gap-1 self-start rounded-full border border-border px-3 py-1 text-[11px] font-medium text-foreground transition-colors hover:bg-border-subtle disabled:opacity-40"
                                                title="复制该文献到当前项目（后端去重）"
                                            >
                                                {busy === `copy-${entry.id || entry.citeKey}` ? (
                                                    <Loader2 className="h-3 w-3 animate-spin" />
                                                ) : (
                                                    <Copy className="h-3 w-3" />
                                                )}
                                                复制到当前项目
                                            </button>
                                        </li>
                                    ))}
                                </ul>
                            )}

                            {total > PAGE_SIZE && (
                                <div className="flex items-center justify-between text-[11px] text-secondary">
                                    <span>
                                        第 {pageIndex} / {pageCount} 页
                                    </span>
                                    <div className="flex items-center gap-1">
                                        <button
                                            type="button"
                                            onClick={() => {
                                                const next = Math.max(0, offset - PAGE_SIZE);
                                                setOffset(next);
                                                void load(next, appliedQuery);
                                            }}
                                            disabled={offset === 0 || loading}
                                            className="rounded-full border border-border px-2.5 py-0.5 transition-colors hover:bg-border-subtle disabled:opacity-40"
                                        >
                                            上一页
                                        </button>
                                        <button
                                            type="button"
                                            onClick={() => {
                                                const next = offset + PAGE_SIZE;
                                                setOffset(next);
                                                void load(next, appliedQuery);
                                            }}
                                            disabled={offset + PAGE_SIZE >= total || loading}
                                            className="rounded-full border border-border px-2.5 py-0.5 transition-colors hover:bg-border-subtle disabled:opacity-40"
                                        >
                                            下一页
                                        </button>
                                    </div>
                                </div>
                            )}
                        </>
                    )}
                </div>
            )}

            <Modal
                open={importOpen}
                title="粘贴导入文献"
                icon={Import}
                onClose={() => {
                    if (importing) return;
                    setImportOpen(false);
                }}
                width="max-w-[620px]"
            >
                <div className="space-y-3">
                    <p className="text-[12px] text-secondary">
                        粘贴 BibTeX / RIS / CSL JSON 文本：会先写入全局文献库（去重），并复制到所选目标项目。
                    </p>
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                        <label className="text-[11px] text-secondary">
                            导入格式
                            <select
                                value={importFormat}
                                onChange={(e) =>
                                    setImportFormat(e.target.value as AcademicGlobalLibraryImportFormat)
                                }
                                disabled={importing}
                                className="field mt-1 h-9 w-full py-0 text-[12px]"
                            >
                                {IMPORT_FORMATS.map((option) => (
                                    <option key={option.value} value={option.value}>
                                        {option.label}
                                    </option>
                                ))}
                            </select>
                        </label>
                        <label className="text-[11px] text-secondary">
                            目标项目
                            <select
                                value={importProjectId}
                                onChange={(e) => setImportProjectId(e.target.value)}
                                disabled={importing}
                                className="field mt-1 h-9 w-full py-0 text-[12px]"
                            >
                                {projectOptions.map((item) => (
                                    <option key={item.id} value={item.id}>
                                        {item.title}
                                    </option>
                                ))}
                            </select>
                        </label>
                    </div>
                    <label className="block text-[11px] text-secondary">
                        粘贴内容
                        <textarea
                            value={importText}
                            onChange={(e) => setImportText(e.target.value)}
                            disabled={importing}
                            rows={10}
                            className="field mt-1 w-full resize-y font-mono text-[11px]"
                            placeholder={
                                IMPORT_FORMATS.find((option) => option.value === importFormat)?.hint ??
                                "粘贴文献文本"
                            }
                        />
                    </label>
                    {importError && <ErrorBanner message={importError} />}
                    <div className="flex items-center justify-end gap-2">
                        <button
                            type="button"
                            onClick={() => setImportOpen(false)}
                            disabled={importing}
                            className="rounded-full px-3 py-1.5 text-[12px] font-medium text-secondary transition-colors hover:bg-border-subtle hover:text-foreground disabled:opacity-40"
                        >
                            取消
                        </button>
                        <button
                            type="button"
                            onClick={() => void submitImport()}
                            disabled={importing || !importText.trim()}
                            className="inline-flex items-center gap-1 rounded-full bg-foreground px-3.5 py-1.5 text-[12px] font-medium text-surface transition-opacity hover:opacity-90 disabled:opacity-40"
                        >
                            {importing ? (
                                <Loader2 className="h-3 w-3 animate-spin" />
                            ) : (
                                <Import className="h-3 w-3" />
                            )}
                            导入
                        </button>
                    </div>
                </div>
            </Modal>
        </section>
    );
}
