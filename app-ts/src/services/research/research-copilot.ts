/**
 * Research Copilot (plan/1.0.27): read-only AI assistance for the research
 * workbench.
 *
 * Five structured-output operations share one safety contract:
 * - ADVISORY: suggestions are never applied automatically — no draft is written,
 *   no screening decision is recorded, no project/manuscript state changes. The
 *   workbench applies an accepted suggestion through the existing,
 *   explicitly-confirmed endpoints. The opt-in writes are plan/1.0.28
 *   literature-summary bookkeeping (single endpoint persists only when
 *   body.persist=true; the batch endpoint stores every generated card on its
 *   entry as aiSummary/aiSummaryAt) and the abstract auto-complete performed
 *   before summarizing (a blank entry.abstract with a DOI is filled from an
 *   external lookup and written back).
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
  type LiteratureAbstractSource,
  type LiteratureClient,
  type LiteratureSource,
  type LiteratureWorkFullText,
} from "../../clients/literature-client.js";
import { createLogger } from "../../logger.js";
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

const log = createLogger("COPILOT");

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

/**
 * How much source text the summary card was actually based on (plan/1.0.28):
 * "abstract" = the entry had (or just auto-completed) an abstract, "metadata" =
 * title/venue/notes only. The UI must flag the latter as less reliable.
 */
export type LiteratureInformationLevel = "full_text" | "abstract" | "metadata";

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
  /** abstract vs metadata-only source material (always present) */
  informationLevel: LiteratureInformationLevel;
  /**
   * Set only when THIS call recovered the abstract from an external source and
   * wrote it back; an entry that already carried an abstract reports nothing.
   */
  abstractSource?: LiteratureAbstractSource;
  /**
   * Open-access source of the full text this card was based on (plan/1.0.29);
   * present only with informationLevel="full_text".
   */
  fullTextSource?: string;
  /** Chars of full text used for the prompt (only with informationLevel="full_text"). */
  fullTextChars?: number;
  generatedAt: number;
}

/**
 * One row of the batch summary (plan/1.0.28): the single-paper result plus
 * `cached`, which is true when the entry already carried a persisted aiSummary
 * and was returned without an LLM call (force=true always regenerates).
 */
export interface LiteratureBatchSummaryItem extends LiteratureSummaryResult {
  /** true = reconstructed from entry.aiSummary instead of calling the model */
  cached: boolean;
}

/**
 * One paper the batch could not summarize. The batch keeps going; the endpoint
 * only answers 502 when every attempted paper failed.
 */
export interface LiteratureBatchSummaryFailure {
  literatureId: string;
  citeKey: string;
  /** human-readable failure reason (model error / empty answer / save failure) */
  error: string;
}

/** POST /academic/projects/:projectId/ai/literature-summaries result. */
export interface LiteratureBatchSummaryResult {
  projectId: string;
  summaries: LiteratureBatchSummaryItem[];
  failed: LiteratureBatchSummaryFailure[];
  generatedAt: number;
}

/**
 * POST /academic/projects/:projectId/literature/:ref/enrich result
 * (plan/1.0.28, no LLM): the entry after a best-effort abstract completion.
 *
 * - enriched=true: an external source answered and the abstract was written
 *   back to the library (abstract/source present);
 * - enriched=false + reason: nothing was written ("已有摘要" / missing DOI /
 *   no source carried one / no literature client configured).
 * The entry itself is always identified by literatureId/citeKey/title so the UI
 * can patch its list row without a second GET.
 */
export interface LiteratureAbstractEnrichResult {
  literatureId: string;
  citeKey: string;
  title: string;
  /** current abstract (the enriched one on success, the stored one when already present) */
  abstract?: string;
  /** source of the newly recovered abstract (only with enriched=true) */
  source?: LiteratureAbstractSource;
  /** true = this call fetched AND wrote a new abstract */
  enriched: boolean;
  /** why enriched=false (human-readable, Chinese) */
  reason?: string;
}

/**
 * POST /academic/projects/:projectId/literature/:ref/fulltext result
 * (plan/1.0.29, no LLM): the entry after a best-effort open-access full-text
 * fetch.
 *
 * - enriched=true: an OA source answered and the text was written back to the
 *   library (source/url/chars present);
 * - enriched=false + reason: nothing was written ("该文献已有全文" / missing DOI /
 *   no literature client / no OA copy found). The entry itself is always
 *   identified by literatureId/citeKey/title so the UI can patch its row without
 *   a second GET; for an already-present full text its chars/source are returned.
 */
export interface LiteratureFullTextEnrichResult {
  literatureId: string;
  citeKey: string;
  title: string;
  /** true = this call fetched AND wrote a new full text */
  enriched: boolean;
  /** which OA source supplied the new full text (only with enriched=true) */
  source?: string;
  /** https URL the text was downloaded from (only with enriched=true) */
  url?: string;
  /** persisted full-text length in chars (present when a full text exists) */
  chars?: number;
  /** why enriched=false (human-readable, Chinese) */
  reason?: string;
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
  /** `update` is only used by the opt-in literature-summary persist path */
  literature: Pick<AcademicLiteratureRepository, "list" | "get" | "update">;
  documents: Pick<AcademicDocumentRepository, "getDocument">;
  /** optional read-only screening criteria (criteria are read, never written) */
  screening?: Pick<ScreeningRepository, "getCriteria">;
  /**
   * Literature network client used for open-access full-text fetch (plan/1.0.29)
   * and abstract auto-completion (plan/1.0.28). Optional so summary-only test
   * doubles stay valid; without it the summary path degrades to the stored
   * abstract, then metadata (no lookup, no write).
   */
  client?: Pick<LiteratureClient, "lookupDoi" | "lookupWorkAbstract" | "lookupWorkFullText">;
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
/** Maximum literature entries summarized in one batch request (plan/1.0.28). */
export const MAX_LITERATURE_SUMMARY_ITEMS = 10;
/** Batch size assumed when the caller omits limit (plan/1.0.28: 5, range 1-10). */
export const DEFAULT_LITERATURE_SUMMARY_LIMIT = 5;
/** Persisted aiSummary length cap (product rule: <= 8000 chars). */
export const MAX_PERSISTED_SUMMARY_CHARS = 8000;
/** Section / document budgets for review prompts. */
const MAX_REVIEW_SECTION_CHARS = 8000;
const MAX_REVIEW_TOTAL_CHARS = 24000;
/** Abstract budget inside prompts (chars). */
const ABSTRACT_STRATEGY_CHARS = 200;
const ABSTRACT_SUMMARY_CHARS = 2000;
/** Full-text budget inside the summary prompt (plan/1.0.29: max 40000 chars). */
const FULL_TEXT_SUMMARY_CHARS = 40_000;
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

/**
 * Builds the single-paper structured summary prompt. Stored open-access full text
 * takes priority (plan/1.0.29): it is clipped to FULL_TEXT_SUMMARY_CHARS and the
 * task explicitly asks for a full-text-grounded card; otherwise the prompt keeps
 * the plan/1.0.28 abstract/metadata shape.
 */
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
  const fullText = (entry.fullText ?? "").trim();
  if (fullText !== "") {
    // The full text already contains the abstract; spending the prompt budget on
    // both would only shrink the evidence window.
    lines.push("", "【文献全文（开放获取，已清洗并截断）】");
    lines.push(clip(fullText, FULL_TEXT_SUMMARY_CHARS));
  } else {
    lines.push("摘要：" + (entry.abstract && entry.abstract.trim() !== "" ? clip(entry.abstract, ABSTRACT_SUMMARY_CHARS) : "（无摘要）"));
  }
  if (entry.notes && entry.notes.trim() !== "") lines.push("阅读笔记：" + clip(entry.notes, 2000));
  if (fullText !== "") {
    lines.push(
      "",
      "【任务】请仅基于以上全文输出结构化速读卡：",
      "problem（研究问题）、method（方法）、findings（主要发现）、limitations（局限）、relevance（与本项目研究问题/目标的相关性）。",
      "必须基于全文总结，不得编造全文中不存在的数据、样本量、结论、作者或引用；全文已截断，若关键信息不在已给部分请在 limitations 中注明。",
      "禁止使用省略号（…）或占位符代替正文；若全文关键信息不足，请如实写明“全文未提供/信息不足”，但仍必须给出可读内容。",
    );
  } else {
    lines.push(
      "",
      "【任务】请仅基于以上信息输出结构化速读卡：",
      "problem（研究问题）、method（方法）、findings（主要发现）、limitations（局限）、relevance（与本项目研究问题/目标的相关性）。",
      "若只有摘要没有全文，请在 limitations 中明确写“仅基于摘要判断”；不得编造摘要中没有的数据、样本量、结论、作者或引用。",
      "禁止使用省略号（…）或占位符代替正文；若只有题录信息（无摘要/笔记），请基于标题做保守推断，并在每节注明“信息不足/需人工确认”，但仍必须给出可读内容。",
    );
  }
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
// Persisted literature summary text (entry.aiSummary, plan/1.0.28)
// ---------------------------------------------------------------------------

/** One structured summary field of the persisted card. */
type LiteratureSummaryFields = Pick<
  LiteratureSummaryResult,
  "problem" | "method" | "findings" | "limitations" | "relevance"
>;

/**
 * Fixed label -> field mapping of the persisted aiSummary text. The UI shows it
 * pre-wrap as plain text (one labelled block per non-empty section); parsing it
 * back lets the batch endpoint answer already-summarized entries from the store
 * (cached=true) without an LLM call. Writer and parser must stay in sync.
 */
const SUMMARY_TEXT_SECTIONS: ReadonlyArray<readonly [string, keyof LiteratureSummaryFields]> = [
  ["研究问题", "problem"],
  ["方法", "method"],
  ["主要发现", "findings"],
  ["局限", "limitations"],
  ["与本项目相关性", "relevance"],
];

/**
 * Renders the structured card as the persisted aiSummary text: one labelled
 * block per non-empty section, no Markdown headings, capped at
 * MAX_PERSISTED_SUMMARY_CHARS. Inverse of parseLiteratureSummaryText.
 */
export function renderLiteratureSummaryText(summary: LiteratureSummaryFields): string {
  const lines: string[] = [];
  for (const [label, field] of SUMMARY_TEXT_SECTIONS) {
    const value = (summary[field] ?? "").trim();
    if (value !== "") lines.push(label + "：" + value);
  }
  const text = lines.join("\n").trim();
  return text.length <= MAX_PERSISTED_SUMMARY_CHARS
    ? text
    : text.slice(0, MAX_PERSISTED_SUMMARY_CHARS);
}

/**
 * Parses a persisted aiSummary back into the structured fields. Lines that do
 * not start with a known label continue the current section (multi-line values
 * survive); text before the first label is ignored.
 */
export function parseLiteratureSummaryText(text: string): LiteratureSummaryFields {
  const buffers: Record<keyof LiteratureSummaryFields, string[]> = {
    problem: [],
    method: [],
    findings: [],
    limitations: [],
    relevance: [],
  };
  let current: keyof LiteratureSummaryFields | undefined;
  for (const raw of (text ?? "").split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "") continue;
    let matched = false;
    for (const [label, field] of SUMMARY_TEXT_SECTIONS) {
      if (line.startsWith(label + "：") || line.startsWith(label + ":")) {
        current = field;
        const value = line.slice(label.length + 1).trim();
        if (value !== "") buffers[field].push(value);
        matched = true;
        break;
      }
    }
    if (!matched && current !== undefined) buffers[current].push(line);
  }
  return {
    problem: buffers.problem.join("\n").trim(),
    method: buffers.method.join("\n").trim(),
    findings: buffers.findings.join("\n").trim(),
    limitations: buffers.limitations.join("\n").trim(),
    relevance: buffers.relevance.join("\n").trim(),
  };
}

/** Placeholder-only values the model sometimes returns instead of a real card. */
const PLACEHOLDER_SUMMARY_RE = /^[……\.。·\-\s]+$/;

/** Trim a model field and drop pure placeholders ("…", "...", "。"). */
function normalizeSummaryField(value: string): string {
  const text = (value ?? "").trim();
  return PLACEHOLDER_SUMMARY_RE.test(text) ? "" : text;
}

/** A card is meaningful only when at least one section carries real prose. */
function summaryFieldsAreMeaningful(fields: LiteratureSummaryFields): boolean {
  return Object.values(fields).some(
    (value) => !PLACEHOLDER_SUMMARY_RE.test(value.trim()) && value.trim().length > 0,
  );
}

/** Parse a persisted aiSummary and decide whether it is a real summary. */
export function parsedSummaryIsMeaningful(text: string | undefined): boolean {
  if (text === undefined || text.trim() === "") return false;
  return summaryFieldsAreMeaningful(parseLiteratureSummaryText(text));
}

/** True when the entry already carries a meaningful persisted AI summary. */
export function hasPersistedSummary(entry: Pick<AcademicLiteratureEntry, "aiSummary">): boolean {
  return parsedSummaryIsMeaningful(entry.aiSummary);
}

/** True when the entry carries usable abstract text (blank counts as absent). */
function hasAbstractText(entry: Pick<AcademicLiteratureEntry, "abstract">): boolean {
  return typeof entry.abstract === "string" && entry.abstract.trim() !== "";
}

/**
 * True when a stored entry (fullText body) or a list row (hasFullText flag, plan
 * 1.0.29 list projection omits the body) carries an open-access full text.
 */
function hasFullText(entry: { fullText?: string; hasFullText?: boolean }): boolean {
  if (typeof entry.fullText === "string" && entry.fullText.trim() !== "") return true;
  return entry.hasFullText === true;
}

/** Full-text body when present; list rows omit it and only carry the flags. */
function fullTextBodyOf(entry: { fullText?: string }): string {
  return typeof entry.fullText === "string" ? entry.fullText.trim() : "";
}

/** Full-text char count: body length when available, else the list-row metadata. */
function fullTextCharsOf(entry: { fullText?: string; fullTextChars?: number }): number | undefined {
  const body = fullTextBodyOf(entry);
  if (body !== "") return body.length;
  return typeof entry.fullTextChars === "number" ? entry.fullTextChars : undefined;
}

/** Information level derivable from stored data alone (no lookup). */
function informationLevelOf(entry: {
  abstract?: string;
  fullText?: string;
  hasFullText?: boolean;
}): LiteratureInformationLevel {
  if (hasFullText(entry)) return "full_text";
  return hasAbstractText(entry) ? "abstract" : "metadata";
}

/** Cached batch row: reconstructed from entry.aiSummary, no model call. */
function cachedSummaryItem(entry: AcademicLiteratureEntry): LiteratureBatchSummaryItem {
  const fullTextChars = fullTextCharsOf(entry);
  return {
    literatureId: entry.id,
    citeKey: entry.citeKey,
    title: entry.title,
    ...parseLiteratureSummaryText(entry.aiSummary ?? ""),
    // basedOnAbstracts is false exactly when the card was grounded in full text.
    basedOnAbstracts: !hasFullText(entry),
    // The source that originally supplied the source material is only persisted
    // for full texts (entry.fullTextSource); the level otherwise derives from the
    // entry itself.
    informationLevel: informationLevelOf(entry),
    ...(fullTextChars !== undefined ? { fullTextChars } : {}),
    ...(fullTextChars !== undefined &&
    entry.fullTextSource !== undefined &&
    entry.fullTextSource !== ""
      ? { fullTextSource: entry.fullTextSource }
      : {}),
    generatedAt: entry.aiSummaryAt ?? Date.now(),
    cached: true,
  };
}

/** Batch limit guard (the route also validates this; direct service calls stay safe). */
function normalizeBatchLimit(limit: number | undefined): number {
  if (limit === undefined) return DEFAULT_LITERATURE_SUMMARY_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LITERATURE_SUMMARY_ITEMS) {
    throw new AcademicError(400, "limit 必须是 1-" + MAX_LITERATURE_SUMMARY_ITEMS + " 的整数");
  }
  return limit;
}

/**
 * One entry just before summarization: the prepared entry (possibly enriched
 * with an auto-completed abstract) plus the provenance the result must report.
 */
interface PreparedLiteratureEntry {
  entry: AcademicLiteratureEntry;
  informationLevel: LiteratureInformationLevel;
  /** set only when this preparation call recovered + stored the abstract */
  abstractSource?: LiteratureAbstractSource;
  /** set when the summary is grounded in full text (stored or just fetched) */
  fullTextSource?: string;
  /** chars of the full text used for the prompt (only with full_text) */
  fullTextChars?: number;
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

/**
 * Research Copilot service: five advisory operations over injected
 * project/literature/document ports. Every method loads stored data first
 * (404), then checks the LLM availability (503), then validates the request
 * semantics (400), then calls the model (502 on failure/empty output). The only
 * writes are the opt-in literature-summary persistence (plan/1.0.28).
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

  /**
   * POST /academic/projects/:projectId/ai/literature-summary
   *
   * Options.persist defaults to false, keeping the original read-only behaviour:
   * with persist=true the card is written back as entry.aiSummary/aiSummaryAt.
   * Before generating, an entry with no abstract but with a DOI gets one
   * best-effort abstract lookup (plan/1.0.28) — a successful hit is written to
   * the library and the result reports abstractSource/informationLevel.
   */
  async literatureSummary(
    uid: string,
    projectId: string,
    ref: string,
    options: { persist?: boolean } = {},
  ): Promise<LiteratureSummaryResult> {
    const project = await this.requireProject(uid, projectId);
    const reference = requireRef(ref);
    const entry = await this.requireLiterature(uid, project.id, reference);
    this.ensureEnabled("literature-summary");
    const prepared = await this.prepareLiteratureEntry(uid, project.id, entry);
    const result = await this.generateLiteratureSummary(uid, project, prepared);
    if (options.persist === true) {
      await this.persistLiteratureSummary(uid, project.id, prepared.entry, result);
    }
    return result;
  }

  /**
   * POST /academic/projects/:projectId/literature/:ref/enrich (plan/1.0.28)
   *
   * Non-LLM abstract completion. Only an entry with a blank abstract AND a DOI
   * is looked up; a hit is written back to the library (entry.abstract) and
   * answered as enriched=true. Everything else is a 200 with enriched=false and
   * a readable reason, so the UI can distinguish "already has an abstract" from
   * "source missed" without guessing. Unknown project/literature → 404.
   */
  async enrichLiteratureAbstract(
    uid: string,
    projectId: string,
    ref: string,
  ): Promise<LiteratureAbstractEnrichResult> {
    const project = await this.requireProject(uid, projectId);
    const reference = requireRef(ref);
    const entry = await this.requireLiterature(uid, project.id, reference);
    const identity = { literatureId: entry.id, citeKey: entry.citeKey, title: entry.title };
    if (hasAbstractText(entry)) {
      return { ...identity, abstract: entry.abstract, enriched: false, reason: "已有摘要" };
    }
    const doi = normalizeDoi(entry.doi);
    if (!doi) {
      return { ...identity, enriched: false, reason: "文献缺少 DOI，无法补全摘要" };
    }
    const client = this.deps.client;
    if (!client?.lookupWorkAbstract) {
      return { ...identity, enriched: false, reason: "未配置文献摘要来源" };
    }
    const found = await this.lookupAbstract(doi);
    if (!found) {
      return { ...identity, enriched: false, reason: "未能从外部来源补全摘要" };
    }
    const updated = await this.deps.literature.update(uid, project.id, entry.id, {
      abstract: found.abstract,
    });
    if (!updated) throw new AcademicError(404, "文献不存在或无权访问");
    return {
      ...identity,
      abstract: found.abstract,
      source: found.source,
      enriched: true,
    };
  }

  /**
   * POST /academic/projects/:projectId/literature/:ref/fulltext (plan/1.0.29)
   *
   * Non-LLM open-access full-text fetch. An entry that already carries full text
   * answers enriched=false ("该文献已有全文") with its chars/source; otherwise a
   * DOI is fetched through the layered client and the text is written back
   * (fullText/fullTextAt/fullTextSource/fullTextUrl). Every no-op is a 200 with a
   * readable reason; unknown project/literature → 404.
   */
  async enrichLiteratureFullText(
    uid: string,
    projectId: string,
    ref: string,
  ): Promise<LiteratureFullTextEnrichResult> {
    const project = await this.requireProject(uid, projectId);
    const reference = requireRef(ref);
    const entry = await this.requireLiterature(uid, project.id, reference);
    const identity = { literatureId: entry.id, citeKey: entry.citeKey, title: entry.title };
    if (hasFullText(entry)) {
      return {
        ...identity,
        enriched: false,
        reason: "该文献已有全文",
        chars: fullTextBodyOf(entry).length,
        ...(entry.fullTextSource !== undefined && entry.fullTextSource !== ""
          ? { source: entry.fullTextSource }
          : {}),
        ...(entry.fullTextUrl !== undefined && entry.fullTextUrl !== ""
          ? { url: entry.fullTextUrl }
          : {}),
      };
    }
    const doi = normalizeDoi(entry.doi);
    if (!doi) return { ...identity, enriched: false, reason: "文献缺少 DOI，无法抓取全文" };
    const client = this.deps.client;
    if (!client?.lookupWorkFullText) {
      return { ...identity, enriched: false, reason: "未配置文献全文来源" };
    }
    const found = await this.lookupFullText(doi);
    if (!found) return { ...identity, enriched: false, reason: "未找到可用的开放获取全文" };
    const updated = await this.deps.literature.update(uid, project.id, entry.id, {
      fullText: found.text,
      fullTextAt: Date.now(),
      fullTextSource: found.source,
      fullTextUrl: found.url,
    });
    if (!updated) throw new AcademicError(404, "文献不存在或无权访问");
    return {
      ...identity,
      enriched: true,
      source: found.source,
      url: found.url,
      chars: found.text.length,
    };
  }

  /**
   * POST /academic/projects/:projectId/ai/literature-summaries (plan/1.0.28)
   *
   * Batch over the project library. Selection:
   * - explicit literatureIds (max 10, unknown -> 404) keep their order; entries
   *   that already carry a persisted summary are returned as cached unless
   *   force=true regenerates them;
   * - no ids: the default scope is the unsummarized entries, at most `limit`
   *   (default 5); force=true widens it to the whole library so a bulk
   *   regeneration is possible.
   *
   * Every generated card is persisted onto the entry. A single-paper failure is
   * collected in `failed` and never aborts the batch; the request only fails
   * with 502 when nothing could be produced at all.
   */
  async summarizeLiteratureBatch(
    uid: string,
    projectId: string,
    input: { literatureIds?: readonly string[]; limit?: number; force?: boolean } = {},
  ): Promise<LiteratureBatchSummaryResult> {
    const project = await this.requireProject(uid, projectId);
    const requested = (input.literatureIds ?? []).map((item) => item.trim()).filter((item) => item !== "");
    if (requested.length > MAX_LITERATURE_SUMMARY_ITEMS) {
      throw new AcademicError(400, "一次最多总结 " + MAX_LITERATURE_SUMMARY_ITEMS + " 篇文献");
    }
    const limit = normalizeBatchLimit(input.limit);
    const force = input.force === true;
    let candidates: AcademicLiteratureEntry[];
    if (requested.length > 0) {
      const entries = await this.deps.literature.list(uid, project.id);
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
      const entries = await this.deps.literature.list(uid, project.id);
      const pool = force ? entries : entries.filter((entry) => !hasPersistedSummary(entry));
      candidates = pool.slice(0, limit);
    }
    if (candidates.length === 0) {
      throw new AcademicError(
        400,
        force
          ? "没有可总结的文献：项目文献库为空，请先导入文献或指定 literatureIds。"
          : "没有可总结的文献：项目内文献均已生成摘要，可用 force=true 重新总结。",
      );
    }
    // An all-cached batch answers without a model call, so a missing gateway only
    // matters when at least one entry actually has to be generated.
    const needsGeneration = candidates.some((entry) => force || !hasPersistedSummary(entry));
    if (needsGeneration) this.ensureEnabled("literature-summary");
    const summaries: LiteratureBatchSummaryItem[] = [];
    const failed: LiteratureBatchSummaryFailure[] = [];
    for (const entry of candidates) {
      if (!force && hasPersistedSummary(entry)) {
        summaries.push(cachedSummaryItem(entry));
        continue;
      }
      try {
        // prepareLiteratureEntry + generateLiteratureSummary +
        // persistLiteratureSummary is exactly the single-paper path: one prompt
        // builder, one schema, one write shape (and one abstract auto-complete).
        const prepared = await this.prepareLiteratureEntry(uid, project.id, entry);
        const result = await this.generateLiteratureSummary(uid, project, prepared);
        await this.persistLiteratureSummary(uid, project.id, prepared.entry, result);
        summaries.push({ ...result, cached: false });
      } catch (err) {
        failed.push({ literatureId: entry.id, citeKey: entry.citeKey, error: errorMessage(err) });
      }
    }
    if (summaries.length === 0 && failed.length > 0) {
      throw new AcademicError(
        502,
        OPERATION_LABEL("literature-summary") +
          "失败：本批 " +
          failed.length +
          " 篇文献均未生成摘要（" +
          failed[0]!.error +
          "）。",
      );
    }
    return { projectId: project.id, summaries, failed, generatedAt: Date.now() };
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

  /**
   * Best-effort source-material preparation for one library entry.
   *
   * Layering (plan/1.0.29 + 1.0.28):
   * - stored open-access full text wins (informationLevel="full_text");
   * - otherwise a DOI triggers an OA full-text fetch; a hit is written back to the
   *   library so later summaries/batches reuse it;
   * - otherwise an abstract is auto-completed (plan/1.0.28) and written back;
   * - otherwise the entry is summarized at informationLevel="metadata".
   *
   * Failures (network, write, no source) NEVER abort the summary: the next layer
   * is tried and the result reports the level actually used. The full-text client
   * bounds each paper's lookup internally (12s per source, 40s total), so one
   * stuck open-access source cannot stall a single or batch summary past the
   * gateway read timeout.
   */
  private async prepareLiteratureEntry(
    uid: string,
    projectId: string,
    entry: AcademicLiteratureEntry,
  ): Promise<PreparedLiteratureEntry> {
    let current = entry;
    // List rows omit the fullText body (plan/1.0.29 projection) and only carry
    // hasFullText/fullTextChars; load the single entry when the prompt needs the
    // actual text. A failed load falls through to the DOI/abstract layers.
    if (hasFullText(entry) && fullTextBodyOf(entry) === "") {
      try {
        const loaded = await this.deps.literature.get(uid, projectId, entry.id);
        if (loaded && fullTextBodyOf(loaded) !== "") current = loaded;
      } catch (err) {
        log.warn("[COPILOT] full-text load failed entry=" + entry.id + ": " + errorMessage(err));
      }
    }
    const fullText = fullTextBodyOf(current);
    if (fullText !== "") {
      return {
        entry: current,
        informationLevel: "full_text",
        ...(current.fullTextSource !== undefined && current.fullTextSource !== ""
          ? { fullTextSource: current.fullTextSource }
          : {}),
        fullTextChars: fullText.length,
      };
    }
    const doi = normalizeDoi(current.doi);
    if (doi) {
      const fetchedFullText = await this.lookupFullText(doi);
      if (fetchedFullText) {
        return this.writeBackFullText(uid, projectId, current, fetchedFullText);
      }
    }
    if (hasAbstractText(current)) return { entry: current, informationLevel: "abstract" };
    if (!doi) return { entry: current, informationLevel: "metadata" };
    const found = await this.lookupAbstract(doi);
    if (!found) return { entry: current, informationLevel: "metadata" };
    try {
      const updated = await this.deps.literature.update(uid, projectId, current.id, {
        abstract: found.abstract,
      });
      return {
        entry: updated ?? { ...current, abstract: found.abstract },
        informationLevel: "abstract",
        abstractSource: found.source,
      };
    } catch (err) {
      // The write failed but the recovered text is still valid input; summarize
      // from it and report the source (the next call will retry the write).
      log.warn(
        "[COPILOT] abstract write-back failed entry=" + current.id + ": " + errorMessage(err),
      );
      return {
        entry: { ...current, abstract: found.abstract },
        informationLevel: "abstract",
        abstractSource: found.source,
      };
    }
  }

  /**
   * Persists a fetched open-access full text on the entry (plan/1.0.29) and
   * returns the prepared entry. A failed write still uses the fetched text for
   * this summary (the next call retries the write) — same rule as abstracts.
   */
  private async writeBackFullText(
    uid: string,
    projectId: string,
    entry: AcademicLiteratureEntry,
    found: LiteratureWorkFullText,
  ): Promise<PreparedLiteratureEntry> {
    const patch = {
      fullText: found.text,
      fullTextAt: Date.now(),
      fullTextSource: found.source,
      fullTextUrl: found.url,
    };
    const prepared = (target: AcademicLiteratureEntry): PreparedLiteratureEntry => ({
      entry: target,
      informationLevel: "full_text",
      fullTextSource: found.source,
      fullTextChars: found.text.length,
    });
    try {
      const updated = await this.deps.literature.update(uid, projectId, entry.id, patch);
      return prepared(updated ?? { ...entry, ...patch });
    } catch (err) {
      log.warn("[COPILOT] full-text write-back failed entry=" + entry.id + ": " + errorMessage(err));
      return prepared({ ...entry, ...patch });
    }
  }

  /** DOI → open-access full text through the optional injected client; null on absence/miss/failure (never throws). */
  private async lookupFullText(doi: string): Promise<LiteratureWorkFullText | null> {
    const client = this.deps.client;
    const lookup = client?.lookupWorkFullText;
    if (!client || !lookup) return null;
    try {
      const found = await lookup.call(client, doi);
      const text = found?.text?.trim() ?? "";
      if (!found || text === "") return null;
      return { ...found, text };
    } catch (err) {
      log.warn("[COPILOT] full-text lookup failed doi=" + doi + ": " + errorMessage(err));
      return null;
    }
  }

  /** DOI → abstract through the optional injected client; null on absence/miss/failure (never throws). */
  private async lookupAbstract(
    doi: string,
  ): Promise<{ abstract: string; source: LiteratureAbstractSource } | null> {
    const client = this.deps.client;
    const lookup = client?.lookupWorkAbstract;
    if (!client || !lookup) return null;
    try {
      const found = await lookup.call(client, doi);
      const abstract = found?.abstract?.trim() ?? "";
      if (!found || abstract === "") return null;
      return { abstract, source: found.source };
    } catch (err) {
      log.warn("[COPILOT] abstract lookup failed doi=" + doi + ": " + errorMessage(err));
      return null;
    }
  }

  /**
   * Shared single-paper generation: the one prompt builder + schema + empty-answer
   * guard used by both the single endpoint and the batch loop (no duplicated
   * prompt/parsing code). Takes the prepared entry so the prompt sees an
   * auto-completed abstract and the result reports its provenance.
   */
  private async generateLiteratureSummary(
    uid: string,
    project: AcademicProject,
    prepared: PreparedLiteratureEntry,
  ): Promise<LiteratureSummaryResult> {
    const entry = prepared.entry;
    const output = await this.generateStructured(
      "literature-summary",
      literatureSummarySchema,
      uid,
      buildLiteratureSummaryPrompt(project, entry),
    );
    const fields: LiteratureSummaryFields = {
      problem: normalizeSummaryField(clip(output.problem, MAX_SUMMARY_FIELD_CHARS)),
      method: normalizeSummaryField(clip(output.method, MAX_SUMMARY_FIELD_CHARS)),
      findings: normalizeSummaryField(clip(output.findings, MAX_SUMMARY_FIELD_CHARS)),
      limitations: normalizeSummaryField(clip(output.limitations, MAX_SUMMARY_FIELD_CHARS)),
      relevance: normalizeSummaryField(clip(output.relevance, MAX_SUMMARY_FIELD_CHARS)),
    };
    if (!summaryFieldsAreMeaningful(fields)) {
      throw new AcademicError(
        502,
        OPERATION_LABEL("literature-summary") +
          "失败：模型只返回了占位符/空内容，未生成有效总结。请补充摘要或阅读笔记后重试。",
      );
    }
    return {
      literatureId: entry.id,
      citeKey: entry.citeKey,
      title: entry.title,
      ...fields,
      // false exactly when the card was grounded in the stored/fetched full text.
      basedOnAbstracts: prepared.informationLevel !== "full_text",
      informationLevel: prepared.informationLevel,
      ...(prepared.abstractSource !== undefined ? { abstractSource: prepared.abstractSource } : {}),
      ...(prepared.fullTextSource !== undefined
        ? { fullTextSource: prepared.fullTextSource }
        : {}),
      ...(prepared.fullTextChars !== undefined ? { fullTextChars: prepared.fullTextChars } : {}),
      generatedAt: Date.now(),
    };
  }

  /** Writes the card back as entry.aiSummary/aiSummaryAt (the only copilot write). */
  private async persistLiteratureSummary(
    uid: string,
    projectId: string,
    entry: AcademicLiteratureEntry,
    summary: LiteratureSummaryResult,
  ): Promise<void> {
    const updated = await this.deps.literature.update(uid, projectId, entry.id, {
      aiSummary: renderLiteratureSummaryText(summary),
      aiSummaryAt: summary.generatedAt,
    });
    if (!updated) throw new AcademicError(404, "文献不存在或无权访问");
  }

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
    // List rows omit the fullText body (plan/1.0.29 projection); the single-entry
    // path needs it for "already has full text" checks and the summary prompt.
    const full = await this.deps.literature.get(uid, projectId, entry.id);
    return full ?? entry;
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
