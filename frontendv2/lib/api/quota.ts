/**
 * Quota API - 统一 AI 额度（token 口径，不是条数）.
 *
 * Backend contract: app-ts GET /quota/summary（X-Uid 由网关注入；匿名按 IP 桶）.
 * 三层窗口：滚动 5 小时 + 自然日 + 自然月；所有 AI 能力共享一个 token 池。
 */
import { request } from "./client";

export type QuotaTier = "free" | "vip" | "svip" | "promax";
export type QuotaWindow = "five_hour" | "day" | "month";

export interface QuotaWindowState {
  window: QuotaWindow;
  /** 已用标准 token（按模型单价归一） */
  used: number;
  /** 预算标准 token；-1 = 不限 */
  limit: number;
  /** 窗口完全重置时间（epoch ms） */
  resetAt: number;
  /** 已用百分比 0-100；limit<=0 时为 null */
  usedPercent: number | null;
  /** 剩余百分比 0-100；limit<=0 时为 null */
  remainingPercent: number | null;
}

export interface QuotaKindSummary {
  /** 配额种类：chat / chat_anon / chat_images / generate / grade / kg_build / vectorize / ocr / board */
  kind: string;
  /** 今日已用标准 token */
  used: number;
  /** 共享池无单项上限 → -1 */
  limit: number;
  /** 重置时间（epoch ms，上海自然日 0 点） */
  resetAt: number;
  /** 占当日预算百分比 0-100 */
  usedPercent: number | null;
  remainingPercent: number | null;
}

export interface QuotaPlanSummary {
  priceYuan: number;
  monthlyTokens: number;
  /** 包含的等值人民币（按参考价折算） */
  valueYuan: number;
  /** valueYuan / priceYuan；免费档为 0 */
  bonus: number;
  referencePricePerMTok: number;
  fiveHourTokens: number;
  dailyTokens: number;
}

/** One purchasable tier's token allowance (upgrade comparison). */
export interface QuotaPlanOption extends QuotaPlanSummary {
  tier: QuotaTier;
}

export interface QuotaModelRate {
  model: string;
  /** 每个真实 input token 扣多少标准 token */
  inputWeight: number;
  /** 每个真实 output token 扣多少标准 token */
  outputWeight: number;
  price?: { input: number; output: number };
}

export interface QuotaCostSummary {
  /** 当日累计成本（微元 1e-6 元） */
  microYuan: number;
  softMicroYuan: number;
  guardMicroYuan: number;
  guardEnabled: boolean;
  /** 降级阶梯级别：L0 全量 / L1 省流 */
  level: "L0" | "L1";
  resetAt: number;
}

/** Coding Plan（用户自带第三方套餐）单模型用量。 */
export interface QuotaCodingPlanModelUsage {
    model: string;
    /** 今日该模型实际消耗的 tokens */
    tokens: number;
}

/**
 * 用户自带 Coding Plan 的 token 用量（由第三方套餐支付，不计入平台 Credits）。
 * 后端 /quota/summary 的 codingPlan 段；老版本后端可能没有该字段。
 */
export interface QuotaCodingPlanUsage {
    /** 滚动 5 小时窗口内实际 token */
    fiveHourTokens: number;
    /** 今日实际 token */
    dayTokens: number;
    /** 本月实际 token */
    monthTokens: number;
    /** 今日按模型拆分（仅含后端见过的模型） */
    byModel?: QuotaCodingPlanModelUsage[];
    /** 今日已计量的轮次 */
    turns?: number;
}

export interface QuotaSummary {
  enabled: boolean;
  tier: QuotaTier;
  /** "app-pay" = 档位权威应答；"fallback" = 会员查询失败 → 按免费档展示 */
  tierSource: "app-pay" | "fallback";
  /** 统一计量单位 */
  unit: "credit";
  /** 5 小时 / 今日 / 本月 */
  windows: QuotaWindowState[];
  plan: QuotaPlanSummary;
  kinds: QuotaKindSummary[];
  /** 模型抵扣倍率（贵模型扣得更快） */
  models: QuotaModelRate[];
  /** 各档位套餐额度（升级对比用） */
  planCatalog: QuotaPlanOption[];
  cost: QuotaCostSummary;
  /**
   * 用户自带 Coding Plan 的 token 用量（今日 / 本月 + 按模型）；
   * 由套餐支付，不占平台 Credits。老版本后端缺省该字段。
   */
  codingPlan?: QuotaCodingPlanUsage;
  /** 计数存储不可用 → 本次按 fail-open 展示 */
  storeUnavailable: boolean;
}

/* ── 用量历史（GET /quota/usage/history，snake_case 新增契约） ───────── */

/** 历史序列中的一天（业务时区 Asia/Shanghai 自然日）。 */
export interface QuotaUsageHistoryDay {
  /** "YYYY-MM-DD" */
  day: string;
  input_tokens: number;
  output_tokens: number;
  calls: number;
  /** 微元（1e-6 元） */
  cost_micro_yuan: number;
  /** 当天按模型拆分（栈式柱状图/下钻）；旧后端没有该字段时退化为单色柱 */
  by_model?: QuotaUsageHistoryModel[];
}

export interface QuotaUsageHistoryModel {
  model: string;
  /** 区间内 input + output tokens */
  tokens: number;
  cost_micro_yuan: number;
}

export interface QuotaUsageHistoryPurpose {
  purpose: string;
  /** 区间内 input + output tokens */
  tokens: number;
  calls: number;
}

export interface QuotaUsageHistoryTotals {
  input_tokens: number;
  output_tokens: number;
  calls: number;
  cost_micro_yuan: number;
}

/**
 * GET /quota/usage/history 的响应（老后端没有该端点 → 前端降级为
 * summary-only 模式）。days 按时间升序，今天在末尾；无用量的日子补零。
 */
export interface QuotaUsageHistory {
  unit: "token";
  /** 历史数据源可用（账本已接入）；false 时只展示摘要 */
  enabled: boolean;
  days: QuotaUsageHistoryDay[];
  models: QuotaUsageHistoryModel[];
  purposes: QuotaUsageHistoryPurpose[];
  totals: QuotaUsageHistoryTotals;
  details_available?: boolean;
  details?: QuotaUsageDetail[];
  model_calls_available?: boolean;
  model_calls_truncated?: boolean;
  model_calls_next?: string | null;
  model_calls?: QuotaModelCall[];
}

export interface QuotaModelCall {
  id: string;
  model: string;
  purpose: string;
  source: "gateway" | "coding_plan";
  startedAt: number;
  status: "started" | "succeeded" | "failed" | "incomplete";
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
}

/** New chat-turn observations; older daily aggregates cannot be expanded into turns. */
export interface QuotaUsageDetail {
  id: string;
  day: string;
  timestamp: number;
  purpose: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  tokensBreakdownAvailable: boolean;
  credits: number | null;
  inputWeight: number;
  outputWeight: number;
  usageSource: "reported" | "estimated" | "fixed";
  billingSource: "platform" | "coding_plan";
  operations?: number;
}

export const quotaApi = {
  getSummary: () => request<QuotaSummary>("/quota/summary"),
  /** 近 N 天 token 用量历史（默认 14；后端钳制 1..90） */
  getUsageHistory: (days = 14, includeDetails = false, modelBefore?: string) =>
    request<QuotaUsageHistory>(`/quota/usage/history?days=${Math.max(1, Math.min(90, Math.trunc(days)))}${includeDetails ? "&include_details=1" : ""}${modelBefore ? `&model_before=${encodeURIComponent(modelBefore)}` : ""}`),
  /** 按自然月（YYYY-MM）或自然年（YYYY）查询；用于个人中心的月份/年份切换。 */
  getUsageHistoryPeriod: (params: { month?: string; year?: number }) => {
    const query = new URLSearchParams();
    if (params.month) query.set("month", params.month);
    if (params.year !== undefined) query.set("year", String(params.year));
    return request<QuotaUsageHistory>(`/quota/usage/history?${query.toString()}`);
  },
};
