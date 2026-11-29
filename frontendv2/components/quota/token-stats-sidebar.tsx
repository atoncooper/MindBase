"use client";

/**
 * TokenStatsSidebar - 右侧「Token 统计」抽屉。
 *
 * 数据源：
 *  - GET /quota/usage/history?days=14（按日输入/输出 token、模型与用途拆分、区间合计）；
 *  - 复用调用方已拉取的 GET /quota/summary（5h/日/月窗口百分比、今日成本、Coding Plan）。
 *
 * 老后端没有 history 端点时降级为 summary-only 模式（只显示额度卡片 + 提示），
 * 不阻塞聊天也不报错。图表全部手写 SVG（不引入图表依赖）：折线趋势（悬停
 * 显示当日输入/输出/合计/成本）、模型占比环形图（>6 个模型改横向条形）、
 * 用途横向条形。Esc / 点击遮罩关闭，打开时锁定滚动并把焦点移入抽屉。
 */
import { useEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
import { BarChart3, ChartLine, RefreshCw, X } from "lucide-react";
import {
  quotaApi,
  requestErrorStatus,
  type QuotaSummary,
  type QuotaUsageHistory,
  type QuotaUsageHistoryDay,
  type QuotaUsageHistoryModel,
  type QuotaUsageHistoryPurpose,
  type QuotaWindowState,
} from "@/lib/api";
import { cn } from "@/lib/utils";

const HISTORY_DAYS = 14;

type SeriesMode = "input" | "output" | "combined";

const SERIES: Record<
  SeriesMode,
  { label: string; color: string; value: (day: QuotaUsageHistoryDay) => number }
> = {
  input: { label: "输入", color: "var(--color-accent)", value: (day) => day.input_tokens },
  output: { label: "输出", color: "var(--color-success)", value: (day) => day.output_tokens },
  combined: { label: "输入+输出", color: "var(--color-foreground)", value: (day) => day.input_tokens + day.output_tokens },
};

/** 主题 token 优先；模型超过 4 个时补两个品牌色区分。 */
const SERIES_COLORS = [
  "var(--color-accent)",
  "var(--color-success)",
  "var(--color-warning)",
  "var(--color-danger)",
  "#af52de",
  "#5ac8fa",
  "var(--color-tertiary)",
];

/** 用量账本 purpose → 中文展示名（与 quota-view 的 kind 文案保持一致）。 */
const PURPOSE_LABELS: Record<string, string> = {
  chat: "AI 问答",
  chat_anon: "AI 问答（未登录）",
  chat_images: "聊天图片附件",
  generate: "出题",
  grade: "批改",
  kg_build: "知识图谱构建",
  vectorize: "视频向量化",
  ocr: "OCR 识别",
  board: "AI 补全",
  coding_plan: "Coding Plan",
  task_quiz_active: "定时出题",
  academic_analysis: "科研分析",
  academic_validation: "学术校验",
  academic_export: "导出/投稿包",
  academic_experiment: "后台实验",
  office_export: "Word/Excel/PPT 导出",
};

function formatTokens(tokens: number): string {
  if (!Number.isFinite(tokens)) return "0";
  if (tokens < 0) return "不限";
  if (tokens >= 100_000_000) return (tokens / 100_000_000).toFixed(2) + " 亿";
  if (tokens >= 10_000) {
    const wan = tokens / 10_000;
    return (wan >= 1_000 ? Math.round(wan) : Math.round(wan * 10) / 10) + " 万";
  }
  return Math.max(0, Math.round(tokens)).toLocaleString("zh-CN");
}

function formatYuan(microYuan: number): string {
  const yuan = microYuan / 1e6;
  return `¥${yuan > 0 && yuan < 0.01 ? yuan.toFixed(4) : yuan.toFixed(2)}`;
}

function shortDay(day: string): string {
  return day.length >= 10 ? day.slice(5) : day;
}

function niceMax(value: number): number {
  if (!Number.isFinite(value) || value <= 10) return 10;
  const exp = 10 ** Math.floor(Math.log10(value));
  const norm = value / exp;
  const step = norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10;
  return step * exp;
}

function windowOf(summary: QuotaSummary | null | undefined, target: "five_hour" | "day" | "month"): QuotaWindowState | undefined {
  return summary?.windows?.find((w) => w.window === target);
}

function percentText(state: QuotaWindowState | undefined, enforced = true): string {
  // 额度门禁关闭时窗口百分比无意义：只统计消费，不展示 0% 的假额度。
  if (!enforced) return "不限";
  if (!state) return "—";
  if (state.limit < 0) return "不限";
  return `${state.usedPercent ?? 0}%`;
}

function percentTone(value: number | undefined): string {
  if (value === undefined) return "text-foreground";
  if (value >= 100) return "text-danger";
  if (value >= 80) return "text-warning";
  return "text-foreground";
}

function windowHint(state: QuotaWindowState | undefined, enforced = true): string {
  if (!enforced) return "额度限制未启用，仅统计消费";
  if (!state) return "摘要不可用";
  if (state.limit < 0) return "当前不限量";
  return `${formatTokens(state.used)} / ${formatTokens(state.limit)} token`;
}

export interface TokenStatsSidebarProps {
  open: boolean;
  onClose: () => void;
  /** 已拉取的 /quota/summary；缺失时只展示历史与今日数据 */
  summary?: QuotaSummary | null;
}

export function TokenStatsSidebar({ open, onClose, summary }: TokenStatsSidebarProps) {
  const [history, setHistory] = useState<QuotaUsageHistory | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [historyMissing, setHistoryMissing] = useState(false);
  const [reloadToken, setReloadToken] = useState(0);
  const [mode, setMode] = useState<SeriesMode>("combined");
  const [hoverIndex, setHoverIndex] = useState<number | null>(null);
  const panelRef = useRef<HTMLElement | null>(null);
  const closeRef = useRef<HTMLButtonElement | null>(null);

  // 打开时拉取历史（每次打开刷新一次；失败不阻塞 summary 卡片）。首次加载
  // 没有数据可展示，骨架屏由派生状态推出，不在 effect 内同步 setState。
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    quotaApi
      .getUsageHistory(HISTORY_DAYS)
      .then((res) => {
        if (cancelled) return;
        setHistory(res);
        setError(null);
        setHistoryMissing(!res.enabled);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        // 老后端没有该端点 → summary-only 模式；其它错误显示可重试横幅。
        if (requestErrorStatus(err) === 404) setHistoryMissing(true);
        else setError(err instanceof Error ? err.message : "用量历史加载失败");
      });
    return () => {
      cancelled = true;
    };
  }, [open, reloadToken]);

  // 无障碍：Esc 关闭、Tab 焦点圈定、打开时锁定背景滚动并聚焦关闭按钮。
  useEffect(() => {
    if (!open) return;
    const previousFocus = typeof document !== "undefined" ? (document.activeElement as HTMLElement | null) : null;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const focusTimer = window.setTimeout(() => closeRef.current?.focus(), 0);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        onClose();
        return;
      }
      if (event.key !== "Tab" || !panelRef.current) return;
      const focusables = panelRef.current.querySelectorAll<HTMLElement>(
        'button:not([disabled]), [href], input, select, textarea, [tabindex]:not([tabindex="-1"])',
      );
      if (focusables.length === 0) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement;
      const insidePanel = active instanceof Node && panelRef.current.contains(active);
      if (event.shiftKey && (active === first || !insidePanel)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      window.clearTimeout(focusTimer);
      document.removeEventListener("keydown", onKeyDown);
      document.body.style.overflow = previousOverflow;
      previousFocus?.focus?.();
    };
  }, [open, onClose]);

  if (!open) return null;

  // 首次打开（尚无历史）显示骨架屏；重开时静默刷新，先展示旧数据。
  const loading = history === null && error === null && !historyMissing;
  const days = history?.days ?? [];
  const models = history?.models ?? [];
  const purposes = history?.purposes ?? [];
  const totals = history?.totals;
  const today = days.length > 0 ? days[days.length - 1] : null;
  const chartDays = days.slice(-HISTORY_DAYS);
  const hasData = chartDays.length > 0;
  const summaryOnly = historyMissing || (history !== null && !history.enabled);
  const fiveHour = windowOf(summary, "five_hour");
  const dayWindow = windowOf(summary, "day");
  const monthWindow = windowOf(summary, "month");
  const codingPlan = summary?.codingPlan;
  // summary.enabled=false 只代表「不限额」，历史消费照常展示；窗口百分比一律按
  // 不限量处理（见 percentText/windowHint 的 enforced 参数）。
  const quotaEnforced = summary?.enabled !== false;
  const todayCost = today ? today.cost_micro_yuan : (summary?.cost.microYuan ?? 0);
  const totalTokens = totals ? totals.input_tokens + totals.output_tokens : 0;

  return (
    <div className="fixed inset-0 z-[90]">
      <div className="absolute inset-0 bg-black/20" onClick={onClose} aria-hidden="true" />
      <aside
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="token-stats-title"
        className="absolute right-0 top-0 flex h-full w-[560px] max-w-[96vw] flex-col border-l border-border bg-surface pt-[env(safe-area-inset-top)] shadow-[-8px_0_30px_rgba(0,0,0,0.12)]"
      >
        <div className="flex items-center gap-2.5 border-b border-border-subtle px-4 py-3">
          <ChartLine className="h-4 w-4 shrink-0 text-secondary" aria-hidden="true" />
          <div className="min-w-0 flex-1">
            <h2 id="token-stats-title" className="text-[14px] font-medium text-foreground">
              Token 统计
            </h2>
            <p className="mt-0.5 text-[11px] text-tertiary">近 {HISTORY_DAYS} 天 · Asia/Shanghai 自然日</p>
          </div>
          <button
            ref={closeRef}
            type="button"
            onClick={onClose}
            aria-label="关闭 Token 统计"
            className="grid h-9 w-9 shrink-0 place-items-center rounded-full text-tertiary transition-colors hover:bg-border-subtle hover:text-foreground sm:h-8 sm:w-8"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4 pb-[max(1rem,env(safe-area-inset-bottom))]">
          {loading ? (
            <>
              <p className="sr-only" role="status">
                正在加载用量统计…
              </p>
              <LoadingSkeleton />
            </>
          ) : (
            <div className="space-y-4">
              {error && (
                <div
                  role="alert"
                  className="flex items-start gap-2 rounded-xl border border-danger/30 bg-danger/5 px-3 py-2.5 text-[12px] leading-relaxed text-danger"
                >
                  <span className="min-w-0 flex-1">用量历史加载失败：{error}</span>
                  <button
                    type="button"
                    onClick={() => {
                      setError(null);
                      setReloadToken((value) => value + 1);
                    }}
                    className="inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-1 font-medium transition-colors hover:bg-danger/10"
                  >
                    <RefreshCw className="h-3 w-3" aria-hidden="true" />
                    重试
                  </button>
                </div>
              )}

              {summary && !summary.enabled && (
                <div className="rounded-xl border border-border-subtle bg-background px-3 py-2.5 text-[12px] leading-relaxed text-secondary">
                  额度限制未启用（quota.enabled=false）：当前不限量，以下为真实 token 消费统计。
                </div>
              )}

              {summaryOnly && (
                <div className="rounded-xl border border-border-subtle bg-background px-3 py-2.5 text-[12px] leading-relaxed text-secondary">
                  历史用量暂不可用（后端未部署该接口）。以下展示当前额度与今日汇总。
                </div>
              )}

              <section aria-label="用量概览" className="grid grid-cols-2 gap-2">
                <StatCard
                  label="今日 token"
                  value={formatTokens(today ? today.input_tokens + today.output_tokens : 0)}
                  hint={
                    today
                      ? `输入 ${formatTokens(today.input_tokens)} · 输出 ${formatTokens(today.output_tokens)}`
                      : "暂无今日记录"
                  }
                />
                <StatCard
                  label="今日成本"
                  value={formatYuan(todayCost)}
                  hint={today ? `调用 ${today.calls} 次` : "按模型单价快照折算"}
                />
                <StatCard
                  label="5 小时窗口"
                  value={percentText(fiveHour, quotaEnforced)}
                  hint={windowHint(fiveHour, quotaEnforced)}
                  tone={quotaEnforced ? percentTone(fiveHour?.usedPercent ?? undefined) : "text-foreground"}
                />
                <StatCard
                  label="今日额度"
                  value={percentText(dayWindow, quotaEnforced)}
                  hint={windowHint(dayWindow, quotaEnforced)}
                  tone={quotaEnforced ? percentTone(dayWindow?.usedPercent ?? undefined) : "text-foreground"}
                />
                <StatCard
                  label="本月额度"
                  value={percentText(monthWindow, quotaEnforced)}
                  hint={windowHint(monthWindow, quotaEnforced)}
                  tone={quotaEnforced ? percentTone(monthWindow?.usedPercent ?? undefined) : "text-foreground"}
                />
                <StatCard
                  label="Coding Plan"
                  value={formatTokens(codingPlan?.dayTokens ?? 0)}
                  hint={`本月 ${formatTokens(codingPlan?.monthTokens ?? 0)} · 由你的套餐支付`}
                />
              </section>

              {!summary && (
                <p className="text-[11px] leading-relaxed text-tertiary">
                  额度摘要暂不可用（/quota/summary 未返回），窗口百分比与 Coding Plan 用量以 0 展示。
                </p>
              )}

              {hasData ? (
                <>
                  <section className="rounded-xl border border-border-subtle bg-surface p-3" aria-label="Token 趋势">
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="min-w-0">
                        <h3 className="text-[13px] font-medium text-foreground">近 {HISTORY_DAYS} 天 token 趋势</h3>
                        <p className="mt-0.5 text-[11px] text-tertiary">悬停查看当日输入 / 输出 / 合计与成本</p>
                      </div>
                      <div
                        role="group"
                        aria-label="切换趋势口径"
                        className="flex items-center gap-0.5 rounded-lg bg-border-subtle p-0.5"
                      >
                        {(Object.keys(SERIES) as SeriesMode[]).map((key) => (
                          <button
                            key={key}
                            type="button"
                            aria-pressed={mode === key}
                            onClick={() => setMode(key)}
                            className={cn(
                              "rounded-md px-2 py-1 text-[11px] transition-colors",
                              mode === key
                                ? "bg-surface font-medium text-foreground shadow-sm"
                                : "text-secondary hover:text-foreground",
                            )}
                          >
                            {SERIES[key].label}
                          </button>
                        ))}
                      </div>
                    </div>
                    <div className="mt-2">
                      <UsageLineChart
                        days={chartDays}
                        mode={mode}
                        hoverIndex={hoverIndex}
                        onHoverIndex={setHoverIndex}
                      />
                    </div>
                    {totals && (
                      <p className="mt-1 text-[11px] leading-relaxed text-tertiary">
                        近 {HISTORY_DAYS} 天合计：输入 {formatTokens(totals.input_tokens)} · 输出{" "}
                        {formatTokens(totals.output_tokens)} · 合计 {formatTokens(totalTokens)} tokens ·{" "}
                        {totals.calls} 次调用 · {formatYuan(totals.cost_micro_yuan)}
                      </p>
                    )}
                  </section>

                  <section className="rounded-xl border border-border-subtle bg-surface p-3" aria-label="模型用量">
                    <h3 className="text-[13px] font-medium text-foreground">模型用量</h3>
                    <p className="mt-0.5 text-[11px] text-tertiary">近 {HISTORY_DAYS} 天按模型汇总的 token 占比</p>
                    <div className="mt-3">
                      {models.length === 0 ? (
                        <p className="py-4 text-center text-[12px] text-tertiary">暂无模型用量</p>
                      ) : models.length <= 6 ? (
                        <ModelDonut models={models} />
                      ) : (
                        <ModelBars models={models} />
                      )}
                    </div>
                  </section>

                  <section className="rounded-xl border border-border-subtle bg-surface p-3" aria-label="用途用量">
                    <h3 className="text-[13px] font-medium text-foreground">用途用量</h3>
                    <p className="mt-0.5 text-[11px] text-tertiary">近 {HISTORY_DAYS} 天按业务用途拆分的 token</p>
                    <div className="mt-3">
                      {purposes.length === 0 ? (
                        <p className="py-4 text-center text-[12px] text-tertiary">暂无用途用量</p>
                      ) : (
                        <PurposeBars purposes={purposes} />
                      )}
                    </div>
                  </section>
                </>
              ) : !error && !summaryOnly ? (
                <EmptyHistory />
              ) : null}
            </div>
          )}
        </div>

        <div className="border-t border-border-subtle px-4 py-2.5 text-[11px] leading-relaxed text-tertiary">
          数据来自用量账本（ai_usage_daily），按调用当时的单价快照折算；Coding Plan 用量由你的第三方套餐支付，不计入平台额度。
        </div>
      </aside>
    </div>
  );
}

/* ── 统计卡片 ─────────────────────────────────────────────────────── */

function StatCard({
  label,
  value,
  hint,
  tone = "text-foreground",
}: {
  label: string;
  value: string;
  hint?: string;
  tone?: string;
}) {
  return (
    <div className="rounded-xl border border-border-subtle bg-background px-3 py-2.5">
      <div className="text-[11px] text-tertiary">{label}</div>
      <div className={cn("mt-1 text-[18px] font-medium leading-none tabular-nums", tone)}>{value}</div>
      {hint && <div className="mt-1 text-[10px] leading-snug text-tertiary">{hint}</div>}
    </div>
  );
}

/* ── 折线趋势（手写 SVG） ─────────────────────────────────────────── */

function UsageLineChart({
  days,
  mode,
  hoverIndex,
  onHoverIndex,
}: {
  days: QuotaUsageHistoryDay[];
  mode: SeriesMode;
  hoverIndex: number | null;
  onHoverIndex: (index: number | null) => void;
}) {
  const width = 520;
  const height = 200;
  const left = 46;
  const right = 12;
  const top = 16;
  const bottom = 26;
  const plotWidth = width - left - right;
  const plotHeight = height - top - bottom;
  const series = SERIES[mode];
  const values = days.map(series.value);
  const maxValue = niceMax(Math.max(1, ...values));
  const xFor = (index: number) =>
    days.length <= 1 ? left + plotWidth / 2 : left + (index * plotWidth) / (days.length - 1);
  const yFor = (value: number) => top + plotHeight - (value / maxValue) * plotHeight;
  const linePath = values
    .map((value, index) => `${index === 0 ? "M" : "L"}${xFor(index).toFixed(1)},${yFor(value).toFixed(1)}`)
    .join(" ");
  const areaPath = `${linePath} L${xFor(days.length - 1).toFixed(1)},${top + plotHeight} L${left.toFixed(1)},${top + plotHeight} Z`;
  const activeIndex = hoverIndex !== null && hoverIndex >= 0 && hoverIndex < days.length ? hoverIndex : null;
  const active = activeIndex !== null ? days[activeIndex] : null;
  const ticks = [0, maxValue / 2, maxValue];
  const labelIndexes = [...new Set([0, Math.floor((days.length - 1) / 2), days.length - 1])];

  const handleMove = (event: ReactMouseEvent<SVGSVGElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width <= 0) return;
    const viewX = ((event.clientX - rect.left) / rect.width) * width;
    const ratio = (viewX - left) / plotWidth;
    const index = Math.round(ratio * Math.max(1, days.length - 1));
    onHoverIndex(Math.min(days.length - 1, Math.max(0, index)));
  };

  return (
    <div className="relative">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="w-full"
        role="img"
        aria-label={`近 ${days.length} 天 ${series.label} token 趋势折线图`}
        onMouseMove={handleMove}
        onMouseLeave={() => onHoverIndex(null)}
      >
        {ticks.map((tick) => (
          <g key={tick}>
            <line
              x1={left}
              x2={width - right}
              y1={yFor(tick)}
              y2={yFor(tick)}
              stroke="var(--color-border-subtle)"
              strokeDasharray={tick === 0 ? undefined : "3 3"}
            />
            <text
              x={left - 6}
              y={yFor(tick) + 3}
              textAnchor="end"
              fontSize="9"
              fill="var(--color-tertiary)"
            >
              {formatTokens(tick)}
            </text>
          </g>
        ))}

        <path d={areaPath} fill={series.color} opacity="0.08" />
        <path d={linePath} fill="none" stroke={series.color} strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />

        {activeIndex !== null && (
          <>
            <line
              x1={xFor(activeIndex)}
              x2={xFor(activeIndex)}
              y1={top}
              y2={top + plotHeight}
              stroke="var(--color-border)"
              strokeDasharray="3 3"
            />
            <circle cx={xFor(activeIndex)} cy={yFor(values[activeIndex])} r="3.5" fill={series.color} stroke="var(--color-surface)" strokeWidth="1.5" />
          </>
        )}

        {labelIndexes.map((index) => (
          <text
            key={index}
            x={xFor(index)}
            y={height - 8}
            textAnchor={index === 0 ? "start" : index === days.length - 1 ? "end" : "middle"}
            fontSize="9"
            fill="var(--color-tertiary)"
          >
            {shortDay(days[index]?.day ?? "")}
          </text>
        ))}
      </svg>

      {active && (
        <div
          className="pointer-events-none absolute top-0 z-10 -translate-x-1/2 whitespace-nowrap rounded-lg border border-border-subtle bg-surface px-2.5 py-1.5 text-[11px] shadow-md"
          style={{ left: `${Math.min(88, Math.max(12, (xFor(activeIndex ?? 0) / width) * 100))}%` }}
        >
          <div className="font-medium text-foreground">{active.day}</div>
          <div className="mt-0.5 text-secondary">
            输入 {formatTokens(active.input_tokens)} · 输出 {formatTokens(active.output_tokens)}
          </div>
          <div className="text-tertiary">
            合计 {formatTokens(active.input_tokens + active.output_tokens)} · {active.calls} 次 ·{" "}
            {formatYuan(active.cost_micro_yuan)}
          </div>
        </div>
      )}
    </div>
  );
}

/* ── 模型占比（环形图 <=6，否则横向条形） ─────────────────────────── */

function ModelDonut({ models }: { models: QuotaUsageHistoryModel[] }) {
  const total = models.reduce((sum, model) => sum + model.tokens, 0);
  const size = 136;
  const stroke = 18;
  const radius = (size - stroke) / 2;
  const circumference = 2 * Math.PI * radius;
  // 每段的起始偏移（按前序 token 占比）——预先算好，避免渲染期累加变量。
  const dashOffsets = models.map((_, index) =>
    total > 0
      ? (models.slice(0, index).reduce((sum, model) => sum + model.tokens, 0) / total) * circumference
      : 0,
  );

  return (
    <div className="flex items-center gap-4">
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} className="shrink-0" role="img" aria-label="模型 token 占比环形图">
        <circle cx={size / 2} cy={size / 2} r={radius} fill="none" stroke="var(--color-border-subtle)" strokeWidth={stroke} />
        {models.map((model, index) => {
          const fraction = total > 0 ? model.tokens / total : 0;
          const dash = fraction * circumference;
          return (
            <circle
              key={model.model}
              cx={size / 2}
              cy={size / 2}
              r={radius}
              fill="none"
              stroke={SERIES_COLORS[index % SERIES_COLORS.length]}
              strokeWidth={stroke}
              strokeDasharray={`${dash} ${circumference - dash}`}
              strokeDashoffset={-dashOffsets[index]}
              transform={`rotate(-90 ${size / 2} ${size / 2})`}
            />
          );
        })}
        <text x={size / 2} y={size / 2 - 2} textAnchor="middle" fontSize="13" fill="var(--color-foreground)">
          {formatTokens(total)}
        </text>
        <text x={size / 2} y={size / 2 + 13} textAnchor="middle" fontSize="9" fill="var(--color-tertiary)">
          tokens
        </text>
      </svg>
      <ul className="min-w-0 flex-1 space-y-1.5">
        {models.map((model, index) => (
          <li key={model.model} className="flex items-center gap-2 text-[12px]">
            <span
              className="h-2 w-2 shrink-0 rounded-full"
              style={{ background: SERIES_COLORS[index % SERIES_COLORS.length] }}
              aria-hidden="true"
            />
            <span className="min-w-0 flex-1 truncate text-foreground" title={model.model}>
              {model.model}
            </span>
            <span className="shrink-0 tabular-nums text-secondary">{formatTokens(model.tokens)}</span>
            <span className="w-14 shrink-0 text-right tabular-nums text-tertiary">
              {formatYuan(model.cost_micro_yuan)}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function ModelBars({ models }: { models: QuotaUsageHistoryModel[] }) {
  const top = models.slice(0, 7);
  const rest = models.slice(7);
  const rows =
    rest.length > 0
      ? [
          ...top,
          {
            model: "其他模型",
            tokens: rest.reduce((sum, model) => sum + model.tokens, 0),
            cost_micro_yuan: rest.reduce((sum, model) => sum + model.cost_micro_yuan, 0),
          },
        ]
      : top;
  const max = Math.max(1, ...rows.map((row) => row.tokens));

  return (
    <ul className="space-y-2">
      {rows.map((row, index) => (
        <li key={row.model}>
          <div className="flex items-center justify-between gap-2 text-[12px]">
            <span className="flex min-w-0 items-center gap-1.5">
              <span
                className="h-2 w-2 shrink-0 rounded-full"
                style={{ background: SERIES_COLORS[index % SERIES_COLORS.length] }}
                aria-hidden="true"
              />
              <span className="truncate text-foreground" title={row.model}>
                {row.model}
              </span>
            </span>
            <span className="shrink-0 tabular-nums text-secondary">{formatTokens(row.tokens)}</span>
          </div>
          <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-border-subtle">
            <div
              className="h-full rounded-full"
              style={{
                width: `${Math.max(1, (row.tokens / max) * 100)}%`,
                background: SERIES_COLORS[index % SERIES_COLORS.length],
              }}
            />
          </div>
        </li>
      ))}
      <li className="pt-0.5 text-right text-[10px] text-tertiary">共 {models.length} 个模型，展示前 7 个</li>
    </ul>
  );
}

/* ── 用途横向条形 ─────────────────────────────────────────────────── */

function PurposeBars({ purposes }: { purposes: QuotaUsageHistoryPurpose[] }) {
  const rows = purposes.slice(0, 8);
  const max = Math.max(1, ...rows.map((row) => row.tokens));

  return (
    <ul className="space-y-2">
      {rows.map((row, index) => (
        <li key={row.purpose}>
          <div className="flex items-center justify-between gap-2 text-[12px]">
            <span className="min-w-0 truncate text-foreground" title={row.purpose}>
              {PURPOSE_LABELS[row.purpose] ?? row.purpose}
            </span>
            <span className="shrink-0 tabular-nums text-secondary">
              {formatTokens(row.tokens)} · {row.calls} 次
            </span>
          </div>
          <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-border-subtle">
            <div
              className="h-full rounded-full"
              style={{
                width: `${Math.max(1, (row.tokens / max) * 100)}%`,
                background: SERIES_COLORS[index % SERIES_COLORS.length],
              }}
            />
          </div>
        </li>
      ))}
    </ul>
  );
}

/* ── 空态 / 骨架屏 ────────────────────────────────────────────────── */

function EmptyHistory() {
  return (
    <div className="rounded-xl border border-border-subtle bg-background px-4 py-8 text-center">
      <div className="mx-auto grid h-10 w-10 place-items-center rounded-full bg-border-subtle text-tertiary">
        <BarChart3 className="h-5 w-5" aria-hidden="true" />
      </div>
      <p className="mt-2 text-[13px] font-medium text-foreground">暂无用量记录</p>
      <p className="mx-auto mt-1 max-w-[320px] text-[11px] leading-relaxed text-secondary">
        近 {HISTORY_DAYS} 天还没有 token 消耗。登录后聊天、出题、批改等 AI 调用会按自然日记入这里。
      </p>
    </div>
  );
}

function LoadingSkeleton() {
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-2">
        {Array.from({ length: 6 }).map((_, index) => (
          <div key={index} className="h-[64px] animate-pulse rounded-xl bg-border-subtle" />
        ))}
      </div>
      <div className="h-[240px] animate-pulse rounded-xl bg-border-subtle" />
      <div className="h-[160px] animate-pulse rounded-xl bg-border-subtle" />
      <div className="h-[140px] animate-pulse rounded-xl bg-border-subtle" />
    </div>
  );
}
