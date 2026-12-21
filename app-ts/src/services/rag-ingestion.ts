import { config } from "../config/index.js";
import { createLogger } from "../logger.js";
import type { CloudDocumentText } from "../clients/app-cloud-client.js";
import type { CloudContent } from "../rag/service.js";
import { RagScopeRequiredError } from "../rag/service.js";
import type { GrepFilter, GrepOutcome, RagFilter, SearchOutcome } from "../rag/types.js";

/**
 * RAG ingestion/search orchestration for the internal M2M face.
 *
 * app-cloud owns the document (parse + Mongo full text) and calls this service;
 * app-ts owns the AI core (chunking / embedding / vector writes and retrieval).
 * The service is deliberately transport-agnostic: the HTTP route maps
 * RagIngestionError.status to the response, so the same behaviour is testable
 * without Fastify or the vector store.
 *
 * Errors by contract:
 *  - 422 document body missing/too short (nothing to index),
 *  - 502 app-cloud document-text fetch failed,
 *  - 503 embedding/vector store unavailable (nothing is silently degraded to "0 hits").
 */
const log = createLogger("RAG-INGEST");

export type RagIngestionErrorCode =
  | "invalid_request"
  | "document_too_short"
  | "cloud_unavailable"
  | "rag_unavailable";

/** Typed failure carrying the HTTP status the internal route must answer. */
export class RagIngestionError extends Error {
  constructor(
    readonly status: number,
    readonly code: RagIngestionErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "RagIngestionError";
  }
}

/** Transport surface needed from RAGService (tests inject a fake). */
export interface RagIngestionRagPort {
  readonly cloudStore: { readonly available: boolean };
  addCloudContent(doc: CloudContent): Promise<number>;
  search(query: string, k: number, filter: RagFilter): Promise<SearchOutcome>;
  deleteCloudVectors(uploadUuid: string): Promise<void>;
  /** Optional exact-search capability (tests may omit it). */
  grep?(pattern: string, filter: GrepFilter): Promise<GrepOutcome>;
}

/** Transport surface needed from AppCloudClient (tests inject a fake). */
export interface AppCloudDocumentTextPort {
  getDocumentText(uid: string, uploadUuid: string): Promise<CloudDocumentText>;
}

export interface RagIngestionServiceOptions {
  rag: RagIngestionRagPort;
  appCloud: AppCloudDocumentTextPort;
}

export interface RagIngestRequest {
  uid: string;
  uploadUuid: string;
  sourceType?: string;
}

export interface RagIngestResult {
  uploadUuid: string;
  chunks: number;
}

export interface RagSearchRequest {
  uid: string;
  query: string;
  limit?: number;
  uploadUuids?: string[];
  excludeUploadUuid?: string;
}

export interface RagSearchHit {
  uploadUuid: string;
  chunkId: string;
  text: string;
  score?: number;
  rerankScore?: number;
}

export interface RagSearchResult {
  hits: RagSearchHit[];
}

export interface RagGrepRequest {
  uid: string;
  pattern: string;
  regex?: boolean;
  limit?: number;
  offset?: number;
  uploadUuids?: string[];
  excludeUploadUuid?: string;
}

export interface RagGrepResult {
  hits: Array<{
    uploadUuid: string;
    chunkId?: string;
    chunkIndex?: number;
    title?: string;
    sectionTitle?: string;
    sectionPath?: string;
    line?: number;
    snippet: string;
  }>;
  total?: number;
  truncated?: boolean;
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export class RagIngestionService {
  private readonly rag: RagIngestionRagPort;
  private readonly appCloud: AppCloudDocumentTextPort;

  constructor(options: RagIngestionServiceOptions) {
    this.rag = options.rag;
    this.appCloud = options.appCloud;
  }

  /** Pull the parsed full text from app-cloud, then chunk/embed/write it. */
  async ingest(req: RagIngestRequest): Promise<RagIngestResult> {
    const doc = await this.fetchDocumentText(req.uid, req.uploadUuid);
    const content = (doc.text ?? "").trim();
    if (content.length < 10) {
      throw new RagIngestionError(
        422,
        "document_too_short",
        `文档正文为空或过短（<10 字符），无法入库：${req.uploadUuid}`,
      );
    }
    this.requireRag("入库");

    let chunks: number;
    try {
      chunks = await this.rag.addCloudContent({
        uploadUuid: req.uploadUuid,
        uid: req.uid,
        title: doc.title || doc.filename || req.uploadUuid,
        content,
        ...(doc.contentHash ? { contentHash: doc.contentHash } : {}),
        ...(req.sourceType ? { sourceType: req.sourceType } : {}),
      });
    } catch (err) {
      throw new RagIngestionError(503, "rag_unavailable", `向量入库失败：${messageOf(err)}`);
    }
    log.info(`[RAG-INGEST] ingested upload=${req.uploadUuid} uid=${req.uid} chunks=${chunks}`);
    return { uploadUuid: req.uploadUuid, chunks };
  }

  /** Delete every vector row of one upload (physical cleanup / recycle purge). */
  async delete(uploadUuid: string): Promise<{ deleted: true }> {
    this.requireRag("删除");
    try {
      await this.rag.deleteCloudVectors(uploadUuid);
    } catch (err) {
      throw new RagIngestionError(503, "rag_unavailable", `向量删除失败：${messageOf(err)}`);
    }
    log.info(`[RAG-INGEST] deleted upload=${uploadUuid}`);
    return { deleted: true };
  }

  /**
   * uid-scoped semantic search for app-cloud. The tenant scope is mandatory (the
   * RAG layer rejects unscoped queries); excludeUploadUuid is pushed into the
   * vector-store filter (similar-files semantics) and degraded retrieval is a
   * fail-closed 503, never an empty hit list.
   */
  async search(req: RagSearchRequest): Promise<RagSearchResult> {
    this.requireRag("检索");
    const k = req.limit ?? config.search.defaultK;
    const excludeUploadUuid =
      typeof req.excludeUploadUuid === "string" && req.excludeUploadUuid.trim().length > 0
        ? req.excludeUploadUuid.trim()
        : undefined;

    let outcome: SearchOutcome;
    try {
      outcome = await this.rag.search(req.query, k, {
        uid: req.uid,
        ...(req.uploadUuids && req.uploadUuids.length > 0 ? { uploadUuids: req.uploadUuids } : {}),
        ...(excludeUploadUuid !== undefined ? { excludeUploadUuid } : {}),
      });
    } catch (err) {
      if (err instanceof RagScopeRequiredError) {
        throw new RagIngestionError(400, "invalid_request", err.message);
      }
      throw new RagIngestionError(503, "rag_unavailable", `向量检索失败：${messageOf(err)}`);
    }
    if (outcome.degraded) {
      throw new RagIngestionError(
        503,
        "rag_unavailable",
        "向量检索暂不可用（向量库/查询向量异常），检索请求未执行",
      );
    }

    const hits: RagSearchHit[] = outcome.documents.map((doc) => ({
      uploadUuid: doc.metadata.uploadUuid ?? "",
      chunkId: doc.metadata.chunkId,
      text: doc.metadata.bodyText ?? doc.text,
      ...(doc.score !== undefined ? { score: doc.score } : {}),
      ...(doc.rerankScore !== undefined ? { rerankScore: doc.rerankScore } : {}),
    }));
    return { hits };
  }

  /** uid-scoped exact literal/regex search over parsed documents (document lines + legacy chunks). */
  async grep(req: RagGrepRequest): Promise<RagGrepResult> {
    this.requireRag("精确检索");
    if (typeof this.rag.grep !== "function") {
      throw new RagIngestionError(503, "rag_unavailable", "精确检索暂不可用（RAG 服务未提供 grep）");
    }
    let outcome: GrepOutcome;
    try {
      outcome = await this.rag.grep(req.pattern, {
        uid: req.uid,
        ...(req.regex !== undefined ? { regex: req.regex } : {}),
        ...(req.limit !== undefined ? { maxResults: req.limit } : {}),
        ...(req.offset !== undefined ? { offset: req.offset } : {}),
        ...(req.uploadUuids && req.uploadUuids.length > 0 ? { uploadUuids: req.uploadUuids } : {}),
        ...(req.excludeUploadUuid !== undefined ? { excludeUploadUuid: req.excludeUploadUuid } : {}),
      });
    } catch (err) {
      if (err instanceof RagScopeRequiredError) {
        throw new RagIngestionError(400, "invalid_request", err.message);
      }
      throw new RagIngestionError(400, "invalid_request", `精确检索参数错误：${messageOf(err)}`);
    }
    if (outcome.degraded) {
      throw new RagIngestionError(503, "rag_unavailable", "精确检索暂不可用（检索服务异常）");
    }
    return {
      hits: outcome.hits,
      ...(outcome.totalMatches !== undefined ? { total: outcome.totalMatches } : {}),
      ...(outcome.truncated ? { truncated: true } : {}),
    };
  }

  private async fetchDocumentText(uid: string, uploadUuid: string): Promise<CloudDocumentText> {
    try {
      return await this.appCloud.getDocumentText(uid, uploadUuid);
    } catch (err) {
      log.warn(`[RAG-INGEST] document-text failed upload=${uploadUuid}: ${messageOf(err)}`);
      throw new RagIngestionError(502, "cloud_unavailable", `云盘文档正文拉取失败：${messageOf(err)}`);
    }
  }

  /** Fail-closed when the vector store is not ready — never pretend "0 chunks / 0 hits". */
  private requireRag(action: string): void {
    if (!this.rag.cloudStore.available) {
      throw new RagIngestionError(
        503,
        "rag_unavailable",
        `向量库暂不可用（PostgreSQL/pgvector 未就绪），${action}请求未执行`,
      );
    }
  }
}
