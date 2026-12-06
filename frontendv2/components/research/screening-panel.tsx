"use client";

/**
 * 系统综述面板（plan/1.0.25 P1）：纳排标准编辑 + PRISMA 计数 + 双人 reviewer 提示。
 *
 * 后端：GET/POST /academic/projects/:id/screening/criteria、GET /academic/projects/:id/prisma。
 * 端点未就绪时只展示「后端未启用」，不阻塞文献库其它功能。
 * 每条文献的 include/exclude/maybe 判定在文献列表行内（那里需要 decisions 状态）。
 */
import { useCallback, useEffect, useState } from "react";
import { Check, ClipboardList, Loader2, Save, Users } from "lucide-react";
import {
    academicApi,
    isEndpointUnavailable,
    type AcademicPrismaFlow,
    type AcademicScreeningCriteria,
} from "@/lib/api";
import { ErrorBanner } from "./research-ui";

const PRISMA_CARDS: Array<{ key: keyof AcademicPrismaFlow; label: string; hint: string; tone: string }> = [
    { key: "identified", label: "识别", hint: "检索命中/导入", tone: "text-foreground" },
    { key: "deduplicated", label: "去重后", hint: "去掉重复记录", tone: "text-foreground" },
    { key: "screened", label: "已筛", hint: "标题摘要+全文", tone: "text-accent" },
    { key: "included", label: "纳入", hint: "进入综述", tone: "text-success" },
    { key: "excluded", label: "排除", hint: "附排除原因", tone: "text-danger" },
    { key: "fullTextAssessed", label: "全文评估", hint: "进入全文阶段", tone: "text-foreground" },
    { key: "fullTextExcluded", label: "全文排除", hint: "全文阶段排除", tone: "text-danger" },
    { key: "awaiting", label: "待判定", hint: "尚无决定", tone: "text-warning" },
];

function parseLines(value: string): string[] {
    return value
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
}

function parseUids(value: string): string[] {
    return value
        .split(/[,，、;；\s]+/)
        .map((item) => item.trim())
        .filter(Boolean);
}

export function ScreeningPanel({
    projectId,
    refreshToken,
    onNotice,
}: {
    projectId: string;
    /** 判定写操作后递增，用于刷新 PRISMA 计数 */
    refreshToken: number;
    onNotice: (message: string) => void;
}) {
    const [criteria, setCriteria] = useState<AcademicScreeningCriteria | null>(null);
    const [includeDraft, setIncludeDraft] = useState("");
    const [excludeDraft, setExcludeDraft] = useState("");
    const [reviewersDraft, setReviewersDraft] = useState("");
    const [prisma, setPrisma] = useState<AcademicPrismaFlow | null>(null);
    const [loading, setLoading] = useState(true);
    const [unavailable, setUnavailable] = useState(false);
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [prismaError, setPrismaError] = useState<string | null>(null);

    const loadCriteria = useCallback(async () => {
        try {
            const next = await academicApi.getScreeningCriteria(projectId);
            setCriteria(next);
            setIncludeDraft((next?.include ?? []).join("\n"));
            setExcludeDraft((next?.exclude ?? []).join("\n"));
            setReviewersDraft((next?.reviewerUids ?? []).join(", "));
            setUnavailable(false);
        } catch (e) {
            if (isEndpointUnavailable(e)) {
                setUnavailable(true);
            } else {
                setError(e instanceof Error ? e.message : "加载纳排标准失败");
            }
        } finally {
            setLoading(false);
        }
    }, [projectId]);

    const loadPrisma = useCallback(async () => {
        try {
            setPrisma(await academicApi.getPrisma(projectId));
            setPrismaError(null);
        } catch (e) {
            if (isEndpointUnavailable(e)) {
                setUnavailable(true);
            } else {
                setPrismaError(e instanceof Error ? e.message : "加载 PRISMA 计数失败");
            }
        }
    }, [projectId]);

    useEffect(() => {
        // eslint-disable-next-line react-hooks/set-state-in-effect -- 切换项目时重置面板状态
        setLoading(true);
        setCriteria(null);
        setPrisma(null);
        setUnavailable(false);
        setError(null);
        setPrismaError(null);
        void loadCriteria();
    }, [loadCriteria]);

    useEffect(() => {
        if (refreshToken < 0) return;
        // eslint-disable-next-line react-hooks/set-state-in-effect -- 判定写入后刷新 PRISMA（异步加载）
        void loadPrisma();
    }, [loadPrisma, refreshToken]);

    async function saveCriteria() {
        setSaving(true);
        setError(null);
        try {
            const next = await academicApi.saveScreeningCriteria(projectId, {
                include: parseLines(includeDraft),
                exclude: parseLines(excludeDraft),
                reviewerUids: parseUids(reviewersDraft),
            });
            setCriteria(next);
            setUnavailable(false);
            onNotice("纳排标准已保存");
        } catch (e) {
            if (isEndpointUnavailable(e)) {
                setUnavailable(true);
            } else {
                setError(e instanceof Error ? e.message : "保存纳排标准失败");
            }
        } finally {
            setSaving(false);
        }
    }

    const reviewers = parseUids(reviewersDraft);

    return (
        <section className="rounded-xl border border-border-subtle bg-surface p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="flex items-center gap-1.5 text-[13px] font-semibold text-foreground">
                    <ClipboardList className="h-3.5 w-3.5" />
                    系统综述（PRISMA）
                </h3>
                <span className="text-[11px] text-tertiary">
                    纳排标准 + 双人筛选 + 流程图计数
                </span>
            </div>

            {unavailable ? (
                <p className="mt-3 rounded-lg bg-border-subtle/40 px-3 py-2 text-[11px] text-tertiary">
                    系统综述后端未启用（端点不存在或服务未部署），当前仅支持普通文献库操作。
                </p>
            ) : loading ? (
                <div className="mt-3 flex items-center gap-1.5 text-[12px] text-secondary">
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    加载纳排标准…
                </div>
            ) : (
                <div className="mt-3 space-y-3">
                    {error && (
                        <ErrorBanner
                            message={error}
                            onRetry={() => {
                                setError(null);
                                void loadCriteria();
                            }}
                        />
                    )}

                    {/* PRISMA 计数卡片 */}
                    <div>
                        <div className="flex flex-wrap items-center justify-between gap-1">
                            <p className="text-[11px] font-medium text-tertiary">PRISMA 流程计数</p>
                            <button
                                type="button"
                                onClick={() => void loadPrisma()}
                                className="rounded-full border border-border px-2.5 py-0.5 text-[10px] font-medium text-secondary transition-colors hover:bg-border-subtle hover:text-foreground"
                            >
                                刷新计数
                            </button>
                        </div>
                        {prismaError ? (
                            <p className="mt-1 text-[11px] text-danger">{prismaError}</p>
                        ) : (
                            <div className="mt-1.5 grid grid-cols-2 gap-1.5 sm:grid-cols-4">
                                {PRISMA_CARDS.map((card) => (
                                    <div
                                        key={card.key}
                                        className="rounded-lg border border-border-subtle px-2.5 py-1.5"
                                        title={card.hint}
                                    >
                                        <div className={`text-[16px] font-semibold leading-tight ${card.tone}`}>
                                            {prisma ? prisma[card.key] : "—"}
                                        </div>
                                        <div className="text-[10px] text-tertiary">
                                            {card.label} · {card.hint}
                                        </div>
                                    </div>
                                ))}
                            </div>
                        )}
                    </div>

                    {/* 纳排标准 */}
                    <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
                        <label className="text-[11px] text-secondary">
                            纳入标准（每行一条）
                            <textarea
                                value={includeDraft}
                                onChange={(e) => setIncludeDraft(e.target.value)}
                                rows={4}
                                disabled={saving}
                                placeholder="例如：2020 年后发表的同行评议期刊论文"
                                className="field mt-1 w-full resize-y py-1.5 text-[12px]"
                            />
                        </label>
                        <label className="text-[11px] text-secondary">
                            排除标准（每行一条）
                            <textarea
                                value={excludeDraft}
                                onChange={(e) => setExcludeDraft(e.target.value)}
                                rows={4}
                                disabled={saving}
                                placeholder="例如：非英文、会议摘要、无法获取全文"
                                className="field mt-1 w-full resize-y py-1.5 text-[12px]"
                            />
                        </label>
                    </div>

                    <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
                        <label className="min-w-0 flex-1 text-[11px] text-secondary">
                            <span className="inline-flex items-center gap-1">
                                <Users className="h-3 w-3" />
                                双人 reviewer UID（逗号分隔；留空 = 仅项目 owner）
                            </span>
                            <input
                                value={reviewersDraft}
                                onChange={(e) => setReviewersDraft(e.target.value)}
                                disabled={saving}
                                placeholder="uid-a, uid-b"
                                className="field mt-1 h-9 w-full py-0 text-[12px]"
                            />
                        </label>
                        <button
                            type="button"
                            onClick={() => void saveCriteria()}
                            disabled={saving}
                            className="inline-flex h-9 shrink-0 items-center justify-center gap-1.5 rounded-full bg-foreground px-4 text-[12px] font-medium text-surface transition-opacity hover:opacity-90 disabled:opacity-40"
                        >
                            {saving ? (
                                <Loader2 className="h-3 w-3 animate-spin" />
                            ) : (
                                <Save className="h-3 w-3" />
                            )}
                            保存纳排标准
                        </button>
                    </div>

                    <div className="rounded-lg bg-border-subtle/40 px-3 py-2 text-[11px] text-secondary">
                        <p className="flex items-start gap-1.5">
                            <Check className="mt-0.5 h-3 w-3 shrink-0 text-success" />
                            <span>
                                双人筛选：在 reviewer UID 中加入第二位评审后，两位 reviewer 分别登录标注同一条文献；
                                列表行会显示全部 reviewer 的判定。纳入建议双人一致，排除必须填写原因。
                                {reviewers.length > 0
                                    ? ` 当前已配置 ${reviewers.length} 位评审：${reviewers.join("、")}`
                                    : " 当前仅项目 owner 可筛选。"}
                            </span>
                        </p>
                        {criteria?.updatedAt && (
                            <p className="mt-1 text-[10px] text-tertiary">
                                纳排标准更新于 {new Date(criteria.updatedAt).toLocaleString()}
                            </p>
                        )}
                    </div>
                </div>
            )}
        </section>
    );
}
