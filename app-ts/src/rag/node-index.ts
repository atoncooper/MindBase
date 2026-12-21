import { createHash } from "node:crypto";
import { generateObject } from "ai";
import { z } from "zod";
import { config } from "../config/index.js";
import { createLogger } from "../logger.js";
import { createGatewayModel } from "../llm/provider.js";
import type { EmbeddingsClient } from "../llm/embeddings.js";
import { chunkTextHash } from "./embedding-cache.js";
import type {
  Chunk,
  EmbeddingCachePort,
  InsertNodeRow,
  NodeSummaryFields,
  NodeSummaryRow,
} from "./types.js";

const log = createLogger("RAG");

/** Prompt/hash version: bump to invalidate every cached node summary. */
export const NODE_SUMMARY_PROMPT_VERSION = "v1";

export const nodeSummarySchema = z.object({
  summary: z.string().describe("1-2 sentence routing summary of this section in the document's language"),
  keywords: z.array(z.string()).describe("3-8 search keywords/phrases"),
  entities: z.array(z.string()).describe("0-12 named entities (people/products/technical terms/organizations)"),
  questions: z.array(z.string()).describe("1-3 questions this section can answer"),
});

export interface NodeSummaryInput {
  uid?: string;
  title: string;
  sectionPath: string;
  text: string;
}

export interface NodeSummarizer {
  summarize(input: NodeSummaryInput): Promise<NodeSummaryFields>;
}

export interface NodeSummaryGeneratorArgs {
  model: ReturnType<typeof createGatewayModel>;
  schema: typeof nodeSummarySchema;
  system: string;
  prompt: string;
  temperature: number;
  maxRetries: number;
  abortSignal: AbortSignal;
}

/** Injectable structured-output call (tests may stub the gateway). */
export type NodeSummaryGenerator = (args: NodeSummaryGeneratorArgs) => Promise<{ object: unknown }>;

const defaultGenerator: NodeSummaryGenerator = async (args) => {
  const { object } = await generateObject(args);
  return { object };
};

export const NODE_SUMMARY_PROMPT = [
  "你是文档章节摘要与检索路由生成器。阅读用户提供的文档章节，输出结构化摘要，用于检索路由与筛选。",
  "摘要与关键词使用文档正文相同的语言；只概括该章节的真实内容，不要编造。",
  "summary 用 1-2 句话说明本节讲什么；keywords 给出可检索的关键词/同义短语；entities 给出章节中出现的具名实体；questions 给出本节能回答的问题。",
].join("\n");

export interface GatewayNodeSummarizerOptions {
  /** Override the summary model; defaults to config.vector.nodes.summaryModel or config.llm.model. */
  model?: string;
  /** Injectable generateObject wrapper for tests. */
  generate?: NodeSummaryGenerator;
}

export function createGatewayNodeSummarizer(opts: GatewayNodeSummarizerOptions = {}): NodeSummarizer {
  const generate = opts.generate ?? defaultGenerator;
  return {
    async summarize(input: NodeSummaryInput): Promise<NodeSummaryFields> {
      const modelName = (opts.model ?? config.vector.nodes.summaryModel ?? "").trim();
      const timeoutMs = Math.max(1000, Math.trunc(Number(config.vector.nodes.summaryTimeoutMs) || 15000));
      const { object } = await generate({
        model: createGatewayModel("rag_node_summary", {
          ...(input.uid !== undefined ? { uid: input.uid } : {}),
          temperature: 0.1,
          ...(modelName ? { model: modelName } : {}),
        }),
        schema: nodeSummarySchema,
        system: NODE_SUMMARY_PROMPT,
        prompt: [
          `标题：${input.title}`,
          `章节：${input.sectionPath || "（全文）"}`,
          "正文：",
          input.text,
        ].join("\n"),
        temperature: 0.1,
        maxRetries: 1,
        abortSignal: AbortSignal.timeout(timeoutMs),
      });
      return normalizeNodeSummary(object);
    },
  };
}

function boundedString(value: unknown, maxChars: number): string {
  return typeof value === "string" ? value.trim().slice(0, maxChars) : "";
}

function boundedStringList(value: unknown, maxItems: number, maxChars: number): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim().slice(0, maxChars);
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= maxItems) break;
  }
  return out;
}

/** Normalize model output into bounded, de-duplicated summary fields. */
export function normalizeNodeSummary(value: unknown): NodeSummaryFields {
  const record = value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
  return {
    summary: boundedString(record.summary, 400),
    keywords: boundedStringList(record.keywords, 8, 40),
    entities: boundedStringList(record.entities, 12, 60),
    questions: boundedStringList(record.questions, 5, 120),
  };
}

export interface NodeDraft {
  nodeId: string;
  title: string;
  sectionPath: string;
  chunkStart: number;
  chunkEnd: number;
  /** Truncated section body used for summary generation / routing hash. */
  body: string;
  summaryHash: string;
}

function positiveInt(value: unknown, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : fallback;
}

function summaryModelName(): string {
  const configured = typeof config.vector?.nodes?.summaryModel === "string" ? config.vector.nodes.summaryModel.trim() : "";
  return configured || config.llm.model || "";
}

/** Cache key: input text + title/section + model + prompt version. */
export function nodeSummaryHash(input: { title: string; sectionPath: string; body: string; model: string }): string {
  return createHash("sha256")
    .update(
      [NODE_SUMMARY_PROMPT_VERSION, input.model, input.title, input.sectionPath, input.body].join("\n"),
    )
    .digest("hex");
}

/** Group consecutive chunks with the same heading path into section nodes. */
export function buildSectionNodes(chunks: Chunk[], doc: { title: string }): NodeDraft[] {
  if (chunks.length === 0) return [];
  const maxNodes = positiveInt(config.vector.nodes.maxPerDocument, 24);
  const maxInput = Math.max(200, positiveInt(config.vector.nodes.maxInputChars, 1600));
  const title = (doc.title || "").trim();
  const model = summaryModelName();

  const groups: Array<{ key: string; start: number; end: number; body: string }> = [];
  chunks.forEach((chunk, index) => {
    const key = (chunk.sectionPath || chunk.sectionTitle || "").trim();
    const last = groups[groups.length - 1];
    if (last && last.key === key) {
      last.end = index;
      last.body = last.body ? `${last.body}\n${chunk.displayText}` : chunk.displayText;
      return;
    }
    groups.push({ key, start: index, end: index, body: chunk.displayText });
  });

  const folded: typeof groups = [];
  for (const group of groups) {
    if (folded.length < maxNodes) {
      folded.push({ ...group });
      continue;
    }
    const last = folded[folded.length - 1];
    last.end = group.end;
    last.body = last.body ? `${last.body}\n${group.body}` : group.body;
  }

  return folded.map((group, index) => {
    const body = group.body.length > maxInput ? group.body.slice(0, maxInput) : group.body;
    const sectionPath = group.key;
    return {
      nodeId: `n${index}`,
      title,
      sectionPath,
      chunkStart: group.start,
      chunkEnd: group.end,
      body,
      summaryHash: nodeSummaryHash({ title, sectionPath, body, model }),
    };
  });
}

export interface NodeIngestOptions {
  summarizer?: NodeSummarizer;
}

export interface PrepareNodesArgs {
  uploadUuid: string;
  uid: string;
  title: string;
  contentVersion: string;
  chunks: Chunk[];
  embeddings: EmbeddingsClient;
  embeddingCache?: EmbeddingCachePort;
  nodes: NodeIngestOptions;
  /** Existing node summaries of this upload, reused when summaryHash matches. */
  oldSummaries?: NodeSummaryRow[];
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function embedNodeRoutingTexts(
  embeddings: EmbeddingsClient,
  texts: string[],
  embeddingCache?: EmbeddingCachePort,
): Promise<Array<number[] | undefined>> {
  const hashes = texts.map((text) => chunkTextHash(text));
  let cached = new Map<string, number[]>();
  if (embeddingCache?.enabled) {
    try {
      cached = await embeddingCache.lookup([...new Set(hashes)]);
    } catch (err) {
      log.warn(`[RAG] node embedding cache lookup failed: ${messageOf(err)}`);
    }
  }
  const missingByHash = new Map<string, string>();
  texts.forEach((text, i) => {
    const hash = hashes[i];
    if (!cached.has(hash) && !missingByHash.has(hash)) missingByHash.set(hash, text);
  });
  const embedded = new Map<string, number[]>();
  if (missingByHash.size > 0) {
    const missingHashes = [...missingByHash.keys()];
    const missingTexts = missingHashes.map((hash) => missingByHash.get(hash) as string);
    const vectors = await embeddings.embedDocuments(missingTexts);
    if (vectors.length !== missingTexts.length) {
      throw new Error(`node embedding 数量不一致：待嵌入=${missingTexts.length} vectors=${vectors.length}`);
    }
    missingHashes.forEach((hash, i) => embedded.set(hash, vectors[i]));
    if (embeddingCache?.enabled && embeddingCache && embedded.size > 0) {
      try {
        await embeddingCache.store(
          [...embedded.entries()].map(([hash, embedding]) => ({ hash, embedding })),
        );
      } catch (err) {
        log.warn(`[RAG] node embedding cache store failed: ${messageOf(err)}`);
      }
    }
  }
  return hashes.map((hash) => cached.get(hash) ?? embedded.get(hash));
}

/** Build section nodes, summarize them best-effort and embed their routing text. */
export async function prepareSectionNodes(args: PrepareNodesArgs): Promise<InsertNodeRow[]> {
  const drafts = buildSectionNodes(args.chunks, { title: args.title });
  if (drafts.length === 0) return [];

  const oldByHash = new Map<string, NodeSummaryRow>();
  for (const row of args.oldSummaries ?? []) {
    if (row.summaryHash) oldByHash.set(row.summaryHash, row);
  }
  const summarizer = args.nodes.summarizer;
  const reusable = (draft: NodeDraft): NodeSummaryRow | undefined => {
    const old = oldByHash.get(draft.summaryHash);
    if (!old) return undefined;
    // An empty summary cached while the gateway was down must be retried once a
    // summarizer is available; both title/body routing still works in the meantime.
    if (summarizer && old.summary.trim().length === 0 && old.keywords.length === 0) return undefined;
    return old;
  };
  const fields: NodeSummaryFields[] = drafts.map((draft) => {
    const old = reusable(draft);
    if (!old) return { summary: "", keywords: [], entities: [], questions: [] };
    return {
      summary: old.summary,
      keywords: [...old.keywords],
      entities: [...old.entities],
      questions: [...old.questions],
    };
  });

  const pending = summarizer
    ? drafts.map((draft, index) => ({ draft, index })).filter(({ draft }) => !reusable(draft))
    : [];
  if (pending.length > 0 && summarizer) {
    const concurrency = Math.min(
      pending.length,
      Math.max(1, positiveInt(config.vector.nodes.summaryConcurrency, 2)),
    );
    let cursor = 0;
    let failures = 0;
    let skipped = 0;
    const startedAt = Date.now();
    const budgetMs = Math.max(1000, positiveInt(config.vector.nodes.summaryBudgetMs, 30000));
    const worker = async (): Promise<void> => {
      while (true) {
        const current = cursor;
        cursor += 1;
        if (current >= pending.length) return;
        const { draft, index } = pending[current];
        if (Date.now() - startedAt > budgetMs) {
          skipped += 1;
          continue;
        }
        try {
          fields[index] = normalizeNodeSummary(
            await summarizer.summarize({
              uid: args.uid,
              title: draft.title,
              sectionPath: draft.sectionPath,
              text: draft.body,
            }),
          );
        } catch (err) {
          failures += 1;
          log.warn(
            `[RAG] node summary failed upload=${args.uploadUuid} node=${draft.nodeId}: ${messageOf(err)}`,
          );
        }
      }
    };
    await Promise.all(Array.from({ length: concurrency }, () => worker()));
    if (failures > 0) {
      log.warn(`[RAG] node summaries incomplete upload=${args.uploadUuid} failed=${failures}/${pending.length}`);
    }
    if (skipped > 0) {
      log.warn(`[RAG] node summaries skipped after budget upload=${args.uploadUuid} skipped=${skipped}/${pending.length}`);
    }
  }

  const routingTexts = drafts.map((draft, i) => {
    const field = fields[i];
    return [draft.title, draft.sectionPath, field.summary, field.keywords.join(" "), draft.body.slice(0, 300)]
      .filter((part) => part.trim().length > 0)
      .join("\n");
  });
  let embeddings: Array<number[] | undefined> = [];
  try {
    embeddings = await embedNodeRoutingTexts(args.embeddings, routingTexts, args.embeddingCache);
  } catch (err) {
    log.warn(`[RAG] node routing embedding failed upload=${args.uploadUuid}: ${messageOf(err)}`);
  }

  const model = summaryModelName();
  const rows = drafts.map((draft, i) => {
    const field = fields[i];
    const embedding = embeddings[i];
    return {
      uid: args.uid,
      uploadUuid: args.uploadUuid,
      nodeId: draft.nodeId,
      title: draft.title,
      sectionPath: draft.sectionPath,
      chunkStart: draft.chunkStart,
      chunkEnd: draft.chunkEnd,
      summary: field.summary,
      keywords: field.keywords,
      entities: field.entities,
      questions: field.questions,
      summaryHash: draft.summaryHash,
      summaryModel: model,
      contentVersion: args.contentVersion,
      ...(embedding ? { embedding } : {}),
    } satisfies InsertNodeRow;
  });
  log.info(`[RAG] nodes_cloud_document upload=${args.uploadUuid} nodes=${rows.length}`);
  return rows;
}
