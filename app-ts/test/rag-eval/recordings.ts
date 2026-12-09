import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { LoadedRagEvalConfig } from "./config.js";
import type { RecordedCase } from "./types.js";

/**
 * 离线回放文件 I/O：<recordingsDir>/<variant>.jsonl，一行一个 RecordedCase。
 *
 * 生成：retrieve.ts 在 live 模式跑完后写入（建议随数据集提交，CI 离线回放）。
 * 读取：后续指标计算只读这些文件，不碰 Milvus/网关。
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

/** 写入某变体的回放文件（覆盖）；返回绝对路径。 */
export function writeRecordings(
  config: LoadedRagEvalConfig,
  variantId: string,
  cases: RecordedCase[],
): string {
  const path = recordingsPath(config, variantId);
  mkdirSync(dirname(path), { recursive: true });
  const body = cases.map((item) => JSON.stringify(item)).join("\n");
  writeFileSync(path, cases.length > 0 ? body + "\n" : "", "utf8");
  return path;
}

/** 读取并校验某变体的回放文件；失败抛 RagEvalRecordingsError。 */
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
