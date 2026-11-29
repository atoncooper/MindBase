"use client";

/**
 * 个人中心右侧的分区内容：B 站授权 / 会员订阅 / 用量额度 / 安全加载态。
 *
 * 全部使用 Google Account 风格的白色描边卡片；数据只来自 account-view
 * 已经拉取的 profile/security/membership/quota，不在这里发请求。
 */
import { useEffect, useMemo, useState } from "react";
import {
    AlertCircle,
    BarChart3,
    Check,
    ChevronLeft,
    ChevronRight,
    Coins,
    Crown,
    Gauge,
    Loader2,
    ShieldCheck,
    Sparkles,
    Tv,
} from "lucide-react";
import { cn } from "@/lib/utils";
import {
    quotaApi,
    type PayMembership,
    type PayTierInfo,
    type QuotaKindSummary,
    type QuotaSummary,
    type QuotaUsageHistory,
    type SecurityOverview,
} from "@/lib/api";
import {
    AccountCard,
    CardHeader,
    GoogleButton,
    GoogleLinkButton,
    MetaItem,
    ProgressBar,
    StatusChip,
} from "./account-ui";
import {
    formatCountdown,
    formatDate,
    formatTokens,
    formatYuanMicro,
    membershipTier,
    quotaPercent,
    QUOTA_KIND_LABELS,
    tierDisplayName,
} from "./account-utils";

/* ── B 站授权 ────────────────────────────────────────────────────── */

const BILIBILI_SCOPES = [
    { title: "收藏夹与视频列表", description: "用于选择要构建知识库的内容。" },
    { title: "视频标题、简介与封面", description: "用于生成可检索的知识条目。" },
    { title: "登录态与同步状态", description: "仅用于维持收藏夹同步，不修改 B 站数据。" },
];

export function BilibiliSection({
    security,
    onBind,
}: {
    security: SecurityOverview;
    onBind: () => void;
}) {
    const b = security.bilibili;
    const tone = b.valid ? "success" : b.bound ? "warning" : "neutral";
    const status = b.valid ? "可用" : b.bound ? "已失效" : "未绑定";
    const description =
        b.message ||
        (b.valid
            ? "授权正常，收藏夹同步可用。"
            : b.bound
              ? "当前授权已失效，重新绑定后即可继续同步。"
              : "尚未绑定 B 站账号，绑定后即可同步收藏夹。");

    return (
        <div className="w-full space-y-4">
            <AccountCard>
                <CardHeader
                    icon={<Tv className="h-5 w-5" />}
                    title="B 站账号"
                    description="用于同步收藏夹与视频列表。"
                    action={<StatusChip tone={tone}>{status}</StatusChip>}
                />
                <div className="px-5 pb-5">
                    <div className="flex items-center gap-3 rounded-lg bg-[#f8f9fa] p-3.5">
                        <span className="grid h-11 w-11 shrink-0 place-items-center rounded-full bg-[#fce8e6] text-[#d93025]">
                            <Tv className="h-5 w-5" />
                        </span>
                        <div className="min-w-0 flex-1">
                            <p className="truncate text-[13px] font-medium text-foreground">
                                {b.nickname || "未绑定 B 站账号"}
                            </p>
                            <p className="truncate text-[11px] text-secondary">
                                {b.mid ? `MID ${b.mid}` : "扫码后自动关联当前账户"}
                            </p>
                        </div>
                    </div>

                    <p className="mt-4 text-[12px] leading-relaxed text-secondary">{description}</p>

                    <div className="mt-4 flex flex-wrap items-center gap-2">
                        <GoogleButton
                            variant={b.valid ? "outlined" : "filled"}
                            onClick={onBind}
                        >
                            {b.valid ? "重新授权" : b.bound ? "重新绑定" : "扫码绑定"}
                        </GoogleButton>
                        {b.valid && (
                            <span className="text-[11px] text-tertiary">
                                授权有效，可随时重新扫码刷新
                            </span>
                        )}
                    </div>
                </div>
            </AccountCard>

            <AccountCard>
                <CardHeader
                    icon={<ShieldCheck className="h-5 w-5" />}
                    title="授权范围"
                    description="MindBase 只读取以下信息，不会修改你的 B 站数据。"
                />
                <ul className="space-y-3 px-5 pb-5 pt-1">
                    {BILIBILI_SCOPES.map((scope) => (
                        <li key={scope.title} className="flex items-start gap-3">
                            <span className="mt-0.5 grid h-6 w-6 shrink-0 place-items-center rounded-full bg-success/10 text-success">
                                <Check className="h-3.5 w-3.5" />
                            </span>
                            <span className="min-w-0">
                                <span className="block text-[13px] font-medium text-foreground">
                                    {scope.title}
                                </span>
                                <span className="block text-[12px] leading-relaxed text-secondary">
                                    {scope.description}
                                </span>
                            </span>
                        </li>
                    ))}
                </ul>
            </AccountCard>
        </div>
    );
}

/* ── 会员与订阅 ──────────────────────────────────────────────────── */

const DEFAULT_UPGRADE_BENEFITS = [
    "更高的每日 AI 调用额度",
    "会员优先调度队列",
    "更大的云盘空间",
    "Coding Plan 第三方编程套餐",
];

export function MembershipSection({
    membership,
    tiers,
}: {
    membership: PayMembership | null;
    tiers: PayTierInfo[];
}) {
    const tier = membershipTier(membership);
    const paid = tier === "VIP" || tier === "SVIP" || tier === "PROMAX";
    const info = tiers.find((t) => t.tier.toUpperCase() === tier);
    const expire =
        membership?.active && membership.expireAt
            ? formatDate(membership.expireAt, true)
            : "—";
    const benefits = info?.benefits?.length ? info.benefits : DEFAULT_UPGRADE_BENEFITS;

    return (
        <div className="space-y-4">
            <AccountCard>
                <div className="flex flex-col gap-4 p-5 sm:flex-row sm:items-start sm:justify-between">
                    <div className="flex items-start gap-4">
                        <span
                            className={cn(
                                "grid h-12 w-12 shrink-0 place-items-center rounded-full",
                                paid ? "bg-warning/10 text-warning" : "bg-accent-soft text-accent",
                            )}
                        >
                            <Crown className="h-6 w-6" />
                        </span>
                        <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-2">
                                <h2 className="text-[20px] font-medium leading-7 text-foreground">
                                    {tierDisplayName(tier)}
                                </h2>
                                <StatusChip tone={paid ? "success" : "neutral"}>
                                    {paid ? "生效中" : "未开通"}
                                </StatusChip>
                            </div>
                            <p className="mt-1 text-[12px] leading-relaxed text-secondary">
                                {paid
                                    ? `${expire} 到期${membership?.autoRenew ? " · 自动续费中" : ""}`
                                    : info?.tagline || "升级会员解锁更高额度、优先调度与更多权益。"}
                            </p>
                        </div>
                    </div>
                    <GoogleLinkButton
                        href="/membership"
                        variant={paid ? "outlined" : "filled"}
                        className="self-start"
                    >
                        {paid ? "管理订阅" : "升级会员"}
                    </GoogleLinkButton>
                </div>

                <dl className="grid grid-cols-2 gap-4 border-t border-border-subtle px-5 py-4 sm:grid-cols-4">
                    <MetaItem label="当前档位" value={tier} />
                    <MetaItem label="到期时间" value={paid ? expire : "—"} />
                    <MetaItem label="自动续费" value={membership?.autoRenew ? "已开启" : "未开启"} />
                    <MetaItem label="权益项" value={`${benefits.length} 项`} />
                </dl>
            </AccountCard>

            <AccountCard>
                <CardHeader
                    icon={<Sparkles className="h-5 w-5" />}
                    title="专属权益"
                    description={paid ? "当前档位包含的权益。" : "升级后即可解锁以下权益。"}
                />
                <ul className="grid gap-2 px-5 pb-5 pt-1 sm:grid-cols-2">
                    {benefits.map((benefit) => (
                        <li key={benefit} className="flex items-start gap-2.5">
                            <span className="mt-0.5 grid h-5 w-5 shrink-0 place-items-center rounded-full bg-success/10 text-success">
                                <Check className="h-3 w-3" />
                            </span>
                            <span className="text-[13px] leading-relaxed text-foreground">
                                {benefit}
                            </span>
                        </li>
                    ))}
                </ul>
            </AccountCard>

            <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg bg-accent-soft px-4 py-3">
                <p className="text-[12px] leading-relaxed text-[#041e49]">
                    会员开通、续费与订单记录统一在会员中心管理。
                </p>
                <GoogleLinkButton href="/membership" variant="text">
                    前往会员中心
                </GoogleLinkButton>
            </div>
        </div>
    );
}

/* ── 用量与额度 ──────────────────────────────────────────────────── */

/** 模型颜色：按区间模型总量排序后固定分配，跨日一致。 */
const MODEL_BAR_COLORS = [
    "#0b57d0",
    "#188038",
    "#d93025",
    "#f29900",
    "#9334e6",
    "#00838f",
    "#c5221f",
    "#5f6368",
];

interface UsagePeriod {
    kind: "month" | "year";
    year: number;
    month: number;
}

interface UsageBar {
    key: string;
    label: string;
    total: number;
    input: number;
    output: number;
    calls: number;
    costMicroYuan: number;
    models: Array<{ model: string; tokens: number }>;
}

function modelColor(model: string, index: number): string {
    if (model === "__none__") return "#9aa0a6";
    return MODEL_BAR_COLORS[index % MODEL_BAR_COLORS.length];
}

/**
 * 真实 token 消耗（与额度门禁无关）：月份/年份切换、模型分色堆叠柱、
 * 点击柱子看当天明细。直接内联在「用量与额度」分区，用户点开分区即可看到。
 */
function UsageInline() {
    const now = new Date();
    const currentYear = now.getFullYear();
    const currentMonth = now.getMonth() + 1;
    const [period, setPeriod] = useState<UsagePeriod>({
        kind: "month",
        year: currentYear,
        month: currentMonth,
    });
    const [history, setHistory] = useState<QuotaUsageHistory | null>(null);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const [selectedDay, setSelectedDay] = useState<string | null>(null);

    useEffect(() => {
        let cancelled = false;
        setLoading(true);
        setError(null);
        setSelectedDay(null);
        const request =
            period.kind === "month"
                ? quotaApi.getUsageHistoryPeriod({
                      month: period.year + "-" + String(period.month).padStart(2, "0"),
                  })
                : quotaApi.getUsageHistoryPeriod({ year: period.year });
        request
            .then((data) => {
                if (cancelled) return;
                setHistory(data);
            })
            .catch((err: unknown) => {
                if (!cancelled) setError(err instanceof Error ? err.message : "用量历史加载失败");
            })
            .finally(() => {
                if (!cancelled) setLoading(false);
            });
        return () => {
            cancelled = true;
        };
    }, [period]);

    const days = history?.days ?? [];
    const colors = useMemo(() => {
        const map = new Map<string, string>();
        (history?.models ?? []).forEach((item, index) => {
            map.set(item.model, modelColor(item.model, index));
        });
        return map;
    }, [history]);
    const totalTokensBytes = history?.totals
        ? history.totals.input_tokens + history.totals.output_tokens
        : 0;
    const activeDays = days.filter((day) => day.input_tokens + day.output_tokens > 0).length;
    const averageTokens = activeDays > 0 ? Math.round(totalTokensBytes / activeDays) : 0;

    const monthBars = useMemo<UsageBar[]>(() => {
        if (period.kind !== "year") return [];
        return Array.from({ length: 12 }, (_, index) => {
            const monthKey = String(index + 1).padStart(2, "0");
            const rows = days.filter((day) => day.day.slice(5, 7) === monthKey);
            const models = new Map<string, number>();
            let input = 0;
            let output = 0;
            let calls = 0;
            let cost = 0;
            for (const day of rows) {
                input += day.input_tokens;
                output += day.output_tokens;
                calls += day.calls;
                cost += day.cost_micro_yuan;
                for (const model of day.by_model ?? []) {
                    models.set(model.model, (models.get(model.model) ?? 0) + model.tokens);
                }
            }
            return {
                key: monthKey,
                label: index + 1 + "月",
                total: input + output,
                input,
                output,
                calls,
                costMicroYuan: cost,
                models: [...models.entries()].map(([model, tokens]) => ({ model, tokens })),
            };
        });
    }, [days, period.kind]);

    const bars = useMemo<UsageBar[]>(() => {
        if (period.kind === "year") return monthBars;
        return days.map((day) => ({
            key: day.day,
            label: String(Number(day.day.slice(8))),
            total: day.input_tokens + day.output_tokens,
            input: day.input_tokens,
            output: day.output_tokens,
            calls: day.calls,
            costMicroYuan: day.cost_micro_yuan,
            models: (day.by_model ?? []).map((model) => ({ model: model.model, tokens: model.tokens })),
        }));
    }, [days, monthBars, period.kind]);

    const maxBar = Math.max(1, ...bars.map((bar) => bar.total));
    const selected = selectedDay ? days.find((day) => day.day === selectedDay) : undefined;
    const periodLabel =
        period.kind === "month" ? period.year + " 年 " + period.month + " 月" : period.year + " 年";
    const atCurrent =
        period.kind === "month"
            ? period.year === currentYear && period.month === currentMonth
            : period.year === currentYear;

    const shiftPeriod = (delta: number) => {
        setPeriod((prev) => {
            if (prev.kind === "year") {
                return { ...prev, year: Math.min(currentYear, Math.max(2000, prev.year + delta)) };
            }
            const monthIndex = prev.year * 12 + (prev.month - 1) + delta;
            const year = Math.floor(monthIndex / 12);
            const month = (monthIndex % 12) + 1;
            if (year > currentYear || (year === currentYear && month > currentMonth)) return prev;
            return { ...prev, year, month };
        });
    };

    const updateYear = (year: number) => {
        setPeriod((prev) => {
            if (year > currentYear) return prev;
            const month = year === currentYear ? Math.min(prev.month, currentMonth) : prev.month;
            return { ...prev, year, month };
        });
    };

    const years = Array.from({ length: 6 }, (_, index) => currentYear - index);

    return (
        <AccountCard>
            <CardHeader
                icon={<BarChart3 className="h-5 w-5" />}
                title="真实用量"
                description="按 token 统计（输入 + 输出），与额度门禁无关；点击柱子看当天明细。"
            />
            <div className="px-5 pb-5">
                <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
                    <div className="inline-flex rounded-lg bg-[#f1f3f4] p-0.5">
                        {([
                            { kind: "month", label: "按月" },
                            { kind: "year", label: "按年" },
                        ] as const).map((item) => (
                            <button
                                key={item.kind}
                                type="button"
                                onClick={() => setPeriod((prev) => ({ ...prev, kind: item.kind }))}
                                className={cn(
                                    "rounded-md px-3 py-1.5 text-[12px] transition-colors",
                                    period.kind === item.kind
                                        ? "bg-surface text-foreground shadow-sm"
                                        : "text-secondary hover:text-foreground",
                                )}
                            >
                                {item.label}
                            </button>
                        ))}
                    </div>
                    <div className="flex items-center gap-1.5">
                        <button
                            type="button"
                            aria-label="上一周期"
                            onClick={() => shiftPeriod(-1)}
                            className="grid h-8 w-8 place-items-center rounded-full text-secondary transition-colors hover:bg-[#f1f3f4]"
                        >
                            <ChevronLeft className="h-4 w-4" />
                        </button>
                        <select
                            aria-label="选择年份"
                            value={period.year}
                            onChange={(event) => updateYear(Number(event.target.value))}
                            className="h-8 rounded-lg border border-border bg-surface px-2 text-[12px] text-foreground outline-none"
                        >
                            {years.map((year) => (
                                <option key={year} value={year}>
                                    {year} 年
                                </option>
                            ))}
                        </select>
                        {period.kind === "month" && (
                            <select
                                aria-label="选择月份"
                                value={period.month}
                                onChange={(event) =>
                                    setPeriod((prev) => ({ ...prev, month: Number(event.target.value) }))
                                }
                                className="h-8 rounded-lg border border-border bg-surface px-2 text-[12px] text-foreground outline-none"
                            >
                                {Array.from({ length: 12 }, (_, index) => index + 1).map((month) => (
                                    <option
                                        key={month}
                                        value={month}
                                        disabled={
                                            period.year === currentYear && month > currentMonth
                                        }
                                    >
                                        {month} 月
                                    </option>
                                ))}
                            </select>
                        )}
                        <span className="min-w-[82px] text-center text-[11px] text-tertiary">
                            {periodLabel}
                        </span>
                        <button
                            type="button"
                            aria-label="下一周期"
                            onClick={() => shiftPeriod(1)}
                            disabled={atCurrent}
                            className="grid h-8 w-8 place-items-center rounded-full text-secondary transition-colors hover:bg-[#f1f3f4] disabled:opacity-30"
                        >
                            <ChevronRight className="h-4 w-4" />
                        </button>
                    </div>
                </div>

                {loading ? (
                    <div className="flex items-center gap-2 rounded-lg bg-[#f8f9fa] px-4 py-4 text-[12px] text-secondary">
                        <Loader2 className="h-3.5 w-3.5 animate-spin" /> 正在加载用量…
                    </div>
                ) : error ? (
                    <div className="rounded-lg bg-[#f8f9fa] px-4 py-4 text-[12px] leading-relaxed text-secondary">
                        用量历史暂时不可用：{error}
                    </div>
                ) : bars.length === 0 ? (
                    <div className="rounded-lg bg-[#f8f9fa] px-4 py-4 text-[12px] leading-relaxed text-secondary">
                        该周期还没有 token 消耗记录。
                    </div>
                ) : (
                    <div className="space-y-5">
                        <div className="grid gap-4 sm:grid-cols-3">
                            <div>
                                <div className="text-[11px] text-tertiary">区间消耗</div>
                                <div className="mt-1 text-[28px] font-normal leading-none tabular-nums text-foreground">
                                    {formatTokens(totalTokensBytes)}
                                </div>
                                <div className="mt-1 text-[11px] text-tertiary">
                                    输入 {formatTokens(history?.totals?.input_tokens ?? 0)} · 输出{" "}
                                    {formatTokens(history?.totals?.output_tokens ?? 0)}
                                </div>
                            </div>
                            <div>
                                <div className="text-[11px] text-tertiary">活跃天数 / 日均</div>
                                <div className="mt-1 text-[28px] font-normal leading-none tabular-nums text-foreground">
                                    {activeDays} <span className="text-[14px] text-tertiary">天</span>
                                </div>
                                <div className="mt-1 text-[11px] text-tertiary">
                                    日均 {formatTokens(averageTokens)}
                                </div>
                            </div>
                            <div>
                                <div className="text-[11px] text-tertiary">调用次数</div>
                                <div className="mt-1 text-[28px] font-normal leading-none tabular-nums text-foreground">
                                    {formatTokens(history?.totals?.calls ?? 0)}
                                </div>
                                <div className="mt-1 text-[11px] text-tertiary">
                                    成本 {formatYuanMicro(history?.totals?.cost_micro_yuan ?? 0)}
                                </div>
                            </div>
                        </div>

                        <div className="border-t border-border-subtle pt-4">
                            <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-[11px] text-tertiary">
                                <span>{period.kind === "month" ? "每日用量（按模型堆叠）" : "每月用量（按模型堆叠）"}</span>
                                <span>点击柱子查看{period.kind === "month" ? "当天" : "该月"}明细</span>
                            </div>
                            <div className="flex h-44 items-end gap-1" aria-label="用量柱状图">
                                {bars.map((bar, index) => {
                                    const height = Math.max(3, Math.round((bar.total / maxBar) * 160));
                                    const active =
                                        period.kind === "month"
                                            ? selectedDay === bar.key
                                            : false;
                                    const segments =
                                        bar.models.length > 0
                                            ? bar.models
                                            : [{ model: "__none__", tokens: bar.total }];
                                    return (
                                        <button
                                            key={bar.key}
                                            type="button"
                                            onClick={() => {
                                                if (period.kind === "year") {
                                                    setPeriod((prev) => ({
                                                        ...prev,
                                                        kind: "month",
                                                        month: Number(bar.key),
                                                    }));
                                                } else {
                                                    setSelectedDay((prev) => (prev === bar.key ? null : bar.key));
                                                }
                                            }}
                                            title={
                                                bar.label +
                                                " · " +
                                                formatTokens(bar.total) +
                                                " tokens · " +
                                                bar.calls +
                                                " 次调用"
                                            }
                                            className={cn(
                                                "group flex min-w-0 flex-1 flex-col items-center justify-end rounded-t outline-none transition-opacity focus-visible:ring-2 focus-visible:ring-accent/40",
                                                active ? "opacity-100" : "opacity-90 hover:opacity-100",
                                            )}
                                        >
                                            <span
                                                className="flex w-full flex-col-reverse overflow-hidden rounded-t"
                                                style={{ height }}
                                            >
                                                {segments.map((segment, segmentIndex) => (
                                                    <span
                                                        key={segment.model}
                                                        className="block w-full"
                                                        style={{
                                                            height:
                                                                bar.total > 0
                                                                    ? (segment.tokens / bar.total) * 100 + "%"
                                                                    : "0%",
                                                            backgroundColor:
                                                                colors.get(segment.model) ??
                                                                modelColor(segment.model, segmentIndex),
                                                        }}
                                                    />
                                                ))}
                                            </span>
                                            <span
                                                className={cn(
                                                    "mt-1 flex h-3 w-full items-center justify-center truncate text-[9px] leading-none",
                                                    active ? "text-foreground" : "text-tertiary",
                                                )}
                                            >
                                                {period.kind === "year" || index % 2 === 0 ? bar.label : ""}
                                            </span>
                                        </button>
                                    );
                                })}
                            </div>
                        </div>

                        {period.kind === "month" && selected && (
                            <div className="rounded-xl border border-border-subtle bg-[#f8f9fa] px-4 py-3">
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                    <div>
                                        <div className="text-[12px] font-medium text-foreground">
                                            {selected.day} 用量
                                        </div>
                                        <div className="mt-0.5 text-[11px] text-tertiary">
                                            {formatTokens(selected.input_tokens + selected.output_tokens)} tokens ·{" "}
                                            {selected.calls} 次调用 · 成本{" "}
                                            {formatYuanMicro(selected.cost_micro_yuan)}
                                        </div>
                                    </div>
                                    <div className="flex gap-3 text-[11px] text-secondary">
                                        <span>输入 {formatTokens(selected.input_tokens)}</span>
                                        <span>输出 {formatTokens(selected.output_tokens)}</span>
                                    </div>
                                </div>
                                {(selected.by_model?.length ?? 0) > 0 && (
                                    <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1">
                                        {selected.by_model!.map((model) => (
                                            <span
                                                key={model.model}
                                                className="inline-flex items-center gap-1 text-[11px] text-secondary"
                                            >
                                                <span
                                                    className="inline-block h-2 w-2 rounded-sm"
                                                    style={{
                                                        backgroundColor:
                                                            colors.get(model.model) ||
                                                            modelColor(model.model, 0),
                                                    }}
                                                />
                                                {model.model} · {formatTokens(model.tokens)}
                                            </span>
                                        ))}
                                    </div>
                                )}
                            </div>
                        )}

                        {(history?.models?.length ?? 0) > 0 && (
                            <div className="border-t border-border-subtle pt-4">
                                <div className="mb-2 text-[11px] text-tertiary">模型颜色</div>
                                <div className="flex flex-wrap gap-x-4 gap-y-1.5">
                                    {history!.models.slice(0, 8).map((model, index) => (
                                        <span
                                            key={model.model}
                                            className="inline-flex items-center gap-1.5 text-[11px] text-secondary"
                                        >
                                            <span
                                                className="inline-block h-2.5 w-2.5 rounded-sm"
                                                style={{
                                                    backgroundColor:
                                                        colors.get(model.model) ??
                                                        modelColor(model.model, index),
                                                }}
                                            />
                                            <span className="max-w-[180px] truncate" title={model.model}>
                                                {model.model}
                                            </span>
                                        </span>
                                    ))}
                                </div>
                            </div>
                        )}
                    </div>
                )}
            </div>
        </AccountCard>
    );
}

export function QuotaSection({ quota }: { quota: QuotaSummary | null }) {
    if (!quota) {
        return (
            <div className="space-y-4">
                <AccountCard>
                    <CardHeader
                        icon={<Gauge className="h-5 w-5" />}
                        title="用量与额度"
                        description="每日 0 点（Asia/Shanghai）重置。"
                    />
                    <div className="px-5 pb-5">
                        <div className="rounded-lg bg-[#f8f9fa] px-4 py-4 text-[12px] leading-relaxed text-secondary">
                            额度摘要暂时不可用（/quota/summary 未返回）；下方的真实 token 消耗仍可直接查看。
                        </div>
                    </div>
                </AccountCard>
                <UsageInline />
            </div>
        );
    }

    if (!quota.enabled) {
        return (
            <div className="space-y-4">
                <AccountCard>
                    <CardHeader
                        icon={<Gauge className="h-5 w-5" />}
                        title="用量与额度"
                        description="每日 0 点（Asia/Shanghai）重置。"
                    />
                    <div className="px-5 pb-5">
                        <div className="rounded-lg bg-[#f8f9fa] px-4 py-4 text-[12px] leading-relaxed text-secondary">
                            当前未启用额度限制（quota.enabled=false）；token 消费照常记账，以下为真实消耗。
                        </div>
                    </div>
                </AccountCard>
                <UsageInline />
            </div>
        );
    }

    const day = quota.windows?.find((w) => w.window === "day");
    const percent = day?.usedPercent ?? 0;
    const unlimited = day ? day.limit < 0 : false;
    const remaining = day?.remainingPercent ?? Math.max(0, 100 - percent);
    const tone = percent >= 100 ? "danger" : percent >= 80 ? "warning" : "info";
    const cost = quota.cost;

    return (
        <div className="space-y-4">
            {quota.tierSource === "fallback" && (
                <div className="flex items-start gap-2.5 rounded-lg bg-warning/10 px-4 py-3 text-[12px] leading-relaxed text-warning">
                    <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                    <span>
                        会员权益同步失败，当前按免费档展示额度。恢复后会自动按实际档位生效。
                    </span>
                </div>
            )}

            <div className="grid gap-4 md:grid-cols-2">
                <AccountCard>
                    <CardHeader
                        icon={<Gauge className="h-5 w-5" />}
                        title="今日概览"
                        description={`${day ? formatCountdown(day.resetAt) : "—"} · 每日 0 点重置`}
                    />
                    <div className="px-5 pb-5">
                        <div className="flex items-end justify-between gap-3">
                            <div className="flex items-baseline gap-2">
                                <span
                                    className={cn(
                                        "text-[38px] font-normal leading-none tabular-nums",
                                        percent >= 100
                                            ? "text-danger"
                                            : percent >= 80
                                              ? "text-warning"
                                              : "text-foreground",
                                    )}
                                >
                                    {percent}%
                                </span>
                                <span className="text-[12px] text-secondary">AI token 已用</span>
                            </div>
                            <span className="pb-1 text-[11px] tabular-nums text-tertiary">
                                {day
                                    ? unlimited
                                        ? "不限量"
                                        : formatTokens(day.used) + "/" + formatTokens(day.limit)
                                    : "—"}
                            </span>
                        </div>
                        <ProgressBar value={percent} tone={tone} className="mt-3" />
                        <p className="mt-3 text-[11px] text-secondary">
                            {unlimited ? "当前档位不限量" : `剩余 ${remaining}%`}
                        </p>
                        <dl className="mt-4 grid grid-cols-2 gap-4 border-t border-border-subtle pt-3">
                            <MetaItem label="已用 token" value={day ? formatTokens(day.used) : "—"} />
                            <MetaItem
                                label="剩余 token"
                                value={
                                    day
                                        ? unlimited
                                            ? "不限量"
                                            : formatTokens(Math.max(0, day.limit - day.used))
                                        : "—"
                                }
                            />
                        </dl>
                    </div>
                </AccountCard>

                <AccountCard>
                    <CardHeader
                        icon={<Coins className="h-5 w-5" />}
                        title="今日成本"
                        action={
                            cost.level === "L1" ? (
                                <StatusChip tone="warning">省流模式</StatusChip>
                            ) : undefined
                        }
                    />
                    <div className="space-y-3 px-5 pb-5">
                        {[
                            {
                                label: "已产生",
                                value: formatYuanMicro(cost.microYuan),
                                hint: "全能力合计",
                            },
                            {
                                label: "用量状态",
                                value: cost.level === "L1" ? "L1 省流" : "L0 全量",
                                hint: "按当日 token 额度百分比切换",
                            },
                            {
                                label: "成本熔断",
                                value: cost.guardEnabled ? formatYuanMicro(cost.guardMicroYuan) : "未启用",
                                hint: cost.guardEnabled ? "token 窗口之外的兜底" : "token 窗口为主口径",
                            },
                        ].map((row) => (
                            <div
                                key={row.label}
                                className="flex items-center justify-between gap-3 border-b border-border-subtle pb-2.5 last:border-0 last:pb-0"
                            >
                                <div className="min-w-0">
                                    <p className="text-[13px] text-foreground">{row.label}</p>
                                    <p className="text-[11px] text-secondary">{row.hint}</p>
                                </div>
                                <p className="shrink-0 text-[16px] tabular-nums text-foreground">
                                    {row.value}
                                </p>
                            </div>
                        ))}
                    </div>
                </AccountCard>
            </div>

            <AccountCard>
                <CardHeader
                    icon={<BarChart3 className="h-5 w-5" />}
                    title="各能力用量"
                    description="按 token 统计；所有能力共享同一额度池，失败与重试不消耗。"
                />
                <div className="px-5 pb-3">
                    {quota.kinds.length === 0 ? (
                        <p className="py-4 text-[12px] text-secondary">暂无可统计的额度项。</p>
                    ) : (
                        quota.kinds.map((kind, index) => (
                            <QuotaKindRow
                                key={kind.kind}
                                kind={kind}
                                last={index === quota.kinds.length - 1}
                            />
                        ))
                    )}
                </div>
            </AccountCard>

            <UsageInline />

            <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg bg-[#f8f9fa] px-4 py-3">
                <p className="text-[12px] leading-relaxed text-secondary">
                    额度按 token 计量：5 小时滚动 + 每日 0 点 + 每月 1 日；成本按价格快照折算，仅供参考。
                </p>
                <GoogleLinkButton href="/quota" variant="text">
                    打开完整用量页
                </GoogleLinkButton>
            </div>
        </div>
    );
}

function QuotaKindRow({ kind, last }: { kind: QuotaKindSummary; last: boolean }) {
    const label = QUOTA_KIND_LABELS[kind.kind] ?? kind.kind;
    const percent = quotaPercent(kind);
    const tone = percent >= 100 ? "danger" : percent >= 80 ? "warning" : "info";

    return (
        <div className={cn("py-3", !last && "border-b border-border-subtle")}>
            <div className="flex items-baseline justify-between gap-3">
                <span className="text-[13px] font-medium text-foreground">{label}</span>
                <span
                    className={cn(
                        "text-[11px] tabular-nums",
                        percent >= 100 ? "text-danger" : "text-secondary",
                    )}
                >
                    {formatTokens(kind.used)} token · 占今日 {percent}%
                </span>
            </div>
            <ProgressBar value={percent} tone={tone} className="mt-2" />
        </div>
    );
}

/* ── 安全信息加载态 ──────────────────────────────────────────────── */

export function SecurityPending() {
    return (
        <AccountCard>
            <div className="flex items-start gap-3 p-5">
                <span className="grid h-10 w-10 shrink-0 place-items-center rounded-full bg-accent-soft text-accent">
                    <Loader2 className="h-5 w-5 animate-spin" />
                </span>
                <div className="min-w-0">
                    <h2 className="text-[15px] font-medium text-foreground">
                        正在检查账户安全信息…
                    </h2>
                    <p className="mt-1 text-[12px] leading-relaxed text-secondary">
                        B 站授权状态需要实时校验，通常需要几秒钟；其他资料不受影响。
                    </p>
                </div>
            </div>
        </AccountCard>
    );
}

export function SecurityUnavailable({
    error,
    onRetry,
}: {
    error: string | null;
    onRetry: () => void;
}) {
    return (
        <AccountCard>
            <div className="flex items-start gap-3 p-5">
                <span className="grid h-10 w-10 shrink-0 place-items-center rounded-full bg-danger/10 text-danger">
                    <AlertCircle className="h-5 w-5" />
                </span>
                <div className="min-w-0">
                    <h2 className="text-[15px] font-medium text-foreground">
                        安全信息暂时不可用
                    </h2>
                    <p className="mt-1 break-words text-[12px] leading-relaxed text-secondary">
                        {error || "无法获取安全信息，请稍后重试。"}
                    </p>
                    <GoogleButton variant="outlined" onClick={onRetry} className="mt-4">
                        重试
                    </GoogleButton>
                </div>
            </div>
        </AccountCard>
    );
}
