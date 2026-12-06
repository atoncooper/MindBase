"use client";

/**
 * 质量评价弹窗（plan/1.0.25 系统综述 P1 item 10）：自定义维度名 + 0-5 分 +
 * overall + notes，写入后端 quality 端点；同时展示该文献已有的全部评审评价。
 *
 * 后端：
 * - GET  /academic/projects/:id/screening/quality（项目内全部 appraisal）
 * - POST /academic/projects/:id/literature/:literatureId/quality
 *   body { dimensions: Record<string, number>, overall?, notes? }
 * 系统综述服务未配置时后端 503：只提示「未启用」，不影响文献库其它功能。
 */
import { useEffect, useMemo, useState } from "react";
import { Gauge, Loader2, Plus, Trash2 } from "lucide-react";
import {
    academicApi,
    isEndpointUnavailable,
    type AcademicLiteratureEntry,
    type AcademicQualityAppraisal,
} from "@/lib/api";
import { ErrorBanner, Modal, Pill, formatDateTime } from "./research-ui";

/** 0-5 分下拉的候选值（与后端校验一致）。 */
const SCORE_OPTIONS = [0, 1, 2, 3, 4, 5] as const;

/** 单次评价最多自定义维度数（防止误粘贴出超长表单）。 */
const MAX_DIMENSIONS = 20;

interface DimensionDraft {
    name: string;
    /** null = 未评分（提交时会被忽略） */
    score: number | null;
}

function latestAppraisal(
    existing: AcademicQualityAppraisal[],
    literatureId: string,
): AcademicQualityAppraisal | undefined {
    return existing
        .filter((item) => item.literatureId === literatureId)
        .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))[0];
}

/** 0-5 评分下拉。 */
function ScoreSelect({
    value,
    onChange,
    label,
}: {
    value: number | null;
    onChange: (score: number | null) => void;
    label: string;
}) {
    return (
        <select
            value={value === null ? "" : String(value)}
            onChange={(e) => onChange(e.target.value === "" ? null : Number(e.target.value))}
            aria-label={label}
            className="field h-8 w-[90px] shrink-0 py-0 text-[12px]"
        >
            <option value="">—</option>
            {SCORE_OPTIONS.map((option) => (
                <option key={option} value={option}>
                    {option} / 5
                </option>
            ))}
        </select>
    );
}

export function QualityAppraisalDialog({
    open,
    projectId,
    entry,
    existing,
    onClose,
    onSaved,
}: {
    open: boolean;
    projectId: string;
    entry: AcademicLiteratureEntry | null;
    /** 项目内全部已有评价（父组件加载；同一文献可能有多位 reviewer） */
    existing: AcademicQualityAppraisal[];
    onClose: () => void;
    onSaved: (appraisal: AcademicQualityAppraisal) => void;
}) {
    const [dimensions, setDimensions] = useState<DimensionDraft[]>([{ name: "", score: null }]);
    const [overall, setOverall] = useState<number | null>(null);
    const [notes, setNotes] = useState("");
    const [saving, setSaving] = useState(false);
    const [unavailable, setUnavailable] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [saved, setSaved] = useState<AcademicQualityAppraisal | null>(null);

    // 打开弹窗 / 切换文献时按最新一条已有评价预填（保存后父级刷新 existing 不覆盖草稿）。
    useEffect(() => {
        if (!open || !entry) return;
        const latest = latestAppraisal(existing, entry.id);
        /* eslint-disable react-hooks/set-state-in-effect -- 打开弹窗时按已有评价初始化表单 */
        setDimensions(
            latest && Object.keys(latest.dimensions).length > 0
                ? Object.entries(latest.dimensions).map(([name, score]) => ({ name, score }))
                : [{ name: "", score: null }],
        );
        setOverall(latest?.overall ?? null);
        setNotes(latest?.notes ?? "");
        setError(null);
        setUnavailable(false);
        setSaved(null);
        /* eslint-enable react-hooks/set-state-in-effect */
        // 只在「打开 / 切换文献」时预填一次；existing 变化不重填。
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [open, entry?.id]);

    /** 已有评价（含本次保存的结果，避免依赖父级刷新时序）。 */
    const appraisals = useMemo(() => {
        const base = entry
            ? existing
                  .filter((item) => item.literatureId === entry.id)
                  .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
            : [];
        if (!saved) return base;
        const reviewer = saved.reviewerUid ?? "";
        const index = base.findIndex((item) => (item.reviewerUid ?? "") === reviewer);
        if (index < 0) return [saved, ...base];
        return base.map((item, i) => (i === index ? saved : item));
    }, [entry, existing, saved]);

    function updateDimension(index: number, patch: Partial<DimensionDraft>) {
        setDimensions((current) =>
            current.map((item, i) => (i === index ? { ...item, ...patch } : item)),
        );
    }

    function addDimension() {
        setDimensions((current) =>
            current.length >= MAX_DIMENSIONS ? current : [...current, { name: "", score: null }],
        );
    }

    function removeDimension(index: number) {
        setDimensions((current) =>
            current.length <= 1 ? current : current.filter((_item, i) => i !== index),
        );
    }

    async function save() {
        if (!entry) return;
        const cleaned = dimensions
            .map((item) => ({ name: item.name.trim(), score: item.score }))
            .filter((item): item is { name: string; score: number } =>
                item.name.length > 0 && item.score !== null,
            );
        // 同名维度后者覆盖前者（后端 dimensions 是 Record<string, number>）。
        const payload: Record<string, number> = {};
        for (const item of cleaned) payload[item.name] = item.score;
        if (Object.keys(payload).length === 0) {
            setError("请至少填写一个维度名并评分（0-5）。");
            return;
        }
        setSaving(true);
        setError(null);
        setUnavailable(false);
        try {
            const appraisal = await academicApi.upsertQuality(projectId, entry.id, {
                dimensions: payload,
                ...(overall !== null ? { overall } : {}),
                ...(notes.trim() ? { notes: notes.trim() } : {}),
            });
            setSaved(appraisal);
            onSaved(appraisal);
        } catch (e) {
            if (isEndpointUnavailable(e)) setUnavailable(true);
            else setError(e instanceof Error ? e.message : "保存质量评价失败");
        } finally {
            setSaving(false);
        }
    }

    return (
        <Modal
            open={open}
            title="质量评价"
            icon={Gauge}
            onClose={onClose}
            width="max-w-[640px]"
        >
            <div className="space-y-3">
                <div className="rounded-lg bg-border-subtle/40 px-3 py-2">
                    <p className="text-[12px] font-medium text-foreground">
                        {entry ? `《${entry.title}》` : "未选择文献"}
                    </p>
                    <p className="mt-0.5 text-[11px] text-tertiary">
                        {entry ? `[${entry.citeKey}] 维度名可自定义（如随机化/盲法/样本量/统计），每项 0-5 分。` : ""}
                    </p>
                </div>

                {unavailable ? (
                    <p className="rounded-lg border border-border-subtle px-3 py-2.5 text-[12px] text-secondary">
                        质量评价后端未启用（系统综述 screening 服务未配置）。可继续使用文献库其它功能。
                    </p>
                ) : (
                    <>
                        {error && <ErrorBanner message={error} />}

                        {/* 已有评价列表 */}
                        <section className="rounded-lg border border-border-subtle">
                            <div className="flex items-center justify-between border-b border-border-subtle px-3 py-2">
                                <h4 className="text-[12px] font-semibold text-foreground">
                                    已有评价
                                    <span className="ml-1.5 text-[11px] font-normal text-tertiary">
                                        {appraisals.length} 条
                                    </span>
                                </h4>
                                <span className="text-[10px] text-tertiary">同一评审再次提交会覆盖旧评价</span>
                            </div>
                            {appraisals.length === 0 ? (
                                <p className="px-3 py-3 text-[11px] text-tertiary">
                                    该文献还没有质量评价，填写下方表单即可创建。
                                </p>
                            ) : (
                                <ul className="divide-y divide-border-subtle">
                                    {appraisals.map((appraisal, index) => (
                                        <li
                                            key={appraisal.id ?? `${appraisal.reviewerUid ?? "reviewer"}-${index}`}
                                            className="space-y-1 px-3 py-2"
                                        >
                                            <div className="flex flex-wrap items-center gap-1.5">
                                                <span className="text-[11px] font-medium text-secondary">
                                                    reviewer {appraisal.reviewerUid ? appraisal.reviewerUid.slice(0, 8) : "?"}
                                                </span>
                                                {typeof appraisal.overall === "number" && (
                                                    <Pill className="bg-accent-soft text-accent">
                                                        总评 {appraisal.overall} / 5
                                                    </Pill>
                                                )}
                                                {appraisal.updatedAt && (
                                                    <span className="text-[10px] text-tertiary">
                                                        {formatDateTime(appraisal.updatedAt)}
                                                    </span>
                                                )}
                                            </div>
                                            <div className="flex flex-wrap gap-1">
                                                {Object.entries(appraisal.dimensions).map(([name, score]) => (
                                                    <Pill key={name}>
                                                        {name} {score} / 5
                                                    </Pill>
                                                ))}
                                            </div>
                                            {appraisal.notes && (
                                                <p className="whitespace-pre-wrap text-[11px] text-secondary">
                                                    {appraisal.notes}
                                                </p>
                                            )}
                                        </li>
                                    ))}
                                </ul>
                            )}
                        </section>

                        {/* 评价表单 */}
                        <section className="space-y-2">
                            <div className="flex items-center justify-between">
                                <p className="text-[11px] font-medium text-tertiary">维度评分（0-5）</p>
                                <button
                                    type="button"
                                    onClick={addDimension}
                                    disabled={saving || dimensions.length >= MAX_DIMENSIONS}
                                    className="inline-flex items-center gap-0.5 rounded-full border border-border px-2.5 py-0.5 text-[10px] font-medium text-secondary transition-colors hover:bg-border-subtle hover:text-foreground disabled:opacity-40"
                                >
                                    <Plus className="h-2.5 w-2.5" />
                                    添加维度
                                </button>
                            </div>
                            <div className="space-y-1.5">
                                {dimensions.map((dimension, index) => (
                                    <div key={index} className="flex items-center gap-1.5">
                                        <input
                                            value={dimension.name}
                                            onChange={(e) => updateDimension(index, { name: e.target.value })}
                                            placeholder="维度名（如 随机化 / 盲法 / 样本量）"
                                            maxLength={40}
                                            disabled={saving}
                                            aria-label={`维度 ${index + 1} 名称`}
                                            className="field h-8 min-w-0 flex-1 py-0 text-[12px]"
                                        />
                                        <ScoreSelect
                                            value={dimension.score}
                                            onChange={(score) => updateDimension(index, { score })}
                                            label={`维度 ${index + 1} 评分`}
                                        />
                                        <button
                                            type="button"
                                            onClick={() => removeDimension(index)}
                                            disabled={saving || dimensions.length <= 1}
                                            aria-label="删除维度"
                                            className="grid h-7 w-7 shrink-0 place-items-center rounded-full text-tertiary transition-colors hover:bg-danger/10 hover:text-danger disabled:opacity-40"
                                        >
                                            <Trash2 className="h-3.5 w-3.5" />
                                        </button>
                                    </div>
                                ))}
                            </div>

                            <div className="flex flex-wrap items-center gap-3">
                                <label className="flex items-center gap-1.5 text-[11px] text-secondary">
                                    总评
                                    <ScoreSelect value={overall} onChange={setOverall} label="总评" />
                                </label>
                                <span className="text-[10px] text-tertiary">
                                    总评可选；填写后会同步到文献库的 qualityScore。
                                </span>
                            </div>

                            <label className="block text-[11px] text-secondary">
                                备注（可选）
                                <textarea
                                    value={notes}
                                    onChange={(e) => setNotes(e.target.value)}
                                    disabled={saving}
                                    rows={3}
                                    maxLength={2000}
                                    placeholder="评价依据、信息来源、偏倚风险说明…"
                                    className="field mt-1 w-full resize-y py-1.5 text-[12px]"
                                />
                            </label>

                            <div className="flex items-center justify-end gap-2">
                                <button
                                    type="button"
                                    onClick={onClose}
                                    className="rounded-full px-3 py-1.5 text-[12px] font-medium text-secondary transition-colors hover:bg-border-subtle hover:text-foreground"
                                >
                                    关闭
                                </button>
                                <button
                                    type="button"
                                    onClick={() => void save()}
                                    disabled={saving}
                                    className="inline-flex items-center gap-1 rounded-full bg-foreground px-3 py-1.5 text-[12px] font-medium text-surface transition-opacity hover:opacity-90 disabled:opacity-40"
                                >
                                    {saving && <Loader2 className="h-3 w-3 animate-spin" />}
                                    保存评价
                                </button>
                            </div>
                        </section>
                    </>
                )}
            </div>
        </Modal>
    );
}
