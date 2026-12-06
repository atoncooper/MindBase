/**
 * Simulated peer review (LLM, five structured dimensions).
 *
 * The model returns issues + improvement directions only — never rewritten
 * manuscript prose — so the writing desk can show review-style feedback without
 * silently editing the user's draft. A missing gateway (or an injected disabled
 * switch) degrades to a clear 503 instead of a broken LLM call.
 */

import { generateObject } from "ai";
import type { LanguageModel } from "ai";
import { z } from "zod";
import { isAiGatewayConfigured } from "../../infra/ai-gateway.js";
import { createGatewayModel } from "../../llm/provider.js";
import { aiTelemetry } from "../../llm/tracing.js";
import {
  wordCount,
  type AcademicDocument,
  type AcademicDocumentRepository,
  type AcademicProject,
  type AcademicProjectRepository,
} from "../../repository/academic.js";
import { AcademicError } from "./academic.js";

/** Five review dimensions shown by the UI (fixed order). */
export const REVIEW_DIMENSIONS = ["method", "statistics", "novelty", "reproducibility", "expression"] as const;
export type ReviewDimension = (typeof REVIEW_DIMENSIONS)[number];

/** Chinese labels for the five dimensions. */
export const REVIEW_DIMENSION_LABELS: Record<ReviewDimension, string> = {
  method: "方法",
  statistics: "统计",
  novelty: "新颖性",
  reproducibility: "可复现性",
  expression: "表达",
};

/** One dimension's structured review. */
export interface DimensionReview {
  dimension: ReviewDimension;
  label: string;
  /** 1-10; 0 = the model did not return this dimension */
  score: number;
  summary: string;
  issues: string[];
  suggestions: string[];
}

/** Result returned by POST /academic/documents/:id/review-simulation. */
export interface ReviewSimulationResult {
  documentId: string;
  title: string;
  generatedAt: number;
  reviews: DimensionReview[];
  /** suggested rebuttal talking points (not manuscript text) */
  rebuttal: string[];
  overall: string;
}

/** Structured-output schema (JSON Schema via generateObject). */
const dimensionSchema = z.object({
  dimension: z.enum(REVIEW_DIMENSIONS),
  score: z.number().min(1).max(10),
  summary: z.string().default(""),
  issues: z.array(z.string()).default([]),
  suggestions: z.array(z.string()).default([]),
});

const reviewSchema = z.object({
  reviews: z.array(dimensionSchema).default([]),
  rebuttal: z.array(z.string()).default([]),
  overall: z.string().default(""),
});

type ReviewModelOutput = z.infer<typeof reviewSchema>;

/** Injectable structured-output call (tests supply a stub; default = AI SDK generateObject). */
export type ReviewGenerator = (args: {
  model: LanguageModel;
  system: string;
  prompt: string;
  uid: string;
}) => Promise<ReviewModelOutput>;

const defaultGenerator: ReviewGenerator = async (args) => {
  const { object } = await generateObject({
    model: args.model,
    schema: reviewSchema,
    system: args.system,
    prompt: args.prompt,
    temperature: 0.3,
    maxRetries: 2,
    ...aiTelemetry("academic.review_simulation"),
  });
  return object as ReviewModelOutput;
};

/** Injected ports; the composition root also decides whether review simulation is enabled. */
export interface ReviewerSimulationDeps {
  documents: Pick<AcademicDocumentRepository, "getDocument">;
  projects: Pick<AcademicProjectRepository, "get">;
  /** injectable for tests; default = gateway generateObject */
  generate?: ReviewGenerator;
  /** injectable model (tests); default = gateway model */
  model?: LanguageModel;
  /** explicit enable switch; default = isAiGatewayConfigured() */
  enabled?: boolean;
  /** model id override (config model list); empty = config.llm.model */
  modelId?: string;
}

/** Per-section prompt budget (chars). */
const MAX_SECTION_CHARS = 4000;
const MAX_TOTAL_CHARS = 20000;

const SYSTEM_PROMPT =
  "你是一位资深同行评审专家，具备方法学、统计、领域前沿、可复现性与学术写作五方面经验。" +
  "请只输出结构化评审意见：issues 逐条指出具体问题，suggestions 给出改进方向（不要提供可直接粘贴的改写段落）；" +
  "严禁改写、代写或输出任何稿件正文。语言与稿件一致（中文稿件用中文）。";

/** Truncates a string to at most max characters with a trailing marker. */
function clip(text: string, max: number): string {
  const trimmed = text.trim();
  return trimmed.length <= max ? trimmed : trimmed.slice(0, max) + "…（后文已截断）";
}

/** Builds the review prompt from the document + project metadata (read-only). */
export function buildReviewPrompt(
  document: Pick<AcademicDocument, "title" | "sections">,
  project?: Pick<
    AcademicProject,
    "title" | "field" | "targetJournal" | "paperType" | "language" | "researchQuestion" | "keywords"
  > | null,
): string {
  const lines: string[] = [];
  if (project) {
    const meta: string[] = [];
    if (project.targetJournal) meta.push("目标期刊/会议：" + project.targetJournal);
    if (project.field) meta.push("研究领域：" + project.field);
    meta.push("稿件类型：" + project.paperType);
    if (project.language) meta.push("语言：" + (project.language === "en" ? "英文" : "中文"));
    if (project.researchQuestion) meta.push("研究问题：" + clip(project.researchQuestion, 500));
    if (project.keywords && project.keywords.length > 0) meta.push("关键词：" + project.keywords.join("、"));
    lines.push("【稿件信息】", ...meta, "");
  }
  const sections = [...document.sections].sort((left, right) => left.order - right.order);
  const totalWords = sections.reduce((sum, section) => sum + wordCount(section.content), 0);
  lines.push("【稿件标题】" + document.title, "【全文字数】约 " + totalWords + " 字", "【正文】");
  let budget = MAX_TOTAL_CHARS;
  for (const section of sections) {
    if (budget <= 0) break;
    const body = clip(section.content ?? "", Math.min(MAX_SECTION_CHARS, budget));
    budget -= body.length;
    lines.push("## " + section.title, body, "");
  }
  lines.push(
    "请从 method（方法）、statistics（统计）、novelty（新颖性）、reproducibility（可复现性）、expression（表达）" +
      "五个维度各给出 1-10 分、简评、问题清单与改进建议，并给出 overall 总评与 rebuttal 回复要点（作者如何回应审稿人，而非改稿）。",
  );
  return lines.join("\n");
}

/** Trims/deduplicates/limits a string list coming from the model. */
function cleanList(values: readonly string[] | undefined, maxItems: number, maxLen = 400): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values ?? []) {
    const trimmed = (value ?? "").trim();
    if (trimmed === "" || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed.length <= maxLen ? trimmed : trimmed.slice(0, maxLen));
    if (result.length >= maxItems) break;
  }
  return result;
}

/** Normalizes the model output into exactly five ordered dimensions. */
export function normalizeReviews(output: ReviewModelOutput): DimensionReview[] {
  const byDimension = new Map<ReviewDimension, z.infer<typeof dimensionSchema>>();
  for (const review of output.reviews ?? []) {
    if (!byDimension.has(review.dimension)) byDimension.set(review.dimension, review);
  }
  return REVIEW_DIMENSIONS.map((dimension) => {
    const review = byDimension.get(dimension);
    const score = review ? Math.max(1, Math.min(10, Math.round(review.score))) : 0;
    return {
      dimension,
      label: REVIEW_DIMENSION_LABELS[dimension],
      score,
      summary: review && review.summary.trim() !== "" ? clip(review.summary, 1200) : "模型未返回该维度的简评。",
      issues: cleanList(review?.issues, 8),
      suggestions: cleanList(review?.suggestions, 6),
    };
  });
}

/**
 * Loads the manuscript and asks the platform LLM for a five-dimension review.
 *
 * Degradation: no gateway key (and no explicit enabled=true) -> 503 with a
 * readable message; an LLM/network failure -> 502. Nothing is persisted.
 */
export class ReviewerSimulationService {
  constructor(private readonly deps: ReviewerSimulationDeps) {}

  /** True when an LLM is configured (or the caller explicitly forced enabled). */
  get enabled(): boolean {
    if (this.deps.enabled !== undefined) return this.deps.enabled;
    return isAiGatewayConfigured();
  }

  async simulate(uid: string, documentId: string): Promise<ReviewSimulationResult> {
    const document = await this.deps.documents.getDocument(uid, documentId);
    if (!document) throw new AcademicError(404, "文档不存在或无权访问");
    const project = await this.deps.projects.get(uid, document.projectId);
    if (!project) throw new AcademicError(404, "项目不存在或无权访问");
    if (!this.enabled) {
      throw new AcademicError(503, "模拟审稿未启用：未配置 AI 网关（AI_GATEWAY__API_KEY）。");
    }
    const model =
      this.deps.model ??
      createGatewayModel("academic_review", {
        uid,
        temperature: 0.3,
        ...(this.deps.modelId && this.deps.modelId.trim() !== "" ? { model: this.deps.modelId.trim() } : {}),
      });
    const generate = this.deps.generate ?? defaultGenerator;
    let output: ReviewModelOutput;
    try {
      output = await generate({ model, system: SYSTEM_PROMPT, prompt: buildReviewPrompt(document, project), uid });
    } catch (err) {
      throw new AcademicError(502, "模拟审稿失败：" + (err instanceof Error ? err.message : String(err)));
    }
    return {
      documentId,
      title: document.title,
      generatedAt: Date.now(),
      reviews: normalizeReviews(output),
      rebuttal: cleanList(output.rebuttal, 10, 500),
      overall: clip(output.overall ?? "", 2000),
    };
  }
}
