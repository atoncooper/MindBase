import { timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { AppError, badRequest } from "../errors.js";
import {
  RagIngestionError,
  type RagIngestionService,
} from "../../../services/rag-ingestion.js";

/**
 * Internal M2M RAG face (app-cloud → app-ts, plain internal network, NOT APISIX):
 *   POST /internal/rag/ingest  {uid, uploadUuid, sourceType?} -> {uploadUuid, chunks}
 *   POST /internal/rag/delete  {uploadUuid}                   -> {deleted: true}
 *   POST /internal/rag/search  {uid, query, limit?, uploadUuids?, excludeUploadUuid?} -> {hits}
 *   POST /internal/rag/grep    {uid, pattern, regex?, limit?, offset?, uploadUuids?, excludeUploadUuid?} -> {hits, total?, truncated?}
 *
 * Auth: the `apikey` header must equal config.internal.apiKey (shared internal
 * secret). Empty configured key = fail-closed 503 (never "all requests allowed");
 * a wrong key = 401. Comparison is constant-time (crypto.timingSafeEqual).
 *
 * Errors keep the project-wide shape {detail: string}:
 *   400 malformed body, 401 bad key, 422 empty/too-short document body,
 *   502 app-cloud document-text fetch failed, 503 key missing / embedding /
 *   vector store unavailable.
 */

export interface InternalRagRouteDeps {
  /** Expected `apikey` value (config.internal.apiKey); empty = fail-closed. */
  apiKey: string;
  service: Pick<RagIngestionService, "ingest" | "delete" | "search" | "grep">;
}

/** Constant-time string comparison; unequal byte lengths short-circuit to false. */
function secureEquals(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function headerValue(value: string | string[] | undefined): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value[0] ?? "";
  return "";
}

function jsonBody(req: FastifyRequest): Record<string, unknown> {
  const body = req.body;
  if (body !== null && typeof body === "object" && !Array.isArray(body)) {
    return body as Record<string, unknown>;
  }
  throw badRequest("请求体必须是 JSON 对象");
}

function requiredString(body: Record<string, unknown>, field: string): string {
  const value = body[field];
  if (typeof value !== "string" || value.trim() === "") {
    throw badRequest(`缺少参数：${field}`);
  }
  return value.trim();
}

function optionalString(body: Record<string, unknown>, field: string): string | undefined {
  const value = body[field];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw badRequest(`参数类型错误：${field} 必须是字符串`);
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

function optionalStringArray(body: Record<string, unknown>, field: string): string[] | undefined {
  const value = body[field];
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) throw badRequest(`参数类型错误：${field} 必须是字符串数组`);
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || item.trim() === "") {
      throw badRequest(`参数类型错误：${field} 必须是非空字符串数组`);
    }
    out.push(item.trim());
  }
  return out;
}

function optionalPositiveInt(body: Record<string, unknown>, field: string): number | undefined {
  const value = body[field];
  if (value === undefined || value === null) return undefined;
  const n =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim() !== ""
        ? Number(value)
        : Number.NaN;
  if (!Number.isFinite(n) || !Number.isInteger(n) || n <= 0) {
    throw badRequest(`参数非法：${field} 必须是正整数`);
  }
  return n;
}

function optionalNonNegativeInt(body: Record<string, unknown>, field: string): number | undefined {
  const value = body[field];
  if (value === undefined || value === null) return undefined;
  const n =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim() !== ""
        ? Number(value)
        : Number.NaN;
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 0) {
    throw badRequest(`参数非法：${field} 必须是非负整数`);
  }
  return n;
}

function optionalBoolean(body: Record<string, unknown>, field: string): boolean | undefined {
  const value = body[field];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "boolean") throw badRequest(`参数类型错误：${field} 必须是布尔值`);
  return value;
}

export function registerInternalRagRoutes(app: FastifyInstance, deps: InternalRagRouteDeps): void {
  /** false already answered (503 unconfigured / 401 wrong key). */
  const authorize = (req: FastifyRequest, reply: FastifyReply): boolean => {
    if (deps.apiKey.trim() === "") {
      void reply
        .status(503)
        .send({ detail: "内部 RAG 接口未配置 apikey（INTERNAL__API_KEY），已拒绝请求" });
      return false;
    }
    const provided = headerValue(req.headers["apikey"]);
    if (!secureEquals(provided, deps.apiKey)) {
      void reply.status(401).send({ detail: "无效的 apikey" });
      return false;
    }
    return true;
  };

  const respond = async (reply: FastifyReply, run: () => Promise<unknown>): Promise<unknown> => {
    try {
      return await run();
    } catch (err) {
      if (err instanceof AppError) {
        return reply.status(err.statusCode).send({ detail: err.message });
      }
      if (err instanceof RagIngestionError) {
        return reply.status(err.status).send({ detail: err.message });
      }
      throw err;
    }
  };

  app.post("/internal/rag/ingest", async (req, reply) => {
    if (!authorize(req, reply)) return reply;
    return respond(reply, async () => {
      const body = jsonBody(req);
      const uid = requiredString(body, "uid");
      const uploadUuid = requiredString(body, "uploadUuid");
      const sourceType = optionalString(body, "sourceType");
      return deps.service.ingest({
        uid,
        uploadUuid,
        ...(sourceType !== undefined ? { sourceType } : {}),
      });
    });
  });

  app.post("/internal/rag/delete", async (req, reply) => {
    if (!authorize(req, reply)) return reply;
    return respond(reply, async () => {
      const body = jsonBody(req);
      const uploadUuid = requiredString(body, "uploadUuid");
      return deps.service.delete(uploadUuid);
    });
  });

  app.post("/internal/rag/search", async (req, reply) => {
    if (!authorize(req, reply)) return reply;
    return respond(reply, async () => {
      const body = jsonBody(req);
      const uid = requiredString(body, "uid");
      const query = requiredString(body, "query");
      const limit = optionalPositiveInt(body, "limit");
      const uploadUuids = optionalStringArray(body, "uploadUuids");
      const excludeUploadUuid = optionalString(body, "excludeUploadUuid");
      return deps.service.search({
        uid,
        query,
        ...(limit !== undefined ? { limit } : {}),
        ...(uploadUuids !== undefined ? { uploadUuids } : {}),
        ...(excludeUploadUuid !== undefined ? { excludeUploadUuid } : {}),
      });
    });
  });

  app.post("/internal/rag/grep", async (req, reply) => {
    if (!authorize(req, reply)) return reply;
    return respond(reply, async () => {
      const body = jsonBody(req);
      const uid = requiredString(body, "uid");
      const pattern = requiredString(body, "pattern");
      const regex = optionalBoolean(body, "regex");
      const limit = optionalPositiveInt(body, "limit");
      const offset = optionalNonNegativeInt(body, "offset");
      const uploadUuids = optionalStringArray(body, "uploadUuids");
      const excludeUploadUuid = optionalString(body, "excludeUploadUuid");
      return deps.service.grep({
        uid,
        pattern,
        ...(regex !== undefined ? { regex } : {}),
        ...(limit !== undefined ? { limit } : {}),
        ...(offset !== undefined ? { offset } : {}),
        ...(uploadUuids !== undefined ? { uploadUuids } : {}),
        ...(excludeUploadUuid !== undefined ? { excludeUploadUuid } : {}),
      });
    });
  });
}
