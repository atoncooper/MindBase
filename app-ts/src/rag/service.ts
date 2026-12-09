import { config } from "../config/index.js";
import type { EmbeddingsClient } from "../llm/embeddings.js";
import { MilvusStore } from "./milvus.js";
import { ingestCloudDocument, type CloudIngestDocument } from "./ingestion.js";
import { Reranker } from "./rerank.js";
import type { CollectionStats, Document, RagFilter } from "./types.js";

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

/**
 * RAGService (cloud-drive only): the Bilibili video corpus was removed together with
 * the Bilibili domain, so the single collection is the injected Milvus cloud collection.
 * - addCloudContent: delegates to the shared ingestion core (chunking → embedding →
 *   insert new version → clean old, idempotent; see ./ingestion.ts)
 * - search: over-recall (k→topN when rerank is enabled) → cloud store retrieval →
 *   rerank → top_k
 * - Degraded semantics: empty results when Milvus is unavailable; on rerank failure
 *   fall back to the original order, truncated
 * - Tenant isolation (fail-closed): cloud chunks are uid-scoped by construction, so a
 *   search without a uid is REJECTED (never an unfiltered whole-collection scan).
 */
export class RAGService {
  readonly embeddings: EmbeddingsClient;
  readonly cloudStore: MilvusStore;
  private readonly reranker: Reranker;

  /** Both ports are injected by the composition root (llm gateway + Milvus store). */
  constructor(embeddings: EmbeddingsClient, cloudStore: MilvusStore) {
    this.embeddings = embeddings;
    this.cloudStore = cloudStore;
    this.reranker = new Reranker();
  }

  /** Writes a cloud-drive document (uid-scoped), returns the chunk count. */
  async addCloudContent(doc: CloudContent): Promise<number> {
    const { chunks } = await ingestCloudDocument(
      { embeddings: this.embeddings, store: this.cloudStore },
      doc,
    );
    return chunks;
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

  private buildCloudFilter(filter: RagFilter): string {
    const parts: string[] = [`uid == ${filter.uid ?? 0}`];
    if (filter.uploadUuids && filter.uploadUuids.length > 0) {
      parts.push(this.cloudStore.buildFilterExpr({ upload_uuid: filter.uploadUuids }));
    }
    return parts.join(" && ");
  }
}
