import { describe, it, expect } from "vitest";
import { UsageReconciliationJob } from "../../src/services/usage-reconciliation.js";
import { MemoryUsageLedger } from "../../src/repository/memory/usage-ledger.js";
import { formatDateIn } from "../../src/utils/datetime.js";

/**
 * 双账本对账（观测性）：昨日窗口的业务面（按轮）vs 网关面（按模型请求）。
 * usage-logger v0 的网关 token 恒为 0 → missing_data；两侧都有 token 后才
 * 计算 tokenDiffRatio（>10% → warn）。
 */

const NOW = new Date("2026-10-15T10:00:00Z"); // 上海 10-15 18:00
// 昨日窗口（上海）= UTC [10-13T16:00Z, 10-14T16:00Z)

describe("UsageReconciliationJob", () => {
  it("merges request and completion reports idempotently, even if they arrive out of order", async () => {
    const ledger = new MemoryUsageLedger();
    const at = Date.UTC(2026, 9, 14, 12);
    const report = { requestId: "r", model: "m", purpose: "chat", promptTokens: 12, completionTokens: 3, status: "completed", receivedAt: at };
    await ledger.recordGatewayReport(report);
    await ledger.recordGatewayReport({ ...report, status: "request", promptTokens: 0, completionTokens: 0, receivedAt: at + 1000 });
    await ledger.recordGatewayReport(report);
    expect(await ledger.summarizeGatewayWindow(at, at + 2000)).toEqual({ requests: 1, promptTokens: 12, completionTokens: 3 });
  });
  it("compares linked per-call usage to a reported turn without inventing historic calls", async () => {
    const ledger = new MemoryUsageLedger();
    const at = Date.UTC(2026, 9, 14, 12);
    const day = formatDateIn(new Date(NOW.getTime() - 86_400_000));
    await ledger.recordModelCall({ id: "call", uid: "7", assistantMessageId: "message", model: "m", purpose: "chat", source: "gateway", startedAt: at, status: "succeeded", inputTokens: 10, outputTokens: 5 });
    await ledger.recordDetail({ id: "message", uid: "7", day, timestamp: at, model: "m", purpose: "chat", inputTokens: 10, outputTokens: 5, totalTokens: 15, tokensBreakdownAvailable: true, credits: 15, inputWeight: 1, outputWeight: 1, usageSource: "reported", billingSource: "platform" });
    const result = await new UsageReconciliationJob(ledger, { now: () => NOW }).runOnce();
    expect(result.turnReconciliation).toMatchObject({ turns: 1, matched: 1, missingCalls: 0, tokenMismatch: 0 });
  });
  it("matches request IDs and identifies missing, duplicate and external calls", async () => {
    const ledger = new MemoryUsageLedger();
    const at = Date.UTC(2026, 9, 14, 12);
    const common = { model: "m", purpose: "chat", startedAt: at, status: "succeeded" as const };
    await ledger.recordModelCall({ ...common, id: "match", source: "gateway" });
    await ledger.recordModelCall({ ...common, id: "missing", source: "gateway" });
    await ledger.recordModelCall({ ...common, id: "external", source: "coding_plan" });
    const report = { requestId: "match", model: "m", purpose: "chat", promptTokens: 0, completionTokens: 0, status: "request", receivedAt: at };
    await ledger.recordGatewayReport(report);
    await ledger.recordGatewayReport(report);
    await ledger.recordGatewayReport({ ...report, requestId: "orphan" });
    await ledger.recordGatewayReport({ ...report, requestId: "embedding", endpoint: "/v1/embeddings" });
    const result = await new UsageReconciliationJob(ledger, { now: () => NOW }).runOnce();
    expect(result.requestReconciliation).toEqual({ matched: 1, missingGateway: 1, unmatchedGateway: 1, duplicateReports: 0, pending: 0, external: 1, tokenDataMissing: 1, tokenMismatch: 0, truncated: false });
    expect(result.status).toBe("warn");
  });
  it("keeps overall reconciliation incomplete even when request token data matches", async () => {
    const ledger = new MemoryUsageLedger();
    const at = Date.UTC(2026, 9, 14, 12);
    await ledger.recordModelCall({ id: "one", model: "m", purpose: "chat", source: "gateway", startedAt: at, status: "succeeded", inputTokens: 10, outputTokens: 5 });
    await ledger.recordGatewayReport({ requestId: "one", model: "m", purpose: "chat", promptTokens: 10, completionTokens: 5, status: "completed", receivedAt: at });
    const result = await new UsageReconciliationJob(ledger, { now: () => NOW }).runOnce();
    expect(result.status).toBe("incomplete");
  });
  it("does not claim complete reconciliation when aggregate totals align", async () => {
    const ledger = new MemoryUsageLedger();
    const day = formatDateIn(new Date(NOW.getTime() - 86_400_000));
    await ledger.recordTurn({ day, uid: "7", purpose: "chat", model: "m", inputTokens: 1000, outputTokens: 500, costMicroYuan: 10 });
    await ledger.recordGatewayReport({
      requestId: "r1", model: "m", purpose: "chat",
      promptTokens: 1000, completionTokens: 500, status: "request",
      receivedAt: Date.UTC(2026, 9, 14, 12, 0, 0),
    });
    const res = await new UsageReconciliationJob(ledger, { intervalMs: 0, now: () => NOW }).runOnce();
    expect(res.day).toBe(day);
    expect(res.business?.calls).toBe(1);
    expect(res.gateway?.requests).toBe(1);
    expect(res.status).toBe("incomplete");
    expect(res.tokenDiffRatio).toBe(0);
  });

  it("missing_data when the gateway reported nothing (v0 token-free reports)", async () => {
    const res = await new UsageReconciliationJob(new MemoryUsageLedger(), { intervalMs: 0, now: () => NOW }).runOnce();
    expect(res.status).toBe("missing_data");
    expect(res.gateway?.requests).toBe(0);
    expect(res.tokenDiffRatio).toBeNull();
  });

  it("warn when token totals diverge beyond 10%", async () => {
    const ledger = new MemoryUsageLedger();
    const day = formatDateIn(new Date(NOW.getTime() - 86_400_000));
    await ledger.recordTurn({ day, uid: "7", purpose: "chat", model: "m", inputTokens: 10000, outputTokens: 0, costMicroYuan: 2 });
    await ledger.recordGatewayReport({
      requestId: "r1", model: "m", purpose: "chat",
      promptTokens: 1000, completionTokens: 0, status: "request",
      receivedAt: Date.UTC(2026, 9, 14, 12, 0, 0),
    });
    const res = await new UsageReconciliationJob(ledger, { intervalMs: 0, now: () => NOW }).runOnce();
    expect(res.status).toBe("warn");
    expect(res.tokenDiffRatio).toBeCloseTo(0.9, 5);
  });

  it("snapshot exposes the last run; interval 0 schedules nothing", async () => {
    const job = new UsageReconciliationJob(new MemoryUsageLedger(), { intervalMs: 0, now: () => NOW });
    job.start();
    expect(job.snapshot()).toBeNull();
    job.stop();
  });
});
