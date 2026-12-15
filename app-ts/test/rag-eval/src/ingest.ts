import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import type { LoadedRagEvalConfig } from "./config.js";
import { config } from "../../../src/config/index.js";
import { runWithConcurrency } from "./concurrency.js";
import { createProgressReporter, formatDuration, logEval } from "./log.js";
import { parseDocument } from "../../../src/doc-parser/index.js";
import { SemanticChunker } from "../../../src/rag/chunking.js";
import { ingestCloudDocument } from "../../../src/rag/ingestion.js";
import {
  DEFAULT_EVAL_UID,
  assertEvalUid,
  errMessage,
  openEvalRagRuntime,
  resolveEvalTable,
  resolveEvalEmbeddingModel,
} from "./rag-runtime.js";
import type { CorpusFile, IngestManifest } from "./types.js";

/**
 * 评测语料入库：dataset/corpus/** 的文档 -> 解析 -> 切块/embedding -> 评估向量表。
 *
 * 复用 app-ts 的**共享入库核心** ingestCloudDocument（与生产 /internal/rag/ingest
 * 完全同一条 chunk→embedding→版本化写入路径，与查询侧共用同一份 rag 包与 pgvector
 * 表结构），但写入**独立评估向量表**（默认 <生产表>_eval）与专用 eval uid。
 *
 * 注意：生产链路是 app-cloud 解析全文 → 调 app-ts /internal/rag/ingest；评测不发起
 * HTTP，而是本地解析文本后直接调用同一份入库核心，口径与生产一致。
 *
 * 幂等：入库核心对同一 upload_uuid 采用「先写新版本、再删旧版本」，
 * 重复跑不会产生重复 chunk；reset=true 仅用于清掉已从语料删除的文件。
 */

/** 支持的语料扩展名（与 doc-parser 一致；图片需要 OCR，评测语料先不支持）。 */
const SUPPORTED_EXTENSIONS = new Set(["txt", "md", "markdown", "html", "htm", "pdf", "docx", "pptx"]);

export interface IngestCorpusOptions {
  config: LoadedRagEvalConfig;
  /** 语料目录；缺省 <configDir>/dataset/corpus */
  corpusDir?: string;
  /** manifest 输出路径；缺省 <configDir>/dataset/manifest.json */
  manifestPath?: string;
  /** 评估专用 uid（正整数字符串）；缺省 DEFAULT_EVAL_UID */
  uid?: string;
  /** 评估向量表；缺省 <生产表>_eval */
  table?: string;
  /** 重灌前清空评估 collection（只允许评估 collection） */
  reset?: boolean;
  /** 只解析/估算 chunk 数、不连 PostgreSQL/网关（预检用） */
  dryRun?: boolean;
  /**
   * 强制重灌（忽略 manifest 指纹）。默认 false：语料/模型/切块参数都没变时
   * 直接复用已有索引，**不调用 embedding、不写向量表**（省钱关键）。
   */
  force?: boolean;
}

export interface IngestCorpusResult {
  collection: string;
  uid: string;
  files: CorpusFile[];
  totalChunks: number;
  /** dryRun 时为 null（不写 manifest） */
  manifestPath: string | null;
  /** true = 命中 manifest 指纹、跳过了 embedding/向量写入（零成本） */
  skipped: boolean;
}

/** 语料目录（绝对路径）。 */
export function resolveCorpusDir(config: LoadedRagEvalConfig, override?: string): string {
  if (override !== undefined && override.trim().length > 0) return resolve(override);
  if (config.dataset.corpusDir !== null) return config.dataset.corpusDir;
  return join(config.configDir, "dataset", "corpus");
}

/** manifest 输出路径（绝对路径）。 */
export function resolveManifestPath(config: LoadedRagEvalConfig, override?: string): string {
  return override !== undefined && override.trim().length > 0
    ? resolve(override)
    : join(config.configDir, "dataset", "manifest.json");
}

/** 把路径统一成 "/" 分隔（跨平台稳定）。 */
export function toPosixPath(value: string): string {
  return value.split(sep).join("/");
}

/**
 * 由语料相对路径确定性派生 upload_uuid（重灌后不变，金标集才能稳定引用）。
 * 形如 eval-<sha256 前 24 hex>，总长 29 < varchar(64)。
 */
export function stableUploadUuid(relativePath: string): string {
  const normalized = toPosixPath(relativePath);
  const hash = createHash("sha256").update(normalized).digest("hex").slice(0, 24);
  return "eval-" + hash;
}

/** 解析后正文的内容哈希（增量入库的变更判据）。 */
export function hashContent(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** 当前 app-ts 切块参数快照（参数变化必须重灌，manifest 不可复用）。 */
export function currentChunkParams(): IngestManifest["chunkParams"] {
  return {
    targetSize: config.chunk.targetSize,
    minSize: config.chunk.minSize,
    maxSize: config.chunk.maxSize,
    overlap: config.chunk.overlap,
  };
}

/** 读取并做最小结构校验的 manifest；缺失/损坏/旧格式（无 contentHash）→ null（触发重灌）。 */
function readIngestManifest(path: string): IngestManifest | null {
  if (!existsSync(path)) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
  if (typeof raw !== "object" || raw === null) return null;
  const m = raw as Partial<IngestManifest>;
  if (m.version !== 1 || typeof m.collection !== "string" || typeof m.uid !== "string") return null;
  if (!m.embedding || typeof m.embedding.model !== "string" || typeof m.embedding.dimension !== "number") {
    return null;
  }
  if (!m.chunkParams || typeof m.chunkParams.targetSize !== "number") return null;
  if (!Array.isArray(m.files) || m.files.length === 0) return null;
  for (const file of m.files) {
    if (
      !file ||
      typeof file.file !== "string" ||
      typeof file.uploadUuid !== "string" ||
      typeof file.contentHash !== "string"
    ) {
      return null;
    }
  }
  return m as IngestManifest;
}

/** 增量入库指纹（manifest 与当前语料/配置的比对依据）。 */
export interface IngestFingerprint {
  collection: string;
  uid: string;
  embeddingModel: string;
  /** 期望维度；0 = 未指定（不比对） */
  embeddingDimension: number;
  chunkParams: IngestManifest["chunkParams"];
  files: Array<{ file: string; contentHash: string }>;
}

/**
 * 纯函数：能否跳过入库。
 * 全部满足才跳过（→ 零 embedding 调用、零向量写入）：
 * 向量表名/uid 一致、embedding 模型一致（指定维度时维度一致）、切块参数一致、
 * 文件集合与正文哈希一致、upload_uuid 派生规则一致。
 */
export function shouldSkipIngest(existing: IngestManifest | null, current: IngestFingerprint): boolean {
  if (!existing) return false;
  if (existing.collection !== current.collection || existing.uid !== current.uid) return false;
  if (existing.embedding.model !== current.embeddingModel) return false;
  if (current.embeddingDimension > 0 && existing.embedding.dimension !== current.embeddingDimension) {
    return false;
  }
  const a = existing.chunkParams;
  const b = current.chunkParams;
  if (
    a.targetSize !== b.targetSize ||
    a.minSize !== b.minSize ||
    a.maxSize !== b.maxSize ||
    a.overlap !== b.overlap
  ) {
    return false;
  }
  if (existing.files.length !== current.files.length) return false;
  const byFile = new Map(existing.files.map((f) => [f.file, f]));
  for (const item of current.files) {
    const prev = byFile.get(item.file);
    if (!prev) return false;
    if (prev.contentHash !== item.contentHash) return false;
    if (prev.uploadUuid !== stableUploadUuid(item.file)) return false;
  }
  return true;
}

interface CorpusFileRef {
  abs: string;
  rel: string;
}

/** 递归列出语料文件（排序保证 manifest/入库顺序确定）。 */
function listCorpusFiles(corpusDir: string): CorpusFileRef[] {
  const found: CorpusFileRef[] = [];
  const walk = (current: string): void => {
    const entries = readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const abs = join(current, entry.name);
      if (entry.isDirectory()) {
        walk(abs);
        continue;
      }
      if (!entry.isFile()) continue;
      const ext = entry.name.toLowerCase().split(".").pop() ?? "";
      if (!SUPPORTED_EXTENSIONS.has(ext)) continue;
      found.push({ abs, rel: toPosixPath(relative(corpusDir, abs)) });
    }
  };
  walk(corpusDir);
  return found;
}

/** 标题取文件名去扩展名（与入库核心的 title 语义一致）。 */
function titleFor(relativePath: string): string {
  const base = toPosixPath(relativePath).split("/").pop() ?? relativePath;
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(0, dot) : base;
}

interface ParsedCorpusFile {
  file: string;
  uploadUuid: string;
  title: string;
  text: string;
  contentHash: string;
  mime?: string;
}

/**
 * 把语料写入评估向量表，并输出 dataset/manifest.json（文件 -> uploadUuid）。
 * 失败即抛错（fail-fast），不会写出与已入库内容不一致的 manifest。
 */
export async function ingestCorpus(options: IngestCorpusOptions): Promise<IngestCorpusResult> {
  const corpusDir = resolveCorpusDir(options.config, options.corpusDir);
  if (!existsSync(corpusDir)) {
    throw new Error(
      "语料目录不存在：" + corpusDir + "；请先放 dataset/corpus/*.md|txt|pdf|docx 等文档",
    );
  }

  const refs = listCorpusFiles(corpusDir);
  if (refs.length === 0) {
    throw new Error("语料目录为空：" + corpusDir);
  }

  const uid = assertEvalUid(options.uid ?? DEFAULT_EVAL_UID);
  const collection = resolveEvalTable(options.table);
  const manifestPath = resolveManifestPath(options.config, options.manifestPath);

  // 1. 解析全部语料（dryRun 也走到这一步，用于预检格式）
  const parsedFiles: ParsedCorpusFile[] = [];
  for (const ref of refs) {
    const buffer = readFileSync(ref.abs);
    let parsed: { text: string; mime: string };
    try {
      parsed = await parseDocument(ref.rel, buffer);
    } catch (err) {
      throw new Error("解析语料失败 " + ref.rel + "：" + errMessage(err));
    }
    const text = parsed.text.trim();
    if (text.length < 10) {
      throw new Error("语料过短（<10 字符，入库核心会跳过）：" + ref.rel);
    }
    parsedFiles.push({
      file: ref.rel,
      uploadUuid: stableUploadUuid(ref.rel),
      title: titleFor(ref.rel),
      text,
      contentHash: hashContent(text),
      mime: parsed.mime,
    });
  }

  // 1.5 增量入库：语料/模型/切块参数都没变 → 直接复用（零 embedding 调用、零向量写入）
  // 这是评测反复跑指标的主要省钱点；reset/force 可强制重灌。
  if (!options.dryRun && !options.force && !options.reset) {
    const existing = readIngestManifest(manifestPath);
    const skip = shouldSkipIngest(existing, {
      collection,
      uid,
      embeddingModel: resolveEvalEmbeddingModel(options.config.embedding.model),
      embeddingDimension: options.config.embedding.dimension,
      chunkParams: currentChunkParams(),
      files: parsedFiles.map((item) => ({ file: item.file, contentHash: item.contentHash })),
    });
    if (existing && skip) {
      return {
        collection,
        uid,
        files: existing.files,
        totalChunks: existing.files.reduce((sum, item) => sum + item.chunks, 0),
        manifestPath,
        skipped: true,
      };
    }
  }

  // chunk 数估算与实际入库使用同一 chunker 与过滤条件（embeddingText > 5）
  const chunker = new SemanticChunker();
  const estimateChunks = (text: string, title: string): number =>
    chunker.chunk(text, title).filter((chunk) => chunk.embeddingText.length > 5).length;

  if (options.dryRun) {
    const files: CorpusFile[] = parsedFiles.map((item) => ({
      file: item.file,
      uploadUuid: item.uploadUuid,
      title: item.title,
      chunks: estimateChunks(item.text, item.title),
      contentHash: item.contentHash,
      mime: item.mime,
    }));
    return {
      collection,
      uid,
      files,
      totalChunks: files.reduce((sum, item) => sum + item.chunks, 0),
      manifestPath: null,
      skipped: false,
    };
  }

  // 2. 入库（先建运行时，再逐篇走共享入库核心；失败直接抛）
  // embedding 口径来自 config.embedding：缺省 = 与生产同一模型/网关；可显式覆盖（独立向量表，不影响生产）
  const runtime = await openEvalRagRuntime({
    table: collection,
    reset: options.reset,
    embedding: options.config.embedding,
    postgres: options.config.storage,
  });
  const embeddingModel = runtime.embeddingModel;
  const embeddingDimension = runtime.dimension;
  logEval(
    "入库开始：files=" + parsedFiles.length + " ingestConcurrency=" + options.config.run.ingestConcurrency,
  );
  const ingestStartedAt = Date.now();
  const files = new Array<CorpusFile | undefined>(parsedFiles.length);
  const progress = createProgressReporter("入库", parsedFiles.length, ingestStartedAt);
  try {
    const taskResults = await runWithConcurrency(
      parsedFiles,
      async (item) => {
        // 与生产 /internal/rag/ingest 共用同一条核心：本地解析文本 + 评估向量表
        // 的 store/embeddings，不再依赖 RAGService.addCloudContent 的内部实现。
        const { chunks } = await ingestCloudDocument(
          { embeddings: runtime.embeddings, store: runtime.store },
          {
            uploadUuid: item.uploadUuid,
            uid,
            title: item.title,
            content: item.text,
            sourceType: "eval",
          },
        );
        if (chunks <= 0) {
          throw new Error("写入 0 个 chunk（内容过短或写入失败）：" + item.file);
        }
        return {
          file: item.file,
          uploadUuid: item.uploadUuid,
          title: item.title,
          chunks,
          contentHash: item.contentHash,
          mime: item.mime,
        } satisfies CorpusFile;
      },
      {
        concurrency: options.config.run.ingestConcurrency,
        onTaskDone: (done, _total, failed) => progress(done, failed),
      },
    );
    const failure = taskResults.find((result) => result.error !== null);
    if (failure) throw failure.error;
    taskResults.forEach((result, index) => {
      files[index] = result.value as CorpusFile;
    });
  } finally {
    await runtime.close();
  }
  const ingested = files as CorpusFile[];
  logEval(
    "入库完成：files=" + ingested.length + " chunks=" +
      ingested.reduce((sum, item) => sum + item.chunks, 0) +
      " 用时 " + formatDuration(Date.now() - ingestStartedAt),
  );
  // 3. 写 manifest（供增量复用、金标集与回放核对 uploadUuid 映射）
  mkdirSync(dirname(manifestPath), { recursive: true });
  const manifest: IngestManifest = {
    version: 1,
    collection,
    uid,
    embedding: { model: embeddingModel, dimension: embeddingDimension },
    chunkParams: currentChunkParams(),
    generatedAt: new Date().toISOString(),
    files: ingested,
  };
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");

  return {
    collection,
    uid,
    files: ingested,
    totalChunks: ingested.reduce((sum, item) => sum + item.chunks, 0),
    manifestPath,
    skipped: false,
  };
}
