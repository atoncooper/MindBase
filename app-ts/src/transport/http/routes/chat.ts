import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { ChatAccessError, type ChatService } from "../../../services/chat.js";
import type { ChatTurnManager } from "../../../services/chat-turn-manager.js";
import { streamChatTurn } from "../turn-stream.js";
import type { RAGService } from "../../../rag/service.js";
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
 * Reject reading/writing a chat session that belongs to another user. Returns
 * false after sending the 404 response; throws unexpected errors.
 */
async function enforceSessionAccess(
  reply: FastifyReply,
  chat: ChatService,
  sessionId: string,
  uid: string,
): Promise<boolean> {
  try {
    await chat.assertSessionAccess(sessionId, uid, { requireExisting: true });
    return true;
  } catch (err) {
    if (err instanceof ChatAccessError) {
      reply.status(err.status).send({ detail: err.message });
      return false;
    }
    throw err;
  }
}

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

    /** RAG search for POST /chat/search; absent = route returns 503 */
    rag?: Pick<RAGService, "search">;
    /** Chat model catalog (config/model.json); absent = loaded from the default file once */
    chatModels?: ChatModelCatalog;
    /** Durable turn runner; absent = legacy inline streaming (tests/older deployments) */
    turns?: ChatTurnManager;
  },
): void {
  // User-selectable chat models (config/model.json). Loaded once per app instance
  // when the composition root does not inject it (tests); GET /chat/models serves
  // it and every ask turn validates the requested id against it.
  const chatModels = deps.chatModels ?? loadChatModels(config.llm.model);

  // ---- Session documents: upload / list / delete (strictly scoped to the session) ----
  app.post("/chat/documents", async (req: FastifyRequest, reply: FastifyReply) => {
    const uid = getRequestContext()?.uid;
    if (!uid) {
      return reply.status(401).send({ detail: "缺少用户身份（X-Uid）" });
    }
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
    if (!(await enforceSessionAccess(reply, deps.chat, sessionId, uid))) return;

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
    const uid = getRequestContext()?.uid;
    if (!uid) {
      return reply.status(401).send({ detail: "缺少用户身份（X-Uid）" });
    }
    const query = (req.query ?? {}) as { session_id?: string };
    const sessionId = query.session_id?.trim();
    if (!sessionId) {
      return reply.status(400).send({ detail: "缺少 session_id" });
    }
    if (!(await enforceSessionAccess(reply, deps.chat, sessionId, uid))) return;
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
    const uid = getRequestContext()?.uid;
    if (!uid) {
      return reply.status(401).send({ detail: "缺少用户身份（X-Uid）" });
    }
    const query = (req.query ?? {}) as { session_id?: string; id?: string };
    const sessionId = query.session_id?.trim();
    const id = query.id?.trim();
    if (!sessionId || !id) {
      return reply.status(400).send({ detail: "缺少 session_id 或 id" });
    }
    if (!(await enforceSessionAccess(reply, deps.chat, sessionId, uid))) return;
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
        /** cloud-file scope (upload_uuid list); the tenant scope is always the X-Uid */
        scope?: SearchScope;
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

      // ---- Retrieval scope: cloud-drive files only. Identity (X-Uid) is the tenant
      // scope and is injected by the gateway; clients may additionally narrow the turn
      // to specific upload_uuids (e.g. a file-scoped chat). An empty scope is legitimate
      // (non-retrieval conversation) — vector_search then searches the caller's own
      // cloud drive, and refuses entirely when the identity is missing (fail-closed).
      const uid = getRequestContext()?.uid;
      // The gateway's forward-auth is intentionally lenient (public routes share
      // it), so the chat surface must enforce identity itself: an anonymous turn
      // would otherwise consume LLM quota and run tools with no tenant context.
      if (uid === undefined) {
        return reply.status(401).send({ detail: "缺少用户身份（X-Uid）" });
      }
      const requestedUploadUuids = Array.isArray(body.scope?.uploadUuids)
        ? body.scope.uploadUuids.filter((u): u is string => typeof u === "string" && u.trim().length > 0).slice(0, 100)
        : [];
      // `inherit: false` with no upload_uuids is the explicit "search all cloud files"
      // choice; omitting it keeps automatic inheritance from the previous answer.
      const scope: SearchScope = {
        ...(requestedUploadUuids.length > 0 ? { uploadUuids: requestedUploadUuids } : {}),
        ...(body.scope?.inherit === false ? { inherit: false } : {}),
      };
      const requestedSessionId = body.chat_session_id ?? body.session_id;
      const regenerateFromMsgId =
        typeof body.regenerate_from_msg_id === "string" && body.regenerate_from_msg_id.trim()
          ? body.regenerate_from_msg_id.trim().slice(0, 100)
          : undefined;
      if (regenerateFromMsgId && !requestedSessionId) {
        return reply.status(400).send({ detail: "重新生成需要提供会话 ID" });
      }
      // Ownership (and regenerate-anchor) validation before any durable/persistent
      // side effect; foreign sessions answer 404 like nonexistent ones.
      if (requestedSessionId) {
        try {
          await deps.chat.assertTurnAccess(requestedSessionId, uid, regenerateFromMsgId);
        } catch (err) {
          if (err instanceof ChatAccessError) return reply.status(err.status).send({ detail: err.message });
          throw err;
        }
      }

      // Durable turn path (default in production): the run is detached from this
      // HTTP request, so disconnects/refreshes no longer cancel generation and a
      // client can re-attach via GET /chat/turns/:id/stream?after=<seq>.
      if (deps.turns) {
        const sessionId = requestedSessionId ?? randomUUID();
        let turn;
        try {
          turn = await deps.turns.start({
            query,
            sessionId,
            uid,
            clientKey: hashClientKey(req.ip ?? ""),
            agentName: body.agent_name,
            scope,
            ...(images.length > 0 ? { images } : {}),
            ...(Array.isArray(body.skill_ids) && body.skill_ids.some((s) => typeof s === "string")
              ? { skillIds: body.skill_ids.filter((s): s is string => typeof s === "string") }
              : {}),
            ...(typeof body.coding_plan_model === "string" && body.coding_plan_model.trim()
              ? { model: body.coding_plan_model.trim().slice(0, 200) }
              : {}),
            ...(requestedModel ? { chatModel: requestedModel } : {}),
            ...(regenerateFromMsgId ? { regenerateFromMsgId } : {}),
            ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
            ...(board ? { board } : {}),
            ...(academic ? { academicProjectId: academic.projectId } : {}),
            requestId: (req as unknown as { requestId?: string }).requestId,
          });
        } catch (err) {
          if (err instanceof ChatAccessError) return reply.status(err.status).send({ detail: err.message });
          throw err;
        }
        await streamChatTurn(deps.turns, turn.id, uid, 0, reply);
        return;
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
          sessionId: requestedSessionId,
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
          ...(regenerateFromMsgId ? { regenerateFromMsgId } : {}),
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

  // ---- Vector search (POST /chat/search): semantic search over the CALLER's cloud
  // documents (uid is injected by the gateway). Results are deduped per document and
  // the preview is capped; there is no cross-user corpus to fall back to.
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
    const k = Math.min(Math.max(Number(body.k ?? 5) || 5, 1), 100);
    try {
      const outcome = await deps.rag.search(query, k, { uid });
      // Degraded retrieval must not look like "no matching documents".
      if (outcome.degraded) {
        return reply.status(503).send({ detail: "检索服务暂不可用，请稍后重试" });
      }
      const previewChars = Math.max(1, Math.trunc(config.search.previewChars));
      const results: Array<{ upload_uuid: string; title: string; content_preview: string }> = [];
      const seen = new Set<string>();
      for (const doc of outcome.documents) {
        const uploadUuid = String(doc.metadata.uploadUuid ?? "");
        if (!uploadUuid || seen.has(uploadUuid)) continue;
        seen.add(uploadUuid);
        const preview =
          doc.text.length > previewChars ? `${doc.text.slice(0, previewChars)}...` : doc.text;
        results.push({
          upload_uuid: uploadUuid,
          title: String(doc.metadata.title ?? ""),
          content_preview: preview,
        });
      }
      return { results };
    } catch (err) {
      log.error(`[HTTP] chat search failed: ${err instanceof Error ? err.message : err}`);
      return reply.status(500).send({ detail: "搜索失败，请稍后重试" });
    }
  });
}
