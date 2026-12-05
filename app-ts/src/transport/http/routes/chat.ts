import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { ChatService } from "../../../services/chat.js";
import { RagScopeRequiredError, type RAGService } from "../../../rag/service.js";
import type { SessionDocumentRepository } from "../../../repository/session-docs.js";
import type { SearchScope } from "../../../context/types.js";
import type { OcrClient } from "../../../doc-parser/ocr.js";
import { parseDocument, UnsupportedDocumentError } from "../../../doc-parser/index.js";
import { OcrError } from "../../../doc-parser/ocr.js";
import { SemanticChunker } from "../../../rag/chunking.js";
import { HEARTBEAT, HEARTBEAT_INTERVAL_MS } from "../../sse.js";
import { getRequestContext } from "../../../context/request-context.js";
import type { ChatImageStorage } from "../../../repository/chat-images.js";
import type { StoredChatImage } from "../../../repository/persistence.js";
import { toErrorPayload } from "../errors.js";
import { rateLimitHook, type SlidingWindowLimiter } from "../middleware/rate-limit.js";
import { createLogger, sanitizeUrl } from "../../../logger.js";
import { MAX_UPLOAD_BYTES, MAX_IMAGES_PER_TURN, MAX_IMAGE_DATA_URL_CHARS, DATA_URL_PATTERN } from "././shared.js";
import { isVisionBlocked, type ModelCapabilityRegistry } from "../../../llm/model-capabilities.js";
import { config } from "../../../config/index.js";
import { hashClientKey } from "../../../services/quota.js";
import { parseBoardContext } from "../../../services/board-context.js";
import { parseAcademicContext } from "../../../services/research/academic-context.js";
import { normalizeReasoningEffort } from "../../../agent/reasoning-effort.js";
import {
  CHAT_MODEL_ID_MAX_CHARS,
  loadChatModels,
  type ChatModelCatalog,
} from "../../../config/chat-models.js";

const log = createLogger("HTTP");

/**
 * Chat routes: session document upload + the streaming ask endpoint (the frontend's
 * custom frame protocol lives here; third-party OpenAI clients use routes/openai.ts).
 * Parameter validation + delegation only — orchestration lives in ChatService.
 */
export function registerChatRoutes(
  app: FastifyInstance,
  deps: {
    chat: ChatService;
    sessionDocs: SessionDocumentRepository;
    /** durable attachment storage; absent or non-durable → original files not kept */
    chatImages?: ChatImageStorage;
    ocr: OcrClient;
    limiter: SlidingWindowLimiter;
    capabilities: ModelCapabilityRegistry;
    /**
     * folder_ids → bvids via app-kg ResolveScope (empty folder list = all of the user's
     * folders). Absent/failed resolution is fail-CLOSED: the turn runs without a video
     * scope and vector_search refuses, instead of searching the shared collection.
     */
    resolveFolderScope?: (uid: string, folderIds: number[]) => Promise<string[]>;
    /** RAG search for POST /chat/search; absent = route returns 503 */
    rag?: Pick<RAGService, "search">;
    /** Chat model catalog (config/model.json); absent = loaded from the default file once */
    chatModels?: ChatModelCatalog;
  },
): void {
  // User-selectable chat models (config/model.json). Loaded once per app instance
  // when the composition root does not inject it (tests); GET /chat/models serves
  // it and every ask turn validates the requested id against it.
  const chatModels = deps.chatModels ?? loadChatModels(config.llm.model);

  // ---- Session documents: upload / list / delete (strictly scoped to the session) ----
  app.post("/chat/documents", async (req: FastifyRequest, reply: FastifyReply) => {
    let file;
    try {
      file = await req.file({ limits: { fileSize: MAX_UPLOAD_BYTES } });
    } catch {
      return reply.status(413).send({ detail: `文件过大（上限 ${MAX_UPLOAD_BYTES / 1024 / 1024}MB）` });
    }
    if (!file) {
      return reply.status(400).send({ detail: "缺少文件（multipart 字段名 file）" });
    }
    const sessionField = file.fields.session_id as { value?: string } | undefined;
    const sessionId = sessionField?.value;
    if (!sessionId) {
      return reply.status(400).send({ detail: "缺少 session_id 字段（文档只对当前会话生效）" });
    }

    let buffer: Buffer;
    try {
      buffer = await file.toBuffer();
    } catch {
      return reply.status(413).send({ detail: `文件过大（上限 ${MAX_UPLOAD_BYTES / 1024 / 1024}MB）` });
    }

    try {
      const parsed = await parseDocument(file.filename, buffer, deps.ocr);
      const chunker = new SemanticChunker();
      const chunks = chunker
        .chunk(parsed.text, file.filename)
        .map((c) => c.embeddingText)
        .filter((t) => t.length > 5);
      if (chunks.length === 0) {
        return reply.status(422).send({ detail: "文档解析后没有可用文本" });
      }
      // 原始文件二进制 → MinIO(可下载回看);解析/切块失败时不阻塞检索用途
      let stored: StoredChatImage | undefined;
      if (deps.chatImages?.durable) {
        try {
          stored = await deps.chatImages.putFile(sessionId, file.filename, buffer, file.mimetype || "application/octet-stream");
        } catch (err) {
          log.warn(`[HTTP] original file store failed (chunks still usable): ${err instanceof Error ? err.message : err}`);
        }
      }
      const meta = await deps.sessionDocs.save(sessionId, file.filename, chunks, buffer.length, stored);
      log.info(`[HTTP] session doc uploaded session=${sessionId} file=${file.filename} chunks=${meta.chunkCount} stored=${stored ? "minio" : "inline-only"}`);
      return {
        id: meta.id,
        filename: meta.filename,
        chunks: meta.chunkCount,
        size_bytes: meta.sizeBytes,
        session_id: sessionId,
        ...(stored ? { download_url: await deps.chatImages!.presignGet(stored.key) } : {}),
      };
    } catch (err) {
      if (err instanceof UnsupportedDocumentError) {
        return reply.status(415).send({ detail: err.message });
      }
      if (err instanceof OcrError) {
        const status = err.kind === "upstream" ? 503 : err.kind === "config" ? 500 : 415;
        return reply.status(status).send({ detail: err.message, code: `ocr_${err.kind}` });
      }
      throw err;
    }
  });

  // ---- Session document list / delete (per-session files panel in the chat UI).
  // Same uri as the upload route (already covered by the APISIX chat_ts uri);
  // sessionId scoping makes a guessed id cross-session-proof. ----
  app.get("/chat/documents", async (req: FastifyRequest, reply: FastifyReply) => {
    const query = (req.query ?? {}) as { session_id?: string };
    const sessionId = query.session_id?.trim();
    if (!sessionId) {
      return reply.status(400).send({ detail: "缺少 session_id" });
    }
    const docs = await deps.sessionDocs.list(sessionId);
    return {
      documents: await Promise.all(docs.map(async (d) => ({
        id: d.id,
        session_id: d.sessionId,
        filename: d.filename,
        size_bytes: d.sizeBytes,
        chunk_count: d.chunkCount,
        created_at: d.createdAt,
        // 原始文件可下载(MinIO 预签名,经 nginx /minio-proxy/);未存的旧文档无此字段
        ...(d.key && deps.chatImages ? { download_url: await deps.chatImages.presignGet(d.key) } : {}),
      }))),
    };
  });

  app.delete("/chat/documents", async (req: FastifyRequest, reply: FastifyReply) => {
    const query = (req.query ?? {}) as { session_id?: string; id?: string };
    const sessionId = query.session_id?.trim();
    const id = query.id?.trim();
    if (!sessionId || !id) {
      return reply.status(400).send({ detail: "缺少 session_id 或 id" });
    }
    // 行删除前取 key:连带清理 MinIO 里的原始文件对象
    const docs = await deps.sessionDocs.list(sessionId);
    const target = docs.find((d) => d.id === id);
    const deleted = await deps.sessionDocs.delete(sessionId, id);
    if (deleted && target?.key && deps.chatImages?.durable) {
      await deps.chatImages.remove(target.key).catch(() => undefined);
    }
    return { success: true, deleted };
  });

  // ---- Chat model catalog: source of truth for the picker. Same auth boundary
  // as the other /chat/* routes (APISIX forward-auth); the payload carries
  // no credentials, only selectable model metadata. ----
  app.get("/chat/models", async () => ({
    default: chatModels.default,
    models: chatModels.models,
  }));

  // ---- Chat SSE (rate-limit preHandler: LLM endpoints are expensive) ----
  // /chat/ask/agent/stream is the frontend's path (Python contract); /chat/ask/stream
  // is app-ts's native name — same handler, one registration each.
  for (const path of ["/chat/ask/agent/stream", "/chat/ask/stream"] as const) {
    app.post(
      path,
      { preHandler: rateLimitHook(deps.limiter) },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const body = (req.body ?? {}) as {
        query?: string;
        question?: string;
        session_id?: string;
        chat_session_id?: string;
        uid?: string;
        agent_name?: string;
        scope?: SearchScope;
        folder_ids?: number[];
        images?: string[];
        skill_ids?: string[];
        /** chat-dialog Coding Plan model picker selection (mutually exclusive with model) */
        coding_plan_model?: string;
        /** chat-dialog general model catalog selection (config/model.json; all agents) */
        model?: string;
        /** regenerate: the replaced turn's user msg id (deleted only on success) */
        regenerate_from_msg_id?: string;
        /** composer reasoning-effort slider: continuous 0–100 (legacy min|mid|high|max also accepted) */
        reasoning_effort?: number | string;
        /** board (mindmap/whiteboard) chat context — user input, sanitized below */
        board_uuid?: string;
        board_anchor_text?: string;
        /** research-workbench project the turn was asked from (user input, sanitized) */
        academic_project_id?: string;
      };
      const query = (body.question ?? body.query)?.trim();
      if (!query) {
        return reply.status(400).send({ detail: "query 不能为空" });
      }
      // multimodal: validate attachments, then gate on the configured model's vision capability
      const images = Array.isArray(body.images) ? body.images : [];
      if (images.length > MAX_IMAGES_PER_TURN) {
        return reply.status(400).send({ detail: `图片数量超限（最多 ${MAX_IMAGES_PER_TURN} 张）` });
      }
      for (const image of images) {
        if (typeof image !== "string" || !DATA_URL_PATTERN.test(image)) {
          return reply.status(400).send({ detail: "图片格式无效：仅支持 data:image/(png|jpeg|webp|gif);base64 形式" });
        }
        if (image.length > MAX_IMAGE_DATA_URL_CHARS) {
          return reply.status(400).send({ detail: `单张图片过大（data URL 上限 ${Math.floor(MAX_IMAGE_DATA_URL_CHARS / 1024)}KB）` });
        }
      }
      // Chat model selection (config/model.json): trim + length, then the id must be
      // in the catalog — never silently fall back to the default (the user picked
      // something; pretending would hide a stale frontend/deploy).
      const requestedModel = typeof body.model === "string" ? body.model.trim() : "";
      if (requestedModel.length > CHAT_MODEL_ID_MAX_CHARS) {
        return reply.status(400).send({ detail: `model 过长（上限 ${CHAT_MODEL_ID_MAX_CHARS} 字符）` });
      }
      const selectedModel = requestedModel || chatModels.default;
      const selectedEntry = chatModels.models.find((entry) => entry.id === selectedModel);
      if (requestedModel && !selectedEntry) {
        return reply.status(400).send({
          detail: `不支持的聊天模型「${requestedModel}」（可选：${chatModels.models.map((entry) => entry.id).join(" / ")}）`,
        });
      }
      if (images.length > 0) {
        // Catalog knowledge wins: an explicit vision:false is a product fact.
        if (selectedEntry?.vision === false) {
          return reply.status(400).send({
            detail: `所选模型 ${selectedModel} 不支持图片（vision=false），请切换支持图片的模型后再发送图片。`,
          });
        }
        // Capability still unknown for this id → the registry gates it (unchanged policy).
        if (isVisionBlocked(deps.capabilities.get(selectedModel))) {
          return reply.status(400).send({
            detail: `当前模型 ${selectedModel} 不支持视觉，无法识别图片。请切换支持视觉的模型（如 z-ai/glm-5.3-flash、qwen-vl 系列）后再发送图片。`,
          });
        }
      }

      // Board chat params: BoardChatPanel attaches the board uuid + node label it was
      // asked from. Both are USER INPUT — parsed/truncated here (64 / 200 chars, control
      // chars stripped) and rendered downstream into a controlled systemPrompt section;
      // they never reach tool arguments. Absent/invalid → the turn proceeds unchanged.
      const board = parseBoardContext(body);
      const academic = parseAcademicContext(body);
      // Continuous composer effort (0–100); legacy labels are normalized here so
      // the agent layer only ever sees a number. Invalid values are dropped.
      const reasoningEffort = normalizeReasoningEffort(body.reasoning_effort);

      // ---- Retrieval scope: resolved BEFORE the SSE stream opens, so a scope failure
      // is a clean 4xx/503 instead of a half-open stream. The video vector collection is
      // shared across tenants, so a turn without a server-derived bvid scope is
      // fail-closed: vector_search refuses instead of scanning every user's data.
      // Clients only contribute cloud-file scope (uploadUuids); bvids are NEVER taken
      // from the request body — they are always derived from this uid's favorites.
      const uid = getRequestContext()?.uid;
      const requestedUploadUuids = Array.isArray(body.scope?.uploadUuids)
        ? body.scope.uploadUuids.filter((u): u is string => typeof u === "string" && u.trim().length > 0).slice(0, 100)
        : [];
      const scope: SearchScope = requestedUploadUuids.length > 0 ? { uploadUuids: requestedUploadUuids } : {};
      // numeric strings are accepted too (older clients / query-string builders); invalid
      // entries are dropped rather than silently widening the scope
      const folderIds = Array.isArray(body.folder_ids)
        ? body.folder_ids
            .map((id) => Number(id))
            .filter((id) => Number.isInteger(id) && id > 0)
            .slice(0, 200)
        : [];
      if (folderIds.length > 0) {
        // explicit folder scope must resolve — otherwise reject, never fall back to unscoped
        if (uid === undefined) {
          return reply.status(401).send({ detail: "缺少用户身份（X-Uid），无法解析收藏夹检索范围" });
        }
        if (!deps.resolveFolderScope) {
          return reply.status(503).send({ detail: "检索范围解析服务不可用，暂时无法按收藏夹限定范围检索" });
        }
        let bvids: string[] | undefined;
        try {
          bvids = await deps.resolveFolderScope(uid, folderIds);
        } catch (err) {
          log.warn(`[HTTP] folder scope resolution failed (fail-closed): ${err instanceof Error ? err.message : err}`);
          return reply.status(503).send({ detail: "检索范围解析失败（知识图谱服务不可用），请稍后重试" });
        }
        if (!bvids || bvids.length === 0) {
          return reply.status(422).send({ detail: "所选收藏夹内没有已同步的视频，无法执行限定范围检索" });
        }
        scope.bvids = bvids;
      } else if (uid !== undefined && deps.resolveFolderScope) {
        // default scope = this caller's own synced favorites (app-kg: empty folder list
        // means all of the user's folders). A resolution failure logs and leaves the turn
        // scope-less ON PURPOSE — the tool layer then refuses (fail-closed) instead of
        // widening the search to the whole collection.
        try {
          const bvids = await deps.resolveFolderScope(uid, []);
          if (bvids && bvids.length > 0) scope.bvids = bvids;
          else log.info("[HTTP] default scope empty — video retrieval disabled this turn (fail-closed)");
        } catch (err) {
          log.warn(
            `[HTTP] default scope resolution failed — video retrieval disabled this turn (fail-closed): ${err instanceof Error ? err.message : err}`,
          );
        }
      } else if (uid !== undefined) {
        log.warn("[HTTP] resolveFolderScope not wired — video retrieval disabled for this turn (fail-closed)");
      }

      // Declare takeover of the raw response (SSE writes directly to reply.raw, Fastify no longer intervenes)
      reply.hijack();
      reply.raw.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });

      const heartbeat = setInterval(() => {
        reply.raw.write(HEARTBEAT);
      }, HEARTBEAT_INTERVAL_MS);

      // Note: must listen for close on the response (reply.raw), not on the request —
      // in Node 16+, IncomingMessage's close fires as soon as the request body is fully read, which would cut the stream off prematurely
      let closed = false;
      // Long-running tools (plan_and_run) can emit live SSE frames through the
      // request context; the normal agent stream keeps using the for-await loop.
      const requestCtx = getRequestContext();
      if (requestCtx) {
        requestCtx.emit = (frame) => {
          if (!closed) reply.raw.write("data: " + JSON.stringify(frame) + "\n\n");
        };
      }
      // Client gone → abort the whole turn: streamText stops, in-flight tools
      // receive the signal, and ChatService finalizes the assistant message.
      const cancel = new AbortController();
      reply.raw.on("close", () => {
        closed = true;
        cancel.abort();
      });

      try {
        for await (const frame of deps.chat.askStream({
          query,
          sessionId: body.chat_session_id ?? body.session_id,
          uid,
          // hashed IP → chat_anon daily bucket (anonymous metering)
          clientKey: hashClientKey(req.ip ?? ""),
          agentName: body.agent_name,
          scope,
          images: images.length > 0 ? images : undefined,
          skillIds: Array.isArray(body.skill_ids) ? body.skill_ids.filter((s) => typeof s === 'string') : undefined,
          model: typeof body.coding_plan_model === "string" && body.coding_plan_model.trim()
            ? body.coding_plan_model.trim().slice(0, 200)
            : undefined,
          ...(requestedModel ? { chatModel: requestedModel } : {}),
          ...(typeof body.regenerate_from_msg_id === "string" && body.regenerate_from_msg_id.trim()
            ? { regenerateFromMsgId: body.regenerate_from_msg_id.trim().slice(0, 100) }
            : {}),
          ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
          ...(board ? { board } : {}),
          ...(academic ? { academicProjectId: academic.projectId } : {}),
          signal: cancel.signal,
        })) {
          if (closed) break;
          reply.raw.write(`data: ${JSON.stringify(frame)}\n\n`);
        }
      } catch (err) {
        const requestId = (req as unknown as { requestId?: string }).requestId ?? "-";
        // Structured error record: the serializer keeps type/message/stack under
        // `err`; the URL is sanitized so share tokens / presigned queries never
        // reach the log file, and request_id comes from the request-context mixin.
        log.error({ err }, `[HTTP] stream failed url=${sanitizeUrl(req.url)}`);
        if (!closed) {
          // same sanitization as the JSON error handler: unknown errors → generic detail
          const { body } = toErrorPayload(err, requestId);
          reply.raw.write(`data: ${JSON.stringify({ type: "error", message: body.detail, code: body.code })}\n\n`);
          reply.raw.write(`data: ${JSON.stringify({ type: "done" })}\n\n`);
        }
      } finally {
        clearInterval(heartbeat);
        if (!reply.raw.writableEnded) {
          reply.raw.end();
        }
      }
    },
      );
    }

  // ---- Vector search (POST /chat/search): tenant-scoped by construction. The video
  // collection is shared across users, so the query scope is derived from THIS uid's
  // favorites via app-kg; a missing/empty scope is an explicit 4xx (fail-closed) and
  // never a whole-collection scan. Per-bvid dedup + preview cap are unchanged.
  app.post("/chat/search", async (req: FastifyRequest, reply: FastifyReply) => {
    const uid = getRequestContext()?.uid;
    // uid 已迁移为字符串（server.ts onRequest 钩子），只判存在性
    if (uid === undefined) {
      return reply.status(401).send({ detail: "缺少用户身份（X-Uid）" });
    }
    if (!deps.rag) {
      return reply.status(503).send({ detail: "检索服务不可用" });
    }
    const body = (req.body ?? {}) as { query?: string; k?: number };
    const query = (body.query ?? "").trim();
    if (!query) {
      return reply.status(400).send({ detail: "查询不能为空" });
    }
    if (!deps.resolveFolderScope) {
      // No scope resolver → the only possible query would be the shared collection. Refuse.
      return reply.status(400).send({ detail: "检索范围解析不可用（app-kg 作用域解析未配置），已拒绝全库检索" });
    }
    let bvids: string[];
    try {
      bvids = await deps.resolveFolderScope(uid, []);
    } catch (err) {
      log.warn(`[HTTP] chat search scope resolution failed (fail-closed): ${err instanceof Error ? err.message : err}`);
      return reply.status(503).send({ detail: "检索范围解析失败（知识图谱服务不可用），请稍后重试" });
    }
    if (bvids.length === 0) {
      return reply.status(422).send({ detail: "当前账号没有已同步的收藏视频，无法检索；请先同步收藏夹后重试" });
    }
    const k = Math.min(Math.max(Number(body.k ?? 5) || 5, 1), 100);
    try {
      const docs = await deps.rag.search(query, k, { bvids, uid });
      const results: Array<{ bvid: string; title: string; url: string; content_preview: string }> = [];
      const seen = new Set<string>();
      for (const doc of docs) {
        const bvid = String(doc.metadata.bvid ?? "");
        if (!bvid || seen.has(bvid)) continue;
        seen.add(bvid);
        const preview = doc.text.length > 200 ? `${doc.text.slice(0, 200)}...` : doc.text;
        results.push({
          bvid,
          title: String(doc.metadata.title ?? ""),
          url: String(doc.metadata.url ?? ""),
          content_preview: preview,
        });
      }
      return { results };
    } catch (err) {
      if (err instanceof RagScopeRequiredError) {
        return reply.status(422).send({ detail: err.message });
      }
      log.error(`[HTTP] chat search failed: ${err instanceof Error ? err.message : err}`);
      return reply.status(500).send({ detail: "搜索失败，请稍后重试" });
    }
  });
}
