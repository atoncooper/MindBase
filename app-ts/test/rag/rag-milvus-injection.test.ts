import { describe, it, expect } from "vitest";
import type { MilvusClient } from "@zilliz/milvus2-sdk-node";
import type { MilvusConnection, MilvusSettings } from "../../src/infra/milvus.js";
import { MilvusStore } from "../../src/rag/milvus.js";

const settings = (over: Partial<MilvusSettings> = {}): MilvusSettings => ({
  database: "mind_base_ts",
  cloudCollection: "cloud_drive",
  dimension: 16,
  hybridSearch: false,
  indexType: "IVF_FLAT",
  metricType: "COSINE",
  nlist: 1024,
  nprobe: 16,
  useMonthlyPartitions: true,
  ...over,
});

interface FakeCall {
  op: string;
  args?: Record<string, unknown>;
}

function fakeClient(): { client: MilvusClient; calls: FakeCall[]; dbs: string[] } {
  const calls: FakeCall[] = [];
  const dbs: string[] = [];
  const client = {
    createDatabase: async (args: { db_name: string }) => {
      calls.push({ op: "createDatabase" });
      dbs.push(args.db_name);
      return {};
    },
    useDatabase: async (args: { db_name: string }) => {
      calls.push({ op: "useDatabase" });
      dbs.push(args.db_name);
      return {};
    },
    hasCollection: async () => ({ value: false }),
    createCollection: async (args: Record<string, unknown>) => {
      calls.push({ op: "createCollection", args });
      return {};
    },
  };
  return { client: client as unknown as MilvusClient, calls, dbs };
}

/**
 * rag/milvus now consumes an injected infra MilvusConnection: no config read,
 * no client construction. These tests pin the adaptation contract:
 *  - null connection = degraded store (empty results, no SDK calls)
 *  - collection/dimension/index/hybrid/partition settings come from the
 *    injected connection (+ the bootstrap dimension override)
 */
describe("rag milvus store with injected connection", () => {
  it("runs degraded when no connection is injected", async () => {
    const store = new MilvusStore(null);
    await store.initialize();
    expect(store.available).toBe(false);
    expect(store.hybrid).toBe(false);
    expect(store.useMonthlyPartitions).toBe(false);
    expect(await store.search([0.1, 0.2], { k: 3 })).toEqual([]);
    expect(
      await store.insert([
        { uploadUuid: "u1", uid: "1", chunkIndex: 0, chunkId: "u1:0", text: "hello", embedding: [0.1] },
      ]),
    ).toBe(0);
    await store.deleteByFilter("uid == 1");
    expect(await store.getStats()).toEqual({ totalChunks: 0, totalDocuments: 0, available: false });
  });

  it("uses the injected settings for collection creation and the dimension override", async () => {
    const fake = fakeClient();
    const connection: MilvusConnection = {
      client: fake.client,
      settings: settings({ indexType: "HNSW", metricType: "IP", nlist: 64, nprobe: 8 }),
    };
    // bootstrap probes the embedding model and recreates the store with the probed dim
    const store = new MilvusStore(connection, { dimension: 8 });
    await store.initialize();

    expect(store.available).toBe(true);
    expect(store.collection).toBe("cloud_drive");
    expect(store.hybrid).toBe(false);
    expect(store.useMonthlyPartitions).toBe(true);
    expect(fake.dbs).toEqual(["mind_base_ts", "mind_base_ts"]);
    expect(fake.calls.map((c) => c.op)).toEqual(["createDatabase", "useDatabase", "createCollection"]);

    const create = fake.calls.find((c) => c.op === "createCollection")!.args!;
    expect(create.collection_name).toBe("cloud_drive");
    expect((create.index_params as Array<Record<string, unknown>>)[0]).toMatchObject({
      field_name: "embedding",
      index_type: "HNSW",
      metric_type: "IP",
      params: { nlist: 64 },
    });
    const embField = (create.fields as Array<Record<string, unknown>>).find((f) => f.name === "embedding");
    expect(embField?.dim).toBe(8);
  });

  it("carries the hybrid BM25 switch from the injected settings", async () => {
    const fake = fakeClient();
    const connection: MilvusConnection = {
      client: fake.client,
      settings: settings({ hybridSearch: true }),
    };
    const store = new MilvusStore(connection);
    await store.initialize();

    expect(store.hybrid).toBe(true);
    const create = fake.calls.find((c) => c.op === "createCollection")!.args!;
    const fieldNames = (create.fields as Array<Record<string, unknown>>).map((f) => f.name);
    expect(fieldNames).toContain("sparse_embedding");
    expect(create.functions).toBeDefined();
  });

  it("allows a collection-name override (multi-collection safety)", async () => {
    const fake = fakeClient();
    const store = new MilvusStore(
      { client: fake.client, settings: settings() },
      { collectionName: "custom_collection" },
    );
    expect(store.collection).toBe("custom_collection");
    await store.initialize();
    const create = fake.calls.find((c) => c.op === "createCollection")!.args!;
    expect(create.collection_name).toBe("custom_collection");
  });
});
