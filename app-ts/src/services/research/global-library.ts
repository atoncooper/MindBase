/**
 * Global literature library (research P1 item 12): cross-project aggregation,
 * BibTeX / RIS / CSL-JSON import, global export and copy between projects.
 *
 * Layer: service. Owns request validation, the cross-project dedupe and the
 * format conversion; every read/write goes through the academic repository
 * contracts (projects / literature), so the memory and Mongo stores behave
 * identically and no adapter is imported here.
 *
 * Dedupe follows the repository's own identity rule (literatureDedupeKey):
 * normalized DOI first, otherwise normalized title + year. Import goes through
 * AcademicLiteratureRepository.addMany(), which applies the same rule inside one
 * project, so re-importing the same file round-trips as duplicates instead of
 * creating a second row.
 *
 * Import formats:
 * - bibtex: mirrors the accepted forms of tools/academic/literature.ts
 *   (brace-scanned fields so nested braces survive, "Last, First" authors,
 *   @comment/@string/@preamble skipped);
 * - csl: CSL-JSON array or {items:[...]}, literal (organisation) authors and
 *   family/given person names; "citation-key" is preferred over id so our own
 *   CSL export round-trips to readable citeKeys;
 * - ris: Zotero/EndNote record format (TY/TI/AU/PY/JO/DO/AB/UR/KW/ER, folded
 *   continuation lines; RIS has no dedicated origin in the literature contract,
 *   so imported records are stored with source="manual").
 *
 * Export reuses the RIS / CSL-JSON serializers of saved-search.ts so a global
 * export is byte-compatible with the project-scoped library export; BibTeX is
 * emitted in the same @article shape as the academic service/user tool.
 */
import {
  citeKeyBase,
  literatureDedupeKey,
  normalizeDoi,
  uniqueCiteKey,
  type AcademicLiteratureEntry,
  type AcademicLiteratureInput,
  type AcademicLiteratureRepository,
  type AcademicLiteratureSource,
  type AcademicProject,
  type AcademicProjectRepository,
} from "../../repository/academic.js";
import { toCslJson, toRis } from "./saved-search.js";

/** Domain error mapped onto an HTTP status by the route layer. */
export class GlobalLibraryError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "GlobalLibraryError";
  }
}

/** Supported import formats (auto = sniffed from the content). */
export const GLOBAL_LIBRARY_IMPORT_FORMATS = ["auto", "bibtex", "ris", "csl"] as const;
/** One concrete import format of a parsed payload. */
export type GlobalLibraryImportFormat = "bibtex" | "ris" | "csl";
/** Supported export formats. */
export const GLOBAL_LIBRARY_EXPORT_FORMATS = ["bibtex", "ris", "csl"] as const;
/** One export format (see GLOBAL_LIBRARY_EXPORT_FORMATS). */
export type GlobalLibraryExportFormat = (typeof GLOBAL_LIBRARY_EXPORT_FORMATS)[number];

/** Import content cap (characters): a pasted library, not an upload channel. */
const MAX_IMPORT_CONTENT = 1_000_000;
/** Upper bound on parsed entries per import (protects the bulk-add path). */
const MAX_IMPORT_ENTRIES = 2000;
/** Upper bound on refs in one copy request. */
const MAX_COPY_REFS = 500;
/** Ref/DOI/citeKey length cap accepted by copy. */
const MAX_REF_LENGTH = 300;
/** Page cap for GET /academic/library?limit= (the UI pages 20 at a time). */
const MAX_LIST_LIMIT = 200;

/**
 * One parsed import entry: the union of the fields BibTeX / RIS / CSL can carry.
 * Entries without a title never leave the parser (the library requires one).
 */
export interface ParsedLibraryEntry {
  citeKey?: string;
  title: string;
  authors: string[];
  year?: number;
  venue?: string;
  doi?: string;
  url?: string;
  abstract?: string;
}

/** One project summary of the aggregated library. */
export interface GlobalLibraryProjectSummary {
  id: string;
  title: string;
  /** raw number of library rows in that project (before cross-project dedupe) */
  count: number;
}

/** One cross-project (deduped) library entry. */
export interface GlobalLibraryEntry {
  /** representative row id inside its first source project (copy identifier) */
  id: string;
  /** first source project of the paper (display + copy lookup) */
  projectId: string;
  /** title of projectId (display helper) */
  projectTitle: string;
  /** literatureDedupeKey of the paper ("doi:..." or "title:...|year:...") */
  key: string;
  /** citeKey of the first occurrence (informational: keys are per project) */
  citeKey: string;
  title: string;
  authors: string[];
  year?: number;
  venue?: string;
  doi?: string;
  url?: string;
  abstract?: string;
  tags?: string[];
  source: AcademicLiteratureSource;
  /** true when ANY project occurrence of the paper is verified */
  verified: boolean;
  /** projects containing this paper (deduped, in aggregation order) */
  projectIds: string[];
  /** titles of projectIds, same order (display helper) */
  projectTitles: string[];
  /** newest import timestamp across the occurrences */
  importedAt: number;
}

/** GET /academic/library payload. */
export interface GlobalLibraryView {
  entries: GlobalLibraryEntry[];
  total: number;
  projects: GlobalLibraryProjectSummary[];
}

/** POST /academic/library/import payload. */
export interface GlobalLibraryImportResult {
  format: GlobalLibraryImportFormat;
  /** newly stored rows */
  imported: number;
  /** parsed entries that already existed in the project library */
  duplicates: number;
  /** alias of duplicates (client compatibility: "skipped" wording) */
  skipped: number;
  /** imported + duplicates (all parsed entries) */
  total: number;
  entries: AcademicLiteratureEntry[];
}

/** GET /academic/library/export payload (text + download metadata). */
export interface GlobalLibraryExportResult {
  format: GlobalLibraryExportFormat;
  filename: string;
  contentType: string;
  text: string;
  count: number;
}

/** POST /academic/library/copy payload. */
export interface GlobalLibraryCopyResult {
  /** refs accepted from the request (duplicates removed) */
  requested: number;
  copied: number;
  duplicates: number;
  /** refs that matched no entry in the source project */
  missing: string[];
  entries: AcademicLiteratureEntry[];
  /** stored target row when exactly one entry was copied/matched (panel contract) */
  entry?: AcademicLiteratureEntry;
  /** true when the single requested paper already existed in the target project */
  duplicate: boolean;
}

/** Composition-root injected collaborators. */
export interface GlobalLibraryServiceDeps {
  projects: Pick<AcademicProjectRepository, "list" | "get">;
  literature: Pick<
    AcademicLiteratureRepository,
    "list" | "get" | "findByDoi" | "addMany"
  >;
}

// ---------------------------------------------------------------------------
// Parsing (pure): BibTeX / RIS / CSL-JSON
// ---------------------------------------------------------------------------

/** Read one BibTeX field body (brace-scanned / quoted / bare token). */
function bibField(body: string, name: string): string {
  const pattern = new RegExp("(?:^|[,\\s])" + name + "\\s*=\\s*", "i");
  const match = pattern.exec(body);
  if (!match) return "";
  const start = match.index + match[0].length;
  const first = body[start];
  if (first === "{") {
    let depth = 1;
    let i = start + 1;
    while (i < body.length && depth > 0) {
      if (body[i] === "{") depth += 1;
      else if (body[i] === "}") depth -= 1;
      i += 1;
    }
    return cleanBibValue(body.slice(start + 1, i - 1));
  }
  if (first === '"') {
    const end = body.indexOf('"', start + 1);
    if (end < 0) return "";
    return cleanBibValue(body.slice(start + 1, end));
  }
  const comma = body.indexOf(",", start);
  return comma < 0 ? cleanBibValue(body.slice(start)) : cleanBibValue(body.slice(start, comma));
}

/** Strip LaTeX braces/escapes from a field body and collapse whitespace. */
function cleanBibValue(raw: string): string {
  return raw
    .replace(/[{}]/g, "")
    .replace(/\\&/g, "&")
    .replace(/\\%/g, "%")
    .replace(/\\_/g, "_")
    .replace(/\\s+/g, " ")
    .trim();
}

/** "Last, First" to "First Last"; an already "First Last" value is unchanged. */
function normalizeBibAuthor(raw: string): string {
  const value = raw.trim();
  if (!value) return "";
  if (value.includes(",")) {
    const parts = value.split(",").map((part) => part.trim()).filter(Boolean);
    if (parts.length >= 2) return parts.slice(1).join(" ") + " " + parts[0];
  }
  return value;
}

/**
 * Parse every @type{...} entry; @comment/@preamble/@string are skipped.
 *
 * Entry bodies are located by brace-depth scanning rather than a regex because
 * titles routinely nest braces. Entries without a title are dropped (the library
 * requires one), and an unbalanced body aborts the scan instead of looping.
 */
export function parseBibtex(text: string): ParsedLibraryEntry[] {
  const out: ParsedLibraryEntry[] = [];
  const entryPattern = /@([a-zA-Z]+)\s*\{/g;
  let match: RegExpExecArray | null;
  while ((match = entryPattern.exec(text)) !== null) {
    const type = (match[1] ?? "").toLowerCase();
    let depth = 1;
    let i = entryPattern.lastIndex;
    while (i < text.length && depth > 0) {
      if (text[i] === "{") depth += 1;
      else if (text[i] === "}") depth -= 1;
      i += 1;
    }
    if (depth !== 0) break;
    const body = text.slice(entryPattern.lastIndex, i - 1);
    entryPattern.lastIndex = i;
    if (type === "comment" || type === "preamble" || type === "string") continue;
    const comma = body.indexOf(",");
    if (comma < 0) continue;
    const citeKey = body.slice(0, comma).trim();
    const fields = body.slice(comma + 1);
    const title = bibField(fields, "title");
    if (!title) continue;
    const authorsRaw = bibField(fields, "author");
    const authors = authorsRaw
      ? authorsRaw.split(/\s+and\s+/i).map(normalizeBibAuthor).filter((author) => author.length > 0)
      : [];
    const yearRaw = bibField(fields, "year");
    const yearValue = yearRaw ? Number.parseInt(yearRaw, 10) : Number.NaN;
    const doi = normalizeDoi(bibField(fields, "doi"));
    out.push({
      citeKey: citeKey || undefined,
      title,
      authors,
      year: Number.isFinite(yearValue) ? yearValue : undefined,
      venue: bibField(fields, "journal") || bibField(fields, "booktitle") || undefined,
      doi: doi || undefined,
      url: bibField(fields, "url") || undefined,
      abstract: bibField(fields, "abstract") || undefined,
    });
  }
  return out;
}

/** Defensive string read: CSL values are unknown and may be non-strings. */
function cslString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** Year from a CSL issued { date-parts: [[YYYY, ...]] } block. */
function cslYear(item: Record<string, unknown>): number | undefined {
  const issued = item.issued;
  if (!issued || typeof issued !== "object") return undefined;
  const parts = (issued as { "date-parts"?: unknown })["date-parts"];
  if (!Array.isArray(parts) || !Array.isArray(parts[0])) return undefined;
  const year = parts[0][0];
  return typeof year === "number" && Number.isFinite(year) ? year : undefined;
}

/** Map one CSL-JSON item onto ParsedLibraryEntry; null when the title is missing. */
function parseCslItem(item: Record<string, unknown>): ParsedLibraryEntry | null {
  const title = cslString(item.title);
  if (!title) return null;
  const authors: string[] = [];
  const rawAuthors = Array.isArray(item.author) ? item.author : [];
  for (const raw of rawAuthors) {
    if (!raw || typeof raw !== "object") continue;
    const author = raw as { family?: unknown; given?: unknown; literal?: unknown };
    const literal = cslString(author.literal);
    if (literal) {
      authors.push(literal);
      continue;
    }
    const name = [cslString(author.given), cslString(author.family)].filter(Boolean).join(" ");
    if (name) authors.push(name);
  }
  const doi = normalizeDoi(cslString(item.DOI) || cslString(item.doi));
  return {
    // "citation-key" first: our own CSL export writes the readable key there and
    // keeps the row UUID in id, so importing that export keeps citeKeys stable.
    citeKey: cslString(item["citation-key"]) || cslString(item.id) || undefined,
    title,
    authors,
    year: cslYear(item),
    venue: cslString(item["container-title"]) || cslString(item.publisher) || undefined,
    doi: doi || undefined,
    url: cslString(item.URL) || cslString(item.url) || undefined,
    abstract: cslString(item.abstract) || undefined,
  };
}

/** Accept both a bare CSL array and {items:[...]}; unparsable JSON yields []. */
export function parseCsl(text: string): ParsedLibraryEntry[] {
  let data: unknown;
  try {
    data = JSON.parse(text) as unknown;
  } catch {
    return [];
  }
  let items: unknown[] | null = null;
  if (Array.isArray(data)) items = data;
  else if (data && typeof data === "object" && Array.isArray((data as { items?: unknown }).items)) {
    items = (data as { items: unknown[] }).items;
  }
  if (!items) return [];
  const out: ParsedLibraryEntry[] = [];
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const parsed = parseCslItem(item as Record<string, unknown>);
    if (parsed) out.push(parsed);
  }
  return out;
}

/** RIS tag line: "TY  - JOUR" (two spaces between the tag and the dash). */
const RIS_TAG_LINE = /^([A-Z][A-Z0-9]) {2}- (.*)$/;

/** First non-empty value of a RIS tag, if any. */
function risFirst(record: Map<string, string[]>, tag: string): string | undefined {
  const values = record.get(tag);
  if (!values) return undefined;
  for (const value of values) {
    const trimmed = value.trim();
    if (trimmed !== "") return trimmed;
  }
  return undefined;
}

/** First 4-digit year inside a RIS date value ("2024", "2024/05/12"). */
function risYear(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const match = /(?:^|\D)(\d{4})(?:\D|$)/.exec(value);
  if (!match) return undefined;
  const year = Number.parseInt(match[1] ?? "", 10);
  return Number.isFinite(year) ? year : undefined;
}

/**
 * Parse an RIS document. Records start at TY and normally end at ER; a
 * continuation line (RIS wraps long values with leading spaces) is folded into
 * the previous tag value. Records without a title are dropped. Multi-valued tags
 * (AU, KW) are accumulated in document order.
 */
export function parseRis(text: string): ParsedLibraryEntry[] {
  const out: ParsedLibraryEntry[] = [];
  let current: Map<string, string[]> | null = null;
  let lastTag: string | null = null;

  const flush = (): void => {
    if (!current) return;
    const record = current;
    current = null;
    lastTag = null;
    const title = risFirst(record, "TI") ?? risFirst(record, "T1");
    if (!title) return;
    const authors = [...(record.get("AU") ?? []), ...(record.get("A1") ?? [])]
      .map((author) => author.trim())
      .filter((author) => author.length > 0);
    const venue =
      risFirst(record, "JO") ??
      risFirst(record, "JF") ??
      risFirst(record, "T2") ??
      risFirst(record, "BT");
    const doi = normalizeDoi(risFirst(record, "DO"));
    out.push({
      citeKey: risFirst(record, "ID") || undefined,
      title,
      authors,
      year: risYear(risFirst(record, "PY") ?? risFirst(record, "Y1") ?? risFirst(record, "DA")),
      venue: venue || undefined,
      doi: doi || undefined,
      url: risFirst(record, "UR") ?? risFirst(record, "L1") ?? risFirst(record, "L2") ?? undefined,
      abstract: risFirst(record, "AB") ?? risFirst(record, "N2") ?? undefined,
    });
  };

  for (const rawLine of text.split(/\r?\n/)) {
    const match = RIS_TAG_LINE.exec(rawLine);
    if (!match) {
      // Continuation of the previous tag (blank lines and preamble are ignored).
      if (current && lastTag && rawLine.trim() !== "") {
        const values = current.get(lastTag);
        if (values && values.length > 0) {
          values[values.length - 1] = (values[values.length - 1] + " " + rawLine.trim()).trim();
        }
      }
      continue;
    }
    const tag = match[1] as string;
    const value = (match[2] ?? "").trim();
    if (tag === "TY") {
      flush();
      current = new Map();
      lastTag = null;
      continue;
    }
    if (!current) continue;
    if (tag === "ER") {
      flush();
      continue;
    }
    const values = current.get(tag) ?? [];
    values.push(value);
    current.set(tag, values);
    lastTag = tag;
  }
  flush();
  return out;
}

/**
 * Guess the import format. JSON is probed first so a CSL payload is not mistaken
 * for BibTeX/RIS; a failed JSON parse falls through to the BibTeX probe and then
 * to the RIS TY marker instead of failing outright.
 */
export function detectLibraryFormat(text: string): GlobalLibraryImportFormat | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    try {
      JSON.parse(trimmed);
      return "csl";
    } catch {
      // not JSON - fall through to the text-format probes
    }
  }
  if (/@[a-zA-Z]+\s*\{/.test(trimmed)) return "bibtex";
  if (/^TY {2}- /m.test(trimmed)) return "ris";
  return null;
}

/**
 * Parse a posted library payload. With format="auto" the format is sniffed; an
 * explicit format that yields no entries is a 422 (the text does not match the
 * declared format), matching the "at least a title" rule of the parser.
 */
export function parseLibraryText(
  text: string,
  format: (typeof GLOBAL_LIBRARY_IMPORT_FORMATS)[number] = "auto",
): { format: GlobalLibraryImportFormat; entries: ParsedLibraryEntry[] } {
  const raw = text.trim();
  if (!raw) throw new GlobalLibraryError(422, "content 不能为空");
  const detected = format === "auto" ? detectLibraryFormat(raw) : format;
  if (!detected) {
    throw new GlobalLibraryError(
      422,
      "无法识别文献格式（支持 BibTeX / RIS / CSL-JSON，可用 format 显式指定）",
    );
  }
  const entries =
    detected === "bibtex" ? parseBibtex(raw) : detected === "csl" ? parseCsl(raw) : parseRis(raw);
  if (entries.length === 0) {
    throw new GlobalLibraryError(422, "未能解析出文献条目（至少需要标题字段，且格式需与 content 一致）");
  }
  return { format: detected, entries };
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

/** One merged entry while aggregating: representative row plus provenance. */
interface MergedEntry {
  key: string;
  entry: AcademicLiteratureEntry;
  projectIds: string[];
  projectTitles: string[];
  verified: boolean;
  tags: string[];
  importedAt: number;
}

/**
 * Global library service: aggregation, import, export and cross-project copy.
 *
 * Multi-tenant: every method takes uid first and only sees that uid's projects;
 * a foreign project id behaves exactly like a missing one (404).
 */
export class GlobalLibraryService {
  constructor(private readonly deps: GlobalLibraryServiceDeps) {}

  /**
   * Aggregate every non-archived project's library with cross-project dedupe.
   * Optional query params of GET /academic/library:
   * - q: case-insensitive keyword over title/authors/venue/DOI/citeKey/year;
   * - projectId: only papers present in that source project;
   * - limit/offset: page window (omitted = the whole result, capped by the UI).
   * total is always the filtered count, so the UI's pager stays correct.
   */
  async list(uid: string, query?: unknown): Promise<GlobalLibraryView> {
    const { merged, projects } = await this.aggregate(uid);
    const q = (query ?? {}) as {
      q?: unknown;
      projectId?: unknown;
      limit?: unknown;
      offset?: unknown;
    };
    const keyword = typeof q.q === "string" ? q.q.trim().toLowerCase() : "";
    const projectFilter =
      typeof q.projectId === "string" && q.projectId.trim() ? q.projectId.trim() : undefined;
    let rows = merged;
    if (keyword) rows = rows.filter((row) => matchesLibraryKeyword(row.entry, keyword));
    if (projectFilter) rows = rows.filter((row) => row.projectIds.includes(projectFilter));
    const total = rows.length;
    const page = paginateRows(rows, q.limit, q.offset);
    return { entries: page.map((row) => toGlobalEntry(row)), total, projects };
  }

  /** Parse BibTeX/RIS/CSL content and bulk-add it to one project library. */
  async import(uid: string, body: unknown): Promise<GlobalLibraryImportResult> {
    const b = (body ?? {}) as Record<string, unknown>;
    const projectId = requireText(b.projectId, "projectId", 100);
    const project = await this.requireProject(uid, projectId);
    // "content" is the documented field; the web client posts the same payload as
    // "text" (paste-import panel), so both spellings are accepted.
    const content = requireText(b.content ?? b.text, "content", MAX_IMPORT_CONTENT);
    const format = parseImportFormat(b.format);
    const { format: detected, entries } = parseLibraryText(content, format);
    if (entries.length > MAX_IMPORT_ENTRIES) {
      throw new GlobalLibraryError(
        422,
        "单次导入条目过多（上限 " + MAX_IMPORT_ENTRIES + " 条），请拆分后重试",
      );
    }
    // RIS has no member in ACADEMIC_LITERATURE_SOURCES; the field is informational
    // and "manual" is the honest origin for a pasted RIS file.
    const source: AcademicLiteratureSource = detected === "ris" ? "manual" : detected;
    const inputs: AcademicLiteratureInput[] = entries.map((entry) => ({
      title: entry.title,
      authors: [...entry.authors],
      ...(entry.year !== undefined ? { year: entry.year } : {}),
      ...(entry.venue !== undefined ? { venue: entry.venue } : {}),
      ...(entry.doi !== undefined ? { doi: entry.doi } : {}),
      ...(entry.url !== undefined ? { url: entry.url } : {}),
      ...(entry.abstract !== undefined ? { abstract: entry.abstract } : {}),
      ...(entry.citeKey !== undefined ? { citeKey: entry.citeKey } : {}),
      source,
    }));
    const results = await this.deps.literature.addMany(uid, project.id, inputs);
    const imported = results.filter((result) => !result.duplicate).length;
    return {
      format: detected,
      imported,
      duplicates: results.length - imported,
      skipped: results.length - imported,
      total: results.length,
      entries: results.map((result) => result.entry),
    };
  }

  /** Export the deduped global library as BibTeX, RIS or CSL-JSON. */
  async export(uid: string, format: unknown): Promise<GlobalLibraryExportResult> {
    const normalized = typeof format === "string" ? format.trim().toLowerCase() : "";
    if (!isExportFormat(normalized)) {
      throw new GlobalLibraryError(422, "format 仅支持 bibtex / ris / csl");
    }
    const { merged } = await this.aggregate(uid);
    const rows = merged.map((row) => row.entry);
    if (normalized === "ris") {
      return {
        format: "ris",
        filename: "library.ris",
        contentType: "application/x-research-info-systems; charset=utf-8",
        text: toRis(rows),
        count: rows.length,
      };
    }
    if (normalized === "csl") {
      return {
        format: "csl",
        filename: "library.csl.json",
        contentType: "application/json; charset=utf-8",
        text: toCslJson(rows),
        count: rows.length,
      };
    }
    // BibTeX keys are per project, so two different papers may share a key after
    // the merge; uniquify against the export's taken set (a/b/c suffixes).
    const taken = new Set<string>();
    const blocks = rows.map((entry) => {
      const key = uniqueCiteKey(entry.citeKey || citeKeyBase(entry), taken);
      taken.add(key.toLowerCase());
      return toGlobalBibtex(entry, key);
    });
    return {
      format: "bibtex",
      filename: "library.bib",
      contentType: "application/x-bibtex; charset=utf-8",
      text: blocks.join("\n\n"),
      count: rows.length,
    };
  }

  /**
   * Copy library entries into a project. Two request shapes are accepted:
   *
   * 1. explicit source: { fromProjectId, toProjectId, refs: [id|citeKey|DOI] }
   *    (documented REST shape, batch copy);
   * 2. global-entry: { projectId, entryId|citeKey|doi } (web "copy to current
   *    project" button): the source project is located by searching the caller's
   *    aggregated library, then the same copy path runs.
   *
   * Bibliographic fields plus reading annotations travel; review-only fields
   * (screening status/reason, quality score, extraction form) stay with the
   * source project's review. Duplicates in the target are reported, not rewritten.
   */
  async copy(uid: string, body: unknown): Promise<GlobalLibraryCopyResult> {
    const b = (body ?? {}) as Record<string, unknown>;
    const explicitRefs = Array.isArray(b.refs);
    let from: AcademicProject;
    let to: AcademicProject;
    let refs: string[];
    if (explicitRefs) {
      const fromProjectId = requireText(b.fromProjectId, "fromProjectId", 100);
      const toProjectId = requireText(b.toProjectId, "toProjectId", 100);
      if (fromProjectId === toProjectId) {
        throw new GlobalLibraryError(422, "fromProjectId 与 toProjectId 不能相同");
      }
      from = await this.requireProject(uid, fromProjectId);
      to = await this.requireProject(uid, toProjectId);
      refs = dedupeRefs(b.refs as unknown[]);
    } else {
      // Panel shape: only a target projectId is sent; locate the paper globally.
      const toProjectId = requireText(b.projectId ?? b.toProjectId, "projectId", 100);
      to = await this.requireProject(uid, toProjectId);
      const located = await this.locateGlobalEntry(uid, b);
      if (!located) throw new GlobalLibraryError(404, "全局文献库中没有匹配的文献");
      from = await this.requireProject(uid, located.projectId);
      if (from.id === to.id) {
        // The paper already belongs to the target project: report it as a
        // duplicate instead of failing (the panel shows "未重复复制").
        const existing = await this.deps.literature.get(uid, to.id, located.ref);
        if (!existing) throw new GlobalLibraryError(404, "文献不存在或无权访问");
        return {
          requested: 1,
          copied: 0,
          duplicates: 1,
          missing: [],
          entries: [existing],
          entry: existing,
          duplicate: true,
        };
      }
      refs = [located.ref];
    }

    const resolved: AcademicLiteratureEntry[] = [];
    const missing: string[] = [];
    for (const ref of refs) {
      const entry =
        (await this.deps.literature.get(uid, from.id, ref)) ??
        (await this.deps.literature.findByDoi(uid, from.id, ref));
      if (!entry) {
        missing.push(ref);
        continue;
      }
      resolved.push(entry);
    }
    if (resolved.length === 0) {
      throw new GlobalLibraryError(404, "来源项目中没有匹配的文献");
    }
    const results = await this.deps.literature.addMany(
      uid,
      to.id,
      resolved.map((entry) => literatureCopyInput(entry)),
    );
    const copied = results.filter((result) => !result.duplicate).length;
    const first = results[0];
    return {
      requested: refs.length,
      copied,
      duplicates: results.length - copied,
      missing,
      entries: results.map((result) => result.entry),
      ...(first ? { entry: first.entry } : {}),
      // Panel contract: the single requested paper already existed in the target.
      duplicate: results.length === 1 && first !== undefined && first.duplicate,
    };
  }

  /**
   * Locate one global paper from the panel body and return its ownership:
   * match by row id first, then citeKey (case-insensitive), then normalized DOI.
   * The representative row id of the first containing project is the copy ref.
   */
  private async locateGlobalEntry(
    uid: string,
    b: Record<string, unknown>,
  ): Promise<{ projectId: string; ref: string } | null> {
    const entryId = optionalText(b.entryId ?? b.id, "entryId", 200);
    const citeKey = optionalText(b.citeKey, "citeKey", 200);
    const doi = normalizeDoi(optionalText(b.doi, "doi", MAX_REF_LENGTH));
    if (!entryId && !citeKey && !doi) {
      throw new GlobalLibraryError(422, "entryId / citeKey / doi 至少提供一个");
    }
    const { merged } = await this.aggregate(uid);
    const target = merged.find((row) => {
      if (entryId !== undefined && row.entry.id === entryId) return true;
      if (citeKey !== undefined && row.entry.citeKey.toLowerCase() === citeKey.toLowerCase()) {
        return true;
      }
      return doi !== "" && normalizeDoi(row.entry.doi) === doi;
    });
    if (!target) return null;
    const projectId = target.projectIds[0];
    if (!projectId) return null;
    return { projectId, ref: target.entry.id };
  }

  // ---- internals ----------------------------------------------------------

  /** One project the caller owns and may write to (archived = 404, like the P0 API). */
  private async requireProject(uid: string, projectId: string): Promise<AcademicProject> {
    const project = await this.deps.projects.get(uid, projectId);
    if (!project) throw new GlobalLibraryError(404, "项目不存在或无权访问");
    if (project.archivedAt !== undefined) {
      throw new GlobalLibraryError(404, "项目已在回收站，请先恢复后再操作");
    }
    return project;
  }

  /**
   * Read every non-archived project library and fold equivalent papers together.
   * Project order follows the repository (most recently updated first), which is
   * also the order of the projects summary; entries are newest-imported first and
   * the dedupe key breaks ties so the output is deterministic in every store.
   */
  private async aggregate(uid: string): Promise<{
    merged: MergedEntry[];
    projects: GlobalLibraryProjectSummary[];
  }> {
    const projects = (await this.deps.projects.list(uid)).filter(
      (project) => project.archivedAt === undefined,
    );
    const byKey = new Map<string, MergedEntry>();
    const summaries: GlobalLibraryProjectSummary[] = [];
    for (const project of projects) {
      const entries = (await this.deps.literature.list(uid, project.id))
        .slice()
        .sort((a, b) => a.importedAt - b.importedAt || a.id.localeCompare(b.id));
      if (entries.length === 0) continue;
      summaries.push({ id: project.id, title: project.title, count: entries.length });
      for (const entry of entries) {
        const key = literatureDedupeKey(entry);
        const existing = byKey.get(key);
        if (!existing) {
          byKey.set(key, {
            key,
            entry: structuredClone(entry),
            projectIds: [project.id],
            projectTitles: [project.title],
            verified: entry.verified,
            tags: [...(entry.tags ?? [])],
            importedAt: entry.importedAt,
          });
          continue;
        }
        // Merge provenance and annotations; bibliographic fields stay the first
        // occurrence's (they describe the same paper by the dedupe identity).
        if (!existing.projectIds.includes(project.id)) {
          existing.projectIds.push(project.id);
          existing.projectTitles.push(project.title);
        }
        if (entry.verified) existing.verified = true;
        for (const tag of entry.tags ?? []) {
          if (!existing.tags.includes(tag)) existing.tags.push(tag);
        }
        if (entry.importedAt > existing.importedAt) existing.importedAt = entry.importedAt;
      }
    }
    const merged = [...byKey.values()].sort(
      (a, b) => b.importedAt - a.importedAt || a.key.localeCompare(b.key),
    );
    return { merged, projects: summaries };
  }
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

/** "auto"/omitted stays auto; an explicit format must be one of the three. */
function parseImportFormat(raw: unknown): (typeof GLOBAL_LIBRARY_IMPORT_FORMATS)[number] {
  if (raw === undefined || raw === null || raw === "") return "auto";
  if (typeof raw !== "string") {
    throw new GlobalLibraryError(422, "format 必须是 auto / bibtex / ris / csl");
  }
  const normalized = raw.trim().toLowerCase();
  if (!(GLOBAL_LIBRARY_IMPORT_FORMATS as readonly string[]).includes(normalized)) {
    throw new GlobalLibraryError(422, "format 必须是 auto / bibtex / ris / csl");
  }
  return normalized as (typeof GLOBAL_LIBRARY_IMPORT_FORMATS)[number];
}

function isExportFormat(value: string): value is GlobalLibraryExportFormat {
  return (GLOBAL_LIBRARY_EXPORT_FORMATS as readonly string[]).includes(value);
}

function requireText(value: unknown, field: string, max: number): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new GlobalLibraryError(422, field + " 不能为空");
  }
  const trimmed = value.trim();
  if (trimmed.length > max) {
    throw new GlobalLibraryError(422, field + " 过长（上限 " + max + " 字符）");
  }
  return trimmed;
}

/** Optional string with the same bounds; omitted/blank stays undefined. */
function optionalText(value: unknown, field: string, max: number): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") throw new GlobalLibraryError(422, field + " 必须是字符串");
  const trimmed = value.trim();
  if (trimmed.length > max) {
    throw new GlobalLibraryError(422, field + " 过长（上限 " + max + " 字符）");
  }
  return trimmed === "" ? undefined : trimmed;
}

/** Copy refs: bounded, non-empty, de-duplicated while keeping request order. */
function dedupeRefs(raw: unknown[]): string[] {
  if (raw.length === 0) {
    throw new GlobalLibraryError(422, "refs 不能为空（文献 id / citeKey / DOI）");
  }
  if (raw.length > MAX_COPY_REFS) {
    throw new GlobalLibraryError(422, "单次复制引文过多（上限 " + MAX_COPY_REFS + " 条）");
  }
  const seen = new Set<string>();
  const refs: string[] = [];
  for (const value of raw) {
    const ref = requireText(value, "refs[]", MAX_REF_LENGTH);
    if (seen.has(ref)) continue;
    seen.add(ref);
    refs.push(ref);
  }
  return refs;
}

/** Case-insensitive keyword match used by GET /academic/library?q=. */
function matchesLibraryKeyword(entry: AcademicLiteratureEntry, keyword: string): boolean {
  const haystack = [
    entry.title,
    entry.authors.join(" "),
    entry.venue ?? "",
    entry.doi ?? "",
    entry.citeKey,
    entry.year !== undefined ? String(entry.year) : "",
    ...(entry.tags ?? []),
    ...(entry.keywords ?? []),
  ]
    .join(" ")
    .toLowerCase();
  return haystack.includes(keyword);
}

/** Page size of GET /academic/library?limit=; omitted/non-positive = no limit. */
function parseListLimit(raw: unknown): number | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) return undefined;
  return Math.min(MAX_LIST_LIMIT, Math.max(1, Math.trunc(value)));
}

/** Offset is lenient: anything non-numeric/negative reads as 0. */
function parseListOffset(raw: unknown): number {
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
}

/** Slice the filtered rows; no limit and no offset = return everything. */
function paginateRows<T>(rows: T[], rawLimit: unknown, rawOffset: unknown): T[] {
  const limit = parseListLimit(rawLimit);
  const offset = parseListOffset(rawOffset);
  if (limit === undefined && offset === 0) return rows;
  return rows.slice(offset, limit === undefined ? undefined : offset + limit);
}

/** Public projection of one merged entry (array copies keep the store isolated). */
function toGlobalEntry(merged: MergedEntry): GlobalLibraryEntry {
  const entry = merged.entry;
  return {
    id: entry.id,
    projectId: merged.projectIds[0],
    projectTitle: merged.projectTitles[0],
    key: merged.key,
    citeKey: entry.citeKey,
    title: entry.title,
    authors: [...entry.authors],
    ...(entry.year !== undefined ? { year: entry.year } : {}),
    ...(entry.venue !== undefined ? { venue: entry.venue } : {}),
    ...(entry.doi !== undefined ? { doi: entry.doi } : {}),
    ...(entry.url !== undefined ? { url: entry.url } : {}),
    ...(entry.abstract !== undefined ? { abstract: entry.abstract } : {}),
    ...(merged.tags.length > 0 ? { tags: [...merged.tags] } : {}),
    source: entry.source,
    verified: merged.verified,
    projectIds: [...merged.projectIds],
    projectTitles: [...merged.projectTitles],
    importedAt: merged.importedAt,
  };
}

/** Copy payload: bibliographic fields + reading annotations, review fields excluded. */
function literatureCopyInput(entry: AcademicLiteratureEntry): AcademicLiteratureInput {
  return {
    title: entry.title,
    authors: [...entry.authors],
    ...(entry.year !== undefined ? { year: entry.year } : {}),
    ...(entry.venue !== undefined ? { venue: entry.venue } : {}),
    ...(entry.doi !== undefined ? { doi: entry.doi } : {}),
    ...(entry.url !== undefined ? { url: entry.url } : {}),
    ...(entry.abstract !== undefined ? { abstract: entry.abstract } : {}),
    ...(entry.tags !== undefined ? { tags: [...entry.tags] } : {}),
    ...(entry.notes !== undefined ? { notes: entry.notes } : {}),
    ...(entry.readingStatus !== undefined ? { readingStatus: entry.readingStatus } : {}),
    ...(entry.keywords !== undefined ? { keywords: [...entry.keywords] } : {}),
    source: entry.source,
    citeKey: entry.citeKey,
  };
}

/** One BibTeX @article block; same shape as the project-scoped export. */
function toGlobalBibtex(entry: AcademicLiteratureEntry, citeKey: string): string {
  const fields: string[] = ["  title = {" + entry.title + "}"];
  if (entry.authors.length > 0) fields.push("  author = {" + entry.authors.join(" and ") + "}");
  if (entry.year) fields.push("  year = {" + entry.year + "}");
  if (entry.venue) fields.push("  journal = {" + entry.venue + "}");
  if (entry.doi) fields.push("  doi = {" + entry.doi + "}");
  if (entry.url) fields.push("  url = {" + entry.url + "}");
  return "@article{" + citeKey + ",\n" + fields.join(",\n") + "\n}";
}
