import { z } from "zod";
import { config } from "../../config/index.js";
import { searchKFor } from "../../utils/degrade.js";
import { defineTool, type ToolOutput } from "../base.js";
import type { RAGService } from "../../rag/service.js";
import type { Document } from "../../rag/types.js";
import type { Source } from "../../context/types.js";

/**
 * vector_search: vector retrieval tool (core tool of the main agent).
 * The Python version does multi-query RRF fusion here (depends on query rewrite); v1 does a single query,
 * RRF fusion is left as an extension point (parallel multi-query merge inside execute once the rewrite port lands).
 *
 * Tenant isolation (fail-closed): the video collection is shared across users, so a
 * turn with no retrieval scope must NOT search it. The tool answers with an explicit
 * refusal the model can surface to the user instead of silently scanning all tenants.
 */
export const NO_SCOPE_MESSAGE =
  "已拒绝检索：本轮对话没有知识库作用域（既没有选择收藏夹/视频，也没有限定云盘文件），禁止在无作用域时检索全库。" +
  "如果问题依赖视频内容，请让用户先在收藏夹/知识库中选择要检索的视频范围；" +
  "如果是云盘文件问答，请先打开具体文件（限定 upload_uuid）后再提问。";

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
      "在用户的知识库（B站视频/云盘文档）中做语义检索。当问题涉及视频内容、知识库细节、" +
      "或者需要事实依据时调用。返回相关片段及来源。",
    inputSchema: z.object({
      query: z.string().min(1).describe("检索查询语句，用自然语言概括要找的内容"),
      k: z.number().int().positive().optional().describe(`返回条数，默认 ${config.search.defaultK}`),
    }),
    async execute(args, ctx): Promise<ToolOutput> {
      const bvids = cleanScopeValues(ctx.scope.bvids, 1000);
      const uploadUuids = cleanScopeValues(ctx.scope.uploadUuids, 100);
      // Fail-closed: no scope at all → refuse instead of a whole-collection query.
      if (bvids.length === 0 && uploadUuids.length === 0) {
        return { content: NO_SCOPE_MESSAGE, sources: [] };
      }
      // L1 省流：默认检索条数减半（显式传 k 的调用不覆盖）
      const k = args.k ?? searchKFor(ctx.uid, config.search.defaultK);
      let docs: Document[];
      try {
        docs = await rag.search(args.query, k, {
          ...(bvids.length > 0 ? { bvids } : {}),
          ...(uploadUuids.length > 0 ? { uploadUuids } : {}),
          ...(ctx.uid !== undefined ? { uid: ctx.uid } : {}),
        });
      } catch (err) {
        // e.g. RagScopeRequiredError when uploadUuids exist without an identity
        return {
          content: `知识库检索失败：${err instanceof Error ? err.message : String(err)}`,
          sources: [],
        };
      }
      if (docs.length === 0) {
        return {
          content: "知识库中没有找到相关内容。可以尝试换个表述，或调整检索范围后重试。",
          sources: [],
        };
      }
      const sources: Source[] = docs.map((d) => ({
        bvid: d.metadata.bvid,
        uploadUuid: d.metadata.uploadUuid,
        title: d.metadata.title,
        pageTitle: d.metadata.pageTitle,
        url: d.metadata.url,
        chunkId: d.metadata.chunkId,
        score: d.score,
        rerankScore: d.rerankScore,
      }));
      const lines = docs.map((d, i) => {
        const head = [d.metadata.title, d.metadata.pageTitle, d.metadata.sectionTitle]
          .filter(Boolean)
          .join(" / ");
        const score = d.rerankScore ?? d.score;
        return `[${i + 1}] ${head || "(无标题)"}${score !== undefined ? ` (score=${score.toFixed(4)})` : ""}\n${d.text}`;
      });
      return {
        content: `检索到 ${docs.length} 条相关内容：\n\n${lines.join("\n\n")}`,
        sources,
      };
    },
  });
}
