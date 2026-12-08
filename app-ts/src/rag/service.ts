import { config } from "../config/index.js";
import { createLogger } from "../logger.js";
import type { EmbeddingsClient } from "../llm/embeddings.js";
import { MilvusStore, type InsertRow } from "./milvus.js";
import { SemanticChunker } from "./chunking.js";
import { Reranker } from "./rerank.js";
import type { CollectionStats, Document, RagFilter } from "./types.js";

/**
 * RAGService (cloud-drive only): the Bilibili video corpus was removed together with
 * the Bilibili domain, so the single collection is the injected Milvus cloud collection.
 * - addCloudContent: chunking → embedding → insert new version → clean old (idempotent)
 * - search: over-recall (k→topN when rerank is enabled) → cloud store retrieval →
 *   rerank → top_k
 * - Degraded semantics: empty results when Milvus is unavailable; on rerank failure
 *   fall back to the original order, truncated
 * - Tenant isolation (fail-closed): cloud chunks are uid-scoped by construction, so a
 *   search without a uid is REJECTED (never an unfiltered whole-collection scan).
 */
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

/** Cloud-drive document payload. */
export interface CloudContent {
  uploadUuid: string;
  uid: string;
  title: string;
  content: string;
  sourceType?: string;
  /** Parsed outline headings (PDF bookmarks / DOCX headings / Markdown). */
  outline?: string | null;
  /** Document-level title used for intro/content-type metadata. */
  pageTitle?: string | null;
}

export class RAGService {
  readonly embeddings: EmbeddingsClient;
  readonly cloudStore: MilvusStore;
  private readonly chunker: SemanticChunker;
  private readonly reranker: Reranker;

  /** Both ports are injected by the composition root (llm gateway + Milvus store). */
  constructor(embeddings: EmbeddingsClient, cloudStore: MilvusStore) {
    this.embeddings = embeddings;
    this.cloudStore = cloudStore;
    this.chunker = new SemanticChunker();
    this.reranker = new Reranker();
  }

  /** Writes a cloud-drive document (uid-scoped), returns the chunk count. */
  async addCloudContent(doc: CloudContent): Promise<number> {
    const content = doc.content?.trim() ?? "";
    if (content.length < 10) return 0;

    const chunks = this.chunker.chunk(content, doc.title, doc.pageTitle ?? null, doc.outline ?? null);
    const usable = chunks.filter((c) => c.embeddingText.length > 5);
    if (usable.length === 0) return 0;

    const vectors = await this.embeddings.embedDocuments(usable.map((c) => c.embeddingText));
    if (vectors.length !== usable.length) {
      throw new Error(`embedding 数量不一致：chunks=${usable.length} vectors=${vectors.length}`);
    }

    // Versioned reindex: insert the new version FIRST, delete old versions only
    // after the write succeeded. A failed insert must never erase the previous
    // searchable index (the old delete-then-insert order did exactly that).
    const version = Date.now();
    const prefix = `${doc.uploadUuid}:${version}:`;
    const rows: InsertRow[] = usable.map((c, i) => ({
      uploadUuid: doc.uploadUuid,
      uid: doc.uid,
      sourceType: doc.sourceType ?? "document",
      chunkIndex: i,
      chunkId: prefix + i,
      title: doc.title,
      sectionTitle: c.sectionTitle || undefined,
      contentType: c.contentType,
      text: c.embeddingText,
      embedding: vectors[i],
    }));
    const written = await this.cloudStore.insert(rows, this.partitionDt());
    if (written !== rows.length) {
      throw new Error(`云盘索引写入不完整：written=${written} expected=${rows.length}`);
    }
    // Best-effort cleanup; if it fails, the new version is already searchable
    // and a later reindex retries the cleanup.
    await this.cloudStore.deleteByFilter(
      `upload_uuid == "${doc.uploadUuid}" && chunk_id not like "${prefix}%"`,
    );
    log.info(`[RAG] add_cloud_content upload=${doc.uploadUuid} uid=${doc.uid} chunks=${written}`);
    return written;
  }

  /**
   * Search the caller's cloud-drive chunks. uid is mandatory (tenant scope); the
   * optional uploadUuids narrows the query to specific files. Results are reranked
   * before the top-k cut.
   */
  async search(query: string, k = config.search.defaultK, filter: RagFilter = {}): Promise<Document[]> {
    const uid = typeof filter.uid === "string" ? filter.uid.trim() : "";
    if (uid.length === 0) {
      throw new RagScopeRequiredError();
    }
    const effectiveK = config.rerank.enabled ? Math.max(config.rerank.topN, k) : k;

    const [queryVector] = await this.embeddings.embedDocuments([query]);
    const docs = await this.cloudStore.search(queryVector, {
      k: effectiveK,
      filterExpr: this.buildCloudFilter({ ...filter, uid }),
      queryText: query,
    });

    return config.rerank.enabled && docs.length > 0
      ? (await this.reranker.rerank(query, docs, k)).slice(0, k)
      : docs.slice(0, k);
  }

  async deleteCloudVectors(uploadUuid: string): Promise<void> {
    await this.cloudStore.deleteByFilter(`upload_uuid == "${uploadUuid}"`);
  }

  async getCollectionStats(): Promise<CollectionStats> {
    const stats = await this.cloudStore.getStats();
    return {
      collectionName: this.cloudStore.collection,
      totalChunks: stats.totalChunks,
      totalDocuments: stats.totalDocuments,
      available: stats.available,
    };
  }

  /** monthly partition for writes when enabled; search stays unpartitioned (scans all) */
  private partitionDt(): Date | undefined {
    return this.cloudStore.useMonthlyPartitions ? new Date() : undefined;
  }

  private buildCloudFilter(filter: RagFilter): string {
    const parts: string[] = [`uid == ${filter.uid ?? 0}`];
    if (filter.uploadUuids && filter.uploadUuids.length > 0) {
      parts.push(this.cloudStore.buildFilterExpr({ upload_uuid: filter.uploadUuids }));
    }
    return parts.join(" && ");
  }
}
