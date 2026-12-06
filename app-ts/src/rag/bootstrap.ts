import { config } from "../config/index.js";
import { createLogger } from "../logger.js";
import type { MilvusConnection } from "../infra/milvus.js";
import { GatewayEmbeddings } from "../llm/embeddings.js";
import { MilvusStore } from "./milvus.js";
import { RAGService } from "./service.js";

const log = createLogger("RAG");

/**
 * RAG bootstrap: construction + startup wiring. Initialization lives here, NOT in the
 * service class — services contain business logic only.
 *
 * The Milvus connection is built by the composition root (infra/container) and
 * injected; null = not configured, which keeps the store in degraded mode (empty
 * results, no ingestion). The only corpus is the cloud drive (the cloud collection
 * of the injected connection); the Bilibili video collection was dropped together
 * with the Bilibili domain.
 * Dimension flow: probe the live embedding dimension FIRST, then create the store with
 * the probed dim; a mismatch against the configured dim rebuilds the collection
 * (in-store red-line guard) and requires re-ingestion. Degrade semantics: Milvus
 * unreachable → degraded mode (empty results); gateway unreachable → probe skipped.
 */
export async function createRAGService(milvus: MilvusConnection | null): Promise<RAGService> {
  const embeddings = new GatewayEmbeddings();

  let dim = milvus?.settings.dimension ?? 0;
  if (milvus) {
    try {
      const probed = await embeddings.probeDimension();
      if (probed !== dim) {
        log.error(
          `[RAG] RED LINE: embedding model "${config.embedding.model}" returns dim=${probed}, configured=${dim} — collection will be (re)created with dim=${probed} and MUST be fully re-ingested`,
        );
        dim = probed;
      }
    } catch (err) {
      log.warn(`[RAG] dimension probe skipped (gateway offline?): ${err instanceof Error ? err.message : err}`);
    }
  } else {
    log.warn("[RAG] milvus connection not configured — degraded mode (empty results, no ingestion)");
  }

  const rag = new RAGService(embeddings, new MilvusStore(milvus, { dimension: dim }));
  await rag.cloudStore.initialize();

  if (rag.cloudStore.wasRecreated) {
    log.error(
      `[RAG] collection ${rag.cloudStore.collection} was recreated — all stored vectors are gone; cloud documents must be re-ingested`,
    );
  }
  if (rag.cloudStore.available) {
    log.info(
      `[RAG] initialized collection=${rag.cloudStore.collection} dim=${dim} hybrid=${rag.cloudStore.hybrid}`,
    );
  }
  return rag;
}
