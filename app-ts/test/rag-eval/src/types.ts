/**
 * RAG 评估的数据契约：金标 case、离线回放、入库清单。
 *
 * 只描述文件格式，不含 I/O；读写分别在 dataset.ts / recordings.ts。
 */

/** 金标期望命中的文档。 */
export interface ExpectedDoc {
  /** 云盘文档 id（金标主键；重灌后保持稳定）。 */
  uploadUuid: string;
  /**
   * 可选诊断字段：chunk id 形如 "<uploadUuid>:<version>:<index>"。
   * version 每次重灌都会变，因此只用于排查，不参与指标匹配。
   */
  chunkId?: string;
  /** nDCG 分级：1（弱相关）~3（强相关）；缺省按 1 处理。 */
  grade?: number;
}

/** 一条金标查询（dataset/*.jsonl 的一行）。 */
export interface GoldenCase {
  id: string;
  query: string;
  /** 期望命中的文档；空数组表示该 case 只做生成质量判分。 */
  expected: ExpectedDoc[];
  /** 可选：限定检索范围（与产品 scope.uploadUuids 一致）。 */
  uploadUuids?: string[];
  /** 可选：judge 判分用的答案要点。 */
  expectedAnswerPoints?: string[];
  /** 可选：judge 判分用的禁止出现词。 */
  negativeKeywords?: string[];
  /** 可选：参考答案全文（生成指标 F1/ROUGE-L 用；缺失时用 expectedAnswerPoints 拼接）。 */
  referenceAnswer?: string;
  /** 可选：是否可回答（false = 负例/应拒答；缺省 true）。 */
  answerable?: boolean;
  category?: string;
  tags?: string[];
  notes?: string;
}

/** 回放中的一条检索结果（数组顺序即排名）。 */
export interface RecordedDoc {
  chunkId: string;
  uploadUuid?: string;
  title?: string;
  sectionTitle?: string;
  contentType?: string;
  score?: number;
  rerankScore?: number;
  /** 正文截断（便于人工排查；指标不使用）。 */
  text?: string;
}

/** 一个 case 在某检索变体下的结果。 */
export interface RecordedCase {
  caseId: string;
  query: string;
  documents: RecordedDoc[];
  /** 该 case 检索失败时的错误（保留其余 case 继续评测）。 */
  error?: string;
  /** 该 case 检索耗时（毫秒；旧回放文件可能没有该字段）。 */
  durationMs?: number;
  /** 生成答案（generation.enabled=true 时写入）。 */
  answer?: string;
  /** 生成失败原因（不影响检索录制）。 */
  answerError?: string;
  /** 拼进生成 prompt 的检索上下文字符数。 */
  contextChars?: number;
  /** 命中答案要点在检索上下文中的覆盖率（录制时计算，0~1）。 */
  contextRecall?: number;
  /** 生成本次耗时（毫秒；检索耗时在 durationMs）。 */
  generationMs?: number;
  /** 生成 token 用量（OpenAI 兼容 usage，可能缺失）。 */
  promptTokens?: number;
  completionTokens?: number;
}

/** 入库清单中的一篇语料。 */
export interface CorpusFile {
  /** 相对 corpus 根目录的路径（统一使用 "/" 分隔）。 */
  file: string;
  /** 写入 pgvector 表的 upload_uuid（由相对路径确定性派生）。 */
  uploadUuid: string;
  title: string;
  /** 实际写入的 chunk 数。 */
  chunks: number;
  /** 解析后正文的 sha256（增量入库的变更判据）。 */
  contentHash: string;
  mime?: string;
}

/** 离线生成/上下文质量评测的单条 case 输入（从金标 + 回放合并）。 */
export interface RagEvalGenerationResult {
  variant: string;
  caseId: string;
  /** false = 负例/应拒答。 */
  answerable: boolean;
  expectedAnswerPoints: string[];
  referenceAnswer?: string;
  negativeKeywords?: string[];
  answer?: string;
  answerError?: string;
  contextChars?: number;
  contextRecall?: number;
  promptTokens?: number;
  completionTokens?: number;
}

/** dataset/manifest.json：语料文件到 uploadUuid 的映射，随数据集提交。 */
export interface IngestManifest {
  version: 1;
  collection: string;
  uid: string;
  /** 入库使用的 embedding 口径（模型 + 探测维度），供报告/复现核对。 */
  embedding: { model: string; dimension: number };
  /** 入库时的切块参数（参数变化必须重灌，否则 manifest 不可复用）。 */
  chunkParams: { targetSize: number; minSize: number; maxSize: number; overlap: number };
  /** ISO 时间；仅记录，不参与指标。 */
  generatedAt: string;
  files: CorpusFile[];
}
