"use client";

/**
 * 写作交付检查面板（plan/1.0.25 P1）：合规检查 / 模拟审稿 / 语言检查 / 引用渲染预览 / PDF 导出。
 *
 * 后端（app-ts academic-writing routes）：
 * - POST /academic/documents/:id/compliance（POST 别名；GET 为主）
 * - POST /academic/documents/:id/review-simulation
 * - POST /academic/documents/:id/language-check
 * - POST /academic/documents/:id/render
 * - GET  /academic/documents/:id/export/pdf
 * 端点未就绪时提示「后端未启用」，绝不假装成功。
 */
import { useState } from "react";
import {
    AlertTriangle,
    BookOpenCheck,
    CheckCircle2,
    ClipboardCheck,
    Download,
    Eye,
    FileSearch,
    Languages,
    Loader2,
    Quote,
    ShieldAlert,
    ShieldCheck,
    Sparkles,
    XCircle,
} from "lucide-react";
import { Markdown } from "@/components/markdown";
import {
    academicApi,
    isEndpointUnavailable,
    type AcademicComplianceCheck,
    type AcademicComplianceReport,
    type AcademicLanguageReport,
    type AcademicRenderResult,
    type AcademicReviewSimulation,
} from "@/lib/api";
import { ErrorBanner, Modal, copyText } from "./research-ui";
import {
    AiDocumentCitationDialog,
    AiDocumentReviewDialog,
} from "./ai-writing-dialogs";

type ActionKey = "compliance" | "review" | "language" | "render" | "pdf";

const ACTION_LABELS: Record<ActionKey, string> = {
    compliance: "合规检查",
    review: "模拟审稿",
    language: "语言检查",
    render: "引用渲染预览",
    pdf: "导出 PDF",
};

const UNAVAILABLE_MESSAGE =
    "该功能后端未启用（端点不存在或服务未部署），请联系管理员部署最新 app-ts；不会伪造任何检查结果。";

function statusStyle(status?: string): { label: string; className: string; icon: typeof CheckCircle2 } {
    switch (status) {
        case "pass":
            return { label: "通过", className: "bg-success/10 text-success", icon: CheckCircle2 };
        case "warn":
            return { label: "警告", className: "bg-warning/10 text-warning", icon: AlertTriangle };
        case "fail":
            return { label: "未通过", className: "bg-danger/10 text-danger", icon: XCircle };
        case "skip":
            return { label: "跳过", className: "bg-border-subtle text-secondary", icon: ShieldAlert };
        default:
            return { label: "—", className: "bg-border-subtle text-secondary", icon: CheckCircle2 };
    }
}

function severityClass(severity?: string): string {
    switch (severity) {
        case "error":
        case "fail":
            return "bg-danger/10 text-danger";
        case "warning":
        case "warn":
            return "bg-warning/10 text-warning";
        default:
            return "bg-border-subtle text-secondary";
    }
}

function scoreBand(score?: number): { label: string; className: string } {
    if (score === undefined) return { label: "—", className: "text-secondary" };
    if (score >= 8) return { label: "强", className: "text-success" };
    if (score >= 6) return { label: "中", className: "text-warning" };
    return { label: "弱", className: "text-danger" };
}

export function DocumentChecks({
    documentId,
    documentTitle,
    sectionKey,
    sectionTitle,
    onInsertCitation,
    onNotice,
}: {
    documentId: string;
    documentTitle: string;
    /** 当前编辑章节 key（AI 审阅 / 引用推荐按章节生成，缺省按全文） */
    sectionKey?: string;
    /** 当前编辑章节标题（仅用于展示插入目标） */
    sectionTitle?: string;
    /** 在当前章节光标处插入 [@citeKey]（写作 Tab 传入，复用现有插入引用逻辑） */
    onInsertCitation?: (text: string) => void;
    onNotice?: (message: string) => void;
}) {
    const [busy, setBusy] = useState<ActionKey | null>(null);
    const [unavailable, setUnavailable] = useState<Partial<Record<ActionKey, boolean>>>({});
    const [errors, setErrors] = useState<Partial<Record<ActionKey, string>>>({});
    const [compliance, setCompliance] = useState<AcademicComplianceReport | null>(null);
    const [review, setReview] = useState<AcademicReviewSimulation | null>(null);
    const [reviewOpen, setReviewOpen] = useState(false);
    const [language, setLanguage] = useState<AcademicLanguageReport | null>(null);
    const [languageOpen, setLanguageOpen] = useState(false);
    const [render, setRender] = useState<AcademicRenderResult | null>(null);
    const [renderOpen, setRenderOpen] = useState(false);
    const [renderPlain, setRenderPlain] = useState(false);
    const [copyHint, setCopyHint] = useState<string | null>(null);
    // AI 科研助手（plan/1.0.27）：审阅 / 引用推荐均为只读建议，弹窗内自行请求
    const [aiReviewOpen, setAiReviewOpen] = useState(false);
    const [aiCitationOpen, setAiCitationOpen] = useState(false);

    function setActionError(key: ActionKey, message: string | null) {
        setErrors((current) => (message ? { ...current, [key]: message } : { ...current, [key]: undefined }));
    }

    function handleUnavailable(key: ActionKey, error: unknown): boolean {
        if (!isEndpointUnavailable(error)) return false;
        setUnavailable((current) => ({ ...current, [key]: true }));
        setActionError(key, null);
        return true;
    }

    async function runCompliance() {
        setBusy("compliance");
        setActionError("compliance", null);
        try {
            setCompliance(await academicApi.checkCompliance(documentId));
            onNotice?.("合规检查完成");
        } catch (e) {
            if (!handleUnavailable("compliance", e)) {
                setActionError("compliance", e instanceof Error ? e.message : "合规检查失败");
            }
        } finally {
            setBusy(null);
        }
    }

    async function runReview() {
        setBusy("review");
        setActionError("review", null);
        try {
            setReview(await academicApi.simulateReview(documentId));
            setReviewOpen(true);
        } catch (e) {
            if (!handleUnavailable("review", e)) {
                setActionError("review", e instanceof Error ? e.message : "模拟审稿失败");
            }
        } finally {
            setBusy(null);
        }
    }

    async function runLanguage() {
        setBusy("language");
        setActionError("language", null);
        try {
            setLanguage(await academicApi.checkLanguage(documentId));
            setLanguageOpen(true);
        } catch (e) {
            if (!handleUnavailable("language", e)) {
                setActionError("language", e instanceof Error ? e.message : "语言检查失败");
            }
        } finally {
            setBusy(null);
        }
    }

    async function runRender() {
        setBusy("render");
        setActionError("render", null);
        try {
            setRender(await academicApi.renderDocument(documentId));
            setRenderOpen(true);
            setRenderPlain(false);
        } catch (e) {
            if (!handleUnavailable("render", e)) {
                setActionError("render", e instanceof Error ? e.message : "引用渲染失败");
            }
        } finally {
            setBusy(null);
        }
    }

    async function exportPdf() {
        setBusy("pdf");
        setActionError("pdf", null);
        try {
            const blob = await academicApi.downloadDocumentPdf(documentId);
            const url = URL.createObjectURL(blob);
            const link = document.createElement("a");
            const safeTitle = documentTitle.replace(/[\\/:*?"<>|\s]+/g, "_").slice(0, 80) || "manuscript";
            link.href = url;
            link.download = safeTitle + ".pdf";
            document.body.appendChild(link);
            link.click();
            document.body.removeChild(link);
            URL.revokeObjectURL(url);
            onNotice?.("PDF 已开始下载");
        } catch (e) {
            if (!handleUnavailable("pdf", e)) {
                setActionError("pdf", e instanceof Error ? e.message : "导出 PDF 失败");
            }
        } finally {
            setBusy(null);
        }
    }

    function disabled(key: ActionKey): boolean {
        return busy !== null || Boolean(unavailable[key]);
    }

    const actions: Array<{ key: ActionKey; label: string; icon: typeof ClipboardCheck; onClick: () => void }> = [
        { key: "compliance", label: "合规检查", icon: ClipboardCheck, onClick: () => void runCompliance() },
        { key: "review", label: "模拟审稿", icon: FileSearch, onClick: () => void runReview() },
        { key: "language", label: "语言检查", icon: Languages, onClick: () => void runLanguage() },
        { key: "render", label: "引用渲染预览", icon: Quote, onClick: () => void runRender() },
        { key: "pdf", label: "导出 PDF", icon: Download, onClick: () => void exportPdf() },
    ];

    return (
        <section className="rounded-xl border border-border-subtle bg-surface p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="flex items-center gap-1.5 text-[13px] font-semibold text-foreground">
                    <ShieldCheck className="h-3.5 w-3.5" />
                    写作交付检查
                </h3>
                <span className="text-[11px] text-tertiary">
                    合规 / 审稿 / 语言 / 引用渲染 / PDF / AI 建议均不自动改稿
                </span>
            </div>

            <div className="mt-3 flex flex-wrap items-center gap-1.5">
                {actions.map((action) => {
                    const Icon = action.icon;
                    return (
                        <button
                            key={action.key}
                            type="button"
                            onClick={action.onClick}
                            disabled={disabled(action.key)}
                            className="inline-flex items-center gap-1.5 rounded-full border border-border px-3 py-1.5 text-[12px] font-medium text-foreground transition-colors hover:bg-border-subtle disabled:opacity-40"
                            title={unavailable[action.key] ? "后端未启用" : ACTION_LABELS[action.key]}
                        >
                            {busy === action.key ? (
                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            ) : (
                                <Icon className="h-3.5 w-3.5" />
                            )}
                            {action.label}
                        </button>
                    );
                })}
            </div>

            {/* AI 科研助手（plan/1.0.27）：只读建议；插入引用复用父组件光标逻辑 */}
            <div className="mt-3 flex flex-wrap items-center gap-1.5 border-t border-border-subtle pt-3">
                <span className="inline-flex items-center gap-1 text-[11px] font-medium text-tertiary">
                    <Sparkles className="h-3.5 w-3.5" />
                    AI 辅助
                </span>
                <button
                    type="button"
                    onClick={() => setAiReviewOpen(true)}
                    className="inline-flex items-center gap-1.5 rounded-full border border-border px-3 py-1.5 text-[12px] font-medium text-foreground transition-colors hover:bg-border-subtle"
                    title="AI 章节审阅：输出问题清单与引用缺口，不会修改正文"
                >
                    <BookOpenCheck className="h-3.5 w-3.5" />
                    AI 审阅
                </button>
                <button
                    type="button"
                    onClick={() => setAiCitationOpen(true)}
                    disabled={!onInsertCitation}
                    className="inline-flex items-center gap-1.5 rounded-full border border-border px-3 py-1.5 text-[12px] font-medium text-foreground transition-colors hover:bg-border-subtle disabled:opacity-40"
                    title={
                        onInsertCitation
                            ? "AI 引用推荐：点击「插入」把 [@key] 写入当前章节光标处"
                            : "请先在左侧选择一个章节后再插入引用"
                    }
                >
                    <Quote className="h-3.5 w-3.5" />
                    AI 引用推荐
                </button>
                <span className="text-[10px] text-tertiary">只读建议，插入 / 保存由你确认</span>
            </div>

            <div className="mt-2 space-y-2">
                {(Object.keys(ACTION_LABELS) as ActionKey[]).map((key) =>
                    errors[key] ? (
                        <ErrorBanner key={key} message={`${ACTION_LABELS[key]}失败：${errors[key]}`} />
                    ) : null,
                )}
                {(Object.keys(ACTION_LABELS) as ActionKey[]).map((key) =>
                    unavailable[key] ? (
                        <p
                            key={`unavailable-${key}`}
                            className="rounded-lg bg-border-subtle/40 px-3 py-2 text-[11px] text-tertiary"
                        >
                            {ACTION_LABELS[key]}：{UNAVAILABLE_MESSAGE}
                        </p>
                    ) : null,
                )}
            </div>

            {/* 合规检查结果内联展示 */}
            {compliance && (
                <div className="mt-3 rounded-lg border border-border-subtle p-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                        <p className="flex items-center gap-1.5 text-[12px] font-medium text-foreground">
                            {compliance.pass ? (
                                <CheckCircle2 className="h-3.5 w-3.5 text-success" />
                            ) : (
                                <XCircle className="h-3.5 w-3.5 text-danger" />
                            )}
                            合规检查{compliance.pass ? "通过" : "未通过"}
                        </p>
                        <div className="flex flex-wrap items-center gap-2 text-[11px] text-tertiary">
                            {compliance.summary && (
                                <span>
                                    共 {compliance.summary.total ?? compliance.checks.length} 项｜通过{" "}
                                    {compliance.summary.passed ?? 0}｜警告 {compliance.summary.warnings ?? 0}｜未通过{" "}
                                    {compliance.summary.failed ?? 0}
                                    {compliance.summary.skipped ? `｜跳过 ${compliance.summary.skipped}` : ""}
                                </span>
                            )}
                            {compliance.generatedAt && (
                                <span>{new Date(compliance.generatedAt).toLocaleTimeString()}</span>
                            )}
                        </div>
                    </div>

                    {compliance.metrics && (
                        <div className="mt-1.5 flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-secondary">
                            {compliance.metrics.wordCount !== undefined && <span>字数 {compliance.metrics.wordCount}</span>}
                            {compliance.metrics.estimatedPages !== undefined && <span>约 {compliance.metrics.estimatedPages} 页</span>}
                            {compliance.metrics.figureCount !== undefined && <span>图 {compliance.metrics.figureCount}</span>}
                            {compliance.metrics.tableCount !== undefined && <span>表 {compliance.metrics.tableCount}</span>}
                            {compliance.metrics.referenceCount !== undefined && <span>参考文献 {compliance.metrics.referenceCount}</span>}
                            {compliance.metrics.citationCount !== undefined && <span>引用 {compliance.metrics.citationCount}</span>}
                        </div>
                    )}

                    <ul className="mt-2 space-y-1">
                        {compliance.checks.map((check: AcademicComplianceCheck) => {
                            const style = statusStyle(check.status);
                            const Icon = style.icon;
                            return (
                                <li key={check.id} className="flex items-start gap-2">
                                    <span className={`mt-0.5 inline-flex shrink-0 items-center gap-0.5 rounded-full px-1.5 py-0.5 text-[10px] font-medium ${style.className}`}>
                                        <Icon className="h-2.5 w-2.5" />
                                        {style.label}
                                    </span>
                                    <span className="min-w-0 flex-1 text-[11px] text-secondary">
                                        {check.label ?? check.id}
                                        {check.detail ? `：${check.detail}` : ""}
                                        {check.expected !== undefined || check.actual !== undefined ? (
                                            <span className="ml-1 text-tertiary">
                                                （要求 {String(check.expected ?? "—")}，实际 {String(check.actual ?? "—")}）
                                            </span>
                                        ) : null}
                                    </span>
                                </li>
                            );
                        })}
                    </ul>
                    {compliance.warnings && compliance.warnings.length > 0 && (
                        <p className="mt-1.5 text-[11px] text-warning">{compliance.warnings.join("；")}</p>
                    )}
                </div>
            )}

            {/* 模拟审稿结果 */}
            <Modal
                open={reviewOpen && review !== null}
                title={`模拟审稿意见：${documentTitle}`}
                icon={FileSearch}
                onClose={() => setReviewOpen(false)}
                width="max-w-[760px]"
                footer={
                    <span className="text-[11px] text-tertiary">
                        模拟审稿只生成意见与 rebuttal 建议，不会修改正文。
                    </span>
                }
            >
                {unavailable.review ? (
                    <p className="rounded-lg bg-border-subtle/40 px-3 py-2 text-[11px] text-tertiary">
                        {UNAVAILABLE_MESSAGE}
                    </p>
                ) : review ? (
                    <div className="space-y-3">
                        {review.summary && (
                            <div className="rounded-lg border border-border-subtle px-3 py-2">
                                <p className="text-[11px] font-medium text-tertiary">总评</p>
                                <p className="mt-0.5 text-[12px] leading-relaxed text-foreground">{review.summary}</p>
                            </div>
                        )}
                        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                            {review.reviews.map((opinion, index) => {
                                const band = scoreBand(opinion.score);
                                return (
                                    <div
                                        key={`${opinion.dimension}-${index}`}
                                        className="rounded-lg border border-border-subtle px-3 py-2"
                                    >
                                        <div className="flex flex-wrap items-center justify-between gap-1">
                                            <span className="text-[12px] font-medium text-foreground">
                                                {opinion.label ?? opinion.dimension}
                                            </span>
                                            <span className={`text-[11px] font-medium ${band.className}`}>
                                                {opinion.score !== undefined ? `${opinion.score} 分 · ${band.label}` : "—"}
                                            </span>
                                        </div>
                                        <p className="mt-1 text-[11px] leading-relaxed text-secondary">
                                            {opinion.comment || "（无文字意见）"}
                                        </p>
                                        {opinion.issues && opinion.issues.length > 0 && (
                                            <ul className="mt-1 space-y-0.5">
                                                {opinion.issues.map((issue, i) => (
                                                    <li key={i} className="text-[11px] text-danger">
                                                        · {issue}
                                                    </li>
                                                ))}
                                            </ul>
                                        )}
                                        {opinion.suggestions && opinion.suggestions.length > 0 && (
                                            <ul className="mt-1 space-y-0.5">
                                                {opinion.suggestions.map((suggestion, i) => (
                                                    <li key={i} className="text-[11px] text-secondary">
                                                        → {suggestion}
                                                    </li>
                                                ))}
                                            </ul>
                                        )}
                                    </div>
                                );
                            })}
                        </div>
                        {review.rebuttalSuggestions && review.rebuttalSuggestions.length > 0 && (
                            <div className="rounded-lg border border-border-subtle px-3 py-2">
                                <p className="text-[11px] font-medium text-tertiary">Rebuttal 建议</p>
                                <ul className="mt-1 space-y-0.5">
                                    {review.rebuttalSuggestions.map((item, index) => (
                                        <li key={index} className="text-[11px] text-secondary">
                                            · {item}
                                        </li>
                                    ))}
                                </ul>
                            </div>
                        )}
                    </div>
                ) : null}
            </Modal>

            {/* 语言检查结果 */}
            <Modal
                open={languageOpen && language !== null}
                title={`语言检查：${documentTitle}`}
                icon={Languages}
                onClose={() => setLanguageOpen(false)}
                width="max-w-[720px]"
            >
                {language ? (
                    <div className="space-y-3">
                        {language.summary && (
                            <div className="flex flex-wrap gap-x-4 gap-y-1 rounded-lg border border-border-subtle px-3 py-2 text-[11px] text-secondary">
                                {language.summary.words !== undefined && <span>词数 {language.summary.words}</span>}
                                {language.summary.sentences !== undefined && <span>句数 {language.summary.sentences}</span>}
                                {language.summary.avgSentenceLength !== undefined && (
                                    <span>平均句长 {language.summary.avgSentenceLength}</span>
                                )}
                                {language.summary.longSentenceCount !== undefined && (
                                    <span>长句 {language.summary.longSentenceCount}</span>
                                )}
                                {language.summary.passiveRatio !== undefined && (
                                    <span>被动比例 {Math.round(language.summary.passiveRatio * 100)}%</span>
                                )}
                                {language.summary.citationDensity !== undefined && (
                                    <span>引用密度 {language.summary.citationDensity}</span>
                                )}
                            </div>
                        )}
                        {language.issues.length === 0 ? (
                            <p className="text-[12px] text-success">未发现语言/风格问题。</p>
                        ) : (
                            <ul className="max-h-[38vh] space-y-1.5 overflow-y-auto">
                                {language.issues.map((issue, index) => (
                                    <li
                                        key={issue.id ?? index}
                                        className="rounded-lg border border-border-subtle px-2.5 py-1.5"
                                    >
                                        <div className="flex flex-wrap items-center gap-1.5">
                                            <span className={`rounded-full px-1.5 py-0.5 text-[10px] font-medium ${severityClass(issue.severity)}`}>
                                                {issue.severity ?? "info"}
                                                {issue.rule ? ` · ${issue.rule}` : ""}
                                            </span>
                                            {issue.sectionTitle && (
                                                <span className="text-[10px] text-tertiary">{issue.sectionTitle}</span>
                                            )}
                                        </div>
                                        <p className="mt-0.5 text-[11px] text-secondary">{issue.message}</p>
                                        {issue.suggestion && (
                                            <p className="text-[11px] text-accent">建议：{issue.suggestion}</p>
                                        )}
                                        {issue.excerpt && (
                                            <p className="mt-0.5 truncate text-[10px] text-tertiary">
                                                原文：{issue.excerpt}
                                            </p>
                                        )}
                                    </li>
                                ))}
                            </ul>
                        )}
                        {language.similarity && (
                            <div className="rounded-lg border border-border-subtle px-3 py-2">
                                <p className="text-[11px] font-medium text-tertiary">
                                    库内相似度{language.similarity.enabled === false ? "（未启用）" : ""}
                                </p>
                                {language.similarity.matches && language.similarity.matches.length > 0 ? (
                                    <ul className="mt-1 space-y-0.5">
                                        {language.similarity.matches.map((match, index) => (
                                            <li key={index} className="text-[11px] text-secondary">
                                                {typeof match.score === "number"
                                                    ? `${(match.score * 100).toFixed(1)}%`
                                                    : "—"}{" "}
                                                · {match.citeKey ? `[${match.citeKey}] ` : ""}
                                                {match.title ?? "(未命名)"}
                                            </li>
                                        ))}
                                    </ul>
                                ) : (
                                    <p className="mt-0.5 text-[11px] text-tertiary">暂无近似命中。</p>
                                )}
                            </div>
                        )}
                    </div>
                ) : null}
            </Modal>

            {/* 引用渲染预览 */}
            <Modal
                open={renderOpen && render !== null}
                title={`引用渲染预览：${documentTitle}`}
                icon={Eye}
                onClose={() => setRenderOpen(false)}
                width="max-w-[860px]"
                footer={
                    <div className="flex items-center justify-between gap-2">
                        <span className="text-[11px] text-tertiary">{copyHint ?? "正文 [@key] 已渲染为编号引用。"}</span>
                        <div className="flex items-center gap-2">
                            <button
                                type="button"
                                onClick={() => setRenderPlain((value) => !value)}
                                className="rounded-full border border-border px-3 py-1.5 text-[12px] font-medium text-foreground transition-colors hover:bg-border-subtle"
                            >
                                {renderPlain ? "预览效果" : "查看 Markdown 源码"}
                            </button>
                            <button
                                type="button"
                                onClick={() => {
                                    void (async () => {
                                        const ok = await copyText(render?.markdown ?? "");
                                        setCopyHint(ok ? "已复制渲染后的 Markdown" : "复制失败，请手动选择");
                                        window.setTimeout(() => setCopyHint(null), 2000);
                                    })();
                                }}
                                className="rounded-full bg-foreground px-3 py-1.5 text-[12px] font-medium text-surface transition-opacity hover:opacity-90"
                            >
                                复制 Markdown
                            </button>
                        </div>
                    </div>
                }
            >
                {render ? (
                    <div className="space-y-3">
                        {render.citations.length > 0 && (
                            <div className="flex flex-wrap items-center gap-1.5">
                                <span className="text-[11px] font-medium text-tertiary">编号引用：</span>
                                {render.citations.map((citation) => (
                                    <span
                                        key={citation.key}
                                        className="rounded-full bg-border-subtle px-2 py-0.5 font-mono text-[10px] text-secondary"
                                    >
                                        [{citation.number}] {citation.key}
                                    </span>
                                ))}
                            </div>
                        )}
                        {render.figures && render.figures.length > 0 && (
                            <div className="flex flex-wrap items-center gap-1.5">
                                <span className="text-[11px] font-medium text-tertiary">图表编号：</span>
                                {render.figures.map((figure) => (
                                    <span
                                        key={`${figure.kind}-${figure.key}`}
                                        className="rounded-full bg-border-subtle px-2 py-0.5 font-mono text-[10px] text-secondary"
                                        title={figure.title}
                                    >
                                        {figure.label ??
                                            `${figure.kind === "table" ? "表" : "图"} ${figure.number ?? "?"}`}
                                        {" · "}
                                        {figure.key}
                                    </span>
                                ))}
                            </div>
                        )}
                        {render.missingKeys && render.missingKeys.length > 0 && (
                            <p className="text-[11px] text-danger">
                                以下 key 在文献库中不存在：{render.missingKeys.join("、")}
                            </p>
                        )}
                        <div className="max-h-[52vh] overflow-y-auto rounded-lg border border-border-subtle px-3 py-2">
                            {render.markdown ? (
                                renderPlain ? (
                                    <pre className="whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed text-foreground">
                                        {render.markdown}
                                    </pre>
                                ) : (
                                    <div className="md-body text-[12px] leading-relaxed">
                                        <Markdown>{render.markdown}</Markdown>
                                    </div>
                                )
                            ) : (
                                <p className="text-[12px] text-tertiary">文档没有可渲染的正文。</p>
                            )}
                        </div>
                    </div>
                ) : null}
            </Modal>

            <AiDocumentReviewDialog
                open={aiReviewOpen}
                documentId={documentId}
                documentTitle={documentTitle}
                {...(sectionKey ? { sectionKey } : {})}
                {...(sectionTitle ? { sectionTitle } : {})}
                onClose={() => setAiReviewOpen(false)}
            />

            {onInsertCitation && (
                <AiDocumentCitationDialog
                    open={aiCitationOpen}
                    documentId={documentId}
                    documentTitle={documentTitle}
                    {...(sectionKey ? { sectionKey } : {})}
                    {...(sectionTitle ? { sectionTitle } : {})}
                    onInsert={onInsertCitation}
                    onClose={() => setAiCitationOpen(false)}
                />
            )}
        </section>
    );
}
