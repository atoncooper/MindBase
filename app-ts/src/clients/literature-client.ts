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
import { createLogger } from "../logger.js";
import { normalizeDoi } from "../repository/academic.js";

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
  const inner = new HttpLiteratureClient(deps.fetchImpl ?? fetch, timeoutMs, endpoints);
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

/**
 * Live implementation of the port, on top of `fetch` + `AbortController`.
 *
 * Holds only the injected transport, the fixed deadline and the endpoint
 * settings, so one instance can be shared by every tool invocation. Nothing is
 * read from config here: `infra/literature.ts` resolves the endpoints once.
 */
class HttpLiteratureClient implements LiteratureClient {
  constructor(
    private readonly fetchImpl: typeof fetch,
    private readonly timeoutMs: number,
    private readonly endpoints: LiteratureEndpoints,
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
 * - Only fulfilled calls are memoized: a rejection propagates untouched and
 *   leaves no negative entry, so a transient outage can recover on retry. Empty
 *   arrays and the "unknown DOI" null ARE cached - both are authoritative
 *   answers that would otherwise re-hit the network.
 * - Every return value is a copy, so the tool layer cannot mutate a snapshot.
 */
class CachingLiteratureClient implements LiteratureClient {
  private readonly searchCache: TtlCache<LiteratureHit[]>;
  private readonly doiCache: TtlCache<LiteratureHit | null>;
  private readonly graphCache: TtlCache<LiteratureCitationGraph>;

  constructor(
    private readonly inner: LiteratureClient,
    private readonly now: () => number,
  ) {
    this.searchCache = new TtlCache<LiteratureHit[]>(SEARCH_CACHE_TTL_MS, SEARCH_CACHE_MAX_ENTRIES, now);
    this.doiCache = new TtlCache<LiteratureHit | null>(DOI_CACHE_TTL_MS, DOI_CACHE_MAX_ENTRIES, now);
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

  /** Cache identity of one search: mode/source + normalized query + requested limit. */
  private searchKey(query: string, options: LiteratureSearchOptions): string {
    const sources = normalizeLiteratureSources(options.sources);
    const source =
      sources.length > 0 ? "multi:" + sources.join(",") : (options.source ?? "auto");
    const limit = options.limit === undefined ? "default" : String(options.limit);
    return "search|" + source + "|" + query.trim().toLowerCase() + "|" + limit;
  }
}

