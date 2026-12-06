"use client";

/**
 * 科研项目公开分享页（/research/shared/:token）：免登录只读快照。
 *
 * 数据来自 GET /academic/shared/:token（app-ts research-collab 的公开白名单视图：
 * 项目标题/阶段/目标期刊 + 稿件章节 + 文献元数据/摘要；不含 uid、成员、动态、
 * 计划、评论与备注）。token 失效（不存在/已撤销/已过期）时后端返回 404。
 *
 * 该路由须在 components/route-guard.tsx 的 PUBLIC_PREFIXES 中（已加入
 * "/research/shared"），否则未登录访客会被 RouteGuard 重定向到首页。
 * 网络调用统一经 lib/api/academic.ts 的 academicApi.getSharedProject。
 */
import { useEffect, useState } from "react";
import { useParams } from "next/navigation";
import {
    AlertCircle,
    BookOpen,
    CalendarDays,
    ExternalLink,
    FileText,
    Loader2,
    Lock,
    Tag,
} from "lucide-react";
import { Markdown } from "@/components/markdown";
import { academicApi, type AcademicSharedProjectSnapshot } from "@/lib/api";

const STAGE_LABELS: Record<string, string> = {
    topic: "选题",
    design: "研究设计",
    advise: "指导",
    experiment: "实验",
    writing: "写作",
    submission: "投稿",
};

const PAPER_TYPE_LABELS: Record<string, string> = {
    journal: "期刊论文",
    thesis: "学位论文",
    fund: "基金申请",
};

const DOC_KIND_LABELS: Record<string, string> = {
    proposal: "开题报告",
    plan: "研究计划",
    draft: "初稿",
    revision: "修改稿",
    cover_letter: "投稿信",
    custom: "文档",
};

const CITATION_STYLE_LABELS: Record<string, string> = {
    plain: "编号",
    apa: "APA",
    ieee: "IEEE",
    gb7714: "GB/T 7714",
};

function formatDay(ms?: number): string {
    if (!ms) return "";
    const date = new Date(ms);
    if (Number.isNaN(date.getTime())) return "";
    return date.toLocaleDateString("zh-CN", { year: "numeric", month: "long", day: "numeric" });
}

function authorsLine(authors: string[]): string {
    if (authors.length === 0) return "作者未知";
    const shown = authors.slice(0, 6).join(", ");
    return authors.length > 6 ? `${shown} 等` : shown;
}

export default function SharedResearchProjectPage() {
    const params = useParams<{ token: string }>();
    const token = typeof params?.token === "string" ? params.token : "";

    const [snapshot, setSnapshot] = useState<AcademicSharedProjectSnapshot | null>(null);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const [notFound, setNotFound] = useState(false);

    useEffect(() => {
        if (!token) {
            /* eslint-disable-next-line react-hooks/set-state-in-effect -- 无 token 直接进入失效态 */
            setError("链接无效");
            setLoading(false);
            setNotFound(true);
            return;
        }
        let cancelled = false;
        void (async () => {
            try {
                const data = await academicApi.getSharedProject(token);
                if (!cancelled) {
                    setSnapshot(data);
                    setLoading(false);
                }
            } catch (e) {
                if (!cancelled) {
                    const status = (e as Error & { status?: number }).status;
                    setNotFound(status === 404);
                    setError(e instanceof Error ? e.message : "分享链接不存在或已失效");
                    setLoading(false);
                }
            }
        })();
        return () => {
            cancelled = true;
        };
    }, [token]);

    if (loading) {
        return (
            <div className="flex min-h-screen items-center justify-center bg-background">
                <Loader2 className="h-6 w-6 animate-spin text-tertiary" />
            </div>
        );
    }

    if (!snapshot || error) {
        return (
            <div className="flex min-h-screen flex-col items-center justify-center bg-background px-6 text-center">
                <span className="grid h-12 w-12 place-items-center rounded-2xl bg-danger/5 text-danger">
                    <AlertCircle className="h-6 w-6" />
                </span>
                <p className="mt-4 text-[15px] font-medium text-foreground">
                    {notFound ? "分享链接不存在或已失效" : (error ?? "加载分享内容失败")}
                </p>
                <p className="mt-1.5 max-w-[420px] text-[13px] leading-relaxed text-secondary">
                    {notFound
                        ? "这条只读分享链接可能已被撤销、已过期，或 token 有误。请联系分享者重新生成链接。"
                        : "请稍后刷新重试；如果持续失败，可能是后端服务暂时不可用。"}
                </p>
                <p className="mt-6 flex items-center gap-1 text-[11px] uppercase tracking-wider text-tertiary">
                    <BookOpen className="h-3 w-3" />
                    MindBase · 科研公开分享
                </p>
            </div>
        );
    }

    const { project, share, documents, literature } = snapshot;
    const metaItems: Array<{ icon: typeof Tag; text: string }> = [];
    if (project.paperType) {
        metaItems.push({
            icon: FileText,
            text: PAPER_TYPE_LABELS[project.paperType] ?? project.paperType,
        });
    }
    if (project.stage) {
        metaItems.push({ icon: BookOpen, text: `阶段：${STAGE_LABELS[project.stage] ?? project.stage}` });
    }
    if (project.field) metaItems.push({ icon: Tag, text: `领域：${project.field}` });
    if (project.targetJournal) {
        metaItems.push({ icon: FileText, text: `目标期刊：${project.targetJournal}` });
    }
    if (project.deadline) {
        metaItems.push({ icon: CalendarDays, text: `截止：${project.deadline}` });
    }
    if (project.citationStyle) {
        metaItems.push({
            icon: Tag,
            text: `引用风格：${CITATION_STYLE_LABELS[project.citationStyle] ?? project.citationStyle}`,
        });
    }

    return (
        <article className="min-h-screen bg-background">
            <div className="mx-auto max-w-[860px] px-6 py-10 md:px-10 md:py-16">
                {/* 只读标识 */}
                <div className="mb-6 flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2 text-[11px] uppercase tracking-wider text-tertiary">
                        <BookOpen className="h-3 w-3" />
                        <span>MindBase · 科研项目公开分享</span>
                    </div>
                    <span className="inline-flex items-center gap-1 rounded-full border border-border bg-surface px-2.5 py-1 text-[11px] font-medium text-secondary">
                        <Lock className="h-3 w-3" />
                        只读
                    </span>
                </div>

                <h1 className="break-words text-[28px] font-semibold leading-tight tracking-tight text-foreground md:text-[34px]">
                    {project.title || "未命名科研项目"}
                </h1>

                <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-[12px] text-secondary">
                    {metaItems.map((item, index) => {
                        const Icon = item.icon;
                        return (
                            <span key={`${item.text}-${index}`} className="inline-flex items-center gap-1">
                                <Icon className="h-3 w-3" />
                                {item.text}
                            </span>
                        );
                    })}
                    {share.createdAt && <span>分享于 {formatDay(share.createdAt)}</span>}
                    {share.expiresAt && (
                        <span className="text-warning">链接将于 {formatDay(share.expiresAt)} 过期</span>
                    )}
                </div>

                {project.researchQuestion && (
                    <p className="mt-5 whitespace-pre-wrap break-words rounded-xl border border-border-subtle bg-surface px-4 py-3 text-[13px] leading-relaxed text-foreground">
                        <span className="mr-1 text-[11px] font-medium text-tertiary">研究问题：</span>
                        {project.researchQuestion}
                    </p>
                )}

                {project.keywords && project.keywords.length > 0 && (
                    <div className="mt-3 flex flex-wrap items-center gap-1.5">
                        {project.keywords.map((keyword) => (
                            <span
                                key={keyword}
                                className="rounded-full bg-border-subtle px-2.5 py-0.5 text-[11px] text-secondary"
                            >
                                {keyword}
                            </span>
                        ))}
                    </div>
                )}

                {project.contributions && project.contributions.length > 0 && (
                    <section className="mt-4">
                        <h2 className="text-[13px] font-semibold text-foreground">主要贡献</h2>
                        <ul className="mt-1.5 list-disc space-y-1 pl-5 text-[13px] leading-relaxed text-secondary">
                            {project.contributions.map((item, index) => (
                                <li key={index}>{item}</li>
                            ))}
                        </ul>
                    </section>
                )}

                <hr className="my-8 border-border" />

                {/* 稿件章节（只读渲染） */}
                <section className="space-y-8">
                    <div className="flex items-center justify-between">
                        <h2 className="text-[15px] font-semibold text-foreground">
                            稿件内容
                            <span className="ml-1.5 text-[11px] font-normal text-tertiary">
                                {documents.length} 篇稿件
                            </span>
                        </h2>
                    </div>

                    {documents.length === 0 ? (
                        <p className="text-[12px] text-tertiary">该项目还没有可公开的稿件章节。</p>
                    ) : (
                        documents.map((document) => (
                            <article
                                key={document.id}
                                className="rounded-2xl border border-border bg-surface p-5 shadow-[0_1px_3px_rgba(0,0,0,0.04)] md:p-6"
                            >
                                <header className="flex flex-wrap items-center gap-1.5">
                                    <span className="rounded bg-border-subtle px-1.5 py-0.5 text-[10px] text-secondary">
                                        {DOC_KIND_LABELS[document.kind] ?? document.kind}
                                    </span>
                                    <h3 className="text-[16px] font-semibold text-foreground">
                                        {document.title || "未命名稿件"}
                                    </h3>
                                </header>

                                {document.sections.length === 0 ? (
                                    <p className="mt-3 text-[12px] text-tertiary">该稿件暂无章节内容。</p>
                                ) : (
                                    <div className="mt-4 space-y-6">
                                        {document.sections.map((section, index) => (
                                            <section key={`${section.key}-${index}`}>
                                                <h4 className="text-[13px] font-semibold text-foreground">
                                                    {section.title || `第 ${index + 1} 节`}
                                                </h4>
                                                <div className="note-prose mt-2 text-[13px] text-foreground">
                                                    {section.content.trim() ? (
                                                        <Markdown>{section.content}</Markdown>
                                                    ) : (
                                                        <p className="text-[12px] text-tertiary">
                                                            （本节暂无内容）
                                                        </p>
                                                    )}
                                                </div>
                                            </section>
                                        ))}
                                    </div>
                                )}
                            </article>
                        ))
                    )}
                </section>

                <hr className="my-8 border-border" />

                {/* 文献摘要列表 */}
                <section>
                    <h2 className="text-[15px] font-semibold text-foreground">
                        文献库
                        <span className="ml-1.5 text-[11px] font-normal text-tertiary">
                            {literature.length} 篇
                        </span>
                    </h2>
                    <p className="mt-1 text-[11px] text-tertiary">
                        公开快照只包含文献元数据与摘要，不含阅读状态、标签、备注与核验信息。
                    </p>

                    {literature.length === 0 ? (
                        <p className="mt-4 text-[12px] text-tertiary">该项目还没有可公开的文献条目。</p>
                    ) : (
                        <ol className="mt-4 space-y-3">
                            {literature.map((entry, index) => (
                                <li
                                    key={`${entry.citeKey}-${index}`}
                                    className="rounded-xl border border-border-subtle bg-surface px-4 py-3"
                                >
                                    <div className="flex flex-wrap items-start gap-1.5">
                                        <span className="mt-0.5 text-[11px] text-tertiary">
                                            {index + 1}.
                                        </span>
                                        {entry.citeKey && (
                                            <span className="rounded bg-border-subtle px-1.5 py-0.5 font-mono text-[10px] text-secondary">
                                                {entry.citeKey}
                                            </span>
                                        )}
                                        <span className="min-w-0 break-words text-[13px] font-medium text-foreground">
                                            {entry.title || "未命名文献"}
                                        </span>
                                    </div>
                                    <div className="mt-1 text-[11px] text-secondary">
                                        {authorsLine(entry.authors)}
                                        {entry.year ? `｜${entry.year}` : ""}
                                        {entry.venue ? `｜${entry.venue}` : ""}
                                    </div>
                                    <div className="mt-1 flex flex-wrap items-center gap-2.5 text-[11px]">
                                        {entry.doi && (
                                            <a
                                                href={`https://doi.org/${entry.doi}`}
                                                target="_blank"
                                                rel="noopener noreferrer"
                                                className="inline-flex items-center gap-0.5 text-accent hover:underline"
                                            >
                                                DOI: {entry.doi}
                                                <ExternalLink className="h-2.5 w-2.5" />
                                            </a>
                                        )}
                                        {entry.url && (
                                            <a
                                                href={entry.url}
                                                target="_blank"
                                                rel="noopener noreferrer"
                                                className="inline-flex items-center gap-0.5 text-accent hover:underline"
                                            >
                                                原文链接
                                                <ExternalLink className="h-2.5 w-2.5" />
                                            </a>
                                        )}
                                    </div>
                                    {entry.abstract && (
                                        <p className="mt-2 whitespace-pre-wrap break-words text-[12px] leading-relaxed text-secondary">
                                            <span className="mr-1 text-[10px] font-medium uppercase tracking-wide text-tertiary">
                                                摘要
                                            </span>
                                            {entry.abstract}
                                        </p>
                                    )}
                                </li>
                            ))}
                        </ol>
                    )}
                </section>

                <p className="mt-12 flex items-center justify-center gap-1 text-center text-[11px] text-tertiary">
                    <Lock className="h-3 w-3" />
                    MindBase 科研公开分享 · 只读快照，不包含成员、评论、动态与计划
                </p>
            </div>
        </article>
    );
}
