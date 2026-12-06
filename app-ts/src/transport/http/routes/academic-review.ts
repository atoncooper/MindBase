/**
 * Research P1/P2 review surface: multi-source literature search, saved searches,
 * systematic-review screening + PRISMA, narrative review, library export and the
 * LLM autopilot suggestion mode.
 *
 * Route layer only: uid comes from the gateway request context, camelCase JSON
 * bodies are handed to services, domain errors are mapped to { detail }. All
 * ownership/permission/validation decisions live in the services. Registered by
 * the composition root only when the services were assembled (academic on).
 */
import type { FastifyInstance, FastifyReply } from "fastify";
import { getRequestContext } from "../../../context/request-context.js";
import type { LiteratureClient } from "../../../clients/literature-client.js";
import type { SavedSearchService } from "../../../services/research/saved-search.js";
import type { ScreeningService } from "../../../services/research/screening.js";
import type { NarrativeReviewService } from "../../../services/research/narrative-review.js";
import type { LlmAutopilotService } from "../../../services/research/autopilot-llm.js";

/** Composition-root provided dependencies (services already fully wired). */
export interface AcademicReviewRouteDeps {
  savedSearch: SavedSearchService;
  /** absent = systematic-review endpoints answer 503 (academic.p1p2.screening=false) */
  screening?: ScreeningService;
  /** absent = narrative-review endpoint answers 503 */
  narrativeReview?: NarrativeReviewService;
  /** absent = autopilot LLM endpoints answer 503 (academic.p1p2.llmAutopilot off) */
  autopilotLlm?: LlmAutopilotService;
  /** optional citation-graph read-through; absent = /academic/literature/citation-graph 503 */
  literatureClient?: Pick<LiteratureClient, "citationGraph">;
}

/** Narrow an unknown error to the { status, message } shape every research service uses. */
function httpStatusOf(err: unknown): number | undefined {
  if (typeof err !== "object" || err === null) return undefined;
  const status = (err as { status?: unknown }).status;
  return typeof status === "number" && Number.isInteger(status) && status >= 400 && status <= 599
    ? status
    : undefined;
}

/**
 * /academic/* review endpoints.
 *
 * URL inventory (all forward-auth, uid from the gateway):
 * - GET  /academic/projects/:projectId/literature/search
 * - POST /academic/literature/search
 * - GET  /academic/literature/citation-graph
 * - GET/POST /academic/projects/:projectId/saved-searches
 * - PATCH/DELETE /academic/saved-searches/:id
 * - POST /academic/saved-searches/:id/run
 * - GET/POST/PUT /academic/projects/:projectId/screening/criteria
 * - GET  /academic/projects/:projectId/screening/decisions
 * - POST /academic/projects/:projectId/literature/:literatureId/screening
 * - POST /academic/screening/:literatureId/decision (body carries projectId)
 * - GET  /academic/projects/:projectId/screening/quality
 * - POST /academic/projects/:projectId/literature/:literatureId/quality
 * - GET  /academic/projects/:projectId/prisma
 * - POST /academic/projects/:projectId/narrative-review
 * - GET  /academic/projects/:projectId/export/library?format=ris|csl
 * - GET/PUT/POST /academic/projects/:projectId/autopilot/llm
 * - POST /academic/projects/:projectId/autopilot/llm/tick
 */
export function registerAcademicReviewRoutes(app: FastifyInstance, deps: AcademicReviewRouteDeps): void {
  const uidOf = (): string | undefined => {
    const uid = getRequestContext()?.uid;
    return typeof uid === "string" ? uid : undefined;
  };

  const requireUid = (reply: FastifyReply): string | undefined => {
    const uid = uidOf();
    if (uid === undefined) {
      void reply.status(401).send({ detail: "缺少用户身份（X-Uid）" });
      return undefined;
    }
    return uid;
  };

  /** Run a handler, mapping any service error carrying a numeric status to { detail }. */
  const run = async <T>(reply: FastifyReply, handler: () => Promise<T>): Promise<T | FastifyReply> => {
    try {
      return await handler();
    } catch (err) {
      const status = httpStatusOf(err);
      if (status !== undefined) {
        return reply.status(status).send({ detail: (err as Error).message });
      }
      throw err;
    }
  };

  /** 503 response for a service the composition root deliberately omitted (config switch). */
  const disabled = (reply: FastifyReply, label: string): FastifyReply =>
    reply.status(503).send({ detail: label + "未启用（academic.p1p2 配置关闭）" });

  /** Run a screening handler only when the service was assembled. */
  const withScreening = async <T>(
    reply: FastifyReply,
    handler: (screening: ScreeningService) => Promise<T>,
  ): Promise<T | FastifyReply> => {
    const service = deps.screening;
    if (!service) return disabled(reply, "系统综述筛选");
    return run(reply, () => handler(service));
  };

  /** Run a narrative-review handler only when the service was assembled. */
  const withNarrativeReview = async <T>(
    reply: FastifyReply,
    handler: (service: NarrativeReviewService) => Promise<T>,
  ): Promise<T | FastifyReply> => {
    const service = deps.narrativeReview;
    if (!service) return disabled(reply, "叙述式综述");
    return run(reply, () => handler(service));
  };

  /** Run an LLM-autopilot handler only when the service was assembled. */
  const withAutopilot = async <T>(
    reply: FastifyReply,
    handler: (service: LlmAutopilotService) => Promise<T>,
  ): Promise<T | FastifyReply> => {
    const service = deps.autopilotLlm;
    if (!service) return disabled(reply, "LLM Autopilot");
    return run(reply, () => handler(service));
  };

  // ---- multi-source literature search ------------------------------------

  // Project-scoped search: sources come from the query (?sources=a,b) or the
  // configured defaults; ?save=true persists the expression as a saved search.
  app.get("/academic/projects/:projectId/literature/search", async (req, reply) => {
    const uid = requireUid(reply);
    if (!uid) return reply;
    const { projectId } = req.params as { projectId: string };
    return run(reply, () => deps.savedSearch.searchProject(uid, projectId, req.query));
  });

  // Project-agnostic search (the plan's literal POST contract); with
  // projectId+save=true it also stores the expression.
  app.post("/academic/literature/search", async (req, reply) => {
    const uid = requireUid(reply);
    if (!uid) return reply;
    return run(reply, () => deps.savedSearch.searchGlobal(uid, req.body));
  });

  // OpenAlex citation graph (cited-by / references / related) for one DOI.
  app.get("/academic/literature/citation-graph", async (req, reply) => {
    const uid = requireUid(reply);
    if (!uid) return reply;
    const client = deps.literatureClient?.citationGraph;
    if (!client) return reply.status(503).send({ detail: "引用图服务未启用" });
    const query = (req.query ?? {}) as { doi?: unknown; limit?: unknown };
    const doi = typeof query.doi === "string" ? query.doi.trim() : "";
    if (!doi) return reply.status(422).send({ detail: "缺少 doi" });
    const limit = Number(query.limit);
    try {
      const graph = await client.call(deps.literatureClient, doi, {
        ...(Number.isFinite(limit) ? { limit } : {}),
      });
      return { graph };
    } catch (err) {
      return reply.status(502).send({
        detail: "引用图查询失败：" + (err instanceof Error ? err.message : String(err)),
      });
    }
  });

  // ---- saved searches -----------------------------------------------------

  app.get("/academic/projects/:projectId/saved-searches", async (req, reply) => {
    const uid = requireUid(reply);
    if (!uid) return reply;
    const { projectId } = req.params as { projectId: string };
    return run(reply, () => deps.savedSearch.list(uid, projectId));
  });

  app.post("/academic/projects/:projectId/saved-searches", async (req, reply) => {
    const uid = requireUid(reply);
    if (!uid) return reply;
    const { projectId } = req.params as { projectId: string };
    return run(reply, () => deps.savedSearch.create(uid, projectId, req.body));
  });

  app.patch("/academic/saved-searches/:id", async (req, reply) => {
    const uid = requireUid(reply);
    if (!uid) return reply;
    const { id } = req.params as { id: string };
    return run(reply, () => deps.savedSearch.update(uid, id, req.body));
  });

  app.delete("/academic/saved-searches/:id", async (req, reply) => {
    const uid = requireUid(reply);
    if (!uid) return reply;
    const { id } = req.params as { id: string };
    return run(reply, () => deps.savedSearch.remove(uid, id));
  });

  app.post("/academic/saved-searches/:id/run", async (req, reply) => {
    const uid = requireUid(reply);
    if (!uid) return reply;
    const { id } = req.params as { id: string };
    return run(reply, () => deps.savedSearch.run(uid, id, req.body ?? {}));
  });

  // ---- screening (criteria / decisions / quality / PRISMA) ----------------

  app.get("/academic/projects/:projectId/screening/criteria", async (req, reply) => {
    const uid = requireUid(reply);
    if (!uid) return reply;
    const { projectId } = req.params as { projectId: string };
    return withScreening(reply, (screening) => screening.getCriteria(uid, projectId));
  });

  // POST and PUT are aliases: both upsert the whole criteria row.
  const upsertCriteria = async (req: any, reply: FastifyReply) => {
    const uid = requireUid(reply);
    if (!uid) return reply;
    const { projectId } = req.params as { projectId: string };
    return withScreening(reply, (screening) => screening.setCriteria(uid, projectId, req.body ?? {}));
  };
  app.post("/academic/projects/:projectId/screening/criteria", upsertCriteria);
  app.put("/academic/projects/:projectId/screening/criteria", upsertCriteria);

  app.get("/academic/projects/:projectId/screening/decisions", async (req, reply) => {
    const uid = requireUid(reply);
    if (!uid) return reply;
    const { projectId } = req.params as { projectId: string };
    const query = (req.query ?? {}) as { literatureId?: unknown };
    return withScreening(reply, (screening) => screening.listDecisions(uid, projectId, query.literatureId));
  });

  app.post("/academic/projects/:projectId/literature/:literatureId/screening", async (req, reply) => {
    const uid = requireUid(reply);
    if (!uid) return reply;
    const { projectId, literatureId } = req.params as { projectId: string; literatureId: string };
    return withScreening(reply, (screening) =>
      screening.decide(uid, projectId, decodeURIComponent(literatureId), req.body ?? {}),
    );
  });

  // Plan-compatible alias: POST /academic/screening/:literatureId/decision { projectId, ... }.
  app.post("/academic/screening/:literatureId/decision", async (req, reply) => {
    const uid = requireUid(reply);
    if (!uid) return reply;
    const { literatureId } = req.params as { literatureId: string };
    return withScreening(reply, (screening) =>
      screening.decideByLiterature(uid, decodeURIComponent(literatureId), req.body ?? {}),
    );
  });

  app.get("/academic/projects/:projectId/screening/quality", async (req, reply) => {
    const uid = requireUid(reply);
    if (!uid) return reply;
    const { projectId } = req.params as { projectId: string };
    return withScreening(reply, (screening) => screening.listQuality(uid, projectId));
  });

  app.post("/academic/projects/:projectId/literature/:literatureId/quality", async (req, reply) => {
    const uid = requireUid(reply);
    if (!uid) return reply;
    const { projectId, literatureId } = req.params as { projectId: string; literatureId: string };
    return withScreening(reply, (screening) =>
      screening.upsertQuality(uid, projectId, decodeURIComponent(literatureId), req.body ?? {}),
    );
  });

  app.get("/academic/projects/:projectId/prisma", async (req, reply) => {
    const uid = requireUid(reply);
    if (!uid) return reply;
    const { projectId } = req.params as { projectId: string };
    return withScreening(reply, (screening) => screening.prisma(uid, projectId));
  });

  // ---- narrative review ---------------------------------------------------

  app.post("/academic/projects/:projectId/narrative-review", async (req, reply) => {
    const uid = requireUid(reply);
    if (!uid) return reply;
    const { projectId } = req.params as { projectId: string };
    return withNarrativeReview(reply, (service) => service.generate(uid, projectId, req.body ?? {}));
  });

  // ---- library export (RIS / CSL-JSON attachment) -------------------------

  app.get("/academic/projects/:projectId/export/library", async (req, reply) => {
    const uid = requireUid(reply);
    if (!uid) return reply;
    const { projectId } = req.params as { projectId: string };
    const query = (req.query ?? {}) as { format?: unknown };
    return run(reply, async () => {
      const result = await deps.savedSearch.exportLibrary(uid, projectId, query.format);
      const fileName = encodeURIComponent(result.filename).replace(/'/g, "%27");
      return reply
        .header("Content-Disposition", "attachment; filename*=UTF-8''" + fileName)
        .type(result.contentType)
        .send(result.text);
    });
  });

  // ---- LLM autopilot (suggestions only; never executes) -------------------

  app.get("/academic/projects/:projectId/autopilot/llm", async (req, reply) => {
    const uid = requireUid(reply);
    if (!uid) return reply;
    const { projectId } = req.params as { projectId: string };
    return withAutopilot(reply, (service) => service.get(uid, projectId));
  });

  app.put("/academic/projects/:projectId/autopilot/llm", async (req, reply) => {
    const uid = requireUid(reply);
    if (!uid) return reply;
    const { projectId } = req.params as { projectId: string };
    return withAutopilot(reply, (service) => service.update(uid, projectId, req.body ?? {}));
  });

  // POST on the collection is the plan's "tick" spelling; /tick is the explicit
  // alias. Both generate suggestions and perform no project mutation.
  const tick = async (req: any, reply: FastifyReply) => {
    const uid = requireUid(reply);
    if (!uid) return reply;
    const { projectId } = req.params as { projectId: string };
    return withAutopilot(reply, (service) => service.tick(uid, projectId));
  };
  app.post("/academic/projects/:projectId/autopilot/llm", tick);
  app.post("/academic/projects/:projectId/autopilot/llm/tick", tick);
}
