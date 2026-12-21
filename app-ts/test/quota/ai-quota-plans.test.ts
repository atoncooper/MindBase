import { describe, it, expect } from "vitest";
import {
  AppPayAiQuotaPlanCatalog,
  parseAiQuotaPlanCatalog,
} from "../../src/services/ai-quota-plans.js";
import { makeTestPlanCatalog } from "./plan-helpers.js";

function payload(catalog = makeTestPlanCatalog()) {
  return {
    referencePricePerMTok: catalog.referencePricePerMTok,
    plans: Object.values(catalog.plans),
    policy: catalog.policy,
  };
}

describe("parseAiQuotaPlanCatalog", () => {
  it("accepts the app-pay catalog shape and normalizes tier case", () => {
    const parsed = parseAiQuotaPlanCatalog({
      referencePricePerMTok: 12.5,
      plans: Object.values(makeTestPlanCatalog().plans).reverse().map((p) => ({ ...p, tier: p.tier.toUpperCase() })),
      policy: makeTestPlanCatalog().policy,
    });
    expect(parsed).not.toBeNull();
    expect(parsed?.referencePricePerMTok).toBe(12.5);
    expect(parsed?.plans.free.monthlyTokens).toBe(300000);
    expect(parsed?.plans.promax.codingPlanDailyTurns).toBe(600);
  });

  it("rejects missing tiers, invalid numbers and non-positive reference price", () => {
    const base = payload();
    expect(parseAiQuotaPlanCatalog({ ...base, referencePricePerMTok: 0 })).toBeNull();
    expect(parseAiQuotaPlanCatalog({ ...base, plans: base.plans.slice(0, 3) })).toBeNull();
    expect(parseAiQuotaPlanCatalog({
      ...base,
      plans: base.plans.map((p, i) => (i === 0 ? { ...p, monthlyTokens: -1 } : p)),
    })).toBeNull();
    expect(parseAiQuotaPlanCatalog({ ...base, plans: base.plans.map((p) => ({ ...p, tier: "GOLD" })) })).toBeNull();
    expect(parseAiQuotaPlanCatalog(null)).toBeNull();
  });

  it("requires the backend policy and rejects invalid policy values", () => {
    const base = payload();
    expect(parseAiQuotaPlanCatalog({ referencePricePerMTok: base.referencePricePerMTok, plans: base.plans })).toBeNull();
    expect(parseAiQuotaPlanCatalog({
      ...base,
      policy: { ...base.policy, fiveHourMinutes: 0 },
    })).toBeNull();
    expect(parseAiQuotaPlanCatalog({
      ...base,
      policy: { ...base.policy, degradeAtPercent: { free: 50 } },
    })).toBeNull();
  });
});

describe("AppPayAiQuotaPlanCatalog", () => {
  it("caches a successful load and serves it synchronously on the next call", async () => {
    let calls = 0;
    const provider = new AppPayAiQuotaPlanCatalog({
      baseUrl: "http://pay/internal/pay",
      apiKey: "k",
      timeoutMs: 1000,
      cacheTtlMs: 60_000,
      failureCacheTtlMs: 1000,
      fetchImpl: (async () => {
        calls += 1;
        return new Response(JSON.stringify(payload()), { status: 200 });
      }) as typeof fetch,
    });
    const first = await provider.get();
    const second = await provider.get();
    expect(first?.plans.vip.monthlyTokens).toBe(48_000_000);
    expect(first?.policy.enabled).toBe(false);
    expect(second).toBe(first);
    expect(calls).toBe(1);
  });

  it("returns null on a cold-start failure (quota layer fails open)", async () => {
    const provider = new AppPayAiQuotaPlanCatalog({
      baseUrl: "http://pay/internal/pay",
      apiKey: "k",
      timeoutMs: 1000,
      cacheTtlMs: 60_000,
      failureCacheTtlMs: 1000,
      fetchImpl: (async () => new Response("down", { status: 503 })) as typeof fetch,
    });
    expect(await provider.get()).toBeNull();
  });

  it("keeps the last known catalog when a later refresh fails", async () => {
    let calls = 0;
    let fail = false;
    const provider = new AppPayAiQuotaPlanCatalog({
      baseUrl: "http://pay/internal/pay",
      apiKey: "k",
      timeoutMs: 1000,
      cacheTtlMs: 0,
      failureCacheTtlMs: 60_000,
      fetchImpl: (async () => {
        calls += 1;
        return fail
          ? new Response("down", { status: 503 })
          : new Response(JSON.stringify(payload()), { status: 200 });
      }) as typeof fetch,
    });
    const first = await provider.get();
    expect(first).not.toBeNull();
    fail = true;
    // Expired entry → stale-while-revalidate returns the cached catalog immediately.
    const stale = await provider.get();
    expect(stale).toBe(first);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(calls).toBe(2);
    // Failure backoff: a short window of calls does not retry the failed refresh.
    expect(await provider.get()).toBe(first);
    expect(calls).toBe(2);
  });
});
