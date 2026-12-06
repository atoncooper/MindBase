/**
 * /academic/**\/ai/* Research Copilot REST surface (plan/1.0.27).
 *
 * Registered by the composition root only. The route layer stays thin: uid comes
 * from the gateway request context (X-Uid), request bodies are structurally
 * validated here (400), domain work lives in services/research/research-copilot.ts
 * and every domain error is mapped to { detail } with its own status
 * (400/404/502/503).
 *
 * Endpoints (all read-only; nothing is persisted):
 * - POST /academic/projects/:projectId/ai/search-strategy
 * - POST /academic/projects/:projectId/ai/literature-summary  {literatureId|citeKey}
 * - POST /academic/projects/:projectId/ai/screening-suggestions {literatureIds?}
 * - POST /academic/documents/:documentId/ai/review {sectionKey?}
 * - POST /academic/documents/:documentId/ai/citation-suggestions {sectionKey?}
 */

import type { FastifyInstance, FastifyReply } from "fastify";
import { getRequestContext } from "../../../context/request-context.js";
import { AcademicError } from "../../../services/research/academic.js";
import {
  MAX_SCREENING_ITEMS,
  type ResearchCopilotService,
} from "../../../services/research/research-copilot.js";

/** Composition-root provided dependencies. */
export interface AcademicAiRouteDeps {
  /** read-only Research Copilot service (assembled only when academic is enabled) */
  copilot: ResearchCopilotService;
}

/** True when the value is a plain object (not an array/null). */
function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Optional trimmed string from a JSON body (400 on wrong type / too long). */
function optionalBodyString(
  body: Record<string, unknown>,
  field: string,
  max: number,
): string | undefined {
  const value = body[field];
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") throw new AcademicError(400, field + " 必须是字符串");
  const trimmed = value.trim();
  if (trimmed === "") return undefined;
  if (trimmed.length > max) throw new AcademicError(400, field + " 过长（上限 " + max + " 字符）");
  return trimmed;
}

/** {literatureId|citeKey} -> one reference (400 when neither is present). */
function parseLiteratureRef(body: Record<string, unknown>): string {
  const literatureId = optionalBodyString(body, "literatureId", 300);
  const citeKey = optionalBodyString(body, "citeKey", 300);
  const ref = literatureId ?? citeKey;
  if (ref === undefined) throw new AcademicError(400, "必须提供 literatureId 或 citeKey");
  return ref;
}

/** Optional literatureIds batch (non-empty strings, at most MAX_SCREENING_ITEMS). */
function parseLiteratureIds(body: Record<string, unknown>): string[] | undefined {
  const value = body.literatureIds;
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) throw new AcademicError(400, "literatureIds 必须是字符串数组");
  if (value.length > MAX_SCREENING_ITEMS) {
    throw new AcademicError(400, "literatureIds 最多 " + MAX_SCREENING_ITEMS + " 条");
  }
  const ids: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") throw new AcademicError(400, "literatureIds 必须只包含字符串");
    const trimmed = item.trim();
    if (trimmed === "") continue;
    if (trimmed.length > 300) {
      throw new AcademicError(400, "literatureIds 单项过长（上限 300 字符）");
    }
    ids.push(trimmed);
  }
  return ids.length > 0 ? ids : undefined;
}

/** Optional sectionKey selecting one section (absent = whole document). */
function parseSectionKey(body: Record<string, unknown>): string | undefined {
  return optionalBodyString(body, "sectionKey", 80);
}

/**
 * Registers the Research Copilot endpoints. The composition root decides whether
 * the service exists at all; when the gateway is missing the service itself
 * answers 503 per operation.
 */
export function registerAcademicAiRoutes(app: FastifyInstance, deps: AcademicAiRouteDeps): void {
  const requireUid = (reply: FastifyReply): string | undefined => {
    const uid = getRequestContext()?.uid;
    if (typeof uid !== "string" || uid === "") {
      void reply.status(401).send({ detail: "缺少用户身份（X-Uid）" });
      return undefined;
    }
    return uid;
  };

  /** Maps domain errors onto { status, detail }; everything else is a 500. */
  const run = async <T>(reply: FastifyReply, handler: () => Promise<T>): Promise<T | FastifyReply> => {
    try {
      return await handler();
    } catch (err) {
      if (err instanceof AcademicError) return reply.status(err.status).send({ detail: err.message });
      throw err;
    }
  };

  // ---- 1) AI search strategy ---------------------------------------------

  app.post("/academic/projects/:projectId/ai/search-strategy", async (req, reply) => {
    const uid = requireUid(reply);
    if (!uid) return reply;
    const { projectId } = req.params as { projectId: string };
    return run(reply, () => deps.copilot.searchStrategy(uid, projectId));
  });

  // ---- 2) AI single-paper structured summary -----------------------------

  app.post("/academic/projects/:projectId/ai/literature-summary", async (req, reply) => {
    const uid = requireUid(reply);
    if (!uid) return reply;
    const { projectId } = req.params as { projectId: string };
    const body = isObject(req.body) ? req.body : {};
    return run(reply, () => deps.copilot.literatureSummary(uid, projectId, parseLiteratureRef(body)));
  });

  // ---- 3) AI screening suggestions ---------------------------------------

  app.post("/academic/projects/:projectId/ai/screening-suggestions", async (req, reply) => {
    const uid = requireUid(reply);
    if (!uid) return reply;
    const { projectId } = req.params as { projectId: string };
    const body = isObject(req.body) ? req.body : {};
    return run(reply, () => {
      const literatureIds = parseLiteratureIds(body);
      return deps.copilot.screeningSuggestions(
        uid,
        projectId,
        literatureIds !== undefined ? { literatureIds } : {},
      );
    });
  });

  // ---- 4) AI manuscript section review -----------------------------------

  app.post("/academic/documents/:documentId/ai/review", async (req, reply) => {
    const uid = requireUid(reply);
    if (!uid) return reply;
    const { documentId } = req.params as { documentId: string };
    const body = isObject(req.body) ? req.body : {};
    return run(reply, () => {
      const sectionKey = parseSectionKey(body);
      return deps.copilot.documentReview(uid, documentId, sectionKey !== undefined ? { sectionKey } : {});
    });
  });

  // ---- 5) AI citation recommendations ------------------------------------

  app.post("/academic/documents/:documentId/ai/citation-suggestions", async (req, reply) => {
    const uid = requireUid(reply);
    if (!uid) return reply;
    const { documentId } = req.params as { documentId: string };
    const body = isObject(req.body) ? req.body : {};
    return run(reply, () => {
      const sectionKey = parseSectionKey(body);
      return deps.copilot.citationSuggestions(
        uid,
        documentId,
        sectionKey !== undefined ? { sectionKey } : {},
      );
    });
  });
}
