/**
 * Submission compliance checks (venue requirements -> check report).
 *
 * Pure evaluator + thin service wrapper:
 * - parseVenueRequirements() extracts word/page/figure/reference limits, citation
 *   style, anonymization and declaration requirements from the project's free-text
 *   venueRequirements (Chinese and English phrasings);
 * - evaluateCompliance() turns the manuscript, library and figures into a check
 *   list with pass/warn/fail/skip status and a pass flag;
 * - ResearchComplianceService loads the document/project/library/figures for the
 *   route layer and maps missing rows to AcademicError(404).
 *
 * No I/O in the evaluator; the service only reads through injected repositories.
 */

import {
  wordCount,
  type AcademicCitationStyle,
  type AcademicDocument,
  type AcademicDocumentRepository,
  type AcademicLiteratureEntry,
  type AcademicLiteratureRepository,
  type AcademicProject,
  type AcademicProjectRepository,
} from "../../repository/academic.js";
import type { ResearchFigure, ResearchFigureRepository } from "../../repository/research-artifacts.js";
import { parseCitationKeys } from "./research-citations.js";
import { AcademicError } from "./academic.js";

/** One check status: pass = within rules, warn = close to a limit, fail = violates, skip = no rule. */
export type ComplianceCheckStatus = "pass" | "warn" | "fail" | "skip";

/** One compliance check row shown by the UI. */
export interface ComplianceCheck {
  id: string;
  label: string;
  status: ComplianceCheckStatus;
  /** user-readable explanation, including the measured value and the rule */
  detail: string;
  /** grouping hint for the UI ("length" | "figures" | "references" | "declarations" | "structure") */
  category?: string;
}

/** Structured venue requirements (parsed from free text or supplied explicitly). */
export interface VenueRequirementsStructured {
  wordLimitMin?: number;
  wordLimitMax?: number;
  pageLimitMin?: number;
  pageLimitMax?: number;
  figureLimitMax?: number;
  tableLimitMax?: number;
  referenceLimitMin?: number;
  referenceLimitMax?: number;
  /** citation style the venue requires */
  citationStyle?: AcademicCitationStyle;
  /** double-blind / anonymized submission */
  anonymized?: boolean;
  requireDataAvailability?: boolean;
  requireConflictOfInterest?: boolean;
  requireCredit?: boolean;
  /** required section titles (normalized partial match) */
  requiredSections?: string[];
}

/** Measured manuscript metrics (also returned to the UI). */
export interface ComplianceMetrics {
  wordCount: number;
  /** estimate: words / wordsPerPage, rounded up */
  estimatedPages: number;
  figureCount: number;
  tableCount: number;
  referenceCount: number;
  citationCount: number;
}

/** Summary counters over checks. */
export interface ComplianceSummary {
  total: number;
  passed: number;
  warnings: number;
  failed: number;
  skipped: number;
}

/** Full compliance report returned by GET/POST /academic/documents/:id/compliance. */
export interface ComplianceReport {
  passed: boolean;
  documentId: string;
  projectId: string;
  title: string;
  generatedAt: number;
  requirements: VenueRequirementsStructured;
  metrics: ComplianceMetrics;
  checks: ComplianceCheck[];
  summary: ComplianceSummary;
}

/** Input of the pure evaluator. */
export interface ComplianceInput {
  document: Pick<AcademicDocument, "id" | "projectId" | "title" | "sections">;
  project?: Pick<
    AcademicProject,
    "venueRequirements" | "citationStyle" | "language" | "targetJournal" | "title" | "keywords"
  > | null;
  entries?: readonly AcademicLiteratureEntry[];
  figures?: readonly ResearchFigure[];
  /** explicit structured requirements; overrides the parsed ones field by field */
  requirements?: VenueRequirementsStructured;
  /** page estimate denominator (default 500 words/page, a common manuscript estimate) */
  wordsPerPage?: number;
  generatedAt?: number;
}

/** Repository ports required by the service. */
export interface ResearchComplianceDeps {
  documents: Pick<AcademicDocumentRepository, "getDocument">;
  projects: Pick<AcademicProjectRepository, "get">;
  literature: Pick<AcademicLiteratureRepository, "list">;
  figures?: Pick<ResearchFigureRepository, "list">;
}

// ---------------------------------------------------------------------------
// Venue requirement parsing
// ---------------------------------------------------------------------------

/** Strips thousands separators and parses a positive integer. */
function toCount(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const value = Number(raw.replace(/[,\s]/g, ""));
  return Number.isFinite(value) && value > 0 ? Math.round(value) : undefined;
}

/** First capture group of the first matching pattern that parses as a positive number. */
function firstCount(text: string, patterns: readonly RegExp[]): number | undefined {
  for (const pattern of patterns) {
    const match = text.match(pattern);
    const value = match ? toCount(match[1]) : undefined;
    if (value !== undefined) return value;
  }
  return undefined;
}

/** Word/token upper bound patterns ("不超过 8000 字", "no more than 8000 words"). */
const WORD_MAX_PATTERNS: readonly RegExp[] = [
  /(?:不超过|至多|最多|不多于|限制在|控制在)\s*(\d[\d,]*)\s*(?:字|词|words?|characters?)/i,
  /(\d[\d,]*)\s*(?:字|词|words?)\s*(?:以内|以下|之内)/i,
  /(?:no\s+more\s+than|at\s+most|maximum(?:\s+of)?|max(?:imum)?\s*(?:of|:)?|word\s*limit\s*:?)\s*(\d[\d,]*)\s*(?:字|词|words?)/i,
  /(?:字数|word\s*count)[^0-9]{0,12}(\d[\d,]*)/i,
];

/** Word/token lower bound patterns. */
const WORD_MIN_PATTERNS: readonly RegExp[] = [
  /(?:不少于|至少|不低于|最少)\s*(\d[\d,]*)\s*(?:字|词|words?)/i,
  /(?:no\s+less\s+than|at\s+least|minimum(?:\s+of)?)\s*(\d[\d,]*)\s*(?:字|词|words?)/i,
];

/** Page upper bound patterns. */
const PAGE_MAX_PATTERNS: readonly RegExp[] = [
  /(?:不超过|至多|最多|不多于|限制在|控制在)\s*(\d[\d,]*)\s*(?:页|pages?|pp\.?)/i,
  /(\d[\d,]*)\s*(?:页|pages?)\s*(?:以内|以下|之内)/i,
  /(?:no\s+more\s+than|at\s+most|maximum(?:\s+of)?|page\s*limit\s*:?)\s*(\d[\d,]*)\s*(?:页|pages?|pp\.?)/i,
  /(?:页数|page\s*count)[^0-9]{0,12}(\d[\d,]*)/i,
];

/** Page lower bound patterns. */
const PAGE_MIN_PATTERNS: readonly RegExp[] = [
  /(?:不少于|至少|不低于|最少)\s*(\d[\d,]*)\s*(?:页|pages?)/i,
  /(?:no\s+less\s+than|at\s+least|minimum(?:\s+of)?)\s*(\d[\d,]*)\s*(?:页|pages?)/i,
];

/** Figure upper bound patterns. */
const FIGURE_MAX_PATTERNS: readonly RegExp[] = [
  /(?:不超过|至多|最多|不多于|限制在)\s*(\d[\d,]*)\s*(?:幅|张|个)?\s*(?:图|figures?|figs?)/i,
  /(\d[\d,]*)\s*(?:幅|张|个)?\s*(?:图|figures?)\s*(?:以内|以下|之内)/i,
  /(?:图|figures?|figs?)\s*(?:数量)?\s*(?:不超过|至多|最多|不多于|限制在)\s*(\d[\d,]*)/i,
  /(?:figures?|figs?)\s*(?:limit|max(?:imum)?)[^0-9]{0,8}(\d[\d,]*)/i,
  /(?:no\s+more\s+than|at\s+most|maximum(?:\s+of)?|up\s+to)\s*(\d[\d,]*)\s*(?:figures?|figs?)/i,
];

/** Table upper bound patterns. */
const TABLE_MAX_PATTERNS: readonly RegExp[] = [
  /(?:不超过|至多|最多|不多于|限制在)\s*(\d[\d,]*)\s*(?:张|个)?\s*(?:表|tables?)/i,
  /(\d[\d,]*)\s*(?:张|个)?\s*(?:表|tables?)\s*(?:以内|以下|之内)/i,
  /(?:表|tables?)\s*(?:数量)?\s*(?:不超过|至多|最多|不多于|限制在)\s*(\d[\d,]*)/i,
  /(?:tables?)\s*(?:limit|max(?:imum)?)[^0-9]{0,8}(\d[\d,]*)/i,
  /(?:no\s+more\s+than|at\s+most|maximum(?:\s+of)?|up\s+to)\s*(\d[\d,]*)\s*(?:tables?)/i,
];

/** Reference minimum patterns ("参考文献不少于 30 篇"). */
const REFERENCE_MIN_PATTERNS: readonly RegExp[] = [
  /参考文献[^。;\n]{0,20}?(?:不少于|至少|不低于)\s*(\d[\d,]*)/i,
  /(?:不少于|至少|不低于|最少)\s*(\d[\d,]*)\s*(?:篇|条|references?|refs?)/i,
  /(?:no\s+less\s+than|at\s+least|minimum(?:\s+of)?)\s*(\d[\d,]*)\s*(?:篇|references?|refs?)/i,
];

/** Reference maximum patterns. */
const REFERENCE_MAX_PATTERNS: readonly RegExp[] = [
  /参考文献[^。;\n]{0,20}?(?:不超过|最多|至多)\s*(\d[\d,]*)/i,
  /(?:不超过|最多|至多)\s*(\d[\d,]*)\s*(?:篇|条|references?|refs?)/i,
  /(?:no\s+more\s+than|at\s+most|maximum(?:\s+of)?)\s*(\d[\d,]*)\s*(?:篇|references?|refs?)/i,
];

/** Citation style mentioned by the venue text. */
function parseCitationStyle(text: string): AcademicCitationStyle | undefined {
  if (/gb\/?\s*t?\s*7714/i.test(text)) return "gb7714";
  if (/\bapa\b/i.test(text)) return "apa";
  if (/\bieee\b/i.test(text)) return "ieee";
  if (/\bplain\b|无格式|不要求格式/i.test(text)) return "plain";
  return undefined;
}

/**
 * Extracts structured requirements from the project's free-text venueRequirements.
 * Missing requirements stay undefined (a check without a rule is skipped, never failed).
 */
export function parseVenueRequirements(text: string | undefined): VenueRequirementsStructured {
  const raw = (text ?? "").trim();
  if (raw === "") return {};
  const result: VenueRequirementsStructured = {};
  const wordMax = firstCount(raw, WORD_MAX_PATTERNS);
  if (wordMax !== undefined) result.wordLimitMax = wordMax;
  const wordMin = firstCount(raw, WORD_MIN_PATTERNS);
  if (wordMin !== undefined) result.wordLimitMin = wordMin;
  const pageMax = firstCount(raw, PAGE_MAX_PATTERNS);
  if (pageMax !== undefined) result.pageLimitMax = pageMax;
  const pageMin = firstCount(raw, PAGE_MIN_PATTERNS);
  if (pageMin !== undefined) result.pageLimitMin = pageMin;
  const figureMax = firstCount(raw, FIGURE_MAX_PATTERNS);
  if (figureMax !== undefined) result.figureLimitMax = figureMax;
  const tableMax = firstCount(raw, TABLE_MAX_PATTERNS);
  if (tableMax !== undefined) result.tableLimitMax = tableMax;
  const referenceMin = firstCount(raw, REFERENCE_MIN_PATTERNS);
  if (referenceMin !== undefined) result.referenceLimitMin = referenceMin;
  const referenceMax = firstCount(raw, REFERENCE_MAX_PATTERNS);
  if (referenceMax !== undefined) result.referenceLimitMax = referenceMax;
  const citationStyle = parseCitationStyle(raw);
  if (citationStyle !== undefined) result.citationStyle = citationStyle;
  if (/双盲|匿名|blind\s+review|anonymi[sz]ed/i.test(raw)) result.anonymized = true;
  if (/数据可用性|data\s+availability/i.test(raw)) result.requireDataAvailability = true;
  if (/利益冲突|conflict\s+of\s+interest|\bCOI\b/i.test(raw)) result.requireConflictOfInterest = true;
  if (/作者贡献|CRediT|author\s+contributions?/i.test(raw)) result.requireCredit = true;
  return result;
}

/** Fills parsed requirements with explicit values (explicit wins, undefined keeps parsed). */
export function mergeRequirements(
  parsed: VenueRequirementsStructured,
  explicit: VenueRequirementsStructured | undefined,
): VenueRequirementsStructured {
  if (!explicit) return parsed;
  const merged: VenueRequirementsStructured = { ...parsed };
  for (const key of Object.keys(explicit) as Array<keyof VenueRequirementsStructured>) {
    const value = explicit[key];
    if (value !== undefined) {
      (merged as Record<string, unknown>)[key] = value;
    }
  }
  return merged;
}

// ---------------------------------------------------------------------------
// Pure evaluator
// ---------------------------------------------------------------------------

/** Total manuscript words across sections (CJK-aware wordCount). */
function totalWords(sections: readonly { content: string }[]): number {
  return sections.reduce((sum, section) => sum + wordCount(section.content ?? ""), 0);
}

/** Normalized text of the manuscript (titles + bodies) for content/statement checks. */
function documentText(document: Pick<AcademicDocument, "title" | "sections">): string {
  return [document.title, ...document.sections.map((section) => section.title + "\n" + (section.content ?? ""))].join("\n");
}

/** Checks a measured value against optional min/max limits; near-max is a warning. */
function rangeCheck(
  value: number,
  min: number | undefined,
  max: number | undefined,
  label: string,
  unit: string,
): { status: ComplianceCheckStatus; detail: string } {
  if (min === undefined && max === undefined) {
    return { status: "skip", detail: label + "未设置限制" };
  }
  const rule = [
    min !== undefined ? "≥ " + min + unit : "",
    max !== undefined ? "≤ " + max + unit : "",
  ].filter(Boolean).join("，");
  if (max !== undefined && value > max) {
    return { status: "fail", detail: label + "超出上限：" + value + unit + " > " + max + unit };
  }
  if (min !== undefined && value < min) {
    return { status: "fail", detail: label + "低于下限：" + value + unit + " < " + min + unit };
  }
  if (max !== undefined && value < max && value >= Math.ceil(max * 0.9)) {
    return { status: "warn", detail: label + "接近上限：" + value + unit + "（" + rule + "）" };
  }
  return { status: "pass", detail: label + "符合要求：" + value + unit + "（" + rule + "）" };
}

/** Scans prose for [[fig:key]] / [[table:key]] tokens when no figure rows were loaded. */
function countReferenceTokens(text: string): { figures: number; tables: number } {
  const figures = new Set<string>();
  const tables = new Set<string>();
  for (const match of text.matchAll(/\[\[(fig|table):([^\]\s]+)\]\]/g)) {
    const kind = match[1];
    const key = match[2] ?? "";
    if (kind === "fig") figures.add(key);
    else tables.add(key);
  }
  return { figures: figures.size, tables: tables.size };
}

/** Finds the first section whose title or content matches the statement pattern. */
function findStatementSection(
  sections: readonly { title: string; content: string }[],
  pattern: RegExp,
): string | undefined {
  for (const section of sections) {
    if (pattern.test(section.title) || pattern.test(section.content)) return section.title;
  }
  return undefined;
}

/** A section title whose normalized form contains the required name. */
function findSectionByTitle(sections: readonly { title: string }[], required: string): string | undefined {
  const needle = required.trim().toLowerCase();
  if (needle === "") return undefined;
  return sections.find((section) => section.title.toLowerCase().includes(needle))?.title;
}

/**
 * Evaluates the compliance report.
 *
 * Every check is independent; a missing requirement is a skip (not a fail), so a
 * project without venueRequirements still gets a useful report. passed = no fail.
 */
export function evaluateCompliance(input: ComplianceInput): ComplianceReport {
  const document = input.document;
  const project = input.project ?? null;
  const entries = [...(input.entries ?? [])];
  const figures = [...(input.figures ?? [])];
  const wordsPerPage = Math.max(100, Math.floor(input.wordsPerPage ?? 500));
  const text = documentText(document);
  const words = totalWords(document.sections);
  const estimatedPages = Math.max(1, Math.ceil(words / wordsPerPage));
  const tokenCounts = countReferenceTokens(text);
  const figureCount = figures.filter((figure) => figure.kind === "figure").length || tokenCounts.figures;
  const tableCount = figures.filter((figure) => figure.kind === "table").length || tokenCounts.tables;
  const citationKeys = parseCitationKeys(text);
  const requirements = mergeRequirements(parseVenueRequirements(project?.venueRequirements), input.requirements);
  const checks: ComplianceCheck[] = [];

  const push = (
    id: string,
    label: string,
    category: string,
    result: { status: ComplianceCheckStatus; detail: string },
  ): void => {
    checks.push({ id, label, status: result.status, detail: result.detail, category });
  };

  // 1) length: word count + page estimate
  push("word-count", "字数", "length", rangeCheck(words, requirements.wordLimitMin, requirements.wordLimitMax, "全文", " 字"));
  const pageResult = rangeCheck(
    estimatedPages,
    requirements.pageLimitMin,
    requirements.pageLimitMax,
    "估算页数",
    " 页",
  );
  push(
    "page-estimate",
    "页数估算",
    "length",
    requirements.pageLimitMin === undefined && requirements.pageLimitMax === undefined
      ? {
          status: "pass",
          detail: "估算约 " + estimatedPages + " 页（按每页约 " + wordsPerPage + " 字；未指定页数要求）",
        }
      : { status: pageResult.status, detail: pageResult.detail + "（按每页约 " + wordsPerPage + " 字估算）" },
  );

  // 2) figures/tables
  push(
    "figure-count",
    "图数量",
    "figures",
    rangeCheck(figureCount, undefined, requirements.figureLimitMax, "图", " 幅"),
  );
  push(
    "table-count",
    "表数量",
    "figures",
    rangeCheck(tableCount, undefined, requirements.tableLimitMax, "表", " 个"),
  );

  // 3) references count + format
  push(
    "reference-count",
    "参考文献数量",
    "references",
    entries.length === 0
      ? { status: "warn", detail: "项目文献库为空，无法核对参考文献数量要求" }
      : rangeCheck(entries.length, requirements.referenceLimitMin, requirements.referenceLimitMax, "参考文献", " 篇"),
  );
  if (entries.length === 0) {
    push("reference-format", "参考文献格式", "references", {
      status: "skip",
      detail: "暂无参考文献，跳过格式检查",
    });
  } else {
    const incomplete = entries.filter((entry) => (entry.authors ?? []).length === 0 || !entry.year);
    const ratio = incomplete.length / entries.length;
    push("reference-format", "参考文献格式", "references", {
      status: ratio > 0.5 ? "warn" : "pass",
      detail:
        incomplete.length === 0
          ? "参考文献元数据完整（" + entries.length + " 条均有作者与年份）"
          : incomplete.length +
            "/" +
            entries.length +
            " 条参考文献缺少作者或年份，可能影响引用格式（可回文献库补全）",
    });
  }
  if (requirements.citationStyle !== undefined) {
    const actual = project?.citationStyle ?? "plain";
    push("citation-style", "引用风格", "references", {
      status: actual === requirements.citationStyle ? "pass" : "warn",
      detail:
        actual === requirements.citationStyle
          ? "项目引用风格与期刊要求一致（" + requirements.citationStyle + "）"
          : "期刊要求 " + requirements.citationStyle + "，项目当前为 " + actual + "（导出时会按项目设置渲染，可在项目设置中调整）",
    });
  }

  // 4) declarations / anonymization
  if (requirements.anonymized === true) {
    const hits: string[] = [];
    if (/[\w.+-]+@[\w-]+\.[\w.]+/.test(text)) hits.push("邮箱地址");
    if (/通讯作者|通信作者|作者简介|corresponding\s+author/i.test(text)) hits.push("作者信息");
    if (/基金项目|资助项目|grant\s+(?:no|number)|funding\s+agency/i.test(text)) hits.push("基金信息");
    if (/acknowledg(e)?ments?|致谢/i.test(text)) hits.push("致谢段落");
    push("anonymization", "匿名化", "declarations", {
      status: hits.length > 0 ? "fail" : "pass",
      detail:
        hits.length > 0
          ? "疑似未匿名：检测到" + hits.join("、") + "（双盲评审需移除作者/单位/基金等身份信息）"
          : "未检测到作者、邮箱、基金或致谢等身份信息",
    });
  } else {
    push("anonymization", "匿名化", "declarations", { status: "skip", detail: "该期刊未要求匿名投稿" });
  }

  const declarationCheck = (
    id: string,
    label: string,
    required: boolean | undefined,
    pattern: RegExp,
    patternText: string,
  ): void => {
    if (required !== true) {
      push(id, label, "declarations", { status: "skip", detail: "该期刊未要求" + label });
      return;
    }
    const section = findStatementSection(document.sections, pattern);
    push(id, label, "declarations",
      section !== undefined
        ? { status: "pass", detail: "已包含" + patternText + "（章节：" + section + "）" }
        : { status: "fail", detail: "缺少" + patternText + "（可在稿件中新增对应章节）" },
    );
  };
  declarationCheck("data-availability", "数据可用性声明", requirements.requireDataAvailability, /数据可用性|data\s+availability/i, "数据可用性声明");
  declarationCheck("conflict-of-interest", "利益冲突声明", requirements.requireConflictOfInterest, /利益冲突|conflict\s+of\s+interest|\bCOI\b/i, "利益冲突声明");
  declarationCheck("credit", "CRediT/作者贡献", requirements.requireCredit, /作者贡献|CRediT|author\s+contributions?/i, "作者贡献（CRediT）声明");

  // 5) required sections
  if (requirements.requiredSections !== undefined && requirements.requiredSections.length > 0) {
    const missing = requirements.requiredSections.filter((name) => findSectionByTitle(document.sections, name) === undefined);
    push("required-sections", "必需章节", "structure", {
      status: missing.length > 0 ? "fail" : "pass",
      detail:
        missing.length > 0
          ? "缺少期刊要求的章节：" + missing.join("、")
          : "章节齐全（" + requirements.requiredSections.join("、") + "）",
    });
  }

  const summary: ComplianceSummary = {
    total: checks.length,
    passed: checks.filter((check) => check.status === "pass").length,
    warnings: checks.filter((check) => check.status === "warn").length,
    failed: checks.filter((check) => check.status === "fail").length,
    skipped: checks.filter((check) => check.status === "skip").length,
  };
  return {
    passed: summary.failed === 0,
    documentId: document.id,
    projectId: document.projectId,
    title: document.title,
    generatedAt: input.generatedAt ?? Date.now(),
    requirements,
    metrics: {
      wordCount: words,
      estimatedPages,
      figureCount,
      tableCount,
      referenceCount: entries.length,
      citationCount: citationKeys.length,
    },
    checks,
    summary,
  };
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

/** Loads the manuscript/project/library/figures and runs the pure evaluator. */
export class ResearchComplianceService {
  constructor(private readonly deps: ResearchComplianceDeps) {}

  async check(
    uid: string,
    documentId: string,
    options: { requirements?: VenueRequirementsStructured; wordsPerPage?: number } = {},
  ): Promise<ComplianceReport> {
    const document = await this.deps.documents.getDocument(uid, documentId);
    if (!document) throw new AcademicError(404, "文档不存在或无权访问");
    const project = await this.deps.projects.get(uid, document.projectId);
    if (!project) throw new AcademicError(404, "项目不存在或无权访问");
    let entries: AcademicLiteratureEntry[] = [];
    try {
      entries = await this.deps.literature.list(uid, document.projectId);
    } catch {
      entries = [];
    }
    let figures: ResearchFigure[] = [];
    if (this.deps.figures) {
      try {
        figures = (await this.deps.figures.list(uid, document.projectId)).filter(
          (figure) => figure.documentId === undefined || figure.documentId === documentId,
        );
      } catch {
        figures = [];
      }
    }
    return evaluateCompliance({
      document,
      project,
      entries,
      figures,
      ...(options.requirements !== undefined ? { requirements: options.requirements } : {}),
      ...(options.wordsPerPage !== undefined ? { wordsPerPage: options.wordsPerPage } : {}),
    });
  }
}
