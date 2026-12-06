/**
 * Saved literature searches (research P1 item 9) + library export (RIS / CSL JSON).
 *
 * Layer: service. Owns request validation, project ownership checks, re-run
 * orchestration and the project event feed. Storage is the SavedSearchRepository
 * contract; outbound network access is the injected LiteratureClient — this file
 * performs no I/O of its own.
 *
 * Multi-tenant: every method takes uid first and a foreign project behaves
 * exactly like a missing one (404), never a permission error that leaks
 * existence.
 */
import {
  LITERATURE_SOURCES,
  normalizeLiteratureSources,
  type LiteratureClient,
  type LiteratureHit,
  type LiteratureSource,
} from "../../clients/literature-client.js";
import type {
  AcademicEventRepository,
  AcademicLiteratureEntry,
  AcademicLiteratureRepository,
  AcademicProject,
  AcademicProjectRepository,
} from "../../repository/academic.js";
import type {
  SavedSearch,
  SavedSearchInput,
  SavedSearchRepository,
} from "../../repository/research-screening.js";
import { createLogger } from "../../logger.js";

const log = createLogger("SAVED-SEARCH");

/** Domain error mapped onto an HTTP status by the route layer. */
export class SavedSearchError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "SavedSearchError";
  }
}

/** Query text cap — same budget as the academic search tool. */
const MAX_QUERY = 300;
/** Saved-search display name cap. */
const MAX_NAME = 120;
/** Stored filter entries cap (informational metadata only). */
const MAX_FILTERS = 20;
/** One stored filter value cap. */
const MAX_FILTER_VALUE = 200;
/** Client-side hard cap for a re-run (the literature client clamps 1..25 too). */
const MAX_RESULTS = 25;
/** Fallback per-run cap when neither the request nor config provides one. */
const DEFAULT_RESULTS = 10;

/** Local project view: only the ownership lookup is needed. */
type ProjectLookup = Pick<AcademicProjectRepository, "get">;
/** Local literature view: only reading entries is needed here. */
type LiteratureLookup = Pick<AcademicLiteratureRepository, "list">;
/** Local event sink: append is the only operation this service writes. */
type EventSink = Pick<AcademicEventRepository, "append">;

/** Composition-root injected collaborators. */
export interface SavedSearchServiceDeps {
  savedSearches: SavedSearchRepository;
  projects: ProjectLookup;
  literature: LiteratureLookup;
  client: LiteratureClient;
  /** optional audit event sink (research project feed). */
  events?: EventSink;
  /** sources used when neither the saved row nor the request carries any */
  defaultSources?: LiteratureSource[];
  /** per-query cap when the request omits limit (config.academic.literature.maxResults) */
  maxResults?: number;
  /** clock injection for tests; defaults to Date.now. */
  now?: () => number;
}

/** One re-run result: stored row (updated counters) + fresh hits. */
export interface SavedSearchRunResult {
  savedSearch: SavedSearch;
  hits: LiteratureHit[];
  total: number;
}

/** One multi-source search result; savedSearch is present only when the caller asked to save it. */
export interface LiteratureSearchResult {
  hits: LiteratureHit[];
  total: number;
  savedSearch?: SavedSearch;
}

/** RIS / CSL JSON export payload (text + download metadata). */
export interface LibraryExportResult {
  format: "ris" | "csl";
  filename: string;
  contentType: string;
  text: string;
  count: number;
}

/**
 * Saved-search + library-export service.
 *
 * A saved search stores the query expression, the source list and optional
 * filters. Re-running it updates resultCount/lastRunAt (the UI shows "last run N
 * results") and never mutates the stored expression.
 */
export class SavedSearchService {
  constructor(private readonly deps: SavedSearchServiceDeps) {}

  /** List a project's saved searches (newest first per repository contract). */
  async list(uid: string, projectId: string): Promise<{ savedSearches: SavedSearch[] }> {
    await this.requireProject(uid, projectId, true);
    return { savedSearches: await this.deps.savedSearches.list(uid, projectId) };
  }

  /** Persist a new search expression. */
  async create(uid: string, projectId: string, body: unknown): Promise<{ savedSearch: SavedSearch }> {
    await this.requireProject(uid, projectId);
    const input = this.parseCreate(projectId, body);
    const savedSearch = await this.deps.savedSearches.create(uid, input);
    await this.event(uid, projectId, "saved_search.created", {
      savedSearchId: savedSearch.id,
      sources: savedSearch.sources,
    });
    return { savedSearch };
  }

  /** Patch name/query/sources/filters; counters are owned by run(). */
  async update(uid: string, id: string, body: unknown): Promise<{ savedSearch: SavedSearch }> {
    const existing = await this.requireSavedSearch(uid, id);
    await this.requireProject(uid, existing.projectId, true);
    const patch = this.parsePatch(body);
    const savedSearch = await this.deps.savedSearches.update(uid, id, patch);
    if (!savedSearch) throw new SavedSearchError(404, "保存的检索式不存在或无权访问");
    await this.event(uid, savedSearch.projectId, "saved_search.updated", {
      savedSearchId: id,
      fields: Object.keys(patch),
    });
    return { savedSearch };
  }

  /** Delete a saved search. */
  async remove(uid: string, id: string): Promise<{ deleted: true }> {
    const existing = await this.requireSavedSearch(uid, id);
    await this.requireProject(uid, existing.projectId, true);
    const deleted = await this.deps.savedSearches.remove(uid, id);
    if (!deleted) throw new SavedSearchError(404, "保存的检索式不存在或无权访问");
    await this.event(uid, existing.projectId, "saved_search.removed", { savedSearchId: id });
    return { deleted: true };
  }

  /**
   * Re-run a saved search: the stored query/sources are sent to the literature
   * client and the row's resultCount/lastRunAt are updated. A caller may narrow
   * the result cap; it cannot override the stored expression.
   */
  async run(uid: string, id: string, body: unknown): Promise<SavedSearchRunResult> {
    const existing = await this.requireSavedSearch(uid, id);
    await this.requireProject(uid, existing.projectId);
    const limit = this.parseLimit((body as { limit?: unknown } | null)?.limit, this.deps.maxResults);
    const sources = this.resolveSources(parseSources(existing.sources));
    const hits = await this.search(existing.query, sources, limit);
    const updated = await this.deps.savedSearches.update(uid, id, {
      resultCount: hits.length,
      lastRunAt: this.now(),
    });
    await this.event(uid, existing.projectId, "saved_search.run", {
      savedSearchId: id,
      resultCount: hits.length,
      sources,
    });
    return { savedSearch: updated ?? existing, hits, total: hits.length };
  }

  /**
   * Project-scoped multi-source search (GET /academic/projects/:id/literature/search).
   * The project must belong to the caller; save persists the expression as a
   * saved search in the same request.
   */
  async searchProject(uid: string, projectId: string, query: unknown): Promise<LiteratureSearchResult> {
    await this.requireProject(uid, projectId);
    const q = (query ?? {}) as Record<string, unknown>;
    return this.searchInternal(uid, {
      rawQuery: q.q ?? q.query,
      rawSources: q.sources ?? q.source,
      rawLimit: q.limit,
      projectId,
      save: isTruthy(q.save),
      name: q.name,
    });
  }

  /**
   * Project-agnostic multi-source search (POST /academic/literature/search).
   * Without projectId nothing is persisted; with projectId + save=true the
   * expression is stored in that project.
   */
  async searchGlobal(uid: string, body: unknown): Promise<LiteratureSearchResult> {
    const b = (body ?? {}) as Record<string, unknown>;
    const projectId =
      typeof b.projectId === "string" && b.projectId.trim() ? b.projectId.trim() : undefined;
    if (projectId) await this.requireProject(uid, projectId);
    return this.searchInternal(uid, {
      rawQuery: b.q ?? b.query,
      rawSources: b.sources ?? b.source,
      rawLimit: b.limit,
      projectId,
      save: isTruthy(b.save),
      name: b.name,
    });
  }

  /**
   * Export the project library as RIS (Zotero/EndNote compatible) or CSL-JSON
   * (Zotero import). Text is returned for the route to stream as an attachment;
   * this service writes no files.
   */
  async exportLibrary(uid: string, projectId: string, format: unknown): Promise<LibraryExportResult> {
    await this.requireProject(uid, projectId);
    const normalized = typeof format === "string" ? format.trim().toLowerCase() : "";
    if (normalized !== "ris" && normalized !== "csl") {
      throw new SavedSearchError(422, "format 仅支持 ris / csl");
    }
    const entries = (await this.deps.literature.list(uid, projectId))
      .slice()
      .sort((a, b) => a.importedAt - b.importedAt);
    if (normalized === "ris") {
      return {
        format: "ris",
        filename: "library.ris",
        contentType: "application/x-research-info-systems; charset=utf-8",
        text: toRis(entries),
        count: entries.length,
      };
    }
    return {
      format: "csl",
      filename: "library.csl.json",
      contentType: "application/json; charset=utf-8",
      text: toCslJson(entries),
      count: entries.length,
    };
  }

  // ---- internals ----------------------------------------------------------

  /** Shared one-shot search path (project-scoped + global entry points). */
  private async searchInternal(
    uid: string,
    raw: {
      rawQuery: unknown;
      rawSources: unknown;
      rawLimit: unknown;
      projectId?: string;
      save: boolean;
      name: unknown;
    },
  ): Promise<LiteratureSearchResult> {
    const query = requireString(raw.rawQuery, "q", MAX_QUERY);
    const sources = this.resolveSources(parseSources(raw.rawSources));
    const limit = this.parseLimit(raw.rawLimit, this.deps.maxResults);
    let savedSearch: SavedSearch | undefined;
    if (raw.projectId && raw.save) {
      const name = optionalString(raw.name, "name", MAX_NAME) ?? query.slice(0, MAX_NAME);
      savedSearch = await this.deps.savedSearches.create(uid, {
        projectId: raw.projectId,
        name,
        query,
        sources,
      });
      await this.event(uid, raw.projectId, "saved_search.created", {
        savedSearchId: savedSearch.id,
        sources,
      });
    }
    const hits = await this.search(query, sources, limit);
    return { hits, total: hits.length, ...(savedSearch ? { savedSearch } : {}) };
  }

  /** One LiteratureClient call with the error mapping shared by every entry point. */
  private async search(
    query: string,
    sources: LiteratureSource[],
    limit: number,
  ): Promise<LiteratureHit[]> {
    try {
      if (sources.length === 0) return await this.deps.client.search(query, { limit });
      return await this.deps.client.search(query, { limit, sources });
    } catch (err) {
      throw new SavedSearchError(
        502,
        "文献检索失败：" + (err instanceof Error ? err.message : String(err)),
      );
    }
  }

  /** Request/saved sources first, then the configured defaults, then Crossref+OpenAlex. */
  private resolveSources(rawSources: LiteratureSource[] | undefined): LiteratureSource[] {
    if (rawSources && rawSources.length > 0) return [...new Set(rawSources)];
    const configured = [
      ...new Set(
        (this.deps.defaultSources ?? []).filter((source) =>
          (LITERATURE_SOURCES as readonly string[]).includes(source),
        ),
      ),
    ];
    return configured.length > 0 ? configured : ["crossref", "openalex"];
  }

  /** Per-run result cap: request > config > default, clamped to 1..25. */
  private parseLimit(value: unknown, configured: number | undefined): number {
    const fallback = validPositiveInt(configured) ?? DEFAULT_RESULTS;
    const requested = Number(value);
    const limit =
      value !== undefined && value !== null && value !== "" && Number.isFinite(requested)
        ? requested
        : fallback;
    return Math.max(1, Math.min(MAX_RESULTS, Math.trunc(limit)));
  }

  private parseCreate(projectId: string, body: unknown): SavedSearchInput {
    const b = (body ?? {}) as Record<string, unknown>;
    const name = requireString(b.name, "name", MAX_NAME);
    const query = requireString(b.query, "query", MAX_QUERY);
    const sources = parseSources(b.sources);
    const filters = parseFilters(b.filters);
    return {
      projectId,
      name,
      query,
      ...(sources !== undefined ? { sources } : {}),
      ...(filters !== undefined ? { filters } : {}),
    };
  }

  private parsePatch(body: unknown): Partial<Pick<SavedSearch, "name" | "query" | "sources" | "filters">> {
    const b = (body ?? {}) as Record<string, unknown>;
    const patch: Partial<Pick<SavedSearch, "name" | "query" | "sources" | "filters">> = {};
    if (b.name !== undefined) patch.name = requireString(b.name, "name", MAX_NAME);
    if (b.query !== undefined) patch.query = requireString(b.query, "query", MAX_QUERY);
    if (b.sources !== undefined) patch.sources = parseSources(b.sources) ?? [];
    if (b.filters !== undefined) patch.filters = parseFilters(b.filters) ?? {};
    if (Object.keys(patch).length === 0) {
      throw new SavedSearchError(422, "没有可更新的字段（支持 name / query / sources / filters）");
    }
    return patch;
  }

  private async requireSavedSearch(uid: string, id: string): Promise<SavedSearch> {
    const saved = await this.deps.savedSearches.get(uid, requireString(id, "id", 100));
    if (!saved) throw new SavedSearchError(404, "保存的检索式不存在或无权访问");
    return saved;
  }

  private async requireProject(
    uid: string,
    projectId: string,
    allowArchived = false,
  ): Promise<AcademicProject> {
    const id = requireString(projectId, "projectId", 100);
    const project = await this.deps.projects.get(uid, id);
    if (!project) throw new SavedSearchError(404, "项目不存在或无权访问");
    if (!allowArchived && project.archivedAt !== undefined) {
      throw new SavedSearchError(404, "项目已在回收站，请先恢复后再操作");
    }
    return project;
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  /** Best-effort audit append: an event failure must not fail a successful mutation. */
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
        "[SAVED-SEARCH] event append failed type=%s project=%s: %s",
        type,
        projectId,
        err instanceof Error ? err.message : String(err),
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Validation / serialization helpers (pure)
// ---------------------------------------------------------------------------

function validPositiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
}

function isTruthy(value: unknown): boolean {
  return value === true || value === "true" || value === "1" || value === 1;
}

function requireString(value: unknown, field: string, max: number): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new SavedSearchError(422, field + " 不能为空");
  }
  const trimmed = value.trim();
  if (trimmed.length > max) throw new SavedSearchError(422, field + " 过长（上限 " + max + " 字符）");
  return trimmed;
}

function optionalString(value: unknown, field: string, max: number): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") throw new SavedSearchError(422, field + " 必须是字符串");
  const trimmed = value.trim();
  if (trimmed.length > max) throw new SavedSearchError(422, field + " 过长（上限 " + max + " 字符）");
  return trimmed === "" ? undefined : trimmed;
}

/**
 * Source list from JSON (array) or HTTP query (comma-separated string). A
 * present-but-entirely-invalid list is a 422; omitted stays undefined.
 */
export function parseSources(raw: unknown): LiteratureSource[] | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  let values: unknown[];
  if (Array.isArray(raw)) values = raw;
  else if (typeof raw === "string") values = raw.split(",");
  else throw new SavedSearchError(422, "sources 必须是数组或逗号分隔字符串");
  const normalized = normalizeLiteratureSources(values);
  // An explicitly empty list reads as "use the configured defaults"; only a
  // non-empty list whose every value is unknown is a validation error.
  if (normalized.length === 0 && values.length > 0) {
    throw new SavedSearchError(422, "sources 不合法（可选：" + LITERATURE_SOURCES.join(" / ") + "）");
  }
  return normalized.length > 0 ? normalized : undefined;
}

/** Stored filters: a flat string map, bounded so a malformed body cannot bloat a row. */
export function parseFilters(raw: unknown): Record<string, string> | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new SavedSearchError(422, "filters 必须是对象");
  }
  const out: Record<string, string> = {};
  let count = 0;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (count >= MAX_FILTERS) break;
    const name = key.trim();
    if (!name) continue;
    if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") {
      throw new SavedSearchError(422, "filters." + name + " 必须是字符串");
    }
    out[name.slice(0, 80)] = String(value).slice(0, MAX_FILTER_VALUE);
    count += 1;
  }
  return out;
}

/** Map one library entry to a RIS record block (Zotero/EndNote import format). */
function risBlock(entry: AcademicLiteratureEntry): string {
  const lines = ["TY  - JOUR"];
  lines.push("TI  - " + entry.title);
  for (const author of entry.authors) lines.push("AU  - " + author);
  if (entry.year !== undefined) lines.push("PY  - " + entry.year);
  if (entry.venue) lines.push("JO  - " + entry.venue);
  if (entry.doi) lines.push("DO  - " + entry.doi);
  if (entry.url) lines.push("UR  - " + entry.url);
  if (entry.abstract) lines.push("AB  - " + entry.abstract.replace(/\r?\n/g, " "));
  if (entry.tags && entry.tags.length > 0) lines.push("KW  - " + entry.tags.join("; "));
  lines.push("ER  - ");
  return lines.join("\r\n");
}

/** Full RIS document: blank line between records, trailing newline. */
export function toRis(entries: readonly AcademicLiteratureEntry[]): string {
  if (entries.length === 0) return "";
  return entries.map(risBlock).join("\r\n\r\n") + "\r\n";
}

/** Split "San Zhang" / "张三" into a CSL author name object. */
function cslAuthor(name: string): Record<string, string> {
  const trimmed = name.trim();
  const lastSpace = trimmed.lastIndexOf(" ");
  if (lastSpace <= 0) return { family: trimmed };
  return { family: trimmed.slice(lastSpace + 1), given: trimmed.slice(0, lastSpace) };
}

/** CSL-JSON array serialization (Zotero "CSL JSON" import target). */
export function toCslJson(entries: readonly AcademicLiteratureEntry[]): string {
  const items = entries.map((entry) => ({
    id: entry.id,
    "citation-key": entry.citeKey,
    type: "article-journal",
    title: entry.title,
    author: entry.authors.map(cslAuthor),
    ...(entry.year !== undefined ? { issued: { "date-parts": [[entry.year]] } } : {}),
    ...(entry.venue ? { "container-title": entry.venue } : {}),
    ...(entry.doi ? { DOI: entry.doi } : {}),
    ...(entry.url ? { URL: entry.url } : {}),
    ...(entry.abstract ? { abstract: entry.abstract } : {}),
  }));
  return JSON.stringify(items, null, 2) + "\n";
}
