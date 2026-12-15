import { readFileSync } from "node:fs";
import { z } from "zod";
import type { LoadedRagEvalConfig } from "./config.js";
import type { GoldenCase } from "./types.js";

/**
 * 金标集加载与校验（纯 I/O，不做检索/评分）。
 *
 * 支持 jsonl（每行一个 case；空行与 # / // 注释行跳过）与 json（case 数组）。
 * 查询文本字段名由 config.dataset.queryField 决定，其余字段固定。
 */

export type RagEvalDatasetErrorCode =
  | "dataset_not_found"
  | "dataset_read_failed"
  | "dataset_parse_failed"
  | "dataset_invalid";

/** 金标集定位/读取/解析/校验失败。 */
export class RagEvalDatasetError extends Error {
  readonly code: RagEvalDatasetErrorCode;
  readonly datasetPath?: string;

  constructor(
    code: RagEvalDatasetErrorCode,
    message: string,
    options: { datasetPath?: string; cause?: unknown } = {},
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "RagEvalDatasetError";
    this.code = code;
    this.datasetPath = options.datasetPath;
  }
}

const expectedDocSchema = z.object({
  uploadUuid: z.string().trim().min(1, "expected.uploadUuid 不能为空"),
  chunkId: z.string().trim().min(1).optional(),
  grade: z
    .number()
    .int()
    .min(1, "expected.grade 必须是 1~3")
    .max(3, "expected.grade 必须是 1~3")
    .optional(),
});

const goldenCaseSchema = z.object({
  id: z.string().trim().min(1, "case.id 不能为空"),
  query: z.string().trim().min(1, "query 不能为空"),
  expected: z.array(expectedDocSchema).default([]),
  uploadUuids: z.array(z.string().trim().min(1)).optional(),
  expectedAnswerPoints: z.array(z.string()).optional(),
  negativeKeywords: z.array(z.string()).optional(),
  referenceAnswer: z.string().optional(),
  answerable: z.boolean().optional(),
  category: z.string().trim().optional(),
  tags: z.array(z.string()).optional(),
  notes: z.string().optional(),
});

function formatIssues(issues: z.ZodIssue[]): string {
  return issues
    .map((issue) => "  - " + (issue.path.length > 0 ? issue.path.join(".") : "(root)") + ": " + issue.message)
    .join("\n");
}

function parseCase(raw: unknown, index: number, queryField: string, datasetPath: string): GoldenCase {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new RagEvalDatasetError("dataset_invalid", "第 " + (index + 1) + " 条 case 不是对象：" + datasetPath, {
      datasetPath,
    });
  }
  const record = raw as Record<string, unknown>;
  // queryField 可配置：把配置的查询字段映射到统一的 query 字段
  const withQuery = { ...record, query: record[queryField] };
  const parsed = goldenCaseSchema.safeParse(withQuery);
  if (!parsed.success) {
    throw new RagEvalDatasetError(
      "dataset_invalid",
      "第 " + (index + 1) + " 条 case 校验失败：" + datasetPath + "\n" + formatIssues(parsed.error.issues),
      { datasetPath },
    );
  }
  return parsed.data as GoldenCase;
}

/** 读取并校验金标集；失败抛 RagEvalDatasetError（带 code 与数据集路径）。 */
export function loadGoldenCases(config: LoadedRagEvalConfig): GoldenCase[] {
  const datasetPath = config.dataset.path;
  let text: string;
  try {
    text = readFileSync(datasetPath, "utf8");
  } catch (err) {
    const errno = (err as NodeJS.ErrnoException).code;
    if (errno === "ENOENT" || errno === "ENOTDIR") {
      throw new RagEvalDatasetError("dataset_not_found", "找不到金标集：" + datasetPath, {
        datasetPath,
        cause: err,
      });
    }
    throw new RagEvalDatasetError(
      "dataset_read_failed",
      "读取金标集失败：" + datasetPath + "（" + (err instanceof Error ? err.message : String(err)) + "）",
      { datasetPath, cause: err },
    );
  }

  const rawCases: unknown[] = [];
  if (config.dataset.format === "json") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (err) {
      throw new RagEvalDatasetError("dataset_parse_failed", "JSON 解析失败：" + datasetPath, {
        datasetPath,
        cause: err,
      });
    }
    if (!Array.isArray(parsed)) {
      throw new RagEvalDatasetError("dataset_invalid", "json 格式的金标集必须是 case 数组：" + datasetPath, {
        datasetPath,
      });
    }
    rawCases.push(...parsed);
  } else {
    const lines = text.split("\n");
    lines.forEach((line, index) => {
      const trimmed = line.trim();
      if (trimmed.length === 0 || trimmed.startsWith("#") || trimmed.startsWith("//")) return;
      try {
        rawCases.push(JSON.parse(trimmed));
      } catch (err) {
        throw new RagEvalDatasetError(
          "dataset_parse_failed",
          "第 " + (index + 1) + " 行 JSON 解析失败：" + datasetPath,
          { datasetPath, cause: err },
        );
      }
    });
  }

  if (rawCases.length === 0) {
    throw new RagEvalDatasetError("dataset_invalid", "金标集为空：" + datasetPath, { datasetPath });
  }

  const cases = rawCases.map((raw, index) => parseCase(raw, index, config.dataset.queryField, datasetPath));

  const seen = new Set<string>();
  for (const item of cases) {
    if (seen.has(item.id)) {
      throw new RagEvalDatasetError("dataset_invalid", "case id 重复：" + item.id + "（" + datasetPath + "）", {
        datasetPath,
      });
    }
    seen.add(item.id);
  }
  return cases;
}

/** 指标计算需要的最大截断值（retrieval.k 的最大值）。 */
export function maxCutoff(config: LoadedRagEvalConfig): number {
  return Math.max(...config.retrieval.k);
}
