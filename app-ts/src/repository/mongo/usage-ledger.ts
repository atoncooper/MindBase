import { type Collection } from "mongodb";
import { createLogger } from "../../logger.js";
import type { MongoConnection } from "../../infra/mongo.js";
import {
  buildUsageRange,
  emptyUsageRange,
  type DailyLedgerSummary,
  type GatewayLedgerSummary,
  type GatewayUsageReport,
  type UsageLedgerRepository,
  type UsageRangeResult,
  type UsageTurnRecord,
  type UsageDetailRecord,
  type ModelCallRecord,
} from "../usage-ledger.js";

const log = createLogger("MONGO_LEDGER");

/** Collection names (config values can be injected by the composition root). */
const DEFAULT_DAILY_COLLECTION = "ai_usage_daily";
const DEFAULT_GATEWAY_COLLECTION = "ai_gateway_usage";

interface DailyDoc {
  _id: string; // day|uid|purpose|model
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

interface GatewayDoc {
  _id: string;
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

/**
 * MongoDB usage ledger (database mind_base_ts): aggregated ai_usage_daily rows
 * (upsert-increment) + raw ai_gateway_usage reports (append-only). This is the
 * successor of the Python backend's credential_usage ledger; the Higress
 * usage-logger posts to /internal/ai-usage which lands here.
 */
export class MongoUsageLedger implements UsageLedgerRepository {
  private constructor(
    private readonly daily: Collection<DailyDoc>,
    private readonly gateway: Collection<GatewayDoc>,
    private readonly details: Collection<UsageDetailRecord & { _id: string }>,
    private readonly modelCalls: Collection<ModelCallRecord & { _id: string }>,
  ) {}

  /**
   * Binds the injected Mongo connection and creates the usage-ledger indexes.
   * The collection names can be injected by the composition root; the defaults
   * mirror config/default.yaml.
   */
  static async connect(
    conn: MongoConnection,
    dailyCollection: string = DEFAULT_DAILY_COLLECTION,
    gatewayCollection: string = DEFAULT_GATEWAY_COLLECTION,
  ): Promise<MongoUsageLedger> {
    const store = new MongoUsageLedger(
      conn.db.collection<DailyDoc>(dailyCollection),
      conn.db.collection<GatewayDoc>(gatewayCollection),
      conn.db.collection<UsageDetailRecord & { _id: string }>("ai_usage_details"),
      conn.db.collection<ModelCallRecord & { _id: string }>("ai_model_calls"),
    );
    try {
      await store.ensureIndexes();
    } catch (err) {
      log.warn(`[MONGO_LEDGER] usage ledger index creation failed (queries stay correct): ${err instanceof Error ? err.message : err}`);
    }
    return store;
  }

  private async ensureIndexes(): Promise<void> {
    await this.daily.createIndex({ uid: 1, day: 1 });
    await this.gateway.createIndex({ receivedAt: -1 });
    await this.gateway.createIndex({ requestId: 1 });
    await this.details.createIndex({ uid: 1, day: 1, timestamp: -1 });
    await this.details.createIndex({ day: 1, purpose: 1 });
    await this.modelCalls.createIndex({ uid: 1, startedAt: -1, id: -1 });
    await this.modelCalls.createIndex({ startedAt: 1 });
  }

  async recordModelCall(rec: ModelCallRecord): Promise<void> {
    if (rec.status === "started") {
      await this.modelCalls.updateOne({ _id: rec.id }, { $setOnInsert: { ...rec, _id: rec.id } }, { upsert: true });
    } else {
      try {
        await this.modelCalls.updateOne({ _id: rec.id }, { $set: rec }, { upsert: true });
      } catch (err) {
        // A concurrent start upsert can win the _id insertion race.
        if ((err as { code?: number })?.code !== 11000) throw err;
        await this.modelCalls.updateOne({ _id: rec.id }, { $set: rec });
      }
    }
  }

  async listModelCalls(uid: string, fromMs: number, toMs: number, limit: number, before?: { startedAt: number; id: string }): Promise<ModelCallRecord[]> {
    return this.modelCalls.find({ uid, startedAt: { $gte: fromMs, $lt: toMs }, ...(before ? { $or: [
      { startedAt: { $lt: before.startedAt } }, { startedAt: before.startedAt, id: { $lt: before.id } },
    ] } : {}) }, { projection: { _id: 0 } })
      .sort({ startedAt: -1, id: -1 }).limit(limit).toArray();
  }

  async listReconciliationWindow(fromMs: number, toMs: number, limit: number) {
    const [calls, reports] = await Promise.all([
      this.modelCalls.find({ startedAt: { $gte: fromMs, $lt: toMs } }, { projection: { _id: 0 } }).sort({ startedAt: 1, id: 1 }).limit(limit + 1).toArray(),
      this.gateway.find({ receivedAt: { $gte: fromMs, $lt: toMs } }, { projection: { _id: 0 } }).sort({ receivedAt: 1, requestId: 1 }).limit(limit + 1).toArray(),
    ]);
    return { calls: calls.slice(0, limit), reports: reports.slice(0, limit), truncated: calls.length > limit || reports.length > limit };
  }

  async listTurnDetailsForDay(day: string, limit: number) {
    const details = await this.details.find({ day, purpose: { $in: ["chat", "chat_coding_plan"] } }, { projection: { _id: 0 } }).limit(limit + 1).toArray();
    return { details: details.slice(0, limit), truncated: details.length > limit };
  }

  async recordDetail(rec: UsageDetailRecord): Promise<void> {
    await this.details.updateOne({ _id: rec.id }, { $setOnInsert: { ...rec, _id: rec.id } }, { upsert: true });
  }

  async listDetails(uid: string, fromDay: string, toDay: string, limit: number): Promise<UsageDetailRecord[]> {
    return this.details.find({ uid, day: { $gte: fromDay, $lte: toDay } }, { projection: { _id: 0 } })
      .sort({ timestamp: -1, id: -1 }).limit(limit).toArray();
  }

  async recordTurn(rec: UsageTurnRecord): Promise<void> {
    const id = [rec.day, rec.uid, rec.purpose, rec.model].join("|");
    await this.daily.updateOne(
      { _id: id },
      {
        $inc: {
          calls: 1,
          inputTokens: rec.inputTokens,
          outputTokens: rec.outputTokens,
          costMicroYuan: rec.costMicroYuan,
        },
        $set: { updatedAt: Date.now() },
        $setOnInsert: { day: rec.day, uid: rec.uid, purpose: rec.purpose, model: rec.model },
      },
      { upsert: true },
    );
  }

  async recordGatewayReport(report: GatewayUsageReport): Promise<void> {
    if (report.status === "request") {
      await this.gateway.updateOne({ _id: report.requestId }, { $setOnInsert: { ...report, _id: report.requestId } }, { upsert: true });
      return;
    }
    const { receivedAt, ...completion } = report;
    try {
      await this.gateway.updateOne({ _id: report.requestId }, { $set: completion, $setOnInsert: { _id: report.requestId, receivedAt } }, { upsert: true });
    } catch (err) {
      if ((err as { code?: number })?.code !== 11000) throw err;
      await this.gateway.updateOne({ _id: report.requestId }, { $set: completion });
    }
  }

  async summarizeDaily(day: string): Promise<DailyLedgerSummary> {
    const rows = await this.daily
      .aggregate<{
        calls: number; inputTokens: number; outputTokens: number; costMicroYuan: number; rows: number;
      }>([
        { $match: { day } },
        {
          $group: {
            _id: null,
            calls: { $sum: "$calls" },
            inputTokens: { $sum: "$inputTokens" },
            outputTokens: { $sum: "$outputTokens" },
            costMicroYuan: { $sum: "$costMicroYuan" },
            rows: { $sum: 1 },
          },
        },
      ])
      .toArray();
    const r = rows[0];
    return r
      ? { calls: r.calls, inputTokens: r.inputTokens, outputTokens: r.outputTokens, costMicroYuan: r.costMicroYuan, rows: r.rows }
      : { calls: 0, inputTokens: 0, outputTokens: 0, costMicroYuan: 0, rows: 0 };
  }

  async listDailyRange(uid: string, fromDay: string, toDay: string): Promise<UsageRangeResult> {
    try {
      const docs = await this.daily
        .find(
          { uid, day: { $gte: fromDay, $lte: toDay } },
          {
            projection: {
              _id: 0,
              day: 1,
              purpose: 1,
              model: 1,
              calls: 1,
              inputTokens: 1,
              outputTokens: 1,
              costMicroYuan: 1,
            },
          },
        )
        .toArray();
      return buildUsageRange(
        docs.map((doc) => ({
          day: doc.day,
          purpose: doc.purpose ?? "",
          model: doc.model ?? "",
          calls: doc.calls ?? 0,
          inputTokens: doc.inputTokens ?? 0,
          outputTokens: doc.outputTokens ?? 0,
          costMicroYuan: doc.costMicroYuan ?? 0,
        })),
        fromDay,
        toDay,
      );
    } catch (err) {
      // History is best-effort: a ledger outage must not fail the route (the
      // client then falls back to summary-only cards).
      log.warn(
        `[MONGO_LEDGER] range query failed, usage history degraded to empty: ${err instanceof Error ? err.message : err}`,
      );
      return emptyUsageRange();
    }
  }

  async summarizeGatewayWindow(fromMs: number, toMs: number): Promise<GatewayLedgerSummary> {
    const rows = await this.gateway
      .aggregate<{ requests: number; promptTokens: number; completionTokens: number }>([
        { $match: { receivedAt: { $gte: fromMs, $lt: toMs } } },
        {
          $group: {
            _id: null,
            requests: { $sum: 1 },
            promptTokens: { $sum: "$promptTokens" },
            completionTokens: { $sum: "$completionTokens" },
          },
        },
      ])
      .toArray();
    const r = rows[0];
    return r
      ? { requests: r.requests, promptTokens: r.promptTokens, completionTokens: r.completionTokens }
      : { requests: 0, promptTokens: 0, completionTokens: 0 };
  }
}
