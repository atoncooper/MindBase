import {
  MilvusClient,
  DataType,
  FunctionType,
  type FieldType,
  type FunctionObject,
  type SearchResultData,
} from "@zilliz/milvus2-sdk-node";
import type { MilvusConnection } from "../infra/milvus.js";
import { createLogger } from "../logger.js";
import { partitionNameForMonth } from "../utils/datetime.js";
import { rrfMerge } from "./rrf.js";
import type { Document, DocumentMetadata } from "./types.js";

const log = createLogger("MILVUS");

/** One cloud-drive chunk row (the only RAG corpus since the Bilibili domain was dropped). */
export interface InsertRow {
  uploadUuid: string;
  uid: string;
  sourceType?: string;
  chunkIndex: number;
  chunkId: string;
  title?: string;
  sectionTitle?: string;
  contentType?: string;
  text: string;
  embedding: number[];
}

export interface SearchOptions {
  k: number;
  filterExpr?: string;
  partitionStart?: Date;
  partitionEnd?: Date;
  /** raw query text — required for the sparse/BM25 leg when hybrid search is on */
  queryText?: string;
}

/** Per-store view of the injected connection settings (constructor overrides applied). */
interface MilvusStoreSettings {
  collectionName: string;
  dimension: number;
  database: string;
  hybridSearch: boolean;
  indexType: string;
  metricType: string;
  nlist: number;
  nprobe: number;
  useMonthlyPartitions: boolean;
}

/**
 * Milvus vector store for the cloud-drive collection (standalone mind_base_ts database).
 * Degraded mode (empty results, never crash), delete-then-insert idempotency at the
 * service layer, monthly partitions, dimension guard.
 * hybridSearch adds a BM25 sparse field (server-side function) searched with the raw
 * query text; dense + sparse results are fused with RRF. Requires Milvus 2.5+.
 */
export class MilvusStore {
  private readonly client: MilvusClient | null;
  private readonly collectionName: string;
  private readonly dimension: number;
  private readonly settings: MilvusStoreSettings;
  private _available = false;
  private _wasRecreated = false;
  private initPromise: Promise<void> | null = null;

  /**
   * The infra connection is injected (null = Milvus not configured → degraded
   * mode: empty results, no ingestion). Overrides let the bootstrap recreate the
   * store with the embedding dimension probed at startup; the dimension vs
   * schema red-line guard still lives in initialize().
   */
  constructor(connection: MilvusConnection | null, overrides?: { collectionName?: string; dimension?: number }) {
    const base = connection?.settings;
    this.client = connection?.client ?? null;
    this.settings = {
      collectionName: overrides?.collectionName ?? base?.cloudCollection ?? "cloud_drive",
      dimension: overrides?.dimension ?? base?.dimension ?? 0,
      database: base?.database ?? "default",
      hybridSearch: base?.hybridSearch ?? false,
      indexType: base?.indexType ?? "IVF_FLAT",
      metricType: base?.metricType ?? "COSINE",
      nlist: base?.nlist ?? 1024,
      nprobe: base?.nprobe ?? 16,
      useMonthlyPartitions: base?.useMonthlyPartitions ?? false,
    };
    this.collectionName = this.settings.collectionName;
    this.dimension = this.settings.dimension;
  }

  get available(): boolean {
    return this._available;
  }

  get collection(): string {
    return this.collectionName;
  }

  /** true when initialize() dropped and recreated an existing incompatible collection */
  get wasRecreated(): boolean {
    return this._wasRecreated;
  }

  /** true when the collection schema carries the sparse BM25 field */
  get hybrid(): boolean {
    return this.settings.hybridSearch;
  }

  /** monthly partitioning for writes (searches scan every partition) */
  get useMonthlyPartitions(): boolean {
    return this.settings.useMonthlyPartitions;
  }

  /** Startup init: connect + create db/collection. Failed connect → degraded mode. */
  async initialize(): Promise<void> {
    this.initPromise ??= this.doInitialize();
    return this.initPromise;
  }

  private async doInitialize(): Promise<void> {
    const client = this.client;
    if (!client) {
      log.warn("[MILVUS] no connection configured, degraded mode (empty results, ingestion skipped)");
      return;
    }
    try {
      await client.createDatabase({ db_name: this.settings.database }).catch(() => undefined);
      await client.useDatabase({ db_name: this.settings.database }).catch(() => undefined);

      const has = await client.hasCollection({ collection_name: this.collectionName });
      if (!has.value) {
        await this.createCollection(client);
      } else {
        await this.validateOrRecreate(client);
      }
      this._available = true;
    } catch (err) {
      log.error(`[MILVUS] initialize failed, degraded mode: ${err instanceof Error ? err.message : err}`);
      this._available = false;
    }
  }

  /** Dimension red-line guard: mismatch → drop + recreate (the rebuild), never serve mismapped vectors. */
  private async validateOrRecreate(client: MilvusClient): Promise<void> {
    const desc = await client.describeCollection({ collection_name: this.collectionName });
    const embField = desc.schema?.fields?.find((f) => f.name === "embedding") as unknown as
      | Record<string, unknown>
      | undefined;
    const schemaDim = Number((embField?.params as Record<string, unknown> | undefined)?.dim ?? -1);
    if (schemaDim > 0 && schemaDim !== this.dimension) {
      log.error(
        `[MILVUS] RED LINE: collection ${this.collectionName} dim=${schemaDim} != ${this.dimension} — dropping and recreating (stored vectors are incompatible and must be re-ingested)`,
      );
      await client.dropCollection({ collection_name: this.collectionName });
      await this.createCollection(client);
      this._wasRecreated = true;
    }
  }

  private async createCollection(client: MilvusClient): Promise<void> {
    await client.createCollection({
      collection_name: this.collectionName,
      fields: this.buildSchema(),
      ...(this.hybrid
        ? {
            functions: [
              {
                name: "text_bm25",
                type: FunctionType.BM25,
                input_field_names: ["text"],
                output_field_names: ["sparse_embedding"],
              },
            ] as FunctionObject[],
          }
        : {}),
      index_params: [
        {
          field_name: "embedding",
          index_type: this.settings.indexType,
          metric_type: this.settings.metricType,
          params: { nlist: this.settings.nlist },
        },
        ...(this.hybrid
          ? [
              {
                field_name: "sparse_embedding",
                index_type: "SPARSE_INVERTED_INDEX",
                metric_type: "BM25",
              },
            ]
          : []),
      ],
      enable_dynamic_field: true,
    });
  }

  private buildSchema(): FieldType[] {
    return [
      { name: "id", data_type: DataType.Int64, is_primary_key: true, autoID: true },
      { name: "chunk_index", data_type: DataType.Int64 },
      { name: "chunk_id", data_type: DataType.VarChar, max_length: 128 },
      { name: "title", data_type: DataType.VarChar, max_length: 512 },
      { name: "source", data_type: DataType.VarChar, max_length: 32 },
      { name: "section_title", data_type: DataType.VarChar, max_length: 256 },
      { name: "content_type", data_type: DataType.VarChar, max_length: 32 },
      { name: "text", data_type: DataType.VarChar, max_length: 65535 },
      ...(this.hybrid
        ? [{ name: "sparse_embedding", data_type: DataType.SparseFloatVector } as FieldType]
        : []),
      { name: "embedding", data_type: DataType.FloatVector, dim: this.dimension },
      { name: "upload_uuid", data_type: DataType.VarChar, max_length: 64 },
      { name: "uid", data_type: DataType.Int64 },
      { name: "source_type", data_type: DataType.VarChar, max_length: 16 },
    ];
  }

  private outputFields(): string[] {
    return [
      "chunk_index",
      "chunk_id",
      "title",
      "source",
      "section_title",
      "content_type",
      "text",
      "upload_uuid",
      "uid",
      "source_type",
    ];
  }

  // ---------- Write ----------

  async insert(rows: InsertRow[], partitionDt?: Date): Promise<number> {
    if (!this.client || !this._available || rows.length === 0) return 0;
    const partitionName = partitionDt ? this.partitionNameFor(partitionDt) : undefined;
    if (partitionName) await this.ensurePartition(partitionName);
    try {
      await this.client.insert({
        collection_name: this.collectionName,
        ...(partitionName ? { partition_name: partitionName } : {}),
        data: rows.map((r) => ({
          upload_uuid: r.uploadUuid,
          uid: r.uid,
          source_type: r.sourceType ?? "document",
          chunk_index: r.chunkIndex,
          chunk_id: r.chunkId,
          title: r.title ?? "",
          source: "",
          section_title: r.sectionTitle ?? "",
          content_type: r.contentType ?? "content",
          text: r.text,
          embedding: r.embedding,
        })),
      });
      await this.client.flush({ collection_names: [this.collectionName] });
      return rows.length;
    } catch (err) {
      log.error(`[MILVUS] insert failed: ${err instanceof Error ? err.message : err}`);
      return 0;
    }
  }

  async deleteByFilter(filterExpr: string, partitionDt?: Date): Promise<void> {
    if (!this.client || !this._available) return;
    try {
      await this.client.delete({
        collection_name: this.collectionName,
        filter: filterExpr,
        ...(partitionDt ? { partition_name: this.partitionNameFor(partitionDt) } : {}),
      });
    } catch (err) {
      log.error(`[MILVUS] delete failed: ${err instanceof Error ? err.message : err}`);
    }
  }

  // ---------- Search ----------

  async search(queryVector: number[], opts: SearchOptions): Promise<Document[]> {
    if (!this.client || !this._available) return [];
    const fields = this.outputFields();
    const partitionNames = this.partitionRange(opts.partitionStart, opts.partitionEnd);

    const runDense = () =>
      this.client!.search({
        collection_name: this.collectionName,
        ...(partitionNames.length > 0 ? { partition_names: partitionNames } : {}),
        ...(opts.filterExpr ? { filter: opts.filterExpr } : {}),
        anns_field: "embedding",
        data: [queryVector] as unknown as SearchResultData,
        limit: opts.k,
        output_fields: fields,
        search_params: {
          metric_type: this.settings.metricType,
          params: { nprobe: this.settings.nprobe },
        },
      });

    // sparse leg: Milvus 2.5 full-text search accepts the raw query text on the
    // BM25 function field — no client-side sparse embedding needed
    const runSparse = () =>
      this.client!.search({
        collection_name: this.collectionName,
        ...(partitionNames.length > 0 ? { partition_names: partitionNames } : {}),
        ...(opts.filterExpr ? { filter: opts.filterExpr } : {}),
        anns_field: "sparse_embedding",
        data: [opts.queryText ?? ""] as unknown as SearchResultData,
        limit: opts.k,
        output_fields: fields,
        search_params: { metric_type: "BM25", params: { drop_ratio_search: 0.2 } },
      });

    try {
      if (!this.hybrid || !opts.queryText) {
        const res = await runDense();
        return this.mapHits(res.results ?? []);
      }
      const [dense, sparse] = await Promise.all([
        runDense().then((r) => this.mapHits(r.results ?? [])),
        runSparse()
          .then((r) => this.mapHits(r.results ?? []))
          .catch((err) => {
            log.warn(`[MILVUS] sparse leg failed, dense-only: ${err instanceof Error ? err.message : err}`);
            return [] as Document[];
          }),
      ]);
      if (sparse.length === 0) return dense;
      return rrfMerge(dense, sparse);
    } catch (err) {
      log.error(`[MILVUS] search failed: ${err instanceof Error ? err.message : err}`);
      return [];
    }
  }

  private mapHits(hits: Array<Record<string, unknown>>): Document[] {
    return hits.map((m) => {
      const metadata: DocumentMetadata = {
        chunkId: String(m.chunk_id ?? ""),
        chunkIndex: m.chunk_index !== undefined ? Number(m.chunk_index) : undefined,
        title: (m.title as string) || undefined,
        sectionTitle: (m.section_title as string) || undefined,
        contentType: (m.content_type as string) || undefined,
        uploadUuid: (m.upload_uuid as string) || undefined,
        uid: m.uid !== undefined ? String(m.uid) : undefined,
        sourceType: (m.source_type as string) || undefined,
      };
      return {
        text: String(m.text ?? ""),
        score: typeof m.score === "number" ? m.score : undefined,
        metadata,
      };
    });
  }

  // ---------- Stats ----------

  async getStats(): Promise<{ totalChunks: number; totalDocuments: number; available: boolean }> {
    if (!this.client || !this._available) {
      return { totalChunks: 0, totalDocuments: 0, available: false };
    }
    try {
      const stats = await this.client.getCollectionStatistics({ collection_name: this.collectionName });
      const totalChunks = Number(stats.data?.row_count ?? 0);
      let totalDocuments = 0;
      if (totalChunks > 0) {
        const res = await this.client.query({
          collection_name: this.collectionName,
          filter: 'upload_uuid != ""',
          output_fields: ["upload_uuid"],
          limit: 16384,
        });
        totalDocuments = new Set((res.data ?? []).map((r) => (r as Record<string, unknown>).upload_uuid)).size;
      }
      return { totalChunks, totalDocuments, available: true };
    } catch (err) {
      log.error(`[MILVUS] stats failed: ${err instanceof Error ? err.message : err}`);
      return { totalChunks: 0, totalDocuments: 0, available: false };
    }
  }

  // ---------- Filter expression ----------

  buildFilterExpr(filters: Record<string, string[] | string | number>): string {
    const parts: string[] = [];
    for (const [key, value] of Object.entries(filters)) {
      if (Array.isArray(value)) {
        if (value.length === 0) continue;
        const capped = value.slice(0, 1000).map((v) => `"${escapeExpr(v)}"`);
        parts.push(`${key} in [${capped.join(", ")}]`);
      } else if (typeof value === "number") {
        parts.push(`${key} == ${value}`);
      } else if (value) {
        parts.push(`${key} == "${escapeExpr(value)}"`);
      }
    }
    return parts.join(" && ");
  }

  // ---------- Partitions ----------

  private partitionNameFor(dt: Date): string {
    return partitionNameForMonth(dt);
  }

  private partitionRange(start?: Date, end?: Date): string[] {
    if (!start && !end) return [];
    const s = start ?? end!;
    const e = end ?? start!;
    const names: string[] = [];
    const cur = new Date(Date.UTC(s.getUTCFullYear(), s.getUTCMonth(), 1));
    while (cur <= e) {
      names.push(this.partitionNameFor(cur));
      cur.setUTCMonth(cur.getUTCMonth() + 1);
      if (names.length > 60) break;
    }
    return names;
  }

  private async ensurePartition(name: string): Promise<void> {
    if (!this.client) return;
    try {
      const has = await this.client.hasPartition({ collection_name: this.collectionName, partition_name: name });
      if (!has.value) {
        await this.client.createPartition({ collection_name: this.collectionName, partition_name: name });
      }
    } catch (err) {
      log.warn(`[MILVUS] ensure partition failed: ${err instanceof Error ? err.message : err}`);
    }
  }
}

function escapeExpr(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}
