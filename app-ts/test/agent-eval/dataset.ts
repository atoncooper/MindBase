import { readFileSync } from "node:fs";
import { z } from "zod";
import type { AgentEvalAgentName, LoadedAgentEvalConfig } from "./config.js";

/**
 * golden 任务集加载与校验（纯 I/O，不跑 agent）。
 *
 * 与 rag-eval 的 dataset.ts 同构：jsonl（每行一个 task，空行与 # / // 注释行跳过）
 * 或 json（数组）；任务描述字段名由 config.dataset.taskField 决定。
 *
 * 阶段 3 的执行器会消费这里校验过的 AgentEvalTask：replay 模式回放录制、
 * live 模式跑真实 agent，再按 expect 做规则断言 + 可选 judge。
 */

/** 录制/断言支持的 artifact 类型（与 src/tools 的 Artifact.kind 对齐）。 */
export const KNOWN_ARTIFACT_KINDS = [
  "file",
  "quiz",
  "quiz_grading",
  "academic_project",
  "academic_literature",
  "academic_manuscript",
  "academic_evidence",
  "academic_analysis",
] as const;
export type AgentEvalArtifactKind = (typeof KNOWN_ARTIFACT_KINDS)[number];

/** 交互类型（ask_user 工具产出的 interact 帧）。 */
export const INTERACTION_KINDS = ["clarify", "confirm", "form"] as const;
export type AgentEvalInteractionKind = (typeof INTERACTION_KINDS)[number];

/** 工具调用期望。 */
export interface AgentEvalToolExpectation {
  /** 必须调用的工具（按集合判定，不要求顺序） */
  mustCall?: string[];
  /** 禁止调用的工具（出现即失败） */
  mustNotCall?: string[];
  /** 允许调用的工具集合（缺省 = agent 自身白名单）；出现集合外工具即失败 */
  allow?: string[];
}

/** judge 判分期望（阶段 3 用于选择是否送判 / 注入答案要点）。 */
export interface AgentEvalJudgeExpectation {
  /** false = 该任务跳过 judge（缺省 = 用全局配置） */
  enabled?: boolean;
  /** 答案要点（judge rubric 的输入） */
  points?: string[];
}

/** 一个任务的期望。 */
export interface AgentEvalExpectation {
  tools?: AgentEvalToolExpectation;
  /** 期望出现的 artifact 类型（子集判定） */
  artifacts?: AgentEvalArtifactKind[];
  /** 断言规则（DSL，见 isValidAgentEvalRule） */
  rules?: string[];
  /** 期望产生的交互类型（ask_user） */
  interaction?: AgentEvalInteractionKind;
  judge?: AgentEvalJudgeExpectation;
}

/** 一条 golden 任务。 */
export interface AgentEvalTask {
  id: string;
  /** 被测 agent；缺省 = config.agent.name */
  agent?: AgentEvalAgentName;
  task: string;
  expect: AgentEvalExpectation;
  tags?: string[];
  notes?: string;
}

export type AgentEvalDatasetErrorCode =
  | "dataset_not_found"
  | "dataset_read_failed"
  | "dataset_parse_failed"
  | "dataset_invalid";

/** golden 任务集定位/读取/解析/校验失败。 */
export class AgentEvalDatasetError extends Error {
  readonly code: AgentEvalDatasetErrorCode;
  readonly datasetPath?: string;

  constructor(
    code: AgentEvalDatasetErrorCode,
    message: string,
    options: { datasetPath?: string; cause?: unknown } = {},
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "AgentEvalDatasetError";
    this.code = code;
    this.datasetPath = options.datasetPath;
  }
}

/**
 * 断言规则 DSL（阶段 3 执行器实现求值）：
 *  - text_non_empty / no_error / must_cite_sources / has_interaction（无参）
 *  - text_contains:<子串> / text_not_contains:<子串>
 *  - artifact:<kind>（kind 见 KNOWN_ARTIFACT_KINDS）
 *  - min_tool_calls:<n> / max_tool_calls:<n> / max_steps:<n>（n 为正整数）
 */
export function isValidAgentEvalRule(rule: string): boolean {
  const simple = new Set(["text_non_empty", "no_error", "must_cite_sources", "has_interaction"]);
  if (simple.has(rule)) return true;
  const colon = rule.indexOf(":");
  if (colon <= 0) return false;
  const prefix = rule.slice(0, colon);
  const value = rule.slice(colon + 1);
  switch (prefix) {
    case "text_contains":
    case "text_not_contains":
      return value.trim().length > 0;
    case "artifact":
      return (KNOWN_ARTIFACT_KINDS as readonly string[]).includes(value);
    case "min_tool_calls":
    case "max_tool_calls":
    case "max_steps":
      return /^[1-9][0-9]*$/.test(value);
    default:
      return false;
  }
}

// ---------------------------------------------------------------------------
// schema
// ---------------------------------------------------------------------------

const toolsSchema = z
  .object({
    mustCall: z.array(z.string().trim().min(1, "mustCall 不能包含空字符串")).optional(),
    mustNotCall: z.array(z.string().trim().min(1, "mustNotCall 不能包含空字符串")).optional(),
    allow: z.array(z.string().trim().min(1, "allow 不能包含空字符串")).optional(),
  })
  .strict()
  .superRefine((tools, ctx) => {
    for (const field of ["mustCall", "mustNotCall", "allow"] as const) {
      const values = tools[field];
      if (values && new Set(values).size !== values.length) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [field],
          message: "tools." + field + " 存在重复工具名，请去重",
        });
      }
    }
    const must = new Set(tools.mustCall ?? []);
    const overlap = (tools.mustNotCall ?? []).filter((tool) => must.has(tool));
    if (overlap.length > 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["mustNotCall"],
        message: "mustCall 与 mustNotCall 不能包含同一工具：" + overlap.join(", "),
      });
    }
  });

const judgeExpectationSchema = z
  .object({
    enabled: z.boolean().optional(),
    points: z.array(z.string().trim().min(1, "judge.points 不能包含空字符串")).optional(),
  })
  .strict();

const expectationSchema = z
  .object({
    tools: toolsSchema.optional(),
    artifacts: z.array(z.enum(KNOWN_ARTIFACT_KINDS)).optional(),
    rules: z
      .array(
        z
          .string()
          .trim()
          .min(1, "rules 不能包含空字符串")
          .refine(isValidAgentEvalRule, "非法规则（见 dataset.ts 的 DSL 说明）"),
      )
      .optional(),
    interaction: z.enum(INTERACTION_KINDS).optional(),
    judge: judgeExpectationSchema.optional(),
  })
  .strict()
  .superRefine((expect, ctx) => {
    const hasTools =
      !!expect.tools &&
      ((expect.tools.mustCall?.length ?? 0) > 0 ||
        (expect.tools.mustNotCall?.length ?? 0) > 0 ||
        (expect.tools.allow?.length ?? 0) > 0);
    const hasArtifacts = (expect.artifacts?.length ?? 0) > 0;
    const hasRules = (expect.rules?.length ?? 0) > 0;
    const hasInteraction = expect.interaction !== undefined;
    const hasJudge =
      expect.judge !== undefined &&
      (expect.judge.enabled === false || (expect.judge.points?.length ?? 0) > 0 || expect.judge.enabled === true);
    if (!hasTools && !hasArtifacts && !hasRules && !hasInteraction && !hasJudge) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [],
        message: "expect 至少声明一项期望（tools/artifacts/rules/interaction/judge）",
      });
    }
  });

const taskSchema = z
  .object({
    id: z.string().trim().min(1, "task.id 不能为空"),
    agent: z.enum(["main", "note", "code", "quiz", "board"]).optional(),
    task: z.string().trim().min(1, "task 不能为空"),
    expect: expectationSchema,
    tags: z.array(z.string().trim().min(1, "tags 不能包含空字符串")).optional(),
    notes: z.string().optional(),
  })
  .strict();

// ---------------------------------------------------------------------------
// load
// ---------------------------------------------------------------------------

function formatIssues(issues: z.ZodIssue[]): string {
  return issues
    .map((issue) => "  - " + (issue.path.length > 0 ? issue.path.join(".") : "(root)") + ": " + issue.message)
    .join("\n");
}

function parseTask(raw: unknown, index: number, taskField: string, datasetPath: string): AgentEvalTask {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new AgentEvalDatasetError("dataset_invalid", "第 " + (index + 1) + " 条 task 不是对象：" + datasetPath, {
      datasetPath,
    });
  }
  const record = raw as Record<string, unknown>;
  // taskField 可配置：把配置的任务字段映射到统一的 task 字段（并移除原字段，避免 strict 拒绝）
  const { [taskField]: taskValue, ...rest } = record;
  const withTask = { ...rest, task: taskValue };
  const parsed = taskSchema.safeParse(withTask);
  if (!parsed.success) {
    throw new AgentEvalDatasetError(
      "dataset_invalid",
      "第 " + (index + 1) + " 条 task 校验失败：" + datasetPath + "\n" + formatIssues(parsed.error.issues),
      { datasetPath },
    );
  }
  return parsed.data as AgentEvalTask;
}

/** 读取并校验 golden 任务集；失败抛 AgentEvalDatasetError（带 code 与数据集路径）。 */
export function loadAgentTasks(config: LoadedAgentEvalConfig): AgentEvalTask[] {
  const datasetPath = config.dataset.path;
  let text: string;
  try {
    text = readFileSync(datasetPath, "utf8");
  } catch (err) {
    const errno = (err as NodeJS.ErrnoException).code;
    if (errno === "ENOENT" || errno === "ENOTDIR") {
      throw new AgentEvalDatasetError("dataset_not_found", "找不到 golden 任务集：" + datasetPath, {
        datasetPath,
        cause: err,
      });
    }
    throw new AgentEvalDatasetError(
      "dataset_read_failed",
      "读取 golden 任务集失败：" + datasetPath + "（" + (err instanceof Error ? err.message : String(err)) + "）",
      { datasetPath, cause: err },
    );
  }

  const rawTasks: unknown[] = [];
  if (config.dataset.format === "json") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (err) {
      throw new AgentEvalDatasetError("dataset_parse_failed", "JSON 解析失败：" + datasetPath, {
        datasetPath,
        cause: err,
      });
    }
    if (!Array.isArray(parsed)) {
      throw new AgentEvalDatasetError("dataset_invalid", "json 格式的 golden 任务集必须是数组：" + datasetPath, {
        datasetPath,
      });
    }
    rawTasks.push(...parsed);
  } else {
    const lines = text.split("\n");
    lines.forEach((line, index) => {
      const trimmed = line.trim();
      if (trimmed.length === 0 || trimmed.startsWith("#") || trimmed.startsWith("//")) return;
      try {
        rawTasks.push(JSON.parse(trimmed));
      } catch (err) {
        throw new AgentEvalDatasetError(
          "dataset_parse_failed",
          "第 " + (index + 1) + " 行 JSON 解析失败：" + datasetPath,
          { datasetPath, cause: err },
        );
      }
    });
  }

  if (rawTasks.length === 0) {
    throw new AgentEvalDatasetError("dataset_invalid", "golden 任务集为空：" + datasetPath, { datasetPath });
  }

  const tasks = rawTasks.map((raw, index) => parseTask(raw, index, config.dataset.taskField, datasetPath));
  const seen = new Set<string>();
  for (const item of tasks) {
    if (seen.has(item.id)) {
      throw new AgentEvalDatasetError("dataset_invalid", "task id 重复：" + item.id + "（" + datasetPath + "）", {
        datasetPath,
      });
    }
    seen.add(item.id);
  }
  return tasks;
}
