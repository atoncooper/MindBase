import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { LoadedRagEvalConfig } from "./config.js";
import type { RecordedCase } from "./types.js";

/**
 * 离线回放文件 I/O：<recordingsDir>/<variant>.jsonl，一行一个 RecordedCase。
 *
 * 生成：retrieve.ts 在每个 case 完成后立即 append（崩溃不丢已完成的 case），
 * 变体结束时再按金标顺序原子重写一次；同时写 <variant>.meta.json 记录配置指纹，
 * 重启时指纹一致才断点续录，配置变化/旧格式自动归档并重跑。
 * 读取：离线指标只读这些文件，不碰 PostgreSQL/网关。
 */

export type RagEvalRecordingsErrorCode =
  | "recordings_unconfigured"
  | "recordings_not_found"
  | "recordings_parse_failed"
  | "recordings_invalid";

/** 回放文件定位/读取/解析/校验失败。 */
export class RagEvalRecordingsError extends Error {
  readonly code: RagEvalRecordingsErrorCode;
  readonly path?: string;

  constructor(
    code: RagEvalRecordingsErrorCode,
    message: string,
    options: { path?: string; cause?: unknown } = {},
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "RagEvalRecordingsError";
    this.code = code;
    this.path = options.path;
  }
}

const recordedDocSchema = z.object({
  chunkId: z.string(),
  uploadUuid: z.string().optional(),
  title: z.string().optional(),
  sectionTitle: z.string().optional(),
  contentType: z.string().optional(),
  score: z.number().optional(),
  rerankScore: z.number().optional(),
  text: z.string().optional(),
});

const recordedCaseSchema = z.object({
  caseId: z.string().trim().min(1),
  query: z.string(),
  documents: z.array(recordedDocSchema),
  error: z.string().optional(),
  durationMs: z.number().nonnegative().optional(),
  answer: z.string().optional(),
  answerError: z.string().optional(),
  contextChars: z.number().nonnegative().optional(),
  contextRecall: z.number().min(0).max(1).optional(),
  promptTokens: z.number().nonnegative().optional(),
  completionTokens: z.number().nonnegative().optional(),
  generationMs: z.number().nonnegative().optional(),
});

function formatIssues(issues: z.ZodIssue[]): string {
  return issues
    .map((issue) => "  - " + (issue.path.length > 0 ? issue.path.join(".") : "(root)") + ": " + issue.message)
    .join("\n");
}

/** 某个检索变体的回放文件绝对路径。 */
export function recordingsPath(config: LoadedRagEvalConfig, variantId: string): string {
  const dir = config.dataset.recordingsDir;
  if (!dir) {
    throw new RagEvalRecordingsError(
      "recordings_unconfigured",
      "dataset.recordingsDir 未配置：离线回放读取与回放写入都需要它（run.mode=live 时也必须保留该目录）",
    );
  }
  if (variantId.trim().length === 0) {
    throw new RagEvalRecordingsError("recordings_invalid", "检索变体 id 不能为空");
  }
  return join(dir, variantId + ".jsonl");
}

/** 某个检索变体的断点续录元数据路径。 */
export function recordingsMetaPath(config: LoadedRagEvalConfig, variantId: string): string {
  return recordingsPath(config, variantId).replace(/\.jsonl$/, ".meta.json");
}

/** 断点续录元数据：配置指纹不一致时旧回放不可复用。 */
export interface RecordingsMeta {
  schemaVersion: number;
  variant: string;
  fingerprint: string;
  createdAt: string;
  description: Record<string, unknown>;
}

export interface RecordingsResumeState {
  path: string;
  metaPath: string;
  /** 文件里所有已存在的记录（含失败记录） */
  records: RecordedCase[];
  /** 可复用的成功记录（失败记录会被剔除并重跑） */
  reusable: RecordedCase[];
  /** 旧文件被归档到的路径；null = 没有归档 */
  archivedPath: string | null;
  /** true = 这是新一轮（无旧文件 / 配置不兼容 / 强制重跑） */
  fresh: boolean;
  /** 解析时丢弃的损坏行数 */
  corruptLines: number;
  /** 被剔除、需要重跑的失败记录数 */
  retriedErrors: number;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function datasetStat(path: string): { path: string; size: number; mtimeMs: number } | { path: string } {
  try {
    const stat = statSync(path);
    return { path, size: stat.size, mtimeMs: stat.mtimeMs };
  } catch {
    return { path };
  }
}

/**
 * 配置指纹：数据集文件、embedding、检索变体、生成参数任一变化都不可复用旧回放。
 * 只记录 hash，不把 apiKey 等敏感值写进 meta。
 */
export function buildRecordingsFingerprint(
  config: LoadedRagEvalConfig,
  variantId: string,
): { fingerprint: string; description: Record<string, unknown> } {
  const variant = config.retrieval.variants.find((item) => item.id === variantId) ?? null;
  const description: Record<string, unknown> = {
    schemaVersion: 2,
    dataset: datasetStat(config.dataset.path),
    embedding: {
      model: config.embedding.model,
      dimension: config.embedding.dimension,
      baseUrl: config.embedding.baseUrl,
    },
    retrieval: {
      variant,
      k: config.retrieval.k,
      defaultK: config.retrieval.defaultK,
    },
    generation: config.generation.enabled
      ? {
          enabled: true,
          model: config.generation.model,
          baseUrl: config.generation.baseUrl,
          maxContextChars: config.generation.maxContextChars,
          maxTokens: config.generation.maxTokens,
          temperature: config.generation.temperature,
        }
      : { enabled: false },
  };
  return { fingerprint: sha256(JSON.stringify(description)), description };
}

function writeMetaFile(metaPath: string, meta: RecordingsMeta): void {
  mkdirSync(dirname(metaPath), { recursive: true });
  const tmp = metaPath + ".tmp-" + process.pid;
  writeFileSync(tmp, JSON.stringify(meta, null, 2) + "\n", "utf8");
  renameSync(tmp, metaPath);
}

function readMetaFile(metaPath: string): RecordingsMeta | null {
  try {
    const parsed = JSON.parse(readFileSync(metaPath, "utf8")) as RecordingsMeta;
    if (parsed.schemaVersion !== 2 || typeof parsed.fingerprint !== "string") return null;
    return parsed;
  } catch {
    return null;
  }
}

/** 原子写：先写临时文件再 rename，避免进程中断留下半个文件。 */
function writeFileAtomic(path: string, body: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = path + ".tmp-" + process.pid + "-" + Date.now();
  writeFileSync(tmp, body, "utf8");
  renameSync(tmp, path);
}

/** 追加一条回放（每个 case 完成后立即调用，崩溃只丢当前 case）。 */
export function appendRecordedCase(
  config: LoadedRagEvalConfig,
  variantId: string,
  record: RecordedCase,
): string {
  const path = recordingsPath(config, variantId);
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, JSON.stringify(record) + "\n", "utf8");
  return path;
}

/** 写入某变体的回放文件（覆盖，原子写）；返回绝对路径。 */
export function writeRecordings(
  config: LoadedRagEvalConfig,
  variantId: string,
  cases: RecordedCase[],
): string {
  const path = recordingsPath(config, variantId);
  const body = cases.map((item) => JSON.stringify(item)).join("\n");
  writeFileAtomic(path, cases.length > 0 ? body + "\n" : "");
  return path;
}

/**
 * 变体结束后的最终整理：按金标顺序原子重写，保证提交/CI 回放顺序稳定。
 * 已有 metadata 保持不变。
 */
export function finalizeRecordings(
  config: LoadedRagEvalConfig,
  variantId: string,
  cases: RecordedCase[],
): string {
  const path = writeRecordings(config, variantId, cases);
  const metaPath = recordingsMetaPath(config, variantId);
  if (!existsSync(metaPath)) {
    const { fingerprint, description } = buildRecordingsFingerprint(config, variantId);
    writeMetaFile(metaPath, {
      schemaVersion: 2,
      variant: variantId,
      fingerprint,
      createdAt: new Date().toISOString(),
      description,
    });
  }
  return path;
}

/** 解析回放文件（宽松模式：跳过损坏行，按 caseId 去重，最后出现的覆盖前面）。 */
function parseRecordedCasesLenient(text: string): { records: RecordedCase[]; corruptLines: number } {
  const byId = new Map<string, RecordedCase>();
  let corruptLines = 0;
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    try {
      const parsed = recordedCaseSchema.safeParse(JSON.parse(trimmed));
      if (!parsed.success) {
        corruptLines += 1;
        continue;
      }
      byId.set(parsed.data.caseId, parsed.data as RecordedCase);
    } catch {
      corruptLines += 1;
    }
  }
  return { records: [...byId.values()], corruptLines };
}

function archiveRecordings(path: string, metaPath: string, reason: string): string | null {
  if (!existsSync(path)) {
    rmSync(metaPath, { force: true });
    return null;
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const archived = path + ".stale-" + stamp;
  renameSync(path, archived);
  rmSync(metaPath, { force: true });
  return archived;
}

/**
 * 断点续录准备：
 * - 无文件 → 新跑，写入 meta；
 * - meta 缺失/指纹不一致/force → 旧文件归档为 .stale-<时间>，新跑；
 * - 指纹一致 → 返回可复用记录；损坏行/失败记录会从文件剔除并在本次重跑。
 */
export function prepareRecordingsForResume(
  config: LoadedRagEvalConfig,
  variantId: string,
  options: { force?: boolean } = {},
): RecordingsResumeState {
  const path = recordingsPath(config, variantId);
  const metaPath = recordingsMetaPath(config, variantId);
  const { fingerprint, description } = buildRecordingsFingerprint(config, variantId);

  const fresh = (archivedPath: string | null): RecordingsResumeState => {
    writeMetaFile(metaPath, {
      schemaVersion: 2,
      variant: variantId,
      fingerprint,
      createdAt: new Date().toISOString(),
      description,
    });
    return {
      path,
      metaPath,
      records: [],
      reusable: [],
      archivedPath,
      fresh: true,
      corruptLines: 0,
      retriedErrors: 0,
    };
  };

  if (!existsSync(path)) return fresh(null);

  if (options.force) return fresh(archiveRecordings(path, metaPath, "force"));

  const meta = readMetaFile(metaPath);
  if (meta === null) {
    return fresh(archiveRecordings(path, metaPath, "missing-or-invalid-meta"));
  }
  if (meta.fingerprint !== fingerprint) {
    return fresh(archiveRecordings(path, metaPath, "config-mismatch"));
  }

  const parsed = parseRecordedCasesLenient(readFileSync(path, "utf8"));
  const reusable = parsed.records.filter((record) => record.error === undefined);
  const retriedErrors = parsed.records.length - reusable.length;

  // 损坏行/失败记录从文件剔除，避免后续 append 继续堆积脏数据
  if (parsed.corruptLines > 0 || retriedErrors > 0) {
    writeFileAtomic(path, reusable.map((record) => JSON.stringify(record)).join("\n") + (reusable.length > 0 ? "\n" : ""));
  }

  return {
    path,
    metaPath,
    records: parsed.records,
    reusable,
    archivedPath: null,
    fresh: false,
    corruptLines: parsed.corruptLines,
    retriedErrors,
  };
}

/** 读取并校验某变体的回放文件（严格模式；离线指标用，损坏直接报错）。 */
export function readRecordings(config: LoadedRagEvalConfig, variantId: string): RecordedCase[] {
  const path = recordingsPath(config, variantId);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    const errno = (err as NodeJS.ErrnoException).code;
    if (errno === "ENOENT" || errno === "ENOTDIR") {
      throw new RagEvalRecordingsError("recordings_not_found", "找不到回放文件：" + path, { path, cause: err });
    }
    throw new RagEvalRecordingsError(
      "recordings_parse_failed",
      "读取回放文件失败：" + path + "（" + (err instanceof Error ? err.message : String(err)) + "）",
      { path, cause: err },
    );
  }

  const cases: RecordedCase[] = [];
  const lines = text.split("\n");
  lines.forEach((line, index) => {
    const trimmed = line.trim();
    if (trimmed.length === 0) return;
    let raw: unknown;
    try {
      raw = JSON.parse(trimmed);
    } catch (err) {
      throw new RagEvalRecordingsError(
        "recordings_parse_failed",
        "第 " + (index + 1) + " 行 JSON 解析失败：" + path,
        { path, cause: err },
      );
    }
    const parsed = recordedCaseSchema.safeParse(raw);
    if (!parsed.success) {
      throw new RagEvalRecordingsError(
        "recordings_invalid",
        "第 " + (index + 1) + " 行回放数据校验失败：" + path + "\n" + formatIssues(parsed.error.issues),
        { path },
      );
    }
    cases.push(parsed.data as RecordedCase);
  });
  return cases;
}
