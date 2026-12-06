"use client";

/**
 * 保存检索式面板（plan/1.0.25 P1）：每项目可保存 query + sources，
 * 支持列表 / 重跑（写回 resultCount+lastRunAt）/ 删除。
 *
 * 后端：GET/POST /academic/projects/:id/saved-searches、
 * POST /academic/saved-searches/:id/run、DELETE /academic/saved-searches/:id。
 * 端点未就绪时只展示「后端未启用」，不阻塞文献库的其它功能。
 */
import { useCallback, useEffect, useState } from "react";
import { History, Loader2, Play, Save, Search, Trash2 } from "lucide-react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import {
    academicApi,
    isEndpointUnavailable,
    type AcademicSavedSearch,
    type AcademicSearchHit,
    type AcademicSearchSource,
} from "@/lib/api";
import { LITERATURE_SOURCE_LABELS, formatDateTime } from "./research-ui";

function sourcesLabel(sources: string[]): string {
    if (!sources || sources.length === 0) return "自动";
    return sources.map((source) => LITERATURE_SOURCE_LABELS[source] ?? source).join(" + ");
}

export function SavedSearchPanel({
    projectId,
    currentQuery,
    currentSources,
    onUseSearch,
    onHits,
    onNotice,
}: {
    projectId: string;
    /** 检索框当前内容（保存时使用） */
    currentQuery: string;
    /** 当前选中的检索源（保存时使用） */
    currentSources: AcademicSearchSource[];
    /** 点击「使用」把检索式填回检索框 */
    onUseSearch: (query: string, sources: AcademicSearchSource[]) => void;
    /** 重跑命中回填到检索结果区 */
    onHits: (hits: AcademicSearchHit[], label: string) => void;
    onNotice: (message: string) => void;
}) {
    const [searches, setSearches] = useState<AcademicSavedSearch[]>([]);
    const [loading, setLoading] = useState(true);
    const [unavailable, setUnavailable] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [busy, setBusy] = useState<string | null>(null);
    const [name, setName] = useState("");
    const [pendingDelete, setPendingDelete] = useState<AcademicSavedSearch | null>(null);

    const load = useCallback(async () => {
        setLoading(true);
        setError(null);
        try {
            const list = await academicApi.listSavedSearches(projectId);
            setSearches(list);
            setUnavailable(false);
        } catch (e) {
            if (isEndpointUnavailable(e)) {
                setUnavailable(true);
            } else {
                setError(e instanceof Error ? e.message : "加载保存检索式失败");
            }
        } finally {
            setLoading(false);
        }
    }, [projectId]);

    useEffect(() => {
        // eslint-disable-next-line react-hooks/set-state-in-effect -- 切换项目时清空列表再拉取
        setSearches([]);
        setName("");
        setError(null);
        void load();
    }, [load]);

    async function saveCurrent() {
        const query = currentQuery.trim();
        const trimmedName = name.trim() || query.slice(0, 40);
        if (!query) {
            setError("先在上方检索框输入检索式，再保存");
            return;
        }
        setBusy("save");
        setError(null);
        try {
            const created = await academicApi.createSavedSearch(projectId, {
                name: trimmedName,
                query,
                sources: currentSources,
            });
            setSearches((current) => [created, ...current]);
            setName("");
            onNotice(`已保存检索式「${created.name}」`);
        } catch (e) {
            if (isEndpointUnavailable(e)) {
                setUnavailable(true);
            } else {
                setError(e instanceof Error ? e.message : "保存检索式失败");
            }
        } finally {
            setBusy(null);
        }
    }

    async function rerun(search: AcademicSavedSearch) {
        setBusy(`run-${search.id}`);
        setError(null);
        try {
            const result = await academicApi.runSavedSearch(search.id, { limit: 10 });
            const updated = result.savedSearch ?? {
                ...search,
                resultCount: result.resultCount,
                lastRunAt: Date.now(),
            };
            setSearches((current) =>
                current.map((item) => (item.id === search.id ? updated : item)),
            );
            onHits(result.hits, search.name);
            onNotice(
                `重跑「${search.name}」：本次命中 ${result.resultCount} 条，已写回结果数`,
            );
        } catch (e) {
            if (isEndpointUnavailable(e)) {
                setUnavailable(true);
            } else {
                setError(e instanceof Error ? e.message : "重跑检索式失败");
            }
        } finally {
            setBusy(null);
        }
    }

    async function remove(search: AcademicSavedSearch) {
        setBusy(`delete-${search.id}`);
        setError(null);
        try {
            await academicApi.deleteSavedSearch(search.id);
            setSearches((current) => current.filter((item) => item.id !== search.id));
            onNotice(`已删除检索式「${search.name}」`);
        } catch (e) {
            setError(e instanceof Error ? e.message : "删除检索式失败");
        } finally {
            setPendingDelete(null);
            setBusy(null);
        }
    }

    return (
        <section className="rounded-xl border border-border-subtle bg-surface p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="flex items-center gap-1.5 text-[13px] font-semibold text-foreground">
                    <History className="h-3.5 w-3.5" />
                    保存检索式
                    <span className="text-[11px] font-normal text-tertiary">
                        {unavailable ? "" : `共 ${searches.length} 条`}
                    </span>
                </h3>
                <span className="text-[11px] text-tertiary">
                    保存 query + 检索源，可随时重跑并记录结果数
                </span>
            </div>

            {unavailable ? (
                <p className="mt-3 rounded-lg bg-border-subtle/40 px-3 py-2 text-[11px] text-tertiary">
                    保存检索式后端未启用（端点不存在或服务未部署），当前仅支持即时检索。
                </p>
            ) : loading ? (
                <div className="mt-3 flex items-center gap-1.5 text-[12px] text-secondary">
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    加载保存检索式…
                </div>
            ) : (
                <>
                    <div className="mt-3 flex flex-col gap-2 sm:flex-row sm:items-center">
                        <input
                            value={name}
                            onChange={(e) => setName(e.target.value)}
                            placeholder="检索式名称（缺省用检索词前 40 字）"
                            maxLength={120}
                            className="field h-9 min-w-0 flex-1 py-0 text-[12px]"
                        />
                        <button
                            type="button"
                            onClick={() => void saveCurrent()}
                            disabled={busy !== null || !currentQuery.trim()}
                            className="inline-flex h-9 shrink-0 items-center justify-center gap-1.5 rounded-full bg-foreground px-4 text-[12px] font-medium text-surface transition-opacity hover:opacity-90 disabled:opacity-40"
                            title={`保存当前检索：${currentQuery || "（检索框为空）"}`}
                        >
                            {busy === "save" ? (
                                <Loader2 className="h-3 w-3 animate-spin" />
                            ) : (
                                <Save className="h-3 w-3" />
                            )}
                            保存当前检索
                        </button>
                    </div>

                    {error && <p className="mt-2 text-[11px] text-danger">{error}</p>}

                    {searches.length > 0 && (
                        <ul className="mt-3 space-y-1.5">
                            {searches.map((search) => (
                                <li
                                    key={search.id}
                                    className="flex flex-col gap-1 rounded-lg border border-border-subtle px-2.5 py-2 sm:flex-row sm:items-center"
                                >
                                    <div className="min-w-0 flex-1">
                                        <div className="flex flex-wrap items-center gap-1.5">
                                            <span className="text-[12px] font-medium text-foreground">
                                                {search.name}
                                            </span>
                                            <span className="rounded bg-border-subtle px-1.5 py-0.5 text-[10px] text-secondary">
                                                {sourcesLabel(search.sources)}
                                            </span>
                                            <span className="text-[10px] text-tertiary">
                                                结果 {search.resultCount} 条
                                                {search.lastRunAt
                                                    ? ` · 上次 ${formatDateTime(search.lastRunAt)}`
                                                    : " · 未运行"}
                                            </span>
                                        </div>
                                        <p className="mt-0.5 truncate text-[11px] text-secondary">
                                            {search.query}
                                        </p>
                                    </div>
                                    <div className="flex shrink-0 items-center gap-1">
                                        <button
                                            type="button"
                                            onClick={() => onUseSearch(search.query, search.sources as AcademicSearchSource[])}
                                            className="inline-flex items-center gap-1 rounded-full border border-border px-2.5 py-1 text-[11px] font-medium text-secondary transition-colors hover:bg-border-subtle hover:text-foreground"
                                            title="把检索式填回检索框"
                                        >
                                            <Search className="h-3 w-3" />
                                            使用
                                        </button>
                                        <button
                                            type="button"
                                            onClick={() => void rerun(search)}
                                            disabled={busy !== null}
                                            className="inline-flex items-center gap-1 rounded-full border border-border px-2.5 py-1 text-[11px] font-medium text-foreground transition-colors hover:bg-border-subtle disabled:opacity-40"
                                        >
                                            {busy === `run-${search.id}` ? (
                                                <Loader2 className="h-3 w-3 animate-spin" />
                                            ) : (
                                                <Play className="h-3 w-3" />
                                            )}
                                            重跑
                                        </button>
                                        <button
                                            type="button"
                                            onClick={() => setPendingDelete(search)}
                                            disabled={busy !== null}
                                            aria-label="删除检索式"
                                            className="grid h-7 w-7 place-items-center rounded-full text-tertiary transition-colors hover:bg-danger/10 hover:text-danger disabled:opacity-40"
                                        >
                                            <Trash2 className="h-3.5 w-3.5" />
                                        </button>
                                    </div>
                                </li>
                            ))}
                        </ul>
                    )}
                </>
            )}

            <ConfirmDialog
                open={pendingDelete !== null}
                title="删除保存的检索式"
                message={pendingDelete ? `确认删除「${pendingDelete.name}」？不影响已入库文献。` : undefined}
                confirmLabel="删除"
                danger
                busy={busy !== null}
                onCancel={() => setPendingDelete(null)}
                onConfirm={() => {
                    const target = pendingDelete;
                    if (target) void remove(target);
                }}
            />
        </section>
    );
}
