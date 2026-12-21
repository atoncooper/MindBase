/**
 * Backend-owned membership quota catalog (app-pay /internal/pay/ai-quota-plans).
 *
 * V13/V14 move every membership quota number out of app-ts config: the tier
 * Credits allowances, the AI quota policy (switch, windows, model prices,
 * weights, per-operation costs, degrade/cost thresholds) and the per-tier
 * cloud/sandbox quotas. This provider loads the catalog at runtime with a
 * short TTL cache.
 *
 * Failure semantics mirror the membership lookup: a cache hit keeps serving
 * until it can be refreshed; a cold-start failure returns null and the quota
 * layer fails OPEN (skip limits) instead of locking every member out.
 */
import { createLogger } from "../logger.js";

const log = createLogger("QUOTA_PLAN");

export type QuotaTier = "free" | "vip" | "svip" | "promax";

export const QUOTA_TIERS: readonly QuotaTier[] = ["free", "vip", "svip", "promax"];

export interface QuotaModelPrice {
  input: number;
  output: number;
}

export interface QuotaModelWeight {
  input?: number;
  output?: number;
}

/** Everything that used to live in app-ts `quota.*` policy keys. */
export interface AiQuotaPolicy {
  /** Master gate: false = record usage only, no limits/degrade. */
  enabled: boolean;
  /** Rolling window length and bucket size (minutes). */
  fiveHourMinutes: number;
  bucketMinutes: number;
  /** Daily usage percentage per tier that switches to L1 (truncated output). */
  degradeAtPercent: Record<string, number>;
  /** L1 per-turn output token budget (0 = no cap). */
  l1MaxOutputTokens: number;
  costSoftMicroYuan: Record<string, number>;
  costGuardEnabled: boolean;
  costGuardMicroYuan: Record<string, number>;
  /** Model list prices (yuan per million tokens); used for cost + quota weights. */
  prices: Record<string, QuotaModelPrice>;
  /** Explicit quota weight overrides (missing = derived from price / reference). */
  modelWeights: Record<string, QuotaModelWeight>;
  /** Estimated normalized tokens per non-chat AI operation. */
  kindTokenCost: Record<string, number>;
  /** Models paid by the user's own Coding Plan (never consume platform quota). */
  externalModels: string[];
}

export interface AiQuotaPlanRow {
  tier: QuotaTier;
  /** Monthly list price (yuan) derived by app-pay from the active SKU catalog. */
  priceYuan: number;
  fiveHourTokens: number;
  dailyTokens: number;
  monthlyTokens: number;
  /** Daily turn cap for a user-supplied Coding Plan; 0 = no access. */
  codingPlanDailyTurns: number;
}

export interface AiQuotaPlanCatalog {
  referencePricePerMTok: number;
  plans: Record<QuotaTier, AiQuotaPlanRow>;
  policy: AiQuotaPolicy;
}

/** The narrow provider seam used by QuotaService (tests inject a static catalog). */
export interface AiQuotaPlanProvider {
  get(): Promise<AiQuotaPlanCatalog | null>;
}

export interface AppPayAiQuotaPlanCatalogOptions {
  baseUrl: string;
  apiKey: string;
  timeoutMs: number;
  /** Success-cache TTL (same knob as the membership lookup). */
  cacheTtlMs: number;
  /** Short retry delay after a failed refresh. */
  failureCacheTtlMs: number;
  fetchImpl?: typeof fetch;
}

function nonNegativeInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && Number.isInteger(value) && value >= 0
    ? value
    : null;
}

function positiveInteger(value: unknown): number | null {
  const n = nonNegativeInteger(value);
  return n !== null && n > 0 ? n : null;
}

function nonNegativeNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function positiveNumber(value: unknown): number | null {
  const n = nonNegativeNumber(value);
  return n !== null && n > 0 ? n : null;
}

function isTier(value: unknown): value is QuotaTier {
  return typeof value === "string" && (QUOTA_TIERS as readonly string[]).includes(value);
}

function parseTierNumberMap(raw: unknown, max?: number): Record<string, number> | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const out: Record<string, number> = {};
  for (const tier of QUOTA_TIERS) {
    const n = nonNegativeNumber(obj[tier]);
    if (n === null || (max !== undefined && n > max)) return null;
    out[tier] = n;
  }
  return out;
}

function parsePriceMap(raw: unknown): Record<string, QuotaModelPrice> | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const out: Record<string, QuotaModelPrice> = {};
  for (const [model, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!model.trim() || value === null || typeof value !== "object") return null;
    const v = value as Record<string, unknown>;
    const input = nonNegativeNumber(v.input);
    const output = nonNegativeNumber(v.output);
    if (input === null || output === null) return null;
    out[model] = { input, output };
  }
  return out;
}

function parseWeightMap(raw: unknown): Record<string, QuotaModelWeight> | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const out: Record<string, QuotaModelWeight> = {};
  for (const [model, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!model.trim() || value === null || typeof value !== "object") return null;
    const v = value as Record<string, unknown>;
    const weight: QuotaModelWeight = {};
    if (v.input !== undefined) {
      const input = nonNegativeNumber(v.input);
      if (input === null) return null;
      weight.input = input;
    }
    if (v.output !== undefined) {
      const output = nonNegativeNumber(v.output);
      if (output === null) return null;
      weight.output = output;
    }
    out[model] = weight;
  }
  return out;
}

function parseKindCosts(raw: unknown): Record<string, number> | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const out: Record<string, number> = {};
  for (const [kind, value] of Object.entries(raw as Record<string, unknown>)) {
    const n = nonNegativeInteger(value);
    if (!kind.trim() || n === null) return null;
    out[kind] = n;
  }
  return out;
}

function parseExternalModels(raw: unknown): string[] | null {
  if (!Array.isArray(raw)) return null;
  const out: string[] = [];
  for (const value of raw) {
    if (typeof value !== "string" || !value.trim()) return null;
    if (!out.includes(value)) out.push(value);
  }
  return out;
}

export function parseAiQuotaPolicy(raw: unknown): AiQuotaPolicy | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.enabled !== "boolean") return null;
  const fiveHourMinutes = positiveInteger(obj.fiveHourMinutes);
  const bucketMinutes = positiveInteger(obj.bucketMinutes);
  if (fiveHourMinutes === null || bucketMinutes === null || bucketMinutes > fiveHourMinutes) return null;
  if (fiveHourMinutes > 10080 || Math.ceil(fiveHourMinutes / bucketMinutes) > 1440) return null;
  const degradeAtPercent = parseTierNumberMap(obj.degradeAtPercent, 100);
  const l1MaxOutputTokens = nonNegativeInteger(obj.l1MaxOutputTokens);
  const costSoftMicroYuan = parseTierNumberMap(obj.costSoftMicroYuan);
  if (typeof obj.costGuardEnabled !== "boolean") return null;
  const costGuardMicroYuan = parseTierNumberMap(obj.costGuardMicroYuan);
  const prices = parsePriceMap(obj.prices);
  const modelWeights = parseWeightMap(obj.modelWeights);
  const kindTokenCost = parseKindCosts(obj.kindTokenCost);
  const externalModels = parseExternalModels(obj.externalModels);
  if (
    degradeAtPercent === null ||
    l1MaxOutputTokens === null ||
    costSoftMicroYuan === null ||
    costGuardMicroYuan === null ||
    prices === null ||
    modelWeights === null ||
    kindTokenCost === null ||
    externalModels === null
  ) {
    return null;
  }
  return {
    enabled: obj.enabled,
    fiveHourMinutes,
    bucketMinutes,
    degradeAtPercent,
    l1MaxOutputTokens,
    costSoftMicroYuan,
    costGuardEnabled: obj.costGuardEnabled,
    costGuardMicroYuan,
    prices,
    modelWeights,
    kindTokenCost,
    externalModels,
  };
}

/** Validate the wire payload defensively; anything unexpected is a failed refresh. */
export function parseAiQuotaPlanCatalog(raw: unknown): AiQuotaPlanCatalog | null {
  if (raw === null || typeof raw !== "object") return null;
  const obj = raw as { referencePricePerMTok?: unknown; plans?: unknown; policy?: unknown };
  const reference = positiveNumber(obj.referencePricePerMTok);
  const policy = parseAiQuotaPolicy(obj.policy);
  if (reference === null || policy === null || !Array.isArray(obj.plans)) return null;
  const plans = {} as Record<QuotaTier, AiQuotaPlanRow>;
  for (const item of obj.plans) {
    if (item === null || typeof item !== "object") return null;
    const row = item as Record<string, unknown>;
    const tier = typeof row.tier === "string" ? row.tier.trim().toLowerCase() : "";
    if (!isTier(tier)) return null;
    const priceYuan = nonNegativeNumber(row.priceYuan);
    const fiveHourTokens = nonNegativeInteger(row.fiveHourTokens);
    const dailyTokens = nonNegativeInteger(row.dailyTokens);
    const monthlyTokens = nonNegativeInteger(row.monthlyTokens);
    const codingPlanDailyTurns = nonNegativeInteger(row.codingPlanDailyTurns);
    if (priceYuan === null || fiveHourTokens === null || dailyTokens === null || monthlyTokens === null || codingPlanDailyTurns === null) {
      return null;
    }
    plans[tier] = { tier, priceYuan, fiveHourTokens, dailyTokens, monthlyTokens, codingPlanDailyTurns };
  }
  if (QUOTA_TIERS.some((tier) => !plans[tier])) return null;
  return { referencePricePerMTok: reference, plans, policy };
}

// ── Active catalog snapshot for synchronous helpers ─────────────────────
// QuotaService loads the backend catalog; sync helpers (model weights, prices,
// degrade threshold, external model list) read the last loaded snapshot. A
// cold-start miss leaves it null and the quota layer fails open.

let activeCatalog: AiQuotaPlanCatalog | null = null;

export function setActiveQuotaCatalog(catalog: AiQuotaPlanCatalog | null): void {
  activeCatalog = catalog;
}

export function getActiveQuotaCatalog(): AiQuotaPlanCatalog | null {
  return activeCatalog;
}

export function getActiveQuotaPolicy(): AiQuotaPolicy | null {
  return activeCatalog?.policy ?? null;
}

/**
 * app-pay-backed provider: TTL cache with single-flight and stale-while-revalidate.
 * Never throws; failures keep the last known catalog and retry after a short delay.
 */
export class AppPayAiQuotaPlanCatalog implements AiQuotaPlanProvider {
  private cached: AiQuotaPlanCatalog | null = null;
  private expiresAt = 0;
  private failureUntil = 0;
  private inFlight: Promise<AiQuotaPlanCatalog | null> | null = null;

  constructor(private readonly opts: AppPayAiQuotaPlanCatalogOptions) {}

  async get(): Promise<AiQuotaPlanCatalog | null> {
    const now = Date.now();
    if (this.cached && now < this.expiresAt) return this.cached;
    if (this.cached && now < this.failureUntil) return this.cached;
    if (this.cached) {
      // Stale-while-revalidate: answer from the last known catalog immediately.
      void this.refresh();
      return this.cached;
    }
    if (now < this.failureUntil) return null;
    return this.refresh();
  }

  private refresh(): Promise<AiQuotaPlanCatalog | null> {
    if (this.inFlight) return this.inFlight;
    const flight = this.fetchCatalog()
      .then((catalog) => {
        const now = Date.now();
        if (catalog) {
          this.cached = catalog;
          setActiveQuotaCatalog(catalog);
          this.failureUntil = 0;
          const ttl = Math.max(0, this.opts.cacheTtlMs);
          const jittered = Math.round(ttl * (0.85 + Math.random() * 0.3));
          this.expiresAt = now + jittered;
          return catalog;
        }
        this.failureUntil = now + Math.max(0, this.opts.failureCacheTtlMs);
        if (this.cached) {
          this.expiresAt = now + Math.max(0, this.opts.failureCacheTtlMs);
          return this.cached;
        }
        return null;
      })
      .finally(() => {
        if (this.inFlight === flight) this.inFlight = null;
      });
    this.inFlight = flight;
    return flight;
  }

  private async fetchCatalog(): Promise<AiQuotaPlanCatalog | null> {
    if (!this.opts.apiKey) {
      log.warn("[QUOTA_PLAN] appPay.apiKey empty — quota plans unavailable (quota fails open)");
      return null;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.opts.timeoutMs);
    try {
      const fetcher = this.opts.fetchImpl ?? fetch;
      const res = await fetcher(`${this.opts.baseUrl}/ai-quota-plans`, {
        headers: { apikey: this.opts.apiKey },
        signal: controller.signal,
      });
      if (!res.ok) {
        log.warn(`[QUOTA_PLAN] catalog lookup status=${res.status} (keeping last known)`);
        return null;
      }
      const parsed = parseAiQuotaPlanCatalog(await res.json());
      if (!parsed) {
        log.warn("[QUOTA_PLAN] catalog payload invalid (keeping last known)");
        return null;
      }
      return parsed;
    } catch (err) {
      log.warn(`[QUOTA_PLAN] catalog lookup failed: ${err instanceof Error ? err.message : err} (keeping last known)`);
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
}

/** Test/helper provider: a fixed catalog (or null) without any network I/O. */
export function staticAiQuotaPlanProvider(catalog: AiQuotaPlanCatalog | null): AiQuotaPlanProvider {
  return {
    get: async () => {
      setActiveQuotaCatalog(catalog);
      return catalog;
    },
  };
}
