import { config, configSources } from "../config/index.js";
import { CHAT_MODELS_FILE, loadChatModels } from "../config/chat-models.js";
import { setupTracing, shutdownTracing } from "../llm/tracing.js";
import { connectMongo } from "../infra/mongo.js";
import { connectMikroOrm } from "../infra/mikro-orm.js";
import { connectRedis, connectRedisPair } from "../infra/redis.js";
import { connectPostgres, closePostgres } from "../infra/postgres.js";
import { connectMinio } from "../infra/minio.js";
import { createLiteratureClient } from "../infra/literature.js";
import {
  createAppCloudClientFromConfig,
  createAppQuizClientFromConfig,
  createAppUserAuthClientFromConfig,
  createAppUserSettingsMcpClientFromConfig,
  createOcrClientFromConfig,
  appPayClientOptions,
} from "../infra/service-clients.js";
import { createRAGService } from "../rag/bootstrap.js";
import { ModelCapabilityRegistry } from "../llm/model-capabilities.js";
import type { OcrClient } from "../doc-parser/ocr.js";
import { ToolRegistry } from "../tools/registry.js";
import { AgentRuntime } from "../agent/runtime.js";
import { createVectorSearchTool } from "../tools/chat/vector-search.js";
import { createCloudGrepTool } from "../tools/chat/cloud-grep.js";
import {
  createDeleteMemoryTool,
  createListMemoriesTool,
  createSaveMemoryTool,
  createUpdateMemoryTool,
} from "../tools/memory/index.js";
import {
  createGetNoteTool,
  createListNotesTool,
  createSaveNoteTool,
  createUpdateNoteTool,
} from "../tools/note/index.js";
import { createRunCodeTool } from "../tools/code/index.js";
import type { ResearchExecutionGuard } from "../tools/code/execution-guard.js";
import { createEmitQuizTool, createEmitGradingTool } from "../tools/quiz/index.js";
import { McpClient, createMcpTools, registerMcpTools } from "../mcp/index.js";

import { UserMcpBridge } from "../mcp/user-connections.js";
import { createUserMcpCallTool } from "../tools/mcp/user-call.js";
import { buildServer } from "../transport/http/server.js";
import { RagIngestionService } from "../services/rag-ingestion.js";
import { ChatTurnManager } from "../services/chat-turn-manager.js";
import { TurnEventBus } from "../services/turn-event-bus.js";
import {
  MemoryChatTurnRepository,
  MemoryChatTurnEventRepository,
  MemoryChatTurnNotificationRepository,
} from "../repository/memory/chat-turns.js";
import {
  MongoChatTurnRepository,
  MongoChatTurnEventRepository,
  MongoChatTurnNotificationRepository,
} from "../repository/mongo/chat-turns.js";
import type {
  ChatTurnRepository,
  ChatTurnEventRepository,
  ChatTurnNotificationRepository,
} from "../repository/chat-turns.js";
import { createDelegateTool } from "../tools/harness/delegate.js";
import { createAskUserTool } from "../tools/interaction/ask-user.js";
import { createPlanAndRunTool } from "../tools/harness/plan-graph.js";
import { PlanRunner } from "../agent/dag/runner.js";
import { PlanRunEngine } from "../agent/dag/state.js";
import { resolvePlanAllowedTools } from "../agent/dag/allowed-tools.js";
import { MemoryPlanRunRepository } from "../repository/memory/plan-runs.js";
import { MongoPlanRunRepository } from "../repository/mongo/plan-runs.js";
import type { PlanRunRepository } from "../repository/plan-runs.js";
import { ReflectService } from "../agent/dag/reflect.js";
import {
  createRenderChartTool,
  createRenderComparisonTool,
  createRenderDiagramTool,
  createRenderPlotTool,
  createRenderThreeTool,
} from "../tools/render/index.js";
import { createFetchWebpageTool } from "../tools/web/fetch-page.js";
import { createWebSearchTool } from "../tools/web/search.js";
import {
  createCloudDocSummaryTool,
  createCloudFileReadTool,
  createCloudSemanticSearchTool,
  createCloudSimilarFilesTool,
  createCloudSaveCodeTool,
} from "../tools/cloud/index.js";
import { createFetchPortWithDeepseekPrimary } from "../tools/web/deepseek.js";
import { assertCloudBytesAllowed, assertCloudFileAllowed, isLogLikeFileName } from "../services/cloud-file-policy.js";
import { HttpWebFetch } from "../tools/web/fetcher.js";
import { AgentOrchestrator } from "../agent/orchestrator.js";
import { AgentLifecycleManager } from "../agent/lifecycle.js";
import { PromptRegistry } from "../agent/prompts/loader.js";
import { SUB_AGENTS } from "../agent/manifest.js";
import { createMainAgent } from "../agent/main/agent.js";
import { createNoteAgent } from "../agent/note/agent.js";
import { createCodeAgent } from "../agent/code/agent.js";
import { createCodingPlanResolver } from "../agent/code/coding-plan-resolver.js";
import { createQuizAgent } from "../agent/quiz/agent.js";
import { createBoardAgent } from "../agent/board/agent.js";
import { createAcademicProjectTool } from "../tools/academic/project.js";
import { createAcademicLiteratureTool } from "../tools/academic/literature.js";
import { createAcademicManuscriptTool } from "../tools/academic/manuscript.js";
import { isLiteratureSource, type LiteratureSource } from "../clients/literature-client.js";
import { AcademicService } from "../services/research/academic.js";
import { ResearchWorkspaceService } from "../services/research/research-workspace.js";
import { ManuscriptDocxService } from "../services/research/manuscript-docx.js";
import { MemoryResearchWorkspaceRepository } from "../repository/memory/research-workspaces.js";
import { MongoResearchWorkspaceRepository } from "../repository/mongo/research-workspaces.js";
import type { ResearchWorkspaceRepository } from "../repository/research-workspaces.js";
import { createResearchWorkspaceTool } from "../tools/academic/workspace.js";
import { ResearchExperimentRunner } from "../services/research/research-experiment.js";
import { MemoryResearchExperimentRepository } from "../repository/memory/research-experiments.js";
import { MongoResearchExperimentRepository } from "../repository/mongo/research-experiments.js";
import type { ResearchExperimentRepository } from "../repository/research-experiments.js";
import { createAcademicExperimentTool } from "../tools/academic/experiment.js";
import { ResearchValidationService } from "../services/research/research-validation.js";
import { ResearchStageGateService } from "../services/research/research-stage-gates.js";
import { ResearchAdvisorService } from "../services/research/research-advisor.js";
import { ResearchNotificationService } from "../services/research/notifications.js";
import { SubmissionPackageService } from "../services/research/submission-package.js";
import { ResearchAutopilotService } from "../services/research/autopilot.js";
import { ResearchMetrics } from "../services/research/metrics.js";
import { ProjectPurgeService } from "../services/research/project-purge.js";
import { SandboxLeaseReleaser } from "../services/research/sandbox-leases.js";
import { DocumentVersionService } from "../services/research/document-versions.js";
import { ReviewResponseService } from "../services/research/review-response.js";
import type { ResearchDocumentRevisionRepository } from "../repository/research-document-revisions.js";
import { MemoryResearchDocumentRevisionRepository } from "../repository/memory/research-document-revisions.js";
import { MongoResearchDocumentRevisionRepository } from "../repository/mongo/research-document-revisions.js";
import type { ResearchAutopilotRepository } from "../repository/research-autopilot.js";
import { MemoryResearchAutopilotRepository } from "../repository/memory/research-autopilot.js";
import { MongoResearchAutopilotRepository } from "../repository/mongo/research-autopilot.js";
import type { AiTaskRepository } from "../repository/ai-tasks.js";
import { MemoryAiTaskRepository } from "../repository/memory/ai-tasks.js";
import { MongoAiTaskRepository } from "../repository/mongo/ai-tasks.js";
import { AiTaskService, AiTaskRunner, AiTaskScheduler } from "../services/tasks/index.js";
import { resolveTier } from "../utils/membership.js";
import type { AcademicNotificationRepository } from "../repository/academic-notifications.js";
import { MemoryAcademicNotificationRepository } from "../repository/memory/academic-notifications.js";
import { MongoAcademicNotificationRepository } from "../repository/mongo/academic-notifications.js";
import { createAcademicValidationTool } from "../tools/academic/validation.js";
import { ResearchAnalysisService } from "../services/research/research-analysis.js";
import { createAcademicAnalysisTool } from "../tools/academic/analysis.js";
import { ResearchApprovalService } from "../services/research/research-approval.js";
import { MemoryResearchApprovalRepository } from "../repository/memory/research-approvals.js";
import { MongoResearchApprovalRepository } from "../repository/mongo/research-approvals.js";
import type { ResearchApprovalRepository } from "../repository/research-approvals.js";
import { createResearchApprovalTool } from "../tools/academic/approval.js";
import { createAcademicEvidenceTool } from "../tools/academic/evidence.js";
import { MemoryAcademicEvidenceStore } from "../repository/memory/academic-evidence.js";
import { MongoAcademicEvidenceStore } from "../repository/mongo/academic-evidence.js";
import type { AcademicEvidenceRepository } from "../repository/academic-evidence.js";
import { MikroAcademicEvidenceStore } from "../repository/mongo/mikro/academic-evidence.js";
import { MemoryAcademicStore } from "../repository/memory/academic.js";
import { MongoAcademicStore } from "../repository/mongo/academic.js";
// Research artifacts/screening/collab data layer + services.
import type { ResearchFigureRepository } from "../repository/research-artifacts.js";
import { MemoryResearchArtifactsStore } from "../repository/memory/research-artifacts.js";
import { MongoResearchArtifactsStore } from "../repository/mongo/research-artifacts.js";
import type {
  SavedSearchRepository,
  ScreeningRepository,
} from "../repository/research-screening.js";
import { MemoryResearchScreeningStore } from "../repository/memory/research-screening.js";
import { MongoResearchScreeningStore } from "../repository/mongo/research-screening.js";
import type {
  ProjectCommentRepository,
  ProjectMemberRepository,
  ProjectShareRepository,
} from "../repository/research-collab.js";
import {
  MemoryProjectCommentRepository,
  MemoryProjectMemberRepository,
  MemoryProjectShareRepository,
} from "../repository/memory/research-collab.js";
import {
  MongoProjectCommentRepository,
  MongoProjectMemberRepository,
  MongoProjectShareRepository,
} from "../repository/mongo/research-collab.js";
import { SavedSearchService } from "../services/research/saved-search.js";
import { ScreeningService } from "../services/research/screening.js";
import { NarrativeReviewService } from "../services/research/narrative-review.js";
import { CollabService } from "../services/research/collab.js";
import { GlobalLibraryService } from "../services/research/global-library.js";
import { LlmAutopilotService } from "../services/research/autopilot-llm.js";
import { ResearchComplianceService } from "../services/research/compliance.js";
import { LanguageCheckService } from "../services/research/language-check.js";
import { PdfExportService } from "../services/research/pdf-export.js";
import { ReviewerSimulationService } from "../services/research/reviewer-simulation.js";
import { ResearchCopilotService } from "../services/research/research-copilot.js";
import { StageAdviceService } from "../services/research/stage-advice.js";
import type { AcademicReviewRouteDeps } from "../transport/http/routes/academic-review.js";
import type { AcademicAiRouteDeps } from "../transport/http/routes/academic-ai.js";
import type { ResearchCollabRouteDeps } from "../transport/http/routes/research-collab.js";
import type { AcademicLibraryRouteDeps } from "../transport/http/routes/academic-library.js";
import type { AcademicWritingRouteDeps } from "../transport/http/routes/academic-writing.js";
import type { AcademicAdviceRouteDeps } from "../transport/http/routes/academic-advice.js";
import { AgentHarness } from "../harness/app.js";
import { ChatService } from "../services/chat.js";
import { buildAcademicSystemSection } from "../services/research/academic-context.js";
import { BoardCompletionService } from "../services/board-completion.js";
import { SessionSummaryService } from "../services/session-summary.js";
import { QuizGenerationService } from "../services/quiz-generation.js";
import { QuizGradingService } from "../services/quiz-grading.js";

import { QuotaService } from "../services/quota.js";
import { AppPayAiQuotaPlanCatalog } from "../services/ai-quota-plans.js";
import { UsageReconciliationJob } from "../services/usage-reconciliation.js";
import { RedisQuotaCounter } from "../repository/redis/quota-counter.js";
import { MemoryQuotaCounter } from "../repository/memory/quota-counter.js";
import type { QuotaCounterStore } from "../repository/quota.js";
import { MemoryUsageLedger } from "../repository/memory/usage-ledger.js";
import { MongoUsageLedger } from "../repository/mongo/usage-ledger.js";
import type { UsageLedgerRepository } from "../repository/usage-ledger.js";
import { setModelCallLedger } from "../llm/model-call-observer.js";
import { MemorySessionSummaryStore } from "../repository/memory/session-summaries.js";
import type { SessionSummaryRepository } from "../repository/session-summaries.js";
import { MongoSessionSummaryStore } from "../repository/mongo/session-summaries.js";
import { getAdmissionQueue } from "../services/admission.js";
import { ContextCompressionService } from "../services/context-compression.js";
import { createSummaryCheckpointsTool } from "../tools/memory/summary-checkpoints.js";
import { DerivedContextService } from "../services/derived-context.js";
import { generateTitle } from "../services/title.js";
import {
  MemoryChatSessionRepository,
  MemoryMessageRepository,
} from "../repository/memory/chat-store.js";
import { MongoChatStore } from "../repository/mongo/chat-store.js";
import { MongoQuizResumeStore } from "../repository/mongo/quiz-resume.js";
import { MemoryQuizResumeStore } from "../repository/memory/quiz-resume.js";
import type { QuizResumeStore } from "../repository/quiz-resume.js";
import type { ChatSessionRepository, MessageRepository } from "../repository/persistence.js";
import { MemoryMemoryStore } from "../repository/memory/memory-store.js";
import { MongoMemoryStore } from "../repository/mongo/memory-store.js";
import type { MemoryRepository } from "../repository/memory-store.js";
import {
  NoopCodeExecution,
  type CodeArtifactPort,
  type CodeFilePort,
  type CodeInfoPort,
  type CodeOutputPort,
} from "../tools/code/code-execution.js";
import { HttpCodeExecution } from "../tools/code/http-execution.js";
import { createSandboxBashTool, createSandboxGrepTool, createSandboxPwshTool } from "../tools/code/shell.js";
import { createSandboxReadFileTool, createSandboxWriteFileTool } from "../tools/code/files.js";
import { createSandboxExecutionOutputTool } from "../tools/code/output.js";
import { createSandboxInfoTool } from "../tools/code/info.js";
import { createSandboxReadArtifactTool } from "../tools/code/artifacts.js";
import { createSandboxImportCloudFilesTool } from "../tools/code/import-cloud.js";
import { MemorySessionDocumentStore } from "../repository/memory/session-docs.js";
import { MemoryAgentContextStore } from "../repository/memory/agent-context.js";
import { MongoSessionDocumentStore } from "../repository/mongo/session-docs.js";
import { MongoAgentContextStore } from "../repository/mongo/agent-context.js";


import { OfficeExportService } from "../services/office/index.js";
import { CloudFolderService } from "../services/cloud-folders.js";
import { NodeCommandRunner } from "../services/office-render/process.js";
import { createOfficeRenderer } from "../services/office-render/renderer.js";
import { DisabledVisionReview, GatewayVisionReview, type VisionReviewPort } from "../services/office-render/vision.js";
import { OfficeDocumentService } from "../services/office-review.js";
import { DocxInspectService } from "../services/docx-inspect.js";
import { TempWorkspaceManager } from "../context/temp-workspace.js";
import { createDocxInspectTool } from "../tools/docx/inspect.js";
import { readFileSync } from "node:fs";

import { createOfficeExportTool } from "../tools/office/export.js";
import { createOfficeListTemplatesTool } from "../tools/office/templates.js";
import { loadTemplateOverrides } from "../services/office/template-overrides.js";
import type { DocTemplateRegistry } from "../services/office/templates.js";
import { createOfficeInspectTool, createOfficeVisualCheckTool } from "../tools/office/review.js";
import { SkillManager, SkillStoreClient } from "../skills/manager.js";
import { createSkillZipStore } from "../skills/minio-store.js";
import { createMinioChatImageStorage } from "../repository/minio/chat-images.js";
import { createMemoryChatImageStorage } from "../repository/memory/chat-images.js";
import { MemorySkillMetaStore } from "../repository/memory/skills.js";
import { MongoSkillMetaStore } from "../repository/mongo/skills.js";
import { createLoadSkillTool } from "../tools/skills/load-skill.js";
import type { SessionDocumentRepository } from "../repository/session-docs.js";
import type { AgentContextRepository } from "../repository/agent-context.js";
import type { AgentContextBinding } from "../agent/react.js";
import { installProcessErrorHandlers } from "../bootstrap/process-errors.js";
import { createLogger, closeLogger } from "../logger.js";

const log = createLogger("BOOT");

/**
 * Board tools bridged dynamically from the merged content MCP server
 * (app-content-mcp). Only these 6 are bridged: save_note / save_quiz /
 * save_grading live on the SAME server but have handwritten wrappers, so
 * bridging every discovered tool would collide on names and double-register
 * their schemas.
 */
const CONTENT_MCP_BOARD_TOOL_NAMES = [
  "list_boards",
  "get_board",
  "create_board",
  "update_board",
  "pin_board",
] as const;

/**
 * Composition root: wiring DI → Harness → Fastify (the process entry is a thin
 * launcher in index.ts).
 * Any unavailable dependency (PostgreSQL/gateway offline) degrades startup instead of crashing.
 */
/** Wire everything and start serving. */
export async function bootstrap() {
  // 0. LangSmith tracing (OTLP): no LANGSMITH_API_KEY → fully disabled
  setupTracing();

  // 0.1 Infra connections: the only layer allowed to read connection config.
  // Every stateful client below is injected from here; adapters never dial.
  const mongo = await connectMongo();
  const orm = mongo && config.mongo.orm === "mikro" ? await connectMikroOrm() : null;
  const postgres = connectPostgres();
  const minio = connectMinio();
  const redis = await connectRedis(config.redis.url);
  const redisPair = await connectRedisPair(config.redis.url);
  if (mongo) log.info("[BOOT] infra: mongodb db=" + config.mongo.database);
  else if (config.mongo.uri) log.warn("[BOOT] infra: mongodb unreachable — Mongo-backed stores fall back to memory");

  // 1. Data ports: chat history prefers MongoDB (MONGO__URI config), falls back to in-memory if unreachable
  let sessions: ChatSessionRepository = new MemoryChatSessionRepository();
  let messages: MessageRepository = new MemoryMessageRepository();
  if (mongo) {
    const chatStore = await MongoChatStore.connect(
      mongo,
      config.mongo.sessionsCollection,
      config.mongo.messagesCollection,
    );
    sessions = chatStore;
    messages = chatStore;
    log.info("[BOOT] chat persistence: mongodb");
  } else {
    log.warn("[BOOT] chat persistence: memory fallback (mongodb unreachable/unconfigured)");
  }

  // 2. RAG (enters degraded mode when PostgreSQL is unavailable; init wiring lives in rag/bootstrap.ts)
  const rag = await createRAGService(postgres);

  // 2.45 Chat image attachments: MinIO-backed (chat-images/*); display signs
  // presigned URLs against the PUBLIC endpoint, model context reads back
  // data URLs. Memory fallback → inline data URLs on the message doc.
  const chatImages = createMinioChatImageStorage(minio) ?? createMemoryChatImageStorage();
  log.info(`[BOOT] chat images: ${chatImages.durable ? "minio (durable)" : "memory fallback (inline data urls)"}`);

  // 2.5 Session documents: uploaded within a conversation, scoped strictly to that session.
  // Mongo preferred (embedding-based retrieval, gateway offline falls back to keyword); memory fallback.
  let sessionDocs: SessionDocumentRepository = new MemorySessionDocumentStore();
  let mongoSessionDocs: MongoSessionDocumentStore | null = null;
  if (mongo) {
    mongoSessionDocs = await MongoSessionDocumentStore.connect(mongo, rag.embeddings);
    if (mongoSessionDocs) sessionDocs = mongoSessionDocs;
    else log.warn("[BOOT] session documents: memory fallback (mongodb unreachable)");
  } else {
    log.warn("[BOOT] session documents: memory fallback (MONGO__URI not set)");
  }


  // 2.65 Session summaries: the summary button's own store (separate from chat
  // messages by design). Mongo preferred, memory fallback.
  let summaries: SessionSummaryRepository = new MemorySessionSummaryStore();
  let mongoSummaries: MongoSessionSummaryStore | null = null;
  if (mongo) {
    mongoSummaries = await MongoSessionSummaryStore.connect(mongo);
    if (mongoSummaries) summaries = mongoSummaries;
    else log.warn("[BOOT] session summaries: memory fallback (mongodb unreachable)");
  } else {
    log.warn("[BOOT] session summaries: memory fallback (MONGO__URI not set)");
  }

  // 2.72 Quota + usage ledger: Redis daily counters (fail-open on
  // store errors at the service layer) + the cost ledger (Mongo preferred).
  let quotaCounter: QuotaCounterStore = new MemoryQuotaCounter();
  let redisQuotaCounter: RedisQuotaCounter | null = null;
  if (redis) {
    redisQuotaCounter = new RedisQuotaCounter(redis.client);
    quotaCounter = redisQuotaCounter;
    log.info("[BOOT] quota counter: redis (fail-open on store errors)");
  } else {
    log.info("[BOOT] quota counter: memory fallback (REDIS__URL not set)");
  }
  // Membership tier allowances + Coding Plan turns + reference price are
  // backend policy (app-pay pay_ai_quota_plan, admin-editable); app-ts loads
  // them at runtime instead of carrying a quota.plans block in config.
  const quotaPlans = new AppPayAiQuotaPlanCatalog(appPayClientOptions());
  const quota = new QuotaService({ counter: quotaCounter, planCatalog: quotaPlans });
  void quotaPlans.get().then((catalog) => {
    if (!catalog) {
      log.warn(
        "[BOOT] quota plan catalog unavailable — AI quota limits fail open until app-pay responds" +
          "（GET /internal/pay/ai-quota-plans）",
      );
    }
  });
  if (!config.appPay.apiKey) {
    // 部署级事故要启动时喊出来：key 缺失时所有用户档位永远按 free 解析
    //（配额展示与加权排队静默降级），比线上逐请求 warn 更可发现。
    log.error(
      "[BOOT] APISIX_CONSUMER_KEY 未配置（appPay.apiKey 为空）——所有用户的会员档位将永远按 free 解析" +
        "（配额展示与加权排队降级）。请在 .env 配置 APISIX_CONSUMER_KEY 并重启。",
    );
  }
  let usageLedger: UsageLedgerRepository = new MemoryUsageLedger();
  let mongoUsageLedger: MongoUsageLedger | null = null;
  if (mongo) {
    mongoUsageLedger = await MongoUsageLedger.connect(
      mongo,
      config.quota.usageDailyCollection,
      config.quota.gatewayUsageCollection,
    );
    if (mongoUsageLedger) usageLedger = mongoUsageLedger;
    else log.warn("[BOOT] usage ledger: memory fallback (mongodb unreachable)");
  } else {
    log.warn("[BOOT] usage ledger: memory fallback (MONGO__URI not set)");
  }
  quota.setDetailLedger(usageLedger);
  setModelCallLedger(usageLedger);
  const reconJob = new UsageReconciliationJob(usageLedger);
  // Prompts load before any service that renders them (quiz generation / agents
  // read from the registry below).
  const prompts = PromptRegistry.load();
  log.info(`[BOOT] prompts loaded: ${prompts.names().join(", ")}`);

  // app-user exposes two M2M faces on two listeners: auth (8006, email lookup)
  // and settings (8015, Coding Plan — user configuration, not identity).
  const appAuth = createAppUserAuthClientFromConfig();
  const appQuizClient = createAppQuizClientFromConfig();

  // 3. Tool registration + Runtime
  const registry = new ToolRegistry();
  registry.register(createVectorSearchTool(rag));
  registry.register(createCloudGrepTool(rag));
  // Long-term memory: Mongo keeps save_memory durable across restarts; memory
  // only when Mongo is unreachable/unconfigured (logs an explicit warning —
  // silently dropping memories on restart is a data-loss bug, not a fallback).
  let memoryStore: MemoryRepository = new MemoryMemoryStore();
  let mongoMemoryStore: MongoMemoryStore | null = null;
  if (mongo) {
    mongoMemoryStore = await MongoMemoryStore.connect(mongo);
    if (mongoMemoryStore) {
      memoryStore = mongoMemoryStore;
      log.info(`[BOOT] long-term memory: mongodb db=${config.mongo.database} collection=memory_entries`);
    } else {
      log.warn("[BOOT] long-term memory: memory fallback (mongodb unreachable) — memories are lost on restart");
    }
  } else {
    log.warn("[BOOT] long-term memory: memory fallback (MONGO__URI not set) — memories are lost on restart");
  }
  registry.register(createSaveMemoryTool(memoryStore));
  registry.register(createListMemoriesTool(memoryStore));
  registry.register(createUpdateMemoryTool(memoryStore));
  registry.register(createDeleteMemoryTool(memoryStore));
  registry.register(createAskUserTool);
  // Interactive artifacts: declarative plot/diagram/chart/comparison specs
  // rendered by the web client with trusted components (no HTML/JS from the
  // model, no iframe).
  registry.register(createRenderPlotTool());
  registry.register(createRenderThreeTool());
  registry.register(createRenderDiagramTool());
  registry.register(createRenderChartTool());
  registry.register(createRenderComparisonTool());
  const webFetch = createFetchPortWithDeepseekPrimary(new HttpWebFetch());
  registry.register(createFetchWebpageTool(webFetch));
  registry.register(createWebSearchTool());
  // Cloud-drive document intelligence: summary / semantic search / similar files
  // are read from app-cloud's existing endpoints (apikey + X-Uid). The tools are
  // registered unconditionally so a deployment without app-cloud answers with an
  // explicit "not configured" notice instead of silently losing the capability
  // from the agent roster.
  const appCloud = createAppCloudClientFromConfig();
  // Internal M2M RAG face for app-cloud (POST /internal/rag/{ingest,delete,search}):
  // app-ts is the single AI writer/reader now. An empty INTERNAL__API_KEY keeps the
  // routes fail-closed (503) — a misdeployment must not silently accept callers.
  const ragIngestion = new RagIngestionService({ rag, appCloud });
  if (config.internal.apiKey.trim() === "") {
    log.warn(
      "[BOOT] internal RAG API fail-closed: INTERNAL__API_KEY (config.internal.apiKey) is empty — /internal/rag/* answers 503",
    );
  }
  registry.register(createCloudDocSummaryTool(appCloud));
  registry.register(createCloudSemanticSearchTool(appCloud));
  registry.register(createCloudFileReadTool(appCloud));
  registry.register(createCloudSimilarFilesTool(appCloud));
  // General Office export (docx/xlsx/pptx): packages are authored in
  // services/office/* and stored in the user's cloud drive (the only component
  // holding MinIO credentials). Registered unconditionally — a deployment
  // without app-cloud answers with an explicit "not configured" notice instead
  // of silently dropping the capability from the agent roster.
  // Office rendering backend (soffice -> PDF -> PNG). Built once, before the
  // export tool: the export preview and the visual review share one renderer,
  // and it degrades to an unavailable port when the image lacks LibreOffice.
  const officeRenderer = await createOfficeRenderer({
    runner: new NodeCommandRunner(),
    enabled: config.officeRender.enabled,
    backend: config.officeRender.backend,
    httpUrl: config.officeRender.http.url,
    httpEndpoint: config.officeRender.http.endpoint,
    httpTimeoutMs: config.officeRender.http.timeoutMs,
    sofficePath: config.officeRender.sofficePath,
    pdftoppmPath: config.officeRender.pdftoppmPath,
    timeoutMs: config.officeRender.timeoutMs,
    dpi: config.officeRender.dpi,
    maxPages: config.officeRender.maxPages,
    maxSourceBytes: config.officeExport.maxBytes,
  });

  // Every generated file lands in the user's agent/ folder (created at
  // registration; find-or-create here covers pre-existing users and races).
  const cloudFolders = new CloudFolderService({
    cloud: appCloud,
    rootFolder: config.officeExport.rootFolder,
    cacheTtlMs: config.officeExport.folderCacheTtlMs,
  });
  // Optional tenant/brand template overrides (JSON); a broken file never blocks boot.
  let templateRegistry: DocTemplateRegistry | undefined;
  const templatesFile = (config.officeExport.templatesFile ?? "").trim();
  if (templatesFile !== "") {
    try {
      const loaded = loadTemplateOverrides(readFileSync(templatesFile, "utf8"));
      templateRegistry = loaded.registry;
      for (const warning of loaded.warnings) log.warn("[BOOT] office templates: %s", warning);
      for (const error of loaded.errors) log.warn("[BOOT] office templates: %s", error);
      log.info(
        "[BOOT] office templates loaded from %s (applied=%s)",
        templatesFile,
        loaded.appliedTemplateIds.join(",") || "none",
      );
    } catch (err) {
      log.warn(
        "[BOOT] office templates file ignored (%s): %s",
        templatesFile,
        err instanceof Error ? err.message : String(err),
      );
    }
  }
  const officeExport = new OfficeExportService({
    cloud: appCloud,
    folders: cloudFolders,
    maxBytes: config.officeExport.maxBytes,
    timeZone: config.timezone.name,
    ...(templateRegistry ? { templates: templateRegistry } : {}),
  });
  registry.register(createOfficeExportTool({ service: officeExport, templates: appCloud, quota }));
  registry.register(
    createOfficeListTemplatesTool(templateRegistry ? { registry: templateRegistry } : {}),
  );
  // AI code/text persistence: html/css/js/py/json/md etc. -> user cloud drive.
  // Logs and executables are rejected by the shared cloud-file policy.
  registry.register(
    createCloudSaveCodeTool({ cloud: appCloud, folders: cloudFolders }),
  );
  log.info("[BOOT] office_export / office_list_templates / cloud_save_code tools registered (cloud drive)");
  if (appCloud.configured) {
    log.info(
      `[BOOT] cloud tools registered: cloud_doc_summary / cloud_file_read / cloud_semantic_search / cloud_similar_files (app-cloud ${config.appCloud.baseUrl})`,
    );
  } else {
    log.warn(
      "[BOOT] app-cloud not configured (APP_CLOUD_BASE_URL / APISIX_CONSUMER_KEY) — " +
        "cloud tools will answer with a not-configured notice",
    );
  }

  // Local temp files for agent-side parsing (app-ts/README.md): documents are
  // downloaded into a per-(uid, turn) directory, parsed from disk, and deleted by
  // ChatService when the whole turn ends. Tools can create files but never delete
  // them; a startup sweep cleans crash residue.
  const tempWorkspaces = new TempWorkspaceManager({
    enabled: config.tempFiles.enabled,
    baseDir: config.tempFiles.dir,
    maxFilesPerTurn: config.tempFiles.maxFilesPerTurn,
    maxBytesPerTurn: config.tempFiles.maxBytesPerTurn,
    maxFileBytes: config.tempFiles.maxFileBytes,
    maxGlobalFiles: config.tempFiles.maxGlobalFiles,
    maxConcurrentWrites: config.tempFiles.maxConcurrentWrites,
    staleTtlMs: config.tempFiles.staleTtlMs,
    sweepIntervalMs: config.tempFiles.sweepIntervalMs,
  });
  await tempWorkspaces.start();

  // Word (docx) detail inspection (docx_inspect): level-1 section extraction stays
  // server-side (manuscript import), this second-level tool lets the agent read
  // page setup / styles / table merges / headers from the ORIGINAL package. It
  // reuses the same conversation-upload + cloud-drive ports as the manuscript
  // tool, so both sources resolve through one path; tempFiles only sees the
  // create-only capability (materialize) and never the disposal API.
  const docxInspect = new DocxInspectService({
    sessionDocs,
    sessionFiles: chatImages,
    cloud: appCloud,
    tempFiles: tempWorkspaces,
  });
  registry.register(createDocxInspectTool(docxInspect));
  log.info("[BOOT] docx_inspect tool registered (docx detail inspection)");

  // Skills subsystem: zip content in MinIO + metadata in app-ts's own
  // Mongo (mind_base_ts.skills_meta). Disabled when MINIO__ENDPOINT unset.
  let skillManager: SkillManager | undefined;
  let skillStore: SkillStoreClient | undefined;
  let mongoSkillMeta: MongoSkillMetaStore | MemorySkillMetaStore | null = null;
  if (config.skills.enabled) {
    const zipStore = createSkillZipStore(minio);
    if (zipStore) {
      mongoSkillMeta = mongo ? await MongoSkillMetaStore.connect(mongo) : null;
      const meta = mongoSkillMeta ?? new MemorySkillMetaStore();
      skillManager = new SkillManager({ zipStore, meta });
      skillStore = new SkillStoreClient();
      log.info("[BOOT] skills subsystem ready");
    } else {
      log.info("[BOOT] skills disabled (MINIO__ENDPOINT not set)");
    }
  } else {
    log.info("[BOOT] skills disabled (config)");
  }

  // Content-domain MCP: ONE merged server app-content-mcp exposes
  // board (6) + note (1) + quiz (2) tools on a single /mcp endpoint. A single
  // client (name="content") backs the hand-written note/quiz wrappers, the board
  // dynamic bridge and BoardCompletionService — auth headers are injected once
  // here; uid travels per-call as X-Uid.
  const contentMcpHeaders: Record<string, string> = {};
  if (config.contentMcp.bearerToken) contentMcpHeaders["Authorization"] = `Bearer ${config.contentMcp.bearerToken}`;
  // MCP server 服务模式认 APISIX 惯例的 `apikey` 头（serve.go: Header.Get("apikey")），
  // 不是 X-Api-Key——头名错位会被服务端当作未带凭证而 401
  if (config.contentMcp.apiKey) contentMcpHeaders["apikey"] = config.contentMcp.apiKey;
  const contentMcp = config.contentMcp.enabled
    ? new McpClient({
        name: "content",
        url: config.contentMcp.url,
        timeoutMs: config.contentMcp.timeoutMs,
        maxResponseBytes: config.contentMcp.maxResponseBytes,
        defaultHeaders: contentMcpHeaders,
      })
    : null;
  if (contentMcp) {
    log.info(`[BOOT] content MCP client ready (${config.contentMcp.url})`);
  } else {
    log.info("[BOOT] content MCP disabled — note/quiz/board tools not registered");
  }
  // Note saving: goes through app-content-mcp (save_note) — never the note tables directly.
  if (contentMcp) {
    registry.register(createSaveNoteTool(contentMcp));
    registry.register(createListNotesTool(contentMcp));
    registry.register(createGetNoteTool(contentMcp));
    registry.register(createUpdateNoteTool(contentMcp));
    log.info("[BOOT] note MCP tools registered (save/list/get/update; content MCP)");
  } else {
    log.info("[BOOT] note MCP disabled — note tools not registered");
  }
  // Code execution: the composition root is the only place
  // that decides remote vs stub. Enabled = app-sandbox control plane (HTTP +
  // X-Uid); otherwise the Noop port keeps the honest "not executed" answer.
  const codeExec = config.sandbox.enabled
    ? new HttpCodeExecution({
        baseUrl: config.sandbox.baseUrl,
        apiKey: config.sandbox.apiKey,
        timeoutMs: config.sandbox.timeoutMs,
        pollIntervalMs: config.sandbox.pollIntervalMs,
        extendForRequestTimeout: true,
        adaptivePolling: true,
      })
    : new NoopCodeExecution();
  // 项目会话内执行代码需先通过实验审批；
  // executing code. The guard is assigned once the approval service is built
  // (section 3.9); until then it is a no-op.
  let researchExecutionGuard: ResearchExecutionGuard | undefined;
  const executionGuard: ResearchExecutionGuard = async (ctx) =>
    researchExecutionGuard ? researchExecutionGuard(ctx) : undefined;
  registry.register(createRunCodeTool(codeExec, executionGuard));
  registry.register(createSandboxBashTool(codeExec, executionGuard));
  registry.register(createSandboxPwshTool(codeExec, executionGuard));
  registry.register(createSandboxGrepTool(codeExec, executionGuard));
  // File tools exist only on the remote port; the Noop stub has no workspace.
  const fileExec = codeExec as Partial<CodeFilePort>;
  const infoExec = codeExec as Partial<CodeInfoPort>;
  if (typeof infoExec.getInfo === "function") {
    registry.register(createSandboxInfoTool(infoExec as CodeInfoPort));
    log.info("[BOOT] sandbox_info tool registered");
  }
  const outputExec = codeExec as Partial<CodeOutputPort>;
  if (typeof outputExec.readOutput === "function") {
    registry.register(createSandboxExecutionOutputTool(outputExec as CodeOutputPort, executionGuard));
    log.info("[BOOT] sandbox execution output tool registered (read full stdout/stderr)");
  }
  const artifactExec = codeExec as Partial<CodeArtifactPort>;
  if (typeof artifactExec.readArtifact === "function") {
    registry.register(createSandboxReadArtifactTool(artifactExec as CodeArtifactPort, executionGuard));
    log.info("[BOOT] sandbox artifact read tool registered");
  }
  if (typeof fileExec.readFile === "function" && typeof fileExec.writeFile === "function") {
    registry.register(createSandboxReadFileTool(fileExec as CodeFilePort, executionGuard));
    registry.register(createSandboxWriteFileTool(fileExec as CodeFilePort, executionGuard));
    if (appCloud) {
      registry.register(createSandboxImportCloudFilesTool(fileExec as CodeFilePort, appCloud, executionGuard));
      log.info("[BOOT] sandbox cloud import tool registered (import_cloud_files)");
    }
    log.info("[BOOT] sandbox file tools registered (read_file/write_file)");
  }
  log.info(`[BOOT] run_code tool registered (store=${config.sandbox.enabled ? "remote" : "stub"})`);
  // Quiz generation: the quiz agent authors questions; persistence goes through
  // app-content-mcp (save_quiz / save_grading) — never the quiz tables directly.
  if (contentMcp) {
    registry.register(createEmitQuizTool(contentMcp));
    registry.register(createEmitGradingTool(contentMcp));
    log.info("[BOOT] quiz MCP tools registered (emit_quiz/emit_grading; content MCP)");
  } else {
    log.info("[BOOT] quiz MCP disabled — quiz tools not registered");
  }
  // 3.9 Academic research workspace: research projects, the
  // literature library and manuscript documents.
  // Store selection happens HERE and only here (composition root, per
  // app-ts/AGENTS.md section 3): Mongo (mind_base_ts academic_*) is the durable
  // choice, picked only when a Mongo URI is configured AND connect() succeeds.
  // Any other outcome degrades to the in-process MemoryAcademicStore so the
  // agent stays usable — that fallback loses every research record on restart,
  // which is why it is warned about explicitly (silent loss would be a data bug).
  // mongoAcademic is declared outside the branch only because shutdown needs it.
  let mongoAcademic: MongoAcademicStore | null = null;
  let mongoAcademicEvidence: MongoAcademicEvidenceStore | MikroAcademicEvidenceStore | null = null;
  let academicService: AcademicService | undefined;
  let academicEvidence: AcademicEvidenceRepository | undefined;
  let researchWorkspaceService: ResearchWorkspaceService | undefined;
  let manuscriptDocxService: ManuscriptDocxService | undefined;
  let researchApprovals: ResearchApprovalService | undefined;
  let experimentRunner: ResearchExperimentRunner | undefined;
  // validation/analysis are also consumed by the HTTP research surface below;
  // declared here (outside the branch) so buildServer can receive them.
  let researchValidation: ResearchValidationService | undefined;
  let researchGateService: ResearchStageGateService | undefined;
  let researchAdvisorService: ResearchAdvisorService | undefined;
  let researchNotifications: ResearchNotificationService | undefined;
  let submissionPackageService: SubmissionPackageService | undefined;
  let researchAutopilot: ResearchAutopilotService | undefined;
  let projectPurgeService: ProjectPurgeService | undefined;
  let documentVersionsService: DocumentVersionService | undefined;
  let reviewResponseService: ReviewResponseService | undefined;
  let mongoRevisions: MongoResearchDocumentRevisionRepository | null = null;
  let autopilotRepository: ResearchAutopilotRepository | undefined;
  let mongoAutopilot: MongoResearchAutopilotRepository | null = null;
  let autopilotTimer: NodeJS.Timeout | undefined;
  let aiTaskRepository: AiTaskRepository | undefined;
  let mongoAiTasks: MongoAiTaskRepository | null = null;
  let aiTaskService: AiTaskService | undefined;
  let aiTaskRunner: AiTaskRunner | undefined;
  let aiTaskScheduler: AiTaskScheduler | undefined;
  let mongoNotifications: MongoAcademicNotificationRepository | null = null;
  let researchAnalysis: ResearchAnalysisService | undefined;
  // Research Mongo clients closed on shutdown; route deps
  // are built inside the academic branch and handed to buildServer below.
  let mongoArtifacts: MongoResearchArtifactsStore | null = null;
  let mongoScreening: MongoResearchScreeningStore | null = null;
  let mongoMembers: MongoProjectMemberRepository | null = null;
  let mongoComments: MongoProjectCommentRepository | null = null;
  let mongoShares: MongoProjectShareRepository | null = null;
  let academicReviewDeps: AcademicReviewRouteDeps | undefined;
  let researchCollabDeps: ResearchCollabRouteDeps | undefined;
  let academicLibraryDeps: AcademicLibraryRouteDeps | undefined;
  let academicWritingDeps: AcademicWritingRouteDeps | undefined;
  let academicAdviceDeps: AcademicAdviceRouteDeps | undefined;
  let academicAiDeps: AcademicAiRouteDeps | undefined;
  if (config.academic.enabled) {
    mongoAcademic = mongo ? await MongoAcademicStore.connect(mongo) : null;
    if (!mongoAcademic) {
      log.warn("[BOOT] academic store: memory fallback (mongodb unreachable/unconfigured) — research data is lost on restart");
    }
    // One adapter instance backs all three tools: projects/literature/documents/
    // events are separate contracts over the same record model, so sharing it keeps
    // the three tool views consistent by construction.
    const academic = mongoAcademic ?? new MemoryAcademicStore();
    // The only literature network client; built here (not inside the tool) so the
    // injectable fetch/timeout stay a composition-root concern.
    const literatureClient = createLiteratureClient();
    // Registration must happen before the HTTP server accepts traffic: the agent
    // runtime resolves tool names per invocation and silently skips unknown ones,
    // so a missing registration degrades into an agent with fewer tools instead of
    // throwing. The academic agent itself is constructed in section 4 from the
    // manifest roster.
    registry.register(createAcademicLiteratureTool({ literature: academic, projects: academic, events: academic, client: literatureClient }));
    // Evidence layer (datasets + analysis runs): durable in its own Mongo
    // collection (academic_runs); a failed connect degrades to the in-process store
    // with an explicit warning, same policy as the project store above.
    if (mongo) {
      if (orm) {
        mongoAcademicEvidence = await MikroAcademicEvidenceStore.connect(orm);
        if (!mongoAcademicEvidence) {
          log.warn("[BOOT] MikroORM unavailable — falling back to the direct MongoDB driver");
        }
      }
      mongoAcademicEvidence ??= await MongoAcademicEvidenceStore.connect(mongo);
    }
    if (!mongoAcademicEvidence) {
      log.warn("[BOOT] academic evidence store: memory fallback (mongodb unreachable/unconfigured) — run records are lost on restart");
    }
    const evidence = mongoAcademicEvidence ?? new MemoryAcademicEvidenceStore();
    academicEvidence = evidence;
    registry.register(createAcademicEvidenceTool({ runs: evidence, projects: academic, events: academic }));
    researchValidation = new ResearchValidationService(academic, academic, academic, evidence);
    registry.register(createAcademicValidationTool(researchValidation));
    // Stage gates + plan auto-completion : the project tool and
    // the /gates REST endpoints share this one service.
    const researchGates = new ResearchStageGateService({
      projects: academic,
      documents: academic,
      literature: academic,
      events: academic,
      evidence,
      validation: researchValidation,
    });
    const researchAdvisor = new ResearchAdvisorService({
      projects: academic,
      documents: academic,
      literature: academic,
      gates: researchGates,
      evidence,
      validation: researchValidation,
    });
    researchAdvisorService = researchAdvisor;
    registry.register(
      createAcademicProjectTool({
        projects: academic,
        events: academic,
        literature: academic,
        documents: academic,
        gates: researchGates,
        advisor: researchAdvisor,
      }),
    );
    researchGateService = researchGates;
    let approvalRepo: ResearchApprovalRepository = new MemoryResearchApprovalRepository();
    if (mongo) {
      const mongoApprovals = await MongoResearchApprovalRepository.connect(mongo);
      if (mongoApprovals) approvalRepo = mongoApprovals;
      else log.warn("[BOOT] research approvals: memory fallback (mongodb unreachable)");
    }
    // Second argument = event sink: approval requested/decided/expired/consumed
    // rows land in the project event stream (audit trail, research).
    // In-app notifications : approval / experiment / validation events feed
    // the workbench bell. Best-effort; a storage failure never blocks the action.
    let notificationRepo: AcademicNotificationRepository = new MemoryAcademicNotificationRepository();
    if (mongo) {
      mongoNotifications = await MongoAcademicNotificationRepository.connect(mongo);
      if (mongoNotifications) notificationRepo = mongoNotifications;
      else log.warn("[BOOT] research notifications: memory fallback (mongodb unreachable)");
    }
    researchNotifications = new ResearchNotificationService(notificationRepo);
    let autopilotRepo: ResearchAutopilotRepository = new MemoryResearchAutopilotRepository();
    if (mongo) {
      mongoAutopilot = await MongoResearchAutopilotRepository.connect(mongo);
      if (mongoAutopilot) autopilotRepo = mongoAutopilot;
      else log.warn("[BOOT] research autopilot: memory fallback (mongodb unreachable)");
    }
    autopilotRepository = autopilotRepo;
    researchAutopilot = new ResearchAutopilotService({
      settings: autopilotRepo,
      projects: academic,
      gates: researchGates,
      advisor: researchAdvisor,
      notifications: researchNotifications,
    });
    const autopilotConfig = config.academic.autopilot ?? { enabled: false, intervalMs: 900_000 };
    if (autopilotConfig.enabled) {
      const autopilot = researchAutopilot;
      const repo = autopilotRepo;
      autopilotTimer = setInterval(() => {
        void (async () => {
          try {
            const rows = await repo.listActive();
            for (const row of rows) {
              try {
                await autopilot.tick(row.uid, row.projectId);
              } catch (err) {
                log.warn("[AUTOPILOT] tick failed project=" + row.projectId + ": " + (err instanceof Error ? err.message : err));
              }
            }
          } catch (err) {
            log.warn("[AUTOPILOT] scheduler sweep failed: " + (err instanceof Error ? err.message : err));
          }
        })();
      }, autopilotConfig.intervalMs);
      autopilotTimer.unref();
    }
    const approvalsService = new ResearchApprovalService(approvalRepo, academic);
    researchApprovals = approvalsService;
    researchExecutionGuard = async (ctx) => {
      const uid = ctx.uid;
      const projectId = ctx.academicProjectId;
      if (!uid || !projectId) return undefined;
      try {
        if (await approvalsService.isApproved(uid, projectId, "experiment")) return undefined;
        const rows = await approvalsService.list(uid, projectId);
        const pending = rows.find((a) => a.kind === "experiment" && a.status === "pending");
        return (
          "科研项目内的代码执行需要人工审批。请先调用 research_approval(action=request, kind=experiment) 创建审批；" +
          "用户在工作台「审批」Tab 批准后再执行。" +
          (pending ? "\n当前待审批 approval_id=" + pending.id : "")
        );
      } catch {
        return "审批状态检查失败，已拦截本次代码执行；请稍后重试。";
      }
    };
    registry.register(createResearchApprovalTool(approvalsService));
    let workspaceRepo: ResearchWorkspaceRepository = new MemoryResearchWorkspaceRepository();
    if (mongo) {
      const mongoWorkspaces = await MongoResearchWorkspaceRepository.connect(mongo);
      if (mongoWorkspaces) workspaceRepo = mongoWorkspaces;
      else log.warn("[BOOT] research workspaces: memory fallback (mongodb unreachable)");
    }
    const researchWorkspaces = new ResearchWorkspaceService(workspaceRepo, appCloud);
    researchWorkspaceService = researchWorkspaces;
    registry.register(createResearchWorkspaceTool(researchWorkspaces));
    // Figures/tables repository: created before the Word and
    // REST writing services so both can resolve [[fig:key]] / [[table:key]]
    // references. Mongo first, in-process fallback (same policy as the other
    // research stores).
    let figuresStore: ResearchFigureRepository = new MemoryResearchArtifactsStore();
    if (mongo) {
      mongoArtifacts = await MongoResearchArtifactsStore.connect(mongo);
      if (mongoArtifacts) figuresStore = mongoArtifacts;
      else log.warn("[BOOT] research artifacts: memory fallback (mongodb unreachable)");
    }
    // Word import/export (app-ts/src/services/research/manuscript-docx.ts): renders .docx and round-trips
    // it through the project cloud drive (05_论文). Built here because it needs
    // both the cloud M2M client and the workspace folder mapping; the agent tool
    // and the /academic/* Word routes share this one instance.
    manuscriptDocxService = new ManuscriptDocxService({
      documents: academic,
      projects: academic,
      workspace: researchWorkspaces,
      cloud: appCloud,
      validation: researchValidation,
      literature: academic,
      figures: figuresStore,
    });
    let revisionRepo: ResearchDocumentRevisionRepository = new MemoryResearchDocumentRevisionRepository();
    if (mongo) {
      mongoRevisions = await MongoResearchDocumentRevisionRepository.connect(mongo);
      if (mongoRevisions) revisionRepo = mongoRevisions;
      else log.warn("[BOOT] document revisions: memory fallback (mongodb unreachable)");
    }
    documentVersionsService = new DocumentVersionService({ revisions: revisionRepo, documents: academic });
    reviewResponseService = new ReviewResponseService({ documents: academic, events: academic });
    registry.register(
      createAcademicManuscriptTool({
        documents: academic,
        projects: academic,
        events: academic,
        docx: manuscriptDocxService,
        validation: researchValidation,
        literature: academic,
        versions: documentVersionsService,
        // submission is a one-shot human-approved action (approval v2)
        approvals: approvalsService,
        // Conversation uploads → manuscript template: the Word a user uploaded
        // in chat keeps its original binary in attachment storage, so import_docx
        // can reuse it without asking for a second upload.
        sessionDocs,
        sessionFiles: chatImages,
      }),
    );
    const retentionTimer = setInterval(() => {
      void researchWorkspaces
        .cleanupTemporary(config.academic.retentionTempDays)
        .then((r) => {
          if (r.deleted > 0) log.info("[RETENTION] temporary research files deleted=" + r.deleted + " scanned=" + r.scanned);
        })
        .catch((err) => log.warn("[RETENTION] sweep failed: " + (err instanceof Error ? err.message : err)));
    }, Math.max(60_000, config.academic.retentionSweepMs));
    retentionTimer.unref();
    researchAnalysis = new ResearchAnalysisService(academic, evidence, academic, researchWorkspaces);
    registry.register(createAcademicAnalysisTool(researchAnalysis));
    let experimentRepo: ResearchExperimentRepository = new MemoryResearchExperimentRepository();
    if (mongo) {
      const mongoExperiments = await MongoResearchExperimentRepository.connect(mongo);
      if (mongoExperiments) experimentRepo = mongoExperiments;
      else log.warn("[BOOT] research experiments: memory fallback (mongodb unreachable)");
    }
    experimentRunner = new ResearchExperimentRunner(
      experimentRepo,
      codeExec,
      config.academic.experiments.maxConcurrent,
      // audit sink: experiment.queued/started/finished/interrupted/callback land
      // in the project event stream
      academic,
    );
    experimentRunner.setArtifactSink(async (exp) => {
      if (!researchWorkspaceService || !academicEvidence) return;
      const files: Array<{ name: string; sizeBytes?: number; sha256?: string }> = [];
      const upload = async (name: string, content: string, mime = "text/plain; charset=utf-8") => {
        const result = await researchWorkspaceService!.uploadFile(
          exp.uid,
          exp.projectId,
          "results",
          name,
          new TextEncoder().encode(content),
          mime,
        );
        files.push({ name: result.name, sizeBytes: result.size, ...(result.sha256 ? { sha256: result.sha256 } : {}) });
      };
      // Date + experiment id prefix: temporary data is archived per experiment
      // batch, and multiple experiments never overwrite each other's logs.
      const batch = new Date(exp.createdAt).toISOString().slice(0, 10);
      const prefix = batch + "__" + exp.id + "__";
      // Logs stay on the experiment record / log system — never mirrored into
      // the user's cloud drive (policy: cloud holds code/results, not logs).
      // Strip the log previews (and log-artifact metadata) from the archived
      // experiment.json too, so no log text reaches the drive indirectly.
      const cloudExperiment = {
        ...exp,
        stdoutPreview: undefined,
        stderrPreview: undefined,
        artifacts: (exp.artifacts ?? []).filter((artifact) => !isLogLikeFileName(artifact.name)),
      };
      await upload(prefix + "experiment.json", JSON.stringify(cloudExperiment, null, 2), "application/json");
      // Sandbox artifacts (figures/data): fetch the short-lived presigned URL and
      // archive the bytes in 04_结果 so results survive the sandbox lease. Files
      // whose URL is missing/expired stay as metadata on the run record.
      for (const artifact of exp.artifacts ?? []) {
        try {
          assertCloudFileAllowed(artifact.name, "application/octet-stream");
        } catch (err) {
          log.info(
            "[EXPERIMENT] artifact skipped by cloud policy id=" + exp.id + " name=" + artifact.name + ": " +
              (err instanceof Error ? err.message : err),
          );
          continue;
        }
        if (!artifact.url) {
          files.push({
            name: artifact.name,
            ...(artifact.sizeBytes !== undefined ? { sizeBytes: artifact.sizeBytes } : {}),
            ...(artifact.sha256 ? { sha256: artifact.sha256 } : {}),
          });
          continue;
        }
        try {
          const response = await fetch(artifact.url, { signal: AbortSignal.timeout(15_000) });
          if (!response.ok) throw new Error("HTTP " + response.status);
          const bytes = new Uint8Array(await response.arrayBuffer());
          if (bytes.byteLength > 20 * 1024 * 1024) throw new Error("artifact too large");
          // Extension-less native/bytecode payloads are still executables.
          assertCloudBytesAllowed(artifact.name, bytes, "application/octet-stream");
          const saved = await researchWorkspaceService!.uploadFile(
            exp.uid,
            exp.projectId,
            "results",
            prefix + artifact.name,
            bytes,
            "application/octet-stream",
          );
          files.push({ name: saved.name, sizeBytes: saved.size, ...(saved.sha256 ? { sha256: saved.sha256 } : {}) });
        } catch (err) {
          log.warn(
            "[EXPERIMENT] artifact fetch failed id=" + exp.id + " name=" + artifact.name + ": " +
              (err instanceof Error ? err.message : err),
          );
          files.push({
            name: artifact.name,
            ...(artifact.sizeBytes !== undefined ? { sizeBytes: artifact.sizeBytes } : {}),
            ...(artifact.sha256 ? { sha256: artifact.sha256 } : {}),
          });
        }
      }
      await academicEvidence!.recordRun(exp.uid, exp.projectId, {
        name: exp.title ?? ("experiment " + exp.id),
        language: exp.language,
        script: exp.code,
        ...(exp.status === "succeeded" || exp.status === "failed" || exp.status === "interrupted"
          ? { status: exp.status === "succeeded" ? "succeeded" : exp.status === "interrupted" ? "timed_out" : "failed" }
          : {}),
        ...(exp.exitCode !== undefined ? { exitCode: exp.exitCode } : {}),
        ...(exp.stdoutPreview ? { stdoutPreview: exp.stdoutPreview } : {}),
        ...(exp.stderrPreview ? { stderrPreview: exp.stderrPreview } : {}),
        artifacts: files,
        ...(exp.startedAt !== undefined ? { startedAt: exp.startedAt } : {}),
        ...(exp.endedAt !== undefined ? { finishedAt: exp.endedAt } : {}),
      });
    });
    registry.register(createAcademicExperimentTool(experimentRunner, academic, approvalsService, quota));
    // One repository instance backs both the agent tools and the /academic/* REST
    // surface, so chat edits and the workbench UI observe the same state.
    projectPurgeService = new ProjectPurgeService({
      projects: academic,
      literature: academic,
      documents: academic,
      events: academic,
      evidence,
      approvals: approvalRepo,
      experiments: experimentRepo,
      revisions: revisionRepo,
      notifications: notificationRepo,
      autopilot: autopilotRepo,
      workspaces: workspaceRepo,
      // planRuns 在学术块之后初始化；闭包在真正 purge 时才读取。
      planRuns: {
        removeByProject: (uid, projectId) => planRuns.removeByProject(uid, projectId),
      },
      sandboxLeases: new SandboxLeaseReleaser({
        enabled: config.sandbox.enabled,
        baseUrl: config.sandbox.baseUrl,
        apiKey: config.sandbox.apiKey,
        timeoutMs: Math.min(config.sandbox.timeoutMs, 10_000),
      }),
    });
    academicService = new AcademicService({
      projects: academic,
      literature: academic,
      documents: academic,
      events: academic,
      client: literatureClient,
      validation: researchValidation,
      gates: researchGateService,
      purge: projectPurgeService,
      figures: figuresStore,
    });
    submissionPackageService = new SubmissionPackageService({
      academic: academicService,
      docx: manuscriptDocxService!,
      validation: researchValidation,
      approvals: researchApprovals,
    });
    // ---- research review & collaboration layer -----------------------------
    // figuresStore was created above (writing services need it before the REST
    // assembly); the remaining research stores follow the same Mongo-first policy.
    let screeningStore: SavedSearchRepository & ScreeningRepository =
      new MemoryResearchScreeningStore();
    if (mongo) {
      mongoScreening = await MongoResearchScreeningStore.connect(mongo);
      if (mongoScreening) screeningStore = mongoScreening;
      else log.warn("[BOOT] research screening: memory fallback (mongodb unreachable)");
    }
    let memberRepo: ProjectMemberRepository = new MemoryProjectMemberRepository();
    let commentRepo: ProjectCommentRepository = new MemoryProjectCommentRepository();
    let shareRepo: ProjectShareRepository = new MemoryProjectShareRepository();
    if (mongo) {
      const [members, comments, shares] = await Promise.all([
        MongoProjectMemberRepository.connect(mongo),
        MongoProjectCommentRepository.connect(mongo),
        MongoProjectShareRepository.connect(mongo),
      ]);
      mongoMembers = members;
      mongoComments = comments;
      mongoShares = shares;
      if (members) memberRepo = members;
      if (comments) commentRepo = comments;
      if (shares) shareRepo = shares;
      if (!members || !comments || !shares) {
        log.warn("[BOOT] research collab: memory fallback (mongodb unreachable)");
      }
    }
    const p1p2 = config.academic.p1p2;
    // First occurrence wins; the config may list the same source in both p1p2
    // and the literature section (the defaults do).
    const configuredSources: LiteratureSource[] = [
      ...new Set(
        [...(p1p2?.sources ?? []), ...(config.academic.literature.defaultSources ?? [])].filter(
          isLiteratureSource,
        ),
      ),
    ];
    const defaultSources: LiteratureSource[] =
      configuredSources.length > 0 ? configuredSources : ["crossref", "openalex"];
    const savedSearchService = new SavedSearchService({
      savedSearches: screeningStore,
      projects: academic,
      literature: academic,
      client: literatureClient,
      events: academic,
      defaultSources,
      maxResults: config.academic.literature.maxResults,
    });
    const screeningService =
      p1p2?.screening === false
        ? undefined
        : new ScreeningService({
            screening: screeningStore,
            projects: academic,
            literature: academic,
            events: academic,
          });
    const narrativeReviewService = new NarrativeReviewService({
      projects: academic,
      literature: academic,
      events: academic,
    });
    const collabService =
      p1p2?.collab === false
        ? undefined
        : new CollabService({
            projects: academic,
            members: memberRepo,
            comments: commentRepo,
            shares: shareRepo,
            documents: academic,
            literature: academic,
            events: academic,
            defaultShareTtlHours: 168,
          });
    const llmAutopilotConfig = p1p2?.llmAutopilot;
    const llmAutopilotService = new LlmAutopilotService({
      projects: academic,
      literature: academic,
      events: academic,
      gates: researchGates,
      config: {
        enabled: llmAutopilotConfig?.enabled !== false,
        mode: llmAutopilotConfig?.mode === "off" ? "off" : "suggest",
        budget: Math.min(100, Math.max(1, Math.trunc(Number(llmAutopilotConfig?.budget ?? 10)) || 10)),
        maxSuggestions: Math.min(
          5,
          Math.max(1, Math.trunc(Number(llmAutopilotConfig?.maxSuggestions ?? 5)) || 5),
        ),
      },
    });
    academicReviewDeps = {
      savedSearch: savedSearchService,
      ...(screeningService ? { screening: screeningService } : {}),
      narrativeReview: narrativeReviewService,
      autopilotLlm: llmAutopilotService,
      literatureClient,
    };
    if (collabService) researchCollabDeps = { collab: collabService };
    // Global literature library: cross-project aggregation,
    // BibTeX/RIS/CSL import/export and copy between projects. Switched by
    // academic.p1p2.globalLibrary (default on; read through a widened cast so a
    // config overlay without the key still boots on an older type).
    const globalLibraryEnabled =
      (config.academic.p1p2 as typeof config.academic.p1p2 & { globalLibrary?: boolean } | undefined)
        ?.globalLibrary !== false;
    if (globalLibraryEnabled) {
      academicLibraryDeps = {
        library: new GlobalLibraryService({ projects: academic, literature: academic }),
      };
    }
    // Writing backend: services assembled once here; the
    // compliance/language-check services read the academic repositories (and the
    // figure repository), PDF export reuses the single office renderer.
    const complianceService = new ResearchComplianceService({
      documents: academic,
      projects: academic,
      literature: academic,
      figures: figuresStore,
    });
    const languageCheckService = new LanguageCheckService({
      documents: academic,
      projects: academic,
      literature: academic,
    });
    const pdfExportService = new PdfExportService({ renderer: officeRenderer });
    // LLM review simulation: enabled by default only when the gateway key exists
    // (the service itself answers 503 with a readable message when unavailable).
    const reviewerSimulationService = new ReviewerSimulationService({
      documents: academic,
      projects: academic,
    });
    // AI-generated stage advice (the workbench card is read-only; this service is
    // the only writer). Persisted on project.advice[stage] with an audit event.
    const stageAdviceService = new StageAdviceService({
      projects: academic,
      literature: academic,
      documents: academic,
      events: academic,
      ...(researchGateService ? { gates: researchGateService } : {}),
    });
    academicAdviceDeps = { advice: stageAdviceService };
    // Research Copilot: read-only AI suggestions over the same
    // project/literature/document repositories. Configured by
    // academic.p1p2.aiCopilot.enabled (default on); a missing gateway key is NOT
    // fatal here — the service answers 503 per request with a readable message.
    const aiCopilotConfig = (p1p2 as typeof p1p2 & { aiCopilot?: { enabled?: boolean } } | undefined)?.aiCopilot;
    if (aiCopilotConfig?.enabled !== false) {
      academicAiDeps = {
        copilot: new ResearchCopilotService({
          projects: academic,
          literature: academic,
          documents: academic,
          screening: screeningStore,
          // DOI → abstract auto-complete reuses the single literature
          // client already built for the academic tools (no second HTTP stack).
          client: literatureClient,
        }),
      };
    }
    academicWritingDeps = {
      academic: academicService,
      figures: figuresStore,
      compliance: complianceService,
      reviewerSimulation: reviewerSimulationService,
      languageCheck: languageCheckService,
      pdfExport: pdfExportService,
      ...(manuscriptDocxService ? { manuscriptDocx: manuscriptDocxService } : {}),
      ...(quota ? { quota } : {}),
    };
    log.info(`[BOOT] academic tools registered (store=${mongoAcademic ? "mongodb" : "memory"})`);
  } else {
    // Nothing is registered, so section 4 does not create the academic sub-agent
    // either and delegate_to_agent reports it as unavailable.
    log.info("[BOOT] academic disabled — academic tools/agent not registered");
  }
  // MCP dynamic tool bridge (src/mcp/): the app-content-mcp server OWNS its
  // board tools — discovered via tools/list and registered verbatim. Only the
  // board 6 are bridged (includeToolNames): note/quiz wrappers above talk to the
  // same server, so bridging all 12 tools would collide on names.
  let boardCompletion: BoardCompletionService | undefined;
  if (contentMcp) {
    // discoveryUid="1"：service-mode 网关要求正整数 X-Uid（uid<=0 拒绝），boot
    // 发现无用户会话；tools/list 只返回工具元数据不触达上游，真实调用仍按会话
    // uid 走 X-Uid
    const registered = await registerMcpTools(registry, contentMcp, {
      maxContentChars: config.contentMcp.maxContentChars,
      discovery: config.contentMcp.discovery,
      discoveryUid: "1",
      includeToolNames: CONTENT_MCP_BOARD_TOOL_NAMES,
    });
    log.info(`[BOOT] board MCP tools registered: ${registered}/${CONTENT_MCP_BOARD_TOOL_NAMES.length} (content MCP)`);
    // /chat/board/complete reuses the same service-mode client (GET board + one
    // structured LLM call); route is registered only when this block ran.
    boardCompletion = new BoardCompletionService({
      client: contentMcp,
      completionModel: config.contentMcp.completionModel,
    });
  } else {
    log.info("[BOOT] board MCP disabled — board tools not registered");
  }

  // Third-party MCP servers declared in config (externalMcp.servers): each
  // server owns its tools and names are prefixed mcp_<server>__ so multiple
  // servers cannot collide. A failed discovery degrades to zero tools for that
  // server and never blocks boot.
  const externalToolNames: string[] = [];
  if (config.externalMcp.enabled) {
    for (const server of config.externalMcp.servers ?? []) {
      if (!server.enabled || !server.url) continue;
      const prefix = "mcp_" + server.name.replace(/[^a-zA-Z0-9_]/g, "_").toLowerCase() + "__";
      try {
        const client = new McpClient({
          name: server.name,
          url: server.url,
          timeoutMs: server.timeoutMs,
          maxResponseBytes: config.externalMcp.maxResponseBytes,
          defaultHeaders: server.headers ?? {},
        });
        const tools = await createMcpTools(client, {
          maxContentChars: config.externalMcp.maxContentChars,
          untrusted: true,
          toolPrefix: prefix,
          ...(server.includeTools.length > 0 ? { includeToolNames: server.includeTools } : {}),
          ...(server.discoveryUid ? { discoveryUid: server.discoveryUid } : {}),
        });
        for (const tool of tools) {
          registry.register(tool);
          externalToolNames.push(tool.name);
        }
        log.info(`[BOOT] external MCP ${server.name}: ${tools.length} tool(s) registered`);
      } catch (err) {
        log.warn(`[BOOT] external MCP ${server.name} failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  // Per-user third-party MCP connections (/mcp): the connections (URL + API
  // key) are user configuration stored in app-user's settings domain
  // (user_mcp_servers, AES-encrypted). app-ts only runs the MCP protocol and
  // reads the decrypted list through the internal M2M face. The generic
  // mcp_user_call tool and the prompt catalog are scoped to the current turn's
  // uid; the catalog read is fail-open so an app-user outage never breaks chat.
  let userMcpService: UserMcpBridge | undefined;
  const userMcpToolNames: string[] = [];
  if (config.userMcp.enabled) {
    userMcpService = new UserMcpBridge(createAppUserSettingsMcpClientFromConfig());
    registry.register(createUserMcpCallTool(userMcpService));
    userMcpToolNames.push("mcp_user_call");
    log.info("[BOOT] user MCP enabled (settings domain store; mcp_user_call)");
  } else {
    log.info("[BOOT] user MCP disabled");
  }
  const mcpCatalogService = userMcpService;

  const runtime = new AgentRuntime(() => registry.list());

  // 5. Context services: shared summary compression + per-agent persistent contexts.
  // Must be wired before agent creation (sub-agents take the binding).
  // (prompts were loaded in section 2.7 — the kg extractor renders at wiring time)
  const capabilities = new ModelCapabilityRegistry();
  capabilities.startBackgroundRefresh();
  const compression = new ContextCompressionService(sessions, messages, prompts, undefined, () => capabilities.get(config.llm.model).contextLength);
  let agentContext: AgentContextRepository = new MemoryAgentContextStore();
  let mongoAgentContexts: MongoAgentContextStore | null = null;
  if (mongo) {
    mongoAgentContexts = await MongoAgentContextStore.connect(mongo);
    if (mongoAgentContexts) agentContext = mongoAgentContexts;
    else log.warn("[BOOT] agent contexts: memory fallback (mongodb unreachable)");
  } else {
    log.warn("[BOOT] agent contexts: memory fallback (MONGO__URI not set)");
  }
  registry.register(createSummaryCheckpointsTool(sessions, agentContext));
  // Ordered derived state: bumping the session history version plus clearing
  // rolling summaries, agent contexts and stored session summaries.
  const derivedContext = new DerivedContextService(sessions, agentContext, summaries);
  const contextBinding: AgentContextBinding = {
    port: agentContext,
    sharedSummary: (id) => sessions.getSummary(id),
    compression,
    contextWindowTokens: (id) => capabilities.get(id).contextLength,
  };

  // 6. Agent orchestration: main is the only routing target; note/code/quiz/board are sub-agents reachable via delegate_to_agent
  // (memory recall happens in the context layer, not through agents)
  const orchestrator = new AgentOrchestrator(prompts);
  const lifecycle = new AgentLifecycleManager();
  // sub-agent roster comes from src/agent/manifest.ts — the single source shared
  // with each agent factory's self-description (no duplicated descriptions here)
  registry.register(createDelegateTool(lifecycle, SUB_AGENTS.map(({ name, description }) => ({ name, description }))));

  // Planner/supervisor DAG: main agent can define custom ReAct agents and a
  // topological plan graph; each node executes through the same lifecycle.
  let planRuns: PlanRunRepository = new MemoryPlanRunRepository();
  if (mongo) {
    const mongoPlanRuns = await MongoPlanRunRepository.connect(mongo);
    if (mongoPlanRuns) {
      planRuns = mongoPlanRuns;
      log.info("[BOOT] plan runs: mongodb");
    } else {
      log.warn("[BOOT] plan runs: memory fallback (mongodb unreachable)");
    }
  } else {
    log.warn("[BOOT] plan runs: memory fallback (MONGO__URI not set)");
  }
  const planEngine = new PlanRunEngine(planRuns);
  const planRunner = new PlanRunner({
    lifecycle,
    runtime,
    prompts,
    reflect: new ReflectService(prompts),
    engine: planEngine,
    // DAG 实验节点需要人工审批：
    // not run before the user approves it in the workbench. The runner pauses the
    // run (status "paused") and /chat/plans/:runId/resume continues afterwards.
    approvalGate: async (_node, input) => {
      const uid = input.uid;
      const projectId = input.academicProjectId;
      if (!researchApprovals || !uid || !projectId) return { approved: true };
      const approved = await researchApprovals.isApproved(uid, projectId, "experiment");
      return approved ? { approved: true } : { approved: false, reason: "科研实验需要人工审批" };
    },
    requestApproval: async (node, input) => {
      const uid = input.uid;
      const projectId = input.academicProjectId;
      if (!researchApprovals || !uid || !projectId) return undefined;
      try {
        const approval = await researchApprovals.request(
          uid,
          projectId,
          "experiment",
          "DAG 实验节点等待审批：" + node.title,
        );
        return approval.id;
      } catch {
        return undefined;
      }
    },
  });
  // Single resolver shared by the plan_and_run tool and the runner's validation
  // pass, so the academic pack added for research DAGs cannot drift between them.
  const planAllowedTools = resolvePlanAllowedTools(runtime.listToolDefs().map((tool) => tool.name));
  registry.register(createPlanAndRunTool(planRunner, SUB_AGENTS.map((a) => a.name), planAllowedTools));

  const hasKnowledgeData = async () => {
    const stats = await rag.getCollectionStats();
    return stats.available && stats.totalChunks > 0;
  };
  if (skillManager) {
    registry.register(createLoadSkillTool(skillManager));
    log.info("[BOOT] load_skill tool registered");
  }
  const mainAgent = createMainAgent(
    runtime,
    hasKnowledgeData,
    memoryStore,
    prompts,
    sessionDocs,
    (id) => sessions.getSummary(id),
    skillManager
      ? { indexSection: (uid) => skillManager.indexSection(uid), forcedSection: (uid, ids) => skillManager.forcedSection(uid, ids) }
      : undefined,
    [...userMcpToolNames, ...externalToolNames],
    mcpCatalogService ? (uid) => mcpCatalogService.catalog(uid) : undefined,
    (id) => capabilities.get(id).contextLength,
  );
  const noteAgent = createNoteAgent(runtime, prompts, contextBinding);
  // Chat turns: when the user explicitly selects a Coding Plan model in the
  // model picker, route to their own plan if app-user has one (VIP/SVIP,
  // enabled) and the daily coding_plan quota allows it. Every unavailable path
  // (no plan / non-VIP / 404 / 403 / 503 / quota exhausted) resolves undefined
  // → the platform gateway model (fail-open).
  const codingPlanResolver = createCodingPlanResolver({ plans: appAuth, quota });
  const codeAgent = createCodeAgent(runtime, prompts, contextBinding);
  const quizAgent = createQuizAgent(runtime, prompts, contextBinding);
  const boardAgent = createBoardAgent(runtime, prompts, contextBinding);
  lifecycle.register(mainAgent.name, () => mainAgent);
  lifecycle.register(noteAgent.name, () => noteAgent);
  lifecycle.register(codeAgent.name, () => codeAgent);
  lifecycle.register(quizAgent.name, () => quizAgent);
  lifecycle.register(boardAgent.name, () => boardAgent);
  orchestrator.register(mainAgent, true);

  const harness = new AgentHarness(registry, runtime, orchestrator, lifecycle);

  // 6. HTTP (+ model capability registry: OpenRouter metadata, background refresh;
  // OCR client for image documents, disabled unless OCR__ENABLED=true)
  // User-selectable chat models (config/model.json): loaded once here — the
  // picker (GET /chat/models) and per-turn validation share this exact catalog.
  // A broken/missing file degrades to the config.llm.model single entry.
  const chatModels = loadChatModels(config.llm.model);
  log.info(
    `[BOOT] chat models: default=${chatModels.default} count=${chatModels.models.length} file=${CHAT_MODELS_FILE}`,
  );
  const ocr: OcrClient = createOcrClientFromConfig(capabilities);
  log.info(`[BOOT] ocr: ${config.ocr.enabled ? `enabled model=${config.ocr.model}` : "disabled"}`);
  // Office reading pipeline: structure inspection for docx/xlsx/pptx plus visual
  // review (soffice -> PDF -> PNG -> vision model). Both degrade with an explicit
  // message when the image carries no LibreOffice or no vision model is set.
  const officeVisionModel =
    config.officeRender.visionModel.trim() !== "" ? config.officeRender.visionModel.trim() : config.ocr.model.trim();
  const officeVision: VisionReviewPort =
    config.officeRender.enabled && officeVisionModel !== ""
      ? new GatewayVisionReview({ model: officeVisionModel, timeoutMs: config.ocr.timeoutMs })
      : new DisabledVisionReview("未配置视觉模型（OFFICERENDER__VISION_MODEL 与 OCR__MODEL 均为空）");
  const officeDocuments = new OfficeDocumentService({
    cloud: appCloud,
    sessionDocs,
    sessionFiles: chatImages,
    renderer: officeRenderer,
    vision: officeVision,
    limits: {
      maxSourceBytes: config.officeExport.maxBytes,
      defaultPages: config.officeRender.defaultPages,
      maxPages: config.officeRender.maxPages,
      maxImages: config.officeRender.maxImages,
      renderTimeoutMs: config.officeRender.timeoutMs,
      dpi: config.officeRender.dpi,
      visionTimeoutMs: config.ocr.timeoutMs,
    },
  });
  registry.register(createOfficeInspectTool(officeDocuments));
  registry.register(createOfficeVisualCheckTool(officeDocuments));
  log.info(
    `[BOOT] office_inspect / office_visual_check registered (renderer=${officeRenderer.available ? "ready" : "unavailable"}, vision=${officeVision.enabled ? officeVisionModel : "disabled"})`,
  );
  const admission = getAdmissionQueue();
  log.info(
    admission
      ? `[BOOT] chat admission: maxConcurrent=${config.scheduling.maxConcurrent} queueMaxSize=${config.scheduling.queueMaxSize} timeoutMs=${config.scheduling.queueTimeoutMs}`
      : "[BOOT] chat admission: disabled",
  );
  // The workbench's "ask AI" link sends academic_project_id with the turn; this
  // resolver renders a controlled project section into the system prompt. A
  // missing/foreign project (or Mongo fallback) simply yields no section.
  const academicContextSection = academicService
    ? async (uid: string | undefined, projectId: string) => {
        if (uid === undefined) return undefined;
        try {
          const detail = await academicService!.getProject(uid, projectId);
          return buildAcademicSystemSection(prompts, {
            id: detail.project.id,
            title: detail.project.title,
            stage: detail.project.stage,
            literatureCount: detail.project.literatureCount,
            documentCount: detail.project.documentCount,
          });
        } catch {
          return undefined;
        }
      }
    : undefined;
  const chat = new ChatService(harness, sessions, messages, compression, (id, q) => {
    void generateTitle(sessions, prompts, id, q);
  }, admission, chatImages, quota, usageLedger, prompts, academicContextSection, (input) =>
    codingPlanResolver({ uid: input.uid, model: input.model }),
  tempWorkspaces,
  derivedContext,
  );
  // Per-user scheduled AI tasks (/ai-tasks): Mongo-backed repo + in-process
  // scheduler. Each run reuses ChatService in an isolated session; the memory
  // repo is the offline/test fallback (same pattern as the other stores).
  if (config.aiTasks.enabled) {
    aiTaskRepository = new MemoryAiTaskRepository();
    if (mongo) {
      mongoAiTasks = await MongoAiTaskRepository.connect(mongo);
      if (mongoAiTasks) aiTaskRepository = mongoAiTasks;
      else log.warn("[BOOT] ai tasks: memory fallback (mongodb unreachable)");
    } else {
      log.warn("[BOOT] ai tasks: memory fallback (MONGO__URI not set)");
    }
    aiTaskService = new AiTaskService(aiTaskRepository);
    aiTaskRunner = new AiTaskRunner(
      aiTaskRepository,
      chat,
      messages,
      config.aiTasks.timeoutMs,
      { sessions, messages },
    );
    aiTaskScheduler = new AiTaskScheduler(aiTaskRepository, aiTaskRunner, {
      intervalMs: config.aiTasks.intervalMs,
      maxConcurrent: config.aiTasks.maxConcurrent,
      maxRunsPerTick: config.aiTasks.maxRunsPerTick,
      leaseMs: config.aiTasks.leaseMs,
      tierOf: (uid) => resolveTier(uid),
    });
    aiTaskScheduler.start();
    log.info("[BOOT] ai tasks enabled (scheduler started)");
  } else {
    log.info("[BOOT] ai tasks disabled");
  }

  // Experiment completion callback: continue the same chat session with a
  // synthetic AI turn instead of making the model poll the sandbox.
  experimentRunner?.setCallback(async (exp) => {
    // In-app notification fires even for experiments submitted outside a chat
    // session (no AI callback turn in that case, but the user still sees it).
    void researchNotifications?.create({
      uid: exp.uid,
      projectId: exp.projectId,
      type: "experiment",
      title: "后台实验 " + exp.status + "：" + (exp.title ?? exp.language),
      ...(exp.error ? { body: exp.error.slice(0, 500) } : {}),
      link: "/research?project=" + encodeURIComponent(exp.projectId) + "&tab=experiments",
    });
    if (!exp.chatSessionId) return;
    const prompt =
      "【实验回调】后台实验 " + exp.id + " 已 " + exp.status +
      "。" + (exp.stdoutPreview ? "\nstdout 预览：\n" + exp.stdoutPreview.slice(0, 4000) : "") +
      (exp.stderrPreview ? "\nstderr 预览：\n" + exp.stderrPreview.slice(0, 2000) : "") +
      (exp.error ? "\n错误：" + exp.error : "") +
      "\n请读取该实验的 evidence，分析结果并继续当前科研任务；不要轮询实验状态。";
    const stream = chat.askStream({
      query: prompt,
      uid: exp.uid,
      sessionId: exp.chatSessionId,
      agentName: "main",
    });
    for await (const _frame of stream) {
    // Drain frames: the chat service persists the assistant message; no SSE
    // client is attached to this background turn.
    }
  });
  await experimentRunner?.reconcileInterrupted();
  const sessionSummary = new SessionSummaryService(sessions, messages, summaries, prompts);
  // Quiz AI orchestration: app-ts generates, app-quiz stores (internal key-auth route).
  // skills + ocr power 个性化出题（技能注入）与错题图片/文件出题（视觉转写）。
  // resume store = 断点续跑计划快照（自有库；Mongo 不可达降级进程内）。
  let quizResumeStore: QuizResumeStore = new MemoryQuizResumeStore();
  if (mongo) {
    const mongoResume = await MongoQuizResumeStore.connect(mongo);
    if (mongoResume) quizResumeStore = mongoResume;
    else log.warn("[BOOT] quiz resume plans: memory fallback (mongodb unreachable)");
  }
  // quota 必须注入 quizGen/quizGrade：会员档位限额（后台下发的 AI 额度方案）
  // 只在注入 QuotaService 后生效；缺省会静默回落 app-quiz 的单档旧端点——
  // 付费会员在出题/批改/错题图片出题上被按 free 档限额。
  const quizGen = new QuizGenerationService({
    appQuiz: appQuizClient,
    prompts,
    skills: skillManager
      ? { forcedSection: (uid, ids) => skillManager!.forcedSection(uid, ids) }
      : undefined,
    ocr,
    // 模型能力注册表：quizModel 确认支持视觉 → 错题图片原图直读（免 OCR 转写）；
    // 能力未知/文本档 → OCR 兜底。与路由层 /chat 的视觉闸门同一数据源。
    capabilities,
    resumeStore: quizResumeStore,
    quota,
  });
  const quizGrade = new QuizGradingService({ appQuiz: appQuizClient, quota });
  const researchMetrics = new ResearchMetrics();
  // Durable chat turns: background runner + replayable event log + completion
  // notifications. Mongo is preferred; memory keeps offline boots/tests working.
  let chatTurns: ChatTurnManager | undefined;
  let chatTurnNotifications: ChatTurnNotificationRepository | null = null;
  let chatTurnBus: TurnEventBus | null = null;
  if (config.chatTurns.enabled) {
    let turnRepo: ChatTurnRepository = new MemoryChatTurnRepository();
    let eventRepo: ChatTurnEventRepository = new MemoryChatTurnEventRepository();
    let notifRepo: ChatTurnNotificationRepository = new MemoryChatTurnNotificationRepository();
    if (mongo) {
      const [mongoTurns, mongoEvents, mongoNotifications] = await Promise.all([
        MongoChatTurnRepository.connect(mongo),
        MongoChatTurnEventRepository.connect(mongo, config.chatTurns.eventTtlHours),
        MongoChatTurnNotificationRepository.connect(mongo, config.chatTurns.retentionHours),
      ]);
      if (mongoTurns && mongoEvents && mongoNotifications) {
        turnRepo = mongoTurns;
        eventRepo = mongoEvents;
        notifRepo = mongoNotifications;
      } else {
        log.warn("[BOOT] chat turns: memory fallback (mongodb unreachable)");
      }
    } else {
      log.warn("[BOOT] chat turns: memory fallback (MONGO__URI not set)");
    }
    // Redis Stream fan-out only shortens cross-instance live latency; Mongo remains
    // the replay source of truth (null when Redis is unreachable).
    chatTurnBus = redisPair ? new TurnEventBus(redisPair) : null;
    chatTurns = new ChatTurnManager({ turns: turnRepo, events: eventRepo, notifications: notifRepo, chat, messages, bus: chatTurnBus });
    chatTurns.startReaper();
    chatTurnNotifications = notifRepo;
    log.info("[BOOT] chat turns enabled (durable turn runner + notifications)");
  } else {
    log.info("[BOOT] chat turns disabled (legacy inline SSE)");
  }

  const app = await buildServer({
    chat, harness, rag, sessionDocs, capabilities, chatModels, ocr,
    internalRag: { apiKey: config.internal.apiKey, service: ragIngestion },
    officeDocuments,
    chatStores: { sessions, messages },
    history: derivedContext,
    chatImages,
    chatTurns,
    chatTurnNotifications,
    quota,
    ledger: usageLedger,
    recon: reconJob,
    boardCompletion,
    summaries: sessionSummary,
    quizGen,
    quizGrade,
    skills: skillManager && skillStore ? { manager: skillManager, store: skillStore } : undefined,
    academic: academicService,
    academicReview: academicReviewDeps,
    researchCollab: researchCollabDeps,
    academicLibrary: academicLibraryDeps,
    academicWriting: academicWritingDeps,
    academicAdvice: academicAdviceDeps,
    academicAi: academicAiDeps,
    approvals: researchApprovals,
    manuscriptDocx: manuscriptDocxService,
    gates: researchGateService,
    advisor: researchAdvisorService,
    notifications: researchNotifications,
    submissionPackage: submissionPackageService,
    versions: documentVersionsService,
    reviewResponse: reviewResponseService,
    autopilot: researchAutopilot,
    aiTasks: aiTaskService && aiTaskRunner ? { tasks: aiTaskService, runner: aiTaskRunner } : undefined,
    userMcp: userMcpService,
    researchMetrics,
    // research workbench REST (experiments/evidence/validation/analysis/workspace):
    // registered only when every service was actually assembled (academic on).
    research:
      academicService &&
      experimentRunner &&
      academicEvidence &&
      researchValidation &&
      researchAnalysis &&
      researchWorkspaceService
        ? {
            experiments: experimentRunner,
            evidence: academicEvidence,
            validation: researchValidation,
            analysis: researchAnalysis,
            workspace: researchWorkspaceService,
          }
        : undefined,
    // sandbox panel proxy: always wired (disabled still answers { enabled:false }).
    sandbox: {
      enabled: config.sandbox.enabled,
      baseUrl: config.sandbox.baseUrl,
      apiKey: config.sandbox.apiKey,
    },
    plans: { engine: planEngine, runner: planRunner },
    planMetrics: () => planRunner.stats(),
  });

  // 7. 双账本对账 job（周期性，snapshot 进 /agent/runtime）
  reconJob.start();

  await app.listen({ host: config.server.host, port: config.server.port });
  log.info(`[BOOT] config layers: ${configSources.join(" -> ")}`);
  // scheme mirrors server.tls.enabled (internal TLS, stage 2)
  const scheme = config.server.tls.enabled ? "https" : "http";
  log.info(`[BOOT] app-ts listening on ${scheme}://${config.server.host}:${config.server.port}`);
  if (config.server.tls.enabled) {
    log.info(`[BOOT] internal TLS enabled cert=${config.server.tls.cert}`);
  }
  log.info(
    `[BOOT] gateway=${config.aiGateway.baseUrl} postgres=${config.postgres.host}:${config.postgres.port}/${config.postgres.database}`,
  );

  const shutdown = async (signal: string) => {
    log.info(`[BOOT] received ${signal}, shutting down`);
    await app.close();
    // Whole-program cleanup of scratch files (any turn still unwinding loses its
    // directory deliberately: the process is stopping).
    await tempWorkspaces.close();
    // Infra owns connection lifecycle: close the shared handles once.
    await closePostgres(postgres);
    chatTurnBus?.close();
    chatTurns?.stop();
    if (autopilotTimer) clearInterval(autopilotTimer);
    await redis?.close();
    await mongo?.close();
    await orm?.close(true);
    reconJob.stop();
    await shutdownTracing();
    await closeLogger();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  installProcessErrorHandlers(log, shutdown);
}
