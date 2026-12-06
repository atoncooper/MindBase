"use client";

/**
 * 系统综述单条文献的筛选判定弹窗：阶段（标题摘要 / 全文）+ include/exclude/maybe +
 * 排除原因；同时展示该文献已有的全部 reviewer 判定（双人筛选提示）。
 *
 * 后端：POST /academic/projects/:id/literature/:literatureId/screening
 * body { stage, decision, reason? }；reviewerUid 由后端取请求者 uid。
 */
import { useEffect, useState } from "react";
import { Check, Loader2, X } from "lucide-react";
import {
    academicApi,
    isEndpointUnavailable,
    type AcademicLiteratureEntry,
    type AcademicScreeningDecision,
    type AcademicScreeningDecisionValue,
    type AcademicScreeningStage,
} from "@/lib/api";
import { ErrorBanner, Modal } from "./research-ui";

const STAGE_OPTIONS: Array<{ value: AcademicScreeningStage; label: string }> = [
    { value: "title_abstract", label: "标题摘要筛选" },
    { value: "full_text", label: "全文筛选" },
];

const DECISION_OPTIONS: Array<{
    value: AcademicScreeningDecisionValue;
    label: string;
    activeClass: string;
}> = [
    { value: "include", label: "纳入", activeClass: "bg-success text-white" },
    { value: "maybe", label: "待定", activeClass: "bg-warning text-white" },
    { value: "exclude", label: "排除", activeClass: "bg-danger text-white" },
];

const DECISION_LABELS: Record<AcademicScreeningDecisionValue, string> = {
    include: "纳入",
    exclude: "排除",
    maybe: "待定",
};

export function ScreeningDecisionDialog({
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
    /** 该文献已有的全部 reviewer 判定 */
    existing: AcademicScreeningDecision[];
    onClose: () => void;
    onSaved: (decision: AcademicScreeningDecision) => void;
}) {
    const [stage, setStage] = useState<AcademicScreeningStage>("title_abstract");
    const [decision, setDecision] = useState<AcademicScreeningDecisionValue>("include");
    const [reason, setReason] = useState("");
    const [busy, setBusy] = useState(false);
    const [unavailable, setUnavailable] = useState(false);
    const [error, setError] = useState<string | null>(null);

    useEffect(() => {
        if (!open) return;
        // eslint-disable-next-line react-hooks/set-state-in-effect -- 每次打开弹窗重置表单
        setStage("title_abstract");
        setDecision("include");
        setReason("");
        setError(null);
        setUnavailable(false);
    }, [open, entry?.id]);

    async function submit() {
        if (!entry) return;
        if (decision === "exclude" && !reason.trim()) {
            setError("选择「排除」时必须填写排除原因（PRISMA 要求可追溯）");
            return;
        }
        setBusy(true);
        setError(null);
        try {
            const saved = await academicApi.decideScreening(projectId, entry.id, {
                stage,
                decision,
                ...(reason.trim() ? { reason: reason.trim() } : {}),
            });
            onSaved(saved);
            onClose();
        } catch (e) {
            if (isEndpointUnavailable(e)) {
                setUnavailable(true);
            } else {
                setError(e instanceof Error ? e.message : "保存筛选判定失败");
            }
        } finally {
            setBusy(false);
        }
    }

    return (
        <Modal
            open={open}
            title={entry ? `筛选判定：${entry.citeKey}` : "筛选判定"}
            icon={Check}
            onClose={onClose}
            width="max-w-[620px]"
        >
            <div className="space-y-3">
                {unavailable && (
                    <p className="rounded-lg bg-border-subtle/40 px-3 py-2 text-[11px] text-tertiary">
                        系统综述后端未启用（端点不存在或服务未部署），暂时无法记录筛选判定。
                    </p>
                )}
                {entry && (
                    <div className="rounded-lg border border-border-subtle px-3 py-2">
                        <p className="text-[13px] font-medium text-foreground">《{entry.title}》</p>
                        <p className="mt-0.5 text-[11px] text-secondary">
                            {entry.authors.slice(0, 6).join(", ") || "作者未知"}
                            {entry.year ? `｜${entry.year}` : ""}
                            {entry.venue ? `｜${entry.venue}` : ""}
                        </p>
                    </div>
                )}

                {error && <ErrorBanner message={error} />}

                <div>
                    <p className="text-[11px] font-medium text-tertiary">筛选阶段</p>
                    <div className="mt-1 flex flex-wrap gap-1.5">
                        {STAGE_OPTIONS.map((option) => (
                            <button
                                key={option.value}
                                type="button"
                                onClick={() => setStage(option.value)}
                                disabled={busy}
                                className={
                                    stage === option.value
                                        ? "rounded-full bg-foreground px-3 py-1 text-[12px] font-medium text-surface"
                                        : "rounded-full border border-border px-3 py-1 text-[12px] font-medium text-secondary transition-colors hover:bg-border-subtle hover:text-foreground"
                                }
                            >
                                {option.label}
                            </button>
                        ))}
                    </div>
                </div>

                <div>
                    <p className="text-[11px] font-medium text-tertiary">判定</p>
                    <div className="mt-1 flex flex-wrap gap-1.5">
                        {DECISION_OPTIONS.map((option) => (
                            <button
                                key={option.value}
                                type="button"
                                onClick={() => setDecision(option.value)}
                                disabled={busy}
                                className={
                                    decision === option.value
                                        ? `rounded-full px-3 py-1 text-[12px] font-medium ${option.activeClass}`
                                        : "rounded-full border border-border px-3 py-1 text-[12px] font-medium text-secondary transition-colors hover:bg-border-subtle hover:text-foreground"
                                }
                            >
                                {option.label}
                            </button>
                        ))}
                    </div>
                </div>

                <label className="block text-[11px] text-secondary">
                    排除原因{decision === "exclude" ? "（必填）" : "（可选）"}
                    <textarea
                        value={reason}
                        onChange={(e) => setReason(e.target.value)}
                        rows={3}
                        disabled={busy}
                        maxLength={500}
                        placeholder="例如：研究人群不符 / 非同行评议 / 无法获取全文"
                        className="field mt-1 w-full resize-y py-1.5 text-[12px]"
                    />
                </label>

                {existing.length > 0 && (
                    <div className="rounded-lg border border-border-subtle px-3 py-2">
                        <p className="text-[11px] font-medium text-tertiary">
                            已有判定（{existing.length} 位 reviewer）
                        </p>
                        <ul className="mt-1 space-y-0.5">
                            {existing.map((item, index) => (
                                <li key={item.id ?? `${item.reviewerUid}-${index}`} className="text-[11px] text-secondary">
                                    <span className="font-mono text-[10px] text-tertiary">
                                        {item.reviewerUid ?? "reviewer"}
                                    </span>
                                    {" · "}
                                    {item.stage === "full_text" ? "全文" : "标题摘要"}
                                    {" · "}
                                    <span
                                        className={
                                            item.decision === "include"
                                                ? "text-success"
                                                : item.decision === "exclude"
                                                  ? "text-danger"
                                                  : "text-warning"
                                        }
                                    >
                                        {DECISION_LABELS[item.decision] ?? item.decision}
                                    </span>
                                    {item.reason ? `（${item.reason}）` : ""}
                                </li>
                            ))}
                        </ul>
                    </div>
                )}

                <div className="flex items-center justify-end gap-2 pt-1">
                    <button
                        type="button"
                        onClick={onClose}
                        className="rounded-full px-3 py-1.5 text-[12px] font-medium text-secondary transition-colors hover:bg-border-subtle hover:text-foreground"
                    >
                        取消
                    </button>
                    <button
                        type="button"
                        onClick={() => void submit()}
                        disabled={busy || unavailable || !entry}
                        className="inline-flex items-center gap-1.5 rounded-full bg-accent px-3 py-1.5 text-[12px] font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-40"
                    >
                        {busy ? <Loader2 className="h-3 w-3 animate-spin" /> : <Check className="h-3 w-3" />}
                        保存判定
                    </button>
                </div>
            </div>
        </Modal>
    );
}

/** 供列表行内渲染判定徽标的小组件（纯展示）。 */
export function DecisionPill({
    decision,
    compact,
}: {
    decision: AcademicScreeningDecisionValue;
    compact?: boolean;
}) {
    const styles =
        decision === "include"
            ? "bg-success/10 text-success"
            : decision === "exclude"
              ? "bg-danger/10 text-danger"
              : "bg-warning/10 text-warning";
    return (
        <span
            className={`inline-flex items-center gap-0.5 rounded-full px-1.5 py-0.5 text-[10px] font-medium ${styles}`}
            title={compact ? DECISION_LABELS[decision] : undefined}
        >
            {decision === "include" ? <Check className="h-2.5 w-2.5" /> : decision === "exclude" ? <X className="h-2.5 w-2.5" /> : null}
            {DECISION_LABELS[decision]}
        </span>
    );
}
