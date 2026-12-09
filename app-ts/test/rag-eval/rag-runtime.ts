import { config } from "../../src/config/index.js";
import { closeMilvus, connectMilvus, type MilvusConnection } from "../../src/infra/milvus.js";
import { GatewayEmbeddings, type EmbeddingsClient } from "../../src/llm/embeddings.js";
import { CachingEmbeddings } from "./embedding-cache.js";
import { MilvusStore } from "../../src/rag/milvus.js";
import { RAGService } from "../../src/rag/service.js";

/**
 * live 评测的 RAG 运行时：Milvus 连接 + 专用 collection + embedding 网关。
 *
 * 与生产共用同一套 infra 连接层与 rag 包，但使用**独立 collection**
 * （默认 <生产 collection>_eval）与**专用 eval uid**，不污染生产语料。
 * 只在 live 模式（入库 / 检索录制）使用；离线回放不需要它。
 */

export type RagEvalRuntimeErrorCode =
  | "milvus_unconfigured"
  | "milvus_unavailable"
  | "embedding_unavailable"
  | "dimension_mismatch"
  | "unsafe_collection"
  | "invalid_uid";

/** live 评测运行时错误（连接/网关/collection 安全校验）。 */
export class RagEvalRuntimeError extends Error {
  readonly code: RagEvalRuntimeErrorCode;

  constructor(code: RagEvalRuntimeErrorCode, message: string, options: { cause?: unknown } = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "RagEvalRuntimeError";
    this.code = code;
  }
}

/** 评测专用 uid（Milvus uid 字段为 Int64；固定值便于跨次运行复用）。 */
export const DEFAULT_EVAL_UID = "990001";

/** 校验 eval uid：Milvus uid 是 Int64，只接受正整数字符串。 */
export function assertEvalUid(uid: string): string {
  if (!/^[1-9][0-9]*$/.test(uid)) {
    throw new RagEvalRuntimeError("invalid_uid", "eval uid 必须是正整数字符串（Milvus uid 为 Int64）：" + uid);
  }
  return uid;
}

/**
 * 解析评估 collection：默认 <生产 collection>_eval。
 * 拒绝直接指向生产 collection（防止评估数据/重灌清空污染生产语料）。
 */
export function resolveEvalCollection(override?: string): string {
  const production = config.milvus.cloudCollection;
  const name = (override ?? production + "_eval").trim();
  if (name.length === 0) {
    throw new RagEvalRuntimeError("unsafe_collection", "评估 collection 名不能为空");
  }
  if (name === production) {
    throw new RagEvalRuntimeError(
      "unsafe_collection",
      "评估 collection 不能与生产 collection 相同（" + production + "）；请使用独立的 *_eval collection",
    );
  }
  return name;
}

/** 评测用 embedding 口径覆盖（来自 rag-eval.config.yaml 的 embedding 段）。 */
export interface EvalEmbeddingOptions {
  /** 空/缺省 = 复用 app-ts 生产配置（config.embedding.model） */
  model?: string;
  /** 期望维度；0/缺省 = 启动时探测 */
  dimension?: number;
  /** 自定义 OpenAI 兼容网关；与 apiKey 成对；null/缺省 = 复用 AI 网关 */
  baseUrl?: string | null;
  apiKey?: string | null;
  /** embedding 磁盘缓存目录；null/空 = 关闭缓存（默认由 config.embedding.cacheDir 提供） */
  cacheDir?: string | null;
}

/** live 评测运行时句柄（调用方负责 close）。 */
export interface EvalRagRuntime {
  connection: MilvusConnection;
  store: MilvusStore;
  rag: RAGService;
  /** 实际使用的 embedding 客户端（可能包了磁盘缓存） */
  embeddings: EmbeddingsClient;
  /** 磁盘缓存文件路径；null = 未启用缓存 */
  embeddingCacheFile: string | null;
  collection: string;
  /** 实际使用的 embedding 模型名（写入 manifest/报告，保证口径可追溯） */
  embeddingModel: string;
  /** 探测到的向量维度（建 collection / 校验用） */
  dimension: number;
  close(): Promise<void>;
}

export interface OpenEvalRagRuntimeOptions {
  /** 评估 collection 名；缺省 <生产 collection>_eval */
  collection?: string;
  /** 重灌前清空评估 collection（仅评估 collection，不会碰生产） */
  reset?: boolean;
  /** embedding 口径覆盖；缺省 = 与生产完全一致 */
  embedding?: EvalEmbeddingOptions;
}

/**
 * 解析评估实际使用的 embedding 模型：显式覆盖 > app-ts 生产配置
 * （config.embedding.model）。空 = 与生产同一向量空间。
 */
export function resolveEvalEmbeddingModel(override?: string): string {
  const model = (override ?? "").trim();
  return model.length > 0 ? model : config.embedding.model;
}

/** 维度红线：期望维度 > 0 且与探测值不一致时直接报错（防串库/防维度漂移）。 */
export function assertEmbeddingDimension(expected: number, probed: number): void {
  if (expected > 0 && expected !== probed) {
    throw new RagEvalRuntimeError(
      "dimension_mismatch",
      "embedding 维度不一致：配置期望 " + expected + "，实际探测 " + probed +
        "（换模型/维度后必须重建评估 collection，禁止写入混合向量空间）",
    );
  }
}

/**
 * 建立 live 评测运行时：
 *   1. infra 连接 Milvus（与生产同一工厂）；
 *   2. 按 embedding 配置构造客户端（默认复用生产模型/网关；可显式覆盖）；
 *   3. 探测 embedding 维度并与期望值核对（不一致直接报错，不静默降级）；
 *   4. 以评估 collection + 探测维度构造 MilvusStore 并 initialize。
 */
export async function openEvalRagRuntime(options: OpenEvalRagRuntimeOptions = {}): Promise<EvalRagRuntime> {
  const connection = connectMilvus(config.milvus);
  if (!connection) {
    throw new RagEvalRuntimeError(
      "milvus_unconfigured",
      "Milvus 未配置或连接参数无效（config.milvus.address / TLS），无法运行 live 评测",
    );
  }
  const collection = resolveEvalCollection(options.collection);

  if (options.reset) {
    // 仅清空评估 collection（resolveEvalCollection 已保证不等于生产 collection）
    await connection.client.dropCollection({ collection_name: collection }).catch(() => undefined);
  }

  const embeddingOptions = options.embedding ?? {};
  const embeddingModel = resolveEvalEmbeddingModel(embeddingOptions.model);
  const embeddingGateway =
    embeddingOptions.baseUrl && embeddingOptions.apiKey
      ? { baseUrl: embeddingOptions.baseUrl, apiKey: embeddingOptions.apiKey }
      : undefined;
  const innerEmbeddings = new GatewayEmbeddings(embeddingModel, undefined, undefined, embeddingGateway);
  const cacheDir = (embeddingOptions.cacheDir ?? "").trim();
  let embeddings: EmbeddingsClient = innerEmbeddings;
  let embeddingCacheFile: string | null = null;
  if (cacheDir.length > 0) {
    const cached = new CachingEmbeddings({ dir: cacheDir, model: embeddingModel, inner: innerEmbeddings });
    embeddings = cached;
    embeddingCacheFile = cached.cacheFile;
  }
  let dimension: number;
  try {
    dimension = await embeddings.probeDimension();
    assertEmbeddingDimension(embeddingOptions.dimension ?? 0, dimension);
  } catch (err) {
    // 探测失败也要释放 gRPC 连接，避免调用方反复重试时泄漏
    await closeMilvus(connection);
    throw new RagEvalRuntimeError(
      "embedding_unavailable",
      "embedding 维度探测失败（AI 网关不可用或 Key 未配置）：" + errMessage(err),
      { cause: err },
    );
  }

  const store = new MilvusStore(connection, { collectionName: collection, dimension });
  await store.initialize();
  if (!store.available) {
    await closeMilvus(connection);
    throw new RagEvalRuntimeError(
      "milvus_unavailable",
      "Milvus 初始化失败（不可达/无权限/建集合失败）：collection=" + collection,
    );
  }

  return {
    connection,
    store,
    rag: new RAGService(embeddings, store),
    embeddings,
    embeddingCacheFile,
    collection,
    embeddingModel,
    dimension,
    close: async () => {
      await closeMilvus(connection);
    },
  };
}

/**
 * 临时切换 rerank 开关并执行（RAGService.search 直接读全局 config.rerank）。
 * 串行执行、finally 恢复，避免检索变体之间互相污染。
 */
export async function withRerankEnabled<T>(enabled: boolean, fn: () => Promise<T>): Promise<T> {
  const saved = config.rerank.enabled;
  config.rerank.enabled = enabled;
  try {
    return await fn();
  } finally {
    config.rerank.enabled = saved;
  }
}

/** 统一错误文案（Error / 任意值）。 */
export function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
