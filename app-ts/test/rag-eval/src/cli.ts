import { existsSync } from "node:fs";
import { resolve } from "node:path";
import {
  loadRagEvalConfig,
  RagEvalConfigError,
  type LoadedRagEvalConfig,
  type RagEvalVariant,
} from "./config.js";
import { loadGoldenCases, RagEvalDatasetError } from "./dataset.js";
import { recordingsPath, RagEvalRecordingsError } from "./recordings.js";
import { RagEvalRunError, runRagEval, type RagEvalRunOutcome } from "./runner.js";
import {
  buildRagEvalReport,
  loadRagEvalBaseline,
  RagEvalBaselineError,
  writeRagEvalReport,
} from "./report.js";
import type { IngestCorpusResult } from "./ingest.js";
import type { RetrieveRecordingsResult } from "./retrieve.js";
import type { GoldenCase } from "./types.js";

/**
 * RAG 质量评估 CLI（可测试）：参数解析、模式分发与退出码全部集中在这里，
 * scripts/rag-eval.ts 只做进程入口。
 *
 * 两种模式：
 *   - offline（默认）：读 <recordingsDir>/<variant>.jsonl 离线回放，算指标/门禁/报告，
 *     不连接 PostgreSQL、不调 embedding；
 *   - record：把 dataset/corpus 灌入评估向量表并录制检索回放，需要 PostgreSQL/pgvector
 *     与 embedding 网关，成功后产出 dataset/recordings/*.jsonl 提交仓库供 CI 离线回放。
 *
 * 退出码：0 通过/成功；1 门禁未通过或录制存在失败 case；2 参数/配置/数据集/回放/前置错误。
 */

export type RagEvalCliMode = "offline" | "record";

/** 解析后的 CLI 参数（--variant/--only 已拆成去重后的 id 列表）。 */
export interface RagEvalCliArguments {
  config?: string;
  mode: RagEvalCliMode;
  /** 只评估/录制的检索变体 id；空数组 = 配置里的全部变体。 */
  variants: string[];
  /** 只评估/录制的金标 case id；空数组 = 全部 case。 */
  only: string[];
  /** 基线报告 JSON（既往 rag-eval-report.json）。 */
  baseline?: string;
  reportOnly: boolean;
  list: boolean;
  /** record 模式强制重灌并重录（忽略 manifest 指纹与断点续录）。 */
  force: boolean;
  help: boolean;
}

export type RagEvalCliErrorCode =
  | "invalid_arguments"
  | "invalid_combination"
  | "unknown_variant"
  | "unknown_case"
  | "unsupported_variant"
  | "recordings_unconfigured";

/** CLI 参数/选择器错误（退出码 2，不进入评估流程）。 */
export class RagEvalCliError extends Error {
  readonly code: RagEvalCliErrorCode;

  constructor(code: RagEvalCliErrorCode, message: string) {
    super(message);
    this.name = "RagEvalCliError";
    this.code = code;
  }
}

/** 一次 record 模式请求（配置已切到 run.mode=live）。 */
export interface RagEvalRecordRequest {
  config: LoadedRagEvalConfig;
  cases?: GoldenCase[];
  variants?: string[];
  force?: boolean;
}

/** record 模式摘要：入库结果 + 每个变体的录制结果。 */
export interface RagEvalRecordOutput {
  ingest: {
    collection: string;
    totalChunks: number;
    skipped: boolean;
    manifestPath: string | null;
  };
  variants: RetrieveRecordingsResult[];
}

/** 入库/检索录制的可注入实现（单测用；缺省动态加载真实模块）。 */
export interface RagEvalRecordDependencies {
  ingestCorpus?: (options: { config: LoadedRagEvalConfig; force?: boolean }) => Promise<IngestCorpusResult>;
  retrieveRecordings?: (options: {
    config: LoadedRagEvalConfig;
    cases?: GoldenCase[];
    variants?: string[];
    write?: boolean;
    resume?: boolean;
  }) => Promise<RetrieveRecordingsResult[]>;
}

/**
 * record 模式编排：先入库语料（--force 透传），再录制每个变体的检索回放。
 * 默认动态加载 ingest.ts / retrieve.ts，避免 offline 模式与单测加载 PostgreSQL/网关依赖。
 */
export async function recordRagEval(
  request: RagEvalRecordRequest,
  dependencies: RagEvalRecordDependencies = {},
): Promise<RagEvalRecordOutput> {
  const ingestCorpus =
    dependencies.ingestCorpus ?? (await import("./ingest.js")).ingestCorpus;
  const retrieveRecordings =
    dependencies.retrieveRecordings ?? (await import("./retrieve.js")).retrieveRecordings;

  const ingest = await ingestCorpus({ config: request.config, force: request.force });
  const variants = await retrieveRecordings({
    config: request.config,
    cases: request.cases,
    variants: request.variants,
    write: true,
    // --force 同时重录：归档旧回放，从零开始
    resume: !request.force,
  });
  return {
    ingest: {
      collection: ingest.collection,
      totalChunks: ingest.totalChunks,
      skipped: ingest.skipped,
      manifestPath: ingest.manifestPath,
    },
    variants,
  };
}

/** 可注入依赖（单测注入 I/O、时钟与录制器；生产用默认实现）。 */
export interface RagEvalCliDependencies {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  cwd: string;
  env: NodeJS.ProcessEnv;
  now: () => Date;
  loadConfig: typeof loadRagEvalConfig;
  loadCases: typeof loadGoldenCases;
  runOffline: typeof runRagEval;
  loadBaseline: typeof loadRagEvalBaseline;
  writeReport: typeof writeRagEvalReport;
  record: (request: RagEvalRecordRequest) => Promise<RagEvalRecordOutput>;
}

export type RagEvalCliOverrides = Partial<RagEvalCliDependencies>;

/** live 运行时错误码（来自 rag-runtime.ts；这里按 code 识别，避免 offline 引入 PostgreSQL 依赖）。 */
const RAG_EVAL_RUNTIME_ERROR_CODES = new Set([
  "postgres_unconfigured",
  "postgres_unavailable",
  "embedding_unavailable",
  "dimension_mismatch",
  "unsafe_table",
  "invalid_uid",
]);

const RECORD_PREREQUISITE_HINT =
  "record 模式需要 PostgreSQL 17 + pgvector（config.postgres 可达）与 embedding 网关（AI_GATEWAY__API_KEY 等）；" +
  "检查连接/密钥后重试，或改用已提交的 dataset/recordings/*.jsonl 做 offline 回放评估。";

const OFFLINE_RECORDINGS_HINT =
  "缺少离线回放：先运行 eval:rag --mode record（npm run eval:rag -- --mode record）生成 " +
  "dataset/recordings/<variant>.jsonl（需要 PostgreSQL/pgvector + embedding 网关），再重跑离线评估。";

const HELP_LINES = [
  "用法: npm run eval:rag -- [选项]",
  "      node --import tsx scripts/rag-eval.ts [选项]   # 直接运行（TS 源码，无需构建）",
  "",
  "  --config <path>         指定 rag-eval.config.yaml（缺省 RAG_EVAL_CONFIG / 包内默认配置）",
  "  --mode offline|record   offline（默认）=读离线回放算指标；record=入库并录制检索回放",
  "  --variant <id,id>       只评估/录制指定检索变体（逗号分隔，缺省全部）",
  "  --only <caseId,...>     只评估/录制指定金标 case（逗号分隔，缺省全部）",
  "  --baseline <json>       offline 下与基线报告（既往 rag-eval-report.json）对比",
  "  --report-only           offline 下只出报告，不因门禁未通过返回非 0",
  "  --list                  列出金标 case、检索变体与各变体回放文件是否存在",
  "  --force                 record 下强制重灌语料并重录（忽略 manifest 与断点续录）",
  "  --help                  显示帮助",
  "",
  "退出码: 0 通过/成功；1 门禁未通过或录制存在失败 case；2 参数/配置/数据集/回放/前置错误。",
  "",
  "示例:",
  "  npm run eval:rag                              # 离线回放全部变体",
  "  npm run eval:rag -- --variant dense --only q-001,q-002",
  "  npm run eval:rag -- --baseline test/rag-eval/reports/baseline.json",
  "  npm run eval:rag -- --list",
  "  npm run eval:rag -- --mode record             # 需要 PostgreSQL/pgvector + embedding 网关",
  "  npm run eval:rag -- --mode record --force",
  "",
];

/** 参数解析失败（在 runRagEvalCli 内转成退出码 2 + 用法提示）。 */
function invalidArguments(message: string): RagEvalCliError {
  return new RagEvalCliError("invalid_arguments", message);
}

/** 解析逗号分隔的 id 列表（去空；重复 id 直接报错，避免口径歧义）。 */
function parseIdList(raw: string, flag: string): string[] {
  const ids = raw
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  if (ids.length === 0) {
    throw invalidArguments(flag + " 需要至少一个 id（逗号分隔）");
  }
  const seen = new Set<string>();
  for (const id of ids) {
    if (seen.has(id)) throw invalidArguments(flag + " 存在重复 id：" + id);
    seen.add(id);
  }
  return ids;
}

/** 是否为指定 flag（精确匹配，或 --flag=value 形式）。 */
function flagMatches(arg: string, flag: string): boolean {
  return arg === flag || arg.startsWith(flag + "=");
}

/** 取 --flag=value 或 --flag value 的值；缺值/空值报错。 */
function takeFlagValue(argv: string[], index: number, flag: string): { value: string; next: number } {
  const current = argv[index] as string;
  if (current.startsWith(flag + "=")) {
    const value = current.slice(flag.length + 1).trim();
    if (value.length === 0) throw invalidArguments(flag + " 需要一个非空值");
    return { value, next: index };
  }
  const value = (argv[index + 1] ?? "").trim();
  if (value.length === 0 || value.startsWith("--")) {
    throw invalidArguments(flag + " 需要一个值");
  }
  return { value, next: index + 1 };
}

/**
 * 解析 CLI 参数（纯函数）。未知参数、非法模式、无意义的组合一律抛
 * RagEvalCliError("invalid_arguments"/"invalid_combination")，由入口转成退出码 2。
 */
export function parseRagEvalCliArguments(argv: string[]): RagEvalCliArguments {
  const args: RagEvalCliArguments = {
    mode: "offline",
    variants: [],
    only: [],
    reportOnly: false,
    list: false,
    force: false,
    help: false,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] as string;
    if (arg === "--help" || arg === "-h") {
      args.help = true;
    } else if (arg === "--report-only") {
      args.reportOnly = true;
    } else if (arg === "--list") {
      args.list = true;
    } else if (arg === "--force") {
      args.force = true;
    } else if (flagMatches(arg, "--config")) {
      const taken = takeFlagValue(argv, index, "--config");
      args.config = taken.value;
      index = taken.next;
    } else if (flagMatches(arg, "--mode")) {
      const taken = takeFlagValue(argv, index, "--mode");
      if (taken.value !== "offline" && taken.value !== "record") {
        throw invalidArguments("--mode 只支持 offline|record，当前为：" + taken.value);
      }
      args.mode = taken.value;
      index = taken.next;
    } else if (flagMatches(arg, "--variant")) {
      const taken = takeFlagValue(argv, index, "--variant");
      args.variants = parseIdList(taken.value, "--variant");
      index = taken.next;
    } else if (flagMatches(arg, "--only")) {
      const taken = takeFlagValue(argv, index, "--only");
      args.only = parseIdList(taken.value, "--only");
      index = taken.next;
    } else if (flagMatches(arg, "--baseline")) {
      const taken = takeFlagValue(argv, index, "--baseline");
      args.baseline = taken.value;
      index = taken.next;
    } else {
      throw invalidArguments("未知参数：" + arg);
    }
  }

  if (!args.help) {
    if (args.force && args.mode !== "record") {
      throw new RagEvalCliError("invalid_combination", "--force 仅用于 --mode record（强制重灌并重录）");
    }
    if (args.baseline && args.mode !== "offline") {
      throw new RagEvalCliError("invalid_combination", "--baseline 仅用于 offline 模式（record 只写回放）");
    }
    if (args.reportOnly && args.mode !== "offline") {
      throw new RagEvalCliError("invalid_combination", "--report-only 仅用于 offline 模式");
    }
  }
  return args;
}

/** 把配置切到指定运行模式（CLI 的 --mode 是显式覆盖，优先于配置文件）。 */
function withRunMode(config: LoadedRagEvalConfig, mode: "offline" | "live"): LoadedRagEvalConfig {
  return { ...config, run: { ...config.run, mode } };
}

/** 选择要评估/录制的检索变体；未知 id 带可用列表报错。 */
function selectVariants(config: LoadedRagEvalConfig, wanted: string[]): RagEvalVariant[] {
  if (wanted.length === 0) return config.retrieval.variants;
  const available = config.retrieval.variants.map((variant) => variant.id);
  const missing = wanted.filter((id) => !available.includes(id));
  if (missing.length > 0) {
    throw new RagEvalCliError(
      "unknown_variant",
      "配置里不存在检索变体：" + missing.join(", ") + "（可用：" + available.join(", ") + "；--list 可查看）",
    );
  }
  return config.retrieval.variants.filter((variant) => wanted.includes(variant.id));
}

/** 选择要评估/录制的金标 case；未知 id 带提示报错。 */
function selectCases(config: LoadedRagEvalConfig, only: string[], loadCases: typeof loadGoldenCases): GoldenCase[] {
  const cases = loadCases(config);
  if (only.length === 0) return cases;
  const available = new Set(cases.map((item) => item.id));
  const missing = only.filter((id) => !available.has(id));
  if (missing.length > 0) {
    throw new RagEvalCliError(
      "unknown_case",
      "金标集里不存在 case：" + missing.join(", ") + "（可用 --list 查看全部 case）",
    );
  }
  const wanted = new Set(only);
  return cases.filter((item) => wanted.has(item.id));
}

/** 输出单次离线评估的变体/指标/门禁摘要。 */
function printOutcomeSummary(write: (line: string) => void, outcome: RagEvalRunOutcome): void {
  for (const variant of outcome.variants) {
    const metricText = Object.entries(variant.metrics)
      .map(([key, value]) => key + "=" + (value === null ? "—" : value.toFixed(3)))
      .join(" ");
    write(
      "[rag-eval] variant=" + variant.variant +
        " cases=" + variant.cases +
        " recorded=" + variant.recorded +
        " missing=" + variant.missing +
        " errors=" + variant.errors +
        " unknown=" + variant.unknownCases +
        " " + metricText,
    );
  }
  for (const gate of outcome.gates) {
    write(
      "  gate " + gate.variant + " " + gate.key + ": " +
        (gate.actual === null ? "—" : gate.actual.toFixed(3)) +
        " >= " + gate.threshold + " -> " + (gate.ok ? "PASS" : "FAIL"),
    );
  }
}

/** offline：过滤 cases/variants -> 回放执行器 -> 报告（含基线对比）-> 摘要 -> 0/1。 */
async function runOfflineMode(
  deps: RagEvalCliDependencies,
  loadedConfig: LoadedRagEvalConfig,
  args: RagEvalCliArguments,
): Promise<number> {
  const config = withRunMode(loadedConfig, "offline");
  const cases = selectCases(config, args.only, deps.loadCases);
  const selected = selectVariants(config, args.variants);
  const baseline = args.baseline
    ? { path: resolve(deps.cwd, args.baseline), report: deps.loadBaseline(resolve(deps.cwd, args.baseline)) }
    : undefined;

  deps.stdout("[rag-eval] mode=offline config=" + config.sourcePath);
  deps.stdout(
    "[rag-eval] dataset=" + config.dataset.path + " cases=" + cases.length +
      (args.only.length > 0 ? "（--only " + args.only.length + " 条）" : ""),
  );
  deps.stdout(
    "[rag-eval] recordings=" + (config.dataset.recordingsDir ?? "(未配置)") +
      " variants=" + selected.map((variant) => variant.id).join(","),
  );
  if (baseline) deps.stdout("[rag-eval] baseline=" + baseline.path);

  const outcome = await deps.runOffline({
    config,
    cases,
    variants: args.variants.length > 0 ? selected.map((variant) => variant.id) : undefined,
  });
  printOutcomeSummary(deps.stdout, outcome);

  const report = buildRagEvalReport(config, outcome, {
    now: deps.now(),
    ...(baseline ? { baseline } : {}),
  });
  const files = deps.writeReport(config, report);
  deps.stdout(
    "[rag-eval] retrievalCases=" + outcome.retrievalCases +
      " generationOnlyCases=" + outcome.generationOnlyCases +
      " gates=" + (outcome.allPassed ? "PASS" : "FAIL"),
  );
  deps.stdout("[rag-eval] report: " + (files.markdownPath ?? files.jsonPath ?? "(未写)"));

  if (args.reportOnly) return 0;
  return outcome.allPassed ? 0 : 1;
}

/** record：写回放目录前置校验 -> 过滤 cases/variants -> 入库 + 录制 -> 失败计数 -> 0/1。 */
async function runRecordMode(
  deps: RagEvalCliDependencies,
  loadedConfig: LoadedRagEvalConfig,
  args: RagEvalCliArguments,
): Promise<number> {
  const config = withRunMode(loadedConfig, "live");
  if (!config.dataset.recordingsDir) {
    throw new RagEvalCliError(
      "recordings_unconfigured",
      "record 模式需要写回放文件：请在配置里设置 dataset.recordingsDir（<dir>/<variant>.jsonl）",
    );
  }
  const cases = selectCases(config, args.only, deps.loadCases);
  const selected = selectVariants(config, args.variants);
  const hybrid = selected.filter((variant) => variant.hybrid);
  if (hybrid.length > 0) {
    throw new RagEvalCliError(
      "unsupported_variant",
      "hybrid 变体暂不支持检索录制：" + hybrid.map((variant) => variant.id).join(", ") +
        "（当前 pgvector 路径只做 dense 检索；请从变体列表移除 hybrid 或在配置中置 false）",
    );
  }

  deps.stdout("[rag-eval] mode=record config=" + config.sourcePath);
  deps.stdout(
    "[rag-eval] dataset=" + config.dataset.path + " cases=" + cases.length +
      " recordings=" + config.dataset.recordingsDir +
      " variants=" + selected.map((variant) => variant.id).join(","),
  );
  deps.stdout(
    "[rag-eval] 前置：PostgreSQL 17 + pgvector 可达、embedding 网关可用（AI_GATEWAY__API_KEY）；" +
      "--force=" + (args.force ? "true" : "false"),
  );

  const output = await deps.record({
    config,
    cases,
    variants: selected.map((variant) => variant.id),
    force: args.force,
  });
  deps.stdout(
    "[rag-eval] ingest collection=" + output.ingest.collection +
      " chunks=" + output.ingest.totalChunks +
      (output.ingest.skipped ? "（指纹命中，跳过 embedding）" : "") +
      " manifest=" + (output.ingest.manifestPath ?? "(未写)"),
  );

  let totalCases = 0;
  let failed = 0;
  for (const variant of output.variants) {
    totalCases += variant.cases;
    failed += variant.failed;
    deps.stdout(
      "[rag-eval] record variant=" + variant.variant +
        " cases=" + variant.cases +
        " failed=" + variant.failed +
        (variant.newlyRecorded !== undefined ? " new=" + variant.newlyRecorded : "") +
        (variant.resumed !== undefined ? " resumed=" + variant.resumed : "") +
        (variant.corruptLines !== undefined ? " corrupt=" + variant.corruptLines : "") +
        (variant.retriedErrors !== undefined ? " retried=" + variant.retriedErrors : "") +
        (variant.archivedPath ? " archived=" + variant.archivedPath : "") +
        " path=" + (variant.path ?? "(未写)"),
    );
  }
  deps.stdout(
    "[rag-eval] record 完成：variants=" + output.variants.length +
      " cases=" + totalCases + " failed=" + failed,
  );
  if (failed > 0) {
    deps.stderr("[rag-eval] 有 " + failed + " 个 case 录制失败（见回放行的 error 字段）；指标计算会把它们按未命中计。");
  }
  return failed > 0 ? 1 : 0;
}

/** --list：打印金标 case 摘要、检索变体与各变体回放文件是否存在。 */
function runListMode(deps: RagEvalCliDependencies, config: LoadedRagEvalConfig): number {
  const cases = deps.loadCases(config);
  const retrievalCases = cases.filter((item) => item.expected.length > 0).length;
  deps.stdout("[rag-eval] config=" + config.sourcePath);
  deps.stdout("[rag-eval] dataset=" + config.dataset.path);
  deps.stdout(
    "[rag-eval] cases=" + cases.length +
      "（检索 " + retrievalCases + " / 仅生成判分 " + (cases.length - retrievalCases) + "）",
  );
  for (const item of cases) {
    deps.stdout("  " + item.id + ": " + summarizeQuery(item.query));
  }
  deps.stdout("[rag-eval] variants=" + config.retrieval.variants.length);
  for (const variant of config.retrieval.variants) {
    let recordingsState: string;
    if (!config.dataset.recordingsDir) {
      recordingsState = "recordings=未配置";
    } else {
      const path = recordingsPath(config, variant.id);
      recordingsState = existsSync(path) ? "recordings=存在 " + path : "recordings=缺失 " + path;
    }
    deps.stdout(
      "  " + variant.id + " rerank=" + variant.rerank + " hybrid=" + variant.hybrid + " " + recordingsState,
    );
  }
  return 0;
}

/** 单行摘要（--list 用）：折叠空白并截断。 */
function summarizeQuery(query: string, maxLength = 60): string {
  const single = query.replace(/\s+/g, " ").trim();
  return single.length <= maxLength ? single : single.slice(0, maxLength - 1) + "…";
}

/** 取错误上的 code（RagEvalConfigError 等业务错误自带；未知错误返回 null）。 */
function errorCode(err: unknown): string | null {
  if (typeof err === "object" && err !== null && "code" in err) {
    const code = (err as { code?: unknown }).code;
    return typeof code === "string" ? code : null;
  }
  return null;
}

/** 执行期错误统一转退出码 2，并按模式给出可操作提示。 */
function reportFailure(deps: RagEvalCliDependencies, err: unknown, mode: RagEvalCliMode | "list"): number {
  const message = err instanceof Error ? err.message : String(err);
  deps.stderr("[rag-eval] " + (isKnownRagEvalError(err) ? "" : "运行失败：") + message);
  const code = errorCode(err);
  if (mode === "record") {
    if (code && RAG_EVAL_RUNTIME_ERROR_CODES.has(code)) {
      deps.stderr("[rag-eval] " + RECORD_PREREQUISITE_HINT);
    } else if (code === "recordings_unconfigured") {
      deps.stderr("[rag-eval] record 需要写回放文件：请配置 dataset.recordingsDir（<dir>/<variant>.jsonl）。");
    }
  } else if (mode === "offline") {
    if (code === "recordings_missing" || code === "recordings_unconfigured" || code === "recordings_not_found") {
      deps.stderr("[rag-eval] " + OFFLINE_RECORDINGS_HINT);
    }
  }
  return 2;
}

/** 是否为业务已知错误（用于附加前缀；未知错误统一加「运行失败」）。 */
function isKnownRagEvalError(err: unknown): boolean {
  return (
    err instanceof RagEvalCliError ||
    err instanceof RagEvalConfigError ||
    err instanceof RagEvalDatasetError ||
    err instanceof RagEvalRecordingsError ||
    err instanceof RagEvalRunError ||
    err instanceof RagEvalBaselineError
  );
}

function createDependencies(overrides: RagEvalCliOverrides): RagEvalCliDependencies {
  return {
    stdout: overrides.stdout ?? ((line) => process.stdout.write(line + "\n")),
    stderr: overrides.stderr ?? ((line) => process.stderr.write(line + "\n")),
    cwd: overrides.cwd ?? process.cwd(),
    env: overrides.env ?? process.env,
    now: overrides.now ?? (() => new Date()),
    loadConfig: overrides.loadConfig ?? loadRagEvalConfig,
    loadCases: overrides.loadCases ?? loadGoldenCases,
    runOffline: overrides.runOffline ?? runRagEval,
    loadBaseline: overrides.loadBaseline ?? loadRagEvalBaseline,
    writeReport: overrides.writeReport ?? writeRagEvalReport,
    record: overrides.record ?? ((request) => recordRagEval(request)),
  };
}

/**
 * 运行 CLI 并返回退出码（不直接 process.exit，便于单测与嵌入）。
 * 参数错误输出用法提示；配置/数据集/回放/前置错误输出原因与可操作提示。
 */
export async function runRagEvalCli(
  argv: string[],
  overrides: RagEvalCliOverrides = {},
): Promise<number> {
  const deps = createDependencies(overrides);

  let args: RagEvalCliArguments;
  try {
    args = parseRagEvalCliArguments(argv);
  } catch (err) {
    deps.stderr("[rag-eval] " + (err instanceof Error ? err.message : String(err)));
    deps.stderr("运行 npm run eval:rag -- --help 查看用法。");
    return 2;
  }
  if (args.help) {
    for (const line of HELP_LINES) deps.stdout(line);
    return 0;
  }

  try {
    const config = deps.loadConfig({ path: args.config, env: deps.env, cwd: deps.cwd });
    if (args.list) return runListMode(deps, config);
    if (args.mode === "record") return await runRecordMode(deps, config, args);
    return await runOfflineMode(deps, config, args);
  } catch (err) {
    if (err instanceof RagEvalCliError) {
      deps.stderr("[rag-eval] " + err.message);
      return 2;
    }
    return reportFailure(deps, err, args.list ? "list" : args.mode);
  }
}

