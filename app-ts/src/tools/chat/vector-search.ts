import { z } from "zod";
import { config } from "../../config/index.js";
import { searchKFor } from "../../utils/degrade.js";
import { defineTool, type ToolOutput } from "../base.js";
import type { RAGService } from "../../rag/service.js";
import type { Document } from "../../rag/types.js";
import type { Source } from "../../context/types.js";

/**
 * vector_search: semantic retrieval over the user's cloud-drive documents.
 * (The Bilibili video corpus/tool was removed together with the Bilibili domain.)
 *
 * Tenant isolation (fail-closed): the scope is the authenticated uid; without an
 * identity the tool refuses instead of scanning anything. An optional upload_uuid
 * scope narrows the search to the files attached to the current conversation.
 */
export const NO_SCOPE_MESSAGE =
  "已拒绝检索：本轮对话没有用户身份，无法检索云盘文档。" +
  "请登录后再试；如果是针对某个文件的问题，请先打开该文件（限定 upload_uuid）后再提问。";

/** Normalize a scope array: strings only, trimmed, de-duplicated, bounded. */
function cleanScopeValues(values: string[] | undefined, limit: number): string[] {
  if (!values || values.length === 0) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= limit) break;
  }
  return out;
}

export function createVectorSearchTool(rag: RAGService) {
  return defineTool({
    name: "vector_search",
    description:
      "在用户云盘文档中做语义检索（按用户隔离，可按当前对话选中的文件缩小范围）。" +
      "当问题涉及云盘文档内容、需要事实依据时调用；返回相关片段及来源。" +
      "精确的错误码/编号/API 名/原话查找用 cloud_grep。",
    inputSchema: z.object({
      query: z.string().min(1).describe("检索查询语句，用自然语言概括要找的内容"),
      k: z.number().int().positive().optional().describe(`返回条数，默认 ${config.search.defaultK}`),
    }),
    async execute(args, ctx): Promise<ToolOutput> {
      const uploadUuids = cleanScopeValues(ctx.scope.uploadUuids, 100);
      // Fail-closed: no authenticated identity → no tenant scope → refuse.
      if (ctx.uid === undefined || ctx.uid === "") {
        return { content: NO_SCOPE_MESSAGE, sources: [] };
      }
      // L1 省流：默认检索条数减半（显式传 k 的调用不覆盖）
      const k = args.k ?? searchKFor(ctx.uid, config.search.defaultK);
      let docs: Document[];
      try {
        const outcome = await rag.search(args.query, k, {
          ...(uploadUuids.length > 0 ? { uploadUuids } : {}),
          uid: ctx.uid,
        });
        // The store reported degraded retrieval (not "no matches"): say so instead of
        // pretending the cloud drive has no relevant documents.
        if (outcome.degraded) {
          return {
            content: "检索暂不可用（向量检索服务异常），请稍后重试。",
            sources: [],
          };
        }
        docs = outcome.documents;
      } catch (err) {
        return {
          content: `云盘检索失败：${err instanceof Error ? err.message : String(err)}`,
          sources: [],
        };
      }
      if (docs.length === 0) {
        return {
          content: "云盘文档中没有找到相关内容。可以尝试换个表述，或调整检索范围后重试。",
          sources: [],
        };
      }
      const sources: Source[] = docs.map((d) => ({
        uploadUuid: d.metadata.uploadUuid,
        title: d.metadata.title,
        chunkId: d.metadata.chunkId,
        score: d.score,
        rerankScore: d.rerankScore,
      }));
      const lines = docs.map((d, i) => {
        const head = [d.metadata.title, d.metadata.sectionPath || d.metadata.sectionTitle]
          .filter(Boolean)
          .join(" / ");
        const score = d.rerankScore ?? d.score;
        return `[${i + 1}] ${head || "(无标题)"}${score !== undefined ? ` (score=${score.toFixed(4)})` : ""}\n${d.metadata.bodyText ?? d.text}`;
      });
      return {
        content: `检索到 ${docs.length} 条相关内容：\n\n${lines.join("\n\n")}`,
        sources,
      };
    },
  });
}
