import { createReactAgent } from "../react.js";
import { agentEntry } from "../manifest.js";
import type { AgentRuntime } from "../runtime.js";
import type { PromptRegistry } from "../prompts/loader.js";
import { buildMemorySection } from "../../context/memory.js";
import { buildSessionDocSection } from "../../context/session-docs.js";
import { buildConversationSection, summaryBudgetFor } from "../../context/conversation.js";
import type { MemoryRepository } from "../../repository/memory-store.js";
import type { SessionDocumentRepository } from "../../repository/session-docs.js";
import type { ConversationSummary } from "../../repository/persistence.js";
import type { SearchScope } from "../../context/types.js";
import type { AgentInvokeInput } from "../types.js";
import type { LanguageModel } from "ai";
import { config } from "../../config/index.js";
import { today } from "../../utils/datetime.js";
import { isMathIntent, isThreeDIntent } from "./math-intent.js";

/**
 * Scope description for the prompt's "current state" section.
 *
 * Default chat is a general-purpose agent: the absence of a file restriction
 * must not be described as "search scope = all cloud files", otherwise the
 * model tends to treat every question as cloud-drive RAG.
 */
export function buildScopeLine(scope: SearchScope): string {
  if (scope.uploadUuids && scope.uploadUuids.length > 0) {
    // Include the UUIDs (bounded) so file-scoped chats can call cloud_doc_summary
    // directly instead of asking the user for an opaque identifier.
    const shown = scope.uploadUuids.slice(0, 5).join("、");
    const suffix = scope.uploadUuids.length > 5 ? " 等" : "";
    return `当前文件限定：仅云盘检索限定在 ${scope.uploadUuids.length} 个文件（upload_uuid：${shown}${suffix}；其他工具不受限；涉及具体文件时可调用 cloud_doc_summary）`;
  }
  return "未限定云盘文件（通用助手模式）：按用户问题选择合适工具（云盘检索、联网搜索、笔记/白板、代码/沙箱、科研与可视化等），不要假定只能检索云盘或必须引用云盘来源";
}

/**
 * Main agent: general-purpose assistant (the only orchestrator route target).
 * Cloud-drive RAG is one knowledge source among many; the loop is handled by
 * the generic ReactAgent factory, with cloud/notes/web/code/office/academic tools.
 * System prompt lives in prompts/agents/main.md (loaded into memory at startup);
 * memory recall and session-document recall are context-layer injection, not agents.
 */
export function createMainAgent(
  runtime: AgentRuntime,
  hasKnowledgeData: () => Promise<boolean>,
  memoryStore: MemoryRepository | undefined,
  prompts: PromptRegistry,
  sessionDocs?: SessionDocumentRepository,
  getSummary?: (sessionId: string) => Promise<ConversationSummary | undefined>,
  /** skills facade (index/forced injection); absent = no SKILLS_SECTION */
  skills?: { indexSection: (uid: string) => Promise<string>; forcedSection: (uid: string, ids: string[]) => Promise<string> },
  /** Externally configured MCP tools (already prefixed) available to the main agent. */
  extraToolNames: readonly string[] = [],
  /** Per-user MCP catalog rendered into the prompt (never global tool names). */
  mcpCatalog?: (uid: string) => Promise<string>,
  modelWindow?: (modelId: string) => number | undefined,
) {
  return createReactAgent({
    name: "main",
    description: agentEntry("main").description,
    runtime,
    toolNames: [
      "vector_search",
      "cloud_grep",
      "save_memory",
      "list_memories",
      "summary_checkpoints",
      "update_memory",
      "delete_memory",
      "delegate_to_agent",
      "sandbox_bash",
      "sandbox_pwsh",
      "sandbox_grep",
      // Prompt line 44 tells the model to use run_code for real execution; the
      // tool exists for every agent, and research project chats are gated by the
      // injected execution guard (approved experiment required).
      "run_code",
      ...(config.academic.enabled
        ? ["academic_project", "academic_literature", "academic_manuscript", "academic_evidence", "academic_experiment", "academic_validation", "academic_analysis", "research_approval", "research_workspace"]
        : []),
      ...(config.agent.plan.enabled ? ["plan_and_run"] : []),
      "ask_user",
      "render_plot",
      "render_three",
      "render_diagram",
      "render_chart",
      "render_comparison",
      "fetch_webpage",
      "web_search",
      "list_notes",
      "get_note",
      "update_note",
      "save_note",
      "cloud_doc_summary",
      "cloud_file_read",
      "cloud_semantic_search",
      "cloud_similar_files",
      "cloud_save_code",
      "docx_inspect",
      "office_export",
      "office_list_templates",
      "office_inspect",
      "office_visual_check",
      ...extraToolNames,
    ],
    purpose: "chat",
    contextWindowTokens: modelWindow,
    async buildSystemPrompt(input: AgentInvokeInput, model: LanguageModel) {
      const hasData = await hasKnowledgeData().catch(() => false);
      const memorySection = memoryStore
        ? await buildMemorySection(memoryStore, input.uid, input.query)
        : "";
      const sessionDocsSection = sessionDocs
        ? await buildSessionDocSection(sessionDocs, input.chatSessionId, input.query)
        : "";
      let skillsSection = "";
      if (skills && input.uid !== undefined) {
        skillsSection = input.skillIds?.length
          ? await skills.forcedSection(input.uid, input.skillIds)
          : await skills.indexSection(input.uid);
      }
      const base = prompts.render("agents/main", {
        TODAY: today(), // local date in the configured timezone (UTC would be wrong 00:00–08:00 CST)
        KNOWLEDGE_STATUS: hasData ? "可用" : "暂无数据（如用户问云盘内容，请如实说明）",
        SCOPE_LINE: buildScopeLine(input.scope),
        CONVERSATION_SECTION: "",
        SESSION_DOCS_SECTION: sessionDocsSection,
        MEMORY_SECTION: memorySection,
        SKILLS_SECTION: skillsSection,
      });
      // Dedicated playbooks are injected only when the turn needs them: the math
      // prompt is comprehensive and would dilute non-math chats; the 3D prompt is
      // only relevant for spatial/three.js questions. Roster prompt stays short.
      const mathGuide = isMathIntent(input.query) ? prompts.render("render/math", {}) : "";
      const threeDGuide = isThreeDIntent(input.query) ? prompts.render("render/threejs", {}) : "";
      const renderGuides = [mathGuide, threeDGuide].filter(Boolean).join("\n\n");
      const withRenderGuides = renderGuides ? `${base}\n\n${renderGuides}` : base;
      const mcpSection =
        mcpCatalog && input.uid !== undefined
          ? await mcpCatalog(input.uid).catch(() => "")
          : "";
      const withMcp = mcpSection ? `${withRenderGuides}\n\n${mcpSection}` : withRenderGuides;
      // client-supplied system directives (OpenAI-compat endpoint) ride below our own prompt
      const withoutSummary = input.extraSystem ? `${withMcp}\n\n# 用户附加指令\n${input.extraSystem}` : withMcp;
      if (!getSummary || input.suppressDerivedContext) return withoutSummary;
      const modelId = typeof model === "string" ? model : model.modelId;
      const reportedWindow = modelWindow?.(modelId);
      const fallback = config.context.fallbackWindowTokens || 8192;
      const window = reportedWindow && Number.isFinite(reportedWindow) && reportedWindow > 0 ? reportedWindow : fallback;
      const fraction = config.context.summaryWindowFraction ?? 0.2;
      const reserve = config.context.reservedTokens ?? 4096;
      const historyText = input.history.map((message) => message.content).join("\n");
      const imageReserve = ((input.images?.length ?? 0) + input.history.reduce((sum, message) => sum + (message.images?.length ?? 0), 0)) * 1500;
      const used = Buffer.byteLength(withoutSummary + input.query + historyText, "utf8") + imageReserve;
      const budget = summaryBudgetFor(window, fraction, reserve, used);
      return withoutSummary + await buildConversationSection(getSummary, input.chatSessionId, budget);
    },
  });
}
