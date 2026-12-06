"use client";

/**
 * 「综述」Tab（plan/1.0.25 P1）：基于项目文献库生成叙述式文献综述（带 [@key]），
 * Markdown 预览 + 一键插入写作文档章节（复用 POST /academic/documents/:id/sections）。
 *
 * 后端：POST /academic/projects/:id/narrative-review body { theme?, length?, documentId? }
 * -> { markdown, title?, theme, length, literatureUsed, citations, warnings, basedOnAbstracts }
 * 无 LLM/网关失败 -> 502 {detail}；长度非法 -> 422。
 */
import { useCallback, useEffect, useState } from "react";
import {
    BookMarked,
    Check,
    Copy,
    Download,
    FileText,
    Loader2,
    Sparkles,
    Wand2,
} from "lucide-react";
import {
    academicApi,
    isEndpointUnavailable,
    type AcademicDocumentSummary,
    type AcademicNarrativeLength,
    type AcademicNarrativeReview,
} from "@/lib/api";
import { Markdown } from "@/components/markdown";
import {
    DOC_KIND_LABELS,
    EmptyState,
    ErrorBanner,
    SurfaceCard,
    copyText,
    downloadText,
} from "./research-ui";

const LENGTH_OPTIONS: Array<{ value: AcademicNarrativeLength; label: string; hint: string }> = [
    { value: "short", label: "短（约 800 字）", hint: "聚焦 3-5 篇核心文献" },
    { value: "medium", label: "中（约 2000 字）", hint: "默认篇幅，覆盖主要主题" },
    { value: "long", label: "长（约 4000 字）", hint: "完整主题脉络 + 研究空白" },
];

export function NarrativeReviewTab({
    projectId,
    onChanged,
}: {
    projectId: string;
    onChanged?: () => Promise<void> | void;
}) {
    const [theme, setTheme] = useState("");
    const [length, setLength] = useState<AcademicNarrativeLength>("medium");
    const [result, setResult] = useState<AcademicNarrativeReview | null>(null);
    const [generating, setGenerating] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [unavailable, setUnavailable] = useState(false);
    const [notice, setNotice] = useState<string | null>(null);
    const [copyHint, setCopyHint] = useState<string | null>(null);

    const [documents, setDocuments] = useState<AcademicDocumentSummary[]>([]);
    const [documentsError, setDocumentsError] = useState<string | null>(null);
    const [documentsLoading, setDocumentsLoading] = useState(true);
    const [targetDocumentId, setTargetDocumentId] = useState<string>("");
    const [sectionTitle, setSectionTitle] = useState("文献综述");
    const [inserting, setInserting] = useState(false);

    const loadDocuments = useCallback(async () => {
        setDocumentsLoading(true);
        setDocumentsError(null);
        try {
            const list = await academicApi.listDocuments(projectId);
            setDocuments(list.documents);
            setTargetDocumentId((current) =>
                current && list.documents.some((doc) => doc.id === current)
                    ? current
                    : (list.documents[0]?.id ?? ""),
            );
        } catch (e) {
            setDocumentsError(e instanceof Error ? e.message : "加载写作文档失败");
        } finally {
            setDocumentsLoading(false);
        }
    }, [projectId]);

    useEffect(() => {
        // eslint-disable-next-line react-hooks/set-state-in-effect -- 切换项目时重置生成结果
        setResult(null);
        setError(null);
        setUnavailable(false);
        setNotice(null);
        void loadDocuments();
    }, [loadDocuments]);

    async function generate() {
        setGenerating(true);
        setError(null);
        setUnavailable(false);
        setNotice(null);
        try {
            const review = await academicApi.generateNarrativeReview(projectId, {
                ...(theme.trim() ? { theme: theme.trim() } : {}),
                length,
            });
            setResult(review);
            if (!review.markdown) {
                setError("后端未返回综述正文");
            }
        } catch (e) {
            if (isEndpointUnavailable(e)) {
                setUnavailable(true);
            } else {
                setError(e instanceof Error ? e.message : "生成综述失败");
            }
        } finally {
            setGenerating(false);
        }
    }

    async function insertToDocument() {
        if (!result?.markdown || !targetDocumentId) return;
        const title = sectionTitle.trim() || "文献综述";
        setInserting(true);
        setError(null);
        try {
            await academicApi.saveSection(targetDocumentId, {
                title,
                content: result.markdown,
            });
            setNotice(`已写入「${title}」章节（内容为该综述），可在「写作」Tab 继续编辑与保存导出。`);
            await onChanged?.();
        } catch (e) {
            setError(e instanceof Error ? e.message : "插入写作文档失败");
        } finally {
            setInserting(false);
        }
    }

    async function copyMarkdown() {
        const ok = await copyText(result?.markdown ?? "");
        setCopyHint(ok ? "已复制综述 Markdown" : "复制失败，请手动选择");
        window.setTimeout(() => setCopyHint(null), 2500);
    }

    function downloadMarkdown() {
        if (!result?.markdown) return;
        const safeTitle = (result.title ?? sectionTitle ?? "narrative-review")
            .replace(/[\\/:*?"<>|\s]+/g, "_")
            .slice(0, 80);
        downloadText(`${safeTitle || "narrative-review"}.md`, result.markdown, "text/markdown;charset=utf-8");
    }

    return (
        <div className="space-y-4">
            <SurfaceCard className="p-0">
                <div className="border-b border-border-subtle px-4 py-3">
                    <h3 className="flex items-center gap-1.5 text-[14px] font-semibold text-foreground">
                        <BookMarked className="h-4 w-4" />
                        生成叙述式文献综述
                    </h3>
                    <p className="mt-0.5 text-[11px] text-tertiary">
                        基于项目文献库的元数据 / 摘要 / notes 生成带 [@citeKey] 的主题综述；库内缺全文时仅基于摘要，并给出提示。
                    </p>
                </div>
                <div className="space-y-3 px-4 py-3">
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-[minmax(0,1fr)_200px]">
                        <label className="text-[11px] text-secondary">
                            综述主题（可选，缺省由后端根据项目/文献自动提炼）
                            <input
                                value={theme}
                                onChange={(e) => setTheme(e.target.value)}
                                disabled={generating}
                                maxLength={200}
                                placeholder="例如：多模态检索增强生成的研究进展与空白"
                                className="field mt-1 h-9 w-full py-0 text-[12px]"
                            />
                        </label>
                        <label className="text-[11px] text-secondary">
                            篇幅
                            <select
                                value={length}
                                onChange={(e) => setLength(e.target.value as AcademicNarrativeLength)}
                                disabled={generating}
                                className="field mt-1 h-9 w-full py-0 text-[12px]"
                            >
                                {LENGTH_OPTIONS.map((option) => (
                                    <option key={option.value} value={option.value}>
                                        {option.label}
                                    </option>
                                ))}
                            </select>
                        </label>
                    </div>
                    <p className="text-[10px] text-tertiary">
                        {LENGTH_OPTIONS.find((option) => option.value === length)?.hint}
                    </p>

                    <div className="flex flex-wrap items-center justify-between gap-2">
                        <p className="text-[11px] text-tertiary">
                            生成只读取文献库，不会改稿；插入章节后由你自行编辑/导出。
                        </p>
                        <button
                            type="button"
                            onClick={() => void generate()}
                            disabled={generating}
                            className="inline-flex items-center gap-1.5 rounded-full bg-foreground px-4 py-1.5 text-[12px] font-medium text-surface transition-opacity hover:opacity-90 disabled:opacity-40"
                        >
                            {generating ? (
                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            ) : (
                                <Wand2 className="h-3.5 w-3.5" />
                            )}
                            {generating ? "生成中…（最长约 1 分钟）" : "生成综述"}
                        </button>
                    </div>

                    {unavailable && (
                        <p className="rounded-lg bg-border-subtle/40 px-3 py-2 text-[11px] text-tertiary">
                            综述生成后端未启用（端点不存在或服务未部署），无法生成；不会伪造内容。
                        </p>
                    )}
                    {error && <ErrorBanner message={error} onRetry={() => void generate()} />}
                    {notice && (
                        <div className="flex items-start gap-2 rounded-lg border-l-2 border-success bg-success/5 px-3 py-2.5 text-[12px] text-success">
                            <Check className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                            <span className="min-w-0 flex-1 break-words">{notice}</span>
                        </div>
                    )}
                </div>
            </SurfaceCard>

            {result ? (
                <SurfaceCard className="p-0">
                    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-subtle px-4 py-3">
                        <div className="min-w-0">
                            <h3 className="text-[14px] font-semibold text-foreground">
                                {result.title ?? "文献综述"}
                            </h3>
                            <p className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-tertiary">
                                <span>{result.markdown.length.toLocaleString()} 字符</span>
                                {result.literatureUsed !== undefined && <span>使用文献 {result.literatureUsed} 篇</span>}
                                {result.citations && result.citations.length > 0 && (
                                    <span>引用 {result.citations.length} 个 citeKey</span>
                                )}
                                {result.basedOnAbstracts && (
                                    <span className="rounded-full bg-warning/10 px-1.5 py-0.5 text-warning">
                                        基于摘要（库内缺全文）
                                    </span>
                                )}
                            </p>
                        </div>
                        <div className="flex shrink-0 items-center gap-1.5">
                            <button
                                type="button"
                                onClick={() => void copyMarkdown()}
                                className="inline-flex items-center gap-1 rounded-full border border-border px-3 py-1 text-[11px] font-medium text-secondary transition-colors hover:bg-border-subtle hover:text-foreground"
                            >
                                <Copy className="h-3 w-3" />
                                复制
                            </button>
                            <button
                                type="button"
                                onClick={downloadMarkdown}
                                className="inline-flex items-center gap-1 rounded-full border border-border px-3 py-1 text-[11px] font-medium text-secondary transition-colors hover:bg-border-subtle hover:text-foreground"
                            >
                                <Download className="h-3 w-3" />
                                下载 .md
                            </button>
                        </div>
                    </div>

                    {copyHint && (
                        <p className="border-b border-border-subtle px-4 py-1.5 text-[11px] text-success">
                            {copyHint}
                        </p>
                    )}

                    {result.warnings && result.warnings.length > 0 && (
                        <ul className="border-b border-border-subtle px-4 py-2 text-[11px] text-warning">
                            {result.warnings.map((warning, index) => (
                                <li key={index}>· {warning}</li>
                            ))}
                        </ul>
                    )}

                    <div className="max-h-[46vh] overflow-y-auto px-4 py-3">
                        <div className="md-body text-[12px] leading-relaxed">
                            <Markdown>{result.markdown}</Markdown>
                        </div>
                    </div>

                    <div className="flex flex-col gap-2 border-t border-border-subtle bg-border-subtle/20 px-4 py-3 sm:flex-row sm:items-end">
                        <label className="min-w-0 flex-1 text-[11px] text-secondary">
                            插入到写作文档
                            <select
                                value={targetDocumentId}
                                onChange={(e) => setTargetDocumentId(e.target.value)}
                                disabled={documentsLoading || inserting}
                                className="field mt-1 h-9 w-full py-0 text-[12px]"
                            >
                                {documents.length === 0 ? (
                                    <option value="">（暂无写作文档）</option>
                                ) : (
                                    documents.map((doc) => (
                                        <option key={doc.id} value={doc.id}>
                                            {doc.title}（{DOC_KIND_LABELS[doc.kind]}）
                                        </option>
                                    ))
                                )}
                            </select>
                            {documentsError && (
                                <span className="mt-0.5 block text-[10px] text-danger">{documentsError}</span>
                            )}
                        </label>
                        <label className="w-full text-[11px] text-secondary sm:w-[200px]">
                            章节标题
                            <input
                                value={sectionTitle}
                                onChange={(e) => setSectionTitle(e.target.value)}
                                disabled={inserting}
                                maxLength={120}
                                className="field mt-1 h-9 w-full py-0 text-[12px]"
                            />
                        </label>
                        <button
                            type="button"
                            onClick={() => void insertToDocument()}
                            disabled={inserting || !targetDocumentId || documentsLoading || !result.markdown}
                            className="inline-flex h-9 shrink-0 items-center justify-center gap-1.5 rounded-full bg-accent px-4 text-[12px] font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-40"
                            title="写入/覆盖同名章节，复用写作 Tab 的 saveSection"
                        >
                            {inserting ? (
                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            ) : (
                                <FileText className="h-3.5 w-3.5" />
                            )}
                            一键插入写作文档章节
                        </button>
                    </div>
                </SurfaceCard>
            ) : (
                <SurfaceCard>
                    <EmptyState
                        icon={Sparkles}
                        title="还没有生成综述"
                        description="选择主题与篇幅后点击「生成综述」；结果可直接插入写作文档的指定章节。"
                    />
                </SurfaceCard>
            )}
        </div>
    );
}
