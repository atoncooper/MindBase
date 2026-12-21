import { afterEach, describe, expect, it } from "vitest";
import { config } from "../../src/config/index.js";
import {
  buildSectionNodes,
  createGatewayNodeSummarizer,
  normalizeNodeSummary,
  prepareSectionNodes,
  type NodeSummaryGeneratorArgs,
  type NodeSummarizer,
} from "../../src/rag/node-index.js";
import type { Chunk, NodeSummaryRow } from "../../src/rag/types.js";
import type { EmbeddingsClient } from "../../src/llm/embeddings.js";

const savedNodes = structuredClone(config.vector.nodes);
const savedModel = config.vector.nodes.summaryModel;
afterEach(() => {
  config.vector.nodes = structuredClone(savedNodes);
  config.vector.nodes.summaryModel = savedModel;
});

function chunk(text: string, sectionPath: string): Chunk {
  return {
    displayText: text,
    embeddingText: `文档名称 | ${sectionPath}\n${text}`,
    sectionTitle: sectionPath.split(" > ").pop() ?? "",
    sectionPath,
    contentType: "content",
  };
}

function fakeEmbeddings(): { client: EmbeddingsClient; calls: string[][] } {
  const calls: string[][] = [];
  const client: EmbeddingsClient = {
    async embedDocuments(texts: string[]) {
      calls.push([...texts]);
      return texts.map((text, index) => [text.length + index]);
    },
    async embedQuery() {
      return [1];
    },
    async probeDimension() {
      return 2;
    },
  };
  return { client, calls };
}

function twoSectionChunks(): Chunk[] {
  return [
    chunk("第一章正文，介绍背景", "第一章"),
    chunk("第一章续文，展开细节", "第一章"),
    chunk("第二章正文，讲解方法", "第二章"),
  ];
}

describe("buildSectionNodes", () => {
  it("groups consecutive chunks by section path and keeps chunk ranges", () => {
    config.vector.nodes.maxPerDocument = 10;
    config.vector.nodes.maxInputChars = 1600;
    config.vector.nodes.summaryModel = "test-model";
    const drafts = buildSectionNodes(twoSectionChunks(), { title: "测试文档" });
    expect(drafts).toHaveLength(2);
    expect(drafts[0]).toMatchObject({
      nodeId: "n0",
      title: "测试文档",
      sectionPath: "第一章",
      chunkStart: 0,
      chunkEnd: 1,
    });
    expect(drafts[1]).toMatchObject({ nodeId: "n1", sectionPath: "第二章", chunkStart: 2, chunkEnd: 2 });
    expect(drafts[0].summaryHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("folds sections beyond maxPerDocument into the last node", () => {
    config.vector.nodes.maxPerDocument = 2;
    const chunks = [chunk("一", "A"), chunk("二", "B"), chunk("三", "C")];
    const drafts = buildSectionNodes(chunks, { title: "T" });
    expect(drafts).toHaveLength(2);
    expect(drafts[1].chunkStart).toBe(1);
    expect(drafts[1].chunkEnd).toBe(2);
  });
});

describe("prepareSectionNodes", () => {
  it("summarizes missing sections, reuses cached summaries by hash, and embeds routing text", async () => {
    config.vector.nodes.summaryModel = "test-model";
    const chunks = twoSectionChunks();
    const drafts = buildSectionNodes(chunks, { title: "测试文档" });
    const old: NodeSummaryRow[] = [
      {
        summaryHash: drafts[0].summaryHash,
        summary: "旧摘要",
        keywords: ["旧关键词"],
        entities: ["旧实体"],
        questions: ["旧问题"],
        summaryModel: "test-model",
      },
    ];
    const embeddings = fakeEmbeddings();
    let calls = 0;
    const summarizer: NodeSummarizer = {
      async summarize(input) {
        calls += 1;
        return {
          summary: `摘要:${input.sectionPath}`,
          keywords: ["关键词"],
          entities: [],
          questions: ["能回答什么"],
        };
      },
    };
    const rows = await prepareSectionNodes({
      uploadUuid: "u1",
      uid: "42",
      title: "测试文档",
      contentVersion: "v1",
      chunks,
      embeddings: embeddings.client,
      nodes: { summarizer },
      oldSummaries: old,
    });
    expect(calls).toBe(1);
    expect(rows).toHaveLength(2);
    expect(rows[0].summary).toBe("旧摘要");
    expect(rows[0].keywords).toEqual(["旧关键词"]);
    expect(rows[1].summary).toContain("第二章");
    expect(rows[1].entities).toEqual([]);
    expect(rows[0].embedding).toHaveLength(1);
    expect(rows[1].embedding).toHaveLength(1);
    expect(embeddings.calls).toHaveLength(1);
    expect(embeddings.calls[0]).toHaveLength(2);
    expect(rows[0].contentVersion).toBe("v1");
  });

  it("keeps nodes when the summarizer fails and records only empty summary fields", async () => {
    config.vector.nodes.summaryModel = "test-model";
    const embeddings = fakeEmbeddings();
    const summarizer: NodeSummarizer = {
      async summarize() {
        throw new Error("gateway down");
      },
    };
    const rows = await prepareSectionNodes({
      uploadUuid: "u1",
      uid: "42",
      title: "测试文档",
      contentVersion: "v1",
      chunks: twoSectionChunks(),
      embeddings: embeddings.client,
      nodes: { summarizer },
    });
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.summary).toBe("");
      expect(row.keywords).toEqual([]);
      expect(row.embedding).toHaveLength(1);
    }
  });

  it("retries an empty cached summary once a summarizer is available", async () => {
    config.vector.nodes.summaryModel = "test-model";
    const drafts = buildSectionNodes(twoSectionChunks(), { title: "测试文档" });
    const embeddings = fakeEmbeddings();
    let calls = 0;
    const summarizer: NodeSummarizer = {
      async summarize() {
        calls += 1;
        return { summary: "新摘要", keywords: ["k"], entities: [], questions: [] };
      },
    };
    const rows = await prepareSectionNodes({
      uploadUuid: "u1",
      uid: "42",
      title: "测试文档",
      contentVersion: "v1",
      chunks: twoSectionChunks(),
      embeddings: embeddings.client,
      nodes: { summarizer },
      oldSummaries: [
        {
          summaryHash: drafts[0].summaryHash,
          summary: "",
          keywords: [],
          entities: [],
          questions: [],
          summaryModel: "test-model",
        },
      ],
    });
    expect(calls).toBe(2);
    expect(rows[0].summary).toBe("新摘要");
  });

  it("keeps nodes and omits embeddings when the embedding gateway fails", async () => {
    config.vector.nodes.summaryModel = "test-model";
    const embeddings: EmbeddingsClient = {
      async embedDocuments() {
        throw new Error("embed down");
      },
      async embedQuery() {
        return [1];
      },
      async probeDimension() {
        return 2;
      },
    };
    const rows = await prepareSectionNodes({
      uploadUuid: "u1",
      uid: "42",
      title: "测试文档",
      contentVersion: "v1",
      chunks: twoSectionChunks(),
      embeddings,
      nodes: {},
    });
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.embedding === undefined)).toBe(true);
  });
});

describe("node summary helpers", () => {
  it("normalizes and bounds model output", () => {
    const fields = normalizeNodeSummary({
      summary: "  " + "x".repeat(500),
      keywords: [" a ", "a", 42, "b"],
      entities: ["e1"],
      questions: ["q1"],
    });
    expect(fields.summary).toHaveLength(400);
    expect(fields.keywords).toEqual(["a", "b"]);
    expect(fields.entities).toEqual(["e1"]);
    expect(normalizeNodeSummary(null)).toEqual({ summary: "", keywords: [], entities: [], questions: [] });
  });

  it("gateway summarizer sends the section text and validates structured output", async () => {
    let captured: NodeSummaryGeneratorArgs | undefined;
    const summarizer = createGatewayNodeSummarizer({
      model: "m-test",
      generate: async (args) => {
        captured = args;
        return { object: { summary: "概览", keywords: ["a", "a"], entities: [], questions: ["q"] } };
      },
    });
    const fields = await summarizer.summarize({
      uid: "42",
      title: "文档",
      sectionPath: "第一章",
      text: "章节正文",
    });
    expect(fields).toEqual({ summary: "概览", keywords: ["a"], entities: [], questions: ["q"] });
    expect(captured?.system).toContain("文档章节摘要");
    expect(captured?.prompt).toContain("章节正文");
    expect(captured?.prompt).toContain("第一章");
  });
});
