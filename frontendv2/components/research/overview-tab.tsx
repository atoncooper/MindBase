"use client";

/**
 * 概览 Tab（精简版）：只读项目基本信息 + AI 阶段建议（只读生成）
 * + 文献/稿件计数与项目备份入口。阶段步骤条已移除，仅展示当前阶段。
 *
 * 产品精简后本 Tab 不再提供阶段推进/状态确认、自动模式、门禁 checklist、
 * 执行计划勾选、下一步建议与 Autopilot 卡片；所有展示均为只读，
 * 写操作只保留「导出项目备份」与「AI 生成阶段建议」两个明确动作。
 */
import { useEffect, useState, type ReactNode } from "react";
import { Loader2, Sparkles, Wand2 } from "lucide-react";
import { Markdown } from "@/components/markdown";
import { academicApi, type AcademicProjectDetail, type AcademicStage } from "@/lib/api";
import {
    ErrorBanner,
    PAPER_TYPE_LABELS,
    STAGE_LABELS,
    SurfaceCard,
    formatDateTime,
} from "./research-ui";

/** 只读字段的统一样式：标签 + 值。 */
function InfoField({ label, children }: { label: string; children: ReactNode }) {
    return (
        <div className="min-w-0">
            <dt className="text-[11px] text-tertiary">{label}</dt>
            <dd className="mt-0.5 text-[12px] leading-relaxed break-words text-foreground">{children}</dd>
        </div>
    );
}

export function OverviewTab({
    detail,
    onChanged,
    onNavigate,
}: {
    detail: AcademicProjectDetail;
    onChanged: () => Promise<void>;
    onNavigate: (tab: "literature" | "writing") => void;
}) {
    const { project } = detail;
    const stage = project.stage;

    // AI 阶段建议（只读生成）：本地展示生成结果，onChanged 后由 detail.advice 同步。
    const [stageAdviceBusy, setStageAdviceBusy] = useState(false);
    const [stageAdviceError, setStageAdviceError] = useState<string | null>(null);
    const [stageAdviceNotice, setStageAdviceNotice] = useState<string | null>(null);
    const [stageAdviceOverride, setStageAdviceOverride] = useState<{
        stage: AcademicStage;
        text: string;
    } | null>(null);

    const [backupBusy, setBackupBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);

    // 切换阶段/项目时清空 AI 建议的临时结果与提示；展示始终以 detail.advice 为准。
    useEffect(() => {
        /* eslint-disable react-hooks/set-state-in-effect -- 切换阶段/项目时重置只读建议的本地提示与临时结果 */
        setStageAdviceOverride(null);
        setStageAdviceError(null);
        setStageAdviceNotice(null);
        /* eslint-enable react-hooks/set-state-in-effect */
    }, [stage, project.id]);

    // 本地刚生成的结果优先（detail 刷新完成前也能立即展示），否则读后端持久化的建议。
    const stageAdviceText =
        stageAdviceOverride?.stage === stage
            ? stageAdviceOverride.text
            : (detail.advice[stage] ?? "");

    /** 调 AI 生成当前阶段建议（后端持久化 advice[stage]），成功后刷新项目详情。 */
    async function generateStageAdvice() {
        setStageAdviceBusy(true);
        setStageAdviceError(null);
        setStageAdviceNotice(null);
        try {
            const result = await academicApi.generateStageAdvice(project.id, stage);
            if (!result.advice.trim()) {
                throw new Error("AI 返回了空建议，请重试");
            }
            setStageAdviceOverride({ stage: result.stage, text: result.advice });
            setStageAdviceNotice("AI 阶段建议已更新");
            await onChanged();
        } catch (e) {
            setStageAdviceError(e instanceof Error ? e.message : "生成阶段建议失败");
        } finally {
            setStageAdviceBusy(false);
        }
    }

    const downloadBackup = async () => {
        setBackupBusy(true);
        setError(null);
        try {
            const blob = await academicApi.downloadProjectBackup(project.id);
            const url = URL.createObjectURL(blob);
            const anchor = document.createElement("a");
            anchor.href = url;
            anchor.download = project.title + "-备份.json";
            anchor.click();
            URL.revokeObjectURL(url);
        } catch (e) {
            setError(e instanceof Error ? e.message : "导出项目备份失败");
        } finally {
            setBackupBusy(false);
        }
    };

    const objectives = project.objectives ?? [];
    const keywords = project.keywords ?? [];
    const contributions = project.contributions ?? [];

    return (
        <div className="space-y-4">
            {error && <ErrorBanner message={error} />}

            <section className="rounded-xl border border-border bg-surface px-5 py-5 sm:px-6" aria-label="项目进度">
                <div className="flex flex-wrap items-start justify-between gap-4">
                    <div>
                        <p className="text-[12px] text-secondary">当前研究阶段</p>
                        <h3 className="mt-1 text-[20px] font-semibold text-foreground">{STAGE_LABELS[stage]}</h3>
                        <p className="mt-1 text-[12px] text-secondary">最近更新 {formatDateTime(project.updatedAt)}</p>
                    </div>
                    <div className="flex gap-2">
                        <button type="button" onClick={() => onNavigate("literature")} className="rounded-lg border border-border px-3 py-2 text-left text-[12px] text-foreground hover:bg-border-subtle">
                            文献库 <span className="ml-1 text-secondary">{project.literatureCount} 篇</span>
                        </button>
                        <button type="button" onClick={() => onNavigate("writing")} className="rounded-lg border border-border px-3 py-2 text-left text-[12px] text-foreground hover:bg-border-subtle">
                            写作稿件 <span className="ml-1 text-secondary">{project.documentCount} 篇</span>
                        </button>
                    </div>
                </div>
            </section>

            {/* 项目基本信息（只读） */}
            <SurfaceCard>
                <h3 className="text-[13px] font-semibold text-foreground">项目基本信息</h3>
                <dl className="mt-2 grid grid-cols-1 gap-x-4 gap-y-2 sm:grid-cols-2">
                    <InfoField label="标题">{project.title}</InfoField>
                    <InfoField label="类型">{PAPER_TYPE_LABELS[project.paperType]}</InfoField>
                    <InfoField label="领域">{project.field || "未填写"}</InfoField>
                    <InfoField label="目标期刊">{project.targetJournal || "未填写"}</InfoField>
                    <InfoField label="截止日期">{project.deadline || "未设置"}</InfoField>
                </dl>

                <div className="mt-3 space-y-3 border-t border-border-subtle pt-3">
                    <InfoField label="研究问题">
                        {project.researchQuestion ? (
                            <p className="whitespace-pre-wrap">{project.researchQuestion}</p>
                        ) : (
                            <span className="text-tertiary">未填写</span>
                        )}
                    </InfoField>

                    <InfoField label="研究目标">
                        {objectives.length > 0 ? (
                            <ul className="space-y-0.5">
                                {objectives.map((item, index) => (
                                    <li key={index} className="flex items-start gap-1.5">
                                        <span className="mt-1.5 h-1 w-1 shrink-0 rounded-full bg-tertiary" />
                                        <span className="min-w-0">{item}</span>
                                    </li>
                                ))}
                            </ul>
                        ) : (
                            <span className="text-tertiary">未填写</span>
                        )}
                    </InfoField>

                    <InfoField label="关键词">
                        {keywords.length > 0 ? (
                            <span className="flex flex-wrap gap-1">
                                {keywords.map((item, index) => (
                                    <span
                                        key={index}
                                        className="rounded-full bg-border-subtle px-2 py-0.5 text-[11px] text-secondary"
                                    >
                                        {item}
                                    </span>
                                ))}
                            </span>
                        ) : (
                            <span className="text-tertiary">未填写</span>
                        )}
                    </InfoField>

                    <InfoField label="主要贡献">
                        {contributions.length > 0 ? (
                            <ul className="space-y-0.5">
                                {contributions.map((item, index) => (
                                    <li key={index} className="flex items-start gap-1.5">
                                        <span className="mt-1.5 h-1 w-1 shrink-0 rounded-full bg-tertiary" />
                                        <span className="min-w-0">{item}</span>
                                    </li>
                                ))}
                            </ul>
                        ) : (
                            <span className="text-tertiary">未填写</span>
                        )}
                    </InfoField>
                </div>
            </SurfaceCard>

            {/* 阶段建议（只读 AI 生成） */}
            <SurfaceCard>
                <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="flex items-center gap-1.5 text-[13px] font-semibold text-foreground">
                        <Sparkles className="h-3.5 w-3.5" />
                        「{STAGE_LABELS[stage]}」阶段建议（AI 生成）
                    </h3>
                    <button
                        type="button"
                        onClick={() => void generateStageAdvice()}
                        disabled={stageAdviceBusy}
                        className="inline-flex items-center gap-1 rounded-full border border-border px-3 py-1 text-[11px] font-medium text-foreground transition-colors hover:bg-border-subtle disabled:opacity-40"
                    >
                        {stageAdviceBusy ? (
                            <Loader2 className="h-3 w-3 animate-spin" />
                        ) : (
                            <Wand2 className="h-3 w-3" />
                        )}
                        {stageAdviceText.trim() ? "重新生成" : "AI 生成建议"}
                    </button>
                </div>
                <p className="mt-1 text-[12px] text-secondary">
                    由 AI 基于项目当前阶段状态（计划任务、门禁缺口、文献与稿件情况）生成，只读展示。
                </p>
                {stageAdviceError && (
                    <div className="mt-2">
                        <ErrorBanner
                            message={stageAdviceError}
                            onRetry={() => void generateStageAdvice()}
                        />
                    </div>
                )}
                {stageAdviceNotice && (
                    <p className="mt-1 text-[11px] text-success">{stageAdviceNotice}</p>
                )}
                {stageAdviceText.trim() ? (
                    <div className="mt-2 rounded-lg border border-border-subtle px-3 py-2.5">
                        <div className="md-body text-[12px] leading-relaxed">
                            <Markdown>{stageAdviceText}</Markdown>
                        </div>
                    </div>
                ) : (
                    <div className="mt-2 rounded-lg border border-dashed border-border-subtle px-3 py-6 text-center text-[12px] text-tertiary">
                        该阶段还没有 AI 建议。点击右上角「AI 生成建议」，基于当前项目状态生成。
                    </div>
                )}
                <p className="mt-2 text-[10px] text-tertiary">
                    由 AI 基于项目状态生成，不可手动编辑；重新生成会覆盖当前阶段建议。
                </p>
            </SurfaceCard>

            {/* 统计 + 备份 */}
            <div>
                <SurfaceCard>
                    <div className="text-[11px] text-tertiary">项目备份</div>
                    <button
                        type="button"
                        disabled={backupBusy}
                        onClick={() => void downloadBackup()}
                        className="mt-2 inline-flex items-center gap-1 rounded-full border border-border px-2.5 py-1 text-[11px] text-foreground disabled:opacity-40"
                    >
                        {backupBusy ? "导出中…" : "导出 JSON"}
                    </button>
                    <p className="mt-1 text-[10px] text-tertiary">项目/文献/稿件/事件审计导出</p>
                </SurfaceCard>
            </div>

            <p className="text-[11px] text-tertiary">
                创建于 {formatDateTime(project.createdAt)} · 最近更新 {formatDateTime(project.updatedAt)}
            </p>
        </div>
    );
}
