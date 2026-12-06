/**
 * Research collaboration surface: project members/roles, section comments,
 * read-only share links and the public read-only project snapshot.
 *
 * Route layer only. Every authenticated route takes uid from the gateway request
 * context and delegates authorization to CollabService; the public snapshot route
 * (GET /academic/shared/:token) is intentionally unauthenticated and returns 404
 * for unknown, revoked or expired tokens.
 */
import type { FastifyInstance, FastifyReply } from "fastify";
import { getRequestContext } from "../../../context/request-context.js";
import type { CollabService } from "../../../services/research/collab.js";

/** Composition-root provided dependencies (service already fully wired). */
export interface ResearchCollabRouteDeps {
  collab: CollabService;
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
 * /academic collaboration endpoints (all forward-auth except /academic/shared/:token):
 * - GET/POST /academic/projects/:projectId/members
 * - DELETE   /academic/projects/:projectId/members/:memberUid
 * - GET/POST /academic/projects/:projectId/comments
 * - POST     /academic/projects/:projectId/comments/:commentId/resolve
 * - DELETE   /academic/projects/:projectId/comments/:commentId
 * - GET/POST /academic/projects/:projectId/shares
 * - DELETE   /academic/projects/:projectId/shares/:token
 * - GET      /academic/shared/:token (public read-only snapshot; 404 when invalid)
 */
export function registerResearchCollabRoutes(app: FastifyInstance, deps: ResearchCollabRouteDeps): void {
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

  // ---- members ------------------------------------------------------------

  app.get("/academic/projects/:projectId/members", async (req, reply) => {
    const uid = requireUid(reply);
    if (!uid) return reply;
    const { projectId } = req.params as { projectId: string };
    return run(reply, () => deps.collab.listMembers(uid, projectId));
  });

  app.post("/academic/projects/:projectId/members", async (req, reply) => {
    const uid = requireUid(reply);
    if (!uid) return reply;
    const { projectId } = req.params as { projectId: string };
    return run(reply, () => deps.collab.addMember(uid, projectId, req.body ?? {}));
  });

  app.delete("/academic/projects/:projectId/members/:memberUid", async (req, reply) => {
    const uid = requireUid(reply);
    if (!uid) return reply;
    const { projectId, memberUid } = req.params as { projectId: string; memberUid: string };
    return run(reply, () => deps.collab.removeMember(uid, projectId, decodeURIComponent(memberUid)));
  });

  // ---- comments -----------------------------------------------------------

  app.get("/academic/projects/:projectId/comments", async (req, reply) => {
    const uid = requireUid(reply);
    if (!uid) return reply;
    const { projectId } = req.params as { projectId: string };
    const query = (req.query ?? {}) as { documentId?: unknown };
    return run(reply, () => deps.collab.listComments(uid, projectId, query.documentId));
  });

  app.post("/academic/projects/:projectId/comments", async (req, reply) => {
    const uid = requireUid(reply);
    if (!uid) return reply;
    const { projectId } = req.params as { projectId: string };
    return run(reply, () => deps.collab.addComment(uid, projectId, req.body ?? {}));
  });

  app.post("/academic/projects/:projectId/comments/:commentId/resolve", async (req, reply) => {
    const uid = requireUid(reply);
    if (!uid) return reply;
    const { projectId, commentId } = req.params as { projectId: string; commentId: string };
    return run(reply, () =>
      deps.collab.resolveComment(uid, projectId, decodeURIComponent(commentId), req.body ?? {}),
    );
  });

  app.delete("/academic/projects/:projectId/comments/:commentId", async (req, reply) => {
    const uid = requireUid(reply);
    if (!uid) return reply;
    const { projectId, commentId } = req.params as { projectId: string; commentId: string };
    return run(reply, () => deps.collab.removeComment(uid, projectId, decodeURIComponent(commentId)));
  });

  // ---- share links --------------------------------------------------------

  app.get("/academic/projects/:projectId/shares", async (req, reply) => {
    const uid = requireUid(reply);
    if (!uid) return reply;
    const { projectId } = req.params as { projectId: string };
    return run(reply, () => deps.collab.listShares(uid, projectId));
  });

  app.post("/academic/projects/:projectId/shares", async (req, reply) => {
    const uid = requireUid(reply);
    if (!uid) return reply;
    const { projectId } = req.params as { projectId: string };
    return run(reply, () => deps.collab.createShare(uid, projectId, req.body ?? {}));
  });

  app.delete("/academic/projects/:projectId/shares/:token", async (req, reply) => {
    const uid = requireUid(reply);
    if (!uid) return reply;
    const { projectId, token } = req.params as { projectId: string; token: string };
    return run(reply, () => deps.collab.revokeShare(uid, projectId, decodeURIComponent(token)));
  });

  // ---- public read-only snapshot (no auth) --------------------------------

  app.get("/academic/shared/:token", async (req, reply) => {
    const { token } = req.params as { token: string };
    const snapshot = await deps.collab.getSharedSnapshot(decodeURIComponent(token));
    if (!snapshot) return reply.status(404).send({ detail: "分享链接不存在、已撤销或已过期" });
    return snapshot;
  });
}
