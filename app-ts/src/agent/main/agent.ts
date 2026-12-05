import { createReactAgent } from "../react.js";
import { agentEntry } from "../manifest.js";
import type { AgentRuntime } from "../runtime.js";
import type { PromptRegistry } from "../prompts/loader.js";
import { buildMemorySection } from "../../context/memory.js";
import { buildSessionDocSection } from "../../context/session-docs.js";
import { buildConversationSection } from "../../context/conversation.js";
import type { MemoryRepository } from "../../repository/memory-store.js";
import type { SessionDocumentRepository } from "../../repository/session-docs.js";
import type { ConversationSummary } from "../../repository/persistence.js";
import type { SearchScope } from "../../context/types.js";
import type { AgentInvokeInput } from "../types.js";
import { config } from "../../config/index.js";
import { today } from "../../utils/datetime.js";
import { isMathIntent, isThreeDIntent } from "./math-intent.js";

/** Scope description for the prompt's "current state" section. */
function buildScopeLine(scope: SearchScope): string {
  const parts: string[] = [];
  if (scope.bvids && scope.bvids.length > 0) {
    parts.push(`限定视频范围：${scope.bvids.length} 个（已自动应用，无需重复检索）`);
  }
  if (scope.uploadUuids && scope.uploadUuids.length > 0) {
    // Include the UUIDs (bounded) so file-scoped chats can call cloud_doc_summary
    // directly instead of asking the user for an opaque identifier.
    const shown = scope.uploadUuids.slice(0, 5).join("、");
    const suffix = scope.uploadUuids.length > 5 ? " 等" : "";
    parts.push(
      `限定云盘文档范围：${scope.uploadUuids.length} 个（upload_uuid：${shown}${suffix}；涉及具体文件时可调用 cloud_doc_summary）`,
    );
  }
  if (scope.mediaIds && scope.mediaIds.length > 0) {
    parts.push(`限定视频分P范围：${scope.mediaIds.length} 个`);
  }
  // No scope is a fail-closed state, not "search everything": the vector collection is
  // shared across users, so vector_search refuses instead of widening to the whole corpus.
  return (
    parts.length > 0
      ? parts.join("；")
      : "检索范围：未指定（本轮无视频检索作用域，vector_search 会被拒绝；如问题依赖视频内容，请先让用户选择收藏夹/视频范围，或改用其他工具）"
  );
}

/**
 * Main agent: knowledge-base Q&A (the only orchestrator route target).
 * The loop is handled by the generic ReactAgent factory; tools = RAG retrieval + video browsing + save_memory.
 * System prompt lives in prompts/main.md (loaded into memory at startup);
 * memory recall and session-document recall are context-layer injection, not agents.
 */
export function createMainAgent(
  runtime: AgentRuntime,
  hasKnowledgeData: () => Promise<boolean>,
  memoryStore: MemoryRepository | undefined,
  prompts: PromptRegistry,
  sessionDocs?: SessionDocumentRepository,
  getSummary?: (sessionId: string) => Promise<ConversationSummary | undefined>,
  includeKgTool = false,
  /** skills facade (index/forced injection); absent = no SKILLS_SECTION */
  skills?: { indexSection: (uid: string) => Promise<string>; forcedSection: (uid: string, ids: string[]) => Promise<string> },
  /** Externally configured MCP tools (already prefixed) available to the main agent. */
  extraToolNames: readonly string[] = [],
  /** Per-user MCP catalog rendered into the prompt (never global tool names). */
  mcpCatalog?: (uid: string) => Promise<string>,
) {
  return createReactAgent({
    name: "main",
    description: agentEntry("main").description,
    runtime,
    toolNames: [
      "vector_search",
      "list_videos",
      "get_video_summaries",
      "save_memory",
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
      "plan",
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
      "docx_inspect",
      "office_export",
      "office_list_templates",
      "office_inspect",
      "office_visual_check",
      ...(includeKgTool ? ["kg_search"] : []),
      ...extraToolNames,
    ],
    purpose: "chat",
    async buildSystemPrompt(input: AgentInvokeInput) {
      const hasData = await hasKnowledgeData().catch(() => false);
      const memorySection = memoryStore
        ? await buildMemorySection(memoryStore, input.uid, input.query)
        : "";
      const sessionDocsSection = sessionDocs
        ? await buildSessionDocSection(sessionDocs, input.chatSessionId, input.query)
        : "";
      const conversationSection = getSummary
        ? await buildConversationSection(getSummary, input.chatSessionId)
        : "";
      let skillsSection = "";
      if (skills && input.uid !== undefined) {
        skillsSection = input.skillIds?.length
          ? await skills.forcedSection(input.uid, input.skillIds)
          : await skills.indexSection(input.uid);
      }
      const base = prompts.render("agents/main", {
        TODAY: today(), // local date in the configured timezone (UTC would be wrong 00:00–08:00 CST)
        KNOWLEDGE_STATUS: hasData ? "可用" : "暂无数据（如用户问知识库内容，请如实说明）",
        SCOPE_LINE: buildScopeLine(input.scope),
        CONVERSATION_SECTION: conversationSection,
        SESSION_DOCS_SECTION: sessionDocsSection,
        MEMORY_SECTION: memorySection,
        KG_SEARCH_SECTION: includeKgTool ? KG_SEARCH_SECTION : "",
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
      return input.extraSystem ? `${withMcp}\n\n# 用户附加指令\n${input.extraSystem}` : withMcp;
    },
  });
}

/** Prompt section teaching the kg_search tool usage — injected only when the
 * KG capability is wired (mirrors the Python prompt's conditional branch). */
export const KG_SEARCH_SECTION =
  '- **kg_search**：涉及实体关系、知识点关联的问题（"A 和 B 有什么关系/对比""X 这个概念在哪些视频里被讲到过"）优先调用；返回实体卡片（描述/关系/原文出处），可与 vector_search 互补使用。';
