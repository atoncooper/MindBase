import { config } from "../config/index.js";
import { createLogger } from "../logger.js";
import { GatewayEmbeddings } from "../llm/embeddings.js";
import { MilvusStore } from "./milvus.js";
import { RAGService } from "./service.js";

const log = createLogger("RAG");

/**
 * RAG bootstrap: construction + startup wiring. Initialization lives here, NOT in the
 * service class — services contain business logic only.
 *
 * The only corpus is the cloud drive (collection config.milvus.cloudCollection); the
 * Bilibili video collection was dropped together with the Bilibili domain.
 * Dimension flow: probe the live embedding dimension FIRST, then create the store with
 * the probed dim; a mismatch against the configured dim rebuilds the collection
 * (in-store red-line guard) and requires re-ingestion. Degrade semantics: Milvus
 * unreachable → degraded mode (empty results); gateway unreachable → probe skipped.
 */
export async function createRAGService(): Promise<RAGService> {
  const embeddings = new GatewayEmbeddings();

  let dim = config.milvus.dimension;
  try {
    const probed = await embeddings.probeDimension();
    if (probed !== config.milvus.dimension) {
      log.error(
        `[RAG] RED LINE: embedding model "${config.embedding.model}" returns dim=${probed}, configured=${config.milvus.dimension} — collection will be (re)created with dim=${probed} and MUST be fully re-ingested`,
      );
      dim = probed;
    }
  } catch (err) {
    log.warn(`[RAG] dimension probe skipped (gateway offline?): ${err instanceof Error ? err.message : err}`);
  }

  const rag = new RAGService(embeddings, new MilvusStore(undefined, dim));
  await rag.cloudStore.initialize();

  if (rag.cloudStore.wasRecreated) {
    log.error(
      `[RAG] collection ${rag.cloudStore.collection} was recreated — all stored vectors are gone; cloud documents must be re-ingested`,
    );
  }
  if (rag.cloudStore.available) {
    log.info(
      `[RAG] initialized collection=${rag.cloudStore.collection} dim=${dim} hybrid=${config.milvus.hybridSearch}`,
    );
  }
  return rag;
}
