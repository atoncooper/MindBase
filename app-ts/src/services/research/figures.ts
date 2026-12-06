/**
 * Figures and tables: deterministic numbering plus cross-reference rendering.
 *
 * Pure functions over the research-artifacts contract (repository/research-artifacts.ts):
 * - figures and tables are numbered independently, in (order, createdAt, key) order;
 * - manuscript prose references [[fig:key]] / [[table:key]] are replaced by the
 *   display label ("图 1" / "表 1");
 * - Markdown/LaTeX/DOCX exports get a caption block (image/reference embedding when
 *   the artifact stores an imageUrl/snippet, caption text only otherwise).
 *
 * No I/O: callers load the figures (ResearchFigureRepository) and pass plain rows.
 */

import type { ResearchFigure, ResearchFigureKind } from "../../repository/research-artifacts.js";

/** Chinese display noun per artifact kind. */
export const FIGURE_KIND_LABELS: Record<ResearchFigureKind, string> = { figure: "图", table: "表" };

/** A figure/table with its resolved number and display label. */
export interface NumberedFigure extends ResearchFigure {
  /** 1-based number inside its own kind (figure and table count separately) */
  number: number;
  /** display label, e.g. "图 1" / "表 2" */
  label: string;
}

/** Reference target surface. */
export type FigureRenderTarget = "markdown" | "latex" | "docx";

/** One resolved prose reference. */
export interface FigureReference {
  key: string;
  kind: ResearchFigureKind;
  number: number;
  label: string;
}

/** Result of replacing [[fig:key]] / [[table:key]] tokens in prose. */
export interface FigureReferenceResult {
  text: string;
  references: FigureReference[];
  /** keys referenced by the text but absent from the figure list */
  missing: string[];
}

/** Text pattern of a figure/table cross-reference token. */
const FIGURE_REFERENCE_TOKEN = /\[\[(fig|table):([^\]\s]+)\]\]/g;

/** Label for one numbered artifact, e.g. "图 1". */
export function figureLabel(kind: ResearchFigureKind, number: number): string {
  return FIGURE_KIND_LABELS[kind] + " " + number;
}

/** Sort key: explicit order first, then creation time, then key (deterministic). */
function compareFigureOrder(left: ResearchFigure, right: ResearchFigure): number {
  const leftOrder = typeof left.order === "number" ? left.order : Number.MAX_SAFE_INTEGER;
  const rightOrder = typeof right.order === "number" ? right.order : Number.MAX_SAFE_INTEGER;
  if (leftOrder !== rightOrder) return leftOrder - rightOrder;
  if (left.createdAt !== right.createdAt) return left.createdAt - right.createdAt;
  return left.key.localeCompare(right.key);
}

/**
 * Numbers figures/tables in display order. The returned array is sorted by
 * (order, createdAt, key); the number of each kind starts at 1 independently.
 */
export function numberFigures(figures: readonly ResearchFigure[]): NumberedFigure[] {
  const sorted = [...figures].sort(compareFigureOrder);
  const counters: Record<ResearchFigureKind, number> = { figure: 0, table: 0 };
  return sorted.map((figure) => {
    counters[figure.kind] += 1;
    const number = counters[figure.kind];
    return { ...figure, number, label: figureLabel(figure.kind, number) };
  });
}

/** Indexes numbered figures by kind + key ([[fig:key]] must not hit a table). */
export function indexFigures(figures: readonly ResearchFigure[]): Map<string, NumberedFigure> {
  const index = new Map<string, NumberedFigure>();
  for (const figure of numberFigures(figures)) {
    const identity = figure.kind + ":" + figure.key;
    if (!index.has(identity)) index.set(identity, figure);
  }
  return index;
}

/** Resolves every [[fig:key]] / [[table:key]] token to its display label. */
export function renderFigureReferences(
  text: string,
  figures: readonly ResearchFigure[],
  _target: FigureRenderTarget = "markdown",
): FigureReferenceResult {
  if (!text) return { text: "", references: [], missing: [] };
  const index = indexFigures(figures);
  const references: FigureReference[] = [];
  const missing: string[] = [];
  const seen = new Set<string>();
  const replaced = text.replace(FIGURE_REFERENCE_TOKEN, (token, rawKind: string, key: string) => {
    // Tokens use the short "fig" form; ResearchFigure.kind stores "figure".
    const kind: ResearchFigureKind = rawKind === "fig" ? "figure" : "table";
    const figure = index.get(kind + ":" + key);
    if (!figure) {
      if (!missing.includes(key)) missing.push(key);
      return token;
    }
    if (!seen.has(kind + ":" + key)) {
      seen.add(kind + ":" + key);
      references.push({ key, kind, number: figure.number, label: figure.label });
    }
    return figure.label;
  });
  return { text: replaced, references, missing };
}

/** Markdown 图表章节：图片/表格嵌入 + 图注；无图表返回空串。 */
export function renderFiguresMarkdown(figures: readonly ResearchFigure[]): string {
  const numbered = numberFigures(figures);
  if (numbered.length === 0) return "";
  const blocks: string[] = ["## 图表"];
  for (const kind of ["figure", "table"] as const) {
    const rows = numbered.filter((figure) => figure.kind === kind).sort((left, right) => left.number - right.number);
    for (const figure of rows) {
      const title = (figure.title ?? "").trim();
      blocks.push("### " + figure.label + (title !== "" ? " " + title : ""));
      const source = figure.source;
      const imageUrl = (source?.imageUrl ?? "").trim();
      const snippet = (source?.snippet ?? "").trim();
      if (kind === "figure") {
        if (imageUrl !== "") {
          const alt = (figure.label + (title !== "" ? " " + title : "")).replace(/[\[\]]/g, "");
          blocks.push("![" + alt + "](" + imageUrl + ")");
        } else if (snippet !== "") {
          blocks.push(snippet);
        } else {
          blocks.push("_（暂无图片）_");
        }
      } else if (snippet !== "") {
        blocks.push(snippet);
      } else {
        blocks.push("_（暂无表格内容）_");
      }
      const caption = (figure.caption ?? "").trim();
      if (caption !== "") blocks.push(caption);
    }
  }
  return blocks.join("\n\n");
}

/** LaTeX 图表环境；图片地址直接作为 \\includegraphics 路径，snippet 原样嵌入。 */
export function renderFiguresLatex(
  figures: readonly ResearchFigure[],
  options: { escape?: (text: string) => string } = {},
): string {
  const numbered = numberFigures(figures);
  if (numbered.length === 0) return "";
  const escape = options.escape ?? ((text: string) => text);
  const blocks: string[] = ["\\section*{图表}"];
  for (const kind of ["figure", "table"] as const) {
    const rows = numbered.filter((figure) => figure.kind === kind).sort((left, right) => left.number - right.number);
    for (const figure of rows) {
      const title = (figure.title ?? "").trim();
      const captionText = (figure.caption ?? "").trim();
      const caption = escape(captionText !== "" ? (title !== "" ? title + "。" + captionText : captionText) : title);
      const label = kind + ":" + figure.key.replace(/[\\{}%#]/g, "");
      const source = figure.source;
      const imageUrl = (source?.imageUrl ?? "").trim();
      const snippet = (source?.snippet ?? "").trim();
      if (kind === "figure") {
        blocks.push("\\begin{figure}[htbp]", "  \\centering");
        if (imageUrl !== "") {
          blocks.push("  \\includegraphics[width=\\linewidth]{" + imageUrl.replace(/[\\{}%#]/g, "") + "}");
        } else if (snippet !== "") {
          blocks.push(...snippet.split(/\r?\n/).map((line) => "  " + line));
        } else {
          blocks.push("  \\fbox{\\parbox{0.8\\linewidth}{\\centering " + escape(figure.label) + "（图片待补充）}}");
        }
        if (caption !== "") blocks.push("  \\caption{" + caption + "}");
        blocks.push("  \\label{" + label + "}", "\\end{figure}");
      } else {
        blocks.push("\\begin{table}[htbp]", "  \\centering");
        if (caption !== "") blocks.push("  \\caption{" + caption + "}");
        if (snippet !== "") {
          blocks.push(...snippet.split(/\r?\n/).map((line) => "  " + line));
        } else {
          blocks.push("  \\fbox{" + escape(figure.label) + "（表格内容待补充）}");
        }
        blocks.push("  \\label{" + label + "}", "\\end{table}");
      }
    }
  }
  return blocks.join("\n");
}

/**
 * DOCX 图注文本（图片可选：docx-writer 目前只写段落文本，图片按后续增强；
 * 这里先保证编号/标题/说明/片段不丢失）。
 */
export function renderFigureDocxCaptions(figures: readonly ResearchFigure[]): string[] {
  const numbered = numberFigures(figures);
  const lines: string[] = [];
  for (const figure of numbered) {
    const title = (figure.title ?? "").trim();
    lines.push(figure.label + (title !== "" ? " " + title : ""));
    const caption = (figure.caption ?? "").trim();
    if (caption !== "") lines.push("说明：" + caption);
    const snippet = (figure.source?.snippet ?? "").trim();
    if (snippet !== "") lines.push(snippet);
  }
  return lines;
}

/** DOCX 导出的「图表」章节；无图表返回 null。 */
export function renderFiguresDocxSection(
  figures: readonly ResearchFigure[],
): { title: string; content: string } | null {
  const lines = renderFigureDocxCaptions(figures);
  if (lines.length === 0) return null;
  return { title: "图表", content: lines.join("\n") };
}
