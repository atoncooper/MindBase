import { config } from "../config/index.js";
import { createLogger } from "../logger.js";
import type { PostgresConnection } from "../infra/postgres.js";
import { GatewayEmbeddings } from "../llm/embeddings.js";
import { isAiGatewayConfigured } from "../llm/provider.js";
import { ChunkEmbeddingCache } from "./embedding-cache.js";
import { createGatewayNodeSummarizer } from "./node-index.js";
import { PgVectorStore } from "./pgvector-store.js";
import { RAGService } from "./service.js";

const log = createLogger("RAG");

/**
 * RAG bootstrap: construction + startup wiring. Initialization lives here, NOT in the
 * service class — services contain business logic only.
 *
 * The PostgreSQL connection is built by the composition root (infra/container) and
 * injected; null = not configured, which keeps the store in degraded mode (empty
 * results, no ingestion). The only corpus is the cloud drive (single pgvector table;
 * the Bilibili video collection was dropped together with the Bilibili domain).
 * Dimension flow: probe the live embedding dimension FIRST, then create the store with
 * the probed dim; a mismatch against the configured dim rebuilds the table (in-store
 * red-line guard) and requires re-ingestion. Degrade semantics: PostgreSQL
 * unreachable → degraded mode (empty results); gateway unreachable → probe skipped
 * and config.embedding.dimension is used.
 */
export async function createRAGService(postgres: PostgresConnection | null): Promise<RAGService> {
  const embeddings = new GatewayEmbeddings();

  let dim = config.embedding.dimension;
  if (postgres) {
    try {
      const probed = await embeddings.probeDimension();
      if (probed !== dim) {
        log.error(
          `[RAG] RED LINE: embedding model "${config.embedding.model}" returns dim=${probed}, configured=${dim} — vector table will be (re)created with dim=${probed} and MUST be fully re-ingested`,
        );
      }
      dim = probed;
    } catch (err) {
      log.warn(`[RAG] dimension probe skipped (gateway offline?): ${err instanceof Error ? err.message : err}`);
    }
  } else {
    log.warn("[RAG] postgres connection not configured — degraded mode (empty results, no ingestion)");
  }

  const store = new PgVectorStore(postgres, { dimension: dim });
  await store.initialize();

  if (store.wasRecreated) {
    log.error(
      `[RAG] vector table ${store.table} was recreated — all stored vectors are gone; cloud documents must be re-ingested`,
    );
  }

  // Chunk-level embedding reuse is optional: it only removes gateway calls and
  // never changes retrieval results, so a disabled/failed cache is harmless.
  let embeddingCache: ChunkEmbeddingCache | undefined;
  if (postgres && config.embedding.chunkCacheEnabled) {
    const cache = new ChunkEmbeddingCache(postgres, { model: config.embedding.model, dimension: dim });
    await cache.initialize();
    if (cache.enabled) embeddingCache = cache;
  }

  const nodesEnabled = Boolean(config.vector.nodes?.enabled);
  const nodeSummarizer =
    nodesEnabled && isAiGatewayConfigured() ? createGatewayNodeSummarizer() : undefined;
  if (nodesEnabled && !nodeSummarizer) {
    log.warn("[RAG] node summaries disabled (AI gateway key missing); section nodes still route by title/body");
  }
  const rag = new RAGService(
    embeddings,
    store,
    embeddingCache,
    nodesEnabled ? { nodes: nodeSummarizer ? { summarizer: nodeSummarizer } : {} } : undefined,
  );
  if (store.available) {
    log.info(
      `[RAG] initialized store=pgvector table=${store.table} dim=${dim} lexical=${config.vector.lexical.enabled} embeddingCache=${embeddingCache !== undefined} nodes=${nodesEnabled} nodeSummary=${nodeSummarizer !== undefined}`,
    );
  }
  return rag;
}
