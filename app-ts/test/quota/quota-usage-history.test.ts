import Fastify from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { runWithRequestContext } from "../../src/context/request-context.js";
import { registerQuotaRoutes } from "../../src/transport/http/routes/quota.js";
import { MemoryUsageLedger } from "../../src/repository/memory/usage-ledger.js";
import type { UsageLedgerRepository, UsageTurnRecord } from "../../src/repository/usage-ledger.js";
import type { QuotaService } from "../../src/services/quota.js";
import { addDays, today } from "../../src/utils/datetime.js";

/**
 * Usage-history tests (GET /quota/usage/history):
 *  - memory ledger range aggregation (day zero-fill, model/purpose splits, totals, uid isolation);
 *  - route shape (snake_case payload) + anonymous/absent-ledger/throwing-ledger tolerance;
 *  - days clamping 1..90 and the business-local "today" window.
 */

function turn(over: Partial<UsageTurnRecord>): UsageTurnRecord {
  return {
    day: "2026-11-24",
    uid: "42",
    purpose: "chat",
    model: "model-a",
    inputTokens: 100,
    outputTokens: 40,
    costMicroYuan: 5,
    ...over,
  };
}

const quotaStub = {
  summary: async (uid?: string) => ({ enabled: true, unit: "credit", tier: "free", uid: uid ?? "anon" }),
} as unknown as QuotaService;

function buildApp(ledger: UsageLedgerRepository | null) {
  const app = Fastify();
  app.addHook("onRequest", (req, _reply, done) => {
    const raw = req.headers["x-uid"];
    runWithRequestContext(
      { requestId: "test", uid: typeof raw === "string" ? raw : undefined, startedAt: Date.now() },
      done,
    );
  });
  const quota = { ...quotaStub, listUsageDetails: async (uid: string, from: string, to: string, limit: number) =>
    ledger?.listDetails ? ledger.listDetails(uid, from, to, limit) : null } as unknown as QuotaService;
  registerQuotaRoutes(app, { quota, ledger });
  return app;
}

const apps: ReturnType<typeof buildApp>[] = [];
function appFor(ledger: UsageLedgerRepository | null) {
  const app = buildApp(ledger);
  apps.push(app);
  return app;
}

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

describe("per-turn usage details", () => {
  it("deduplicates a turn and exposes only the requesting user's records", async () => {
    const ledger = new MemoryUsageLedger();
    const rec = { id: "turn-1", uid: "42", day: today(), timestamp: Date.now(), purpose: "chat", model: "m1",
      inputTokens: 100, outputTokens: 20, totalTokens: 120, tokensBreakdownAvailable: true, credits: 130, inputWeight: 1, outputWeight: 1.5,
      usageSource: "reported" as const, billingSource: "platform" as const };
    await ledger.recordDetail(rec);
    await ledger.recordDetail({ ...rec, credits: 999 });
    await ledger.recordDetail({ ...rec, id: "other", uid: "7" });
    const response = await appFor(ledger).inject({ method: "GET", url: "/quota/usage/history?days=1&include_details=1", headers: { "x-uid": "42" } });
    expect(response.statusCode).toBe(200);
    expect(response.json().details_available).toBe(true);
    expect(response.json().details).toHaveLength(1);
    expect(response.json().details[0]).toMatchObject({ id: "turn-1", credits: 130 });
    expect(response.json().details[0]).not.toHaveProperty("uid");
  });

  it("reports detail storage errors without inventing empty usage", async () => {
    const ledger = new MemoryUsageLedger();
    ledger.listDetails = async () => { throw new Error("unavailable"); };
    const response = await appFor(ledger).inject({ method: "GET", url: "/quota/usage/history?include_details=1", headers: { "x-uid": "42" } });
    expect(response.json()).toMatchObject({ details_available: false, details: [] });
  });
});

describe("memory usage ledger listDailyRange", () => {
  it("paginates model calls without crossing user boundaries", async () => {
    const ledger = new MemoryUsageLedger();
    const at = Date.now();
    const common = { model: "m", purpose: "chat", source: "gateway" as const, startedAt: at, status: "succeeded" as const };
    await ledger.recordModelCall({ ...common, id: "b", uid: "42" });
    await ledger.recordModelCall({ ...common, id: "a", uid: "42" });
    await ledger.recordModelCall({ ...common, id: "z", uid: "other" });
    const first = await ledger.listModelCalls("42", 0, at + 1, 1);
    const second = await ledger.listModelCalls("42", 0, at + 1, 1, { startedAt: first[0].startedAt, id: first[0].id });
    expect(first.map(c => c.id)).toEqual(["b"]);
    expect(second.map(c => c.id)).toEqual(["a"]);
  });

  it("returns model calls only for the authenticated user", async () => {
    const ledger = new MemoryUsageLedger();
    const common = { model: "m", purpose: "chat", source: "gateway" as const, startedAt: Date.now(), status: "succeeded" as const };
    await ledger.recordModelCall({ ...common, id: "own", uid: "42" });
    await ledger.recordModelCall({ ...common, id: "other", uid: "99" });
    const res = await appFor(ledger).inject({ method: "GET", url: "/quota/usage/history?days=7&include_details=1", headers: { "x-uid": "42" } });
    expect(res.statusCode).toBe(200);
    expect(res.json().model_calls).toEqual([expect.objectContaining({ id: "own" })]);
    expect(res.json().model_calls[0]).not.toHaveProperty("uid");
  });
  it("aggregates per day, splits models/purposes, zero-fills gaps and isolates uid", async () => {
    const ledger = new MemoryUsageLedger();
    await ledger.recordTurn(turn({ day: "2026-11-24", model: "model-a", purpose: "chat", inputTokens: 100, outputTokens: 40, costMicroYuan: 5 }));
    await ledger.recordTurn(turn({ day: "2026-11-24", model: "model-b", purpose: "grade", inputTokens: 50, outputTokens: 10, costMicroYuan: 3 }));
    await ledger.recordTurn(turn({ day: "2026-11-26", model: "model-b", purpose: "chat", inputTokens: 20, outputTokens: 5, costMicroYuan: 2 }));
    // other uid + out-of-range day must not leak into the result
    await ledger.recordTurn(turn({ day: "2026-11-24", uid: "7", inputTokens: 999, outputTokens: 999 }));
    await ledger.recordTurn(turn({ day: "2026-11-20", inputTokens: 888 }));

    const range = await ledger.listDailyRange("42", "2026-11-23", "2026-11-27");

    expect(range.days.map((d) => d.day)).toEqual([
      "2026-11-23",
      "2026-11-24",
      "2026-11-25",
      "2026-11-26",
      "2026-11-27",
    ]);
    expect(range.days[0]).toMatchObject({ calls: 0, inputTokens: 0, outputTokens: 0, costMicroYuan: 0 });
    expect(range.days[1]).toMatchObject({
      day: "2026-11-24",
      calls: 2,
      inputTokens: 150,
      outputTokens: 50,
      costMicroYuan: 8,
    });
    expect(range.days[1].byModel?.map((m) => m.model)).toEqual(["model-a", "model-b"]);
    expect(range.days[1].byPurpose?.map((p) => p.purpose)).toEqual(["chat", "grade"]);
    expect(range.days[2]).toMatchObject({ day: "2026-11-25", calls: 0, inputTokens: 0 });
    expect(range.days[3]).toMatchObject({ day: "2026-11-26", calls: 1, inputTokens: 20, outputTokens: 5 });

    expect(range.models).toEqual([
      { model: "model-a", calls: 1, inputTokens: 100, outputTokens: 40, costMicroYuan: 5 },
      { model: "model-b", calls: 2, inputTokens: 70, outputTokens: 15, costMicroYuan: 5 },
    ]);
    expect(range.purposes).toEqual([
      { purpose: "chat", calls: 2, inputTokens: 120, outputTokens: 45, costMicroYuan: 7 },
      { purpose: "grade", calls: 1, inputTokens: 50, outputTokens: 10, costMicroYuan: 3 },
    ]);
    expect(range.totals).toEqual({ calls: 3, inputTokens: 170, outputTokens: 55, costMicroYuan: 10 });
  });

  it("returns no days for an inverted range", async () => {
    const ledger = new MemoryUsageLedger();
    const range = await ledger.listDailyRange("42", "2026-11-27", "2026-11-23");
    expect(range.days).toEqual([]);
    expect(range.totals).toEqual({ calls: 0, inputTokens: 0, outputTokens: 0, costMicroYuan: 0 });
  });
});

describe("GET /quota/usage/history", () => {
  it("returns the snake_case day/model/purpose contract for the signed-in uid", async () => {
    const ledger = new MemoryUsageLedger();
    await ledger.recordTurn(turn({ day: today(), inputTokens: 100, outputTokens: 50, costMicroYuan: 7 }));
    await ledger.recordTurn(turn({ day: addDays(today(), -1), model: "model-b", purpose: "grade", inputTokens: 20, outputTokens: 5, costMicroYuan: 3 }));

    const res = await appFor(ledger).inject({
      method: "GET",
      url: "/quota/usage/history?days=14",
      headers: { "x-uid": "42" },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.unit).toBe("token");
    expect(body.enabled).toBe(true);
    expect(body.days).toHaveLength(14);
    expect(body.days[13].day).toBe(today());
    expect(body.days[13].input_tokens).toBe(100);
    expect(body.days[13].output_tokens).toBe(50);
    expect(body.days[12].day).toBe(addDays(today(), -1));
    expect(body.models[0]).toMatchObject({ model: "model-a", tokens: 150, cost_micro_yuan: 7 });
    expect(body.purposes[0]).toMatchObject({ purpose: "chat", tokens: 150, calls: 1 });
    expect(body.totals).toEqual({ input_tokens: 120, output_tokens: 55, calls: 2, cost_micro_yuan: 10 });
  });

  it("returns an empty payload (no error) for anonymous callers", async () => {
    const ledger = new MemoryUsageLedger();
    await ledger.recordTurn(turn({ day: today() }));
    const res = await appFor(ledger).inject({ method: "GET", url: "/quota/usage/history" });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.enabled).toBe(true);
    expect(body.days).toEqual([]);
    expect(body.models).toEqual([]);
    expect(body.purposes).toEqual([]);
    expect(body.totals).toEqual({ input_tokens: 0, output_tokens: 0, calls: 0, cost_micro_yuan: 0 });
  });

  it("degrades to empty when the ledger is absent or throws (never 5xx)", async () => {
    const noLedger = await appFor(null).inject({
      method: "GET",
      url: "/quota/usage/history",
      headers: { "x-uid": "42" },
    });
    expect(noLedger.statusCode).toBe(200);
    expect(noLedger.json()).toMatchObject({ enabled: false, days: [] });

    const broken: UsageLedgerRepository = {
      recordTurn: async () => undefined,
      recordGatewayReport: async () => undefined,
      summarizeDaily: async () => ({ calls: 0, inputTokens: 0, outputTokens: 0, costMicroYuan: 0, rows: 0 }),
      summarizeGatewayWindow: async () => ({ requests: 0, promptTokens: 0, completionTokens: 0 }),
      listDailyRange: async () => {
        throw new Error("mongo down");
      },
      close: async () => undefined,
    };
    const res = await appFor(broken).inject({
      method: "GET",
      url: "/quota/usage/history",
      headers: { "x-uid": "42" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ enabled: true, days: [], models: [], purposes: [] });
  });

  it("clamps ?days to 1..90 and defaults to 14", async () => {
    const ledger = new MemoryUsageLedger();
    const app = appFor(ledger);
    const days = async (query: string) => {
      const res = await app.inject({ method: "GET", url: `/quota/usage/history${query}`, headers: { "x-uid": "42" } });
      expect(res.statusCode).toBe(200);
      return res.json().days as { day: string }[];
    };

    expect(await days("")).toHaveLength(14);
    expect(await days("?days=abc")).toHaveLength(14);
    expect(await days("?days=0")).toHaveLength(1);
    expect((await days("?days=999"))[0].day).toBe(addDays(today(), -89));
    expect((await days("?days=7"))[6].day).toBe(today());
  });


  it("supports month/year ranges and returns per-day model splits", async () => {
    const ledger = new MemoryUsageLedger();
    const todayDay = today();
    const month = todayDay.slice(0, 7);
    const year = Number(todayDay.slice(0, 4));
    await ledger.recordTurn(turn({ day: todayDay, model: "model-a", inputTokens: 100, outputTokens: 20 }));
    await ledger.recordTurn(turn({ day: todayDay, model: "model-b", inputTokens: 30, outputTokens: 10, costMicroYuan: 2 }));

    const app = appFor(ledger);
    const monthRes = await app.inject({
      method: "GET",
      url: "/quota/usage/history?month=" + month,
      headers: { "x-uid": "42" },
    });
    expect(monthRes.statusCode).toBe(200);
    const monthBody = monthRes.json();
    expect(monthBody.days.length).toBeGreaterThanOrEqual(28);
    expect(monthBody.days.length).toBeLessThanOrEqual(31);
    const todayRow = monthBody.days.find((day: { day: string }) => day.day === todayDay);
    expect(todayRow).toBeTruthy();
    expect(todayRow.by_model).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ model: "model-a", tokens: 120 }),
        expect.objectContaining({ model: "model-b", tokens: 40 }),
      ]),
    );

    const yearRes = await app.inject({
      method: "GET",
      url: "/quota/usage/history?year=" + year,
      headers: { "x-uid": "42" },
    });
    const yearBody = yearRes.json();
    expect(yearBody.days.length).toBeGreaterThanOrEqual(365);
    expect(yearBody.days[0].day).toBe(year + "-01-01");
  });

  it("keeps GET /quota/summary unchanged", async () => {
    const res = await appFor(new MemoryUsageLedger()).inject({
      method: "GET",
      url: "/quota/summary",
      headers: { "x-uid": "42" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ enabled: true, unit: "credit", uid: "42" });
  });
});
