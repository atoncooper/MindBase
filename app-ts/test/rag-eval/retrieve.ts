import type { LoadedRagEvalConfig } from "./config.js";
import { loadGoldenCases, maxCutoff } from "./dataset.js";
import { writeRecordings } from "./recordings.js";
import {
  DEFAULT_EVAL_UID,
  assertEvalUid,
  errMessage,
  openEvalRagRuntime,
  withRerankEnabled,
} from "./rag-runtime.js";
import type { Document } from "../../src/rag/types.js";
import type { GoldenCase, RecordedCase, RecordedDoc } from "./types.js";

/**
 * live 检索录制：按「金标 case x 检索变体」调用 RAGService.search，写出
 * <recordingsDir>/<variant>.jsonl（随数据集提交，CI 离线回放计算指标）。
 *
 * 前置：config.run.mode=live；语料已由 ingest.ts 灌入同一评估 collection。
 * 与生产检索共用同一份 RAGService（over-recall + rerank + uid 隔离）。
 */

/** 回放里保存的正文截断长度（人工排查用；指标不依赖）。 */
const TEXT_PREVIEW_CHARS = 400;

export interface RetrieveRecordingsOptions {
  config: LoadedRagEvalConfig;
  /** 不传则从 dataset 加载 */
  cases?: GoldenCase[];
  /** 只跑指定变体 id；不传则跑 config.retrieval.variants 全部 */
  variants?: string[];
  /** 评估专用 uid；缺省 DEFAULT_EVAL_UID */
  uid?: string;
  /** 评估 collection；缺省 <生产 collection>_eval */
  collection?: string;
  /** false = 只返回结果不写回放文件（调试用） */
  write?: boolean;
}

export interface RetrieveRecordingsResult {
  variant: string;
  cases: number;
  failed: number;
  /** 回放文件路径；write=false 时为 null */
  path: string | null;
}

/** 把检索结果裁成回放记录（正文截断，保留排序与分数）。 */
function toRecordedDoc(doc: Document): RecordedDoc {
  return {
    chunkId: doc.metadata.chunkId ?? "",
    uploadUuid: doc.metadata.uploadUuid,
    title: doc.metadata.title,
    sectionTitle: doc.metadata.sectionTitle,
    contentType: doc.metadata.contentType,
    score: doc.score,
    rerankScore: doc.rerankScore,
    text: doc.text.slice(0, TEXT_PREVIEW_CHARS),
  };
}

/**
 * 跑 live 检索并（默认）写回放文件。单个 case 失败只记录 error、不中断整轮；
 * 配置/连接/变体不一致等前置错误直接抛。
 */
export async function retrieveRecordings(
  options: RetrieveRecordingsOptions,
): Promise<RetrieveRecordingsResult[]> {
  const { config } = options;
  if (config.run.mode !== "live") {
    throw new Error(
      "retrieveRecordings 需要 run.mode=live；离线回放请直接读 recordings/ 文件。当前 mode=" + config.run.mode,
    );
  }

  const uid = assertEvalUid(options.uid ?? DEFAULT_EVAL_UID);
  const cases = options.cases ?? loadGoldenCases(config);
  if (cases.length === 0) {
    throw new Error("金标集为空，无法录制检索结果");
  }

  const wanted = options.variants;
  const variants = wanted
    ? config.retrieval.variants.filter((variant) => wanted.includes(variant.id))
    : config.retrieval.variants;
  if (variants.length === 0) {
    throw new Error("没有匹配的检索变体：" + (wanted ? wanted.join(", ") : "(配置为空)"));
  }
  if (wanted) {
    const missing = wanted.filter((id) => !variants.some((variant) => variant.id === id));
    if (missing.length > 0) {
      throw new Error("配置里不存在的检索变体：" + missing.join(", "));
    }
  }

  const k = maxCutoff(config);
  // 检索必须与入库使用同一 embedding 口径（默认与生产一致，可被 config.embedding 覆盖）
  const runtime = await openEvalRagRuntime({
    collection: options.collection,
    embedding: config.embedding,
  });
  const results: RetrieveRecordingsResult[] = [];
  try {
    for (const variant of variants) {
      if (variant.hybrid !== runtime.store.hybrid) {
        throw new Error(
          "变体 " + variant.id + " 的 hybrid=" + variant.hybrid +
            " 与 Milvus 连接 settings.hybridSearch=" + runtime.store.hybrid +
            " 不一致：hybrid 需要独立 collection schema，请按该设置建库并重灌语料",
        );
      }

      const recorded: RecordedCase[] = [];
      await withRerankEnabled(variant.rerank, async () => {
        for (const item of cases) {
          try {
            const docs = await runtime.rag.search(item.query, k, {
              uid,
              ...(item.uploadUuids && item.uploadUuids.length > 0
                ? { uploadUuids: item.uploadUuids }
                : {}),
            });
            recorded.push({
              caseId: item.id,
              query: item.query,
              documents: docs.map(toRecordedDoc),
            });
          } catch (err) {
            // 单个 case 失败保留其余 case（指标阶段会把 error case 记为未命中/跳过）
            recorded.push({
              caseId: item.id,
              query: item.query,
              documents: [],
              error: errMessage(err),
            });
          }
        }
      });

      const path = options.write === false ? null : writeRecordings(config, variant.id, recorded);
      results.push({
        variant: variant.id,
        cases: recorded.length,
        failed: recorded.filter((item) => item.error !== undefined).length,
        path,
      });
    }
  } finally {
    await runtime.close();
  }

  return results;
}
