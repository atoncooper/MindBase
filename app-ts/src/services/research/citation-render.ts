/**
 * Citation rendering: inline citations in manuscript prose -> numbered / author-year labels.
 *
 * Pure text transformation (no I/O, no repositories). The same function powers
 * Markdown, LaTeX and DOCX exports so a document always shows one consistent
 * citation numbering:
 * - Markdown / DOCX: numeric styles render "[n]" (APA renders author-year);
 * - LaTeX: new citations become \\cite{key} while raw LaTeX in the body is
 *   preserved untouched (formulas, math environments, existing \\cite commands).
 *
 * Numbering is by first appearance across the whole document; callers rendering
 * section by section first compute numbers with numberCitations() and pass them
 * through options.numbers so every section shares the same order.
 */

import type { AcademicCitationStyle } from "../../repository/academic.js";
import type { CitationEntry } from "./citation-format.js";

/** Styles accepted by the renderer (plain/numbered are numeric aliases). */
export const CITATION_RENDER_STYLES = ["plain", "numbered", "apa", "ieee", "gb7714"] as const;
export type CitationRenderStyle = (typeof CITATION_RENDER_STYLES)[number];

/** Output surface: Markdown/DOCX use the rendered label, LaTeX keeps \\cite. */
export type CitationRenderTarget = "markdown" | "latex" | "docx";

/** One rendered citation occurrence: key plus its first-appearance number. */
export interface CitationNumber {
  key: string;
  number: number;
}

/** Document-wide numbering, reusable across sections. */
export interface CitationNumbers {
  /** cited keys in first-appearance order (known entries only) */
  order: string[];
  /** key -> 1-based number */
  byKey: Map<string, number>;
  /** keys referenced by the text but absent from the library */
  missing: string[];
}

/** Options for renderCitations; an absent numbers map is computed from the text. */
export interface CitationRenderOptions {
  target?: CitationRenderTarget;
  numbers?: CitationNumbers;
}

/** Result of renderCitations. */
export interface CitationRenderResult {
  text: string;
  citations: CitationNumber[];
  missing: string[];
  numbers: CitationNumbers;
}

/** A legacy bare-bracket key: starts with a letter, >= 3 chars, so never a pure number. */
const LEGACY_BARE_KEY = /^[A-Za-z][A-Za-z0-9_-]{2,}$/;

/**
 * One citation token, scanned left-to-right (same coverage as
 * research-citations.ts): group 1 = LaTeX command arguments, group 2 = bracket content.
 */
const CITATION_TOKEN = /\\cite[pt]?(?:\[[^\]]*\])*\{([^}]*)\}|\[([^\]]*)\]/g;

/** A Pandoc "@key" inside a bracket (boundary keeps e-mail addresses out). */
const PANDOC_KEY_TOKEN = /(?:^|[\s\[;,-])@([A-Za-z0-9][A-Za-z0-9_:.\-]*)/g;

/** Which citation syntax produced one group (drives LaTeX replacement). */
type CitationSyntax = "latex" | "pandoc" | "legacy";

interface CitationGroup {
  start: number;
  end: number;
  keys: string[];
  syntax: CitationSyntax;
}

/** Ranges covered by fenced/inline code; citations there are examples, not references. */
function findCodeRanges(text: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  for (const match of text.matchAll(/```[\s\S]*?```|~~~[\s\S]*?~~~/g)) {
    const start = match.index ?? 0;
    ranges.push([start, start + match[0].length]);
  }
  for (const match of text.matchAll(/`[^`\n]+`/g)) {
    const start = match.index ?? 0;
    ranges.push([start, start + match[0].length]);
  }
  return ranges;
}

function overlaps(ranges: Array<[number, number]>, start: number, end: number): boolean {
  return ranges.some(([from, to]) => start < to && end > from);
}

/** Splits a LaTeX command argument list on commas (empty segments ignored). */
function splitKeys(raw: string): string[] {
  return raw
    .split(",")
    .map((piece) => piece.trim())
    .filter((piece) => piece !== "");
}

/** Extracts Pandoc keys from one bracketed group ("a, p.3; b" -> a, b). */
function pandocKeys(content: string): string[] {
  const keys: string[] = [];
  for (const match of content.matchAll(PANDOC_KEY_TOKEN)) {
    const key = match[1]?.trim();
    if (key) keys.push(key);
  }
  return keys;
}

/** Extracts legacy bare-bracket keys; a group with prose (e.g. [图1]) is not a citation. */
function legacyKeys(content: string): string[] {
  const items = content
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item !== "");
  if (items.length === 0 || !items.every((item) => LEGACY_BARE_KEY.test(item))) return [];
  return items;
}

/** Scans every citation group of one text fragment, in appearance order. */
function scanCitationGroups(text: string): CitationGroup[] {
  if (!text) return [];
  const codeRanges = findCodeRanges(text);
  const groups: CitationGroup[] = [];
  for (const match of text.matchAll(CITATION_TOKEN)) {
    const start = match.index ?? 0;
    const end = start + match[0].length;
    if (overlaps(codeRanges, start, end)) continue;
    if (match[1] !== undefined) {
      const keys = splitKeys(match[1]);
      if (keys.length > 0) groups.push({ start, end, keys, syntax: "latex" });
      continue;
    }
    const content = match[2] ?? "";
    // Markdown link/image label: the bracket is followed by "(", not a citation.
    if (text[end] === "(") continue;
    if (content.includes("@")) {
      const keys = pandocKeys(content);
      if (keys.length > 0) groups.push({ start, end, keys, syntax: "pandoc" });
    } else {
      const keys = legacyKeys(content);
      if (keys.length > 0) groups.push({ start, end, keys, syntax: "legacy" });
    }
  }
  return groups;
}

/** Normalizes the loose input (section array or one text) into a text list. */
function toTexts(input: readonly string[] | string): string[] {
  if (typeof input === "string") return [input];
  return [...input];
}

/**
 * Assigns first-appearance numbers to every cited key that exists in the library.
 * Unknown keys are reported in missing instead of receiving a number, so the
 * reference list can never contain a dangling entry.
 */
export function numberCitations(texts: readonly string[] | string, entries: readonly CitationEntry[]): CitationNumbers {
  const known = new Set(entries.map((entry) => entry.citeKey));
  const order: string[] = [];
  const byKey = new Map<string, number>();
  const missing: string[] = [];
  const seen = new Set<string>();
  for (const text of toTexts(texts)) {
    for (const group of scanCitationGroups(text)) {
      for (const key of group.keys) {
        if (seen.has(key)) continue;
        seen.add(key);
        if (known.has(key)) {
          const number = order.length + 1;
          order.push(key);
          byKey.set(key, number);
        } else {
          missing.push(key);
        }
      }
    }
  }
  return { order, byKey, missing };
}

/** Family-name heuristic shared with citation-format: last token of "San Zhang". */
function familyOf(raw: string): string {
  const tokens = raw.trim().split(/\s+/).filter(Boolean);
  return tokens.length > 0 ? tokens[tokens.length - 1]! : raw.trim();
}

/** APA 7 in-text label: (Zhang, 2024) / (Zhang & Li, 2024) / (Zhang et al., 2024). */
export function apaInTextLabel(entry: CitationEntry): string {
  const authors = (entry.authors ?? []).map((author) => author.trim()).filter(Boolean);
  const year = entry.year ? String(entry.year) : "n.d.";
  if (authors.length === 0) {
    const words = (entry.title ?? "").trim().split(/\s+/).filter(Boolean).slice(0, 5).join(" ");
    return '"' + (words || "（无标题）") + '", ' + year;
  }
  const first = familyOf(authors[0]!);
  if (authors.length === 1) return first + ", " + year;
  if (authors.length === 2) return first + " & " + familyOf(authors[1]!) + ", " + year;
  return first + " et al., " + year;
}

/** Numeric in-text label "[1,2]"; unknown keys are already filtered out by callers. */
function numericLabel(keys: string[], numbers: CitationNumbers): string {
  const values = keys
    .map((key) => numbers.byKey.get(key))
    .filter((value): value is number => typeof value === "number" && value > 0);
  return values.length > 0 ? "[" + values.join(",") + "]" : "";
}

/** One inline label for the requested style (numeric styles fall back to [n]). */
export function renderInlineLabel(
  keys: string[],
  entriesByKey: ReadonlyMap<string, CitationEntry>,
  style: CitationRenderStyle,
  numbers: CitationNumbers,
): string {
  if (style === "apa") {
    const labels = keys
      .map((key) => entriesByKey.get(key))
      .filter((entry): entry is CitationEntry => entry !== undefined)
      .map((entry) => apaInTextLabel(entry));
    return labels.length > 0 ? "(" + labels.join("; ") + ")" : "";
  }
  return numericLabel(keys, numbers);
}

/** True when the value is a supported render style (route body validation). */
export function isCitationRenderStyle(value: unknown): value is CitationRenderStyle {
  return typeof value === "string" && (CITATION_RENDER_STYLES as readonly string[]).includes(value);
}

/** Maps the academic project style (4 values) onto a render style. */
export function toCitationRenderStyle(style: AcademicCitationStyle | undefined): CitationRenderStyle {
  if (style === "apa" || style === "ieee" || style === "gb7714") return style;
  return "plain";
}

/** Maps a render style back onto the bibliography style (numbered renders as plain). */
export function toAcademicCitationStyle(style: CitationRenderStyle): AcademicCitationStyle {
  if (style === "apa" || style === "ieee" || style === "gb7714") return style;
  return "plain";
}

/**
 * Renders every citation token in one text fragment.
 *
 * - numeric styles (plain/numbered/ieee/gb7714) -> "[n]" / "[1,2]";
 * - apa -> "(Zhang, 2024)";
 * - LaTeX target -> new citations become \\cite{key}; existing \\cite commands
 *   are kept verbatim so raw LaTeX (formulas, math environments) is preserved.
 * Unknown keys keep their original token and are listed in missing.
 */
export function renderCitations(
  text: string,
  entries: readonly CitationEntry[],
  style: CitationRenderStyle = "numbered",
  options: CitationRenderOptions = {},
): CitationRenderResult {
  const target = options.target ?? "markdown";
  const numbers = options.numbers ?? numberCitations(text, entries);
  const entriesByKey = new Map(entries.map((entry) => [entry.citeKey, entry] as const));
  const groups = scanCitationGroups(text);
  const citations: CitationNumber[] = [];
  const cited = new Set<string>();
  let out = "";
  let cursor = 0;
  for (const group of groups) {
    out += text.slice(cursor, group.start);
    const known = group.keys.filter((key) => entriesByKey.has(key));
    for (const key of known) {
      if (cited.has(key)) continue;
      cited.add(key);
      const number = numbers.byKey.get(key);
      if (number !== undefined) citations.push({ key, number });
    }
    if (known.length === 0) {
      out += text.slice(group.start, group.end);
      cursor = group.end;
      continue;
    }
    if (target === "latex") {
      out +=
        group.syntax === "latex"
          ? text.slice(group.start, group.end)
          : "\\cite{" + known.join(",") + "}";
    } else {
      const label = renderInlineLabel(known, entriesByKey, style, numbers);
      out += label || text.slice(group.start, group.end);
    }
    cursor = group.end;
  }
  out += text.slice(cursor);
  return { text: out, citations, missing: numbers.missing, numbers };
}

/** Builds the result field the render endpoints return ({key, number} in order). */
export function citationNumbersOf(numbers: CitationNumbers): CitationNumber[] {
  return numbers.order.map((key, index) => ({ key, number: numbers.byKey.get(key) ?? index + 1 }));
}
