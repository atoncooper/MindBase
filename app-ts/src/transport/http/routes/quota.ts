import type { FastifyInstance, FastifyRequest } from "fastify";
import { getRequestContext } from "../../../context/request-context.js";
import { createLogger } from "../../../logger.js";
import { hashClientKey, type QuotaService } from "../../../services/quota.js";
import type { UsageLedgerRepository, UsageRangeResult } from "../../../repository/usage-ledger.js";
import { addDays, today } from "../../../utils/datetime.js";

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
    const days = clampDays((req.query as { days?: unknown } | undefined)?.days);
    const uid = getRequestContext()?.uid;
    // History is per-user: anonymous/absent uid gets an empty payload with 200.
    if (!uid || !ledger) return emptyHistory(enabled);

    const toDay = today();
    const fromDay = addDays(toDay, -(days - 1));
    try {
      const range = await ledger.listDailyRange(uid, fromDay, toDay);
      return toHistoryResponse(range, enabled);
    } catch (err) {
      // Missing/unreachable ledger must never 5xx the client (summary-only fallback).
      log.warn(
        `[QUOTA] usage history unavailable: ${err instanceof Error ? err.message : err}`,
      );
      return emptyHistory(enabled);
    }
  });
}
