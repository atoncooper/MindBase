import { afterEach, describe, expect, it } from "vitest";
import { config } from "../../src/config/index.js";
import type { EmbeddingsClient } from "../../src/llm/embeddings.js";
import type { PgVectorStore } from "../../src/rag/pgvector-store.js";
import { ingestCloudDocument } from "../../src/rag/ingestion.js";
import type { InsertDocumentRow, InsertNodeRow, InsertRow, NodeSummaryRow } from "../../src/rag/types.js";
import type { NodeSummarizer } from "../../src/rag/node-index.js";

const savedVector = structuredClone(config.vector);
afterEach(() => {
  config.vector = structuredClone(savedVector);
});

const CONTENT = [
  "# 第一章 背景",
  "",
  "本章介绍云盘文档解析与切块的背景，以及为什么需要精确检索。" + "背景说明内容。".repeat(80),
  "",
  "## 1.1 细节",
  "",
  "细节部分讨论节点摘要与路由，以及错误码检索。" + "细节说明内容。".repeat(80),
  "",
  "# 第二章 方法",
  "",
  "方法部分描述混合检索流程和回退策略。" + "方法说明内容。".repeat(80),
].join("\n");

function fakeEmbeddings(): { client: EmbeddingsClient; calls: string[][] } {
  const calls: string[][] = [];
  const client: EmbeddingsClient = {
    async embedDocuments(texts: string[]) {
      calls.push([...texts]);
      return texts.map((text) => [text.length]);
    },
    async embedQuery() {
      return [1];
    },
    async probeDimension() {
      return 1;
    },
  };
  return { client, calls };
}

function fakeStore(oldSummaries: NodeSummaryRow[] = []) {
  const chunkWrites: InsertRow[][] = [];
  const nodeWrites: Array<InsertNodeRow[] | undefined> = [];
  const documentWrites: Array<InsertDocumentRow | undefined> = [];
  const store = {
    available: true,
    async loadNodeSummaries() {
      return oldSummaries;
    },
    async replaceDocument(rows: InsertRow[], nodes?: InsertNodeRow[], document?: InsertDocumentRow) {
      chunkWrites.push(rows);
      nodeWrites.push(nodes);
      documentWrites.push(document);
      return rows.length;
    },
  } as unknown as PgVectorStore;
  return { store, chunkWrites, nodeWrites, documentWrites };
}

describe("ingestCloudDocument section nodes", () => {
  it("writes bodyText/sectionPath chunks and section nodes with summaries", async () => {
    config.vector.nodes.summaryModel = "test-model";
    config.vector.nodes.maxPerDocument = 24;
    const embeddings = fakeEmbeddings();
    const store = fakeStore();
    let summarizeCalls = 0;
    const summarizer: NodeSummarizer = {
      async summarize(input) {
        summarizeCalls += 1;
        return { summary: `摘要:${input.sectionPath}`, keywords: ["关键词"], entities: [], questions: ["问题"] };
      },
    };
    const result = await ingestCloudDocument(
      { embeddings: embeddings.client, store: store.store, nodes: { summarizer } },
      {
        uploadUuid: "upload-1",
        uid: "42",
        title: "测试文档",
        content: CONTENT,
        contentHash: "content-v1",
      },
    );
    expect(result.chunks).toBeGreaterThan(2);
    const chunks = store.chunkWrites[0];
    expect(chunks.every((row) => typeof row.bodyText === "string" && row.bodyText.length > 0)).toBe(true);
    expect(chunks.some((row) => (row.sectionPath ?? "").includes("第一章 背景"))).toBe(true);
    expect(chunks.some((row) => (row.sectionPath ?? "").includes("1.1 细节"))).toBe(true);
    expect(chunks.some((row) => (row.sectionPath ?? "").includes("第二章 方法"))).toBe(true);

    const nodes = store.nodeWrites[0];
    expect(nodes).toBeDefined();
    expect(nodes?.length).toBeGreaterThanOrEqual(2);
    expect(summarizeCalls).toBe(nodes?.length);
    for (const node of nodes ?? []) {
      expect(node.summary).toContain("摘要:");
      expect(node.contentVersion).toBe("content-v1");
      expect(node.embedding).toHaveLength(1);
      expect(node.chunkStart).toBeLessThanOrEqual(node.chunkEnd);
    }
    // chunk embeddings + node routing embeddings
    expect(embeddings.calls.length).toBe(2);
    const documentRow = store.documentWrites[0];
    expect(documentRow?.contentVersion).toBe("content-v1");
    expect(documentRow?.bodyText).toContain("# 第一章 背景");
    expect(documentRow?.bodyText).toContain("第二章 方法");
  });

  it("does not touch section nodes when the nodes option is absent", async () => {
    const embeddings = fakeEmbeddings();
    const store = fakeStore();
    await ingestCloudDocument(
      { embeddings: embeddings.client, store: store.store },
      { uploadUuid: "upload-1", uid: "42", title: "测试文档", content: CONTENT },
    );
    expect(store.nodeWrites).toEqual([undefined]);
    expect(store.documentWrites[0]?.bodyText).toContain("第一章 背景");
    expect(embeddings.calls).toHaveLength(1);
  });
});
