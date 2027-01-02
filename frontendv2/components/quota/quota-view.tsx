"use client";

/**
 * QuotaView - 用量与额度详情页（Google Account 风格）。
 *
 * 数据源：GET /quota/summary。额度按 Credits 计量（Codex 风格），
 * 三层窗口：滚动 5 小时 + 自然日 + 自然月；不同模型按单价折算抵扣倍率。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { BarChart3, CalendarDays, ChartLine, Clock3, Coins, Gauge, Info, RefreshCw, ShieldAlert, Sparkles, TrendingUp } from "lucide-react";
import { cn } from "@/lib/utils";
import { quotaApi, type QuotaKindSummary, type QuotaModelRate, type QuotaSummary, type QuotaUsageDetail, type QuotaUsageHistory, type QuotaUsageHistoryDay, type QuotaWindow, type QuotaWindowState } from "@/lib/api";
import { formatTokenCount } from "@/lib/format-tokens";
import { TokenStatsSidebar } from "@/components/quota/token-stats-sidebar";

const C = {
  blue: "#0b57d0",
  blueBg: "#e8f0fe",
  green: "#188038",
  greenBg: "#e6f4ea",
  amber: "#ea8600",
  amberBg: "#fef7e0",
  red: "#d93025",
  redBg: "#fce8e6",
  text: "#202124",
  text2: "#5f6368",
  border: "#dadce0",
  line: "#e8eaed",
  pageBg: "#f8f9fa",
};

const KIND_LABELS: Record<string, string> = {
  chat: "AI 问答",
  chat_anon: "AI 问答（未登录）",
  chat_images: "聊天图片附件",
  generate: "出题",
  grade: "批改",
  ocr: "OCR 识别",
  board: "AI 补全",
  academic_analysis: "科研分析",
  academic_validation: "学术校验",
  academic_export: "导出/投稿包",
  academic_experiment: "后台实验",
  office_export: "Word/Excel/PPT 导出",
};

const WINDOW_META: Record<QuotaWindow, { label: string; hint: string }> = {
  five_hour: { label: "5 小时滚动", hint: "最早用量 5 小时后滚出" },
  day: { label: "今日", hint: "每日 0 点重置" },
  month: { label: "本月", hint: "每月 1 日 0 点重置" },
};

function formatTokens(tokens: number): string {
  if (tokens < 0) return "不限";
  if (!Number.isFinite(tokens)) return "0";
  if (tokens >= 100_000_000) return (tokens / 100_000_000).toFixed(2) + " 亿";
  if (tokens >= 10_000) {
    const wan = tokens / 10_000;
    return (wan >= 1_000 ? Math.round(wan) : Math.round(wan * 10) / 10) + " 万";
  }
  return Math.max(0, Math.round(tokens)).toLocaleString("zh-CN");
}

function formatWeight(weight: number): string {
  if (!Number.isFinite(weight) || weight < 0) return "—";
  if (weight === 0) return "0";
  if (weight < 0.01) return weight.toFixed(4);
  if (weight < 1) return weight.toFixed(2);
  return weight.toFixed(1);
}

function formatYuan(microYuan: number): string {
  const yuan = microYuan / 1e6;
  return `¥${yuan < 0.01 && yuan > 0 ? yuan.toFixed(4) : yuan.toFixed(2)}`;
}

function formatCountdown(resetAt: number): string {
  const remaining = Math.max(0, resetAt - Date.now());
  const h = Math.floor(remaining / 3600_000);
  const m = Math.floor((remaining % 3600_000) / 60_000);
  if (h <= 0 && m <= 0) return "即将重置";
  return h > 0 ? `${h} 小时 ${m} 分后` : `${m} 分钟后`;
}

function formatResetAt(resetAt: number): string {
  const d = new Date(resetAt);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleString("zh-CN", {
    timeZone: "Asia/Shanghai",
    month: "long",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** Google 式卡片：白底 + 描边 + 12px 圆角。 */
function Card({ children, className }: { children: React.ReactNode; className?: string }) {
  return (
    <div className={cn("rounded-xl bg-white p-5", className)} style={{ border: `1px solid ${C.border}` }}>
      {children}
    </div>
  );
}

/** 卡片小节标题：40px 圆形图标底 + 16px 标题。 */
function CardTitle({ icon, title, right }: { icon: React.ReactNode; title: string; right?: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-3">
      <div className="flex items-center gap-3">
        <span className="flex h-10 w-10 items-center justify-center rounded-full" style={{ background: C.blueBg, color: C.blue }}>
          {icon}
        </span>
        <h2 className="text-base font-medium" style={{ color: C.text }}>{title}</h2>
      </div>
      {right}
    </div>
  );
}

function WindowCard({ state }: { state: QuotaWindowState }) {
  const meta = WINDOW_META[state.window];
  const unlimited = state.limit < 0;
  const percent = state.usedPercent ?? 0;
  const barColor = percent >= 100 ? C.red : percent >= 80 ? C.amber : C.blue;
  return (
    <Card>
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-sm font-medium" style={{ color: C.text }}>
          {state.window === "five_hour" ? <Clock3 className="h-4 w-4" style={{ color: C.blue }} /> : <CalendarDays className="h-4 w-4" style={{ color: C.blue }} />}
          {meta.label}
        </div>
        <span className="text-[11px]" style={{ color: C.text2 }}>
          {unlimited ? "不限" : `${formatTokens(state.used)} / ${formatTokens(state.limit)}`}
        </span>
      </div>
      <div className="mt-4 flex items-baseline gap-1.5">
        <span className="text-3xl font-semibold tabular-nums" style={{ color: barColor }}>
          {unlimited ? "不限" : formatTokens(Math.max(0, state.limit - state.used))}
        </span>
        {!unlimited && <span className="text-sm" style={{ color: C.text2 }}>Credits 剩余</span>}
      </div>
      <div className="mt-3 h-1 w-full overflow-hidden rounded-full" style={{ background: C.line }}>
        <div
          className="h-full rounded-full transition-all duration-300"
          style={{ background: barColor, width: unlimited ? "0%" : `${percent}%` }}
        />
      </div>
      <p className="mt-3 text-[11px] leading-relaxed" style={{ color: C.text2 }}>
        {unlimited ? meta.hint : `已用 ${percent}% · ${meta.hint}`}
        {state.window !== "five_hour" && ` · ${formatCountdown(state.resetAt)}`}
        {state.window === "five_hour" && " · 随旧用量滚出逐步恢复"}
      </p>
    </Card>
  );
}

function KindRow({ kind, first }: { kind: QuotaKindSummary; first: boolean }) {
  const label = KIND_LABELS[kind.kind] ?? kind.kind;
  const percent = kind.usedPercent ?? 0;
  const barColor = percent >= 100 ? C.red : percent >= 80 ? C.amber : C.blue;
  return (
    <div className={cn("py-3", !first && "border-t")} style={{ borderColor: C.line }}>
      <div className="flex items-baseline justify-between gap-3">
        <span className="text-sm font-medium" style={{ color: C.text }}>{label}</span>
        <span className="text-xs tabular-nums" style={{ color: C.text2 }}>
          {formatTokens(kind.used)} Credits · 占今日 {percent}%
        </span>
      </div>
      <div className="mt-2 h-1 w-full overflow-hidden rounded-full" style={{ background: C.line }}>
        <div className="h-full rounded-full" style={{ background: barColor, width: `${Math.min(100, percent)}%` }} />
      </div>
    </div>
  );
}

function ModelRow({ model }: { model: QuotaModelRate }) {
  return (
    <div className="grid grid-cols-[1fr_auto_auto] items-center gap-3 border-t py-2.5 first:border-t-0" style={{ borderColor: C.line }}>
      <span className="min-w-0 truncate font-mono text-[11px]" style={{ color: C.text }} title={model.model}>
        {model.model}
      </span>
      <span className="text-[11px] tabular-nums" style={{ color: C.text2 }}>入 ×{formatWeight(model.inputWeight)}</span>
      <span className="text-[11px] tabular-nums" style={{ color: C.text2 }}>出 ×{formatWeight(model.outputWeight)}</span>
    </div>
  );
}

export function QuotaView() {
  const [summary, setSummary] = useState<QuotaSummary | null>(null);
  const [history, setHistory] = useState<QuotaUsageHistory | null>(null);
  const [detailHistory, setDetailHistory] = useState<QuotaUsageHistory | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [loadingMoreCalls, setLoadingMoreCalls] = useState(false);
  const [days, setDays] = useState(31);
  const [modelFilter, setModelFilter] = useState("");
  const [sourceFilter, setSourceFilter] = useState("");
  const [kindFilter, setKindFilter] = useState("");
  const requestSequence = useRef(0);
  // 用量统计抽屉：额度关闭时页面也提供显式入口（消费数据仍可看）。
  const [tokenStatsOpen, setTokenStatsOpen] = useState(false);

  const refresh = useCallback(async () => {
    const sequence = ++requestSequence.current;
    setLoading(true);
    // 消费历史与额度摘要并行拉取：history 是 quota.enabled=false 时的唯一真实消费来源。
    const [summaryResult, historyResult, detailResult] = await Promise.allSettled([
      quotaApi.getSummary(),
      quotaApi.getUsageHistory(31),
      quotaApi.getUsageHistory(days, true),
    ]);
    if (sequence !== requestSequence.current) return;
    if (summaryResult.status === "fulfilled") {
      setSummary(summaryResult.value);
      setError(null);
    } else {
      setError(summaryResult.reason instanceof Error ? summaryResult.reason.message : "加载失败");
    }
    if (historyResult.status === "fulfilled") {
      setHistory(historyResult.value);
      setHistoryError(null);
    } else {
      setHistoryError(historyResult.reason instanceof Error ? historyResult.reason.message : "用量历史加载失败");
    }
    if (detailResult.status === "fulfilled") {
      setDetailHistory(detailResult.value);
      setDetailError(null);
    } else {
      setDetailError(detailResult.reason instanceof Error ? detailResult.reason.message : "用量明细加载失败");
    }
    setLoading(false);
  }, [days]);

  const loadMoreCalls = async () => {
    const cursor = detailHistory?.model_calls_next;
    if (!cursor || loadingMoreCalls) return;
    setLoadingMoreCalls(true);
    try {
      const next = await quotaApi.getUsageHistory(days, true, cursor);
      setDetailHistory(current => current?.model_calls_next === cursor ? { ...current, model_calls: [...(current.model_calls ?? []), ...(next.model_calls ?? [])], model_calls_next: next.model_calls_next, model_calls_truncated: next.model_calls_truncated } : current);
    } catch { setDetailError("模型调用明细加载失败，请重试。"); }
    finally { setLoadingMoreCalls(false); }
  };

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- refresh synchronizes server data for the selected range
    void refresh();
  }, [refresh]);

  // 倒计时每分钟走一格
  const [, tick] = useState(0);
  useEffect(() => {
    const id = window.setInterval(() => tick((t) => t + 1), 60_000);
    return () => window.clearInterval(id);
  }, []);

  const windows = [...(summary?.windows ?? [])].sort((a, b) => ["month", "day", "five_hour"].indexOf(a.window) - ["month", "day", "five_hour"].indexOf(b.window));
  const dayWindow = windows.find((w) => w.window === "day");
  const plan = summary?.plan;
  const visibleKinds = (summary?.kinds ?? []).filter((k) => k.used > 0);
  const models = summary?.models ?? [];
  const nextTier =
    summary?.tier === "free" ? "vip"
      : summary?.tier === "vip" ? "svip"
        : summary?.tier === "svip" ? "promax"
          : null;
  const nextPlan = (summary?.planCatalog ?? []).find((p) => p.tier === nextTier);

  // 真实 token 消费（history 账本）：今日 = 序列最后一天；本月 = 同一自然月求和。
  // 这些数字与额度门禁无关（quota.enabled=false 也照常展示）。
  const historyDays = (history?.days ?? []).slice(-31);
  const todayRow = historyDays.length > 0 ? historyDays[historyDays.length - 1] : undefined;
  const todayTokens = todayRow ? todayRow.input_tokens + todayRow.output_tokens : undefined;
  const monthPrefix = todayRow?.day ? todayRow.day.slice(0, 7) : undefined;
  const monthTokens =
    monthPrefix !== undefined
      ? historyDays
          .filter((d) => d.day.startsWith(monthPrefix))
          .reduce((sum, d) => sum + d.input_tokens + d.output_tokens, 0)
      : undefined;
  const rangeTokens = history?.totals
    ? history.totals.input_tokens + history.totals.output_tokens
    : undefined;
  const topModels = (history?.models ?? []).slice(0, 3);

  return (
    <div
      className="mx-auto min-h-[calc(100dvh-3rem-3.75rem-env(safe-area-inset-bottom))] max-w-[1040px] px-5 py-8 md:min-h-[calc(100vh-3rem)]"
      style={{ background: C.pageBg }}
    >
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-medium" style={{ color: C.text }}>用量与额度</h1>
          <p className="mt-1 text-sm" style={{ color: C.text2 }}>
            查看套餐剩余额度和最近的 AI 使用情况，额度重置时间按北京时间计算。
          </p>
        </div>
        <div className="flex items-center gap-2">
        <button type="button" onClick={() => setTokenStatsOpen(true)} className="inline-flex items-center gap-1.5 rounded-lg border px-3 py-2 text-xs hover:bg-[#f1f3f4]" style={{ borderColor: C.border, color: C.blue }}>
          <ChartLine className="h-4 w-4" aria-hidden="true" />用量统计
        </button>
        <button
          type="button"
          onClick={() => void refresh()}
          className="flex h-10 w-10 items-center justify-center rounded-full transition-colors hover:bg-[#f1f3f4]"
          style={{ color: C.text2 }}
          aria-label="刷新用量"
        >
          <RefreshCw className={cn("h-5 w-5", loading && "animate-spin")} />
        </button>
        </div>
      </div>

      {error && (
        <Card className="mt-5">
          <div className="flex items-start gap-3">
            <ShieldAlert className="mt-0.5 h-5 w-5" style={{ color: C.red }} />
            <div>
              <p className="text-sm font-medium" style={{ color: C.text }}>用量加载失败</p>
              <p className="mt-1 text-xs" style={{ color: C.text2 }}>{error}（接口 /quota/summary 不可达？）</p>
            </div>
          </div>
        </Card>
      )}

      {summary && !summary.enabled && (
        <>
          <Card className="mt-5">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <p className="text-sm font-medium" style={{ color: C.text }}>当前未启用额度限制</p>
                <p className="mt-1 text-xs leading-relaxed" style={{ color: C.text2 }}>
                  当前没有启用额度限制；下方仍可查看已记录的 token 用量。
                </p>
              </div>
            </div>
            {todayTokens !== undefined ? (
              <div className="mt-5 grid gap-5 sm:grid-cols-3">
                <ConsumptionStat
                  label="今日消耗"
                  value={formatTokenCount(todayTokens)}
                  hint={
                    todayRow
                      ? "输入 " + formatTokenCount(todayRow.input_tokens) + " · 输出 " + formatTokenCount(todayRow.output_tokens)
                      : undefined
                  }
                />
                <ConsumptionStat
                  label="本月消耗"
                  value={formatTokenCount(monthTokens ?? 0)}
                  hint="自然月累计（Asia/Shanghai）"
                />
                <ConsumptionStat
                  label="近 31 天"
                  value={formatTokenCount(rangeTokens ?? 0)}
                  hint={
                    history?.totals
                      ? "输入 " +
                        formatTokenCount(history.totals.input_tokens) +
                        " · 输出 " +
                        formatTokenCount(history.totals.output_tokens) +
                        " · " +
                        history.totals.calls +
                        " 次调用"
                      : undefined
                  }
                />
              </div>
            ) : (
              <p className="mt-4 text-xs leading-relaxed" style={{ color: C.text2 }}>
                {historyError ? "用量历史暂不可用：" + historyError : "近 31 天还没有 token 消耗记录。"}
              </p>
            )}
          </Card>

          {historyDays.length > 0 && (
            <Card className="mt-4">
              <CardTitle
                icon={<BarChart3 className="h-5 w-5" />}
                title="近 31 天 token 消耗"
                right={<span className="text-[11px]" style={{ color: C.text2 }}>按自然日（Asia/Shanghai）</span>}
              />
              <DailyTokenChart days={historyDays} />
              <p className="mt-2 text-[11px] leading-relaxed" style={{ color: C.text2 }}>
                每日输入 + 输出合计；柱高按区间峰值等比。悬停查看当日明细。
              </p>
            </Card>
          )}

          {topModels.length > 0 && (
            <Card className="mt-4">
              <CardTitle icon={<Coins className="h-5 w-5" />} title="模型消耗（近 31 天）" />
              <div className="mt-3">
                {topModels.map((model) => (
                  <div
                    key={model.model}
                    className="grid grid-cols-[1fr_auto] items-center gap-3 border-t py-2.5 first:border-t-0"
                    style={{ borderColor: C.line }}
                  >
                    <span className="min-w-0 truncate font-mono text-[11px]" style={{ color: C.text }} title={model.model}>
                      {model.model}
                    </span>
                    <span className="text-[12px] tabular-nums" style={{ color: C.text2 }}>
                      {formatTokenCount(model.tokens)}
                    </span>
                  </div>
                ))}
              </div>
            </Card>
          )}
        </>
      )}

      {summary && summary.enabled && summary.tierSource === "fallback" && (
        <Card className="mt-5">
          <div className="flex items-start gap-3">
            <ShieldAlert className="mt-0.5 h-5 w-5" style={{ color: C.amber }} />
            <div>
              <p className="text-sm font-medium" style={{ color: C.text }}>会员权益同步失败，当前按免费档展示</p>
              <p className="mt-1 text-xs" style={{ color: C.text2 }}>
                你的会员档位暂时无法从支付服务确认（网络或内部鉴权异常）。额度将在恢复后自动按会员档位生效。
              </p>
            </div>
          </div>
        </Card>
      )}

      {summary && summary.enabled && summary.storeUnavailable && (
        <Card className="mt-5">
          <div className="flex items-start gap-3">
            <Info className="mt-0.5 h-5 w-5" style={{ color: C.amber }} />
            <p className="text-xs" style={{ color: C.text2 }}>
              额度计数服务暂不可用，剩余额度暂时无法确认，请稍后刷新查看。
            </p>
          </div>
        </Card>
      )}

      {summary && summary.enabled && !summary.storeUnavailable && (
        <>
          <div className="mt-5 grid gap-4 md:grid-cols-3">
            {windows.map((w) => <WindowCard key={w.window} state={w} />)}
          </div>

          <details className="mt-4">
          <summary className="cursor-pointer text-sm font-medium" style={{ color: C.blue }}>查看计量说明与今日分布</summary>
          {plan && (
            <Card className="mt-4">
              <CardTitle
                icon={<Sparkles className="h-5 w-5" />}
                title="当前套餐额度"
                right={
                  plan.bonus > 0 ? (
                    <span className="rounded-full px-2.5 py-1 text-xs font-medium" style={{ background: C.greenBg, color: C.green }}>
                      {plan.bonus}× 权益
                    </span>
                  ) : undefined
                }
              />
              <div className="mt-4 grid gap-4 sm:grid-cols-3">
                <div>
                  <div className="text-xs" style={{ color: C.text2 }}>套餐</div>
                  <div className="mt-1 text-xl font-normal tabular-nums" style={{ color: C.text }}>
                    {plan.priceYuan > 0 ? `¥${plan.priceYuan}/月` : "免费"}
                  </div>
                </div>
                <div>
                  <div className="text-xs" style={{ color: C.text2 }}>等值额度</div>
                  <div className="mt-1 text-xl font-normal tabular-nums" style={{ color: C.green }}>
                    {plan.valueYuan > 0 ? `¥${plan.valueYuan}` : "—"}
                  </div>
                </div>
                <div>
                  <div className="text-xs" style={{ color: C.text2 }}>月度 Credits</div>
                  <div className="mt-1 text-xl font-normal tabular-nums" style={{ color: C.text }}>
                    {formatTokens(plan.monthlyTokens)}
                  </div>
                </div>
              </div>
              <p className="mt-4 text-xs leading-relaxed" style={{ color: C.text2 }}>
                Credits 按参考价 ¥{plan.referencePricePerMTok}/百万 Credits 折算；¥{plan.priceYuan} 档包含
                ¥{plan.valueYuan} 等值用量（{plan.bonus > 0 ? plan.bonus : "—"}×）。贵模型按单价折算，扣得更快；
                便宜模型能拉长使用时间。
              </p>
            </Card>
          )}

          <div className="mt-4 grid gap-4 md:grid-cols-2">
            <Card>
              <CardTitle icon={<BarChart3 className="h-5 w-5" />} title="今日能力分布" />
              <div className="mt-2">
                {visibleKinds.length === 0 ? (
                  <p className="py-4 text-xs" style={{ color: C.text2 }}>今日还没有 AI 用量。</p>
                ) : (
                  visibleKinds.map((k, i) => <KindRow key={k.kind} kind={k} first={i === 0} />)
                )}
              </div>
              <p className="mt-2 text-[11px]" style={{ color: C.text2 }}>
                平台能力共享 Credits 池；不同操作的计量时点可能不同。
              </p>
            </Card>

            <Card>
              <CardTitle icon={<Coins className="h-5 w-5" />} title="今日成本" right={
                summary.cost.level === "L1" ? (
                  <span className="rounded-full px-2.5 py-1 text-xs font-medium" style={{ background: C.amberBg, color: C.amber }}>
                    省流模式
                  </span>
                ) : undefined
              } />
              <div className="mt-4 space-y-3">
                {[
                  { label: "已产生", value: formatYuan(summary.cost.microYuan), hint: "全能力合计（成本账本）" },
                  { label: "成本熔断", value: summary.cost.guardEnabled ? formatYuan(summary.cost.guardMicroYuan) : "未启用", hint: "Credits 窗口之外的兜底" },
                  { label: "下次重置", value: dayWindow ? formatResetAt(dayWindow.resetAt) : "—", hint: "每日 0 点（Asia/Shanghai）" },
                ].map((row) => (
                  <div key={row.label} className="flex items-center justify-between gap-3 border-b pb-2 last:border-b-0 last:pb-0" style={{ borderColor: C.line }}>
                    <div>
                      <div className="text-sm" style={{ color: C.text }}>{row.label}</div>
                      <div className="text-xs" style={{ color: C.text2 }}>{row.hint}</div>
                    </div>
                    <div className="text-right text-lg font-normal tabular-nums" style={{ color: C.text }}>{row.value}</div>
                  </div>
                ))}
              </div>
            </Card>
          </div>

          <Card className="mt-4">
            <CardTitle icon={<Gauge className="h-5 w-5" />} title="模型抵扣倍率" right={
              <span className="text-[11px]" style={{ color: C.text2 }}>扣减 = 输入 × 入倍率 + 输出 × 出倍率</span>
            } />
            <div className="mt-3">
              {models.map((m) => <ModelRow key={m.model} model={m} />)}
            </div>
            <p className="mt-3 text-[11px] leading-relaxed" style={{ color: C.text2 }}>
              倍率 1.0 = 按参考价 ¥{plan?.referencePricePerMTok ?? 10}/百万 Credits 扣减；2.0 = 同样真实调用消耗两倍 Credits。
              倍率由模型单价推导，运营可在 quota.modelWeights 覆盖。
            </p>
          </Card>

          </details>
          {summary.tier !== "promax" && nextTier && (
            <Card className="mt-4">
              <div className="flex flex-col items-start justify-between gap-4 sm:flex-row sm:items-center">
                <div className="flex items-center gap-3">
                  <span className="flex h-10 w-10 items-center justify-center rounded-full" style={{ background: C.amberBg, color: "#b06000" }}>
                    <Sparkles className="h-5 w-5" />
                  </span>
                  <div>
                    <div className="text-sm font-medium" style={{ color: C.text }}>
                      升级到 {nextTier === "vip" ? "VIP" : nextTier === "svip" ? "SVIP" : "ProMax"}
                    </div>
                    <div className="text-xs" style={{ color: C.text2 }}>
                      更高 Credits 额度 · 会员优先队列 · 云盘容量升级
                      {nextPlan ? ` · ${formatTokens(nextPlan.monthlyTokens)} Credits/月（¥${nextPlan.valueYuan} 等值）` : ""}
                    </div>
                  </div>
                </div>
                <Link
                  href="/membership"
                  className="rounded-full px-5 py-2 text-sm font-medium text-white transition-colors hover:opacity-90"
                  style={{ background: C.blue }}
                >
                  升级会员
                </Link>
              </div>
            </Card>
          )}

          <p className="mt-4 text-xs leading-relaxed" style={{ color: C.text2 }}>
            <TrendingUp className="mr-1 inline h-3 w-3" />
            对话按成功轮次计量；其他能力的计量时点可能不同。5 小时窗口为滚动口径，最早用量 5 小时后自动滚出；
            每日 0 点、每月 1 日 0 点（Asia/Shanghai）重置。成本按写入时价格快照折算，仅供参考。
          </p>
        </>
      )}

      <Card className="mt-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="text-base font-medium" style={{ color: C.text }}>最近使用明细</h2>
            <p className="mt-1 text-xs leading-relaxed" style={{ color: C.text2 }}>
                记录本功能启用后的成功对话和部分固定额度计量；历史数据仍以汇总显示。
            </p>
          </div>
          <label className="text-xs" style={{ color: C.text2 }}>
            时间范围
            <select value={days} onChange={(event) => { setDays(Number(event.target.value)); setModelFilter(""); setSourceFilter(""); setKindFilter(""); }} className="ml-2 rounded-md border bg-white px-2 py-1.5 text-sm" style={{ borderColor: C.border }}>
              <option value={7}>近 7 天</option><option value={31}>近 31 天</option><option value={90}>近 90 天</option>
            </select>
          </label>
        </div>
        {!loading && detailHistory?.details_available && (detailHistory.details?.length ?? 0) > 0 && (
          <div className="mt-4 flex flex-wrap gap-3">
            <label className="text-xs" style={{ color: C.text2 }}>模型
              <select value={modelFilter} onChange={(event) => setModelFilter(event.target.value)} className="ml-2 max-w-[220px] rounded-md border bg-white px-2 py-1.5" style={{ borderColor: C.border }}>
                <option value="">全部</option>
                {[...new Set((detailHistory.details ?? []).map((item) => item.model).filter(Boolean))].sort().map((model) => <option key={model} value={model}>{model}</option>)}
              </select>
            </label>
            <label className="text-xs" style={{ color: C.text2 }}>来源
              <select value={sourceFilter} onChange={(event) => setSourceFilter(event.target.value)} className="ml-2 rounded-md border bg-white px-2 py-1.5" style={{ borderColor: C.border }}>
                <option value="">全部</option><option value="platform">平台额度</option><option value="coding_plan">自带 Coding Plan</option>
              </select>
            </label>
            <label className="text-xs" style={{ color: C.text2 }}>类型
              <select value={kindFilter} onChange={(event) => setKindFilter(event.target.value)} className="ml-2 rounded-md border bg-white px-2 py-1.5" style={{ borderColor: C.border }}>
                <option value="">全部</option>
                {[...new Set((detailHistory.details ?? []).map((item) => item.purpose))].sort().map((kind) => <option key={kind} value={kind}>{KIND_LABELS[kind] ?? (kind === "chat_coding_plan" ? "自带 Coding Plan" : kind)}</option>)}
              </select>
            </label>
          </div>
        )}
        {loading ? <p className="mt-4 text-xs" style={{ color: C.text2 }}>加载中…</p>
          : detailError ? <p className="mt-4 text-xs" style={{ color: C.red }}>用量明细暂不可用，请刷新重试。</p>
          : !detailHistory ? <p className="mt-4 text-xs" style={{ color: C.text2 }}>加载中…</p>
          : !detailHistory.details_available ? <p className="mt-4 text-xs" style={{ color: C.text2 }}>当前服务暂不提供逐次明细，历史汇总仍可在用量统计中查看。</p>
          : (detailHistory.details ?? []).length === 0 ? <p className="mt-4 text-xs" style={{ color: C.text2 }}>这个时间范围内还没有新的使用明细。</p>
          : <UsageDetailList items={(detailHistory.details ?? []).filter((item) => (!modelFilter || item.model === modelFilter) && (!sourceFilter || item.billingSource === sourceFilter) && (!kindFilter || item.purpose === kindFilter))} />}
        {!loading && detailHistory?.details_available && (detailHistory.details?.length ?? 0) > 0 && <p className="mt-3 text-[11px] leading-relaxed" style={{ color: C.text2 }}>最多显示范围内最近 100 条记录。计量值仅供参考，实际额度以窗口统计为准；对话中的模型调用目前按整轮汇总。</p>}
      </Card>

      <Card className="mt-5">
        <h2 className="text-base font-medium" style={{ color: C.text }}>模型调用明细</h2>
        <p className="mt-1 text-xs leading-relaxed" style={{ color: C.text2 }}>按实际模型请求记录，包含失败和中断；一轮对话可能产生多次调用。调用用量仅供核对，额度仍按原有规则计算。</p>
        {loading ? <p className="mt-4 text-xs">加载中…</p> : !detailHistory?.model_calls_available ? <p className="mt-4 text-xs" style={{ color: C.text2 }}>调用明细暂不可用。</p> : !(detailHistory.model_calls?.length) ? <p className="mt-4 text-xs" style={{ color: C.text2 }}>该时间范围内没有调用记录。启用前的调用无法补录。</p> : (
          <ul className="mt-3 divide-y" style={{ borderColor: C.line }}>
            {detailHistory.model_calls.map(call => <li key={call.id} className="flex flex-wrap items-center justify-between gap-2 py-3 text-xs" style={{ color: C.text2 }}>
              <span><span className="font-medium" style={{ color: C.text }}>{call.model}</span> · {call.source === "coding_plan" ? "自带 Coding Plan" : "平台"} · {call.purpose}</span>
              <span>{call.status === "succeeded" ? "完成" : call.status === "failed" ? "失败" : call.status === "started" ? "进行中" : "未完整返回"} · 输入 {call.inputTokens === undefined ? "未知" : formatTokenCount(call.inputTokens)} · 输出 {call.outputTokens === undefined ? "未知" : formatTokenCount(call.outputTokens)} · {formatResetAt(call.startedAt)}</span>
            </li>)}
          </ul>
        )}
        {detailHistory?.model_calls_next && <button type="button" onClick={() => void loadMoreCalls()} disabled={loadingMoreCalls} className="mt-3 text-xs underline" style={{ color: C.text2 }}>{loadingMoreCalls ? "加载中…" : "加载更多调用"}</button>}
      </Card>

      <TokenStatsSidebar
        open={tokenStatsOpen}
        onClose={() => setTokenStatsOpen(false)}
        summary={summary}
      />
    </div>
  );
}

function UsageDetailList({ items }: { items: QuotaUsageDetail[] }) {
  if (!items.length) return <p className="mt-4 text-xs" style={{ color: C.text2 }}>没有符合筛选条件的记录。</p>;
  return (
    <ul className="mt-4 divide-y" style={{ borderColor: C.line }}>
      {items.map((item) => (
        <li key={item.id} className="py-3">
          <details>
            <summary className="flex cursor-pointer list-none flex-wrap items-center justify-between gap-2 text-sm" style={{ color: C.text }}>
              <span className="min-w-0"><span className="font-medium">{item.billingSource === "coding_plan" ? "自带 Coding Plan" : (KIND_LABELS[item.purpose] ?? item.purpose)}</span>{item.model && <span className="ml-2 break-all text-xs" style={{ color: C.text2 }}>计量模型 {item.model}</span>}</span>
              <span className="text-xs tabular-nums" style={{ color: C.text2 }}>{item.billingSource === "coding_plan" ? "不占平台额度" : item.credits === null ? "计量值不可用" : `${formatTokens(item.credits)} Credits`} · {formatResetAt(item.timestamp)}</span>
            </summary>
            <div className="mt-2 space-y-1 text-xs leading-relaxed" style={{ color: C.text2 }}>
              {item.usageSource === "fixed" ? <p>按 {item.operations ?? 1} 次操作的固定额度计量；部分操作在执行前计量，本记录不代表任务已完成。</p> : <>
                <p>{item.tokensBreakdownAvailable ? `输入 ${formatTokenCount(item.inputTokens)} · 输出 ${formatTokenCount(item.outputTokens)} · ` : "输入/输出明细未提供 · "}总计 {formatTokenCount(item.totalTokens)} tokens</p>
                <p>{item.usageSource === "estimated" ? "供应商未返回用量，本条按可见内容估算。" : "用量为调用链返回的整轮汇总。"}</p>
                {item.billingSource === "platform" && <p>计量时倍率：输入 ×{formatWeight(item.inputWeight)}，输出 ×{formatWeight(item.outputWeight)}。以实际额度窗口为准。</p>}
              </>}
            </div>
          </details>
        </li>
      ))}
    </ul>
  );
}

/** 消费概览的一格（额度关闭时的今日 / 本月 / 近 31 天）。 */
function ConsumptionStat({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div>
      <div className="text-xs" style={{ color: C.text2 }}>{label}</div>
      <div className="mt-1 text-2xl font-normal tabular-nums" style={{ color: C.text }}>{value}</div>
      {hint && <div className="mt-1 text-[11px] leading-relaxed" style={{ color: C.text2 }}>{hint}</div>}
    </div>
  );
}

/**
 * 近 N 天 token 消耗柱状图（手写 SVG，无图表依赖）。每根柱 = 当日输入 + 输出，
 * 悬停原生 tooltip 查看输入/输出拆分；额度关闭（quota.enabled=false）时作为
 * /quota 页的消费趋势。
 */
function DailyTokenChart({ days }: { days: QuotaUsageHistoryDay[] }) {
  const width = 720;
  const height = 220;
  const left = 46;
  const right = 12;
  const top = 16;
  const bottom = 26;
  const plotWidth = width - left - right;
  const plotHeight = height - top - bottom;
  const values = days.map((day) => day.input_tokens + day.output_tokens);
  const rawMax = Math.max(1, ...values);
  const exp = 10 ** Math.floor(Math.log10(rawMax));
  const norm = rawMax / exp;
  const step = norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10;
  const maxValue = step * exp;
  const slot = plotWidth / Math.max(1, days.length);
  const barWidth = Math.max(2, slot * 0.62);
  const yFor = (value: number) => top + plotHeight - (value / maxValue) * plotHeight;
  const ticks = [0, maxValue / 2, maxValue];
  const labelIndexes = [...new Set([0, Math.floor((days.length - 1) / 2), days.length - 1])];

  return (
    <svg viewBox={"0 0 " + width + " " + height} className="mt-3 w-full" role="img" aria-label="token 消耗趋势柱状图">
      {ticks.map((tick) => (
        <g key={tick}>
          <line
            x1={left}
            x2={width - right}
            y1={yFor(tick)}
            y2={yFor(tick)}
            stroke={C.line}
            strokeDasharray={tick === 0 ? undefined : "3 3"}
          />
          <text x={left - 6} y={yFor(tick) + 3} textAnchor="end" fontSize="9" fill={C.text2}>
            {formatTokenCount(tick)}
          </text>
        </g>
      ))}
      {days.map((day, index) => {
        const total = values[index] ?? 0;
        const barHeight = total > 0 ? Math.max(2, (total / maxValue) * plotHeight) : 0;
        const x = left + index * slot + (slot - barWidth) / 2;
        return (
          <rect
            key={day.day}
            x={x}
            y={top + plotHeight - barHeight}
            width={barWidth}
            height={barHeight}
            rx={1.5}
            fill={C.blue}
            opacity={index === days.length - 1 ? 1 : 0.55}
          >
            <title>
              {day.day +
                " · " +
                formatTokenCount(total) +
                " tokens（输入 " +
                formatTokenCount(day.input_tokens) +
                " · 输出 " +
                formatTokenCount(day.output_tokens) +
                "）"}
            </title>
          </rect>
        );
      })}
      {labelIndexes.map((index) => (
        <text
          key={index}
          x={left + index * slot + slot / 2}
          y={height - 8}
          textAnchor={index === 0 ? "start" : index === days.length - 1 ? "end" : "middle"}
          fontSize="9"
          fill={C.text2}
        >
          {days[index]?.day?.slice(5) ?? ""}
        </text>
      ))}
    </svg>
  );
}
