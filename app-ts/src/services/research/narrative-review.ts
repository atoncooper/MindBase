/**
 * Narrative literature review generation (research P1 item 11).
 *
 * Builds a themed Markdown review from the project literature library
 * (title/authors/year/venue/abstract/notes/tags/keywords) with [@citeKey]
 * citations, then validates the citations against the library so the LLM can
 * never invent a reference key.
 *
 * Layer: service. No storage of its own beyond the project event feed; the LLM
 * call is injectable (tests use a fake) and defaults to the platform gateway
 * (src/llm/provider.ts). A deployment without an LLM fails loudly (503/502) —
 * this service never silently returns a fabricated review.
 */
import { generateText } from "ai";
import { createGatewayModel } from "../../llm/provider.js";
import { isAiGatewayConfigured } from "../../infra/ai-gateway.js";
import type {
  AcademicEventRepository,
  AcademicLiteratureEntry,
  AcademicLiteratureRepository,
  AcademicProject,
  AcademicProjectRepository,
} from "../../repository/academic.js";
import { createLogger } from "../../logger.js";

const log = createLogger("NARRATIVE-REVIEW");

/** Domain error mapped onto an HTTP status by the route layer. */
export class NarrativeReviewError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "NarrativeReviewError";
  }
}

/** Named length presets: target character budget of the generated Markdown body. */
export const NARRATIVE_LENGTHS = {
  short: 1500,
  medium: 3000,
  long: 6000,
} as const;
/** One named length preset (see NARRATIVE_LENGTHS). */
export type NarrativeLength = keyof typeof NARRATIVE_LENGTHS;

/** Absolute bounds for a numeric length request (characters). */
export const NARRATIVE_MIN_CHARS = 500;
export const NARRATIVE_MAX_CHARS = 8000;
/** Hard cap on literature entries included in one prompt (context budget). */
export const NARRATIVE_MAX_LITERATURE = 40;
/** Per-entry excerpt budgets inside the prompt. */
const ABSTRACT_PROMPT_CHARS = 600;
const NOTES_PROMPT_CHARS = 300;
/** Theme/field caps. */
const MAX_THEME_CHARS = 200;

/** Result of one generation (Markdown + audit fields the UI shows). */
export interface NarrativeReviewResult {
  markdown: string;
  title: string;
  theme: string;
  /** requested preset label, or the clamped numeric budget as a string */
  length: string;
  maxChars: number;
  /** number of library entries included in the prompt */
  literatureUsed: number;
  /** citeKeys actually cited ([@key] occurrences that exist in the library) */
  citations: string[];
  warnings: string[];
  /** true when only metadata/abstracts were available (no full text in the library) */
  basedOnAbstracts: boolean;
}

/** Injectable LLM call (tests supply a fake; default = gateway generateText). */
export type NarrativeReviewGenerator = (args: {
  uid: string;
  prompt: string;
  maxChars: number;
}) => Promise<string>;

const defaultGenerator: NarrativeReviewGenerator = async (args) => {
  const model = createGatewayModel("academic_narrative_review", {
    uid: args.uid,
    temperature: 0.4,
  });
  const { text } = await generateText({ model, prompt: args.prompt, maxRetries: 1 });
  return text;
};

/** Composition-root injected collaborators. */
export interface NarrativeReviewServiceDeps {
  projects: Pick<AcademicProjectRepository, "get">;
  literature: Pick<AcademicLiteratureRepository, "list">;
  events?: Pick<AcademicEventRepository, "append">;
  /** injectable for tests; default = platform gateway */
  generate?: NarrativeReviewGenerator;
  /** false = no LLM available (gateway key missing); defaults to isAiGatewayConfigured() */
  enabled?: boolean;
  /** clock injection for tests; defaults to Date.now. */
  now?: () => number;
}

/**
 * 叙述式文献综述生成：项目文献库 -> 带 [@citeKey] 的主题式 Markdown。
 * 结构固定为 背景 / 主题分节 / 分歧与争议 / 研究空白 / 结论。
 */
export class NarrativeReviewService {
  constructor(private readonly deps: NarrativeReviewServiceDeps) {}

  async generate(uid: string, projectId: string, body: unknown): Promise<NarrativeReviewResult> {
    const project = await this.requireProject(uid, projectId);
    const b = (body ?? {}) as Record<string, unknown>;
    const { label, maxChars } = resolveLength(b.length);
    const theme = resolveTheme(project, b.theme);
    const entries = await this.deps.literature.list(uid, projectId);
    if (entries.length === 0) {
      throw new NarrativeReviewError(422, "项目文献库为空：请先检索/导入文献，再生成综述。");
    }
    const usable = entries.slice(0, NARRATIVE_MAX_LITERATURE);
    const prompt = buildNarrativePrompt({ project, entries: usable, theme, maxChars });
    const enabled = this.deps.enabled ?? isAiGatewayConfigured();
    if (!this.deps.generate && !enabled) {
      throw new NarrativeReviewError(
        503,
        "LLM 未配置：综述生成需要平台 AI 网关（AI_GATEWAY__API_KEY），当前部署不可用。",
      );
    }
    const generate = this.deps.generate ?? defaultGenerator;
    let raw: string;
    try {
      raw = await generate({ uid, prompt, maxChars });
    } catch (err) {
      throw new NarrativeReviewError(
        502,
        "综述生成失败（LLM 不可用或返回异常）：" + (err instanceof Error ? err.message : String(err)),
      );
    }
    if (typeof raw !== "string" || raw.trim() === "") {
      throw new NarrativeReviewError(502, "综述生成失败：模型返回了空内容。");
    }
    const warnings: string[] = ["项目文献库只有元数据/摘要（无全文），综述标注为基于摘要生成。"];
    let markdown = stripCodeFence(raw).trim();
    const knownKeys = new Map(usable.map((entry) => [entry.citeKey.toLowerCase(), entry.citeKey]));
    const citations: string[] = [];
    const unknownKeys = new Set<string>();
    for (const match of markdown.matchAll(/\[@([A-Za-z0-9_.:\-]+)\]/g)) {
      const key = (match[1] ?? "").trim();
      if (!key) continue;
      const canonical = knownKeys.get(key.toLowerCase());
      if (canonical) {
        if (!citations.includes(canonical)) citations.push(canonical);
      } else {
        unknownKeys.add(key);
      }
    }
    if (unknownKeys.size > 0) {
      warnings.push(
        "以下引用键不在项目文献库中（请人工核对/删除）：" + [...unknownKeys].join("、"),
      );
    }
    if (citations.length === 0) {
      warnings.push("综述未包含可解析的 [@citeKey] 引用标记，引用有效性无法校验。");
    }
    if (!markdown.includes("背景") || !markdown.includes("结论")) {
      warnings.push("生成内容缺少建议结构（背景/主题分节/分歧/研究空白/结论），请人工调整。");
    }
    if (markdown.length > maxChars) {
      markdown = markdown.slice(0, maxChars).trimEnd();
      warnings.push("已按长度上限（" + maxChars + " 字符）截断。");
    }
    const heading = /^#\s+(.+)$/m.exec(markdown);
    const title = heading?.[1]?.trim() ?? project.title + " 文献综述";
    await this.event(uid, projectId, "narrative_review.generated", {
      theme,
      length: label,
      literatureUsed: usable.length,
      citations: citations.length,
    });
    log.info(
      "[NARRATIVE-REVIEW] generated uid=%s project=%s entries=%s citations=%s chars=%s",
      uid,
      projectId,
      usable.length,
      citations.length,
      markdown.length,
    );
    return {
      markdown,
      title,
      theme,
      length: label,
      maxChars,
      literatureUsed: usable.length,
      citations,
      warnings,
      basedOnAbstracts: true,
    };
  }

  private async requireProject(uid: string, projectId: string): Promise<AcademicProject> {
    const id = requireText(projectId, "projectId", 100);
    const project = await this.deps.projects.get(uid, id);
    if (!project) throw new NarrativeReviewError(404, "项目不存在或无权访问");
    if (project.archivedAt !== undefined) {
      throw new NarrativeReviewError(404, "项目已在回收站，请先恢复后再操作");
    }
    return project;
  }

  private async event(
    uid: string,
    projectId: string,
    type: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    try {
      await this.deps.events?.append(uid, projectId, type, payload, "user");
    } catch (err) {
      log.warn(
        "[NARRATIVE-REVIEW] event append failed type=%s project=%s: %s",
        type,
        projectId,
        err instanceof Error ? err.message : String(err),
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Pure helpers (length/theme validation + prompt building)
// ---------------------------------------------------------------------------

/** Resolve the length parameter: preset name or a numeric character budget in [500, 8000]. */
export function resolveLength(raw: unknown): { label: string; maxChars: number } {
  if (raw === undefined || raw === null || raw === "") {
    return { label: "medium", maxChars: NARRATIVE_LENGTHS.medium };
  }
  if (typeof raw === "string") {
    const key = raw.trim().toLowerCase();
    if (key in NARRATIVE_LENGTHS) {
      const preset = key as NarrativeLength;
      return { label: preset, maxChars: NARRATIVE_LENGTHS[preset] };
    }
    throw new NarrativeReviewError(422, "length 不合法（可选：short / medium / long 或 500-8000 的字符数）");
  }
  const value = Number(raw);
  if (!Number.isFinite(value)) {
    throw new NarrativeReviewError(422, "length 不合法（可选：short / medium / long 或 500-8000 的字符数）");
  }
  const clamped = Math.max(NARRATIVE_MIN_CHARS, Math.min(NARRATIVE_MAX_CHARS, Math.round(value)));
  return { label: String(clamped), maxChars: clamped };
}

/** Theme defaults to the project research question, then keywords, then title. */
function resolveTheme(project: AcademicProject, raw: unknown): string {
  if (raw !== undefined && raw !== null && raw !== "") {
    return requireText(raw, "theme", MAX_THEME_CHARS);
  }
  const question = (project.researchQuestion ?? "").trim();
  if (question) return question.slice(0, MAX_THEME_CHARS);
  const keywords = (project.keywords ?? []).filter(Boolean);
  if (keywords.length > 0) return keywords.join("、").slice(0, MAX_THEME_CHARS);
  return project.title;
}

/** One-line bibliographic label used in the prompt. */
function entryLine(entry: AcademicLiteratureEntry): string {
  const parts = [entry.title];
  if (entry.year !== undefined) parts.push("(" + entry.year + ")");
  if (entry.venue) parts.push(entry.venue);
  return parts.join(" ");
}

function clip(text: string, max: number): string {
  const chars = Array.from(text.trim());
  if (chars.length <= max) return chars.join("");
  return chars.slice(0, max).join("") + "…";
}

/**
 * Build the generation prompt. Exported so unit tests can assert the citation
 * key format and the "基于摘要" instruction without touching the model.
 */
export function buildNarrativePrompt(args: {
  project: AcademicProject;
  entries: readonly AcademicLiteratureEntry[];
  theme: string;
  maxChars: number;
}): string {
  const { project, entries, theme, maxChars } = args;
  const literature = entries
    .map((entry) => {
      const lines = ["[@" + entry.citeKey + "] " + entryLine(entry)];
      if (entry.abstract && entry.abstract.trim()) {
        lines.push("  摘要：" + clip(entry.abstract, ABSTRACT_PROMPT_CHARS));
      }
      if (entry.notes && entry.notes.trim()) {
        lines.push("  笔记：" + clip(entry.notes, NOTES_PROMPT_CHARS));
      }
      if (entry.tags && entry.tags.length > 0) lines.push("  标签：" + entry.tags.join("、"));
      return lines.join("\n");
    })
    .join("\n\n");
  return [
    "你是一名严谨的学术写作助手。请基于下面提供的项目文献库，生成一篇主题式文献综述（Markdown）。",
    "",
    "硬性要求：",
    "1. 只允许引用下方列出的文献，引用格式必须是 [@citeKey]（例如 [@zhang2024]），不得编造文献或 citeKey。",
    "2. 结构必须包含：# 标题、## 背景、2-4 个 ## 主题分节、## 分歧与争议、## 研究空白、## 结论。",
    "3. 文献库只有标题/摘要/笔记，没有全文：请在正文开头用一句话注明「基于摘要」；不要声称阅读过全文。",
    "4. 主题分节必须有观点归纳与文献对比，不要把每条文献写成独立条目。",
    "5. 输出纯 Markdown，总长度不超过 " + maxChars + " 字符。",
    "",
    "项目信息：",
    "- 标题：" + project.title,
    "- 领域：" + (project.field || "未填写"),
    "- 研究问题：" + (project.researchQuestion || "未填写"),
    "- 关键词：" + ((project.keywords ?? []).join("、") || "未填写"),
    "- 目标：" + ((project.objectives ?? []).join("；") || "未填写"),
    "- 方法：" + (project.methodology || "未填写"),
    "- 综述主题：" + theme,
    "",
    "文献库（" + entries.length + " 条）：",
    literature,
    "",
    "请直接输出综述 Markdown 正文（不要输出解释或代码块围栏）。",
  ].join("\n");
}

/** Triple-backtick fence used to strip a model-wrapped Markdown block. */
const MARKDOWN_FENCE = "```";

/** Strip a model-generated Markdown code fence (fenced ```markdown ... ```). */
export function stripCodeFence(text: string): string {
  const match = new RegExp(
    "^\\s*" + MARKDOWN_FENCE + "(?:\\w+)?\\s*\\n([\\s\\S]*?)\\n\\s*" + MARKDOWN_FENCE + "\\s*$",
  ).exec(text);
  if (match?.[1] !== undefined) return match[1];
  return text;
}

function requireText(value: unknown, field: string, max: number): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new NarrativeReviewError(422, field + " 不能为空");
  }
  const trimmed = value.trim();
  if (trimmed.length > max) {
    throw new NarrativeReviewError(422, field + " 过长（上限 " + max + " 字符）");
  }
  return trimmed;
}
