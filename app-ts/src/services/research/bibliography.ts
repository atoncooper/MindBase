import type { AcademicCitationStyle, AcademicLiteratureEntry } from "../../repository/academic.js";
import { formatBibliography, formatCitation, type CitationEntry } from "./citation-format.js";
import {
  citationNumbersOf,
  toAcademicCitationStyle,
  type CitationNumber,
  type CitationNumbers,
  type CitationRenderStyle,
} from "./citation-render.js";

/** 参考文献段落标题（导出时用于避免重复追加）。 */
export const REFERENCES_TITLE = "参考文献";

/** 按项目引用风格渲染参考文献行；无文献时返回空数组。 */
export function bibliographyLines(
  entries: AcademicCitationEntry[],
  style: AcademicCitationStyle | undefined,
): string[] {
  if (entries.length === 0) return [];
  const text = formatBibliography(entries, style ?? "plain");
  return text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0);
}

/** Markdown 追加参考文献章节；已有同名章节时不重复追加。 */
export function appendMarkdownReferences(
  markdown: string,
  entries: AcademicLiteratureEntry[],
  style: AcademicCitationStyle | undefined,
): string {
  if (markdown.includes("## " + REFERENCES_TITLE) || markdown.includes("# " + REFERENCES_TITLE)) return markdown;
  const lines = bibliographyLines(entries, style);
  if (lines.length === 0) return markdown;
  return markdown.trimEnd() + "\n\n## " + REFERENCES_TITLE + "\n\n" + lines.join("\n\n") + "\n";
}

/** LaTeX 追加参考文献；escape 由调用方提供（避免把引用文本当成 LaTeX 命令）。 */
export function appendLatexReferences(
  latex: string,
  entries: AcademicLiteratureEntry[],
  style: AcademicCitationStyle | undefined,
  escape: (text: string) => string,
): string {
  if (latex.includes("\\section*{" + REFERENCES_TITLE + "}")) return latex;
  const lines = bibliographyLines(entries, style);
  if (lines.length === 0) return latex;
  const block = [
    "",
    "\\section*{" + REFERENCES_TITLE + "}",
    ...lines.map((line) => escape(line) + "\\par"),
    "",
  ].join("\n");
  if (latex.includes("\\end{document}")) return latex.replace("\\end{document}", block + "\\end{document}");
  return latex + block;
}

/** Word 导出用的参考文献章节；已有同名章节或没有文献时返回 null。 */
export function referencesDocxSection(
  entries: AcademicLiteratureEntry[],
  style: AcademicCitationStyle | undefined,
  existingTitles: string[],
): { title: string; content: string } | null {
  if (existingTitles.some((title) => title.trim() === REFERENCES_TITLE)) return null;
  const lines = bibliographyLines(entries, style);
  if (lines.length === 0) return null;
  return { title: REFERENCES_TITLE, content: lines.join("\n") };
}

// ---------------------------------------------------------------------------
// Citation-ordered references (v1.2 writing pipeline)
// ---------------------------------------------------------------------------

/** Entry shape the renderers need (structural: full library rows pass unchanged). */
export type AcademicCitationEntry = CitationEntry;

/** Case-insensitive citeKey ordering with a case-sensitive tie-break (stable output). */
function compareCiteKey(left: CitationEntry, right: CitationEntry): number {
  const a = (left.citeKey ?? "").toLowerCase();
  const b = (right.citeKey ?? "").toLowerCase();
  if (a !== b) return a < b ? -1 : 1;
  const rawA = left.citeKey ?? "";
  const rawB = right.citeKey ?? "";
  if (rawA === rawB) return 0;
  return rawA < rawB ? -1 : 1;
}

/** True when the style numbers its references in citation order. */
function isNumericStyle(style: CitationRenderStyle): boolean {
  return style !== "apa";
}

/** One reference row: the entry plus the number its in-text citation carries (numeric styles). */
export interface OrderedReference {
  entry: CitationEntry;
  /** 1-based reference number; undefined for author-year styles */
  number?: number;
}

/**
 * Orders the library for the reference list.
 *
 * Numeric styles follow the in-text numbering (。[1] 对应第一条引用), and entries
 * that were never cited are appended afterwards so imported-but-unused works
 * are not silently dropped. APA is author-year, so its list stays alphabetical
 * without numbers (APA 7 rule).
 */
export function orderedReferences(
  entries: readonly CitationEntry[],
  style: CitationRenderStyle,
  citations: readonly CitationNumber[],
): OrderedReference[] {
  if (!isNumericStyle(style)) {
    return [...entries].sort(compareCiteKey).map((entry) => ({ entry }));
  }
  const byKey = new Map(entries.map((entry) => [entry.citeKey, entry] as const));
  const used = new Set<string>();
  const rows: OrderedReference[] = [];
  let maxNumber = 0;
  for (const citation of [...citations].sort((left, right) => left.number - right.number)) {
    if (used.has(citation.key)) continue;
    const entry = byKey.get(citation.key);
    if (!entry) continue;
    used.add(citation.key);
    rows.push({ entry, number: citation.number });
    if (citation.number > maxNumber) maxNumber = citation.number;
  }
  let next = Math.max(maxNumber + 1, rows.length + 1);
  const unused = [...byKey.values()].filter((entry) => !used.has(entry.citeKey)).sort(compareCiteKey);
  for (const entry of unused) {
    rows.push({ entry, number: next });
    next += 1;
  }
  return rows;
}

/**
 * Reference lines in export order, numbered exactly like the in-text citations
 * (numeric styles); APA keeps its alphabetical, unnumbered author-year list.
 * Markdown/LaTeX/DOCX builders all derive their body from these lines.
 */
export function citationReferenceLines(
  entries: readonly AcademicLiteratureEntry[],
  style: CitationRenderStyle,
  citations: readonly CitationNumber[],
): string[] {
  if (entries.length === 0) return [];
  const academicStyle = toAcademicCitationStyle(style);
  return orderedReferences(entries, style, citations).map((row) => {
    const text = formatCitation(row.entry, academicStyle);
    return row.number !== undefined ? "[" + row.number + "] " + text : text;
  });
}

/** Markdown 参考文献章节（编号与正文一致）；无文献返回空串。 */
export function markdownCitationReferencesBlock(
  entries: readonly AcademicLiteratureEntry[],
  style: CitationRenderStyle,
  citations: readonly CitationNumber[],
): string {
  const lines = citationReferenceLines(entries, style, citations);
  if (lines.length === 0) return "";
  return "## " + REFERENCES_TITLE + "\n\n" + lines.join("\n\n") + "\n";
}

/** LaTeX 参考文献环境：\\cite{key} 按首次出现编号，\\bibitem 一一对应。 */
export function latexCitationReferencesBlock(
  entries: readonly AcademicLiteratureEntry[],
  style: CitationRenderStyle,
  citations: readonly CitationNumber[],
  escape: (text: string) => string,
): string {
  if (entries.length === 0) return "";
  const academicStyle = toAcademicCitationStyle(style);
  const rows = orderedReferences(entries, style, citations);
  const items = rows.map(
    (row) =>
      "\\bibitem{" + row.entry.citeKey.replace(/[\\{}%#]/g, "") + "} " + escape(formatCitation(row.entry, academicStyle)),
  );
  return [
    "\\section*{" + REFERENCES_TITLE + "}",
    "\\begin{thebibliography}{99}",
    ...items,
    "\\end{thebibliography}",
  ].join("\n");
}

/** Markdown 追加按引用顺序编号的参考文献（已有同名章节时跳过）。 */
export function appendCitationMarkdownReferences(
  markdown: string,
  entries: readonly AcademicLiteratureEntry[],
  style: CitationRenderStyle,
  citations: readonly CitationNumber[] | CitationNumbers,
): string {
  if (markdown.includes("## " + REFERENCES_TITLE) || markdown.includes("# " + REFERENCES_TITLE)) return markdown;
  const numbers: CitationNumber[] = Array.isArray(citations)
    ? citations
    : citationNumbersOf(citations as CitationNumbers);
  const block = markdownCitationReferencesBlock(entries, style, numbers);
  if (block === "") return markdown;
  return markdown.trimEnd() + "\n\n" + block;
}

/** LaTeX 追加 thebibliography 环境（已有同名章节时跳过）。 */
export function appendCitationLatexReferences(
  latex: string,
  entries: readonly AcademicLiteratureEntry[],
  style: CitationRenderStyle,
  citations: readonly CitationNumber[] | CitationNumbers,
  escape: (text: string) => string,
): string {
  if (latex.includes("\\section*{" + REFERENCES_TITLE + "}") || latex.includes("\\begin{thebibliography}")) {
    return latex;
  }
  const numbers: CitationNumber[] = Array.isArray(citations)
    ? citations
    : citationNumbersOf(citations as CitationNumbers);
  const block = latexCitationReferencesBlock(entries, style, numbers, escape);
  if (block === "") return latex;
  if (latex.includes("\\end{document}")) {
    return latex.replace("\\end{document}", block + "\n" + "\\end{document}");
  }
  return latex + "\n" + block;
}
