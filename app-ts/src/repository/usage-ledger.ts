import { addDays } from "../utils/datetime.js";

/**
 * Usage ledger contract (observation-first):
 *  - ai_usage_daily: one aggregated row per day × uid × purpose × model
 *    (business view — what app-ts thinks it spent, with price snapshots);
 *  - ai_gateway_usage: raw Higress usage-logger reports (gateway view),
 *    reconciled against the daily rows by a daily job.
 * Price snapshots are recorded at write time — never recomputed after a
 * price change.
 */

export interface UsageTurnRecord {
  /** "YYYY-MM-DD" in the configured timezone */
  day: string;
  /** "0" = platform / anonymous */
  uid: string;
  /** billing label (llm provider X-Purpose), e.g. "chat" */
  purpose: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  /** micro-Yuan (1e-6 元) — integer accumulation, no float drift */
  costMicroYuan: number;
}

/** New per-turn observations. Historical daily aggregates cannot be expanded into these records. */
export interface UsageDetailRecord {
  id: string;
  uid: string;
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

export interface GatewayUsageReport {
  requestId: string;
  endpoint?: string;
  uid?: string;
  model: string;
  purpose: string;
  promptTokens: number;
  completionTokens: number;
  status: string;
  receivedAt: number;
}

/** One observed provider request. Missing usage is distinct from zero usage. */
export interface ModelCallRecord {
  id: string;
  requestId?: string;
  turnId?: string;
  sessionId?: string;
  assistantMessageId?: string;
  uid?: string;
  model: string;
  purpose: string;
  source: "gateway" | "coding_plan";
  startedAt: number;
  finishedAt?: number;
  status: "started" | "succeeded" | "failed" | "incomplete";
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
}

/** Token/cost/call counters shared by every usage aggregate below. */
export interface UsageCounters {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  costMicroYuan: number;
}

/** One day's aggregate inside a range query (ascending by day). */
export interface UsageDayAggregate extends UsageCounters {
  /** "YYYY-MM-DD" business-local day */
  day: string;
  /** per-day split (today/drill-down views; optional — the history endpoint only uses the flat totals) */
  byPurpose?: UsagePurposeAggregate[];
  byModel?: UsageModelAggregate[];
}

export interface UsageModelAggregate extends UsageCounters {
  model: string;
}

export interface UsagePurposeAggregate extends UsageCounters {
  purpose: string;
}

/** Result of a uid range query: every day in [fromDay, toDay] + range breakdowns. */
export interface UsageRangeResult {
  /** ascending by day; days without rows are present with zero counters */
  days: UsageDayAggregate[];
  /** descending by total (input+output) tokens */
  models: UsageModelAggregate[];
  /** descending by total (input+output) tokens */
  purposes: UsagePurposeAggregate[];
  totals: UsageCounters;
}

/**
 * One aggregated daily row as stored in ai_usage_daily (day × uid × purpose ×
 * model, without the uid key). Both backends feed {@link buildUsageRange}.
 */
export interface UsageRangeRow {
  day: string;
  purpose: string;
  model: string;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  costMicroYuan: number;
}

export interface UsageLedgerRepository {
  recordModelCall?(rec: ModelCallRecord): Promise<void>;
  listModelCalls?(uid: string, fromMs: number, toMs: number, limit: number, before?: { startedAt: number; id: string }): Promise<ModelCallRecord[]>;
  listReconciliationWindow?(fromMs: number, toMs: number, limit: number): Promise<{ calls: ModelCallRecord[]; reports: GatewayUsageReport[]; truncated: boolean }>;
  listTurnDetailsForDay?(day: string, limit: number): Promise<{ details: UsageDetailRecord[]; truncated: boolean }>;
  recordTurn(rec: UsageTurnRecord): Promise<void>;
  recordDetail?(rec: UsageDetailRecord): Promise<void>;
  listDetails?(uid: string, fromDay: string, toDay: string, limit: number): Promise<UsageDetailRecord[]>;
  recordGatewayReport(report: GatewayUsageReport): Promise<void>;
  /** 某自然日的业务面聚合（对账 job 用） */
  summarizeDaily(day: string): Promise<DailyLedgerSummary>;
  /** 网关面在 [fromMs, toMs) 窗口内的聚合（对账 job 用） */
  summarizeGatewayWindow(fromMs: number, toMs: number): Promise<GatewayLedgerSummary>;
  /**
   * 用户用量历史（/quota/usage/history）：uid 在 [fromDay, toDay]（含端点）
   * 的按日聚合 + 模型/用途拆分 + 区间合计。缺失账本/查询失败返回空结果，
   * 绝不向路由抛错。
   */
  listDailyRange(uid: string, fromDay: string, toDay: string): Promise<UsageRangeResult>;
}

export interface DailyLedgerSummary {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  costMicroYuan: number;
  rows: number;
}

export interface GatewayLedgerSummary {
  requests: number;
  promptTokens: number;
  completionTokens: number;
}

export interface UsagePrices {
  input: number;  // 元 / million input tokens
  output: number; // 元 / million output tokens
}

export function emptyUsageCounters(): UsageCounters {
  return { calls: 0, inputTokens: 0, outputTokens: 0, costMicroYuan: 0 };
}

/** Gap-free empty range (used when the ledger is absent/unavailable: no day rows). */
export function emptyUsageRange(): UsageRangeResult {
  return { days: [], models: [], purposes: [], totals: emptyUsageCounters() };
}

/** Inclusive list of "YYYY-MM-DD" labels; [] on malformed input (never loops). */
export function eachDay(fromDay: string, toDay: string): string[] {
  const valid = (d: string) => /^\d{4}-\d{2}-\d{2}$/.test(d);
  if (!valid(fromDay) || !valid(toDay) || fromDay > toDay) return [];
  const days: string[] = [];
  let cursor = fromDay;
  // at most 366 days: the route clamps to 90, this only guards a bad caller
  while (cursor <= toDay && days.length < 366) {
    days.push(cursor);
    cursor = addDays(cursor, 1);
  }
  return days;
}

function addCounters(target: UsageCounters, row: UsageRangeRow): void {
  target.calls += row.calls;
  target.inputTokens += row.inputTokens;
  target.outputTokens += row.outputTokens;
  target.costMicroYuan += row.costMicroYuan;
}

function totalTokens(c: UsageCounters): number {
  return c.inputTokens + c.outputTokens;
}

interface DayBucket {
  counters: UsageCounters;
  byPurpose: Map<string, UsageCounters>;
  byModel: Map<string, UsageCounters>;
}

function bucketOf(map: Map<string, UsageCounters>, key: string): UsageCounters {
  let bucket = map.get(key);
  if (!bucket) {
    bucket = emptyUsageCounters();
    map.set(key, bucket);
  }
  return bucket;
}

/**
 * Aggregate daily ledger rows into the history range (pure, shared by the
 * memory + Mongo implementations so both backends shape identical results).
 * Missing days are zero-filled, so the chart always gets a gap-free series.
 */
export function buildUsageRange(rows: UsageRangeRow[], fromDay: string, toDay: string): UsageRangeResult {
  const days = new Map<string, DayBucket>();
  const models = new Map<string, UsageCounters>();
  const purposes = new Map<string, UsageCounters>();
  const totals = emptyUsageCounters();

  for (const row of rows) {
    // defensive: Mongo docs written before uid/day invariants are ignored, not thrown on
    if (!row || typeof row.day !== "string" || row.day < fromDay || row.day > toDay) continue;
    let day = days.get(row.day);
    if (!day) {
      day = { counters: emptyUsageCounters(), byPurpose: new Map(), byModel: new Map() };
      days.set(row.day, day);
    }
    addCounters(day.counters, row);
    addCounters(bucketOf(day.byPurpose, row.purpose ?? ""), row);
    addCounters(bucketOf(day.byModel, row.model ?? ""), row);
    addCounters(bucketOf(models, row.model ?? ""), row);
    addCounters(bucketOf(purposes, row.purpose ?? ""), row);
    addCounters(totals, row);
  }

  const dayAggregates: UsageDayAggregate[] = eachDay(fromDay, toDay).map((day) => {
    const bucket = days.get(day);
    if (!bucket) return { day, ...emptyUsageCounters() };
    return {
      day,
      ...bucket.counters,
      byPurpose: [...bucket.byPurpose.entries()]
        .map(([purpose, counters]) => ({ purpose, ...counters }))
        .sort((a, b) => totalTokens(b) - totalTokens(a) || a.purpose.localeCompare(b.purpose)),
      byModel: [...bucket.byModel.entries()]
        .map(([model, counters]) => ({ model, ...counters }))
        .sort((a, b) => totalTokens(b) - totalTokens(a) || a.model.localeCompare(b.model)),
    };
  });

  const modelAggregates: UsageModelAggregate[] = [...models.entries()]
    .map(([model, counters]) => ({ model, ...counters }))
    .sort((a, b) => totalTokens(b) - totalTokens(a) || a.model.localeCompare(b.model));
  const purposeAggregates: UsagePurposeAggregate[] = [...purposes.entries()]
    .map(([purpose, counters]) => ({ purpose, ...counters }))
    .sort((a, b) => totalTokens(b) - totalTokens(a) || a.purpose.localeCompare(b.purpose));

  return { days: dayAggregates, models: modelAggregates, purposes: purposeAggregates, totals };
}

/**
 * tokens × 元/M-tok → micro-Yuan: cost(元) = tokens × price / 1e6, so
 * microYuan = tokens × price exactly — integer math, no drift.
 */
export function costMicroYuan(
  inputTokens: number,
  outputTokens: number,
  prices: UsagePrices | undefined,
): number {
  if (!prices) return 0;
  return Math.round(inputTokens * prices.input) + Math.round(outputTokens * prices.output);
}

