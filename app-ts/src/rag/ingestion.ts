import { createLogger } from "../logger.js";
import type { EmbeddingsClient } from "../llm/embeddings.js";
import type { InsertRow, MilvusStore } from "./milvus.js";
import { SemanticChunker } from "./chunking.js";

/**
 * Shared cloud-document ingestion core (chunk → embed → versioned write).
 *
 * This is the ONE write path for the cloud-drive RAG corpus, consumed by:
 *  - RAGService.addCloudContent (agent-side write entry),
 *  - the /internal/rag/ingest M2M face (app-cloud vector pipeline),
 *  - the rag-eval ingestor (same core, independent evaluation collection).
 *
 * Keeping it a free function (not a service method) means the evaluation and the
 * production path can never drift into two different chunking/versioning rules.
 *
 * Versioned reindex: the new version is inserted FIRST, old versions are deleted
 * only after the write succeeded. A failed insert must never erase the previous
 * searchable index (the old delete-then-insert order did exactly that), which
 * also makes a retried ingest idempotent.
 */
const log = createLogger("RAG");

/** One cloud-drive document to ingest (uid-scoped). */
export interface CloudIngestDocument {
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

/** Injected ports: the LLM-gateway embeddings client and the cloud Milvus store. */
export interface CloudIngestDeps {
  embeddings: EmbeddingsClient;
  store: MilvusStore;
}

/**
 * Write one cloud document's chunks into the cloud collection.
 * Returns the number of chunks actually written (0 = content too short / no
 * embedding-able chunk). Throws when the write is incomplete, so callers can map
 * a failed indexing run to an explicit error instead of silently serving an
 * empty document.
 */
export async function ingestCloudDocument(
  deps: CloudIngestDeps,
  doc: CloudIngestDocument,
): Promise<{ chunks: number }> {
  const content = doc.content?.trim() ?? "";
  if (content.length < 10) return { chunks: 0 };

  const chunker = new SemanticChunker();
  const chunks = chunker.chunk(content, doc.title, doc.pageTitle ?? null, doc.outline ?? null);
  const usable = chunks.filter((c) => c.embeddingText.length > 5);
  if (usable.length === 0) return { chunks: 0 };

  const vectors = await deps.embeddings.embedDocuments(usable.map((c) => c.embeddingText));
  if (vectors.length !== usable.length) {
    throw new Error(`embedding 数量不一致：chunks=${usable.length} vectors=${vectors.length}`);
  }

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
  const written = await deps.store.insert(rows, deps.store.useMonthlyPartitions ? new Date() : undefined);
  if (written !== rows.length) {
    throw new Error(`云盘索引写入不完整：written=${written} expected=${rows.length}`);
  }
  // Best-effort cleanup; if it fails, the new version is already searchable and
  // a later reindex retries the cleanup.
  await deps.store.deleteByFilter(`upload_uuid == "${doc.uploadUuid}" && chunk_id not like "${prefix}%"`);
  log.info(`[RAG] ingest_cloud_document upload=${doc.uploadUuid} uid=${doc.uid} chunks=${written}`);
  return { chunks: written };
}
