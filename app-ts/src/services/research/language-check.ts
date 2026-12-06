/**
 * Local academic language lint + approximate similarity vs library abstracts.
 *
 * Everything here is local and deterministic (no LLM, no network):
 * - style rules: long sentences, passive voice, repeated words, terminology
 *   inconsistency, mixed Chinese/English spacing, citation density;
 * - similarity: character n-gram Dice coefficient between the manuscript and
 *   each library abstract (title fallback), top-N hits — a cheap "did I copy a
 *   library abstract" pre-check, not a plagiarism verdict.
 *
 * checkLanguage() is pure (callers pass sections/abstracts); the service only
 * loads document/project/library rows through injected ports.
 */

import {
  wordCount,
  type AcademicDocumentRepository,
  type AcademicLanguage,
  type AcademicLiteratureEntry,
  type AcademicLiteratureRepository,
  type AcademicProjectRepository,
} from "../../repository/academic.js";
import { parseCitationKeys } from "./research-citations.js";
import { AcademicError } from "./academic.js";

/** Issue categories shown as chips in the UI. */
export type LanguageIssueCategory =
  | "long-sentence"
  | "passive-voice"
  | "repetition"
  | "terminology"
  | "mixed-language"
  | "citation-density"
  | "similarity";

/** Issue severity: info = style hint, warning = likely revision needed. */
export type LanguageIssueSeverity = "info" | "warning";

/** One lint finding. */
export interface LanguageIssue {
  id: string;
  rule: string;
  category: LanguageIssueCategory;
  severity: LanguageIssueSeverity;
  message: string;
  sectionKey?: string;
  sectionTitle?: string;
  excerpt?: string;
}

/** One similarity hit (top-N against library abstracts). */
export interface SimilarityHit {
  literatureId?: string;
  citeKey?: string;
  title: string;
  /** Dice coefficient 0..1, rounded to 3 decimals */
  score: number;
}

/** Summary counters. */
export interface LanguageCheckSummary {
  words: number;
  sentences: number;
  avgSentenceLength: number;
  longSentenceCount: number;
  /** passive sentences / all sentences, rounded to 3 decimals */
  passiveRatio: number;
  /** unique citations per 1000 words */
  citationDensity: number;
  issues: number;
}

/** Full report returned by POST /academic/documents/:id/language-check. */
export interface LanguageCheckReport {
  documentId?: string;
  title: string;
  language: AcademicLanguage;
  generatedAt: number;
  summary: LanguageCheckSummary;
  issues: LanguageIssue[];
  similarity: {
    enabled: boolean;
    top: SimilarityHit[];
  };
}

/** One manuscript section handed to the lint. */
export interface LanguageCheckSection {
  key?: string;
  title: string;
  content: string;
}

/** One library reference whose abstract is used for similarity. */
export interface LanguageCheckReference {
  id?: string;
  citeKey?: string;
  title: string;
  abstract?: string;
}

/** Optional glossary for terminology consistency (canonical term + accepted variants). */
export interface LanguageCheckGlossaryEntry {
  canonical: string;
  variants: string[];
}

/** Lint options (all optional; sensible defaults per language). */
export interface LanguageCheckOptions {
  language?: AcademicLanguage;
  /** long-sentence threshold: CJK chars for zh, words for en */
  maxSentenceLength?: number;
  /** passive-voice ratio above which a warning is reported (default 0.3) */
  passiveRatioThreshold?: number;
  /** run n-gram similarity (default true when references have abstracts) */
  similarity?: boolean;
  topN?: number;
  /** minimum Dice score kept in top hits (default 0.05) */
  minSimilarity?: number;
  /** character n-gram size (default 3) */
  ngramSize?: number;
  glossary?: LanguageCheckGlossaryEntry[];
  /** citation density threshold per 1000 words (default 1) */
  minCitationsPer1000?: number;
}

/** Input of the pure checker. */
export interface LanguageCheckInput {
  documentId?: string;
  title: string;
  sections: readonly LanguageCheckSection[];
  references?: readonly LanguageCheckReference[];
  /** precomputed citation keys; absent = parsed from the text */
  citationKeys?: readonly string[];
  options?: LanguageCheckOptions;
  generatedAt?: number;
}

/** Repository ports required by the service. */
export interface LanguageCheckDeps {
  documents: Pick<AcademicDocumentRepository, "getDocument">;
  projects: Pick<AcademicProjectRepository, "get">;
  literature: Pick<AcademicLiteratureRepository, "list">;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** CJK character count. */
function cjkCount(text: string): number {
  return text.match(/[\u4e00-\u9fff\u3400-\u4dbf]/g)?.length ?? 0;
}

/** Auto-detects the manuscript language from the CJK ratio (>= 20% => zh). */
function detectLanguage(sections: readonly LanguageCheckSection[]): AcademicLanguage {
  const text = sections.map((section) => section.content).join("\n");
  const letters = (text.match(/[\p{L}\p{N}]/gu) ?? []).length;
  if (letters === 0) return "zh";
  return cjkCount(text) / letters >= 0.2 ? "zh" : "en";
}

/** Splits prose into sentences (CJK terminal punctuation, newlines and English periods). */
function splitSentences(text: string): string[] {
  const normalized = text
    .replace(/\r\n/g, "\n")
    .replace(/([。！？!?；;])\s*/g, "$1\n")
    .replace(/([.!?])\s+/g, "$1\n");
  return normalized
    .split("\n")
    .map((sentence) => sentence.trim())
    .filter((sentence) => /[\p{L}\p{N}]/u.test(sentence));
}

/** Length of one sentence: CJK characters for zh, latin words for en. */
function sentenceLength(sentence: string, language: AcademicLanguage): number {
  if (language === "zh") return sentence.replace(/\s+/g, "").length;
  return sentence.split(/\s+/).filter((word) => /[\p{L}\p{N}]/u.test(word)).length;
}

/** First N characters of an excerpt (one line, trimmed). */
function excerptOf(text: string, max = 80): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : flat.slice(0, max) + "…";
}

/** Case/width-insensitive form for terminology comparisons. */
function foldTerm(text: string): string {
  return text.toLowerCase().normalize("NFKC");
}

/** Counts non-overlapping occurrences of a literal term (case-insensitive). */
function countOccurrences(text: string, term: string): number {
  const needle = term.trim().toLowerCase();
  if (needle === "") return 0;
  const haystack = text.toLowerCase();
  let count = 0;
  let index = haystack.indexOf(needle);
  while (index !== -1) {
    count += 1;
    index = haystack.indexOf(needle, index + needle.length);
  }
  return count;
}

/** Character n-grams of a normalized (letters/numbers only) text. */
function ngramSet(text: string, size: number): Set<string> {
  const normalized = text.toLowerCase().normalize("NFKC").replace(/[^\p{L}\p{N}]+/gu, "");
  const grams = new Set<string>();
  for (let index = 0; index + size <= normalized.length; index += 1) {
    grams.add(normalized.slice(index, index + size));
  }
  return grams;
}

/** Dice coefficient of two sets: 2|A∩B| / (|A|+|B|). */
function dice(left: Set<string>, right: Set<string>): number {
  if (left.size === 0 || right.size === 0) return 0;
  let shared = 0;
  for (const gram of left) {
    if (right.has(gram)) shared += 1;
  }
  return (2 * shared) / (left.size + right.size);
}

/** Top-N nearest library abstracts by character n-gram Dice score. */
export function findSimilarityHits(
  text: string,
  references: readonly LanguageCheckReference[],
  options: { topN?: number; minSimilarity?: number; ngramSize?: number } = {},
): SimilarityHit[] {
  const size = Math.max(2, options.ngramSize ?? 3);
  const minScore = Math.max(0, Math.min(1, options.minSimilarity ?? 0.05));
  const topN = Math.max(1, Math.min(20, options.topN ?? 5));
  const documentGrams = ngramSet(text, size);
  if (documentGrams.size === 0) return [];
  const hits: SimilarityHit[] = [];
  for (const reference of references) {
    const target = (reference.abstract ?? "").trim() || (reference.title ?? "").trim();
    if (target.length < size * 2) continue;
    const score = dice(documentGrams, ngramSet(target, size));
    if (score < minScore) continue;
    hits.push({
      ...(reference.id !== undefined ? { literatureId: reference.id } : {}),
      ...(reference.citeKey !== undefined ? { citeKey: reference.citeKey } : {}),
      title: reference.title,
      score: Math.round(score * 1000) / 1000,
    });
  }
  return hits.sort((left, right) => right.score - left.score).slice(0, topN);
}

// ---------------------------------------------------------------------------
// Pure checker
// ---------------------------------------------------------------------------

/**
 * Runs every local rule and the similarity pre-check.
 *
 * Issues are not errors: the report is advisory, so an empty issues array means
 * "no style findings", never "prose is proven correct".
 */
export function checkLanguage(input: LanguageCheckInput): LanguageCheckReport {
  const options = input.options ?? {};
  const sections = input.sections;
  const language = options.language ?? detectLanguage(sections);
  const maxSentence = options.maxSentenceLength ?? (language === "zh" ? 60 : 35);
  const passiveThreshold = options.passiveRatioThreshold ?? 0.3;
  const issues: LanguageIssue[] = [];
  let issueSeq = 0;
  const nextId = (category: LanguageIssueCategory): string => {
    issueSeq += 1;
    return category + "-" + issueSeq;
  };

  // Sentence statistics (all sections).
  let sentenceTotal = 0;
  let longSentenceCount = 0;
  let passiveSentenceTotal = 0;
  const longSentenceSamples: Array<{ section: LanguageCheckSection; sentence: string; length: number }> = [];
  for (const section of sections) {
    for (const sentence of splitSentences(section.content)) {
      sentenceTotal += 1;
      const length = sentenceLength(sentence, language);
      if (length > maxSentence) {
        longSentenceCount += 1;
        if (longSentenceSamples.length < 3) longSentenceSamples.push({ section, sentence, length });
      }
      if (hasPassiveVoice(sentence, language)) passiveSentenceTotal += 1;
    }
  }
  for (const sample of longSentenceSamples) {
    issues.push({
      id: nextId("long-sentence"),
      rule: "long-sentence",
      category: "long-sentence",
      severity: "info",
      message:
        "长句（" + sample.length + " " + (language === "zh" ? "字" : "词") + "，建议不超过 " + maxSentence + "）：建议拆分或缩短。",
      sectionTitle: sample.section.title,
      ...(sample.section.key !== undefined ? { sectionKey: sample.section.key } : {}),
      excerpt: excerptOf(sample.sentence),
    });
  }

  // Passive voice ratio.
  const passiveRatio = sentenceTotal > 0 ? passiveSentenceTotal / sentenceTotal : 0;
  if (sentenceTotal > 0 && passiveRatio > passiveThreshold) {
    issues.push({
      id: nextId("passive-voice"),
      rule: "passive-voice",
      category: "passive-voice",
      severity: "warning",
      message:
        "被动语态比例偏高：" +
        Math.round(passiveRatio * 100) +
        "%（" +
        passiveSentenceTotal +
        "/" +
        sentenceTotal +
        " 句，阈值 " +
        Math.round(passiveThreshold * 100) +
        "%），建议改写为主动语态。",
    });
  }

  // Repeated words (adjacent duplicates) per section.
  for (const section of sections) {
    const text = section.content;
    const samples: string[] = [];
    for (const match of text.matchAll(/(?:\b([A-Za-z]{2,})\b)(?:\s+\1\b)+/gi)) {
      if (match[1] && !samples.includes(match[1])) samples.push(match[1]);
    }
    for (const match of text.matchAll(/([\u4e00-\u9fff]{2,4})\1/g)) {
      if (match[1] && !samples.includes(match[1])) samples.push(match[1]);
    }
    for (const word of samples.slice(0, 2)) {
      issues.push({
        id: nextId("repetition"),
        rule: "repetition",
        category: "repetition",
        severity: "info",
        message: "疑似重复用词「" + word + "」，请确认是否有意为之。",
        sectionTitle: section.title,
        ...(section.key !== undefined ? { sectionKey: section.key } : {}),
      });
    }
  }

  // Terminology consistency: glossary variants + acronym case mismatch.
  const fullText = sections.map((section) => section.content).join("\n");
  for (const entry of options.glossary ?? []) {
    const canonical = entry.canonical.trim();
    if (canonical === "") continue;
    if (countOccurrences(fullText, canonical) === 0) continue;
    const usedVariants = entry.variants
      .map((variant) => variant.trim())
      .filter((variant) => variant !== "" && foldTerm(variant) !== foldTerm(canonical))
      .filter((variant) => countOccurrences(fullText, variant) > 0);
    if (usedVariants.length > 0) {
      issues.push({
        id: nextId("terminology"),
        rule: "terminology",
        category: "terminology",
        severity: "warning",
        message: "术语不一致：同时使用「" + canonical + "」与「" + usedVariants.join("」「") + "」，请统一。",
      });
    }
  }
  const acronyms = new Set<string>();
  for (const match of fullText.matchAll(/\b[A-Z][A-Z0-9]{1,5}\b/g)) acronyms.add(match[0]);
  const caseMismatch: string[] = [];
  for (const acronym of acronyms) {
    if (caseMismatch.length >= 3) break;
    const lower = acronym.toLowerCase();
    if (!new RegExp("\\b" + lower + "\\b").test(fullText)) continue;
    if (new RegExp("\\b" + acronym + "\\b").test(fullText)) caseMismatch.push(acronym + " / " + lower);
  }
  if (caseMismatch.length > 0) {
    issues.push({
      id: nextId("terminology"),
      rule: "terminology-case",
      category: "terminology",
      severity: "info",
      message: "缩写大小写不一致：" + caseMismatch.join("、") + "，请统一写法。",
    });
  }

  // Mixed Chinese/English typography.
  const missingSpaces = (fullText.match(/[\u4e00-\u9fff][A-Za-z0-9]|[A-Za-z0-9][\u4e00-\u9fff]/g) ?? []).length;
  if (language === "zh" && missingSpaces > 5) {
    issues.push({
      id: nextId("mixed-language"),
      rule: "mixed-language-spacing",
      category: "mixed-language",
      severity: "info",
      message: "中英文之间缺少空格 " + missingSpaces + " 处（排版建议，如「使用Python编写」→「使用 Python 编写」）。",
    });
  }
  if (language === "en" && cjkCount(fullText) > 20) {
    issues.push({
      id: nextId("mixed-language"),
      rule: "mixed-language-cjk",
      category: "mixed-language",
      severity: "info",
      message: "英文稿件中检测到 " + cjkCount(fullText) + " 个中文字符，请确认语言一致。",
    });
  }

  // Citation density.
  const citationKeys = input.citationKeys !== undefined ? [...input.citationKeys] : parseCitationKeys(fullText);
  const uniqueCitations = new Set(citationKeys.filter((key) => key.trim() !== "")).size;
  const words = sections.reduce((sum, section) => sum + wordCount(section.content), 0);
  const citationDensity = words > 0 ? Math.round((uniqueCitations / words) * 1000 * 1000) / 1000 : 0;
  if (words >= 300 && uniqueCitations === 0) {
    issues.push({
      id: nextId("citation-density"),
      rule: "citation-density-empty",
      category: "citation-density",
      severity: "warning",
      message: "全文（约 " + words + " 字）未检测到引用，学术稿件通常需要引用支撑。",
    });
  } else if (words >= 500 && citationDensity < (options.minCitationsPer1000 ?? 1)) {
    issues.push({
      id: nextId("citation-density"),
      rule: "citation-density-low",
      category: "citation-density",
      severity: "info",
      message:
        "引用密度偏低：每 1000 字仅 " +
        citationDensity +
        " 条引用（建议 ≥ " +
        (options.minCitationsPer1000 ?? 1) +
        "），可补充关键文献。",
    });
  }

  // Approximate similarity vs library abstracts.
  const references = [...(input.references ?? [])];
  const similarityEnabled = options.similarity !== false && references.length > 0;
  const top = similarityEnabled
    ? findSimilarityHits(fullText, references, {
        ...(options.topN !== undefined ? { topN: options.topN } : {}),
        ...(options.minSimilarity !== undefined ? { minSimilarity: options.minSimilarity } : {}),
        ...(options.ngramSize !== undefined ? { ngramSize: options.ngramSize } : {}),
      })
    : [];
  for (const hit of top.slice(0, 3)) {
    if (hit.score < 0.35) continue;
    issues.push({
      id: nextId("similarity"),
      rule: "similarity-high",
      category: "similarity",
      severity: "warning",
      message:
        "与文献《" + hit.title + "》摘要的 n-gram 相似度较高（" + Math.round(hit.score * 100) + "%），请确认引用与原创性表述。",
    });
  }

  const sentences = Math.max(0, sentenceTotal);
  return {
    ...(input.documentId !== undefined ? { documentId: input.documentId } : {}),
    title: input.title,
    language,
    generatedAt: input.generatedAt ?? Date.now(),
    summary: {
      words,
      sentences,
      avgSentenceLength: sentences > 0 ? Math.round((words / sentences) * 10) / 10 : 0,
      longSentenceCount,
      passiveRatio: Math.round(passiveRatio * 1000) / 1000,
      citationDensity,
      issues: issues.length,
    },
    issues,
    similarity: { enabled: similarityEnabled, top },
  };
}

/** Passive-voice heuristic: Chinese 被/受到/遭到/得以/由…所, English be + past participle. */
function hasPassiveVoice(sentence: string, language: AcademicLanguage): boolean {
  if (language === "zh") {
    return /(?:被|受到|遭到|得以|经由|由[^，。]{1,12}所)/.test(sentence);
  }
  return /\b(?:is|are|was|were|be|been|being)\s+(?:\w+ly\s+)?\w+(?:ed|en)\b/i.test(sentence);
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

/** Loads manuscript/project/library and runs the pure checker. */
export class LanguageCheckService {
  constructor(private readonly deps: LanguageCheckDeps) {}

  async check(
    uid: string,
    documentId: string,
    options: LanguageCheckOptions = {},
  ): Promise<LanguageCheckReport> {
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
    const references: LanguageCheckReference[] = entries.map((entry) => ({
      id: entry.id,
      ...(entry.citeKey !== undefined ? { citeKey: entry.citeKey } : {}),
      title: entry.title,
      ...(entry.abstract !== undefined ? { abstract: entry.abstract } : {}),
    }));
    const language = options.language ?? project.language ?? undefined;
    return checkLanguage({
      documentId,
      title: document.title,
      sections: document.sections.map((section) => ({
        key: section.key,
        title: section.title,
        content: section.content,
      })),
      references,
      ...(language !== undefined ? { options: { ...options, language } } : { options }),
    });
  }
}
