import { readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { z } from "zod";

/**
 * Agent 质量评估配置加载器（离线、纯读取、零副作用）。
 *
 * 覆盖 golden 任务集、replay/live 执行、指标与门禁、报告与 judge 的全部配置；
 * 未知字段/重复项/非法阈值/缺 replay 目录一律报错，不静默兜底；
 * 相对路径一律按「配置文件所在目录」解析。
 */

/** 评估指标口径。 */
export type AgentEvalMetricId = "taskSuccess" | "toolSelection" | "steps" | "tokens" | "judge";
export type AgentEvalRunMode = "replay" | "live";
export type AgentEvalDatasetFormat = "jsonl" | "json";
export type AgentEvalReportFormat = "json" | "markdown";
/** 花名册里的 agent（与 src/agent/manifest.ts 对齐）。 */
export type AgentEvalAgentName = "main" | "note" | "code" | "quiz" | "board";

const METRIC_IDS = ["taskSuccess", "toolSelection", "steps", "tokens", "judge"] as const;
const METRIC_ID_SET = new Set<string>(METRIC_IDS);
const AGENT_NAMES = ["main", "note", "code", "quiz", "board"] as const;
/** 花名册内的 agent 名列表（CLI --agent 校验用）。 */
export const AGENT_EVAL_AGENT_NAMES = AGENT_NAMES;

/** judge 未配置 baseUrl 时的 OpenAI 兼容默认端点（与 rag-eval 一致）。 */
export const DEFAULT_JUDGE_BASE_URL = "https://api.openai.com/v1";

/** 校验通过、路径已解析为绝对的 agent 评估配置。 */
export interface LoadedAgentEvalConfig {
  /** 配置文件绝对路径 */
  sourcePath: string;
  /** 配置文件所在目录（相对路径解析基准） */
  configDir: string;
  version: 1;
  dataset: {
    /** golden 任务集绝对路径（jsonl 每行一个 task；json 为数组） */
    path: string;
    format: AgentEvalDatasetFormat;
    /** case 中任务描述字段名（默认 task） */
    taskField: string;
    /** replay 录制目录绝对路径；live 模式未配置时可为 null */
    replayDir: string | null;
  };
  agent: {
    /** 被测 agent（花名册名） */
    name: AgentEvalAgentName;
    /** 指定平台模型；空 = 平台默认模型 */
    model: string;
    /** Coding Plan 模型（如 OpenCode Go 的 glm-5.3）；空 = 不用套餐 */
    codingPlanModel: string;
    /** 工具白名单（空 = 用 agent 自身白名单） */
    allowTools: string[];
    /** 工具黑名单（与白名单不可重叠） */
    denyTools: string[];
    /** 单任务最大步数（防跑飞） */
    maxSteps: number;
    /** 单任务时间预算 */
    timeoutMs: number;
  };
  metrics: AgentEvalMetricId[];
  /** 门禁阈值：key = 指标名，value ∈ [0,1]；空对象 = 只出报告不卡门禁 */
  thresholds: Record<string, number>;
  judge: {
    enabled: boolean;
    /** 判分模型（OpenAI 兼容 chat/completions 的 model 名）；enabled=true 时必填 */
    model: string;
    /** 判分端点（字面量直写）；未配置时回落 DEFAULT_JUDGE_BASE_URL */
    baseUrl: string;
    /** 判分专用 API Key（字面量直写）；enabled=true 时必填 */
    apiKey: string;
    /** 最低平均分（0–5，0 = 只记录不卡门禁） */
    minScore: number;
    /** 最多送判的 case 数；0 = 全量 */
    maxCases: number;
    /** 评分 rubric 文件绝对路径；未配置为 null */
    rubricPath: string | null;
  };
  run: {
    mode: AgentEvalRunMode;
    concurrency: number;
    /** 录制/缓存目录绝对路径；null = 不缓存 */
    cacheDir: string | null;
  };
  /**
   * live 模式调用已运行的 app-ts（POST /chat/ask/stream，直连，不经 APISIX）。
   * 需要本机已起 app-ts 且依赖可用；replay 模式不读取该段。
   */
  live: {
    /** app-ts 基址（http/https） */
    baseUrl: string;
    /** 聊天 SSE 路由（默认 /chat/ask/stream） */
    path: string;
    /** 评测专用 uid（正整数字符串，作为 X-Uid；PostgreSQL/云盘数据隔离） */
    uid: string;
    /** session_id 前缀（每任务生成 <prefix>-<caseId>，避免跨任务串话） */
    sessionIdPrefix: string;
    /** 单任务超时（毫秒） */
    timeoutMs: number;
    /**
     * TLS 选项：仅当 baseUrl 为 https 时生效。
     * 未配置（caFile=null、insecure=false）= 系统 CA 正常校验证书，行为与普通 HTTPS 一致。
     */
    tls: {
      /** 自定义 CA 证书文件绝对路径；null = 使用系统 CA */
      caFile: string | null;
      /** true = 跳过服务端证书校验（仅本机自签证书调试；会打印告警） */
      insecure: boolean;
    };
    /** 额外请求头（如 X-Roles）；不覆盖 X-Uid */
    headers: Record<string, string>;
  };
  report: {
    formats: AgentEvalReportFormat[];
    /** 报告输出目录绝对路径 */
    dir: string;
  };
}

export type AgentEvalConfigErrorCode =
  | "config_not_found"
  | "config_read_failed"
  | "config_parse_failed"
  | "config_invalid";

/** 配置定位/读取/解析/校验失败。 */
export class AgentEvalConfigError extends Error {
  readonly code: AgentEvalConfigErrorCode;
  readonly configPath?: string;

  constructor(
    code: AgentEvalConfigErrorCode,
    message: string,
    options: { configPath?: string; cause?: unknown } = {},
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "AgentEvalConfigError";
    this.code = code;
    this.configPath = options.configPath;
  }
}

// ---------------------------------------------------------------------------
// schema
// ---------------------------------------------------------------------------

const rawSchema = z
  .object({
    version: z.literal(1),
    dataset: z
      .object({
        path: z.string().trim().min(1, "dataset.path 不能为空"),
        format: z.enum(["jsonl", "json"]).default("jsonl"),
        taskField: z.string().trim().min(1, "dataset.taskField 不能为空").default("task"),
        replayDir: z.string().trim().default(""),
      })
      .strict(),
    agent: z
      .object({
        name: z.enum(AGENT_NAMES).default("main"),
        model: z.string().trim().default(""),
        codingPlanModel: z.string().trim().default(""),
        allowTools: z.array(z.string().trim().min(1, "allowTools 不能包含空字符串")).default([]),
        denyTools: z.array(z.string().trim().min(1, "denyTools 不能包含空字符串")).default([]),
        maxSteps: z.number().int("agent.maxSteps 必须是整数").positive("agent.maxSteps 必须 > 0").default(20),
        timeoutMs: z
          .number()
          .int("agent.timeoutMs 必须是整数")
          .positive("agent.timeoutMs 必须 > 0")
          .default(300_000),
      })
      .strict()
      .default({}),
    metrics: z
      .array(z.enum(METRIC_IDS))
      .min(1, "metrics 至少配置一个指标")
      .default(["taskSuccess", "toolSelection", "steps", "tokens", "judge"]),
    thresholds: z.record(z.number().min(0, "阈值必须在 [0,1]").max(1, "阈值必须在 [0,1]")).default({}),
    judge: z
      .object({
        enabled: z.boolean().default(false),
        model: z.string().trim().default(""),
        baseUrl: z.string().trim().default(""),
        apiKey: z.string().trim().default(""),
        minScore: z.number().min(0, "judge.minScore 必须在 [0,5]").max(5, "judge.minScore 必须在 [0,5]").default(0),
        maxCases: z.number().int("judge.maxCases 必须是整数").min(0, "judge.maxCases 不能为负").default(0),
        rubricPath: z.string().trim().default(""),
      })
      .strict()
      .default({}),
    run: z
      .object({
        mode: z.enum(["replay", "live"]).default("replay"),
        concurrency: z.number().int("run.concurrency 必须是整数").positive("run.concurrency 必须 > 0").default(2),
        cacheDir: z.string().trim().default("./dataset/.cache"),
      })
      .strict()
      .default({}),
    live: z
      .object({
        baseUrl: z.string().trim().default("http://127.0.0.1:8000"),
        path: z.string().trim().default("/chat/ask/stream"),
        uid: z.string().trim().default("990001"),
        sessionIdPrefix: z.string().trim().min(1, "live.sessionIdPrefix 不能为空").default("agent-eval"),
        timeoutMs: z
          .number()
          .int("live.timeoutMs 必须是整数")
          .positive("live.timeoutMs 必须 > 0")
          .default(600_000),
        // TLS 默认关闭：caFile 空 = 系统 CA，insecure=false = 正常校验证书
        tls: z
          .object({
            caFile: z.string().trim().default(""),
            insecure: z.boolean().default(false),
          })
          .strict()
          .default({}),
        headers: z.record(z.string()).default({}),
      })
      .strict()
      .default({}),
    report: z
      .object({
        formats: z
          .array(z.enum(["json", "markdown"]))
          .min(1, "report.formats 至少配置一种格式")
          .default(["json", "markdown"]),
        dir: z.string().trim().min(1, "report.dir 不能为空").default("./reports"),
      })
      .strict()
      .default({}),
  })
  .strict()
  .superRefine((cfg, ctx) => {
    const addIssue = (path: Array<string | number>, message: string): void => {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path, message });
    };

    // 去重类：重复会让报告/门禁产生歧义
    if (new Set(cfg.metrics).size !== cfg.metrics.length) {
      addIssue(["metrics"], "metrics 存在重复指标，请去重");
    }
    if (new Set(cfg.report.formats).size !== cfg.report.formats.length) {
      addIssue(["report", "formats"], "report.formats 存在重复格式，请去重");
    }
    if (cfg.agent.model.length > 0 && cfg.agent.codingPlanModel.length > 0) {
      addIssue(
        ["agent", "codingPlanModel"],
        "agent.model 与 agent.codingPlanModel 互斥：平台模型用 model，OpenCode Go/Coding Plan 用 codingPlanModel",
      );
    }

    for (const field of ["allowTools", "denyTools"] as const) {
      if (new Set(cfg.agent[field]).size !== cfg.agent[field].length) {
        addIssue(["agent", field], "agent." + field + " 存在重复工具名，请去重");
      }
    }
    const allowSet = new Set(cfg.agent.allowTools);
    const overlap = cfg.agent.denyTools.filter((tool) => allowSet.has(tool));
    if (overlap.length > 0) {
      addIssue(["agent", "denyTools"], "agent.allowTools 与 agent.denyTools 不能包含同一工具：" + overlap.join(", "));
    }

    // 门禁阈值只支持比率型指标（steps/tokens 仅报告；judge 用 judge.minScore 卡分）
    const gateMetrics = new Set(["taskSuccess", "toolSelection", "toolCompletion"]);
    for (const key of Object.keys(cfg.thresholds)) {
      if (!gateMetrics.has(key)) {
        addIssue(
          ["thresholds", key],
          "阈值 key 只支持比率型指标 taskSuccess / toolSelection / toolCompletion（steps/tokens 仅报告；judge 用 judge.minScore 卡分），当前为 " + key,
        );
      }
    }

    // 判分：开启必须给 model + 独立 apiKey；baseUrl 留空 = 默认 OpenAI 兼容端点；
    // 自定义 baseUrl 只校验 URL 形态（强烈建议同时配独立 apiKey）
    const judgeHasBaseUrl = cfg.judge.baseUrl.length > 0;
    if (cfg.judge.enabled && cfg.judge.model.length === 0) {
      addIssue(["judge", "model"], "judge.enabled=true 时必须配置 judge.model");
    }
    if (cfg.judge.enabled && cfg.judge.apiKey.length === 0) {
      addIssue(["judge", "apiKey"], "judge.enabled=true 时必须配置 judge.apiKey（直接填写判分专用 Key）");
    }
    if (judgeHasBaseUrl && !/^https?:\/\//i.test(cfg.judge.baseUrl)) {
      addIssue(["judge", "baseUrl"], "judge.baseUrl 必须是 http(s) URL");
    }
    if (!cfg.judge.enabled && cfg.judge.minScore > 0) {
      addIssue(["judge", "minScore"], "judge.minScore 仅在 judge.enabled=true 时生效（未开启判分时请置 0）");
    }

    // live：baseUrl/path/uid 形态校验（真正调用时才要求 app-ts 已启动）
    if (!/^https?:\/\//i.test(cfg.live.baseUrl)) {
      addIssue(["live", "baseUrl"], "live.baseUrl 必须是 http(s) URL");
    }
    if (!cfg.live.path.startsWith("/")) {
      addIssue(["live", "path"], "live.path 必须以 / 开头");
    }
    if (!/^[1-9][0-9]*$/.test(cfg.live.uid)) {
      addIssue(["live", "uid"], "live.uid 必须是正整数字符串（作为 X-Uid）");
    }

    // replay 依赖录制目录；live 不要求
    if (cfg.run.mode === "replay" && cfg.dataset.replayDir.length === 0) {
      addIssue(
        ["dataset", "replayDir"],
        "run.mode=replay 时必须配置 dataset.replayDir（<dir>/<caseId>.jsonl 录制回放）",
      );
    }
  });

// ---------------------------------------------------------------------------
// normalize / load
// ---------------------------------------------------------------------------

function formatIssues(issues: z.ZodIssue[]): string {
  return issues
    .map((issue) => "  - " + (issue.path.length > 0 ? issue.path.join(".") : "(root)") + ": " + issue.message)
    .join("\n");
}

/**
 * 校验原始配置对象并解析路径（纯函数，不读文件）。
 *
 * @param raw 已从 YAML/JSON 解析出的对象
 * @param options.configPath 配置文件路径（相对按 dirname 解析）
 */
export function normalizeAgentEvalConfig(
  raw: unknown,
  options: { configPath: string },
): LoadedAgentEvalConfig {
  const parsed = rawSchema.safeParse(raw);
  if (!parsed.success) {
    throw new AgentEvalConfigError(
      "config_invalid",
      "Agent 评估配置校验失败：" + options.configPath + "\n" + formatIssues(parsed.error.issues),
      { configPath: options.configPath },
    );
  }

  const cfg = parsed.data;
  const sourcePath = resolve(options.configPath);
  const configDir = dirname(sourcePath);
  const toAbsolute = (p: string): string => (isAbsolute(p) ? resolve(p) : resolve(configDir, p));

  return {
    sourcePath,
    configDir,
    version: 1,
    dataset: {
      path: toAbsolute(cfg.dataset.path),
      format: cfg.dataset.format,
      taskField: cfg.dataset.taskField,
      replayDir: cfg.dataset.replayDir.length > 0 ? toAbsolute(cfg.dataset.replayDir) : null,
    },
    agent: {
      name: cfg.agent.name,
      model: cfg.agent.model,
      codingPlanModel: cfg.agent.codingPlanModel,
      allowTools: [...cfg.agent.allowTools],
      denyTools: [...cfg.agent.denyTools],
      maxSteps: cfg.agent.maxSteps,
      timeoutMs: cfg.agent.timeoutMs,
    },
    metrics: [...cfg.metrics],
    thresholds: { ...cfg.thresholds },
    judge: {
      enabled: cfg.judge.enabled,
      model: cfg.judge.model,
      baseUrl: cfg.judge.baseUrl.length > 0 ? cfg.judge.baseUrl : DEFAULT_JUDGE_BASE_URL,
      apiKey: cfg.judge.apiKey,
      minScore: cfg.judge.minScore,
      maxCases: cfg.judge.maxCases,
      rubricPath: cfg.judge.rubricPath.length > 0 ? toAbsolute(cfg.judge.rubricPath) : null,
    },
    run: {
      mode: cfg.run.mode,
      concurrency: cfg.run.concurrency,
      cacheDir: cfg.run.cacheDir.length > 0 ? toAbsolute(cfg.run.cacheDir) : null,
    },
    live: {
      baseUrl: cfg.live.baseUrl,
      path: cfg.live.path,
      uid: cfg.live.uid,
      sessionIdPrefix: cfg.live.sessionIdPrefix,
      timeoutMs: cfg.live.timeoutMs,
      tls: {
        caFile: cfg.live.tls.caFile.length > 0 ? toAbsolute(cfg.live.tls.caFile) : null,
        insecure: cfg.live.tls.insecure,
      },
      headers: { ...cfg.live.headers },
    },
    report: { formats: [...cfg.report.formats], dir: toAbsolute(cfg.report.dir) },
  };
}

/** 包内默认配置文件名（位于包根目录，本模块在 src/ 下）。 */
export const DEFAULT_AGENT_EVAL_CONFIG_FILE = "agent-eval.config.yaml";
const SRC_DIR = dirname(fileURLToPath(import.meta.url));
const PACKAGE_DIR = resolve(SRC_DIR, "..");
/** 包内默认配置文件的绝对路径。 */
export const DEFAULT_AGENT_EVAL_CONFIG_PATH = resolve(PACKAGE_DIR, DEFAULT_AGENT_EVAL_CONFIG_FILE);

export interface LoadAgentEvalConfigOptions {
  /** 显式配置路径（相对按 options.cwd 解析）；缺省读 AGENT_EVAL_CONFIG，再缺省用包内默认 */
  path?: string;
  /** 环境变量来源（测试可注入）；仅用于选择配置文件路径 */
  env?: NodeJS.ProcessEnv;
  /** 相对路径解析基准；默认 process.cwd() */
  cwd?: string;
}

/** 解析实际要加载的配置文件绝对路径（不读文件）。 */
export function resolveAgentEvalConfigPath(options: LoadAgentEvalConfigOptions = {}): string {
  const env = options.env ?? process.env;
  const requested = options.path ?? env.AGENT_EVAL_CONFIG ?? DEFAULT_AGENT_EVAL_CONFIG_PATH;
  return resolve(options.cwd ?? process.cwd(), requested);
}

/**
 * 加载并校验 agent 评估配置。失败一律抛 AgentEvalConfigError（带 code 与配置路径），
 * 不返回半成品配置、不静默使用默认值。
 */
export function loadAgentEvalConfig(options: LoadAgentEvalConfigOptions = {}): LoadedAgentEvalConfig {
  const configPath = resolveAgentEvalConfigPath(options);

  let text: string;
  try {
    text = readFileSync(configPath, "utf8");
  } catch (err) {
    const errno = (err as NodeJS.ErrnoException).code;
    if (errno === "ENOENT" || errno === "ENOTDIR") {
      throw new AgentEvalConfigError("config_not_found", "找不到 Agent 评估配置：" + configPath, {
        configPath,
        cause: err,
      });
    }
    throw new AgentEvalConfigError(
      "config_read_failed",
      "读取 Agent 评估配置失败：" + configPath + "（" + (err instanceof Error ? err.message : String(err)) + "）",
      { configPath, cause: err },
    );
  }

  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch (err) {
    throw new AgentEvalConfigError(
      "config_parse_failed",
      "YAML 解析失败：" + configPath + "（" + (err instanceof Error ? err.message : String(err)) + "）",
      { configPath, cause: err },
    );
  }

  return normalizeAgentEvalConfig(raw ?? {}, { configPath });
}
