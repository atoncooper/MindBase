import {
  buildUsageRange,
  type DailyLedgerSummary,
  type GatewayLedgerSummary,
  type GatewayUsageReport,
  type UsageLedgerRepository,
  type UsageRangeResult,
  type UsageRangeRow,
  type UsageTurnRecord,
  type UsageDetailRecord,
  type ModelCallRecord,
} from "../usage-ledger.js";

interface DailyRow {
  day: string;
  uid: string;
  purpose: string;
  model: string;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  costMicroYuan: number;
  updatedAt: number;
}

/** In-memory ledger — vitest substitute + Mongo-unavailable fallback. */
export class MemoryUsageLedger implements UsageLedgerRepository {
  private readonly rows = new Map<string, DailyRow>();
  private readonly gateway: GatewayUsageReport[] = [];
  private readonly details = new Map<string, UsageDetailRecord>();
  private readonly modelCalls = new Map<string, ModelCallRecord>();

  async recordModelCall(rec: ModelCallRecord): Promise<void> {
    const old = this.modelCalls.get(rec.id);
    if (!old || old.status === "started" || rec.status !== "started") this.modelCalls.set(rec.id, { ...rec });
  }

  async listModelCalls(uid: string, fromMs: number, toMs: number, limit: number, before?: { startedAt: number; id: string }): Promise<ModelCallRecord[]> {
    return [...this.modelCalls.values()].filter(r => r.uid === uid && r.startedAt >= fromMs && r.startedAt < toMs)
      .filter(r => !before || r.startedAt < before.startedAt || (r.startedAt === before.startedAt && r.id < before.id))
      .sort((a, b) => b.startedAt - a.startedAt || b.id.localeCompare(a.id)).slice(0, limit).map(r => ({ ...r }));
  }

  async listReconciliationWindow(fromMs: number, toMs: number, limit: number) {
    const calls = [...this.modelCalls.values()].filter(r => r.startedAt >= fromMs && r.startedAt < toMs);
    const reports = this.gateway.filter(r => r.receivedAt >= fromMs && r.receivedAt < toMs);
    return { calls: calls.slice(0, limit), reports: reports.slice(0, limit), truncated: calls.length > limit || reports.length > limit };
  }

  async listTurnDetailsForDay(day: string, limit: number) {
    const details = [...this.details.values()].filter(r => r.day === day && (r.purpose === "chat" || r.purpose === "chat_coding_plan"));
    return { details: details.slice(0, limit), truncated: details.length > limit };
  }

  async recordDetail(rec: UsageDetailRecord): Promise<void> {
    if (!this.details.has(rec.id)) this.details.set(rec.id, { ...rec });
  }

  async listDetails(uid: string, fromDay: string, toDay: string, limit: number): Promise<UsageDetailRecord[]> {
    return [...this.details.values()].filter((r) => r.uid === uid && r.day >= fromDay && r.day <= toDay)
      .sort((a, b) => b.timestamp - a.timestamp || b.id.localeCompare(a.id))
      .slice(0, limit).map((r) => ({ ...r }));
  }

  private static key(day: string, uid: string, purpose: string, model: string): string {
    return [day, uid, purpose, model].join("|");
  }

  async recordTurn(rec: UsageTurnRecord): Promise<void> {
    const key = MemoryUsageLedger.key(rec.day, rec.uid, rec.purpose, rec.model);
    const row = this.rows.get(key);
    if (row) {
      row.calls += 1;
      row.inputTokens += rec.inputTokens;
      row.outputTokens += rec.outputTokens;
      row.costMicroYuan += rec.costMicroYuan;
      row.updatedAt = Date.now();
      return;
    }
    this.rows.set(key, { ...rec, calls: 1, updatedAt: Date.now() });
  }

  async recordGatewayReport(report: GatewayUsageReport): Promise<void> {
    const index = this.gateway.findIndex(row => row.requestId === report.requestId);
    if (index < 0) this.gateway.push({ ...report });
    else if (report.status !== "request") this.gateway[index] = { ...report, receivedAt: this.gateway[index].receivedAt };
  }

  async summarizeDaily(day: string): Promise<DailyLedgerSummary> {
    const sum = { calls: 0, inputTokens: 0, outputTokens: 0, costMicroYuan: 0, rows: 0 };
    for (const row of this.rows.values()) {
      if (row.day !== day) continue;
      sum.calls += row.calls;
      sum.inputTokens += row.inputTokens;
      sum.outputTokens += row.outputTokens;
      sum.costMicroYuan += row.costMicroYuan;
      sum.rows += 1;
    }
    return sum;
  }

  async listDailyRange(uid: string, fromDay: string, toDay: string): Promise<UsageRangeResult> {
    const rows: UsageRangeRow[] = [];
    for (const row of this.rows.values()) {
      if (row.uid !== uid || row.day < fromDay || row.day > toDay) continue;
      rows.push({
        day: row.day,
        purpose: row.purpose,
        model: row.model,
        calls: row.calls,
        inputTokens: row.inputTokens,
        outputTokens: row.outputTokens,
        costMicroYuan: row.costMicroYuan,
      });
    }
    return buildUsageRange(rows, fromDay, toDay);
  }

  async summarizeGatewayWindow(fromMs: number, toMs: number): Promise<GatewayLedgerSummary> {
    const sum = { requests: 0, promptTokens: 0, completionTokens: 0 };
    for (const r of this.gateway) {
      if (r.receivedAt >= fromMs && r.receivedAt < toMs) {
        sum.requests += 1;
        sum.promptTokens += r.promptTokens;
        sum.completionTokens += r.completionTokens;
      }
    }
    return sum;
  }

  /** Test/observability accessors. */
  snapshot(): DailyRow[] {
    return [...this.rows.values()].sort((a, b) => a.day.localeCompare(b.day));
  }

  gatewayReports(): GatewayUsageReport[] {
    return [...this.gateway];
  }

  async close(): Promise<void> {
    this.rows.clear();
    this.details.clear();
    this.gateway.length = 0;
  }
}
