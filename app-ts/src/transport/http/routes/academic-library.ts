/**
 * Global literature library surface (research P1 item 12): cross-project library
 * view, BibTeX/RIS/CSL import, global export and copy between projects.
 *
 * Route layer only: uid comes from the gateway request context, JSON bodies are
 * handed to GlobalLibraryService, domain errors are mapped to { detail }. Every
 * ownership/validation rule lives in the service. Registered by the composition
 * root only when the academic workspace is enabled and
 * academic.p1p2.globalLibrary is not false.
 */
import type { FastifyInstance, FastifyReply } from "fastify";
import { getRequestContext } from "../../../context/request-context.js";
import type { GlobalLibraryService } from "../../../services/research/global-library.js";

/** Composition-root provided dependencies (service already fully wired). */
export interface AcademicLibraryRouteDeps {
  library: GlobalLibraryService;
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
 * /academic/library endpoints (all forward-auth, uid from the gateway):
 * - GET  /academic/library?q=&projectId=&limit=&offset=
 *                                                    aggregate all projects (deduped)
 * - POST /academic/library/import                   { projectId, format?, content|text }
 * - GET  /academic/library/export?format=bibtex|ris|csl
 * - POST /academic/library/copy                     { fromProjectId, toProjectId, refs[] }
 *                                                    or { projectId, entryId|citeKey|doi }
 */
export function registerAcademicLibraryRoutes(
  app: FastifyInstance,
  deps: AcademicLibraryRouteDeps,
): void {
  const requireUid = (reply: FastifyReply): string | undefined => {
    const uid = getRequestContext()?.uid;
    if (typeof uid === "string") return uid;
    void reply.status(401).send({ detail: "缺少用户身份（X-Uid）" });
    return undefined;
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

  // ---- aggregated library -------------------------------------------------

  app.get("/academic/library", async (req, reply) => {
    const uid = requireUid(reply);
    if (!uid) return reply;
    // Optional filters: q / projectId / limit / offset (see GlobalLibraryService.list).
    const query = (req.query ?? {}) as Record<string, unknown>;
    return run(reply, () => deps.library.list(uid, query));
  });

  // ---- import (BibTeX / RIS / CSL-JSON) -----------------------------------

  app.post("/academic/library/import", async (req, reply) => {
    const uid = requireUid(reply);
    if (!uid) return reply;
    return run(reply, () => deps.library.import(uid, req.body ?? {}));
  });

  // ---- global export (attachment) -----------------------------------------

  app.get("/academic/library/export", async (req, reply) => {
    const uid = requireUid(reply);
    if (!uid) return reply;
    const query = (req.query ?? {}) as { format?: unknown };
    return run(reply, async () => {
      const result = await deps.library.export(uid, query.format);
      const fileName = encodeURIComponent(result.filename).replace(/'/g, "%27");
      return reply
        .header("Content-Disposition", "attachment; filename*=UTF-8''" + fileName)
        .type(result.contentType)
        .send(result.text);
    });
  });

  // ---- copy between projects ----------------------------------------------

  app.post("/academic/library/copy", async (req, reply) => {
    const uid = requireUid(reply);
    if (!uid) return reply;
    return run(reply, () => deps.library.copy(uid, req.body ?? {}));
  });
}
