import { createLogger } from "../logger.js";
import type { EmbeddingsClient } from "../llm/embeddings.js";
import type { PgVectorStore } from "./pgvector-store.js";
import { SemanticChunker } from "./chunking.js";
import { chunkTextHash } from "./embedding-cache.js";
import { prepareSectionNodes, type NodeIngestOptions } from "./node-index.js";
import type {
  EmbeddingCachePort,
  InsertDocumentRow,
  InsertNodeRow,
  InsertRow,
  NodeSummaryRow,
} from "./types.js";

/**
 * Shared cloud-document ingestion core (chunk → embed → atomic version switch).
 *
 * This is the ONE write path for the cloud-drive RAG corpus, consumed by:
 *  - RAGService.addCloudContent (agent-side write entry),
 *  - the /internal/rag/ingest M2M face (app-cloud vector pipeline),
 *  - the rag-eval ingestor (same core, independent evaluation table).
 *
 * Keeping it a free function (not a service method) means the evaluation and the
 * production path can never drift into two different chunking/versioning rules.
 *
 * Atomic reindex: replaceDocument() deletes the previous version and inserts the
 * new one in a SINGLE transaction. A failed write must never erase the previous
 * searchable index, and a crash can never leave two searchable versions at once
 * (the old insert-then-delete order had both windows).
 *
 * Embedding cost: every chunk's embedding text is hashed (sha256). With an
 * injected cache, unchanged chunks (re-indexed documents, shared boilerplate)
 * reuse the stored vector and only cache misses are sent to the gateway; the
 * cache is best-effort, so a lookup/store failure only logs a warning and the
 * ingestion still embeds everything it needs.
 */
const log = createLogger("RAG");

/** One cloud-drive document to ingest (uid-scoped). */
export interface CloudIngestDocument {
  uploadUuid: string;
  uid: string;
  title: string;
  content: string;
  /** app-cloud content hash when available; falls back to sha256(content). */
  contentHash?: string;
  sourceType?: string;
  /** Parsed outline headings (PDF bookmarks / DOCX headings / Markdown). */
  outline?: string | null;
  /** Document-level title used for intro/content-type metadata. */
  pageTitle?: string | null;
}

/** Injected ports: the LLM-gateway embeddings client and the cloud pgvector store. */
export interface CloudIngestDeps {
  embeddings: EmbeddingsClient;
  store: PgVectorStore;
  /** Optional chunk-level embedding reuse cache (absent = always embed). */
  embeddingCache?: EmbeddingCachePort;
  /** Section-node index options (absent = skip section nodes for this ingest). */
  nodes?: NodeIngestOptions;
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Resolve one vector per chunk, in chunk order.
 *
 * Identical embedding texts are embedded once (first-seen order), cache hits
 * skip the gateway entirely, and freshly embedded vectors are written back to
 * the cache. Cache failures degrade to "embed the misses" — they never abort an
 * ingest, because the cache only removes work rather than changing the result.
 */
async function resolveVectors(
  deps: CloudIngestDeps,
  texts: string[],
  hashes: string[],
): Promise<number[][]> {
  // Unique keys in first-seen order: repeated text is embedded once.
  const textByHash = new Map<string, string>();
  const uniqueHashes: string[] = [];
  for (let i = 0; i < hashes.length; i++) {
    const hash = hashes[i];
    if (textByHash.has(hash)) continue;
    textByHash.set(hash, texts[i]);
    uniqueHashes.push(hash);
  }

  let cached = new Map<string, number[]>();
  const cache = deps.embeddingCache;
  if (cache?.enabled) {
    try {
      cached = await cache.lookup(uniqueHashes);
    } catch (err) {
      log.warn(`[RAG] embedding cache lookup failed, embedding all chunks: ${messageOf(err)}`);
    }
  }

  const missingHashes = uniqueHashes.filter((hash) => !cached.has(hash));
  const embedded = new Map<string, number[]>();
  if (missingHashes.length > 0) {
    const missingTexts = missingHashes.map((hash) => textByHash.get(hash) as string);
    const vectors = await deps.embeddings.embedDocuments(missingTexts);
    if (vectors.length !== missingTexts.length) {
      throw new Error(`embedding 数量不一致：待嵌入=${missingTexts.length} vectors=${vectors.length}`);
    }
    missingHashes.forEach((hash, i) => embedded.set(hash, vectors[i]));
    if (cache?.enabled && cache && embedded.size > 0) {
      try {
        await cache.store([...embedded.entries()].map(([hash, embedding]) => ({ hash, embedding })));
      } catch (err) {
        log.warn(`[RAG] embedding cache store failed (ingest continues): ${messageOf(err)}`);
      }
    }
  }

  return hashes.map((hash, i) => {
    const vector = cached.get(hash) ?? embedded.get(hash);
    if (!vector) throw new Error(`embedding 缺失：chunk=${i} hash=${hash}`);
    return vector;
  });
}

/**
 * Write one cloud document's chunks into the cloud vector table.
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
  const contentVersion = doc.contentHash?.trim() || chunkTextHash(content);

  const texts = usable.map((c) => c.embeddingText);
  const hashes = texts.map(chunkTextHash);
  const vectors = await resolveVectors(deps, texts, hashes);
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
    bodyText: c.displayText,
    sectionPath: c.sectionPath || undefined,
    contentType: c.contentType,
    text: c.embeddingText,
    embedding: vectors[i],
  }));

  let nodeRows: InsertNodeRow[] | undefined;
  if (deps.nodes) {
    try {
      let oldSummaries: NodeSummaryRow[] = [];
      const store = deps.store as PgVectorStore & {
        loadNodeSummaries?: (uploadUuid: string, uid?: string) => Promise<NodeSummaryRow[]>;
      };
      if (typeof store.loadNodeSummaries === "function") {
        oldSummaries = await store.loadNodeSummaries(doc.uploadUuid, doc.uid);
      }
      nodeRows = await prepareSectionNodes({
        uploadUuid: doc.uploadUuid,
        uid: doc.uid,
        title: doc.title,
        contentVersion,
        chunks: usable,
        embeddings: deps.embeddings,
        ...(deps.embeddingCache ? { embeddingCache: deps.embeddingCache } : {}),
        nodes: deps.nodes,
        oldSummaries,
      });
    } catch (err) {
      log.warn(
        `[RAG] node preparation failed upload=${doc.uploadUuid}, writing chunks only: ${messageOf(err)}`,
      );
      nodeRows = [];
    }
  }

  const documentRow: InsertDocumentRow = {
    uid: doc.uid,
    uploadUuid: doc.uploadUuid,
    title: doc.title,
    contentVersion,
    bodyText: content.replace(/\r\n?/gu, "\n"),
  };
  const written = await deps.store.replaceDocument(rows, nodeRows, documentRow);
  if (written !== rows.length) {
    throw new Error(`云盘索引写入不完整：written=${written} expected=${rows.length}`);
  }
  log.info(
    `[RAG] ingest_cloud_document upload=${doc.uploadUuid} uid=${doc.uid} chunks=${written} cache=${deps.embeddingCache?.enabled ? "on" : "off"}`,
  );
  return { chunks: written };
}
