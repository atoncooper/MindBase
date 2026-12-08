/**
 * Literature search client — the outbound network boundary of the academic
 * workspace.
 *
 * Sources are layered by coverage: Crossref (metadata of record, and the only
 * source used for DOI verification) → OpenAlex (broad, permissive fallback) →
 * arXiv (preprints, Atom feed). Each source is a mapping adapter that normalizes
 * its own payload into the same `LiteratureHit` shape, so callers never branch
 * on the source. Tools import ONLY the `LiteratureClient` port — no other file
 * performs literature HTTP calls.
 *
 * Invariants / contract conventions:
 *  - every hit is "unverified" by construction: this layer never assigns a
 *    verification state. A search hit means "the index knows this record", never
 *    "the citation is proven"; only a resolved `lookupDoi` can support the
 *    verified state, and tools/repository own that decision;
 *  - rejections always carry human-readable text (Chinese user-facing wording,
 *    `[LITERATURE]` prefix). The tool layer turns a rejection into guidance text,
 *    so an empty result is returned as an empty array — never as a throw;
 *  - `fetch` + timeout + clock are injectable (`LiteratureClientDeps`) so unit
 *    tests are fully offline and can simulate hangs, network failures and TTL
 *    boundaries;
 *  - results pass through a bounded process-local TTL cache: search entries live
 *    5 minutes (max 100 keys, key = source | normalized query | requested
 *    limit) and DOI lookups 1 hour (max 200 keys, key = normalized DOI); only
 *    successful results are memoized (empty arrays and "unknown DOI" nulls
 *    included), failures never are, and callers always receive fresh copies so
 *    a cached hit cannot be mutated by the tool layer;
 *  - no retries and no internal rate limiting beyond the cache: a cache miss
 *    issues at most one request per source (auto mode may issue two).
 *
 * Endpoints/politeness are injected as `LiteratureEndpoints` (resolved from
 * `config.academic.literature` by `infra/literature.ts`, the only config reader):
 * Crossref and OpenAlex are polite pools — we send a readable User-Agent and,
 * when a contact is configured, a `mailto` query parameter.
 */
import { parseDocument } from "../doc-parser/index.js";
import { createLogger } from "../logger.js";
import {
  MAX_ACADEMIC_LITERATURE_FULL_TEXT_CHARS,
  normalizeDoi,
} from "../repository/academic.js";

const log = createLogger("LITERATURE");

/**
 * Metadata source of a hit.
 *
 * "crossref" is the only source that can back DOI verification; every other
 * source is a discovery index whose records are unverified by construction.
 * PubMed/Europe PMC/Semantic Scholar were added in research P1 (plan/1.0.25
 * item 8) and are mapped onto the same normalized hit shape.
 */
export type LiteratureSource =
  | "crossref"
  | "openalex"
  | "arxiv"
  | "pubmed"
  | "europepmc"
  | "semantic_scholar";

/** All sources the multi-source search can fan out to. */
export const LITERATURE_SOURCES: readonly LiteratureSource[] = [
  "crossref",
  "openalex",
  "arxiv",
  "pubmed",
  "europepmc",
  "semantic_scholar",
] as const;

/** Runtime guard for a source name coming from HTTP/config (unknown values are ignored). */
export function isLiteratureSource(value: unknown): value is LiteratureSource {
  return typeof value === "string" && (LITERATURE_SOURCES as readonly string[]).includes(value);
}

/**
 * Normalized metadata record. Only `source` / `title` / `authors` are always
 * present; every other field is best-effort and omitted (not empty-string) when
 * the upstream payload does not carry it, so consumers must test for absence
 * rather than falsiness.
 */
export interface LiteratureHit {
  source: LiteratureSource;
  title: string;
  authors: string[];
  year?: number;
  /** journal / conference / repository name */
  venue?: string;
  doi?: string;
  url?: string;
  abstract?: string;
  /**
   * Upstream citation count when the source reports one (OpenAlex
   * cited_by_count / Europe PMC citedByCount / Semantic Scholar citationCount /
   * Crossref is-referenced-by-count). Absent means "not reported", never 0.
   */
  citationCount?: number;
}

/** Which edges of the OpenAlex citation graph to fetch for one work. */
export interface LiteratureCitationGraphOptions {
  /** max hits per section (clamped to 1..25, defaults to the configured cap) */
  limit?: number;
  /** edges to fetch; omitted = all three */
  include?: Array<"citedBy" | "references" | "related">;
}

/**
 * Source of an auto-completed abstract. Deliberately a subset of
 * LiteratureSource: arXiv/PubMed are discovery sources, not DOI-addressed
 * abstract authorities, so an enrich attempt never queries them.
 */
export type LiteratureAbstractSource = "crossref" | "openalex" | "europepmc" | "semantic_scholar";

/** Abstract recovered for a DOI by `lookupWorkAbstract` (cleaned JATS/HTML/whitespace). */
export interface LiteratureWorkAbstract {
  /** plain-text abstract (markup stripped, whitespace collapsed) */
  abstract: string;
  /** which layered source supplied it */
  source: LiteratureAbstractSource;
}

/**
 * Which open-access source supplied a full text (plan/1.0.29), in the order the
 * client probes them. Europe PMC serves JATS XML (converted to plain text); every
 * other source serves a PDF.
 */
export type LiteratureFullTextSource =
  | "unpaywall"
  | "openalex"
  | "plos"
  | "semantic_scholar"
  | "europepmc"
  | "arxiv";

/**
 * Open-access full text recovered for a DOI by `lookupWorkFullText`.
 *
 * `text` is plain text (PDF text layer / JATS XML converted), whitespace-cleaned
 * and capped at MAX_ACADEMIC_LITERATURE_FULL_TEXT_CHARS (~200k), which is also
 * the persistence cap of the literature library. `url` is the https resource the
 * text came from (the Europe PMC fullTextXML endpoint for that source).
 */
export interface LiteratureWorkFullText {
  text: string;
  source: LiteratureFullTextSource;
  url: string;
}

/**
 * OpenAlex citation graph of one DOI/work. Each section degrades to an empty
 * array when that edge cannot be fetched (e.g. an unsupported filter); only a
 * failure to resolve the root work rejects.
 */
export interface LiteratureCitationGraph {
  /** the work the graph was resolved from (normalized DOI when the input was a DOI) */
  doi?: string;
  /** OpenAlex work id ("W...") the graph belongs to, when resolved */
  workId?: string;
  citedBy: LiteratureHit[];
  references: LiteratureHit[];
  related: LiteratureHit[];
}

/**
 * Search tuning. An omitted `source` means "auto"; an omitted `limit` falls back
 * to `LiteratureEndpoints.maxResults` (clamped to 1..25 by the client).
 *
 * `sources` turns on the multi-source fan-out (research P1 item 8): every listed
 * source is queried, hits are merged/deduplicated and a failing source is
 * dropped as long as at least one source answers. `sources` wins over
 * `source` when non-empty.
 */
export interface LiteratureSearchOptions {
  limit?: number;
  /** auto = Crossref first, OpenAlex fallback; explicit = that source only */
  source?: "auto" | LiteratureSource;
  /** multi-source fan-out (merged + deduplicated); empty/omitted = single-source mode */
  sources?: LiteratureSource[];
}

/**
 * Port consumed by the academic tools. The composition root builds one instance
 * and every tool invocation shares it; the implementation may keep the bounded
 * process-local result cache documented in the module docblock, so two calls
 * asking the same thing can legitimately share one upstream request. Callers
 * must treat returned hits as read-only snapshots (cached results are copied).
 */
export interface LiteratureClient {
  /**
   * Search the selected source(s) and map the payload to hits. Resolves with a
   * possibly empty array; rejects with readable text on transport/payload
   * failure (see the module docblock). A blank query rejects before any I/O.
   */
  search(query: string, options?: LiteratureSearchOptions): Promise<LiteratureHit[]>;
  /**
   * DOI → metadata verified against Crossref; `source` on the result is always
   * "crossref". Returns null when the DOI is malformed (no request is sent) or
   * unknown to Crossref (HTTP 404); any other failure rejects.
   */
  lookupDoi(doi: string): Promise<LiteratureHit | null>;
  /**
   * DOI → abstract, layered Crossref → OpenAlex → Europe PMC → Semantic
   * Scholar (plan/1.0.28). Optional so existing test doubles implementing only
   * search/lookupDoi stay valid; callers must guard for absence.
   *
   * Contract: best-effort enrichment, never a network rejection — a malformed
   * DOI answers null without a request, a failing source is skipped and the next
   * one is tried, and null means "no source had an abstract" (not "lookup
   * broken"). The returned text is plain (JATS/HTML tags stripped, entities
   * decoded, whitespace collapsed) and non-empty.
   */
  lookupWorkAbstract?(doi: string): Promise<LiteratureWorkAbstract | null>;
  /**
   * DOI → open-access full text (plan/1.0.29), layered Unpaywall → OpenAlex →
   * Semantic Scholar → Europe PMC (OA fullTextXML) → arXiv (PDF). Optional so
   * existing test doubles implementing only search/lookupDoi stay valid; callers
   * must guard for absence.
   *
   * Contract: best-effort enrichment, never a network rejection — a malformed DOI
   * answers null without a request, a failing source is skipped and the next one
   * is tried, and null means "no open-access full text was obtained" (not "lookup
   * broken"). Unpaywall is skipped entirely when no polite-pool contact email is
   * configured (its API requires one). Downloads must be https, are capped at
   * 20MB and 12s per source with a 40s whole-lookup budget (APISIX's academic
   * route read timeout is ~60s), and only direct PDF/XML resources are read
   * (never a publisher HTML landing page). The returned text is plain, cleaned
   * and capped at ~200k chars.
   */
  lookupWorkFullText?(doi: string): Promise<LiteratureWorkFullText | null>;
  /**
   * OpenAlex citation graph (cited-by / references / related) of one DOI.
   * Optional so existing test doubles implementing only search/lookupDoi stay
   * valid; callers must guard for absence. A blank/invalid DOI rejects.
   */
  citationGraph?(doi: string, options?: LiteratureCitationGraphOptions): Promise<LiteratureCitationGraph>;
}

/**
 * Deployment settings of the literature sources: endpoints, polite-pool contact,
 * per-query result cap and the per-request deadline.
 *
 * Resolved from `config.academic.literature` by `infra/literature.ts` and
 * injected — this module never reads config, so every deployment shape is a
 * constructor argument (and unit tests stay offline).
 */
export interface LiteratureEndpoints {
  /** Crossref REST base URL — metadata of record + the only DOI-verification authority */
  crossrefBaseUrl: string;
  /** OpenAlex REST base URL — broad fallback + citation graph */
  openalexBaseUrl: string;
  /** arXiv Atom API base URL — preprints only */
  arxivBaseUrl: string;
  /** PubMed E-utilities base URL (esearch/efetch) */
  pubmedBaseUrl: string;
  /** Europe PMC REST base URL */
  europePmcBaseUrl: string;
  /** Semantic Scholar Graph API base URL */
  semanticScholarBaseUrl: string;
  /** Optional Semantic Scholar key (empty = anonymous pool) */
  semanticScholarApiKey: string;
  /** polite-pool contact (Crossref/OpenAlex/PubMed); empty = no contact param */
  mailto: string;
  /** per-query result cap (clamped to 1..25 by the client) */
  maxResults: number;
  /** per-request deadline (ms); the deps `timeoutMs` seam overrides it for tests */
  timeoutMs: number;
}

/** Test seams; production wiring calls `createLiteratureClient()` from infra/literature.ts. */
export interface LiteratureClientDeps {
  /** injectable for tests; defaults to global fetch */
  fetchImpl?: typeof fetch;
  /** overrides LiteratureEndpoints.timeoutMs (positive finite numbers only) */
  timeoutMs?: number;
  /** clock injection for TTL tests; defaults to Date.now */
  now?: () => number;
  /** overrides the 12s per-source open-access full-text download deadline (tests only) */
  fullTextTimeoutMs?: number;
  /** overrides the 40s whole-lookup full-text budget (tests only) */
  fullTextTotalBudgetMs?: number;
  /** overrides the 20MB open-access full-text download cap (tests only) */
  fullTextMaxBytes?: number;
  /** PDF text extraction seam for tests; default = doc-parser parseDocument("paper.pdf") */
  parsePdf?: (buffer: Buffer) => Promise<string>;
}

/**
 * Build the live client against explicit endpoint settings.
 *
 * Called by `infra/literature.ts` with the config-derived endpoints; tests call
 * it directly with fixtures. The result is wrapped in the process-local TTL
 * cache described in the module docblock, so repeated identical calls within the
 * window never reach the network.
 *
 * The deps exist purely for tests: they let a unit test record request URLs and
 * replay fixtures offline, simulate a hanging transport, or drive the cache
 * clock. An invalid timeout injection (non-number, non-finite, <= 0) is ignored
 * in favour of the configured timeout, so a bad test knob can never disable the
 * deadline.
 */
export function createLiteratureClientWithEndpoints(
  endpoints: LiteratureEndpoints,
  deps: LiteratureClientDeps = {},
): LiteratureClient {
  const configured = endpoints.timeoutMs;
  const timeoutMs =
    typeof deps.timeoutMs === "number" && Number.isFinite(deps.timeoutMs) && deps.timeoutMs > 0
      ? deps.timeoutMs
      : configured;
  // Same "invalid test knob is ignored" rule for the full-text budgets, so a bad
  // injection can never disable the deadline or the 20MB guard.
  const fullTextTimeoutMs =
    typeof deps.fullTextTimeoutMs === "number" &&
    Number.isFinite(deps.fullTextTimeoutMs) &&
    deps.fullTextTimeoutMs > 0
      ? deps.fullTextTimeoutMs
      : FULL_TEXT_TIMEOUT_MS;
  const fullTextTotalBudgetMs =
    typeof deps.fullTextTotalBudgetMs === "number" &&
    Number.isFinite(deps.fullTextTotalBudgetMs) &&
    deps.fullTextTotalBudgetMs > 0
      ? deps.fullTextTotalBudgetMs
      : FULL_TEXT_TOTAL_BUDGET_MS;
  const fullTextMaxBytes =
    typeof deps.fullTextMaxBytes === "number" &&
    Number.isFinite(deps.fullTextMaxBytes) &&
    deps.fullTextMaxBytes > 0
      ? Math.trunc(deps.fullTextMaxBytes)
      : FULL_TEXT_MAX_BYTES;
  const parsePdf =
    deps.parsePdf ?? (async (buffer: Buffer) => (await parseDocument("paper.pdf", buffer)).text);
  const inner = new HttpLiteratureClient(deps.fetchImpl ?? fetch, timeoutMs, endpoints, {
    fullTextTimeoutMs,
    fullTextTotalBudgetMs,
    fullTextMaxBytes,
    parsePdf,
  });
  return new CachingLiteratureClient(inner, deps.now ?? Date.now);
}

// ---------------------------------------------------------------------------
// Small pure helpers (shape guards + text cleanup)
// ---------------------------------------------------------------------------

// Upstream payloads are untrusted: fields are missing, null, or typed differently
// across records and API versions, so every access goes through a narrowing
// helper instead of a cast. The helpers are total (they never throw) — a
// malformed record must degrade into a dropped field, never a failed search.

type JsonObject = Record<string, unknown>;

/** Hard clamp for one search: protects upstream quotas and the LLM context budget. */
const MIN_RESULTS = 1;
const MAX_RESULTS = 25;
/** Only used when the configured cap is itself invalid (YAML/env are not type-checked). */
const FALLBACK_RESULTS = 10;
/** Project homepage embedded in the polite-pool User-Agent. */
const SITE_URL = "https://mindbase.app";
/**
 * Per-source open-access full-text deadline (plan/1.0.29). Kept at 12s (well
 * inside the 10-15s target) so no single source can consume the whole budget.
 */
const FULL_TEXT_TIMEOUT_MS = 12_000;
/**
 * Whole-lookup deadline across every layered source (plan/1.0.29). APISIX's
 * academic route read timeout is ~60s, so the full-text lookup must answer within
 * this budget even if several sources hang; sources not reached are skipped.
 */
const FULL_TEXT_TOTAL_BUDGET_MS = 40_000;
/** Open-access full-text download cap per source (plan/1.0.29: 20MB). */
const FULL_TEXT_MAX_BYTES = 20 * 1024 * 1024;
/** Unpaywall REST base — its API requires the polite-pool contact email. */
const UNPAYWALL_BASE_URL = "https://api.unpaywall.org";
/** arXiv PDF host (the Atom API host is configurable; downloads live on arxiv.org). */
const ARXIV_PDF_BASE_URL = "https://arxiv.org/pdf/";
/** Sentinel of the whole-lookup budget race; the caller answers null immediately. */
const FULL_TEXT_BUDGET_EXCEEDED = Symbol("full-text-budget-exceeded");
/** Crossref fields requested by `select` (order matters only for URL assertions). */
const CROSSREF_SELECT = "DOI,title,author,issued,container-title,URL,abstract,is-referenced-by-count";

/** Narrow to a plain JSON object; arrays and null are rejected because both show up in payloads. */
function asObject(value: unknown): JsonObject | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as JsonObject) : null;
}

/** Array view of an optional field (absent/null/wrong type all read as empty, so callers never guard twice). */
function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/** String view; non-strings read as empty so downstream `.trim()` chains stay total. */
function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** Finite-number view; NaN/Infinity and numeric strings are treated as absent. */
function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** 2024 / "2024" / "2024-01-02" → 2024 (anything else → undefined); year is optional metadata, never guessed. */
function asYear(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === "string") {
    const match = /^(\d{4})/.exec(value.trim());
    if (match?.[1]) return Number.parseInt(match[1], 10);
  }
  return undefined;
}

/** Crossref titles/venues are arrays; take the first non-empty string (single values still encode as one-element arrays). */
function firstString(value: unknown): string {
  for (const item of asArray(value)) {
    const text = asString(item).trim();
    if (text) return text;
  }
  return "";
}

/**
 * Decode the XML/HTML entities that show up in Crossref JATS + Atom payloads
 * (named entities plus decimal/hex character references). Unknown entities are
 * left verbatim so a malformed payload stays visible instead of being mangled.
 */
function decodeEntities(raw: string): string {
  const named: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
  return raw.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (match, body: string) => {
    if (body.startsWith("#")) {
      const hex = body[1]?.toLowerCase() === "x";
      const code = hex ? Number.parseInt(body.slice(2), 16) : Number.parseInt(body.slice(1), 10);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    return named[body.toLowerCase()] ?? match;
  });
}

/** Collapse newlines/indentation (Crossref + arXiv love pretty-printing); whitespace-normalized text is also what later title matching expects. */
function cleanInlineText(raw: string): string {
  return decodeEntities(raw).replace(/\s+/g, " ").trim();
}

/** Crossref abstracts are JATS: strip tags FIRST, then decode — decoding first could turn text content into markup that would then be stripped. */
function stripMarkup(raw: string): string {
  return cleanInlineText(raw.replace(/<[^>]*>/g, " "));
}

/**
 * OpenAlex stores abstracts as an inverted index (word -> positions) to save
 * space; rebuilding the text means sorting every (position, word) pair and
 * joining in order. Malformed entries (non-numeric positions, non-array value)
 * are dropped rather than throwing, and the result goes through stripMarkup so
 * the caller sees the same cleaned text shape as every other source.
 */
function abstractFromInvertedIndex(value: unknown): string {
  const index = asObject(value);
  if (!index) return "";
  const positioned: Array<{ position: number; word: string }> = [];
  for (const [word, rawPositions] of Object.entries(index)) {
    if (!word) continue;
    for (const rawPosition of asArray(rawPositions)) {
      const position = asNumber(rawPosition);
      if (position !== undefined) positioned.push({ position, word });
    }
  }
  if (positioned.length === 0) return "";
  positioned.sort((left, right) => left.position - right.position);
  return stripMarkup(positioned.map((entry) => entry.word).join(" "));
}

/** Normalizes any thrown value into error text (non-Error values are stringified); never throws itself. */
function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Config values may be padded or end with "/" — normalize so URL joins never produce "//". */
function trimBaseUrl(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

/**
 * Polite-pool User-Agent (`MindBase/1.0 (+<site>)`). The `mailto` suffix is only
 * appended when a contact is configured: Crossref/OpenAlex serve identifiable
 * clients better, but sending an empty `mailto:` would look broken.
 */
function buildUserAgent(mailto: string): string {
  const contact = mailto.trim();
  return contact ? `MindBase/1.0 (+${SITE_URL}; mailto:${contact})` : `MindBase/1.0 (+${SITE_URL})`;
}

/**
 * Requested result count, clamped to 1..25:
 * omitted/invalid request → configured cap; invalid configured cap (<= 0, NaN)
 * → FALLBACK_RESULTS; fractional values are truncated (7.9 → 7).
 */
function resolveLimit(limit: number | undefined, maxResults: number | undefined): number {
  const configured = asNumber(maxResults) ?? FALLBACK_RESULTS;
  const requested = asNumber(limit) ?? configured;
  return Math.min(MAX_RESULTS, Math.max(MIN_RESULTS, Math.trunc(requested)));
}

/** True when the value is an absolute https URL (full text is only fetched over TLS). */
function isHttpsUrl(value: string): boolean {
  const trimmed = value.trim();
  if (!/^https:\/\//i.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:" && parsed.hostname !== "";
  } catch {
    return false;
  }
}

/**
 * True when a URL points straight at a PDF resource. Used for landing-page-style
 * OA links (Unpaywall `url`, OpenAlex `open_access.oa_url`): those are only
 * fetched when they look like a PDF, so a publisher HTML page is never scraped.
 */
function looksLikePdfUrl(value: string): boolean {
  if (!isHttpsUrl(value)) return false;
  try {
    const parsed = new URL(value.trim());
    const path = parsed.pathname.toLowerCase();
    return (
      path.endsWith(".pdf") ||
      /\/pdf(\/|$)/.test(path) ||
      /(?:^|&)(?:format|type|download)=pdf(?:&|$)/.test(parsed.search.toLowerCase())
    );
  } catch {
    return false;
  }
}

/** arXiv Atom `<id>` ("http://arxiv.org/abs/2401.12345v2") → PDF path segment ("2401.12345v2"). */
function arxivIdFromAbsUrl(value: string): string {
  const match = /arxiv\.org\/abs\/(.+)$/i.exec(value.trim());
  return match?.[1]?.replace(/[?#].*$/, "") ?? "";
}

/** Title comparison key for arXiv position (case/punctuation/whitespace insensitive). */
function normalizeArxivTitle(value: string): string {
  return value
    .toLowerCase()
    .normalize("NFKC")
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, " ")
    .trim();
}

/** Normalizes extracted full text: line endings, blank runs and spaces around line breaks. */
function cleanFullText(raw: string): string {
  return raw
    .replace(/\r\n?/g, "\n")
    .replace(/\u0000/g, "")
    .replace(/[^\S\n]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Caps extracted text at the library persistence limit (~200k chars). */
function clipFullText(text: string): string {
  return text.length <= MAX_ACADEMIC_LITERATURE_FULL_TEXT_CHARS
    ? text
    : text.slice(0, MAX_ACADEMIC_LITERATURE_FULL_TEXT_CHARS);
}

/**
 * Europe PMC fullTextXML → plain text. Element boundaries become newlines before
 * tags are stripped so headings/paragraphs stay separated; then the shared entity
 * decoding + whitespace cleanup runs.
 */
function xmlFullTextToPlainText(xml: string): string {
  const withBreaks = xml
    .replace(/<\?xml[\s\S]*?\?>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(
      /<\/(p|title|sec|abstract|fig|caption|table-wrap|list-item|article-title|journal-title|label|aff)>/gi,
      "\n",
    )
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]*>/g, " ");
  return cleanFullText(decodeEntities(withBreaks));
}

// ---------------------------------------------------------------------------
// Source mappers (raw API payload → LiteratureHit)
// ---------------------------------------------------------------------------

/**
 * Crossref work item → hit.
 *
 * Payload quirks handled here: `title` / `container-title` are arrays, `issued` is
 * { "date-parts": [[year, month?, day?]] }, `abstract` is JATS XML, and authors
 * come either as { given, family } pairs or as a single `name` (organizations).
 *
 * Returns null when the record carries no usable title: title is the only field
 * treated as mandatory (it is also the dedupe fallback) and a titleless record
 * can never be shown to the LLM. DOI keeps the upstream casing — normalization
 * is the repository's job, so this layer must not silently rewrite identity.
 */
function mapCrossrefItem(raw: unknown): LiteratureHit | null {
  const item = asObject(raw);
  if (!item) return null;
  const title = stripMarkup(firstString(item.title));
  if (!title) return null;
  const authors = asArray(item.author)
    .map((author) => {
      const record = asObject(author);
      if (!record) return "";
      const name = [asString(record.given).trim(), asString(record.family).trim()].filter(Boolean).join(" ");
      return name || asString(record.name).trim();
    })
    .filter((name) => name.length > 0);
  const issued = asObject(item.issued);
  const dateParts = asArray(issued?.["date-parts"]);
  const year = asYear(asArray(dateParts[0])[0]);
  const venue = stripMarkup(firstString(item["container-title"]));
  const doi = asString(item.DOI).trim();
  const url = asString(item.URL).trim();
  const abstract = stripMarkup(asString(item.abstract));
  const citationCount = asNumber(item["is-referenced-by-count"]);
  return {
    source: "crossref",
    title,
    authors,
    year,
    venue: venue || undefined,
    doi: doi || undefined,
    url: url || undefined,
    abstract: abstract || undefined,
    ...(citationCount !== undefined ? { citationCount } : {}),
  };
}

/**
 * OpenAlex work item → hit.
 *
 * `doi` arrives as a resolver URL ("https://doi.org/10.x/y"), so the prefix is
 * stripped to keep the same bare-DOI shape as Crossref (otherwise the two sources
 * would produce different dedupe identities for the same paper).
 * `abstract_inverted_index` is deliberately ignored: reconstructing it is lossy
 * and costly, and "no abstract" is a valid state for a search hit.
 * Returns null when no title is present (same rule as Crossref).
 */
function mapOpenAlexItem(raw: unknown): LiteratureHit | null {
  const item = asObject(raw);
  if (!item) return null;
  const title = cleanInlineText(asString(item.title));
  if (!title) return null;
  const authors = asArray(item.authorships)
    .map((authorship) => asString(asObject(asObject(authorship)?.author)?.display_name).trim())
    .filter((name) => name.length > 0);
  const year = asYear(item.publication_year);
  const venue = asString(asObject(asObject(item.primary_location)?.source)?.display_name).trim();
  const doi = asString(item.doi)
    .trim()
    .replace(/^https?:\/\/(dx\.)?doi\.org\//i, "");
  const url = asString(item.id).trim();
  const citationCount = asNumber(item.cited_by_count);
  return {
    source: "openalex",
    title,
    authors,
    year,
    venue: venue || undefined,
    doi: doi || undefined,
    url: url || undefined,
    ...(citationCount !== undefined ? { citationCount } : {}),
  };
}

/** First `<tag ...>…</tag>` text content inside an Atom entry (non-greedy; "" when absent). */
function xmlTag(body: string, tag: string): string {
  return new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`, "i").exec(body)?.[1] ?? "";
}

/**
 * arXiv Atom feed → hits.
 *
 * Regex parsing (rather than an XML parser) keeps this dependency-free and lets
 * the unit tests feed a fixture string. Only `<entry>` elements are read — feed
 * metadata is ignored — and `venue` is fixed to "arXiv" because the feed carries
 * no journal name. An entry without a title is skipped; an unparsable feed
 * yields [] rather than throwing (the HTTP layer already validated the status).
 */
function parseArxivFeed(xml: string): LiteratureHit[] {
  const hits: LiteratureHit[] = [];
  for (const entry of xml.matchAll(/<entry\b[^>]*>([\s\S]*?)<\/entry>/gi)) {
    const body = entry[1] ?? "";
    const title = cleanInlineText(xmlTag(body, "title"));
    if (!title) continue;
    const authors = [...body.matchAll(/<name\b[^>]*>([\s\S]*?)<\/name>/gi)]
      .map((match) => cleanInlineText(match[1] ?? ""))
      .filter((name) => name.length > 0);
    const year = asYear(xmlTag(body, "published"));
    const url = cleanInlineText(xmlTag(body, "id"));
    const abstract = cleanInlineText(xmlTag(body, "summary"));
    const doi = cleanInlineText(xmlTag(body, "arxiv:doi"));
    hits.push({
      source: "arxiv",
      title,
      authors,
      year,
      venue: "arXiv",
      url: url || undefined,
      abstract: abstract || undefined,
      doi: doi || undefined,
    });
  }
  return hits;
}

// ---------------------------------------------------------------------------
// Additional source mappers + multi-source merge (research P1 item 8)
// ---------------------------------------------------------------------------

/**
 * Normalize a caller/config supplied source list: known names only, first
 * occurrence wins, order preserved (order is the merge priority). Unknown
 * spellings are dropped instead of failing the search — the HTTP layer accepts a
 * comma list typed by the UI.
 */
export function normalizeLiteratureSources(raw: unknown): LiteratureSource[] {
  const out: LiteratureSource[] = [];
  const seen = new Set<string>();
  for (const item of Array.isArray(raw) ? raw : []) {
    const value = asString(item).trim().toLowerCase().replace(/-/g, "_");
    if (!isLiteratureSource(value) || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

/** All inner texts of a repeated XML tag (non-greedy, same regex philosophy as the arXiv parser). */
function xmlTagValues(body: string, tag: string): string[] {
  const out: string[] = [];
  for (const match of body.matchAll(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`, "gi"))) {
    out.push(match[1] ?? "");
  }
  return out;
}

/**
 * PubMed EFetch XML → hits.
 *
 * Records are read from `<PubmedArticle>` blocks only. PubMed quotes JATS-ish
 * inline markup in titles/abstracts, so every text field goes through
 * stripMarkup; the DOI can live in `<ELocationID EIdType="doi">` or
 * `<ArticleId IdType="doi">`, and the year in `<PubDate><Year>` or a free-form
 * `<MedlineDate>`. A record without a title is skipped.
 */
function parsePubMedXml(xml: string): LiteratureHit[] {
  const hits: LiteratureHit[] = [];
  for (const entry of xml.matchAll(/<PubmedArticle\b[^>]*>([\s\S]*?)<\/PubmedArticle>/gi)) {
    const body = entry[1] ?? "";
    const title = stripMarkup(xmlTag(body, "ArticleTitle"));
    if (!title) continue;
    const authors = xmlTagValues(body, "Author")
      .map((author) => {
        const last = stripMarkup(xmlTag(author, "LastName"));
        const fore = stripMarkup(xmlTag(author, "ForeName"));
        const collective = stripMarkup(xmlTag(author, "CollectiveName"));
        return [fore, last].filter(Boolean).join(" ") || collective;
      })
      .filter((name) => name.length > 0);
    const journal = xmlTag(body, "Journal");
    const venue = stripMarkup(xmlTag(journal, "Title")) || stripMarkup(xmlTag(journal, "ISOAbbreviation"));
    const pubDate = xmlTag(body, "PubDate");
    const year =
      asYear(xmlTag(pubDate, "Year")) ??
      asYear(xmlTag(pubDate, "MedlineDate")) ??
      asYear(xmlTag(body, "DateCompleted"));
    let doi = "";
    const elocation = /<ELocationID\b[^>]*EIdType="doi"[^>]*>([\s\S]*?)<\/ELocationID>/i.exec(body);
    if (elocation?.[1]) doi = cleanInlineText(elocation[1]);
    if (!doi) {
      const articleId = /<ArticleId\b[^>]*IdType="doi"[^>]*>([\s\S]*?)<\/ArticleId>/i.exec(body);
      if (articleId?.[1]) doi = cleanInlineText(articleId[1]);
    }
    const abstract = xmlTagValues(body, "AbstractText")
      .map((part) => stripMarkup(part))
      .filter(Boolean)
      .join(" ")
      .trim();
    const pmid = cleanInlineText(xmlTag(body, "PMID"));
    hits.push({
      source: "pubmed",
      title,
      authors,
      ...(year !== undefined ? { year } : {}),
      ...(venue ? { venue } : {}),
      ...(doi ? { doi } : {}),
      ...(pmid && /^\d+$/.test(pmid) ? { url: "https://pubmed.ncbi.nlm.nih.gov/" + pmid + "/" } : {}),
      ...(abstract ? { abstract } : {}),
    });
  }
  return hits;
}

/** Europe PMC search result item → hit (title/abstract strip JATS-ish markup). */
function mapEuropePmcItem(raw: unknown): LiteratureHit | null {
  const item = asObject(raw);
  if (!item) return null;
  const title = stripMarkup(asString(item.title));
  if (!title) return null;
  const authors = asString(item.authorString)
    .split(/[,;]\s*/)
    .map((name) => name.trim())
    .filter((name) => name.length > 0);
  const year = asYear(item.pubYear);
  const venue = cleanInlineText(asString(item.journalTitle));
  const doi = asString(item.doi)
    .trim()
    .replace(/^https?:\/\/(dx\.)?doi\.org\//i, "");
  const source = asString(item.source).trim();
  const id = asString(item.id).trim();
  const url = source && id ? "https://europepmc.org/article/" + source + "/" + id : "";
  const abstract = stripMarkup(asString(item.abstractText));
  const citationCount = asNumber(item.citedByCount);
  return {
    source: "europepmc",
    title,
    authors,
    ...(year !== undefined ? { year } : {}),
    ...(venue ? { venue } : {}),
    ...(doi ? { doi } : {}),
    ...(url ? { url } : {}),
    ...(abstract ? { abstract } : {}),
    ...(citationCount !== undefined ? { citationCount } : {}),
  };
}

/** Semantic Scholar Graph API paper → hit (DOI nested in externalIds). */
function mapSemanticScholarPaper(raw: unknown): LiteratureHit | null {
  const item = asObject(raw);
  if (!item) return null;
  const title = cleanInlineText(asString(item.title));
  if (!title) return null;
  const authors = asArray(item.authors)
    .map((author) => cleanInlineText(asString(asObject(author)?.name)))
    .filter((name) => name.length > 0);
  const year = asYear(item.year);
  const venue = cleanInlineText(asString(item.venue));
  const externalIds = asObject(item.externalIds);
  const doi = asString(externalIds?.DOI).trim();
  const paperId = asString(item.paperId).trim();
  const url =
    asString(item.url).trim() || (paperId ? "https://www.semanticscholar.org/paper/" + paperId : "");
  const abstract = cleanInlineText(asString(item.abstract));
  const citationCount = asNumber(item.citationCount);
  return {
    source: "semantic_scholar",
    title,
    authors,
    ...(year !== undefined ? { year } : {}),
    ...(venue ? { venue } : {}),
    ...(doi ? { doi } : {}),
    ...(url ? { url } : {}),
    ...(abstract ? { abstract } : {}),
    ...(citationCount !== undefined ? { citationCount } : {}),
  };
}

/** Merge identity of a hit: normalized DOI first, else normalized title + year (library dedupe rule). */
function hitMergeKey(hit: LiteratureHit): string {
  const doi = normalizeDoi(hit.doi);
  if (doi) return "doi:" + doi;
  return "title:" + hit.title.trim().toLowerCase().replace(/\s+/g, " ") + "|year:" + (hit.year ?? "");
}

/**
 * Merge hits of several sources into at most `limit` records.
 *
 * Request order is the merge priority: the first source that reported a work
 * owns its `source` field. Missing metadata is filled from later sources and
 * the highest citation count wins. Returns fresh objects so a caller can never
 * mutate a cached snapshot.
 */
export function dedupeLiteratureHits(hits: readonly LiteratureHit[], limit: number): LiteratureHit[] {
  const merged = new Map<string, LiteratureHit>();
  for (const hit of hits) {
    const key = hitMergeKey(hit);
    const existing = merged.get(key);
    if (!existing) {
      merged.set(key, { ...hit, authors: [...hit.authors] });
      continue;
    }
    if (!existing.venue && hit.venue) existing.venue = hit.venue;
    if (!existing.doi && hit.doi) existing.doi = hit.doi;
    if (!existing.url && hit.url) existing.url = hit.url;
    if (!existing.abstract && hit.abstract) existing.abstract = hit.abstract;
    if (existing.year === undefined && hit.year !== undefined) existing.year = hit.year;
    if (hit.citationCount !== undefined) {
      existing.citationCount = Math.max(existing.citationCount ?? 0, hit.citationCount);
    }
  }
  return [...merged.values()].slice(0, Math.max(1, limit));
}

// ---------------------------------------------------------------------------
// HTTP implementation
// ---------------------------------------------------------------------------

/** One downloaded full-text candidate: cleaned plain text plus its https source URL. */
interface FullTextCandidate {
  url: string;
  text: string;
}

/** Resolved full-text budgets + the PDF extraction seam handed to the HTTP client. */
interface HttpFullTextOptions {
  /** per-source download deadline (ms) */
  fullTextTimeoutMs: number;
  /** whole-lookup deadline across all sources (ms) */
  fullTextTotalBudgetMs: number;
  fullTextMaxBytes: number;
  parsePdf: (buffer: Buffer) => Promise<string>;
}

/**
 * Live implementation of the port, on top of `fetch` + `AbortController`.
 *
 * Holds only the injected transport, the fixed deadline and the endpoint
 * settings, so one instance can be shared by every tool invocation. Nothing is
 * read from config here: `infra/literature.ts` resolves the endpoints once.
 */
/** Extract the citation_pdf_url meta tag from an HTML landing page (absolute https URL only). */
function extractCitationPdfUrl(html: string, baseUrl: string): string | null {
  const lower = html.toLowerCase();
  const index = lower.indexOf("citation_pdf_url");
  if (index < 0) return null;
  const start = lower.lastIndexOf("<meta", index);
  const end = lower.indexOf(">", index);
  if (start < 0 || end < 0) return null;
  const tag = html.slice(start, end + 1);
  const match = /content=["']([^"']+)["']/i.exec(tag);
  if (!match) return null;
  try {
    const resolved = new URL(match[1], baseUrl);
    return resolved.protocol === "https:" ? resolved.toString() : null;
  } catch {
    return null;
  }
}

class HttpLiteratureClient implements LiteratureClient {
  constructor(
    private readonly fetchImpl: typeof fetch,
    private readonly timeoutMs: number,
    private readonly endpoints: LiteratureEndpoints,
    /** Open-access full-text budgets + PDF extraction seam (plan/1.0.29). */
    private readonly fullText: HttpFullTextOptions,
  ) {}

  /**
   * Search entry point.
   *
   * - a blank (whitespace-only) query rejects before any I/O;
   * - `limit` is clamped by resolveLimit; omitted `source` means "auto";
   * - an explicit source issues exactly one request and never falls back: a
   *   zero-hit result is a valid answer, only transport failure rejects;
   * - auto = Crossref first; an error OR zero mapped hits falls back to OpenAlex.
   *   Only when the fallback also throws do we reject, and the message carries
   *   both reasons so the tool layer can show why both sources failed.
   */
  async search(query: string, options: LiteratureSearchOptions = {}): Promise<LiteratureHit[]> {
    const keywords = query.trim();
    if (!keywords) throw new Error("[LITERATURE] 检索关键词不能为空");
    const limit = resolveLimit(options.limit, this.endpoints.maxResults);
    // Multi-source fan-out (research P1 item 8) wins over the single-source knob.
    const requestedSources = normalizeLiteratureSources(options.sources);
    if (requestedSources.length > 0) return this.searchSources(keywords, requestedSources, limit);
    const source = options.source ?? "auto";

    if (source === "crossref") return this.searchCrossref(keywords, limit);
    if (source === "openalex") return this.searchOpenAlex(keywords, limit);
    if (source === "arxiv") return this.searchArxiv(keywords, limit);
    if (source === "pubmed") return this.searchPubMed(keywords, limit);
    if (source === "europepmc") return this.searchEuropePmc(keywords, limit);
    if (source === "semantic_scholar") return this.searchSemanticScholar(keywords, limit);

    // auto: Crossref first; an error or zero hits falls back to OpenAlex.
    // Only when neither source yields a usable response do we throw (with both reasons).
    let crossrefReason = "未知原因";
    try {
      const hits = await this.searchCrossref(keywords, limit);
      if (hits.length > 0) return hits;
      crossrefReason = "返回 0 条结果";
    } catch (err) {
      crossrefReason = errorMessage(err);
    }
    try {
      return await this.searchOpenAlex(keywords, limit);
    } catch (err) {
      throw new Error(
        `[LITERATURE] Crossref 与 OpenAlex 检索均失败：Crossref: ${crossrefReason}；OpenAlex: ${errorMessage(err)}`,
      );
    }
  }

  /**
   * Resolve a DOI against Crossref and map the work record to a hit.
   *
   * Only Crossref can prove a DOI: a hit from any other source must not be
   * reported as verified. Blank/malformed DOI → null WITHOUT a request; HTTP 404
   * → null ("unknown to Crossref", not an error); every other failure (non-2xx,
   * unparsable JSON, missing `message`) rejects, so an upstream outage can never
   * be mistaken for "this DOI does not exist".
   */
  async lookupDoi(doi: string): Promise<LiteratureHit | null> {
    const normalized = normalizeDoi(doi);
    if (!normalized) return null;
    const url = `${trimBaseUrl(this.endpoints.crossrefBaseUrl)}/works/${encodeURIComponent(normalized)}`;
    const res = await this.requestText(url, "application/json", "Crossref");
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`[LITERATURE] DOI 核验失败（Crossref HTTP ${res.status}）：${doi}`);
    const message = asObject(asObject(this.parseJson(res.text))?.message);
    if (!message) throw new Error(`[LITERATURE] Crossref DOI 响应缺少 message：${doi}`);
    return mapCrossrefItem(message);
  }

  // ---------- abstract enrichment (plan/1.0.28) ----------

  /**
   * Layered DOI -> abstract lookup used by the literature-summary auto-complete
   * path (Crossref first = metadata of record, then the broader indexes).
   *
   * A source that has no abstract OR fails is skipped, and the whole lookup
   * answers null instead of rejecting: enrichment is best-effort and a network
   * outage must never turn into a failed summary. Malformed/blank DOI → null
   * without any request.
   */
  async lookupWorkAbstract(doi: string): Promise<LiteratureWorkAbstract | null> {
    const normalized = normalizeDoi(doi);
    if (!normalized) return null;
    const attempts: ReadonlyArray<readonly [LiteratureAbstractSource, () => Promise<string>]> = [
      ["crossref", () => this.crossrefAbstract(normalized)],
      ["openalex", () => this.openAlexAbstract(normalized)],
      ["europepmc", () => this.europePmcAbstract(normalized)],
      ["semantic_scholar", () => this.semanticScholarAbstract(normalized)],
    ];
    for (const [source, attempt] of attempts) {
      try {
        const abstract = (await attempt()).trim();
        if (abstract !== "") {
          log.info("[LITERATURE] abstract source=" + source + " doi=" + normalized + " chars=" + abstract.length);
          return { abstract, source };
        }
      } catch (err) {
        log.warn(
          "[LITERATURE] abstract source=" + source + " failed doi=" + normalized + ": " + errorMessage(err),
        );
      }
    }
    log.info("[LITERATURE] abstract source=none doi=" + normalized);
    return null;
  }

  /** Crossref work record -> abstract (mapCrossrefItem already strips JATS). */
  private async crossrefAbstract(doi: string): Promise<string> {
    const hit = await this.lookupDoi(doi);
    return hit?.abstract ?? "";
  }

  /** OpenAlex `/works/doi:{doi}` -> rebuilt abstract_inverted_index. */
  private async openAlexAbstract(doi: string): Promise<string> {
    const base = trimBaseUrl(this.endpoints.openalexBaseUrl);
    // Keep the DOI slash literal: OpenAlex routes by path and does not uniformly
    // decode an escaped %2F (same rule as citationGraph).
    const doiPath = encodeURIComponent(doi).replace(/%2F/gi, "/");
    const url = base + "/works/doi:" + doiPath + "?" + this.openAlexParams("");
    const body = await this.fetchJson(url, "OpenAlex");
    return abstractFromInvertedIndex(asObject(body)?.abstract_inverted_index);
  }

  /** Europe PMC search by DOI (resultType=core carries abstractText). */
  private async europePmcAbstract(doi: string): Promise<string> {
    const base = trimBaseUrl(this.endpoints.europePmcBaseUrl);
    const mailto = this.endpoints.mailto.trim();
    const params = [
      "query=" + encodeURIComponent('DOI:"' + doi + '"'),
      "format=json",
      "pageSize=1",
      "resultType=core",
    ];
    if (mailto) params.push("email=" + encodeURIComponent(mailto));
    const body = await this.fetchJson(base + "/search?" + params.join("&"), "Europe PMC");
    for (const item of asArray(asObject(asObject(body)?.resultList)?.result)) {
      const record = asObject(item);
      if (!record) continue;
      // A fuzzy search result with a different DOI is not our paper.
      const recordDoi = normalizeDoi(asString(record.doi));
      if (recordDoi !== "" && recordDoi !== doi) continue;
      const abstract = stripMarkup(asString(record.abstractText));
      if (abstract !== "") return abstract;
    }
    return "";
  }

  /** Semantic Scholar Graph API paper by DOI (`fields=abstract,externalIds`). */
  private async semanticScholarAbstract(doi: string): Promise<string> {
    const base = trimBaseUrl(this.endpoints.semanticScholarBaseUrl);
    const doiPath = encodeURIComponent(doi).replace(/%2F/gi, "/");
    const url = base + "/graph/v1/paper/DOI:" + doiPath + "?fields=abstract,externalIds";
    const apiKey = this.endpoints.semanticScholarApiKey.trim();
    const body = await this.fetchJson(url, "Semantic Scholar", apiKey ? { "x-api-key": apiKey } : undefined);
    const record = asObject(body);
    // Reject a mismatched paper (the DOI-addressed route should never do this,
    // but an upstream redirect/proxy must not silently attach a wrong abstract).
    const recordDoi = normalizeDoi(asString(asObject(record?.externalIds)?.DOI));
    if (recordDoi !== "" && recordDoi !== doi) return "";
    return stripMarkup(asString(record?.abstract));
  }

  // ---------- open-access full text (plan/1.0.29) ----------

  /**
   * Layered DOI -> open-access full text: Unpaywall -> OpenAlex -> Semantic
   * Scholar -> Europe PMC (OA fullTextXML) -> arXiv (preprint PDF).
   *
   * Best-effort like lookupWorkAbstract: a malformed DOI answers null without a
   * request, a source with no OA copy OR a failing source is skipped and the next
   * one is tried, and null (never a throw) means "no OA full text was obtained".
   * A source is only used when its resource is https and is a direct PDF/XML —
   * publisher HTML landing pages are never scraped. Each download is bounded by
   * FULL_TEXT_TIMEOUT_MS / FULL_TEXT_MAX_BYTES and the whole lookup by
   * FULL_TEXT_TOTAL_BUDGET_MS: when the budget expires the lookup answers null
   * immediately instead of letting later sources run past the gateway timeout.
   */
  async lookupWorkFullText(doi: string): Promise<LiteratureWorkFullText | null> {
    const normalized = normalizeDoi(doi);
    if (!normalized) return null;
    const attempts: ReadonlyArray<
      readonly [LiteratureFullTextSource, () => Promise<FullTextCandidate | null>]
    > = [
      ["unpaywall", () => this.unpaywallFullText(normalized)],
      ["openalex", () => this.openAlexFullText(normalized)],
      ["plos", () => this.plosFullText(normalized)],
      ["semantic_scholar", () => this.semanticScholarFullText(normalized)],
      ["europepmc", () => this.europePmcFullText(normalized)],
      ["arxiv", () => this.arxivFullText(normalized)],
    ];
    const deadline = Date.now() + this.fullText.fullTextTotalBudgetMs;
    for (const [source, attempt] of attempts) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        log.warn("[LITERATURE] full-text total budget exceeded doi=" + normalized);
        return null;
      }
      try {
        // Never let one source run past the remaining whole-lookup budget: the
        // per-source download deadline is bounded by the same remaining window.
        const outcome = await this.withFullTextBudget(attempt(), remaining);
        if (outcome === FULL_TEXT_BUDGET_EXCEEDED) {
          log.warn("[LITERATURE] full-text total budget exceeded doi=" + normalized);
          return null;
        }
        const candidate = outcome;
        const text = candidate?.text.trim() ?? "";
        if (!candidate || text === "") continue;
        const clipped = clipFullText(text);
        log.info(
          "[LITERATURE] full-text source=" + source + " doi=" + normalized + " chars=" + clipped.length,
        );
        return { text: clipped, source, url: candidate.url };
      } catch (err) {
        // Best-effort layering: one broken source must never abort the lookup.
        log.warn(
          "[LITERATURE] full-text source=" +
            source +
            " failed doi=" +
            normalized +
            ": " +
            errorMessage(err),
        );
      }
    }
    log.info("[LITERATURE] full-text source=none doi=" + normalized);
    return null;
  }

  /**
   * Races one source attempt against the remaining whole-lookup budget. The
   * losing attempt is pre-caught so a late rejection can never surface as an
   * unhandled rejection; the timer is always cleared.
   */
  private async withFullTextBudget<T>(
    work: Promise<T>,
    remainingMs: number,
  ): Promise<T | typeof FULL_TEXT_BUDGET_EXCEEDED> {
    if (remainingMs <= 0) return FULL_TEXT_BUDGET_EXCEEDED;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const budget = new Promise<typeof FULL_TEXT_BUDGET_EXCEEDED>((resolve) => {
      timer = setTimeout(() => resolve(FULL_TEXT_BUDGET_EXCEEDED), remainingMs);
    });
    work.catch(() => undefined);
    try {
      return await Promise.race([work, budget]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * Unpaywall: needs the polite-pool contact email. Without one the source is
   * skipped BEFORE any request (the API requires the email parameter).
   */
  private async unpaywallFullText(doi: string): Promise<FullTextCandidate | null> {
    const email = this.endpoints.mailto.trim();
    if (!email) return null;
    const url =
      UNPAYWALL_BASE_URL + "/v2/" + encodeURIComponent(doi) + "?email=" + encodeURIComponent(email);
    const body = await this.fetchJson(url, "Unpaywall");
    const best = asObject(asObject(body)?.best_oa_location);
    const declaredPdf = asString(best?.url_for_pdf).trim();
    if (isHttpsUrl(declaredPdf)) return this.downloadPdfFullText(declaredPdf, "Unpaywall");
    // best_oa_location.url is a landing page by default: only use it when it is
    // itself a PDF, otherwise scan the remaining OA locations for a PDF copy.
    const landing = asString(best?.url).trim();
    if (looksLikePdfUrl(landing)) return this.downloadPdfFullText(landing, "Unpaywall");
    for (const item of asArray(asObject(body)?.oa_locations)) {
      const pdfUrl = asString(asObject(item)?.url_for_pdf).trim();
      if (isHttpsUrl(pdfUrl)) return this.downloadPdfFullText(pdfUrl, "Unpaywall");
    }
    return null;
  }

  /** OpenAlex best_oa_location.pdf_url, then open_access.oa_url when it is a direct PDF. */
  private async openAlexFullText(doi: string): Promise<FullTextCandidate | null> {
    const base = trimBaseUrl(this.endpoints.openalexBaseUrl);
    // DOI slash stays literal: OpenAlex routes /works/doi:{doi} by path.
    const doiPath = encodeURIComponent(doi).replace(/%2F/gi, "/");
    const url =
      base + "/works/doi:" + doiPath + "?" + this.openAlexParams("select=id,doi,best_oa_location,open_access");
    const body = await this.fetchJson(url, "OpenAlex");
    const pdfUrl = asString(asObject(asObject(body)?.best_oa_location)?.pdf_url).trim();
    if (isHttpsUrl(pdfUrl)) return this.downloadPdfFullText(pdfUrl, "OpenAlex");
    const oaUrl = asString(asObject(asObject(body)?.open_access)?.oa_url).trim();
    if (looksLikePdfUrl(oaUrl)) return this.downloadPdfFullText(oaUrl, "OpenAlex");
    return null;
  }

  /**
   * PLOS open access: its article file endpoint always serves the printable PDF.
   * Other 10.1371 journals use per-journal paths, so a 404 simply falls through
   * to the remaining sources (the attempts loop catches each source error).
   */
  private async plosFullText(doi: string): Promise<FullTextCandidate | null> {
    if (!doi.toLowerCase().startsWith("10.1371/")) return null;
    const url =
      "https://journals.plos.org/plosone/article/file?id=" + encodeURIComponent(doi) + "&type=printable";
    return this.downloadPdfFullText(url, "PLOS");
  }

  /** Semantic Scholar openAccessPdf.url (paper record verified against the DOI). */
  private async semanticScholarFullText(doi: string): Promise<FullTextCandidate | null> {
    const base = trimBaseUrl(this.endpoints.semanticScholarBaseUrl);
    const doiPath = encodeURIComponent(doi).replace(/%2F/gi, "/");
    const url = base + "/graph/v1/paper/DOI:" + doiPath + "?fields=externalIds,openAccessPdf";
    const apiKey = this.endpoints.semanticScholarApiKey.trim();
    const body = await this.fetchJson(url, "Semantic Scholar", apiKey ? { "x-api-key": apiKey } : undefined);
    const record = asObject(body);
    // A mismatched DOI means a proxy/redirect answered for another paper.
    const recordDoi = normalizeDoi(asString(asObject(record?.externalIds)?.DOI));
    if (recordDoi !== "" && recordDoi !== doi) return null;
    const pdfUrl = asString(asObject(record?.openAccessPdf)?.url).trim();
    if (!isHttpsUrl(pdfUrl)) return null;
    return this.downloadPdfFullText(pdfUrl, "Semantic Scholar");
  }

  /**
   * Europe PMC OA full text: resolve the PMCID by DOI, then read the JATS
   * fullTextXML endpoint and flatten it to plain text.
   */
  private async europePmcFullText(doi: string): Promise<FullTextCandidate | null> {
    const base = trimBaseUrl(this.endpoints.europePmcBaseUrl);
    const mailto = this.endpoints.mailto.trim();
    const params = [
      "query=" + encodeURIComponent('DOI:"' + doi + '"'),
      "format=json",
      "pageSize=1",
      "resultType=core",
    ];
    if (mailto) params.push("email=" + encodeURIComponent(mailto));
    const body = await this.fetchJson(base + "/search?" + params.join("&"), "Europe PMC");
    let pmcid = "";
    for (const item of asArray(asObject(asObject(body)?.resultList)?.result)) {
      const record = asObject(item);
      if (!record) continue;
      // A fuzzy search result with a different DOI is not our paper.
      const recordDoi = normalizeDoi(asString(record.doi));
      if (recordDoi !== "" && recordDoi !== doi) continue;
      const candidate = asString(record.pmcid).trim().toUpperCase();
      if (/^PMC\d+$/.test(candidate)) {
        pmcid = candidate;
        break;
      }
    }
    if (!pmcid) return null;
    const xmlUrl = base + "/" + pmcid + "/fullTextXML";
    if (!isHttpsUrl(xmlUrl)) return null;
    const bytes = await this.downloadFullTextBytes(xmlUrl, "Europe PMC");
    const text = xmlFullTextToPlainText(bytes.toString("utf8"));
    if (text.trim() === "") return null;
    return { url: xmlUrl, text };
  }

  /**
   * arXiv preprint full text: locate the paper by DOI (when its metadata carries
   * one) or by the Crossref metadata title, then download the PDF.
   */
  private async arxivFullText(doi: string): Promise<FullTextCandidate | null> {
    const base = trimBaseUrl(this.endpoints.arxivBaseUrl);
    // (1) Some arXiv records expose the published DOI in their metadata.
    let entries = await this.fetchArxivEntries(base, 'all:"' + doi + '"');
    let hit = entries.find((entry) => normalizeDoi(entry.doi) === doi) ?? null;
    if (!hit) {
      // (2) Otherwise locate the preprint by the metadata-of-record title.
      const crossref = await this.lookupDoi(doi);
      const title = crossref?.title?.trim() ?? "";
      if (!title) return null;
      const query = title.replace(/"/g, " ").replace(/\s+/g, " ").trim();
      if (!query) return null;
      entries = await this.fetchArxivEntries(base, 'ti:"' + query + '"');
      const wanted = normalizeArxivTitle(title);
      hit = entries.find((entry) => normalizeArxivTitle(entry.title) === wanted) ?? null;
    }
    const arxivId = arxivIdFromAbsUrl(hit?.url ?? "");
    if (!arxivId) return null;
    const pdfUrl = ARXIV_PDF_BASE_URL + arxivId;
    if (!isHttpsUrl(pdfUrl)) return null;
    return this.downloadPdfFullText(pdfUrl, "arXiv");
  }

  /** One arXiv Atom query used by the full-text locator (max 5 entries). */
  private async fetchArxivEntries(base: string, searchQuery: string): Promise<LiteratureHit[]> {
    const url =
      base + "/api/query?search_query=" + encodeURIComponent(searchQuery) + "&start=0&max_results=5";
    const res = await this.requestText(url, "application/atom+xml", "arXiv");
    if (!res.ok) throw new Error("[LITERATURE] arXiv 全文定位失败（HTTP " + res.status + "）：" + url);
    return parseArxivFeed(res.text);
  }

  /** Download + parse one PDF candidate; the source URL is used verbatim in the result. */
  private async downloadPdfFullText(url: string, label: string): Promise<FullTextCandidate> {
    let bytes = await this.downloadFullTextBytes(url, label);
    // Some open-access APIs return a DOI/publisher landing page instead of a PDF.
    // Resolve the standard citation_pdf_url meta tag once before rejecting HTML.
    if (bytes.subarray(0, 5).toString("latin1") !== "%PDF-") {
      const resolved = extractCitationPdfUrl(bytes.toString("utf8"), url);
      if (resolved && resolved !== url) {
        bytes = await this.downloadFullTextBytes(resolved, label);
        url = resolved;
      }
    }
    return { url, text: await this.pdfToFullText(bytes, url, label) };
  }

  /** Validates the PDF magic bytes, then extracts text through the doc-parser seam. */
  private async pdfToFullText(bytes: Buffer, url: string, label: string): Promise<string> {
    if (bytes.subarray(0, 5).toString("latin1") !== "%PDF-") {
      throw new Error("[LITERATURE] " + label + " 返回的全文不是 PDF（可能为 HTML 落地页）：" + url);
    }
    // pdf-parse v2 appends "-- N of M --" page markers; they are not paper content.
    return cleanFullText(await this.fullText.parsePdf(bytes))
      .replace(/^-- \d+ of \d+ --$/gm, "")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }

  /**
   * GET an open-access full-text resource with the plan/1.0.29 budgets: https
   * only, a 12s per-source deadline (further capped by the remaining whole-lookup
   * budget) and a 20MB body cap. The cap is checked from Content-Length first and
   * then while streaming, so a missing/lying header can never let a huge response
   * consume memory.
   */
  private async downloadFullTextBytes(url: string, label: string): Promise<Buffer> {
    if (!isHttpsUrl(url)) throw new Error("[LITERATURE] " + label + " 全文地址不是 https：" + url);
    const controller = new AbortController();
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
        reject(new Error("timeout"));
      }, this.fullText.fullTextTimeoutMs);
    });
    const maxBytes = this.fullText.fullTextMaxBytes;
    const tooLarge = new Error("全文超过大小上限（" + maxBytes + " 字节）");
    const work = (async () => {
      const response = await this.fetchImpl(url, {
        method: "GET",
        headers: {
          "User-Agent": buildUserAgent(this.endpoints.mailto),
          Accept: "application/pdf, application/xml, text/xml;q=0.9, */*;q=0.1",
        },
        signal: controller.signal,
      });
      if (!response.ok) throw new Error("HTTP " + response.status);
      const declared = Number(response.headers.get("content-length") ?? "");
      if (Number.isFinite(declared) && declared > maxBytes) throw tooLarge;
      if (!response.body) {
        const bytes = Buffer.from(await response.arrayBuffer());
        if (bytes.byteLength > maxBytes) throw tooLarge;
        return bytes;
      }
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw tooLarge;
        }
        chunks.push(value);
      }
      return Buffer.concat(chunks);
    })();
    // The loser of the race must never surface as an unhandled rejection.
    work.catch(() => undefined);
    try {
      return await Promise.race([work, deadline]);
    } catch (err) {
      if (timedOut) {
        throw new Error(
          "[LITERATURE] " + label + " 全文下载超时（" + this.fullText.fullTextTimeoutMs + "ms）：" + url,
        );
      }
      if (err instanceof Error && (err.message.startsWith("[LITERATURE]") || err.message.startsWith("全文"))) {
        throw err;
      }
      throw new Error("[LITERATURE] " + label + " 全文下载失败：" + errorMessage(err) + "（" + url + "）");
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  // ---------- per-source search ----------

  /** One Crossref `/works` query. `select` narrows the payload to the mapped fields only (smaller body, stable mapping). */
  private async searchCrossref(query: string, limit: number): Promise<LiteratureHit[]> {
    const base = trimBaseUrl(this.endpoints.crossrefBaseUrl);
    const params = [`query=${encodeURIComponent(query)}`, `rows=${limit}`, `select=${CROSSREF_SELECT}`];
    const mailto = this.endpoints.mailto.trim();
    if (mailto) params.push(`mailto=${encodeURIComponent(mailto)}`);
    const url = `${base}/works?${params.join("&")}`;
    const body = await this.fetchJson(url, "Crossref");
    const hits = asArray(asObject(asObject(body)?.message)?.items)
      .map(mapCrossrefItem)
      .filter((hit): hit is LiteratureHit => hit !== null);
    log.info(`[LITERATURE] source=crossref hits=${hits.length} limit=${limit}`);
    return hits;
  }

  /** One OpenAlex `/works` query; pagination is not implemented — `per-page` == the caller's limit. */
  private async searchOpenAlex(query: string, limit: number): Promise<LiteratureHit[]> {
    const base = trimBaseUrl(this.endpoints.openalexBaseUrl);
    const params = [`search=${encodeURIComponent(query)}`, `per-page=${limit}`];
    const mailto = this.endpoints.mailto.trim();
    if (mailto) params.push(`mailto=${encodeURIComponent(mailto)}`);
    const url = `${base}/works?${params.join("&")}`;
    const body = await this.fetchJson(url, "OpenAlex");
    const hits = asArray(asObject(body)?.results)
      .map(mapOpenAlexItem)
      .filter((hit): hit is LiteratureHit => hit !== null);
    log.info(`[LITERATURE] source=openalex hits=${hits.length} limit=${limit}`);
    return hits;
  }

  /**
   * One arXiv Atom query. Uses `requestText` directly (no JSON step), hence its own
   * non-2xx check; the URL is embedded in the error because this endpoint is
   * query-string driven and the failure is otherwise hard to reproduce by eye.
   */
  private async searchArxiv(query: string, limit: number): Promise<LiteratureHit[]> {
    const base = trimBaseUrl(this.endpoints.arxivBaseUrl);
    const url = `${base}/api/query?search_query=all:${encodeURIComponent(query)}&start=0&max_results=${limit}`;
    const res = await this.requestText(url, "application/atom+xml", "arXiv");
    if (!res.ok) throw new Error(`[LITERATURE] arXiv 检索失败（HTTP ${res.status}）：${url}`);
    const hits = parseArxivFeed(res.text);
    log.info(`[LITERATURE] source=arxiv hits=${hits.length} limit=${limit}`);
    return hits;
  }

  /**
   * PubMed E-utilities: esearch (ids, JSON) then efetch (records, XML).
   *
   * Two requests by design — efetch wants the id list, and esummary does not
   * carry abstracts. A zero-hit esearch short-circuits without the second call.
   */
  private async searchPubMed(query: string, limit: number): Promise<LiteratureHit[]> {
    const base = trimBaseUrl(this.endpoints.pubmedBaseUrl);
    const mailto = this.endpoints.mailto.trim();
    const params = [
      "db=pubmed",
      "term=" + encodeURIComponent(query),
      "retmax=" + limit,
      "retmode=json",
      "sort=relevance",
    ];
    if (mailto) params.push("tool=mindbase", "email=" + encodeURIComponent(mailto));
    const searchUrl = base + "/entrez/eutils/esearch.fcgi?" + params.join("&");
    const body = await this.fetchJson(searchUrl, "PubMed");
    const ids = asArray(asObject(asObject(body)?.esearchresult)?.idlist)
      .map((id) => asString(id).trim())
      .filter((id) => /^\d+$/.test(id))
      .slice(0, limit);
    if (ids.length === 0) {
      log.info("[LITERATURE] source=pubmed hits=0 limit=" + limit);
      return [];
    }
    const fetchParams = ["db=pubmed", "id=" + ids.join(","), "retmode=xml"];
    if (mailto) fetchParams.push("tool=mindbase", "email=" + encodeURIComponent(mailto));
    const fetchUrl = base + "/entrez/eutils/efetch.fcgi?" + fetchParams.join("&");
    const res = await this.requestText(fetchUrl, "application/xml", "PubMed");
    if (!res.ok) throw new Error("[LITERATURE] PubMed efetch 失败（HTTP " + res.status + "）：" + fetchUrl);
    const hits = parsePubMedXml(res.text).slice(0, limit);
    log.info("[LITERATURE] source=pubmed hits=" + hits.length + " limit=" + limit);
    return hits;
  }

  /** Europe PMC REST search (JSON, resultType=core carries abstracts). */
  private async searchEuropePmc(query: string, limit: number): Promise<LiteratureHit[]> {
    const base = trimBaseUrl(this.endpoints.europePmcBaseUrl);
    const mailto = this.endpoints.mailto.trim();
    const params = [
      "query=" + encodeURIComponent(query),
      "format=json",
      "pageSize=" + limit,
      "resultType=core",
    ];
    if (mailto) params.push("email=" + encodeURIComponent(mailto));
    const url = base + "/search?" + params.join("&");
    const body = await this.fetchJson(url, "Europe PMC");
    const hits = asArray(asObject(asObject(body)?.resultList)?.result)
      .map(mapEuropePmcItem)
      .filter((hit): hit is LiteratureHit => hit !== null)
      .slice(0, limit);
    log.info("[LITERATURE] source=europepmc hits=" + hits.length + " limit=" + limit);
    return hits;
  }

  /**
   * Semantic Scholar Graph API search. The optional key is only required for
   * higher quotas (config academic.literature.semanticScholarApiKey); without it
   * the shared anonymous pool still answers, just with stricter rate limits.
   */
  private async searchSemanticScholar(query: string, limit: number): Promise<LiteratureHit[]> {
    const base = trimBaseUrl(this.endpoints.semanticScholarBaseUrl);
    const fields = "title,authors,year,venue,externalIds,abstract,citationCount,url";
    const url =
      base +
      "/graph/v1/paper/search?query=" +
      encodeURIComponent(query) +
      "&limit=" +
      limit +
      "&fields=" +
      fields;
    const apiKey = this.endpoints.semanticScholarApiKey.trim();
    const body = await this.fetchJson(url, "Semantic Scholar", apiKey ? { "x-api-key": apiKey } : undefined);
    const hits = asArray(asObject(body)?.data)
      .map(mapSemanticScholarPaper)
      .filter((hit): hit is LiteratureHit => hit !== null)
      .slice(0, limit);
    log.info("[LITERATURE] source=semantic_scholar hits=" + hits.length + " limit=" + limit);
    return hits;
  }

  /**
   * Fan out one query to every requested source and merge the answers.
   *
   * All sources run concurrently. A rejected source is dropped as long as at
   * least one source succeeded; if EVERY source fails the aggregated reasons are
   * thrown so the caller can surface them (never a silent empty result).
   */
  private async searchSources(
    query: string,
    sources: readonly LiteratureSource[],
    limit: number,
  ): Promise<LiteratureHit[]> {
    const settled = await Promise.allSettled(
      sources.map((source) => this.searchOne(query, source, limit)),
    );
    const hits: LiteratureHit[] = [];
    const failures: string[] = [];
    settled.forEach((result, index) => {
      if (result.status === "fulfilled") hits.push(...result.value);
      else failures.push((sources[index] ?? "unknown") + ": " + errorMessage(result.reason));
    });
    if (settled.length > 0 && settled.every((result) => result.status === "rejected")) {
      throw new Error("[LITERATURE] 多源检索全部失败：" + failures.join("；"));
    }
    const merged = dedupeLiteratureHits(hits, limit);
    log.info(
      "[LITERATURE] sources=" + sources.join(",") + " hits=" + merged.length + " limit=" + limit,
    );
    return merged;
  }

  /** Dispatch one source (shared by the multi-source fan-out). */
  private async searchOne(
    query: string,
    source: LiteratureSource,
    limit: number,
  ): Promise<LiteratureHit[]> {
    switch (source) {
      case "crossref":
        return this.searchCrossref(query, limit);
      case "openalex":
        return this.searchOpenAlex(query, limit);
      case "arxiv":
        return this.searchArxiv(query, limit);
      case "pubmed":
        return this.searchPubMed(query, limit);
      case "europepmc":
        return this.searchEuropePmc(query, limit);
      case "semantic_scholar":
        return this.searchSemanticScholar(query, limit);
    }
    throw new Error("[LITERATURE] 未知检索源：" + String(source));
  }

  /**
   * OpenAlex citation graph of one DOI: the root work is resolved through
   * `/works/doi:<doi>`, then cited-by (`filter=cites:W...`), referenced works
   * (`filter=ids.openalex:W...|W...`) and related works (`filter=related_to:W...`)
   * are fetched in parallel. Each edge degrades to [] on failure (an unsupported
   * filter must not fail the whole graph); resolving the root work is the only
   * hard failure.
   */
  async citationGraph(
    doi: string,
    options: LiteratureCitationGraphOptions = {},
  ): Promise<LiteratureCitationGraph> {
    const normalized = normalizeDoi(doi);
    if (!normalized) throw new Error("[LITERATURE] 引用图查询需要有效 DOI");
    const base = trimBaseUrl(this.endpoints.openalexBaseUrl);
    const limit = resolveLimit(options.limit, this.endpoints.maxResults);
    // Keep the DOI slash literal: OpenAlex routes /works/doi:{doi} by path and an
    // escaped %2F is not uniformly decoded by its router.
    const doiPath = encodeURIComponent(normalized).replace(/%2F/gi, "/");
    const url =
      base + "/works/doi:" + doiPath + "?" + this.openAlexParams("select=id,doi,referenced_works,related_works");
    const body = await this.fetchJson(url, "OpenAlex");
    const work = asObject(body);
    if (!work) throw new Error("[LITERATURE] OpenAlex 未找到 DOI：" + normalized);
    const workId = asString(work.id).trim().replace(/^https?:\/\/openalex\.org\//i, "");
    if (!workId) throw new Error("[LITERATURE] OpenAlex 响应缺少 work id：" + normalized);
    const include = new Set(options.include ?? ["citedBy", "references", "related"]);
    const degrade = (edge: string) => (err: unknown): LiteratureHit[] => {
      log.warn(
        "[LITERATURE] citation-graph edge=%s failed doi=%s: %s",
        edge,
        normalized,
        errorMessage(err),
      );
      return [];
    };
    const [citedBy, references, related] = await Promise.all([
      include.has("citedBy")
        ? this.openAlexFilterWorks("cites:" + workId, limit).catch(degrade("citedBy"))
        : Promise.resolve<LiteratureHit[]>([]),
      include.has("references")
        ? this.openAlexWorksByIds(
            asArray(work.referenced_works).map((id) => asString(id)),
            limit,
          ).catch(degrade("references"))
        : Promise.resolve<LiteratureHit[]>([]),
      include.has("related")
        ? this.openAlexFilterWorks("related_to:" + workId, limit).catch(degrade("related"))
        : Promise.resolve<LiteratureHit[]>([]),
    ]);
    log.info(
      "[LITERATURE] citation-graph doi=" +
        normalized +
        " citedBy=" +
        citedBy.length +
        " references=" +
        references.length +
        " related=" +
        related.length,
    );
    return { doi: normalized, workId, citedBy, references, related };
  }

  /** Shared OpenAlex query-string tail (mailto polite pool). */
  private openAlexParams(extra: string): string {
    const mailto = this.endpoints.mailto.trim();
    return extra + (mailto ? "&mailto=" + encodeURIComponent(mailto) : "");
  }

  /** One OpenAlex `filter=<expr>` works query mapped through mapOpenAlexItem. */
  private async openAlexFilterWorks(filter: string, limit: number): Promise<LiteratureHit[]> {
    const base = trimBaseUrl(this.endpoints.openalexBaseUrl);
    const url =
      base +
      "/works?filter=" +
      encodeURIComponent(filter) +
      "&per-page=" +
      limit +
      "&" +
      this.openAlexParams(
        "select=id,doi,title,authorships,publication_year,primary_location,cited_by_count",
      );
    const body = await this.fetchJson(url, "OpenAlex");
    return asArray(asObject(body)?.results)
      .map(mapOpenAlexItem)
      .filter((hit): hit is LiteratureHit => hit !== null)
      .slice(0, limit);
  }

  /** Batch-fetch OpenAlex works by id (`filter=ids.openalex:W1|W2`, one request). */
  private async openAlexWorksByIds(ids: readonly string[], limit: number): Promise<LiteratureHit[]> {
    const workIds = ids
      .map((id) => asString(id).trim().replace(/^https?:\/\/openalex\.org\//i, ""))
      .filter((id) => /^W\d+$/.test(id))
      .slice(0, limit);
    if (workIds.length === 0) return [];
    const base = trimBaseUrl(this.endpoints.openalexBaseUrl);
    const url =
      base +
      "/works?filter=ids.openalex:" +
      encodeURIComponent(workIds.join("|")) +
      "&per-page=" +
      workIds.length +
      "&" +
      this.openAlexParams(
        "select=id,doi,title,authorships,publication_year,primary_location,cited_by_count",
      );
    const body = await this.fetchJson(url, "OpenAlex");
    return asArray(asObject(body)?.results)
      .map(mapOpenAlexItem)
      .filter((hit): hit is LiteratureHit => hit !== null)
      .slice(0, limit);
  }

  // ---------- transport ----------

  /**
   * `requestText` + 2xx check + JSON parse; `label` is the source name used in
   * error texts, `extraHeaders` carries optional per-source credentials (e.g.
   * Semantic Scholar's x-api-key).
   */
  private async fetchJson(
    url: string,
    label: string,
    extraHeaders?: Record<string, string>,
  ): Promise<unknown> {
    const res = await this.requestText(url, "application/json", label, extraHeaders);
    if (!res.ok) throw new Error(`[LITERATURE] ${label} 检索失败（HTTP ${res.status}）：${url}`);
    return this.parseJson(res.text, label);
  }

  /**
   * JSON parse with a source-labeled failure: a proxy/HTML error page returned
   * with 200 must be reported as a parse failure, never as "zero results".
   */
  private parseJson(text: string, label = "Crossref"): unknown {
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new Error(`[LITERATURE] ${label} 返回了无法解析的 JSON`);
    }
  }

  /**
   * GET with an AbortController deadline.
   *
   * The explicit race against the timer (instead of relying on the abort signal)
   * guarantees a rejection even when the injected fetch ignores the signal — the
   * tests do exactly that. Non-2xx is NOT an error here: callers decide (JSON
   * sources throw, `lookupDoi` maps 404 to null).
   *
   * The loser of the race is pre-caught (`work.catch`) so a late abort can never
   * surface as an unhandled rejection, and the timer is always cleared in the
   * finally block so the process does not stay alive on a resolved request.
   */
  private async requestText(
    url: string,
    accept: string,
    label: string,
    extraHeaders?: Record<string, string>,
  ): Promise<{ status: number; ok: boolean; text: string }> {
    const controller = new AbortController();
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
        reject(new Error("timeout"));
      }, this.timeoutMs);
    });
    const work = (async () => {
      const response = await this.fetchImpl(url, {
        method: "GET",
        headers: {
          "User-Agent": buildUserAgent(this.endpoints.mailto),
          Accept: accept,
          ...(extraHeaders ?? {}),
        },
        signal: controller.signal,
      });
      const text = await response.text();
      return { status: response.status, ok: response.ok, text };
    })();
    // The loser of the race must never surface as an unhandled rejection.
    work.catch(() => undefined);
    try {
      return await Promise.race([work, deadline]);
    } catch (err) {
      if (timedOut) throw new Error(`[LITERATURE] ${label} 请求超时（${this.timeoutMs}ms）：${url}`);
      throw new Error(`[LITERATURE] ${label} 请求失败：${errorMessage(err)}（${url}）`);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}


// ---------------------------------------------------------------------------
// Bounded process-local TTL cache
// ---------------------------------------------------------------------------

/** Search memoization window: the same query/source/limit inside 5 min is a cache hit. */
const SEARCH_CACHE_TTL_MS = 5 * 60 * 1000;
/** Hard cap on cached search keys (oldest insertion is evicted first). */
const SEARCH_CACHE_MAX_ENTRIES = 100;
/** DOI verification window: a DOI is stable for far longer than a search query. */
const DOI_CACHE_TTL_MS = 60 * 60 * 1000;
/** Hard cap on cached DOI keys (oldest insertion is evicted first). */
const DOI_CACHE_MAX_ENTRIES = 200;
/** Abstract-enrichment window: an abstract is as stable as the DOI record itself. */
const ABSTRACT_CACHE_TTL_MS = 60 * 60 * 1000;
/** Hard cap on cached abstract keys (oldest insertion is evicted first). */
const ABSTRACT_CACHE_MAX_ENTRIES = 200;
/** Citation-graph window: citation edges change slowly, so 30 minutes is plenty. */
const GRAPH_CACHE_TTL_MS = 30 * 60 * 1000;
/** Hard cap on cached citation-graph keys (oldest insertion is evicted first). */
const GRAPH_CACHE_MAX_ENTRIES = 50;

/** One memoized value plus its absolute expiry (epoch ms). */
interface CacheRecord<T> {
  value: T;
  expiresAt: number;
}

/**
 * Minimal insertion-ordered TTL cache (Map order = insertion order, so eviction
 * removes the first key). Deliberately tiny: no dependency, no timers - expired
 * records are dropped lazily on read, capacity is enforced on write, and the
 * clock is injected so tests can pin TTL boundaries without waiting.
 */
class TtlCache<T> {
  private readonly records = new Map<string, CacheRecord<T>>();

  constructor(
    private readonly ttlMs: number,
    private readonly maxEntries: number,
    private readonly now: () => number,
  ) {}

  /** Miss and expiry both read as undefined; an expired record is deleted eagerly. */
  get(key: string): CacheRecord<T> | undefined {
    const record = this.records.get(key);
    if (!record) return undefined;
    if (this.now() >= record.expiresAt) {
      this.records.delete(key);
      return undefined;
    }
    return record;
  }

  /** Write a fresh record; at the cap the oldest insertion is evicted first. */
  set(key: string, value: T): void {
    if (this.records.size >= this.maxEntries) {
      const oldest = this.records.keys().next();
      if (!oldest.done) this.records.delete(oldest.value);
    }
    this.records.set(key, { value, expiresAt: this.now() + this.ttlMs });
  }
}

/**
 * Copy of a hit that is safe to hand to callers. The authors array is the only
 * mutable nested field (everything else is a primitive), so a shallow object
 * copy plus a fresh authors array fully isolates the cached snapshot.
 */
function cloneHit(hit: LiteratureHit): LiteratureHit {
  return { ...hit, authors: [...hit.authors] };
}

/** Fresh copy of a citation graph (each section is an array of mutable hits). */
function cloneGraph(graph: LiteratureCitationGraph): LiteratureCitationGraph {
  return {
    ...(graph.doi !== undefined ? { doi: graph.doi } : {}),
    ...(graph.workId !== undefined ? { workId: graph.workId } : {}),
    citedBy: graph.citedBy.map(cloneHit),
    references: graph.references.map(cloneHit),
    related: graph.related.map(cloneHit),
  };
}

/** Cache identity of a citation-graph query (normalized DOI + requested limit + edges). */
function graphKey(doi: string, options: LiteratureCitationGraphOptions): string {
  const include = [...new Set(options.include ?? ["citedBy", "references", "related"])]
    .sort()
    .join(",");
  const limit = options.limit === undefined ? "default" : String(options.limit);
  return "graph|" + normalizeDoi(doi) + "|" + limit + "|" + include;
}

/**
 * Cache decorator around the HTTP client.
 *
 * - search: key = source | normalized query (trim+lowercase) | requested limit.
 *   The requested (pre-clamp) value is used on purpose: callers asking for
 *   different sizes get different entries, and clamp semantics stay an internal
 *   concern of the HTTP layer.
 * - lookupDoi: key = normalizeDoi(doi), so "https://doi.org/10.1/ABC" and
 *   "10.1/abc" share one entry and one request.
 * - lookupWorkAbstract: key = normalizeDoi(doi). A null ("no source carried an
 *   abstract") is cached too — it is the same authoritative negative answer as an
 *   unknown DOI, and caching it keeps a summary batch from re-probing every
 *   source for the same DOI.
 * - Only fulfilled calls are memoized: a rejection propagates untouched and
 *   leaves no negative entry, so a transient outage can recover on retry. Empty
 *   arrays and the "unknown DOI" null ARE cached - both are authoritative
 *   answers that would otherwise re-hit the network.
 * - Every return value is a copy, so the tool layer cannot mutate a snapshot.
 */
class CachingLiteratureClient implements LiteratureClient {
  private readonly searchCache: TtlCache<LiteratureHit[]>;
  private readonly doiCache: TtlCache<LiteratureHit | null>;
  private readonly abstractCache: TtlCache<LiteratureWorkAbstract | null>;
  private readonly graphCache: TtlCache<LiteratureCitationGraph>;

  constructor(
    private readonly inner: LiteratureClient,
    private readonly now: () => number,
  ) {
    this.searchCache = new TtlCache<LiteratureHit[]>(SEARCH_CACHE_TTL_MS, SEARCH_CACHE_MAX_ENTRIES, now);
    this.doiCache = new TtlCache<LiteratureHit | null>(DOI_CACHE_TTL_MS, DOI_CACHE_MAX_ENTRIES, now);
    this.abstractCache = new TtlCache<LiteratureWorkAbstract | null>(
      ABSTRACT_CACHE_TTL_MS,
      ABSTRACT_CACHE_MAX_ENTRIES,
      now,
    );
    this.graphCache = new TtlCache<LiteratureCitationGraph>(
      GRAPH_CACHE_TTL_MS,
      GRAPH_CACHE_MAX_ENTRIES,
      now,
    );
  }

  async search(query: string, options: LiteratureSearchOptions = {}): Promise<LiteratureHit[]> {
    const key = this.searchKey(query, options);
    const cached = this.searchCache.get(key);
    if (cached) return cached.value.map(cloneHit);

    // Failures (blank query, upstream error) propagate before anything is stored.
    const hits = await this.inner.search(query, options);
    this.searchCache.set(key, hits.map(cloneHit));
    return hits.map(cloneHit);
  }

  async lookupDoi(doi: string): Promise<LiteratureHit | null> {
    const key = normalizeDoi(doi);
    const cached = this.doiCache.get(key);
    if (cached) return cached.value === null ? null : cloneHit(cached.value);

    const hit = await this.inner.lookupDoi(doi);
    this.doiCache.set(key, hit === null ? null : cloneHit(hit));
    return hit === null ? null : cloneHit(hit);
  }

  async lookupWorkAbstract(doi: string): Promise<LiteratureWorkAbstract | null> {
    const key = normalizeDoi(doi);
    if (!key) return null;
    const lookup = this.inner.lookupWorkAbstract;
    if (!lookup) return null;
    const cached = this.abstractCache.get(key);
    if (cached) return cached.value === null ? null : { ...cached.value };

    const found = await lookup.call(this.inner, doi);
    this.abstractCache.set(key, found === null ? null : { ...found });
    return found === null ? null : { ...found };
  }

  async citationGraph(
    doi: string,
    options: LiteratureCitationGraphOptions = {},
  ): Promise<LiteratureCitationGraph> {
    const inner = this.inner.citationGraph;
    if (!inner) throw new Error("[LITERATURE] 当前文献客户端不支持引用图查询");
    const key = graphKey(doi, options);
    const cached = this.graphCache.get(key);
    if (cached) return cloneGraph(cached.value);

    const graph = await inner.call(this.inner, doi, options);
    this.graphCache.set(key, cloneGraph(graph));
    return cloneGraph(graph);
  }

  async lookupWorkFullText(doi: string): Promise<LiteratureWorkFullText | null> {
    const inner = this.inner.lookupWorkFullText;
    if (!inner) return null;
    // Deliberately NOT memoized: one full text can be ~200k chars (heavy to keep
    // in a bounded cache), and the library row itself is the cache once a fetch is
    // written back; only entries without a stored fullText ever reach this call.
    return inner.call(this.inner, doi);
  }

  /** Cache identity of one search: mode/source + normalized query + requested limit. */
  private searchKey(query: string, options: LiteratureSearchOptions): string {
    const sources = normalizeLiteratureSources(options.sources);
    const source =
      sources.length > 0 ? "multi:" + sources.join(",") : (options.source ?? "auto");
    const limit = options.limit === undefined ? "default" : String(options.limit);
    return "search|" + source + "|" + query.trim().toLowerCase() + "|" + limit;
  }
}

