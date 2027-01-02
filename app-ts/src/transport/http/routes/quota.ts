import type { FastifyInstance, FastifyRequest } from "fastify";
import { getRequestContext } from "../../../context/request-context.js";
import { createLogger } from "../../../logger.js";
import { hashClientKey, type QuotaService } from "../../../services/quota.js";
import type { UsageLedgerRepository, UsageRangeResult } from "../../../repository/usage-ledger.js";
import { addDays, formatDateIn, today } from "../../../utils/datetime.js";

const log = createLogger("QUOTA_ROUTES");

const DEFAULT_HISTORY_DAYS = 14;
const MAX_HISTORY_DAYS = 90;

/** One day in the /quota/usage/history series (snake_case additive contract). */
export interface QuotaUsageHistoryDay {
  /** "YYYY-MM-DD" business-local day */
  day: string;
  input_tokens: number;
  output_tokens: number;
  calls: number;
  /** micro-Yuan (1e-6 元) */
  cost_micro_yuan: number;
  /** per-day model split for stacked bars / drill-down (input+output tokens) */
  by_model: QuotaUsageHistoryModel[];
}

export interface QuotaUsageHistoryModel {
  model: string;
  /** input + output tokens over the range */
  tokens: number;
  cost_micro_yuan: number;
}

export interface QuotaUsageHistoryPurpose {
  purpose: string;
  /** input + output tokens over the range */
  tokens: number;
  calls: number;
}

export interface QuotaUsageHistoryResponse {
  unit: "token";
  /** history data source is available (ledger wired); false → client keeps summary-only mode */
  enabled: boolean;
  days: QuotaUsageHistoryDay[];
  models: QuotaUsageHistoryModel[];
  purposes: QuotaUsageHistoryPurpose[];
  totals: {
    input_tokens: number;
    output_tokens: number;
    calls: number;
    cost_micro_yuan: number;
  };
}

interface HistoryRange {
  fromDay: string;
  toDay: string;
}

/** "YYYY-MM" → first/last day of that month (business-local calendar labels). */
function monthRange(month: string): HistoryRange | null {
  const match = /^(\d{4})-(\d{2})$/.exec(month.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const monthIndex = Number(match[2]);
  if (year < 2000 || year > 2100 || monthIndex < 1 || monthIndex > 12) return null;
  const last = new Date(Date.UTC(year, monthIndex, 0)).getUTCDate();
  return {
    fromDay: year + "-" + String(monthIndex).padStart(2, "0") + "-01",
    toDay: year + "-" + String(monthIndex).padStart(2, "0") + "-" + String(last).padStart(2, "0"),
  };
}

/** "YYYY" → Jan 1..Dec 31 (business-local calendar labels). */
function yearRange(year: number): HistoryRange | null {
  if (!Number.isInteger(year) || year < 2000 || year > 2100) return null;
  return { fromDay: year + "-01-01", toDay: year + "-12-31" };
}

/**
 * Resolve the requested range:
 *  - ?month=YYYY-MM → that calendar month;
 *  - ?year=YYYY     → that calendar year;
 *  - otherwise ?days=1..90 (default 14), ending at business-local today.
 */
function resolveHistoryRange(query: Record<string, unknown> | undefined): HistoryRange {
  const month = typeof query?.month === "string" ? query.month.trim() : "";
  if (month) {
    const range = monthRange(month);
    if (range) return range;
  }
  const rawYear =
    typeof query?.year === "number"
      ? query.year
      : typeof query?.year === "string" && query.year.trim() !== ""
        ? Number.parseInt(query.year, 10)
        : Number.NaN;
  if (Number.isFinite(rawYear)) {
    const range = yearRange(rawYear);
    if (range) return range;
  }
  const toDay = today();
  return { fromDay: addDays(toDay, -(clampDays(query?.days) - 1)), toDay };
}

/** ?days= 1..90 (default 14); non-numeric falls back to the default, out-of-range clamps. */
function clampDays(raw: unknown): number {
  const parsed =
    typeof raw === "number"
      ? Math.trunc(raw)
      : typeof raw === "string" && raw.trim() !== ""
        ? Number.parseInt(raw, 10)
        : Number.NaN;
  if (!Number.isFinite(parsed)) return DEFAULT_HISTORY_DAYS;
  return Math.min(MAX_HISTORY_DAYS, Math.max(1, parsed));
}

function emptyHistory(enabled: boolean): QuotaUsageHistoryResponse {
  return {
    unit: "token",
    enabled,
    days: [],
    models: [],
    purposes: [],
    totals: { input_tokens: 0, output_tokens: 0, calls: 0, cost_micro_yuan: 0 },
  };
}

function toHistoryResponse(range: UsageRangeResult, enabled: boolean): QuotaUsageHistoryResponse {
  return {
    unit: "token",
    enabled,
    days: range.days.map((day) => ({
      day: day.day,
      input_tokens: day.inputTokens,
      output_tokens: day.outputTokens,
      calls: day.calls,
      cost_micro_yuan: day.costMicroYuan,
      by_model: (day.byModel ?? []).map((model) => ({
        model: model.model,
        tokens: model.inputTokens + model.outputTokens,
        cost_micro_yuan: model.costMicroYuan,
      })),
    })),
    models: range.models.map((model) => ({
      model: model.model,
      tokens: model.inputTokens + model.outputTokens,
      cost_micro_yuan: model.costMicroYuan,
    })),
    purposes: range.purposes.map((purpose) => ({
      purpose: purpose.purpose,
      tokens: purpose.inputTokens + purpose.outputTokens,
      calls: purpose.calls,
    })),
    totals: {
      input_tokens: range.totals.inputTokens,
      output_tokens: range.totals.outputTokens,
      calls: range.totals.calls,
      cost_micro_yuan: range.totals.costMicroYuan,
    },
  };
}

/**
 * GET /quota/summary — the signed-in user's (or the IP bucket's) unified token
 * usage: rolling 5-hour + day + month windows, per-kind breakdown, model
 * weights and the cost block. Consumed by the chat badge, the quota page and
 * the membership center.
 *
 * Also returns the codingPlan section: actual provider tokens burned by the
 * user's own Coding Plan (5h/day/month + today's per-model split + turn count).
 * Those tokens are paid by the user's third-party plan, so they never move the
 * platform windows above — the section is additive/backwards compatible and
 * stays zero for anonymous callers or when quota counting is disabled.
 *
 * GET /quota/usage/history?days=14 — per-day token/cost history from the usage
 * ledger (ai_usage_daily), plus model/purpose breakdowns and range totals.
 * Anonymous callers and an absent ledger return an empty payload (never an
 * error); the window always ends at the business-local "today" (config TZ).
 * Additive endpoint: old clients simply ignore it.
 */
export function registerQuotaRoutes(
  app: FastifyInstance,
  deps: { quota: QuotaService; ledger?: UsageLedgerRepository | null },
): void {
  app.get("/quota/summary", async (req: FastifyRequest) => {
    const uid = getRequestContext()?.uid;
    // anonymous callers still get their IP bucket's numbers (login prompt included)
    const clientKey = hashClientKey(req.ip ?? "");
    return deps.quota.summary(uid, clientKey);
  });

  app.get("/quota/usage/history", async (req: FastifyRequest) => {
    const ledger = deps.ledger ?? null;
    const enabled = ledger !== null;
    const query = (req.query as Record<string, unknown> | undefined) ?? {};
    const { fromDay, toDay } = resolveHistoryRange(query);
    const uid = getRequestContext()?.uid;
    // History is per-user: anonymous/absent uid gets an empty payload with 200.
    if (!uid || !ledger) return emptyHistory(enabled);

    try {
      const range = await ledger.listDailyRange(uid, fromDay, toDay);
      const response = toHistoryResponse(range, enabled);
      if (query.include_details !== "1") return response;
      try {
        const records = await deps.quota.listUsageDetails(uid, fromDay, toDay, 100);
        if (!records) return { ...response, details_available: false, details: [] };
        const fromMs = Date.parse(`${fromDay}T00:00:00Z`) - 86_400_000;
        const toMs = Date.parse(`${addDays(toDay, 1)}T00:00:00Z`) + 86_400_000;
        let modelCalls: Awaited<ReturnType<NonNullable<UsageLedgerRepository["listModelCalls"]>>> | undefined;
        try {
          const cursorMatch = typeof query.model_before === "string" ? /^(\d{1,16}):([a-zA-Z0-9-]{1,64})$/.exec(query.model_before) : null;
          const before = cursorMatch ? { startedAt: Number(cursorMatch[1]), id: cursorMatch[2] } : undefined;
          modelCalls = await ledger.listModelCalls?.(uid, fromMs, toMs, 101, before);
        } catch (err) {
          log.warn(`[QUOTA] model calls unavailable: ${err instanceof Error ? err.message : err}`);
        }
        const page = modelCalls?.slice(0, 100);
        const filteredCalls = page?.filter(call => {
          const day = formatDateIn(new Date(call.startedAt));
          return day >= fromDay && day <= toDay;
        });
        return {
          ...response,
          details_available: true,
          details: records.map(({ uid: _uid, ...record }) => record),
          model_calls_available: modelCalls !== undefined,
          model_calls_truncated: (modelCalls?.length ?? 0) > 100,
          model_calls_next: (modelCalls?.length ?? 0) > 100 && page?.length ? `${page[page.length - 1].startedAt}:${page[page.length - 1].id}` : null,
          model_calls: (filteredCalls ?? []).map(({ uid: _uid, ...call }) => call),
        };
      } catch (err) {
        log.warn(`[QUOTA] usage details unavailable: ${err instanceof Error ? err.message : err}`);
        return { ...response, details_available: false, details: [] };
      }
    } catch (err) {
      // Missing/unreachable ledger must never 5xx the client (summary-only fallback).
      log.warn(
        `[QUOTA] usage history unavailable: ${err instanceof Error ? err.message : err}`,
      );
      return emptyHistory(enabled);
    }
  });
}
