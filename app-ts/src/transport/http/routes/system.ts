import { timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { AgentHarness } from "../../../harness/app.js";
import type { RAGService } from "../../../rag/service.js";
import type { ModelCapabilityRegistry } from "../../../llm/model-capabilities.js";
import { timeoutManager } from "../../../agent/timeout-manager.js";
import { admissionStatus } from "../../../services/admission.js";
import { mcpClientStats } from "../../../mcp/index.js";
import { config } from "../../../config/index.js";
import type { QuotaService } from "../../../services/quota.js";
import type { UsageReconciliationJob } from "../../../services/usage-reconciliation.js";
import { trackedTurns } from "../../../utils/degrade.js";
import type { PlanRuntimeStats } from "../../../agent/dag/runner.js";

/**
 * System/ops routes: health, agent runtime status, model capabilities.
 * Reads-only, admin-facing; no business orchestration here.
 *
 * /health stays unauthenticated (APISIX upstream active checks + external
 * probes). /agent/* are ops surfaces: they require the shared internal M2M
 * credential that app-ts already uses for key-auth calls
 * (config.appAuth.apiKey, rendered from APISIX_CONSUMER_KEY). When that
 * credential is unset the endpoints fail closed with 401 — no boot crash.
 */
function firstHeader(value: string | string[] | undefined): string {
  return (Array.isArray(value) ? value[0] : value) ?? "";
}

function opsAuthorized(req: FastifyRequest): boolean {
  const expected = config.appAuth.apiKey.trim();
  if (!expected) return false;
  const candidates = [
    firstHeader(req.headers.apikey),
    firstHeader(req.headers["x-api-key"]),
    firstHeader(req.headers.authorization).replace(/^Bearer\s+/i, ""),
  ];
  return candidates.some((candidate) => {
    const got = candidate.trim();
    const a = Buffer.from(got);
    const b = Buffer.from(expected);
    return a.length === b.length && timingSafeEqual(a, b);
  });
}

function unauthorized(reply: { status: (code: number) => { send: (body: unknown) => unknown } }) {
  return reply.status(401).send({ detail: "运维端点需要内部凭证（apikey / X-API-Key / Authorization: Bearer）" });
}

export function registerSystemRoutes(
  app: FastifyInstance,
  deps: {
    rag: RAGService;
    harness: AgentHarness;
    capabilities: ModelCapabilityRegistry;
    quota?: QuotaService;
    recon?: UsageReconciliationJob | null;
    plan?: () => PlanRuntimeStats;
  },
): void {
  app.get("/health", async () => {
    const stats = await deps.rag.getCollectionStats();
    return {
      status: "ok",
      vector: {
        store: "pgvector",
        available: stats.available,
        table: stats.table,
        totalChunks: stats.totalChunks,
        totalDocuments: stats.totalDocuments,
      },
    };
  });

  app.get("/agent/runtime", async (req, reply) => {
    if (!opsAuthorized(req)) return unauthorized(reply);
    const plans = deps.quota ? await deps.quota.getPlanCatalog() : null;
    const policy = plans?.policy ?? null;
    return {
      uptime_s: Math.floor(process.uptime()),
      ...deps.harness.runtimeStatus(),
      plans: deps.plan?.(),
      timeouts: { active: timeoutManager.list(), running: timeoutManager.size },
      admission: admissionStatus(),
      mcp: mcpClientStats(),
      quota: {
        enabled: policy?.enabled ?? false,
        unit: "credit",
        costGuardEnabled: policy?.costGuardEnabled ?? false,
        referencePricePerMTok: plans?.referencePricePerMTok ?? null,
        plans: plans?.plans ?? null,
        kindTokenCost: policy?.kindTokenCost ?? {},
        policy,
        trackedTurns: trackedTurns(),
        ...(deps.recon?.snapshot() ? { lastReconciliation: deps.recon!.snapshot() } : {}),
      },
    };
  });

  // Model capability view: vision/tool-calls for the configured model + registry health
  app.get("/agent/models", async (req, reply) => {
    if (!opsAuthorized(req)) return unauthorized(reply);
    const current = config.llm.model;
    return {
      current: { model: current, ...deps.capabilities.get(current) },
      known_openrouter_models: deps.capabilities.known,
      metadata_stale: deps.capabilities.stale,
      overrides: Object.keys(JSON.parse(config.openrouter.overridesJson) as Record<string, unknown>),
    };
  });
}
