import { readFileSync } from "node:fs";
import Fastify, { type FastifyReply, type FastifyRequest, type FastifyError } from "fastify";
import cors from "@fastify/cors";
import multipart from "@fastify/multipart";
import type { ChatService } from "../../services/chat.js";
import type { ChatTurnManager } from "../../services/chat-turn-manager.js";
import type { ChatTurnNotificationRepository } from "../../repository/chat-turns.js";
import type { AgentHarness } from "../../harness/app.js";
import type { RAGService } from "../../rag/service.js";
import type { SessionDocumentRepository } from "../../repository/session-docs.js";
import type { ModelCapabilityRegistry } from "../../llm/model-capabilities.js";
import type { ChatModelCatalog } from "../../config/chat-models.js";
import type { ChatSessionRepository, MessageRepository } from "../../repository/persistence.js";
import { registerChatSessionRoutes } from "././routes/chat-sessions.js";
import type { OcrClient } from "../../doc-parser/ocr.js";
import { createLogger, sanitizeUrl } from "../../logger.js";
import { runWithRequestContext, getRequestContext, newRequestId } from "../../context/request-context.js";
import { SlidingWindowLimiter } from "././middleware/rate-limit.js";
import { toErrorPayload } from "././errors.js";
import { config } from "../../config/index.js";
import { MAX_UPLOAD_BYTES } from "././routes/shared.js";
import { registerSystemRoutes } from "././routes/system.js";
import { registerQuotaRoutes } from "././routes/quota.js";
import { registerAiUsageRoutes } from "././routes/ai-usage.js";
import type { QuotaService } from "../../services/quota.js";
import type { UsageLedgerRepository } from "../../repository/usage-ledger.js";
import type { UsageReconciliationJob } from "../../services/usage-reconciliation.js";
import { registerChatRoutes } from "././routes/chat.js";
import { registerChatTurnRoutes } from "././routes/chat-turns.js";
import { registerPlanRoutes } from "././routes/plans.js";
import type { PlanRunner, PlanRuntimeStats } from "../../agent/dag/runner.js";
import type { PlanRunEngine } from "../../agent/dag/state.js";
import { registerOpenAiCompat } from "././routes/openai.js";

import { registerBoardRoutes } from "././routes/board.js";
import { registerSessionSummaryRoutes } from "././routes/session-summary.js";
import { registerQuizRoutes } from "././routes/quiz.js";

import { registerSkillsRoutes } from "././routes/skills.js";
import { registerAcademicRoutes } from "././routes/academic.js";
import { registerAcademicReviewRoutes } from "././routes/academic-review.js";
import { registerResearchCollabRoutes } from "././routes/research-collab.js";
import { registerAcademicLibraryRoutes } from "././routes/academic-library.js";
import { registerAcademicWritingRoutes } from "././routes/academic-writing.js";
import { registerAcademicAdviceRoutes } from "././routes/academic-advice.js";
import { registerAcademicAiRoutes } from "././routes/academic-ai.js";
import type { AcademicAiRouteDeps } from "././routes/academic-ai.js";
import type { AcademicReviewRouteDeps } from "././routes/academic-review.js";
import type { ResearchCollabRouteDeps } from "././routes/research-collab.js";
import type { AcademicLibraryRouteDeps } from "././routes/academic-library.js";
import type { AcademicWritingRouteDeps } from "././routes/academic-writing.js";
import type { AcademicAdviceRouteDeps } from "././routes/academic-advice.js";
import { registerNotificationRoutes } from "././routes/notifications.js";
import { registerAutopilotRoutes } from "././routes/autopilot.js";
import { registerResearchRoutes } from "././routes/research.js";
import { registerSandboxRoutes } from "././routes/sandbox.js";
import { registerOfficeDocumentRoutes } from "././routes/office-document.js";
import type { OfficeDocumentService } from "../../services/office-review.js";
import { registerAiTaskRoutes } from "././routes/ai-tasks.js";
import { registerUserMcpRoutes } from "././routes/user-mcp.js";
import { registerInternalRagRoutes, type InternalRagRouteDeps } from "././routes/internal-rag.js";
import type { UserMcpBridge } from "../../mcp/user-connections.js";
import type { ResearchRouteDeps } from "././routes/research.js";
import type { SandboxRouteDeps } from "././routes/sandbox.js";
import type { SkillManager, SkillStoreClient } from "../../skills/manager.js";

import type { BoardCompletionService } from "../../services/board-completion.js";
import type { SessionSummaryService } from "../../services/session-summary.js";
import type { QuizGenerationService } from "../../services/quiz-generation.js";
import type { QuizGradingService } from "../../services/quiz-grading.js";

/**
 * HTTP assembly ONLY: Fastify instance, global middleware (request-id/ALS,
 * access log, error mapping, 404), and per-domain route registration.
 *
 * Routes live in `routes/` — one module per domain (the equivalent of Java's
 * controller layer), each receiving its dependencies explicitly. This file
 * gains no lines when a domain adds endpoints; a new domain = one new module
 * + one registration line here.
 */

const log = createLogger("HTTP");

/**
 * Internal TLS (stage 2): when config.server.tls.enabled, Fastify serves HTTPS on
 * the usual port using the mounted leaf certificate (compose mounts
 * secrets/certs/app-ts → /app/certs:ro). Files are read once at assembly time; an
 * unreadable cert/key fails the boot loudly instead of silently downgrading to
 * plaintext. Disabled (default) keeps plain HTTP for local/offline development.
 */
function loadTlsOptions(): { key: Buffer; cert: Buffer } | undefined {
  const tls = config.server.tls;
  if (!tls?.enabled) return undefined;
  try {
    return { key: readFileSync(tls.key), cert: readFileSync(tls.cert) };
  } catch (err) {
    throw new Error(
      `[HTTP] TLS enabled but certificate files are unreadable (cert=${tls.cert}, key=${tls.key}): ${(err as Error).message}`,
    );
  }
}

export interface BuildServerOptions {
  chat: ChatService;
  harness: AgentHarness;
  rag: RAGService;
  sessionDocs: SessionDocumentRepository;
  capabilities: ModelCapabilityRegistry;
  /** chat model catalog (config/model.json); absent = routes load the default file */
  chatModels?: ChatModelCatalog;
  ocr: OcrClient;
  /** chat session/message stores (exposed as /chat/sessions + /chat/history REST);
   * optional — tests that don't exercise the session routes may omit it */
  chatStores?: { sessions: ChatSessionRepository; messages: MessageRepository };
  /** derived-state invalidator used when history is cleared/truncated/deleted */
  history?: import("../../services/derived-context.js").ChatHistoryInvalidator;
  /** durable chat image storage (MinIO); absent → history returns legacy inline data URLs */
  chatImages?: import("../../repository/chat-images.js").ChatImageStorage;
  /** durable turn runner (resume / background / notifications); absent = inline SSE */
  chatTurns?: ChatTurnManager;
  /** in-app completion notifications store; absent = notification routes return empty */
  chatTurnNotifications?: ChatTurnNotificationRepository | null;
  /** member quota gate; absent → /quota/summary not registered */
  quota?: QuotaService;
  /** usage ledger; null still registers /internal/ai-usage (204 sink) */
  ledger?: UsageLedgerRepository | null;
  /** 双账本对账 job（snapshot 进 /agent/runtime）；absent = 无对账段 */
  recon?: UsageReconciliationJob | null;
  /** Office document service (structured Word preview); absent = /chat/office/document returns 503 */
  officeDocuments?: OfficeDocumentService;
  /** board AI completion (POST /chat/board/complete); absent = route not registered */
  boardCompletion?: BoardCompletionService;
  /** session summary (POST/GET /chat/sessions/:id/summary); absent = routes not registered */
  summaries?: SessionSummaryService;
  /** quiz AI generation (POST /quiz/generate-from-summary); absent = route not registered */
  quizGen?: QuizGenerationService;
  /** quiz grading (POST /quiz/submit); absent = route not registered */
  quizGrade?: QuizGradingService;
  /** skills subsystem; absent = routes not registered */
  skills?: { manager: SkillManager; store: SkillStoreClient };
  /** academic workspace; absent = /academic/* not registered */
  academic?: import("../../services/research/academic.js").AcademicService;
  /** research review surface (multi-source search/saved searches/screening/
   * PRISMA/narrative review/library export/LLM autopilot); absent = not registered */
  academicReview?: AcademicReviewRouteDeps;
  /** collaboration surface (members/comments/shares + public snapshot); absent = not registered */
  researchCollab?: ResearchCollabRouteDeps;
  /** global literature library (cross-project aggregation + import/export/copy);
   * absent = /academic/library/* not registered */
  academicLibrary?: AcademicLibraryRouteDeps;
  /** writing/delivery surface (citation render/figures/compliance/review simulation/
   * language check/PDF export); absent = not registered */
  academicWriting?: AcademicWritingRouteDeps;
  /** AI-generated per-stage advice (read-only stage-advice card); absent = route not registered */
  academicAdvice?: AcademicAdviceRouteDeps;
  /** read-only Research Copilot suggestions (search strategy/summary/screening/review/
   * citations); absent = /academic/**\/ai/* not registered */
  academicAi?: AcademicAiRouteDeps;
  /** Word import/export (app-ts/src/services/research/manuscript-docx.ts); absent = those routes are not registered */
  manuscriptDocx?: import("../../services/research/manuscript-docx.js").ManuscriptDocxService;
  approvals?: import("../../services/research/research-approval.js").ResearchApprovalService;
  /** stage gates + controlled autoMode; absent = gates endpoints return 503 */
  gates?: import("../../services/research/research-stage-gates.js").ResearchStageGateService;
  /** deterministic next-action advisor; absent = /next-actions 503 */
  advisor?: import("../../services/research/research-advisor.js").ResearchAdvisorService;
  /** in-app notification center; absent = /academic/notifications not registered */
  notifications?: import("../../services/research/notifications.js").ResearchNotificationService;
  /** submission package builder; absent = /academic/documents/:id/package 503 */
  submissionPackage?: import("../../services/research/submission-package.js").SubmissionPackageService;
  /** project autopilot service; absent = autopilot routes not registered */
  autopilot?: import("../../services/research/autopilot.js").ResearchAutopilotService;
  /** user scheduled AI tasks; absent = /ai-tasks/* not registered */
  aiTasks?: import("./routes/ai-tasks.js").AiTaskRouteDeps;
  /** in-process research counters for /agent/runtime */
  researchMetrics?: import("../../services/research/metrics.js").ResearchMetrics;
  /** document version snapshots (diff/restore); absent = version routes 503 */
  versions?: import("../../services/research/document-versions.js").DocumentVersionService;
  /** reviewer response letter service; absent = review-response route 503 */
  reviewResponse?: import("../../services/research/review-response.js").ReviewResponseService;
  /**
   * research workbench REST extension (experiments/evidence/validation/analysis/
   * workspace; app-ts/README.md). Needs `academic` for project
   * ownership/title; absent = those routes are not registered.
   */
  research?: Omit<ResearchRouteDeps, "academic">;
  /** sandbox panel proxy (config.sandbox); absent = /chat/sandbox/* not registered */
  sandbox?: SandboxRouteDeps;
  /** durable plan runs; absent = /chat/plans/* not registered */
  plans?: { engine: PlanRunEngine; runner: PlanRunner };
  /** process-local plan metrics; absent = /agent/runtime omits the plans block */
  planMetrics?: () => PlanRuntimeStats;
  /** per-user MCP discovery (connections live in app-user); absent = /mcp/servers/:id/discover not registered */
  userMcp?: UserMcpBridge;
  /**
   * internal M2M RAG face served to app-cloud (ingest/delete/search), guarded by
   * a shared apikey; absent = /internal/rag/* not registered.
   */
  internalRag?: InternalRagRouteDeps;
}

export async function buildServer(opts: BuildServerOptions) {
  const tls = loadTlsOptions();
  const app = Fastify({
    logger: false, // Access logs are emitted uniformly by the hook below (with requestId/duration); disable Fastify's built-in duplicate
    // multimodal chat payloads carry base64 images inside JSON — 4×2MB + envelope
    bodyLimit: 16 * 1024 * 1024, // Access logs are emitted uniformly by the hook below (with requestId/duration); disable Fastify's built-in duplicate
    // internal TLS (stage 2): enabled → HTTPS on the same port, else plain HTTP
    ...(tls ? { https: tls } : {}),
  });
  await app.register(cors, { origin: true, exposedHeaders: ["X-Turn-Id", "X-Request-Id", "X-Trace-Id"] });
  await app.register(multipart, { limits: { fileSize: MAX_UPLOAD_BYTES } });

  // ---- Middleware: requestId + request context + security response headers ----
  app.addHook("onRequest", (req: FastifyRequest, reply: FastifyReply, done: () => void) => {
    const requestId = (req.headers["x-request-id"] as string) || newRequestId();
    const uidHeader = req.headers["x-uid"];
    // uid 保持字符串：int64 超过 Number.MAX_SAFE_INTEGER，Number() 会丢精度
    const uid = typeof uidHeader === "string" && /^\d+$/.test(uidHeader) ? uidHeader : undefined;

    // Attached to the request object: used by the access log (no ALS dependency)
    (req as unknown as { requestId: string; startedAt: number }).requestId = requestId;
    (req as unknown as { startedAt: number }).startedAt = Date.now();
    reply.header("x-request-id", requestId);
    reply.header("x-content-type-options", "nosniff");
    reply.header("x-frame-options", "DENY");
    reply.header("referrer-policy", "no-referrer");

    // ALS: lets deep agent/tools code get requestId/uid (done is called within the run scope,
    // so the async chains of later hooks and handlers inherit this context)
    runWithRequestContext({ requestId, uid, startedAt: Date.now() }, done);
  });

  // ---- Middleware: unified structured access log ----
  // One JSON record per request: sanitized URL only (no query secrets, no bodies,
  // no credentials); 5xx → error with the error object, 4xx → warn, slow → warn.
  app.addHook("onResponse", (req: FastifyRequest, reply: FastifyReply, done: () => void) => {
    if (!config.log.accessLog.enabled) {
      done();
      return;
    }
    const meta = req as unknown as { requestId?: string; startedAt?: number; logError?: unknown };
    const durationMs = meta.startedAt ? Date.now() - meta.startedAt : -1;
    const userAgent = req.headers["user-agent"];
    const rawContentLength = reply.getHeader("content-length");
    const contentLength =
      typeof rawContentLength === "number"
        ? rawContentLength
        : typeof rawContentLength === "string" && rawContentLength !== "" && Number.isFinite(Number(rawContentLength))
          ? Number(rawContentLength)
          : undefined;
    const slow = durationMs > config.log.accessLog.slowRequestMs;

    const fields: Record<string, unknown> = {
      method: req.method,
      path: sanitizeUrl(req.url),
      route: req.routeOptions?.url,
      status: reply.statusCode,
      duration_ms: durationMs,
      request_id: meta.requestId,
      uid: getRequestContext()?.uid,
      ip: req.ip,
      user_agent: typeof userAgent === "string" ? userAgent.slice(0, 120) : undefined,
      content_length: contentLength,
    };
    if (slow) fields.slow_request = true;
    // 5xx: attach the Error so the record carries type/message/stack (serializer).
    if (reply.statusCode >= 500 && meta.logError !== undefined) fields.err = meta.logError;
    const record = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined));

    if (reply.statusCode >= 500) {
      log.error(record, "[HTTP] request completed");
    } else if (reply.statusCode >= 400) {
      log.warn(record, "[HTTP] request completed");
    } else {
      log.info(record, "[HTTP] request completed");
      // Extra warning for slow-but-successful requests (already warn/error otherwise).
      if (slow) log.warn(record, "[HTTP] slow request");
    }
    done();
  });

  // ---- Middleware: global error handler (single mapping via toErrorPayload; 5xx sanitized + error_id) ----
  // Structured record with the Error object (type/message/stack) — never a stringified stack
  // in the message. The x-request-id response header is set once in onRequest above.
  app.setErrorHandler((err: FastifyError, req, reply) => {
    const requestId = (req as unknown as { requestId?: string }).requestId ?? "-";
    const { status, body } = toErrorPayload(err, requestId);
    // Store the Error for the onResponse access-log record.
    (req as unknown as { logError?: unknown }).logError = err;

    const fields: Record<string, unknown> = {
      method: req.method,
      path: sanitizeUrl(req.url),
      route: req.routeOptions?.url,
      status,
      request_id: requestId,
      uid: getRequestContext()?.uid,
    };
    const record = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined));
    if (status >= 500) {
      log.error({ ...record, err }, "[HTTP] unhandled error");
    } else {
      log.warn({ ...record, detail: body.detail }, "[HTTP] request rejected");
    }
    void reply.status(status).send(body);
  });

  app.setNotFoundHandler((req, reply) => {
    reply.status(404).send({ detail: `路径不存在: ${req.method} ${req.url}`, code: "not_found" });
  });

  // ---- Route modules (one per domain; shared chat rate-limit budget) ----
  const limiter = new SlidingWindowLimiter({ windowMs: config.rateLimit.windowMs, max: config.rateLimit.max });

  registerSystemRoutes(app, { rag: opts.rag, harness: opts.harness, capabilities: opts.capabilities, quota: opts.quota, recon: opts.recon ?? null, plan: opts.planMetrics });
  // gateway usage-logger sink (always registered — 204 when the ledger is down)
  registerAiUsageRoutes(app, { ledger: opts.ledger ?? null });
  // internal M2M RAG face (app-cloud → app-ts): registered when the composition
  // root assembled the ingestion service. The route fail-closes on a missing
  // apikey (503) and rejects a wrong one (401).
  if (opts.internalRag) registerInternalRagRoutes(app, opts.internalRag);
  if (opts.userMcp) registerUserMcpRoutes(app, { service: opts.userMcp });
  if (opts.quota) {
    registerQuotaRoutes(app, { quota: opts.quota, ledger: opts.ledger ?? null });
  }
  registerChatRoutes(app, { chat: opts.chat, sessionDocs: opts.sessionDocs, chatImages: opts.chatImages, ocr: opts.ocr, limiter, capabilities: opts.capabilities, rag: opts.rag, chatModels: opts.chatModels, turns: opts.chatTurns });
  if (opts.chatTurns) {
    registerChatTurnRoutes(app, { turns: opts.chatTurns, notifications: opts.chatTurnNotifications ?? null });
  }
  if (opts.plans) registerPlanRoutes(app, opts.plans);
  if (opts.skills) {
    registerSkillsRoutes(app, opts.skills);
  }
  if (opts.chatStores) {
    registerChatSessionRoutes(app, {
      sessions: opts.chatStores.sessions,
      messages: opts.chatStores.messages,
      chatImages: opts.chatImages,
      sessionDocs: opts.sessionDocs,
      history: opts.history,
    });
  }
  if (opts.academic) {
    registerAcademicRoutes(app, {
      academic: opts.academic,
      approvals: opts.approvals,
      manuscriptDocx: opts.manuscriptDocx,
      // export/submission integrity gate shares the research validation service.
      validation: opts.research?.validation,
      gates: opts.gates,
      advisor: opts.advisor,
      notifications: opts.notifications,
      submissionPackage: opts.submissionPackage,
      versions: opts.versions,
      reviewResponse: opts.reviewResponse,
      quota: opts.quota,
      metrics: opts.researchMetrics,
    });
    if (opts.research)
      registerResearchRoutes(app, {
        ...opts.research,
        academic: opts.academic,
        quota: opts.quota,
        metrics: opts.researchMetrics,
      });
    // Research review layer: literature/screening/narrative/autopilot-LLM
    // review endpoints and the collaboration surface. Registered only when the
    // composition root assembled the services (academic on, config switches).
    if (opts.academicReview) registerAcademicReviewRoutes(app, opts.academicReview);
    if (opts.researchCollab) registerResearchCollabRoutes(app, opts.researchCollab);
    if (opts.academicLibrary) registerAcademicLibraryRoutes(app, opts.academicLibrary);
    if (opts.academicWriting) registerAcademicWritingRoutes(app, opts.academicWriting);
    if (opts.academicAdvice) registerAcademicAdviceRoutes(app, opts.academicAdvice);
    // Research Copilot: read-only AI suggestions; the service
    // answers 503 itself when the AI gateway is not configured.
    if (opts.academicAi) registerAcademicAiRoutes(app, opts.academicAi);
    if (opts.notifications) registerNotificationRoutes(app, { notifications: opts.notifications });
    if (opts.aiTasks) registerAiTaskRoutes(app, opts.aiTasks);
    if (opts.autopilot)
      registerAutopilotRoutes(app, {
        autopilot: opts.autopilot,
        metrics: opts.researchMetrics,
      });
  }
  // Office document preview for the cloud UI: registered whenever the service was
  // assembled (the service itself reports a clean degradation when rendering is
  // unavailable), independent of the sandbox panel.
  registerOfficeDocumentRoutes(app, { ...(opts.officeDocuments ? { documents: opts.officeDocuments } : {}) });
  if (opts.sandbox) {
    registerSandboxRoutes(app, opts.sandbox);
  }
  registerOpenAiCompat(app, { harness: opts.harness, model: config.llm.model, limiter });
  if (opts.boardCompletion) {
    registerBoardRoutes(app, { completion: opts.boardCompletion, quota: opts.quota });
  }
  if (opts.summaries) {
    registerSessionSummaryRoutes(app, { summaries: opts.summaries });
  }
  if (opts.quizGen && opts.quizGrade) {
    registerQuizRoutes(app, { quizGen: opts.quizGen, quizGrade: opts.quizGrade });
  }

  return app;
}
