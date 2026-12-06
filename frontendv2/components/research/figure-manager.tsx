"use client";

/**
 * 图表管理器（plan/1.0.25 P1）：为当前稿件维护 figure/table 实体，
 * 正文插入 [[fig:key]] / [[table:key]] 交叉引用；导出/渲染时后端替换为「图 1」/「表 1」。
 *
 * 后端：GET/POST /academic/documents/:id/figures、GET/POST /academic/projects/:id/figures、
 * PATCH/DELETE /academic/figures/:figId（字段同 repository/research-artifacts.ts）。
 */
import { useCallback, useEffect, useState } from "react";
import { BarChart3, Image as ImageIcon, Loader2, Plus, RefreshCw, Table2, Trash2 } from "lucide-react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import {
    academicApi,
    isEndpointUnavailable,
    type AcademicEvidencePage,
    type AcademicFigure,
    type AcademicFigureKind,
    type AcademicRun,
} from "@/lib/api";
import { ErrorBanner } from "./research-ui";

const KIND_LABELS: Record<AcademicFigureKind, string> = { figure: "图", table: "表" };

function referenceFor(figure: AcademicFigure): string {
    return figure.kind === "table" ? `[[table:${figure.key}]]` : `[[fig:${figure.key}]]`;
}

export function FigureManager({
    projectId,
    documentId,
    onInsert,
    onNotice,
}: {
    projectId: string;
    /** 当前写作文档；为 null 时只管理项目级图表 */
    documentId: string | null;
    onInsert: (text: string) => void;
    onNotice: (message: string) => void;
}) {
    const [figures, setFigures] = useState<AcademicFigure[]>([]);
    const [runs, setRuns] = useState<AcademicRun[]>([]);
    const [loading, setLoading] = useState(true);
    const [unavailable, setUnavailable] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [busy, setBusy] = useState<string | null>(null);
    const [createOpen, setCreateOpen] = useState(false);
    const [kind, setKind] = useState<AcademicFigureKind>("figure");
    const [key, setKey] = useState("");
    const [title, setTitle] = useState("");
    const [caption, setCaption] = useState("");
    const [snippet, setSnippet] = useState("");
    const [runId, setRunId] = useState("");
    const [pendingDelete, setPendingDelete] = useState<AcademicFigure | null>(null);

    const load = useCallback(async () => {
        setLoading(true);
        setError(null);
        try {
            const list = documentId
                ? await academicApi.listDocumentFigures(documentId)
                : await academicApi.listProjectFigures(projectId);
            setFigures(list);
            setUnavailable(false);
        } catch (e) {
            if (isEndpointUnavailable(e)) {
                setUnavailable(true);
            } else {
                setError(e instanceof Error ? e.message : "加载图表失败");
            }
        } finally {
            setLoading(false);
        }
    }, [projectId, documentId]);

    useEffect(() => {
        // eslint-disable-next-line react-hooks/set-state-in-effect -- 切换文档/项目时重置图表列表
        setFigures([]);
        setCreateOpen(false);
        setPendingDelete(null);
        void load();
    }, [load]);

    useEffect(() => {
        let active = true;
        void (async () => {
            try {
                const page: AcademicEvidencePage = await academicApi.evidence(projectId, { limit: 50 });
                if (active) setRuns(page.runs);
            } catch {
                // 实验证据未启用时只是不能关联运行，不影响图表管理
                if (active) setRuns([]);
            }
        })();
        return () => {
            active = false;
        };
    }, [projectId]);

    async function create() {
        const trimmedKey = key.trim();
        const trimmedTitle = title.trim();
        if (!trimmedKey || !trimmedTitle) {
            setError("图表 key 与标题必填");
            return;
        }
        if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/.test(trimmedKey)) {
            setError("key 只能包含字母、数字、_ . : -，且以字母或数字开头（最多 64 字符）");
            return;
        }
        setBusy("create");
        setError(null);
        try {
            const input = {
                kind,
                key: trimmedKey,
                title: trimmedTitle,
                ...(caption.trim() ? { caption: caption.trim() } : {}),
                ...(runId || snippet.trim()
                    ? {
                          source: {
                              ...(runId ? { runId } : {}),
                              ...(snippet.trim() ? { snippet: snippet.trim() } : {}),
                          },
                      }
                    : {}),
            };
            const created = documentId
                ? await academicApi.createFigure(documentId, input)
                : await academicApi.createProjectFigure(projectId, input);
            setFigures((current) => [created, ...current]);
            setKey("");
            setTitle("");
            setCaption("");
            setSnippet("");
            setRunId("");
            setCreateOpen(false);
            onNotice(`已新建${KIND_LABELS[created.kind]}：${created.label ?? created.title}`);
        } catch (e) {
            if (isEndpointUnavailable(e)) {
                setUnavailable(true);
            } else {
                setError(e instanceof Error ? e.message : "新建图表失败");
            }
        } finally {
            setBusy(null);
        }
    }

    async function remove(figure: AcademicFigure) {
        setBusy(`delete-${figure.id}`);
        setError(null);
        try {
            await academicApi.deleteFigure(figure.id);
            setFigures((current) => current.filter((item) => item.id !== figure.id));
            onNotice(`已删除${KIND_LABELS[figure.kind]}：${figure.label ?? figure.title}`);
        } catch (e) {
            setError(e instanceof Error ? e.message : "删除图表失败");
        } finally {
            setPendingDelete(null);
            setBusy(null);
        }
    }

    return (
        <section className="rounded-xl border border-border-subtle bg-surface p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="flex items-center gap-1.5 text-[13px] font-semibold text-foreground">
                    <BarChart3 className="h-3.5 w-3.5" />
                    图表管理器
                    {!unavailable && (
                        <span className="text-[11px] font-normal text-tertiary">
                            共 {figures.length} 个{figures.length > 0 ? `（${documentId ? "当前稿件" : "项目级"}）` : ""}
                        </span>
                    )}
                </h3>
                <div className="flex items-center gap-1.5">
                    <button
                        type="button"
                        onClick={() => setCreateOpen((open) => !open)}
                        disabled={unavailable}
                        className="inline-flex items-center gap-1 rounded-full border border-border px-3 py-1 text-[11px] font-medium text-foreground transition-colors hover:bg-border-subtle disabled:opacity-40"
                    >
                        <Plus className="h-3 w-3" />
                        新建图表
                    </button>
                    <button
                        type="button"
                        onClick={() => void load()}
                        disabled={loading}
                        className="grid h-7 w-7 place-items-center rounded-full border border-border text-secondary transition-colors hover:bg-border-subtle disabled:opacity-40"
                        aria-label="刷新图表"
                    >
                        <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
                    </button>
                </div>
            </div>

            {unavailable ? (
                <p className="mt-3 rounded-lg bg-border-subtle/40 px-3 py-2 text-[11px] text-tertiary">
                    图表后端未启用（端点不存在或服务未部署），暂不能创建 figure/table。
                </p>
            ) : (
                <>
                    {error && (
                        <div className="mt-2">
                            <ErrorBanner message={error} onRetry={() => void load()} />
                        </div>
                    )}

                    {createOpen && (
                        <div className="mt-3 space-y-2 rounded-lg border border-border-subtle bg-border-subtle/20 p-3">
                            <div className="grid grid-cols-1 gap-2 sm:grid-cols-[110px_150px_minmax(0,1fr)]">
                                <label className="text-[11px] text-secondary">
                                    类型
                                    <select
                                        value={kind}
                                        onChange={(e) => setKind(e.target.value as AcademicFigureKind)}
                                        className="field mt-1 h-8 w-full py-0 text-[12px]"
                                    >
                                        <option value="figure">图（figure）</option>
                                        <option value="table">表（table）</option>
                                    </select>
                                </label>
                                <label className="text-[11px] text-secondary">
                                    key <span className="text-danger">*</span>
                                    <input
                                        value={key}
                                        onChange={(e) => setKey(e.target.value)}
                                        placeholder="fig-main"
                                        maxLength={48}
                                        className="field mt-1 h-8 w-full py-0 font-mono text-[12px]"
                                    />
                                </label>
                                <label className="text-[11px] text-secondary">
                                    标题 <span className="text-danger">*</span>
                                    <input
                                        value={title}
                                        onChange={(e) => setTitle(e.target.value)}
                                        placeholder="主结果对比图"
                                        maxLength={300}
                                        className="field mt-1 h-8 w-full py-0 text-[12px]"
                                    />
                                </label>
                            </div>
                            <label className="block text-[11px] text-secondary">
                                图注 / 表注
                                <textarea
                                    value={caption}
                                    onChange={(e) => setCaption(e.target.value)}
                                    rows={2}
                                    maxLength={1000}
                                    placeholder="图注会随图表一起导出"
                                    className="field mt-1 w-full resize-y py-1.5 text-[12px]"
                                />
                            </label>
                            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                                <label className="text-[11px] text-secondary">
                                    数据来源（实验运行，可选）
                                    <select
                                        value={runId}
                                        onChange={(e) => setRunId(e.target.value)}
                                        className="field mt-1 h-8 w-full py-0 text-[12px]"
                                    >
                                        <option value="">不关联运行</option>
                                        {runs.map((run) => (
                                            <option key={run.id} value={run.id}>
                                                {run.name}（{run.status}）
                                            </option>
                                        ))}
                                    </select>
                                    {runs.length === 0 && (
                                        <span className="mt-0.5 block text-[10px] text-tertiary">
                                            暂无实验运行记录（或证据后端未启用）
                                        </span>
                                    )}
                                </label>
                                <label className="text-[11px] text-secondary">
                                    Markdown/LaTeX 片段（可选）
                                    <input
                                        value={snippet}
                                        onChange={(e) => setSnippet(e.target.value)}
                                        placeholder="如 \\begin{tabular}…"
                                        className="field mt-1 h-8 w-full py-0 font-mono text-[12px]"
                                    />
                                </label>
                            </div>
                            <div className="flex items-center justify-between">
                                <span className="text-[10px] text-tertiary">
                                    {documentId
                                        ? "创建后归属当前稿件；正文用 " + (kind === "table" ? "[[table:key]]" : "[[fig:key]]") + " 引用"
                                        : "当前未选择稿件，将创建项目级图表；选中稿件后可再关联"}
                                </span>
                                <button
                                    type="button"
                                    onClick={() => void create()}
                                    disabled={busy !== null}
                                    className="inline-flex items-center gap-1 rounded-full bg-accent px-3 py-1.5 text-[11px] font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-40"
                                >
                                    {busy === "create" ? (
                                        <Loader2 className="h-3 w-3 animate-spin" />
                                    ) : (
                                        <Plus className="h-3 w-3" />
                                    )}
                                    创建
                                </button>
                            </div>
                        </div>
                    )}

                    {loading ? (
                        <div className="mt-3 flex items-center gap-1.5 text-[12px] text-secondary">
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            加载图表…
                        </div>
                    ) : figures.length === 0 ? (
                        <p className="mt-3 text-[12px] text-tertiary">
                            还没有图表。新建 figure/table 后，可在正文插入 [[fig:key]] / [[table:key]] 交叉引用。
                        </p>
                    ) : (
                        <ul className="mt-3 space-y-1.5">
                            {figures.map((figure) => {
                                const Icon = figure.kind === "table" ? Table2 : ImageIcon;
                                return (
                                    <li
                                        key={figure.id}
                                        className="flex flex-col gap-1 rounded-lg border border-border-subtle px-2.5 py-2 sm:flex-row sm:items-center"
                                    >
                                        <div className="flex min-w-0 flex-1 items-start gap-2">
                                            <span className="mt-0.5 grid h-6 w-6 shrink-0 place-items-center rounded bg-border-subtle/60 text-secondary">
                                                <Icon className="h-3.5 w-3.5" />
                                            </span>
                                            <div className="min-w-0">
                                                <div className="flex flex-wrap items-center gap-1.5">
                                                    <span className="text-[12px] font-medium text-foreground">
                                                        {figure.label ?? KIND_LABELS[figure.kind]}
                                                        {figure.title ? ` · ${figure.title}` : ""}
                                                    </span>
                                                    <span className="rounded bg-border-subtle px-1.5 py-0.5 font-mono text-[10px] text-secondary">
                                                        {figure.key}
                                                    </span>
                                                </div>
                                                {figure.caption && (
                                                    <p className="mt-0.5 line-clamp-2 text-[11px] text-secondary">
                                                        {figure.caption}
                                                    </p>
                                                )}
                                                {figure.source?.runId && (
                                                    <p className="mt-0.5 text-[10px] text-tertiary">
                                                        来源运行：{figure.source.runId}
                                                    </p>
                                                )}
                                            </div>
                                        </div>
                                        <div className="flex shrink-0 items-center gap-1">
                                            <button
                                                type="button"
                                                onClick={() => {
                                                    onInsert(referenceFor(figure));
                                                    onNotice(`已插入引用 ${referenceFor(figure)}，记得保存章节`);
                                                }}
                                                className="rounded-full border border-border px-2.5 py-1 text-[11px] font-medium text-foreground transition-colors hover:bg-border-subtle"
                                            >
                                                插入引用
                                            </button>
                                            <button
                                                type="button"
                                                onClick={() => setPendingDelete(figure)}
                                                disabled={busy !== null}
                                                aria-label="删除图表"
                                                className="grid h-7 w-7 place-items-center rounded-full text-tertiary transition-colors hover:bg-danger/10 hover:text-danger disabled:opacity-40"
                                            >
                                                <Trash2 className="h-3.5 w-3.5" />
                                            </button>
                                        </div>
                                    </li>
                                );
                            })}
                        </ul>
                    )}
                </>
            )}

            <ConfirmDialog
                open={pendingDelete !== null}
                title="删除图表"
                message={
                    pendingDelete
                        ? `确认删除 ${pendingDelete.label ?? KIND_LABELS[pendingDelete.kind]}「${pendingDelete.title}」？正文中的 [[${pendingDelete.kind === "table" ? "table" : "fig"}:${pendingDelete.key}]] 引用不会自动清理。`
                        : undefined
                }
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
