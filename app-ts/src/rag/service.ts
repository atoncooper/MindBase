import { config } from "../config/index.js";
import { createLogger } from "../logger.js";
import type { EmbeddingsClient } from "../llm/embeddings.js";
import type { PgVectorStore } from "./pgvector-store.js";
import { buildGrepSnippet, validateGrepRegex } from "./grep.js";
import { ingestCloudDocument, type CloudIngestDocument } from "./ingestion.js";
import type { NodeIngestOptions } from "./node-index.js";
import { Reranker } from "./rerank.js";
import type {
  CollectionStats,
  Document,
  EmbeddingCachePort,
  GrepFilter,
  GrepOutcome,
  RagFilter,
  RagNodeHit,
  SearchOutcome,
  VectorSearchOptions,
  VectorSearchResult,
} from "./types.js";

const log = createLogger("RAG");

/**
 * Thrown when a retrieval call carries no tenant scope. Callers must pass the
 * authenticated uid; "no scope" is never widened to "all rows". Deliberately a named
 * error (not an empty result) so HTTP/tool layers can turn it into an explicit 4xx /
 * tool message instead of a silent, unscoped answer.
 */
export class RagScopeRequiredError extends Error {
  readonly code = "RAG_SCOPE_REQUIRED";
  constructor(message = "检索被拒绝：缺少用户身份（uid），禁止跨用户检索云盘") {
    super(message);
    this.name = "RagScopeRequiredError";
  }
}

/** Cloud-drive document payload (same shape the shared ingestion core consumes). */
export type CloudContent = CloudIngestDocument;

/** Optional capabilities injected by the composition root. */
export interface RAGServiceOptions {
  /** Enables section-node indexing and coarse node routing for this service. */
  nodes?: NodeIngestOptions;
}

interface CachedSearch {
  readonly outcome: SearchOutcome;
  /** Candidate count recalled from the store (diagnostic log field). */
  readonly recall: number;
  readonly expiresAt: number;
}

/**
 * Bounded in-process cache for identical searches. Insertion order doubles as LRU
 * order; writes/deletes clear it so a freshly indexed document is never hidden
 * behind a stale result.
 */
class SearchResultCache {
  private readonly entries = new Map<string, CachedSearch>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;

  constructor(ttlMs: number, maxEntries: number) {
    this.ttlMs = Number.isFinite(ttlMs) ? Math.trunc(ttlMs) : 0;
    this.maxEntries = Number.isFinite(maxEntries) ? Math.trunc(maxEntries) : 0;
  }

  get(key: string): CachedSearch | undefined {
    if (this.ttlMs <= 0 || this.maxEntries <= 0) return undefined;
    const hit = this.entries.get(key);
    if (!hit) return undefined;
    if (hit.expiresAt <= Date.now()) {
      this.entries.delete(key);
      return undefined;
    }
    // Refresh LRU position.
    this.entries.delete(key);
    this.entries.set(key, hit);
    return hit;
  }

  set(key: string, entry: Omit<CachedSearch, "expiresAt">): void {
    if (this.ttlMs <= 0 || this.maxEntries <= 0) return;
    this.entries.set(key, { ...entry, expiresAt: Date.now() + this.ttlMs });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  clear(): void {
    this.entries.clear();
  }
}

function clamp(value: number, min: number, max: number): number {
  const upper = Math.max(min, max);
  return Math.min(Math.max(value, min), upper);
}

function positiveInt(value: unknown, fallback: number): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : fallback;
}

/** Non-negative integer setting (0 is meaningful for the over-recall lower bound). */
function nonNegativeInt(value: unknown, fallback: number): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : fallback;
}

/** Merge scoped and global chunk lists in rank order without duplicate chunk ids. */
function mergeDocLists(primary: Document[], fallback: Document[]): Document[] {
  const seen = new Set<string>();
  const out: Document[] = [];
  for (const list of [primary, fallback]) {
    for (const doc of list) {
      const key =
        doc.metadata.chunkId ||
        `${doc.metadata.uploadUuid ?? ""}:${doc.metadata.chunkIndex ?? ""}:${doc.text.slice(0, 64)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(doc);
    }
  }
  return out;
}

/** Case/punctuation/whitespace-insensitive text used for near-duplicate detection. */
function normalizeForSimilarity(text: string): string {
  return text.toLowerCase().replace(/\s+/g, "").replace(/[^\p{L}\p{N}]+/gu, "");
}

/** Jaccard similarity over character bigrams (0 for texts shorter than one bigram). */
function textSimilarity(a: string, b: string): number {
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return 0;
  const grams = (text: string): Set<string> => {
    const set = new Set<string>();
    for (let i = 0; i < text.length - 1; i += 1) set.add(text.slice(i, i + 2));
    return set;
  };
  const left = grams(a);
  const right = grams(b);
  let overlap = 0;
  for (const gram of left) {
    if (right.has(gram)) overlap += 1;
  }
  const union = left.size + right.size - overlap;
  return union === 0 ? 0 : overlap / union;
}

/**
 * Remove duplicate and over-represented chunks before context assembly:
 *  - exact chunkId duplicates (dense/lexical fusion and neighbor fetch can repeat),
 *  - near-duplicate text (overlapping chunk boundaries),
 *  - more than vector.dedupe.maxChunksPerDocument chunks of the same document.
 */
function dedupeDocuments(docs: Document[]): Document[] {
  if (!config.vector.dedupe.enabled) return docs;
  const maxPerDocument = Math.trunc(Number(config.vector.dedupe.maxChunksPerDocument) || 0);
  const minTextSimilarity = Number(config.vector.dedupe.minTextSimilarity) || 0;
  const kept: Document[] = [];
  const keptIds = new Set<string>();
  const keptTexts: string[] = [];
  const perDocument = new Map<string, number>();

  for (const doc of docs) {
    const chunkId = doc.metadata.chunkId ?? "";
    if (chunkId.length > 0 && keptIds.has(chunkId)) continue;
    const uploadUuid = doc.metadata.uploadUuid ?? "";
    if (maxPerDocument > 0 && uploadUuid.length > 0) {
      if ((perDocument.get(uploadUuid) ?? 0) >= maxPerDocument) continue;
    }
    const normalized = minTextSimilarity > 0 ? normalizeForSimilarity(doc.text) : "";
    if (minTextSimilarity > 0 && normalized.length > 0) {
      let duplicate = false;
      for (const keptText of keptTexts) {
        if (textSimilarity(normalized, keptText) >= minTextSimilarity) {
          duplicate = true;
          break;
        }
      }
      if (duplicate) continue;
    }
    if (chunkId.length > 0) keptIds.add(chunkId);
    if (uploadUuid.length > 0) perDocument.set(uploadUuid, (perDocument.get(uploadUuid) ?? 0) + 1);
    if (minTextSimilarity > 0) keptTexts.push(normalized);
    kept.push(doc);
  }
  return kept;
}

/**
 * RAGService (cloud-drive only): the Bilibili video corpus was removed together with
 * the Bilibili domain, so the single corpus is the injected pgvector cloud table.
 * - addCloudContent: delegates to the shared ingestion core (chunking → embedding →
 *   atomic version replace, idempotent; see ./ingestion.ts)
 * - search: adaptive over-recall (clamp(k*topNPerK, topNMin, topN) when rerank is
 *   enabled) → hybrid store retrieval (dense + lexical RRF) → rerank → dedupe →
 *   neighbor expansion → top-k, with a TTL/LRU result cache and a structured log line
 * - Degraded semantics: retrieval reports degraded=true (never a silent empty list)
 *   when the query embedding or the vector store fails; rerank failure falls back to
 *   the original order, truncated
 * - Tenant isolation (fail-closed): cloud chunks are uid-scoped by construction, so a
 *   search without a uid is REJECTED (never an unfiltered whole-table scan).
 */
export class RAGService {
  readonly embeddings: EmbeddingsClient;
  readonly cloudStore: PgVectorStore;
  private readonly reranker: Reranker;
  private readonly embeddingCache: EmbeddingCachePort | undefined;
  private readonly nodesOptions: NodeIngestOptions | undefined;
  private readonly resultCache: SearchResultCache;

  /**
   * Ports are injected by the composition root (llm gateway + pgvector store). The
   * optional chunk-embedding cache is forwarded to the ingestion core; the search
   * result cache is configured from vector.searchCacheTtlMs/searchCacheMaxEntries.
   */
  constructor(
    embeddings: EmbeddingsClient,
    cloudStore: PgVectorStore,
    embeddingCache?: EmbeddingCachePort,
    options?: RAGServiceOptions,
  ) {
    this.embeddings = embeddings;
    this.cloudStore = cloudStore;
    this.reranker = new Reranker();
    this.embeddingCache = embeddingCache;
    this.nodesOptions = options?.nodes;
    this.resultCache = new SearchResultCache(config.vector.searchCacheTtlMs, config.vector.searchCacheMaxEntries);
  }

  /** Writes a cloud-drive document (uid-scoped), returns the chunk count. */
  async addCloudContent(doc: CloudContent): Promise<number> {
    const deps = {
      embeddings: this.embeddings,
      store: this.cloudStore,
      ...(this.embeddingCache ? { embeddingCache: this.embeddingCache } : {}),
      ...(this.nodesOptions ? { nodes: this.nodesOptions } : {}),
    };
    const { chunks } = await ingestCloudDocument(deps, doc);
    this.invalidateAfterWrite();
    return chunks;
  }

  /**
   * Search the caller's cloud-drive chunks. uid is mandatory (tenant scope); the
   * optional uploadUuids narrows the query to specific files and excludeUploadUuid
   * drops one file from the result set. Returns degraded=true instead of an empty
   * list when retrieval itself failed.
   */
  async search(query: string, k = config.search.defaultK, filter: RagFilter = {}): Promise<SearchOutcome> {
    const uid = typeof filter.uid === "string" ? filter.uid.trim() : "";
    if (uid.length === 0) {
      throw new RagScopeRequiredError();
    }
    const requestedK = positiveInt(k, config.search.defaultK);
    const uploadUuids = filter.uploadUuids && filter.uploadUuids.length > 0 ? filter.uploadUuids : undefined;
    const excludeUploadUuid =
      typeof filter.excludeUploadUuid === "string" && filter.excludeUploadUuid.trim().length > 0
        ? filter.excludeUploadUuid.trim()
        : undefined;
    const rerankEnabled = config.rerank.enabled;
    const cacheKey = [
      uid,
      String(requestedK),
      query,
      (uploadUuids ?? []).join(","),
      excludeUploadUuid ?? "",
      rerankEnabled ? "rerank:on" : "rerank:off",
    ].join("|");

    const cached = this.resultCache.get(cacheKey);
    if (cached) {
      this.logSearch(uid, requestedK, cached.recall, cached.outcome, 0, true);
      return cached.outcome;
    }

    const startedAt = Date.now();
    const recallLimit = rerankEnabled
      ? clamp(
          requestedK * positiveInt(config.rerank.topNPerK, 3),
          nonNegativeInt(config.rerank.topNMin, 20),
          positiveInt(config.rerank.topN, 30),
        )
      : requestedK;

    let queryVector: number[];
    try {
      queryVector = await this.embeddings.embedQuery(query);
    } catch (err) {
      log.warn(
        `[RAG] query embedding failed, retrieval degraded: ${err instanceof Error ? err.message : String(err)}`,
      );
      this.logSearch(uid, requestedK, 0, { documents: [], degraded: true }, Date.now() - startedAt, false);
      return { documents: [], degraded: true };
    }

    const baseSearchOptions: VectorSearchOptions = {
      k: recallLimit,
      uid,
      queryText: query,
      ...(uploadUuids ? { uploadUuids } : {}),
      ...(excludeUploadUuid ? { excludeUploadUuid } : {}),
    };
    let found: VectorSearchResult;
    const routedNodes = await this.routeNodes(queryVector, query, uid, uploadUuids, excludeUploadUuid);
    const ranges = routedNodes
      .filter(
        (node) =>
          node.uploadUuid.length > 0 && Number.isFinite(node.chunkStart) && Number.isFinite(node.chunkEnd),
      )
      .map((node) => ({
        uploadUuid: node.uploadUuid,
        chunkStart: node.chunkStart,
        chunkEnd: node.chunkEnd,
      }));
    if (ranges.length > 0) {
      found = await this.cloudStore.search(queryVector, { ...baseSearchOptions, nodeRanges: ranges });
      const minHits = Math.min(requestedK, Math.max(1, positiveInt(config.vector.nodes.fallbackMinHits, 2)));
      if (found.degraded || found.docs.length < minHits) {
        const global = await this.cloudStore.search(queryVector, baseSearchOptions);
        if (!global.degraded) {
          found = found.degraded
            ? global
            : { docs: mergeDocLists(found.docs, global.docs), degraded: false };
        } else if (found.degraded) {
          found = global;
        }
      }
    } else {
      found = await this.cloudStore.search(queryVector, baseSearchOptions);
    }
    const recall = found.docs.length;
    let documents: Document[] = [];
    if (!found.degraded && recall > 0) {
      documents = rerankEnabled ? await this.reranker.rerank(query, found.docs, recallLimit) : found.docs;
      documents = dedupeDocuments(documents);
      if (config.vector.neighborExpansion.enabled) {
        documents = await this.cloudStore.expandNeighbors(documents, {
          radius: config.vector.neighborExpansion.radius,
          maxChunks: config.vector.neighborExpansion.maxChunks,
        });
      }
      documents = documents.slice(0, requestedK);
    }
    const outcome: SearchOutcome = { documents, degraded: found.degraded };
    if (!found.degraded) {
      this.resultCache.set(cacheKey, { outcome, recall });
    }
    this.logSearch(uid, requestedK, recall, outcome, Date.now() - startedAt, false);
    return outcome;
  }

  /**
   * Exact literal/regex search: document-level full parsed text first, then
   * legacy chunk bodies. uid is mandatory; uploadUuids/exclude use the same
   * tenant scope as search(). Supports offset/maxResults pagination and returns
   * totalMatches when the store reports totals.
   */
  async grep(pattern: string, filter: GrepFilter = {}): Promise<GrepOutcome> {
    const uid = typeof filter.uid === "string" ? filter.uid.trim() : "";
    if (uid.length === 0) throw new RagScopeRequiredError();
    const startedAt = Date.now();
    const query = typeof pattern === "string" ? pattern.trim() : "";
    if (query.length === 0) return { hits: [], degraded: false };
    const maxPatternChars = Math.max(1, Math.trunc(Number(config.search.grep.maxPatternChars) || 500));
    if (query.length > maxPatternChars) {
      throw new Error(`检索模式过长：上限 ${maxPatternChars} 字符`);
    }
    const regex = filter.regex === true;
    if (regex) {
      const invalid = validateGrepRegex(query);
      if (invalid !== null) throw new Error(`正则表达式无效：${invalid}`);
    }
    const uploadUuids = filter.uploadUuids && filter.uploadUuids.length > 0 ? filter.uploadUuids : undefined;
    const excludeUploadUuid =
      typeof filter.excludeUploadUuid === "string" && filter.excludeUploadUuid.trim().length > 0
        ? filter.excludeUploadUuid.trim()
        : undefined;
    const defaultMax = Math.max(1, Math.trunc(Number(config.search.grep.maxResults) || 20));
    const maxResults = clamp(positiveInt(filter.maxResults, defaultMax), 1, 100);
    const offsetRaw = Number(filter.offset);
    const offset = Number.isFinite(offsetRaw) ? clamp(Math.trunc(offsetRaw), 0, 10000) : 0;
    let result: Awaited<ReturnType<PgVectorStore["grep"]>>;
    try {
      result = await this.cloudStore.grep({
        uid,
        pattern: query,
        regex,
        maxResults,
        offset,
        ...(uploadUuids ? { uploadUuids } : {}),
        ...(excludeUploadUuid ? { excludeUploadUuid } : {}),
      });
    } catch (err) {
      log.warn(`[RAG] grep failed uid=${uid}: ${err instanceof Error ? err.message : String(err)}`);
      return { hits: [], degraded: true };
    }
    if (result.invalidPattern) {
      throw new Error("正则表达式无效：PostgreSQL 不支持该表达式语法");
    }
    if (result.degraded) return { hits: [], degraded: true };
    const snippetChars = Math.max(40, Math.trunc(Number(config.search.grep.maxSnippetChars) || 240));
    const hits: GrepOutcome["hits"] = [];
    let remaining = maxResults;
    const documents = Array.isArray(result.documents) ? result.documents : [];
    for (const doc of documents) {
      if (remaining <= 0) break;
      const { snippet } = buildGrepSnippet(doc.bodyText, query, regex, snippetChars);
      hits.push({
        uploadUuid: doc.uploadUuid,
        ...(doc.title !== undefined ? { title: doc.title } : {}),
        ...(Number.isFinite(doc.line) ? { line: Number(doc.line) } : {}),
        snippet,
      });
      remaining -= 1;
    }
    const rows = Array.isArray(result.rows) ? result.rows : [];
    for (const row of rows) {
      if (remaining <= 0) break;
      const { snippet, line } = buildGrepSnippet(row.bodyText, query, regex, snippetChars);
      hits.push({
        uploadUuid: row.uploadUuid,
        ...(row.chunkId ? { chunkId: row.chunkId } : {}),
        ...(row.chunkIndex !== undefined ? { chunkIndex: row.chunkIndex } : {}),
        ...(row.title !== undefined ? { title: row.title } : {}),
        ...(row.sectionTitle !== undefined ? { sectionTitle: row.sectionTitle } : {}),
        ...(row.sectionPath !== undefined ? { sectionPath: row.sectionPath } : {}),
        ...(line !== undefined ? { line } : {}),
        snippet,
      });
      remaining -= 1;
    }
    const totalDocuments =
      typeof result.totalDocumentMatches === "number"
        ? result.totalDocumentMatches
        : documents.length;
    const totalChunks =
      typeof result.totalChunkMatches === "number" ? result.totalChunkMatches : rows.length;
    const totalMatches = totalDocuments + totalChunks;
    const returnedSources = documents.length + rows.length;
    const truncated = hits.length >= maxResults || totalMatches > offset + returnedSources;
    log.info(
      `[RAG] grep uid=${uid} hits=${hits.length} total=${totalMatches} offset=${offset} regex=${regex} ms=${Date.now() - startedAt}`,
    );
    return {
      hits,
      degraded: false,
      ...(totalMatches > 0 ? { totalMatches } : {}),
      ...(truncated ? { truncated: true } : {}),
    };
  }

  private async routeNodes(
    queryVector: number[],
    query: string,
    uid: string,
    uploadUuids: string[] | undefined,
    excludeUploadUuid: string | undefined,
  ): Promise<RagNodeHit[]> {
    if (!this.nodesOptions || !config.vector.nodes.enabled) return [];
    const store = this.cloudStore as PgVectorStore & {
      searchNodes?: (
        vector: number[],
        opts: { k: number; uid: string; queryText: string; uploadUuids?: string[]; excludeUploadUuid?: string },
      ) => Promise<{ nodes: RagNodeHit[] }>;
    };
    if (typeof store.searchNodes !== "function") return [];
    try {
      const result = await store.searchNodes(queryVector, {
        k: positiveInt(config.vector.nodes.routeTopN, 8),
        uid,
        queryText: query,
        ...(uploadUuids ? { uploadUuids } : {}),
        ...(excludeUploadUuid ? { excludeUploadUuid } : {}),
      });
      return Array.isArray(result?.nodes) ? result.nodes : [];
    } catch (err) {
      log.warn(`[RAG] node routing failed, using global retrieval: ${err instanceof Error ? err.message : String(err)}`);
      return [];
    }
  }

  async deleteCloudVectors(uploadUuid: string): Promise<void> {
    await this.cloudStore.deleteByUploadUuid(uploadUuid);
    this.invalidateAfterWrite();
  }

  async getCollectionStats(): Promise<CollectionStats> {
    const stats = await this.cloudStore.getStats();
    return {
      table: this.cloudStore.table,
      totalChunks: stats.totalChunks,
      totalDocuments: stats.totalDocuments,
      available: stats.available,
    };
  }

  /** Writes/deletes clear the result cache and the cached statistics. */
  private invalidateAfterWrite(): void {
    this.resultCache.clear();
    this.cloudStore.invalidateStats();
  }

  private logSearch(
    uid: string,
    k: number,
    recall: number,
    outcome: SearchOutcome,
    elapsedMs: number,
    cached: boolean,
  ): void {
    const message =
      `[RAG] search uid=${uid} k=${k} recall=${recall} kept=${outcome.documents.length} ` +
      `rerank=${config.rerank.enabled ? "on" : "off"} ms=${elapsedMs} degraded=${outcome.degraded}` +
      (cached ? " cache=hit" : "");
    if (outcome.degraded) log.warn(message);
    else log.info(message);
  }
}
