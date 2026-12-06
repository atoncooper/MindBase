/**
 * Research Copilot (plan/1.0.27): read-only AI assistance for the research
 * workbench.
 *
 * Five structured-output operations share one safety contract:
 * - READ-ONLY: nothing is persisted — no draft is written, no screening decision
 *   is recorded, no project/manuscript state changes. The workbench applies an
 *   accepted suggestion through the existing, explicitly-confirmed endpoints.
 * - GROUNDED: prompts are built solely from stored project / literature /
 *   manuscript data; the system prompt forbids inventing literature, data,
 *   results or citations.
 * - VALIDATED: every model answer is re-parsed by a zod schema; citation keys are
 *   checked against the project library (unknown keys are dropped and reported in
 *   missingCitations); review quotes must occur verbatim in the reviewed text.
 * - DEGRADATION: gateway missing (or an injected disabled switch) -> 503; model
 *   failure, malformed output or an empty result -> 502; an invalid request body
 *   -> 400; an unknown project/document/literature/section -> 404.
 *
 * Layer: service. Repositories are injected as read-only ports; the LLM call is
 * injectable (tests use a fake) and defaults to the platform gateway
 * (src/llm/provider.ts).
 */

import { generateObject } from "ai";
import type { LanguageModel } from "ai";
import { z } from "zod";
import { isAiGatewayConfigured } from "../../infra/ai-gateway.js";
import { createGatewayModel } from "../../llm/provider.js";
import { aiTelemetry } from "../../llm/tracing.js";
import {
  normalizeLiteratureSources,
  type LiteratureSource,
} from "../../clients/literature-client.js";
import {
  normalizeDoi,
  type AcademicDocument,
  type AcademicDocumentRepository,
  type AcademicLiteratureEntry,
  type AcademicLiteratureRepository,
  type AcademicProject,
  type AcademicProjectRepository,
  type AcademicSection,
} from "../../repository/academic.js";
import type { ScreeningDecisionValue, ScreeningRepository } from "../../repository/research-screening.js";
import { AcademicError } from "./academic.js";

// ---------------------------------------------------------------------------
// Result contracts (the UI types mirror these shapes)
// ---------------------------------------------------------------------------

/** One executable literature query (plan 1.0.27 item 1). */
export interface CopilotSearchQuery {
  /** short purpose label shown in the UI (e.g. "核心概念组合") */
  label: string;
  /** boolean query string to paste into the citation database */
  query: string;
  /** recommended sources, subset of LITERATURE_SOURCES */
  sources: LiteratureSource[];
  /** why this query is useful */
  reason: string;
}

/** POST /academic/projects/:projectId/ai/search-strategy result. */
export interface SearchStrategyResult {
  projectId: string;
  queries: CopilotSearchQuery[];
  notes: string;
  generatedAt: number;
}

/** POST /academic/projects/:projectId/ai/literature-summary result. */
export interface LiteratureSummaryResult {
  literatureId: string;
  citeKey: string;
  title: string;
  /** research question the paper addresses */
  problem: string;
  method: string;
  findings: string;
  limitations: string;
  /** relevance to this project's research question/objectives */
  relevance: string;
  /** true when only metadata/abstract were available (no full text in the library) */
  basedOnAbstracts: boolean;
  generatedAt: number;
}

/** One suggested screening decision (never persisted by this service). */
export interface CopilotScreeningSuggestion {
  literatureId: string;
  citeKey: string;
  title: string;
  decision: ScreeningDecisionValue;
  reason: string;
  /** 0-1 model confidence */
  confidence: number;
}

/** POST /academic/projects/:projectId/ai/screening-suggestions result. */
export interface ScreeningSuggestionsResult {
  projectId: string;
  suggestions: CopilotScreeningSuggestion[];
  /** criteria the model judged against (null = project never configured them) */
  criteria: { include: string[]; exclude: string[] } | null;
  generatedAt: number;
}

/** One manuscript problem found by the section review. */
export interface CopilotReviewIssue {
  severity: "high" | "medium" | "low";
  category: "logic" | "evidence" | "expression" | "citation" | "structure" | "other";
  /** verbatim excerpt of the reviewed text (omitted when the model quote cannot be found) */
  quote?: string;
  issue: string;
  suggestion: string;
}

/** One claim that needs a citation, with a search query to find it. */
export interface CopilotCitationGap {
  claim: string;
  query: string;
}

/** POST /academic/documents/:documentId/ai/review result. */
export interface DocumentReviewResult {
  documentId: string;
  title: string;
  /** present only when a single section was reviewed */
  sectionKey?: string;
  summary: string;
  issues: CopilotReviewIssue[];
  citationGaps: CopilotCitationGap[];
  generatedAt: number;
}

/** One citation recommendation, validated against the project library. */
export interface CopilotCitationSuggestion {
  citeKey: string;
  title: string;
  year?: number;
  reason: string;
}

/** POST /academic/documents/:documentId/ai/citation-suggestions result. */
export interface CitationSuggestionsResult {
  documentId: string;
  title: string;
  /** present only when a single section was used */
  sectionKey?: string;
  suggestions: CopilotCitationSuggestion[];
  /** citeKeys the model invented (not in the project library) and were dropped */
  missingCitations: string[];
  generatedAt: number;
}

/** The five operations exposed by the copilot. */
export const RESEARCH_COPILOT_OPERATIONS = [
  "search-strategy",
  "literature-summary",
  "screening-suggestions",
  "document-review",
  "citation-suggestions",
] as const;
/** One copilot operation (see RESEARCH_COPILOT_OPERATIONS). */
export type ResearchCopilotOperation = (typeof RESEARCH_COPILOT_OPERATIONS)[number];

/** UI-visible operation labels (used in error messages). */
export const RESEARCH_COPILOT_OPERATION_LABELS: Record<ResearchCopilotOperation, string> = {
  "search-strategy": "AI 检索式生成",
  "literature-summary": "AI 文献速读",
  "screening-suggestions": "AI 筛选建议",
  "document-review": "AI 章节审阅",
  "citation-suggestions": "AI 引用推荐",
};

/**
 * Shared system prompt: every operation is advisory-only and must stay grounded
 * in the data supplied in the prompt (never fabricated).
 */
export const COPILOT_SYSTEM_PROMPT =
  "你是 MindBase 科研工作台的 AI 研究副驾驶（Research Copilot），只在用户已保存的项目/文献/稿件数据基础上提供只读建议。\n" +
  "硬性规则：\n" +
  "1) 你只输出建议：不修改、不重写用户的稿件正文，不执行任何写操作（不保存草稿、不写入筛选结论、不改变项目或阶段状态）；\n" +
  "2) 严禁编造文献、作者、年份、期刊、DOI、引用键、数据、样本量或实验结果；只能使用提示中明确给出的信息；\n" +
  "3) 信息不足时明确写“信息不足/需人工确认”，不要用虚构内容补齐；\n" +
  "4) 引用只能使用提示中给出的 citeKey，不得发明新的 citeKey；\n" +
  "5) 输出语言与项目/稿件语言一致（中文内容用中文，英文内容用英文）。";

// ---------------------------------------------------------------------------
// Structured-output schemas (the model answer is re-validated against these)
// ---------------------------------------------------------------------------

const searchStrategySchema = z.object({
  queries: z
    .array(
      z.object({
        label: z.string().default(""),
        query: z.string().default(""),
        // a few models answer a comma list instead of an array; both are accepted
        sources: z.union([z.array(z.string()), z.string()]).default([]),
        reason: z.string().default(""),
      }),
    )
    .default([]),
  notes: z.string().default(""),
});

const literatureSummarySchema = z.object({
  problem: z.string().default(""),
  method: z.string().default(""),
  findings: z.string().default(""),
  limitations: z.string().default(""),
  relevance: z.string().default(""),
});

const screeningSuggestionsSchema = z.object({
  suggestions: z
    .array(
      z.object({
        literatureId: z.string().default(""),
        citeKey: z.string().default(""),
        decision: z.string().default("maybe"),
        reason: z.string().default(""),
        confidence: z.union([z.number(), z.string()]).nullish(),
      }),
    )
    .default([]),
});

const documentReviewSchema = z.object({
  summary: z.string().default(""),
  issues: z
    .array(
      z.object({
        severity: z.string().default("medium"),
        category: z.string().default("other"),
        quote: z.string().default(""),
        issue: z.string().default(""),
        suggestion: z.string().default(""),
      }),
    )
    .default([]),
  citationGaps: z
    .array(
      z.object({
        claim: z.string().default(""),
        query: z.string().default(""),
      }),
    )
    .default([]),
});

const citationSuggestionsSchema = z.object({
  suggestions: z
    .array(
      z.object({
        citeKey: z.string().default(""),
        reason: z.string().default(""),
      }),
    )
    .default([]),
});

type SearchStrategyModelOutput = z.infer<typeof searchStrategySchema>;
type LiteratureSummaryModelOutput = z.infer<typeof literatureSummarySchema>;
type ScreeningSuggestionsModelOutput = z.infer<typeof screeningSuggestionsSchema>;
type DocumentReviewModelOutput = z.infer<typeof documentReviewSchema>;
type CitationSuggestionsModelOutput = z.infer<typeof citationSuggestionsSchema>;

/** Injectable structured-output call (tests supply a stub; default = AI SDK generateObject). */
export type ResearchCopilotGenerator = (args: {
  operation: ResearchCopilotOperation;
  model: LanguageModel;
  system: string;
  prompt: string;
  uid: string;
}) => Promise<unknown>;

/** Telemetry function id per operation (LangSmith trace names). */
const TELEMETRY_FUNCTION_IDS: Record<ResearchCopilotOperation, string> = {
  "search-strategy": "academic.ai_search_strategy",
  "literature-summary": "academic.ai_literature_summary",
  "screening-suggestions": "academic.ai_screening_suggestions",
  "document-review": "academic.ai_document_review",
  "citation-suggestions": "academic.ai_citation_suggestions",
};

const defaultGenerator: ResearchCopilotGenerator = async (args) => {
  const common = {
    model: args.model,
    system: args.system,
    prompt: args.prompt,
    temperature: 0.2,
    maxRetries: 2,
    ...aiTelemetry(TELEMETRY_FUNCTION_IDS[args.operation], { operation: args.operation }),
  };
  switch (args.operation) {
    case "search-strategy":
      return (await generateObject({ ...common, schema: searchStrategySchema })).object;
    case "literature-summary":
      return (await generateObject({ ...common, schema: literatureSummarySchema })).object;
    case "screening-suggestions":
      return (await generateObject({ ...common, schema: screeningSuggestionsSchema })).object;
    case "document-review":
      return (await generateObject({ ...common, schema: documentReviewSchema })).object;
    case "citation-suggestions":
      return (await generateObject({ ...common, schema: citationSuggestionsSchema })).object;
  }
};

/** Injected ports; the composition root also decides whether the copilot is enabled. */
export interface ResearchCopilotDeps {
  projects: Pick<AcademicProjectRepository, "get">;
  literature: Pick<AcademicLiteratureRepository, "list" | "get">;
  documents: Pick<AcademicDocumentRepository, "getDocument">;
  /** optional read-only screening criteria (criteria are read, never written) */
  screening?: Pick<ScreeningRepository, "getCriteria">;
  /** injectable for tests; default = gateway generateObject */
  generate?: ResearchCopilotGenerator;
  /** injectable model (tests); default = gateway model */
  model?: LanguageModel;
  /** explicit enable switch; default = isAiGatewayConfigured() */
  enabled?: boolean;
  /** model id override (config model list); empty = config.llm.model */
  modelId?: string;
}

// ---------------------------------------------------------------------------
// Budgets
// ---------------------------------------------------------------------------

/** Hard cap on returned search queries (the prompt asks for 3-5). */
const MAX_SEARCH_QUERIES = 5;
/** Library entries included in the search-strategy prompt. */
const MAX_STRATEGY_LITERATURE = 30;
/** Library entries included in the citation-suggestion prompt. */
const MAX_CITATION_LITERATURE = 40;
/** Default (and max) literature entries scored in one screening batch. */
export const MAX_SCREENING_ITEMS = 20;
/** Section / document budgets for review prompts. */
const MAX_REVIEW_SECTION_CHARS = 8000;
const MAX_REVIEW_TOTAL_CHARS = 24000;
/** Abstract budget inside prompts (chars). */
const ABSTRACT_STRATEGY_CHARS = 200;
const ABSTRACT_SUMMARY_CHARS = 2000;
const ABSTRACT_SCREENING_CHARS = 700;
const ABSTRACT_CITATION_CHARS = 300;
/** Output budgets. */
const MAX_QUERY_CHARS = 600;
const MAX_QUERY_REASON_CHARS = 600;
const MAX_NOTES_CHARS = 2000;
const MAX_SUMMARY_FIELD_CHARS = 2000;
const MAX_SCREENING_REASON_CHARS = 600;
const MAX_REVIEW_SUMMARY_CHARS = 2000;
const MAX_REVIEW_ISSUES = 30;
const MAX_REVIEW_ISSUE_CHARS = 1000;
const MAX_REVIEW_QUOTE_CHARS = 500;
const MAX_CITATION_GAPS = 10;
const MAX_CITATION_SUGGESTIONS = 8;
const MAX_CITATION_REASON_CHARS = 600;

/** Sources used when the model recommends none / only unknown names. */
const DEFAULT_SEARCH_SOURCES: LiteratureSource[] = ["crossref", "openalex"];

/** Plain-text issue categories (the model may answer in Chinese; normalized below). */
const REVIEW_ISSUE_CATEGORIES = [
  "logic",
  "evidence",
  "expression",
  "citation",
  "structure",
  "other",
] as const;
type ReviewIssueCategory = (typeof REVIEW_ISSUE_CATEGORIES)[number];
type ReviewIssueSeverity = CopilotReviewIssue["severity"];


// ---------------------------------------------------------------------------
// Small pure helpers
// ---------------------------------------------------------------------------

/** Truncates a string to at most max characters with a trailing marker. */
function clip(text: string, max: number): string {
  const trimmed = (text ?? "").trim();
  return trimmed.length <= max ? trimmed : trimmed.slice(0, max) + "…（后文已截断）";
}

/** Human-readable error message. */
function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Normalizes the model's source list; unknown spellings are dropped (never invented). */
export function normalizeCopilotSources(value: unknown): LiteratureSource[] {
  const items = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? value.split(/[,;、\s]+/)
      : [];
  const normalized: string[] = [];
  for (const item of items) {
    if (typeof item !== "string") continue;
    normalized.push(item.trim().toLowerCase().replace(/[\s-]+/g, "_"));
  }
  const sources = normalizeLiteratureSources(normalized);
  return sources.length > 0 ? sources : [...DEFAULT_SEARCH_SOURCES];
}

/** Maps a free-form screening decision onto include/exclude/maybe (unknown -> maybe). */
export function normalizeScreeningDecision(value: unknown): ScreeningDecisionValue {
  const text = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (text === "include" || text === "included" || text.startsWith("inc")) return "include";
  if (text === "exclude" || text === "excluded" || text.startsWith("exc")) return "exclude";
  return "maybe";
}

/** Maps free-form severity text (English or Chinese) onto high/medium/low. */
export function normalizeReviewSeverity(value: unknown): ReviewIssueSeverity {
  const text = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (text === "high" || text === "critical" || text === "major" || text === "严重" || text === "高") return "high";
  if (text === "low" || text === "minor" || text === "轻微" || text === "低") return "low";
  return "medium";
}

/** Maps free-form category text (English or Chinese) onto the fixed category set. */
export function normalizeReviewCategory(value: unknown): ReviewIssueCategory {
  const text = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (text === "logic" || text === "logical" || text === "逻辑") return "logic";
  if (text === "evidence" || text === "数据" || text === "证据") return "evidence";
  if (text === "expression" || text === "language" || text === "clarity" || text === "表达") return "expression";
  if (text === "citation" || text === "reference" || text === "引用") return "citation";
  if (text === "structure" || text === "结构") return "structure";
  if ((REVIEW_ISSUE_CATEGORIES as readonly string[]).includes(text)) return text as ReviewIssueCategory;
  return "other";
}

/** Clamps a model-reported confidence (accepts 0-1 and 0-100/percent strings) to 0-1. */
export function normalizeConfidence(value: unknown): number {
  let number: number;
  if (typeof value === "number") number = value;
  else if (typeof value === "string") number = Number.parseFloat(value.replace("%", ""));
  else return 0.5;
  if (!Number.isFinite(number)) return 0.5;
  if (number > 1 && number <= 100) number /= 100;
  return Math.round(Math.max(0, Math.min(1, number)) * 100) / 100;
}

/** Canonical citeKey form: strip surrounding [@...] markers/quotes, then trim. */
function normalizeCiteKey(value: unknown): string {
  let text = typeof value === "string" ? value.trim() : "";
  text = text.replace(/^\s*\[@?/, "").replace(/\]\s*$/, "").replace(/^@/, "").trim();
  return text.replace(/^["'`]|["'`]$/g, "").trim();
}

/** True when the reviewed text contains the quote (whitespace-insensitive). */
function quoteAppearsIn(text: string, quote: string): boolean {
  if (quote.trim() === "") return false;
  const fold = (value: string): string => value.replace(/\s+/g, " ").trim();
  return fold(text).includes(fold(quote));
}

// ---------------------------------------------------------------------------
// Prompt builders (pure; exported for tests / docs)
// ---------------------------------------------------------------------------

/** Project metadata lines shared by every prompt. */
function projectBriefLines(project: AcademicProject): string[] {
  const lines: string[] = ["【项目信息】", "标题：" + project.title, "论文类型：" + project.paperType];
  if (project.field) lines.push("研究领域：" + project.field);
  if (project.targetJournal) lines.push("目标期刊/会议：" + project.targetJournal);
  if (project.language) lines.push("工作语言：" + (project.language === "en" ? "英文" : "中文"));
  if (project.researchQuestion) lines.push("研究问题：" + clip(project.researchQuestion, 1200));
  if (project.objectives && project.objectives.length > 0) {
    lines.push("研究目标：" + project.objectives.slice(0, 10).join("；").slice(0, 1200));
  }
  if (project.keywords && project.keywords.length > 0) lines.push("关键词：" + project.keywords.slice(0, 20).join("、"));
  if (project.methodology) lines.push("方法概述：" + clip(project.methodology, 800));
  if (project.contributions && project.contributions.length > 0) {
    lines.push("贡献：" + project.contributions.slice(0, 10).join("；").slice(0, 800));
  }
  return lines;
}

/** One library entry as a prompt line (title/year/venue/keywords + optional abstract). */
function literatureLine(entry: AcademicLiteratureEntry, abstractChars: number): string {
  const parts: string[] = [
    "citeKey=" + entry.citeKey,
    "标题=" + clip(entry.title, 300),
    "年份=" + (entry.year ?? "未知"),
  ];
  if (entry.venue) parts.push("期刊=" + clip(entry.venue, 120));
  if (entry.authors && entry.authors.length > 0) parts.push("作者=" + entry.authors.slice(0, 3).join("、"));
  if (entry.keywords && entry.keywords.length > 0) parts.push("关键词=" + entry.keywords.slice(0, 10).join("、"));
  if (entry.abstract && abstractChars > 0) parts.push("摘要=" + clip(entry.abstract, abstractChars));
  return "- " + parts.join(" | ");
}

/** Builds the search-strategy prompt from project metadata + the existing library. */
export function buildSearchStrategyPrompt(
  project: AcademicProject,
  entries: readonly AcademicLiteratureEntry[],
): string {
  const lines = [
    ...projectBriefLines(project),
    "",
    "【项目文献库（仅用于确定检索词与研究空白，不要推荐这些条目本身）】",
  ];
  if (entries.length === 0) lines.push("（文献库为空，仅基于项目信息设计检索式）");
  else {
    for (const entry of entries.slice(0, MAX_STRATEGY_LITERATURE)) {
      lines.push(literatureLine(entry, ABSTRACT_STRATEGY_CHARS));
    }
    if (entries.length > MAX_STRATEGY_LITERATURE) lines.push("（其余 " + (entries.length - MAX_STRATEGY_LITERATURE) + " 篇已省略）");
  }
  lines.push(
    "",
    "【任务】请生成 3-5 条可直接执行的文献检索式：",
    "1) label：这条检索式的目的（如“核心概念组合”“方法学补充”）；",
    "2) query：布尔检索式（英文为主，可使用 AND/OR/NOT、引号短语、括号；可按数据库习惯附加字段标签），必须覆盖研究问题与目标的核心概念及其同义词/缩写；",
    "3) sources：从 crossref / openalex / pubmed / europepmc / arxiv / semantic_scholar 中推荐 1-3 个最合适的来源；",
    "4) reason：为什么这样检索、预期命中什么；",
    "5) notes：检索策略要点（数据库差异、时间范围、筛选建议、局限）。",
    "不得编造不存在的论文、作者、DOI 或期刊。",
  );
  return lines.join("\n");
}

/** Builds the single-paper structured summary prompt (metadata + abstract + notes). */
export function buildLiteratureSummaryPrompt(
  project: AcademicProject,
  entry: AcademicLiteratureEntry,
): string {
  const lines = [...projectBriefLines(project), "", "【待速读文献】"];
  lines.push("citeKey：" + entry.citeKey);
  lines.push("标题：" + entry.title);
  lines.push("作者：" + (entry.authors.length > 0 ? entry.authors.join("、") : "未知"));
  if (entry.year) lines.push("年份：" + entry.year);
  if (entry.venue) lines.push("期刊/会议：" + entry.venue);
  if (entry.doi) lines.push("DOI：" + entry.doi);
  if (entry.tags && entry.tags.length > 0) lines.push("标签：" + entry.tags.join("、"));
  if (entry.keywords && entry.keywords.length > 0) lines.push("关键词：" + entry.keywords.join("、"));
  lines.push("摘要：" + (entry.abstract && entry.abstract.trim() !== "" ? clip(entry.abstract, ABSTRACT_SUMMARY_CHARS) : "（无摘要）"));
  if (entry.notes && entry.notes.trim() !== "") lines.push("阅读笔记：" + clip(entry.notes, 2000));
  lines.push(
    "",
    "【任务】请仅基于以上信息输出结构化速读卡：",
    "problem（研究问题）、method（方法）、findings（主要发现）、limitations（局限）、relevance（与本项目研究问题/目标的相关性）。",
    "若只有摘要没有全文，请在 limitations 中明确写“仅基于摘要判断”；不得编造摘要中没有的数据、样本量、结论、作者或引用。",
  );
  return lines.join("\n");
}

/** Builds the screening-suggestion prompt (criteria + pending entries). */
export function buildScreeningSuggestionsPrompt(
  project: AcademicProject,
  criteria: { include: string[]; exclude: string[] } | null,
  entries: readonly AcademicLiteratureEntry[],
): string {
  const lines = [...projectBriefLines(project), "", "【纳入/排除标准（用户项目配置，是判断依据）】"];
  if (criteria && (criteria.include.length > 0 || criteria.exclude.length > 0)) {
    lines.push("纳入标准：" + (criteria.include.length > 0 ? criteria.include.join("；") : "（未填写）"));
    lines.push("排除标准：" + (criteria.exclude.length > 0 ? criteria.exclude.join("；") : "（未填写）"));
  } else {
    lines.push("（项目尚未配置纳排标准：请仅基于标题/关键词/摘要判断，证据不足时给 maybe）");
  }
  lines.push("", "【待筛文献（共 " + entries.length + " 篇，必须逐条给出建议）】");
  entries.forEach((entry, index) => {
    const parts = [
      (index + 1) + ".",
      "literatureId=" + entry.id,
      "citeKey=" + entry.citeKey,
      "标题=" + clip(entry.title, 300),
      "年份=" + (entry.year ?? "未知"),
    ];
    if (entry.venue) parts.push("期刊=" + clip(entry.venue, 120));
    if (entry.keywords && entry.keywords.length > 0) parts.push("关键词=" + entry.keywords.slice(0, 10).join("、"));
    parts.push(
      "摘要=" +
        (entry.abstract && entry.abstract.trim() !== ""
          ? clip(entry.abstract, ABSTRACT_SCREENING_CHARS)
          : "（无摘要）"),
    );
    lines.push(parts.join(" | "));
  });
  lines.push(
    "",
    "【任务】请对每篇文献给出筛选建议：",
    "decision 取 include / exclude / maybe 之一；reason 引用具体纳排标准或摘要中的证据；confidence 为 0-1 的置信度。",
    "必须使用上面的 literatureId 标识每篇文献；依据不足时给 maybe 并说明需人工复核；不得编造摘要中没有的信息。",
  );
  return lines.join("\n");
}

/** Builds the section/document review prompt. */
export function buildDocumentReviewPrompt(
  project: AcademicProject,
  documentTitle: string,
  scopeLabel: string,
  text: string,
): string {
  return [
    ...projectBriefLines(project),
    "",
    "【稿件标题】" + documentTitle,
    "【审阅范围】" + scopeLabel,
    "【待审文本】",
    text,
    "",
    "【任务】请以同行评审视角审阅以上文本：",
    "1) summary：总体评价（2-4 句）；",
    "2) issues：逐条列出问题。severity 取 high/medium/low；category 取 logic/evidence/expression/citation/structure/other；quote 必须逐字摘自上面的待审文本（不得改写或编造）；issue 指出具体问题；suggestion 给出修改方向（不要提供可直接粘贴的改写段落）；",
    "3) citationGaps：列出需要补充文献支持的论断（claim 为原文论断，query 为可执行的检索式）。",
    "严禁改写、代写或输出任何稿件正文；不得编造文献、数据或结果。",
  ].join("\n");
}

/** Builds the citation-recommendation prompt (section text + project library). */
export function buildCitationSuggestionsPrompt(
  project: AcademicProject,
  documentTitle: string,
  scopeLabel: string,
  text: string,
  entries: readonly AcademicLiteratureEntry[],
): string {
  const lines = [
    ...projectBriefLines(project),
    "",
    "【稿件标题】" + documentTitle,
    "【章节范围】" + scopeLabel,
    "【待补引用的正文】",
    text,
    "",
    "【项目文献库（只能从这里推荐，citeKey 必须原样使用）】",
  ];
  if (entries.length === 0) lines.push("（文献库为空：请勿推荐任何 citeKey）");
  else {
    for (const entry of entries.slice(0, MAX_CITATION_LITERATURE)) {
      lines.push(literatureLine(entry, ABSTRACT_CITATION_CHARS));
    }
    if (entries.length > MAX_CITATION_LITERATURE) lines.push("（其余 " + (entries.length - MAX_CITATION_LITERATURE) + " 篇已省略）");
  }
  lines.push(
    "",
    "【任务】请找出正文中需要引用文献支持的论断，并从项目文献库中推荐最相关的条目：",
    "suggestions 每条给出 citeKey（必须来自上面的文献库）与 reason（该文献如何支持该论断）；",
    "只推荐确实相关的文献（最多 " + MAX_CITATION_SUGGESTIONS + " 条）；文献库中没有合适文献时不要虚构引用，也不要编造库外的 citeKey、标题或年份。",
  );
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Result normalizers (pure; exported for tests)
// ---------------------------------------------------------------------------

/** Normalizes the search-strategy model answer into the public contract. */
export function normalizeSearchStrategyOutput(output: SearchStrategyModelOutput): {
  queries: CopilotSearchQuery[];
  notes: string;
} {
  const queries: CopilotSearchQuery[] = [];
  for (const raw of output.queries ?? []) {
    const query = clip(raw.query, MAX_QUERY_CHARS);
    if (query === "") continue;
    queries.push({
      label:
        raw.label.trim() !== "" ? clip(raw.label, 80) : "检索式 " + (queries.length + 1),
      query,
      sources: normalizeCopilotSources(raw.sources),
      reason: clip(raw.reason, MAX_QUERY_REASON_CHARS),
    });
    if (queries.length >= MAX_SEARCH_QUERIES) break;
  }
  return { queries, notes: clip(output.notes, MAX_NOTES_CHARS) };
}

/** Normalizes a screening batch answer against the candidate entries. */
export function normalizeScreeningOutput(
  output: ScreeningSuggestionsModelOutput,
  candidates: readonly AcademicLiteratureEntry[],
): CopilotScreeningSuggestion[] {
  const byId = new Map<string, AcademicLiteratureEntry>();
  const byCiteKey = new Map<string, AcademicLiteratureEntry>();
  for (const entry of candidates) {
    byId.set(entry.id.toLowerCase(), entry);
    byCiteKey.set(entry.citeKey.toLowerCase(), entry);
  }
  const seen = new Set<string>();
  const suggestions: CopilotScreeningSuggestion[] = [];
  for (const raw of output.suggestions ?? []) {
    const entry =
      byId.get(raw.literatureId.trim().toLowerCase()) ??
      byCiteKey.get(normalizeCiteKey(raw.citeKey).trim().toLowerCase());
    if (!entry || seen.has(entry.id)) continue;
    seen.add(entry.id);
    const reason = clip(raw.reason, MAX_SCREENING_REASON_CHARS);
    suggestions.push({
      literatureId: entry.id,
      citeKey: entry.citeKey,
      title: entry.title,
      decision: normalizeScreeningDecision(raw.decision),
      reason: reason !== "" ? reason : "模型未给出理由，请人工复核。",
      confidence: normalizeConfidence(raw.confidence),
    });
  }
  return suggestions;
}

/** Normalizes review issues; quotes that do not occur in the text are dropped. */
export function normalizeReviewOutput(
  output: DocumentReviewModelOutput,
  reviewedText: string,
): { summary: string; issues: CopilotReviewIssue[]; citationGaps: CopilotCitationGap[] } {
  const issues: CopilotReviewIssue[] = [];
  for (const raw of output.issues ?? []) {
    const issue = clip(raw.issue, MAX_REVIEW_ISSUE_CHARS);
    if (issue === "") continue;
    const quote = clip(raw.quote, MAX_REVIEW_QUOTE_CHARS);
    const groundedQuote = quote !== "" && quoteAppearsIn(reviewedText, quote) ? quote : undefined;
    issues.push({
      severity: normalizeReviewSeverity(raw.severity),
      category: normalizeReviewCategory(raw.category),
      ...(groundedQuote !== undefined ? { quote: groundedQuote } : {}),
      issue,
      suggestion: clip(raw.suggestion, MAX_REVIEW_ISSUE_CHARS),
    });
    if (issues.length >= MAX_REVIEW_ISSUES) break;
  }
  const citationGaps: CopilotCitationGap[] = [];
  for (const raw of output.citationGaps ?? []) {
    const claim = clip(raw.claim, MAX_REVIEW_ISSUE_CHARS);
    if (claim === "") continue;
    citationGaps.push({ claim, query: clip(raw.query, MAX_QUERY_CHARS) });
    if (citationGaps.length >= MAX_CITATION_GAPS) break;
  }
  return { summary: clip(output.summary, MAX_REVIEW_SUMMARY_CHARS), issues, citationGaps };
}

/** Matches model citeKeys against the library; unknown keys land in missing. */
export function normalizeCitationSuggestionsOutput(
  output: CitationSuggestionsModelOutput,
  entries: readonly AcademicLiteratureEntry[],
): { suggestions: CopilotCitationSuggestion[]; missingCitations: string[] } {
  const byKey = new Map<string, AcademicLiteratureEntry>();
  for (const entry of entries) byKey.set(entry.citeKey.toLowerCase(), entry);
  const suggestions: CopilotCitationSuggestion[] = [];
  const missingCitations: string[] = [];
  const seenKeys = new Set<string>();
  const seenMissing = new Set<string>();
  for (const raw of output.suggestions ?? []) {
    const key = normalizeCiteKey(raw.citeKey);
    if (key === "" || seenKeys.has(key.toLowerCase())) continue;
    seenKeys.add(key.toLowerCase());
    const entry = byKey.get(key.toLowerCase());
    if (!entry) {
      // Never surface (or pretend to use) a citation outside the project library.
      if (!seenMissing.has(key)) {
        seenMissing.add(key);
        missingCitations.push(key);
      }
      continue;
    }
    suggestions.push({
      citeKey: entry.citeKey,
      title: entry.title,
      ...(entry.year !== undefined ? { year: entry.year } : {}),
      reason: clip(raw.reason, MAX_CITATION_REASON_CHARS),
    });
    if (suggestions.length >= MAX_CITATION_SUGGESTIONS) break;
  }
  return { suggestions, missingCitations };
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

/**
 * Read-only Research Copilot service: five advisory operations over injected
 * project/literature/document ports. Every method loads stored data first
 * (404), then checks the LLM availability (503), then validates the request
 * semantics (400), then calls the model (502 on failure/empty output).
 */
export class ResearchCopilotService {
  constructor(private readonly deps: ResearchCopilotDeps) {}

  /** True when an LLM is configured (or the caller explicitly forced enabled). */
  get enabled(): boolean {
    if (this.deps.enabled !== undefined) return this.deps.enabled;
    return isAiGatewayConfigured();
  }

  /** POST /academic/projects/:projectId/ai/search-strategy */
  async searchStrategy(uid: string, projectId: string): Promise<SearchStrategyResult> {
    const project = await this.requireProject(uid, projectId);
    this.ensureEnabled("search-strategy");
    const entries = await this.deps.literature.list(uid, project.id);
    const output = await this.generateStructured(
      "search-strategy",
      searchStrategySchema,
      uid,
      buildSearchStrategyPrompt(project, entries),
    );
    const normalized = normalizeSearchStrategyOutput(output);
    if (normalized.queries.length === 0) {
      throw new AcademicError(502, OPERATION_LABEL("search-strategy") + "失败：模型未返回有效检索式。");
    }
    return {
      projectId: project.id,
      queries: normalized.queries,
      notes: normalized.notes,
      generatedAt: Date.now(),
    };
  }

  /** POST /academic/projects/:projectId/ai/literature-summary */
  async literatureSummary(uid: string, projectId: string, ref: string): Promise<LiteratureSummaryResult> {
    const project = await this.requireProject(uid, projectId);
    const reference = requireRef(ref);
    const entry = await this.requireLiterature(uid, project.id, reference);
    this.ensureEnabled("literature-summary");
    const output = await this.generateStructured(
      "literature-summary",
      literatureSummarySchema,
      uid,
      buildLiteratureSummaryPrompt(project, entry),
    );
    const result = {
      problem: clip(output.problem, MAX_SUMMARY_FIELD_CHARS),
      method: clip(output.method, MAX_SUMMARY_FIELD_CHARS),
      findings: clip(output.findings, MAX_SUMMARY_FIELD_CHARS),
      limitations: clip(output.limitations, MAX_SUMMARY_FIELD_CHARS),
      relevance: clip(output.relevance, MAX_SUMMARY_FIELD_CHARS),
    };
    const empty = Object.values(result).every((value) => value === "");
    if (empty) {
      throw new AcademicError(502, OPERATION_LABEL("literature-summary") + "失败：模型返回为空。");
    }
    return {
      literatureId: entry.id,
      citeKey: entry.citeKey,
      title: entry.title,
      ...result,
      // The library stores metadata + abstract (+ user notes), never a full-text
      // body, so the summary is derived from abstracts by construction.
      basedOnAbstracts: true,
      generatedAt: Date.now(),
    };
  }

  /** POST /academic/projects/:projectId/ai/screening-suggestions */
  async screeningSuggestions(
    uid: string,
    projectId: string,
    input: { literatureIds?: readonly string[] } = {},
  ): Promise<ScreeningSuggestionsResult> {
    const project = await this.requireProject(uid, projectId);
    this.ensureEnabled("screening-suggestions");
    const entries = await this.deps.literature.list(uid, project.id);
    const requested = input.literatureIds?.map((item) => item.trim()).filter((item) => item !== "") ?? [];
    let candidates: AcademicLiteratureEntry[];
    if (requested.length > 0) {
      if (requested.length > MAX_SCREENING_ITEMS) {
        throw new AcademicError(400, "一次最多为 " + MAX_SCREENING_ITEMS + " 篇文献生成筛选建议");
      }
      const resolved: AcademicLiteratureEntry[] = [];
      const missing: string[] = [];
      for (const reference of requested) {
        const entry = findEntryIn(entries, reference);
        if (entry) resolved.push(entry);
        else missing.push(reference);
      }
      if (missing.length > 0) {
        throw new AcademicError(404, "文献不存在或无权访问：" + missing.slice(0, 5).join("、"));
      }
      candidates = dedupeEntries(resolved);
    } else {
      // Default scope: every entry the project has not screened yet (cap 20).
      candidates = entries.filter(
        (entry) => entry.screeningStatus === undefined || entry.screeningStatus === "unreviewed",
      );
    }
    candidates = candidates.slice(0, MAX_SCREENING_ITEMS);
    if (candidates.length === 0) {
      throw new AcademicError(400, "没有可生成筛选建议的文献：请先导入文献或指定 literatureIds。");
    }
    const criteria = await this.readCriteria(uid, project.id);
    const output = await this.generateStructured(
      "screening-suggestions",
      screeningSuggestionsSchema,
      uid,
      buildScreeningSuggestionsPrompt(project, criteria, candidates),
    );
    const suggestions = normalizeScreeningOutput(output, candidates);
    if (suggestions.length === 0) {
      throw new AcademicError(502, OPERATION_LABEL("screening-suggestions") + "失败：模型未返回可用的筛选建议。");
    }
    return { projectId: project.id, suggestions, criteria, generatedAt: Date.now() };
  }

  /** POST /academic/documents/:documentId/ai/review */
  async documentReview(
    uid: string,
    documentId: string,
    input: { sectionKey?: string } = {},
  ): Promise<DocumentReviewResult> {
    const document = await this.requireDocument(uid, documentId);
    const project = await this.requireProject(uid, document.projectId);
    this.ensureEnabled("document-review");
    const target = selectReviewedText(document, input.sectionKey);
    const output = await this.generateStructured(
      "document-review",
      documentReviewSchema,
      uid,
      buildDocumentReviewPrompt(project, document.title, target.label, target.text),
    );
    const normalized = normalizeReviewOutput(output, target.text);
    if (
      normalized.summary === "" &&
      normalized.issues.length === 0 &&
      normalized.citationGaps.length === 0
    ) {
      throw new AcademicError(502, OPERATION_LABEL("document-review") + "失败：模型返回为空。");
    }
    return {
      documentId: document.id,
      title: document.title,
      ...(target.section !== undefined ? { sectionKey: target.section.key } : {}),
      summary: normalized.summary,
      issues: normalized.issues,
      citationGaps: normalized.citationGaps,
      generatedAt: Date.now(),
    };
  }

  /** POST /academic/documents/:documentId/ai/citation-suggestions */
  async citationSuggestions(
    uid: string,
    documentId: string,
    input: { sectionKey?: string } = {},
  ): Promise<CitationSuggestionsResult> {
    const document = await this.requireDocument(uid, documentId);
    const project = await this.requireProject(uid, document.projectId);
    this.ensureEnabled("citation-suggestions");
    const target = selectReviewedText(document, input.sectionKey);
    const entries = await this.deps.literature.list(uid, project.id);
    if (entries.length === 0) {
      throw new AcademicError(400, "项目文献库为空：请先检索/导入文献，再获取引用推荐。");
    }
    const output = await this.generateStructured(
      "citation-suggestions",
      citationSuggestionsSchema,
      uid,
      buildCitationSuggestionsPrompt(project, document.title, target.label, target.text, entries),
    );
    if ((output.suggestions ?? []).length === 0) {
      throw new AcademicError(502, OPERATION_LABEL("citation-suggestions") + "失败：模型未返回引用建议。");
    }
    const normalized = normalizeCitationSuggestionsOutput(output, entries);
    return {
      documentId: document.id,
      title: document.title,
      ...(target.section !== undefined ? { sectionKey: target.section.key } : {}),
      suggestions: normalized.suggestions,
      missingCitations: normalized.missingCitations,
      generatedAt: Date.now(),
    };
  }

  // ---- internals ----------------------------------------------------------

  /** Throws the shared 503 when the copilot cannot call an LLM. */
  private ensureEnabled(operation: ResearchCopilotOperation): void {
    if (this.enabled) return;
    throw new AcademicError(
      503,
      OPERATION_LABEL(operation) +
        "未启用：未配置 AI 网关（AI_GATEWAY__API_KEY），或配置 academic.p1p2.aiCopilot.enabled 已关闭。",
    );
  }

  /**
   * One structured LLM round trip: telemetry/model selection, exhaustion to 502,
   * and a second zod parse so a malformed/injected answer can never leak out.
   */
  private async generateStructured<S extends z.ZodTypeAny>(
    operation: ResearchCopilotOperation,
    schema: S,
    uid: string,
    prompt: string,
  ): Promise<z.infer<S>> {
    const model =
      this.deps.model ??
      createGatewayModel("academic_ai_copilot", {
        uid,
        temperature: 0.2,
        ...(this.deps.modelId && this.deps.modelId.trim() !== "" ? { model: this.deps.modelId.trim() } : {}),
      });
    const generate = this.deps.generate ?? defaultGenerator;
    let raw: unknown;
    try {
      raw = await generate({ operation, model, system: COPILOT_SYSTEM_PROMPT, prompt, uid });
    } catch (err) {
      throw new AcademicError(502, OPERATION_LABEL(operation) + "失败：" + errorMessage(err));
    }
    const parsed = schema.safeParse(raw);
    if (!parsed.success) {
      throw new AcademicError(502, OPERATION_LABEL(operation) + "失败：模型返回结构不符合预期。");
    }
    return parsed.data;
  }

  /** Project lookup scoped to uid; archived projects read as missing (404). */
  private async requireProject(uid: string, projectId: string): Promise<AcademicProject> {
    const project = await this.deps.projects.get(uid, projectId);
    if (!project) throw new AcademicError(404, "项目不存在或无权访问");
    if (project.archivedAt !== undefined) {
      throw new AcademicError(404, "项目已在回收站，请先恢复后再操作");
    }
    return project;
  }

  /** Document lookup scoped to uid (404). */
  private async requireDocument(uid: string, documentId: string): Promise<AcademicDocument> {
    const document = await this.deps.documents.getDocument(uid, documentId);
    if (!document) throw new AcademicError(404, "文档不存在或无权访问");
    return document;
  }

  /** Literature lookup by id/citeKey (404). */
  private async requireLiterature(
    uid: string,
    projectId: string,
    reference: string,
  ): Promise<AcademicLiteratureEntry> {
    const direct = await this.deps.literature.get(uid, projectId, reference);
    if (direct) return direct;
    const entries = await this.deps.literature.list(uid, projectId);
    const entry = findEntryIn(entries, reference);
    if (!entry) throw new AcademicError(404, "文献不存在或无权访问");
    return entry;
  }

  /** Read-only screening criteria; a store failure must not break the copilot. */
  private async readCriteria(
    uid: string,
    projectId: string,
  ): Promise<{ include: string[]; exclude: string[] } | null> {
    const screening = this.deps.screening;
    if (!screening) return null;
    try {
      const criteria = await screening.getCriteria(uid, projectId);
      if (!criteria) return null;
      return { include: [...criteria.include], exclude: [...criteria.exclude] };
    } catch {
      return null;
    }
  }
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/** UI-visible label of one operation. */
function OPERATION_LABEL(operation: ResearchCopilotOperation): string {
  return RESEARCH_COPILOT_OPERATION_LABELS[operation];
}

/** Required non-empty literature reference (400 on violation). */
function requireRef(ref: string): string {
  const trimmed = (ref ?? "").trim();
  if (trimmed === "") throw new AcademicError(400, "必须提供 literatureId 或 citeKey");
  if (trimmed.length > 300) throw new AcademicError(400, "literatureId/citeKey 过长（上限 300 字符）");
  return trimmed;
}

/** Resolves a library entry by id / citeKey / DOI inside an already loaded list. */
function findEntryIn(
  entries: readonly AcademicLiteratureEntry[],
  reference: string,
): AcademicLiteratureEntry | undefined {
  const ref = reference.trim();
  const normalizedDoi = normalizeDoi(ref);
  return entries.find(
    (entry) =>
      entry.id === ref ||
      entry.citeKey.toLowerCase() === ref.toLowerCase() ||
      (normalizedDoi !== "" &&
        entry.doi !== undefined &&
        normalizeDoi(entry.doi) === normalizedDoi),
  );
}

/** First-occurrence de-duplication of library entries by id. */
function dedupeEntries(entries: readonly AcademicLiteratureEntry[]): AcademicLiteratureEntry[] {
  const seen = new Set<string>();
  const out: AcademicLiteratureEntry[] = [];
  for (const entry of entries) {
    if (seen.has(entry.id)) continue;
    seen.add(entry.id);
    out.push(entry);
  }
  return out;
}

/** Reviewed text of one document: a single section or the whole body. */
interface ReviewedText {
  label: string;
  text: string;
  section?: AcademicSection;
}

/**
 * Selects the reviewed text. A section key may be the stable section key or the
 * exact (trimmed, case-insensitive) heading title; an unknown one is a 404. An
 * empty selection is a 400 — there is nothing to review.
 */
function selectReviewedText(document: AcademicDocument, sectionKey?: string): ReviewedText {
  if (sectionKey !== undefined && sectionKey.trim() !== "") {
    const wanted = sectionKey.trim().toLowerCase();
    const section =
      document.sections.find((candidate) => candidate.key.toLowerCase() === wanted) ??
      document.sections.find((candidate) => candidate.title.trim().toLowerCase() === wanted);
    if (!section) throw new AcademicError(404, "章节不存在或无权访问");
    const text = clip(section.content ?? "", MAX_REVIEW_SECTION_CHARS);
    if (text === "") throw new AcademicError(400, "该章节没有正文内容，无法审阅。");
    return { label: "章节「" + section.title + "」", text, section };
  }
  const sections = [...document.sections].sort((left, right) => left.order - right.order);
  const parts: string[] = [];
  let budget = MAX_REVIEW_TOTAL_CHARS;
  for (const section of sections) {
    const body = clip(section.content ?? "", MAX_REVIEW_SECTION_CHARS);
    if (body === "") continue;
    if (budget <= 0) {
      parts.push("（其余章节已截断）");
      break;
    }
    const clipped = clip(body, Math.min(MAX_REVIEW_SECTION_CHARS, budget));
    budget -= clipped.length;
    parts.push("## " + section.title + "\n" + clipped);
  }
  const text = parts.join("\n\n");
  if (text === "") throw new AcademicError(400, "稿件没有可审阅的正文内容，请先填写章节内容。");
  return { label: "全文", text };
}
