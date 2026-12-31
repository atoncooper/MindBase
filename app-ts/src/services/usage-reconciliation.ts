import { config } from "../config/index.js";
import { createLogger } from "../logger.js";
import { formatDateIn } from "../utils/datetime.js";
import { nextMidnight } from "./quota.js";
import type { UsageLedgerRepository } from "../repository/usage-ledger.js";

const log = createLogger("RECON");

/**
 * 双账本对账（观测性，不拦截主链路）：
 *  - 业务面 ai_usage_daily：按轮记录（一轮 ReAct 可能对应多次模型调用），
 *    带写时价格快照；
 *  - 网关面 ai_gateway_usage：usage-logger 先上报请求，响应包含 usage 时补报。
 *  - 模型调用账本按请求 ID 关联网关，再按 assistantMessageId 比较轮次明细。
 * 旧数据、未部署插件、缺少 usage 和自带供应商均可能无法完整核对；
 * 汇总差异率只是参考，不代表逐笔账目或额度计数已经核平。
 */

export interface ReconResult {
  ranAt: number;
  /** 对账的自然日（上海，昨天） */
  day: string;
  business: { calls: number; inputTokens: number; outputTokens: number; costMicroYuan: number; rows: number };
  gateway: { requests: number; promptTokens: number; completionTokens: number };
  /** 双端 token 总量差异率；missing_data 时为 null */
  tokenDiffRatio: number | null;
  /** Aggregate agreement is not proof of request-level reconciliation. */
  status: "incomplete" | "warn" | "missing_data";
  requestReconciliation?: { matched: number; missingGateway: number; unmatchedGateway: number; duplicateReports: number; pending: number; external: number; tokenDataMissing: number; tokenMismatch: number; truncated: boolean };
  /** Bounded identifiers for operational investigation; raw prompts are never retained. */
  discrepancySamples?: Array<{ id: string; reason: "missing_gateway" | "unmatched_gateway" | "duplicate_report" | "token_mismatch" }>;
  turnReconciliation?: { turns: number; matched: number; missingCalls: number; missingUsage: number; estimated: number; tokenMismatch: number; unlinkedCalls: number; truncated: boolean };
}

const emptyBusiness = { calls: 0, inputTokens: 0, outputTokens: 0, costMicroYuan: 0, rows: 0 };
const emptyGateway = { requests: 0, promptTokens: 0, completionTokens: 0 };

export class UsageReconciliationJob {
  private timer: NodeJS.Timeout | null = null;
  private last: ReconResult | null = null;
  private running = false;

  constructor(
    private readonly ledger: UsageLedgerRepository,
    private readonly opts: { intervalMs?: number; now?: () => Date } = {},
  ) {}

  /** 启动周期对账（启动即补跑一次昨日窗口）；intervalMs <= 0 = 关闭。 */
  start(): void {
    const intervalMs = this.opts.intervalMs ?? config.quota.reconIntervalMs;
    if (intervalMs <= 0) {
      log.info("[RECON] disabled (reconIntervalMs <= 0)");
      return;
    }
    void this.runOnce().catch((err: unknown) =>
      log.warn(`[RECON] initial run failed: ${err instanceof Error ? err.message : err}`));
    this.timer = setInterval(() => {
      void this.runOnce().catch((err: unknown) =>
        log.warn(`[RECON] run failed: ${err instanceof Error ? err.message : err}`));
    }, intervalMs);
    this.timer.unref?.();
    log.info(`[RECON] started interval=${Math.round(intervalMs / 60000)}min`);
  }

  async runOnce(): Promise<ReconResult> {
    if (this.running && this.last) return this.last; // 防重入
    this.running = true;
    try {
      const now = (this.opts.now ?? (() => new Date()))();
      const todayStart = nextMidnight(now) - 86_400_000;
      const yesterdayStart = todayStart - 86_400_000;
      const day = formatDateIn(new Date(now.getTime() - 86_400_000));
      const business = await this.ledger.summarizeDaily(day);
      const gateway = await this.ledger.summarizeGatewayWindow(yesterdayStart, todayStart);
      const window = await this.ledger.listReconciliationWindow?.(yesterdayStart, todayStart, 100_000);
      const turnWindow = await this.ledger.listTurnDetailsForDay?.(day, 100_000);
      let turnReconciliation: ReconResult["turnReconciliation"];
      if (window && turnWindow) {
        const grouped = new Map<string, typeof window.calls>();
        for (const call of window.calls) {
          if (!call.assistantMessageId || !["chat", "note", "code", "quiz", "board"].includes(call.purpose)) continue;
          const key = `${call.uid ?? ""}|${call.assistantMessageId}`;
          const calls = grouped.get(key) ?? [];
          calls.push(call);
          grouped.set(key, calls);
        }
        let matched = 0, missingCalls = 0, missingUsage = 0, estimated = 0, tokenMismatch = 0;
        for (const detail of turnWindow.details) {
          const calls = grouped.get(`${detail.uid}|${detail.id}`) ?? [];
          if (!calls.length) { missingCalls++; continue; }
          if (detail.usageSource === "estimated") { estimated++; continue; }
          if (!detail.tokensBreakdownAvailable || calls.some(c => c.status !== "succeeded" || c.inputTokens === undefined || c.outputTokens === undefined)) { missingUsage++; continue; }
          const input = calls.reduce((n, c) => n + (c.inputTokens ?? 0), 0);
          const output = calls.reduce((n, c) => n + (c.outputTokens ?? 0), 0);
          if (input !== detail.inputTokens || output !== detail.outputTokens) tokenMismatch++;
          else matched++;
        }
        turnReconciliation = { turns: turnWindow.details.length, matched, missingCalls, missingUsage, estimated, tokenMismatch,
          unlinkedCalls: window.calls.filter(c => !c.assistantMessageId).length, truncated: window.truncated || turnWindow.truncated };
      }
      let requestReconciliation: ReconResult["requestReconciliation"];
      const discrepancySamples: NonNullable<ReconResult["discrepancySamples"]> = [];
      if (window) {
        const gatewayCalls = window.calls.filter(c => c.source === "gateway");
        const ids = new Set(gatewayCalls.map(c => c.id));
        // The gateway also observes embeddings and other endpoints. Those are
        // not language-model calls and must not be reported as missing calls.
        const reports = window.reports.filter(report => !report.endpoint || report.endpoint.split("?")[0].endsWith("/chat/completions"));
        const reportCounts = new Map<string, number>();
        const reportsById = new Map(reports.map(report => [report.requestId, report]));
        for (const report of reports) reportCounts.set(report.requestId, (reportCounts.get(report.requestId) ?? 0) + 1);
        const addSample = (id: string, reason: NonNullable<ReconResult["discrepancySamples"]>[number]["reason"]) => {
          if (discrepancySamples.length < 50) discrepancySamples.push({ id, reason });
        };
        for (const call of gatewayCalls) {
          const report = reportsById.get(call.id);
          if (!report) addSample(call.id, "missing_gateway");
          else if (report.status !== "request" && call.inputTokens !== undefined && call.outputTokens !== undefined &&
            (report.promptTokens !== call.inputTokens || report.completionTokens !== call.outputTokens)) addSample(call.id, "token_mismatch");
        }
        for (const [id, count] of reportCounts) {
          if (!ids.has(id)) addSample(id, "unmatched_gateway");
          if (count > 1) addSample(id, "duplicate_report");
        }
        requestReconciliation = {
          matched: gatewayCalls.filter(c => reportCounts.has(c.id)).length,
          missingGateway: gatewayCalls.filter(c => !reportCounts.has(c.id)).length,
          unmatchedGateway: [...reportCounts.keys()].filter(id => !ids.has(id)).length,
          duplicateReports: [...reportCounts.values()].reduce((n, count) => n + Math.max(0, count - 1), 0),
          pending: window.calls.filter(c => c.status === "started" || c.status === "incomplete").length,
          external: window.calls.filter(c => c.source === "coding_plan").length,
          tokenDataMissing: gatewayCalls.filter(c => {
            const report = reportsById.get(c.id);
            return report && (report.status === "request" || c.inputTokens === undefined || c.outputTokens === undefined);
          }).length,
          tokenMismatch: gatewayCalls.filter(c => {
            const report = reportsById.get(c.id);
            return report && report.status !== "request" && c.inputTokens !== undefined && c.outputTokens !== undefined &&
              (report.promptTokens !== c.inputTokens || report.completionTokens !== c.outputTokens);
          }).length,
          truncated: window.truncated,
        };
      }
      const bizTokens = business.inputTokens + business.outputTokens;
      const gwTokens = gateway.promptTokens + gateway.completionTokens;
      let status: ReconResult["status"];
      let tokenDiffRatio: number | null = null;
      if (gateway.requests === 0 || gwTokens === 0) {
        status = "missing_data";
      } else {
        tokenDiffRatio = Math.abs(bizTokens - gwTokens) / Math.max(bizTokens, gwTokens, 1);
        status = tokenDiffRatio > 0.1 ? "warn" : "incomplete";
      }
      // A daily aggregate is never enough to declare success. Only complete,
      // untruncated request-level observations with token data can do that.
      if (requestReconciliation && window && window.calls.length > 0 && !requestReconciliation.truncated) {
        const r = requestReconciliation;
        if (r.missingGateway || r.unmatchedGateway || r.duplicateReports || r.tokenMismatch) status = "warn";
        else if (r.pending || r.tokenDataMissing || r.external || !r.matched) status = "incomplete";
        else status = "incomplete"; // Matching gateway requests does not reconcile turn billing or external providers.
      }
      if (turnReconciliation?.tokenMismatch) status = "warn";
      const result: ReconResult = { ranAt: Date.now(), day, business, gateway, tokenDiffRatio, status, ...(requestReconciliation ? { requestReconciliation, discrepancySamples } : {}), ...(turnReconciliation ? { turnReconciliation } : {}) };
      this.last = result;
      log.info(
        `[RECON] day=${day} status=${status} bizCalls=${business.calls} bizTokens=${bizTokens} ` +
        `gwRequests=${gateway.requests} gwTokens=${gwTokens}`,
      );
      return result;
    } finally {
      this.running = false;
    }
  }

  /** 最近一次对账结果（/agent/runtime quota 段消费）。 */
  snapshot(): ReconResult | null {
    return this.last;
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
