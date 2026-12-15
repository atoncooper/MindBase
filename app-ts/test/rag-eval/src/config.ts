import { readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import type { AppConfig } from "../../../src/config/index.js";

/**
 * RAG 质量评估配置加载器（离线、纯读取、零副作用）。
 *
 * 配置文件的唯一权威格式见同目录 rag-eval.config.yaml；本模块只负责：
 *   1. 定位配置（显式 path > 环境变量 RAG_EVAL_CONFIG > 包内默认文件）；
 *   2. YAML 解析 + zod 严格校验（未知字段/重复项/非法阈值直接报错，不静默兜底）；
 *   3. 把 dataset / recordingsDir / rubricPath / report.dir 等相对路径按
 *      「配置文件所在目录」解析为绝对路径，产出 LoadedRagEvalConfig。
 *
 * 不检查数据集文件是否存在：文件存在性由评估执行器（后续步骤）在运行时校验，
 * 这样配置加载可以在任何机器/CI 上独立测试。
 */

/** 评估指标口径（全部按 top-K 截断计算）。 */
export type RagEvalMetricId = "recall" | "hitRate" | "mrr" | "ndcg" | "precision" | "map";
export type RagEvalDatasetFormat = "jsonl" | "json";
export type RagEvalReportFormat = "json" | "markdown";
export type RagEvalRunMode = "offline" | "live";

const METRIC_IDS = ["recall", "hitRate", "mrr", "ndcg", "precision", "map"] as const;
const METRIC_ID_SET = new Set<string>(METRIC_IDS);

/** judge 未配置 baseUrl 时的 OpenAI 兼容默认端点。 */
export const DEFAULT_JUDGE_BASE_URL = "https://api.openai.com/v1";

/** 一个待对比的检索变体。offline 回放文件名约定：<recordingsDir>/<id>.jsonl。 */
export interface RagEvalVariant {
  id: string;
  /** 检索后是否走 rerank（live 模式生效；offline 由回放内容决定） */
  rerank: boolean;
  /** 是否启用 BM25 + dense 混合检索（live 模式生效） */
  hybrid: boolean;
}

/** 校验通过、路径已解析为绝对的评估配置。 */
export interface LoadedRagEvalConfig {
  /** 配置文件绝对路径 */
  sourcePath: string;
  /** 配置文件所在目录（相对路径的解析基准） */
  configDir: string;
  version: 1;
  dataset: {
    /** 金标准查询集绝对路径（jsonl：每行一个 case；json：case 数组） */
    path: string;
    format: RagEvalDatasetFormat;
    /** case 中查询文本的字段名 */
    queryField: string;
    /** 语料目录绝对路径；null = 默认 <configDir>/dataset/corpus */
    corpusDir: string | null;
    /** offline 回放目录绝对路径；live 模式未配置时为 null */
    recordingsDir: string | null;
  };
  embedding: {
    /** 评估用 embedding 模型名；空 = 复用 app-ts 生产配置（config.embedding.model，同一向量空间） */
    model: string;
    /** 期望维度；0 = 启动时探测（>0 时探测不一致直接报错，防串库） */
    dimension: number;
    /** 自定义 OpenAI 兼容网关 base URL；null = 复用 AI 网关（AI_GATEWAY__*） */
    baseUrl: string | null;
    /** 自定义网关 API Key（字面量直写；与 baseUrl 成对）；null = 复用 AI 网关 */
    apiKey: string | null;
    /** embedding 磁盘缓存目录绝对路径；null = 关闭缓存（默认 dataset/.cache/embeddings） */
    cacheDir: string | null;
  };
  /**
   * 评测专用 PostgreSQL(pgvector) 连接；null = 复用 app-ts 生产配置（config.postgres）。
   * 指向 test/rag-eval/docker-compose.yml 启动的独立评估库，与生产库隔离。
   * 所有连接参数（含本地评估库密码）直接写在配置文件里，不依赖环境变量。
   */
  storage: AppConfig["postgres"] | null;
  /** 可选生成质量评测（默认关闭；开启后 record 会用检索上下文调用 LLM 生成答案并落盘）。 */
  generation: {
    enabled: boolean;
    /** 生成模型名（OpenAI 兼容 chat/completions） */
    model: string;
    /** 自定义 OpenAI 兼容端点；null = 复用 app-ts AI 网关（AI_GATEWAY__*） */
    baseUrl: string | null;
    apiKey: string | null;
    /** 拼进 prompt 的检索上下文最大字符数 */
    maxContextChars: number;
    maxTokens: number;
    temperature: number;
    timeoutMs: number;
  };
  retrieval: {
    /** 指标计算的 top-K 截断（已去重、升序） */
    k: number[];
    /** 产品线上单轮检索实际使用的 k（写入报告便于对齐产品行为） */
    defaultK: number;
    variants: RagEvalVariant[];
  };
  metrics: RagEvalMetricId[];
  /** 门禁阈值：key = <metric>@<k>，value ∈ [0,1]；空对象 = 只出报告不卡门禁 */
  thresholds: Record<string, number>;
  judge: {
    enabled: boolean;
    /** 判分模型（OpenAI 兼容 chat/completions 的 model 名）；enabled=true 时必填 */
    model: string;
    /** 判分端点（OpenAI 兼容 base URL，字面量直写）；未配置时回落 DEFAULT_JUDGE_BASE_URL */
    baseUrl: string;
    /** 判分专用 API Key（字面量直写，不做环境变量替换）；enabled=true 时必填 */
    apiKey: string;
    /** 最多送判的 case 数；0 = 全量 */
    maxCases: number;
    /** 通过门禁的最低平均分（0–5，0 = 只记录不卡门禁；对齐旧 judge 的 answer_quality 口径） */
    minScore: number;
    /** 评分 rubric 文件绝对路径；未配置为 null */
    rubricPath: string | null;
  };
  run: {
    mode: RagEvalRunMode;
    /** 检索录制时同时在飞的 case 数（1 = 串行）。 */
    concurrency: number;
    /** 入库时同时在处理的文件数（1 = 串行）。 */
    ingestConcurrency: number;
    /** 单个检索 case 的超时（毫秒；0/负数 = 不限制）。 */
    timeoutMs: number;
  };
  report: {
    formats: RagEvalReportFormat[];
    /** 报告输出目录绝对路径 */
    dir: string;
  };
}

export type RagEvalConfigErrorCode =
  | "config_not_found"
  | "config_read_failed"
  | "config_parse_failed"
  | "config_invalid";

/** 配置定位/读取/解析/校验失败。调用方据此给出可操作提示，而不是笼统的 undefined。 */
export class RagEvalConfigError extends Error {
  readonly code: RagEvalConfigErrorCode;
  /** 出错的配置文件路径（可能为空：调用方尚未解析出路径时） */
  readonly configPath?: string;

  constructor(
    code: RagEvalConfigErrorCode,
    message: string,
    options: { configPath?: string; cause?: unknown } = {},
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "RagEvalConfigError";
    this.code = code;
    this.configPath = options.configPath;
  }
}

// ---------------------------------------------------------------------------
// schema
// ---------------------------------------------------------------------------

const variantSchema = z
  .object({
    id: z.string().trim().min(1, "变体 id 不能为空"),
    rerank: z.boolean().default(false),
    hybrid: z.boolean().default(false),
  })
  .strict();

const rawSchema = z
  .object({
    version: z.literal(1),
    dataset: z
      .object({
        path: z.string().trim().min(1, "dataset.path 不能为空"),
        format: z.enum(["jsonl", "json"]).default("jsonl"),
        queryField: z.string().trim().min(1, "dataset.queryField 不能为空").default("query"),
        corpusDir: z.string().trim().default(""),
        recordingsDir: z.string().trim().default(""),
      })
      .strict(),
    embedding: z
      .object({
        model: z.string().trim().default(""),
        dimension: z
          .number()
          .int("embedding.dimension 必须是整数")
          .min(0, "embedding.dimension 不能为负（0 = 启动时探测）")
          .default(0),
        baseUrl: z.string().trim().default(""),
        apiKey: z.string().trim().default(""),
        cacheDir: z.string().trim().default("./dataset/.cache/embeddings"),
      })
      .strict()
      .default({}),
    storage: z
      .object({
        host: z.string().trim().min(1, "storage.host 不能为空").default("127.0.0.1"),
        port: z.number().int("storage.port 必须是整数").positive("storage.port 必须 > 0").default(55432),
        database: z.string().trim().min(1, "storage.database 不能为空").default("rag_eval"),
        user: z.string().trim().min(1, "storage.user 不能为空").default("rager"),
        password: z.string().default(""),
        ssl: z.boolean().default(false),
        tlsRootCert: z.string().trim().default(""),
        tlsServerName: z.string().trim().default(""),
        poolMax: z.number().int("storage.poolMax 必须是整数").positive().default(4),
        connectionTimeoutMs: z.number().int().positive().default(5000),
        statementTimeoutMs: z.number().int().nonnegative().default(15000),
      })
      .strict()
      .optional(),
    generation: z
      .object({
        enabled: z.boolean().default(false),
        model: z.string().trim().default(""),
        baseUrl: z.string().trim().default(""),
        apiKey: z.string().trim().default(""),
        maxContextChars: z.number().int().positive().default(6000),
        maxTokens: z.number().int().positive().default(512),
        temperature: z.number().min(0).max(2).default(0),
        timeoutMs: z.number().int().positive().default(60_000),
      })
      .strict()
      .default({}),
    retrieval: z
      .object({
        k: z
          .array(z.number().int("retrieval.k 必须是整数").positive("retrieval.k 必须 > 0"))
          .min(1, "retrieval.k 至少配置一个截断值"),
        defaultK: z.number().int("retrieval.defaultK 必须是整数").positive("retrieval.defaultK 必须 > 0").default(8),
        variants: z.array(variantSchema).min(1, "retrieval.variants 至少配置一个变体").default([{ id: "default" }]),
      })
      .strict(),
    metrics: z.array(z.enum(METRIC_IDS)).min(1, "metrics 至少配置一个指标").default(["recall", "hitRate", "mrr", "ndcg"]),
    thresholds: z.record(z.number().min(0, "阈值必须在 [0,1]").max(1, "阈值必须在 [0,1]")).default({}),
    judge: z
      .object({
        enabled: z.boolean().default(false),
        model: z.string().trim().default(""),
        baseUrl: z.string().trim().default(""),
        apiKey: z.string().trim().default(""),
        maxCases: z.number().int("judge.maxCases 必须是整数").min(0, "judge.maxCases 不能为负").default(0),
        minScore: z.number().min(0, "judge.minScore 必须在 [0,5]").max(5, "judge.minScore 必须在 [0,5]").default(0),
        rubricPath: z.string().trim().default(""),
      })
      .strict()
      .default({}),
    run: z
      .object({
        mode: z.enum(["offline", "live"]).default("offline"),
        concurrency: z.number().int("run.concurrency 必须是整数").positive("run.concurrency 必须 > 0").default(4),
        ingestConcurrency: z
          .number()
          .int("run.ingestConcurrency 必须是整数")
          .positive("run.ingestConcurrency 必须 > 0")
          .default(2),
        timeoutMs: z
          .number()
          .int("run.timeoutMs 必须是整数")
          .nonnegative("run.timeoutMs 不能为负（0 = 不限制）")
          .default(30_000),
      })
      .strict()
      .default({}),
    report: z
      .object({
        formats: z
          .array(z.enum(["json", "markdown"]))
          .min(1, "report.formats 至少配置一种格式")
          .default(["json"]),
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

    // 去重类：重复项会让指标/变体/报告产生歧义，直接拒绝而不是合并
    if (new Set(cfg.retrieval.k).size !== cfg.retrieval.k.length) {
      addIssue(["retrieval", "k"], "retrieval.k 存在重复截断值，请去重");
    }
    if (new Set(cfg.retrieval.variants.map((v) => v.id)).size !== cfg.retrieval.variants.length) {
      addIssue(["retrieval", "variants"], "retrieval.variants 的 id 必须唯一");
    }
    if (new Set(cfg.metrics).size !== cfg.metrics.length) {
      addIssue(["metrics"], "metrics 存在重复指标，请去重");
    }
    if (new Set(cfg.report.formats).size !== cfg.report.formats.length) {
      addIssue(["report", "formats"], "report.formats 存在重复格式，请去重");
    }

    // embedding：自定义网关必须成对 + 显式模型；URL 校验
    const embeddingHasBaseUrl = cfg.embedding.baseUrl.length > 0;
    const embeddingHasApiKey = cfg.embedding.apiKey.length > 0;
    if (embeddingHasBaseUrl !== embeddingHasApiKey) {
      addIssue(
        ["embedding", "baseUrl"],
        "embedding.baseUrl 与 embedding.apiKey 必须同时配置或同时留空（留空 = 复用 AI 网关）",
      );
    }
    if (embeddingHasBaseUrl && cfg.embedding.model.length === 0) {
      addIssue(["embedding", "model"], "自定义 embedding 端点时必须显式配置 embedding.model");
    }
    if (embeddingHasBaseUrl && !/^https?:\/\//i.test(cfg.embedding.baseUrl)) {
      addIssue(["embedding", "baseUrl"], "embedding.baseUrl 必须是 http(s) URL");
    }

    // generation：开启必须有模型；自定义端点必须成对
    if (cfg.generation.enabled && cfg.generation.model.length === 0) {
      addIssue(["generation", "model"], "generation.enabled=true 时必须配置 generation.model");
    }
    const generationHasBaseUrl = cfg.generation.baseUrl.length > 0;
    const generationHasApiKey = cfg.generation.apiKey.length > 0;
    if (generationHasBaseUrl !== generationHasApiKey) {
      addIssue(["generation", "baseUrl"], "generation.baseUrl 与 generation.apiKey 必须同时配置或同时留空（留空 = 复用 AI 网关）");
    }
    if (generationHasBaseUrl && !/^https?:\/\//i.test(cfg.generation.baseUrl)) {
      addIssue(["generation", "baseUrl"], "generation.baseUrl 必须是 http(s) URL");
    }

    // 阈值 key 必须引用已声明指标 + 已声明截断值
    for (const key of Object.keys(cfg.thresholds)) {
      const match = /^([A-Za-z][A-Za-z0-9]*)@(\d+)$/.exec(key);
      if (!match) {
        addIssue(["thresholds", key], `阈值 key 必须形如 <metric>@<k>（如 recall@5），当前为 "${key}"`);
        continue;
      }
      const metric = match[1] as string;
      const k = Number(match[2]);
      if (!METRIC_ID_SET.has(metric)) {
        addIssue(["thresholds", key], `阈值引用的指标 "${metric}" 不是合法指标（可选：${METRIC_IDS.join(", ")}）`);
      } else if (!cfg.metrics.includes(metric as RagEvalMetricId)) {
        addIssue(["thresholds", key], `阈值引用的指标 "${metric}" 不在 metrics 列表中`);
      }
      if (!cfg.retrieval.k.includes(k)) {
        addIssue(["thresholds", key], `阈值引用的截断 k=${k} 不在 retrieval.k（${cfg.retrieval.k.join(", ")}）中`);
      }
    }

    // 判分：开启就必须显式给出模型与独立 Key（判分端点与系统被测模型隔离，避免同源偏差）
    if (cfg.judge.enabled && cfg.judge.model.length === 0) {
      addIssue(["judge", "model"], "judge.enabled=true 时必须配置 judge.model");
    }
    if (cfg.judge.enabled && cfg.judge.apiKey.length === 0) {
      addIssue(
        ["judge", "apiKey"],
        "judge.enabled=true 时必须配置 judge.apiKey（直接填写判分专用 Key；真实密钥勿提交，建议放本地配置）",
      );
    }
    if (cfg.judge.baseUrl.length > 0 && !/^https?:\/\//i.test(cfg.judge.baseUrl)) {
      addIssue(["judge", "baseUrl"], "judge.baseUrl 必须是 http(s) URL（OpenAI 兼容 base URL，如 https://api.openai.com/v1）");
    }
    if (!cfg.judge.enabled && cfg.judge.minScore > 0) {
      addIssue(["judge", "minScore"], "judge.minScore 仅在 judge.enabled=true 时生效（未开启判分时请置 0）");
    }

    // offline 依赖回放数据；live 不要求
    if (cfg.run.mode === "offline" && cfg.dataset.recordingsDir.length === 0) {
      addIssue(["dataset", "recordingsDir"], "run.mode=offline 时必须配置 dataset.recordingsDir（<dir>/<variant>.jsonl 回放）");
    }
  });

// ---------------------------------------------------------------------------
// normalize / load
// ---------------------------------------------------------------------------

function formatIssues(issues: z.ZodIssue[]): string {
  return issues
    .map((issue) => `  - ${issue.path.length > 0 ? issue.path.join(".") : "(root)"}: ${issue.message}`)
    .join("\n");
}

/**
 * 校验原始配置对象并解析路径（纯函数，不读文件）。
 *
 * judge.apiKey / judge.baseUrl 均为**字面量直写**：不做环境变量占位符替换，
 * 写什么用什么（真实密钥请放 gitignored 的本地配置，不要提交）。
 *
 * @param raw 已从 YAML/JSON 解析出的对象
 * @param options.configPath 配置文件路径（可为相对路径；相对路径按其 dirname 解析）
 */
export function normalizeRagEvalConfig(
  raw: unknown,
  options: { configPath: string },
): LoadedRagEvalConfig {
  const parsed = rawSchema.safeParse(raw);
  if (!parsed.success) {
    throw new RagEvalConfigError(
      "config_invalid",
      `RAG 评估配置校验失败：${options.configPath}\n${formatIssues(parsed.error.issues)}`,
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
      queryField: cfg.dataset.queryField,
      corpusDir: cfg.dataset.corpusDir.length > 0 ? toAbsolute(cfg.dataset.corpusDir) : null,
      recordingsDir: cfg.dataset.recordingsDir.length > 0 ? toAbsolute(cfg.dataset.recordingsDir) : null,
    },
    embedding: {
      model: cfg.embedding.model,
      dimension: cfg.embedding.dimension,
      baseUrl: cfg.embedding.baseUrl.length > 0 ? cfg.embedding.baseUrl : null,
      apiKey: cfg.embedding.apiKey.length > 0 ? cfg.embedding.apiKey : null,
      cacheDir: cfg.embedding.cacheDir.length > 0 ? toAbsolute(cfg.embedding.cacheDir) : null,
    },
    generation: {
      enabled: cfg.generation.enabled,
      model: cfg.generation.model,
      baseUrl: cfg.generation.baseUrl.length > 0 ? cfg.generation.baseUrl : null,
      apiKey: cfg.generation.apiKey.length > 0 ? cfg.generation.apiKey : null,
      maxContextChars: cfg.generation.maxContextChars,
      maxTokens: cfg.generation.maxTokens,
      temperature: cfg.generation.temperature,
      timeoutMs: cfg.generation.timeoutMs,
    },
    storage:
      cfg.storage === undefined
        ? null
        : {
            host: cfg.storage.host,
            port: cfg.storage.port,
            database: cfg.storage.database,
            user: cfg.storage.user,
            password: cfg.storage.password,
            ssl: cfg.storage.ssl,
            tlsRootCert: cfg.storage.tlsRootCert.length > 0 ? toAbsolute(cfg.storage.tlsRootCert) : "",
            tlsServerName: cfg.storage.tlsServerName,
            poolMax: cfg.storage.poolMax,
            connectionTimeoutMs: cfg.storage.connectionTimeoutMs,
            statementTimeoutMs: cfg.storage.statementTimeoutMs,
          },
    retrieval: {
      k: [...cfg.retrieval.k].sort((a, b) => a - b),
      defaultK: cfg.retrieval.defaultK,
      variants: cfg.retrieval.variants.map((v) => ({ ...v })),
    },
    metrics: [...cfg.metrics],
    thresholds: { ...cfg.thresholds },
    judge: {
      enabled: cfg.judge.enabled,
      model: cfg.judge.model,
      baseUrl: cfg.judge.baseUrl.length > 0 ? cfg.judge.baseUrl : DEFAULT_JUDGE_BASE_URL,
      apiKey: cfg.judge.apiKey,
      maxCases: cfg.judge.maxCases,
      minScore: cfg.judge.minScore,
      rubricPath: cfg.judge.rubricPath.length > 0 ? toAbsolute(cfg.judge.rubricPath) : null,
    },
    run: { ...cfg.run },
    report: { formats: [...cfg.report.formats], dir: toAbsolute(cfg.report.dir) },
  };
}

/** 包内默认配置文件名（config.ts 位于 src/ 下，配置文件在上一级 rag-eval/ 根目录）。 */
export const DEFAULT_RAG_EVAL_CONFIG_FILE = "rag-eval.config.yaml";
const PACKAGE_DIR = dirname(fileURLToPath(import.meta.url));
/** 包内默认配置文件的绝对路径。 */
export const DEFAULT_RAG_EVAL_CONFIG_PATH = resolve(PACKAGE_DIR, "..", DEFAULT_RAG_EVAL_CONFIG_FILE);

export interface LoadRagEvalConfigOptions {
  /** 显式配置路径（相对路径按 options.cwd 解析）；缺省读 RAG_EVAL_CONFIG，再缺省用包内默认配置 */
  path?: string;
  /** 环境变量来源（仅用于选择配置文件路径 RAG_EVAL_CONFIG；测试可注入）；默认 process.env */
  env?: NodeJS.ProcessEnv;
  /** 相对路径解析基准；默认 process.cwd() */
  cwd?: string;
}

/** 解析实际要加载的配置文件绝对路径（不读文件）。 */
export function resolveRagEvalConfigPath(options: LoadRagEvalConfigOptions = {}): string {
  const env = options.env ?? process.env;
  const requested = options.path ?? env.RAG_EVAL_CONFIG ?? DEFAULT_RAG_EVAL_CONFIG_PATH;
  return resolve(options.cwd ?? process.cwd(), requested);
}

/**
 * 加载并校验评估配置。失败一律抛 RagEvalConfigError（带 code 与配置文件路径），
 * 不返回半成品配置、不静默使用默认值。
 */
export function loadRagEvalConfig(options: LoadRagEvalConfigOptions = {}): LoadedRagEvalConfig {
  const configPath = resolveRagEvalConfigPath(options);

  let text: string;
  try {
    text = readFileSync(configPath, "utf8");
  } catch (err) {
    const errno = (err as NodeJS.ErrnoException).code;
    if (errno === "ENOENT" || errno === "ENOTDIR") {
      throw new RagEvalConfigError("config_not_found", `找不到 RAG 评估配置：${configPath}`, {
        configPath,
        cause: err,
      });
    }
    throw new RagEvalConfigError(
      "config_read_failed",
      `读取 RAG 评估配置失败：${configPath}（${err instanceof Error ? err.message : String(err)}）`,
      { configPath, cause: err },
    );
  }

  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch (err) {
    throw new RagEvalConfigError(
      "config_parse_failed",
      `YAML 解析失败：${configPath}（${err instanceof Error ? err.message : String(err)}）`,
      { configPath, cause: err },
    );
  }

  return normalizeRagEvalConfig(raw ?? {}, { configPath });
}
