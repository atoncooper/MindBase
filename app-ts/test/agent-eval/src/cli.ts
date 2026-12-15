import { appendFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  AGENT_EVAL_AGENT_NAMES,
  AgentEvalConfigError,
  loadAgentEvalConfig,
  type AgentEvalAgentName,
  type AgentEvalRunMode,
  type LoadAgentEvalConfigOptions,
  type LoadedAgentEvalConfig,
} from "./config.js";
import { AgentEvalDatasetError, loadAgentTasks, type AgentEvalTask } from "./dataset.js";
import type { AgentEvalMetrics } from "./metrics.js";
import {
  buildAgentEvalReport,
  loadBaselineMetrics,
  writeAgentEvalReport,
  type AgentEvalReport,
} from "./report.js";
import { runAgentEval, type AgentEvalRunOutcome, type RunAgentEvalOptions } from "./runner.js";
import {
  appendAgentResult,
  finalizeAgentResultsJournal,
  prepareAgentResultsJournal,
  type AgentResultsResumeState,
} from "./results-journal.js";
import { formatAgentProgress } from "./log.js";

/**
 * Agent 质量评估 CLI：参数解析、任务过滤、replay 前置检查与执行编排。
 *
 * 入口是 app-ts/scripts/agent-eval.ts（只做 process.exitCode 转发），本模块不直接读
 * process.argv / process.exit，便于单测覆盖参数错误、未知 id/tag、缺录制等分支。
 */

/** CLI 退出码：0 通过；1 门禁/任务失败；2 参数、配置、数据集或运行异常。 */
export const AGENT_EVAL_EXIT_OK = 0;
export const AGENT_EVAL_EXIT_FAILED = 1;
export const AGENT_EVAL_EXIT_ERROR = 2;
export type AgentEvalExitCode =
  | typeof AGENT_EVAL_EXIT_OK
  | typeof AGENT_EVAL_EXIT_FAILED
  | typeof AGENT_EVAL_EXIT_ERROR;

export type AgentEvalCliErrorCode =
  | "cli_usage"
  | "cli_unknown_task"
  | "cli_unknown_tag"
  | "cli_empty_selection"
  | "cli_replay_unconfigured"
  | "cli_replay_empty";

/** CLI 参数/过滤/前置检查错误（统一映射到退出码 2）。 */
export class AgentEvalCliError extends Error {
  readonly code: AgentEvalCliErrorCode;

  constructor(code: AgentEvalCliErrorCode, message: string) {
    super(message);
    this.name = "AgentEvalCliError";
    this.code = code;
  }
}

export interface AgentEvalCliOptions {
  /** --config：配置文件路径（相对 cwd 解析） */
  config?: string;
  /** --mode：覆盖 config.run.mode */
  mode?: AgentEvalRunMode;
  /** --only：任务 id 过滤（逗号分隔；空数组 = 不过滤） */
  only: string[];
  /** --tag：任务标签过滤（逗号分隔、任一命中；空数组 = 不过滤） */
  tags: string[];
  /** --agent：只跑该 agent 的任务，并作为任务未声明 agent 时的缺省 */
  agent?: AgentEvalAgentName;
  /** --baseline：基线报告路径（相对 cwd 解析） */
  baseline?: string;
  /** --report-only：门禁/任务失败不返回 1（异常仍返回 2） */
  reportOnly: boolean;
  /** --list：只列任务清单后退出 */
  list: boolean;
  /** --fresh：忽略断点续跑结果，归档后重跑全部任务 */
  fresh: boolean;
  /** --help：显示帮助 */
  help: boolean;
}

function readFlagValue(argv: readonly string[], index: number, flag: string): { value: string; next: number } {
  const arg = argv[index] as string;
  const eq = arg.indexOf("=");
  if (eq >= 0) {
    const value = arg.slice(eq + 1);
    if (value.trim().length === 0) throw new AgentEvalCliError("cli_usage", flag + " 缺少取值");
    return { value, next: index };
  }
  const value = argv[index + 1];
  if (value === undefined || value.startsWith("--")) {
    throw new AgentEvalCliError("cli_usage", flag + " 缺少取值");
  }
  return { value, next: index + 1 };
}

function parseCommaList(flag: string, raw: string): string[] {
  const values = raw
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  if (values.length === 0) throw new AgentEvalCliError("cli_usage", flag + " 取值不能为空");
  return values;
}

/** 解析 CLI 参数（纯函数；未知参数/非法枚举/缺取值抛 AgentEvalCliError）。 */
export function parseAgentEvalCliArgs(argv: readonly string[]): AgentEvalCliOptions {
  const options: AgentEvalCliOptions = { only: [], tags: [], reportOnly: false, list: false, fresh: false, help: false };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] as string;
    if (arg === "--help" || arg === "-h") {
      options.help = true;
      continue;
    }
    if (arg === "--report-only") {
      options.reportOnly = true;
      continue;
    }
    if (arg === "--list") {
      options.list = true;
      continue;
    }
    if (arg === "--fresh") {
      options.fresh = true;
      continue;
    }

    const eq = arg.indexOf("=");
    const flag = eq >= 0 ? arg.slice(0, eq) : arg;
    switch (flag) {
      case "--config": {
        const parsed = readFlagValue(argv, index, "--config");
        options.config = parsed.value;
        index = parsed.next;
        break;
      }
      case "--mode": {
        const parsed = readFlagValue(argv, index, "--mode");
        if (parsed.value !== "replay" && parsed.value !== "live") {
          throw new AgentEvalCliError("cli_usage", "--mode 只支持 replay|live：" + parsed.value);
        }
        options.mode = parsed.value;
        index = parsed.next;
        break;
      }
      case "--only": {
        const parsed = readFlagValue(argv, index, "--only");
        options.only = parseCommaList("--only", parsed.value);
        index = parsed.next;
        break;
      }
      case "--tag": {
        const parsed = readFlagValue(argv, index, "--tag");
        options.tags = parseCommaList("--tag", parsed.value);
        index = parsed.next;
        break;
      }
      case "--agent": {
        const parsed = readFlagValue(argv, index, "--agent");
        if (!(AGENT_EVAL_AGENT_NAMES as readonly string[]).includes(parsed.value)) {
          throw new AgentEvalCliError(
            "cli_usage",
            "--agent 只支持 " + AGENT_EVAL_AGENT_NAMES.join("|") + "：" + parsed.value,
          );
        }
        options.agent = parsed.value as AgentEvalAgentName;
        index = parsed.next;
        break;
      }
      case "--baseline": {
        const parsed = readFlagValue(argv, index, "--baseline");
        options.baseline = parsed.value;
        index = parsed.next;
        break;
      }
      default:
        throw new AgentEvalCliError("cli_usage", "未知参数：" + arg);
    }
  }
  return options;
}

/** CLI 帮助文本。 */
export function renderAgentEvalHelp(): string {
  return [
    "Agent 质量评估 CLI",
    "",
    "用法:",
    "  npm run eval:agent -- [选项]",
    "  node --import tsx scripts/agent-eval.ts [选项]",
    "",
    "选项:",
    "  --config <path>     指定 agent-eval.config.yaml（缺省 AGENT_EVAL_CONFIG / 包内默认）",
    "  --mode replay|live  覆盖 run.mode（replay=读录制，确定性；live=调已运行 app-ts 并录制）",
    "  --only <ids>        只跑指定任务 id，逗号分隔（如 main-rag-chunking,note-save-structured）",
    "  --tag <tags>        只跑含指定标签的任务，逗号分隔；多个标签按任一命中过滤",
    "  --agent <name>      只跑该 agent 的任务（main|note|code|quiz|board），并作为任务未声明 agent 时的缺省",
    "  --baseline <path>   与基线报告 JSON 对比（写入 Markdown 报告）",
    "  --report-only       只出报告：门禁/任务失败不返回 1（异常仍返回 2）",
    "  --list              只列出任务清单后退出（可与过滤参数组合）",
    "  --fresh             忽略断点续跑结果，归档后重跑全部任务",
    "  --help, -h          显示本帮助",
    "",
    "退出码: 0 通过 / 1 门禁或任务失败 / 2 参数、配置、数据集或运行异常",
    "replay 需要 dataset/replay/*.jsonl 录制；没有录制时先运行 --mode live（需已启动 app-ts）。",
    "live.baseUrl 为 https 时可用 live.tls.caFile（相对配置目录解析）/ live.tls.insecure（仅本机自签调试）。",
    "",
  ].join("\n");
}

export interface AgentEvalTaskFilter {
  /** 任务 id 白名单（空/缺省 = 不过滤） */
  only?: readonly string[];
  /** 任务标签白名单（任一命中；空/缺省 = 不过滤） */
  tags?: readonly string[];
  /** 只保留该 agent 的任务（缺省 = 不过滤） */
  agent?: AgentEvalAgentName;
}

/**
 * 按 --only / --tag / --agent 过滤任务。
 *
 * 未知 id/tag 视为参数错误（退出码 2），过滤后为空同样报错——避免"看起来跑完了"
 * 却没有任何任务被执行。任务未声明 agent 时按 defaultAgent 归属。
 */
export function filterAgentEvalTasks(
  tasks: readonly AgentEvalTask[],
  filter: AgentEvalTaskFilter = {},
  defaultAgent: AgentEvalAgentName = "main",
): AgentEvalTask[] {
  const only = filter.only ?? [];
  const tags = filter.tags ?? [];

  if (only.length > 0) {
    const knownIds = new Set(tasks.map((task) => task.id));
    const unknownIds = only.filter((id) => !knownIds.has(id));
    if (unknownIds.length > 0) {
      throw new AgentEvalCliError("cli_unknown_task", "未知任务 id：" + unknownIds.join(", ") + "（可用 --list 查看任务清单）");
    }
  }
  if (tags.length > 0) {
    const knownTags = new Set<string>();
    for (const task of tasks) for (const tag of task.tags ?? []) knownTags.add(tag);
    const unknownTags = tags.filter((tag) => !knownTags.has(tag));
    if (unknownTags.length > 0) {
      throw new AgentEvalCliError("cli_unknown_tag", "未知任务标签：" + unknownTags.join(", ") + "（可用 --list 查看任务清单）");
    }
  }

  const onlySet = new Set(only);
  const tagSet = new Set(tags);
  const selected = tasks.filter((task) => {
    if (onlySet.size > 0 && !onlySet.has(task.id)) return false;
    if (tagSet.size > 0) {
      const taskTags = task.tags ?? [];
      if (!taskTags.some((tag) => tagSet.has(tag))) return false;
    }
    if (filter.agent && (task.agent ?? defaultAgent) !== filter.agent) return false;
    return true;
  });

  if (selected.length === 0) {
    throw new AgentEvalCliError("cli_empty_selection", "过滤后没有任务可跑：检查 --only/--tag/--agent 组合");
  }
  return selected;
}

/** 统计 replayDir 下的 .jsonl 录制文件数；null / 目录不存在时返回 0。 */
export function countReplayRecordings(replayDir: string | null): number {
  if (!replayDir || !existsSync(replayDir)) return 0;
  try {
    return readdirSync(replayDir).filter((name) => name.endsWith(".jsonl")).length;
  } catch {
    return 0;
  }
}

/** 渲染 --list 的任务清单（id / agent / tags / 任务描述）。 */
export function formatAgentEvalTaskList(
  tasks: readonly AgentEvalTask[],
  options: { defaultAgent: AgentEvalAgentName; datasetPath?: string },
): string {
  const idWidth = Math.max(2, ...tasks.map((task) => task.id.length));
  const agentWidth = Math.max(5, ...tasks.map((task) => (task.agent ?? options.defaultAgent).length));
  const lines = [
    "[agent-eval] 任务 " + tasks.length + " 个" + (options.datasetPath ? "（" + options.datasetPath + "）" : ""),
  ];
  for (const task of tasks) {
    const agent = task.agent ?? options.defaultAgent;
    const tags = task.tags && task.tags.length > 0 ? " [" + task.tags.join(",") + "]" : "";
    lines.push("  " + task.id.padEnd(idWidth) + "  " + agent.padEnd(agentWidth) + tags + "  " + task.task);
  }
  return lines.join("\n") + "\n";
}

/** CLI 依赖注入：缺省用真实加载器/执行器；单测可替换以隔离文件系统与网络。 */
export interface AgentEvalCliDeps {
  loadConfig?: (options: LoadAgentEvalConfigOptions) => LoadedAgentEvalConfig;
  loadTasks?: (config: LoadedAgentEvalConfig) => AgentEvalTask[];
  runEval?: (options: RunAgentEvalOptions) => Promise<AgentEvalRunOutcome>;
  writeReport?: (
    config: LoadedAgentEvalConfig,
    report: AgentEvalReport,
  ) => ReturnType<typeof writeAgentEvalReport>;
  loadBaseline?: (path: string) => Partial<AgentEvalMetrics> | null;
  countRecordings?: (replayDir: string | null) => number;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
}

/** 简写别名：parse / help / filter / run，供脚本与单测按短名引用。 */
export {
  parseAgentEvalCliArgs as parse,
  renderAgentEvalHelp as help,
  filterAgentEvalTasks as filter,
  runAgentEvalCli as run,
};

function writeCliError(stderr: (text: string) => void, error: unknown): void {
  if (error instanceof AgentEvalCliError) {
    stderr("[agent-eval] " + error.message + "\n");
    if (
      error.code === "cli_usage" ||
      error.code === "cli_unknown_task" ||
      error.code === "cli_unknown_tag" ||
      error.code === "cli_empty_selection"
    ) {
      stderr("[agent-eval] 运行 --help 查看用法\n");
    }
    return;
  }
  if (error instanceof AgentEvalConfigError || error instanceof AgentEvalDatasetError) {
    stderr("[agent-eval] " + error.message + "\n");
    return;
  }
  stderr("[agent-eval] 运行失败：" + (error instanceof Error ? error.message : String(error)) + "\n");
}

/**
 * 执行 CLI 并返回退出码（不调用 process.exit）。
 *
 * 顺序：--help 短路 → 解析参数 → 加载配置/任务集 → 过滤 → --list 短路 →
 * replay 录制前置检查 → 执行 → 报告 → 退出码判定。
 */
export async function runAgentEvalCli(
  argv: readonly string[],
  deps: AgentEvalCliDeps = {},
): Promise<AgentEvalExitCode> {
  const stdout = deps.stdout ?? ((text: string): void => void process.stdout.write(text));
  const stderr = deps.stderr ?? ((text: string): void => void process.stderr.write(text));

  if (argv.includes("--help") || argv.includes("-h")) {
    stdout(renderAgentEvalHelp());
    return AGENT_EVAL_EXIT_OK;
  }

  const cwd = deps.cwd ?? process.cwd();
  let options: AgentEvalCliOptions;
  try {
    options = parseAgentEvalCliArgs(argv);
  } catch (error) {
    writeCliError(stderr, error);
    return AGENT_EVAL_EXIT_ERROR;
  }

  try {
    const config = (deps.loadConfig ?? loadAgentEvalConfig)({
      path: options.config,
      env: deps.env ?? process.env,
      cwd,
    });
    const tasks = (deps.loadTasks ?? loadAgentTasks)(config);
    const selected = filterAgentEvalTasks(
      tasks,
      { only: options.only, tags: options.tags, agent: options.agent },
      config.agent.name,
    );

    if (options.list) {
      stdout(formatAgentEvalTaskList(selected, { defaultAgent: config.agent.name, datasetPath: config.dataset.path }));
      return AGENT_EVAL_EXIT_OK;
    }

    // --agent 同时作为缺省 agent：任务未声明 agent 时按它执行，报告口径也保持一致
    const effectiveConfig: LoadedAgentEvalConfig = options.agent
      ? { ...config, agent: { ...config.agent, name: options.agent } }
      : config;
    const mode: AgentEvalRunMode = options.mode ?? effectiveConfig.run.mode;

    // replay 无录制是最常见的误用：提前以退出码 2 失败并提示 live，
    // 而不是让每个任务以"找不到回放"计为普通任务失败（退出码 1）
    if (mode === "replay") {
      if (!effectiveConfig.dataset.replayDir) {
        throw new AgentEvalCliError(
          "cli_replay_unconfigured",
          "replay 模式需要 dataset.replayDir；可改用 --mode live 调已运行的 app-ts",
        );
      }
      const recordingCount = (deps.countRecordings ?? countReplayRecordings)(effectiveConfig.dataset.replayDir);
      if (recordingCount === 0) {
        throw new AgentEvalCliError(
          "cli_replay_empty",
          "replay 模式在 " +
            effectiveConfig.dataset.replayDir +
            " 下没有 .jsonl 录制；先运行 --mode live 录制（需要已运行的 app-ts），或直接改用 --mode live",
        );
      }
    }

    stdout(
      "[agent-eval] mode=" +
        mode +
        " dataset=" +
        effectiveConfig.dataset.path +
        " tasks=" +
        selected.length +
        " agent=" +
        effectiveConfig.agent.name +
        " judge=" +
        (effectiveConfig.judge.enabled ? "on" : "off") +
        "\n",
    );

    const logPath = join(effectiveConfig.report.dir, "agent-eval.log");
    const appendLog = (line: string): void => {
      try {
        mkdirSync(dirname(logPath), { recursive: true });
        appendFileSync(logPath, "[" + new Date().toISOString() + "] " + line + "\n", "utf8");
      } catch {
        // 日志落盘失败不阻断评测
      }
    };
    const progressLog = (line: string): void => {
      stderr(line + "\n");
      appendLog(line);
    };

    let resumeState: AgentResultsResumeState | null = null;
    try {
      resumeState = prepareAgentResultsJournal(effectiveConfig, mode, { force: options.fresh });
    } catch (err) {
      progressLog(
        "警告：读取断点续跑结果失败，按全新运行处理：" +
          (err instanceof Error ? err.message : String(err)),
      );
    }
    if (resumeState?.archivedPath) {
      progressLog("[agent-eval] 旧结果日志归档：" + resumeState.archivedPath);
    }
    if (resumeState && !resumeState.fresh) {
      progressLog(
        "[agent-eval] 断点续跑：已完成=" + resumeState.results.length +
          " 损坏行=" + resumeState.corruptLines +
          " 重试基础设施失败=" + resumeState.retriedFatal,
      );
    }

    const outcome = await (deps.runEval ?? runAgentEval)({
      config: effectiveConfig,
      tasks: selected,
      mode,
      resumeResults: resumeState?.results ?? [],
      heartbeatIntervalMs: 15000,
      onHeartbeat: (completed, total, failed, elapsedMs) => {
        progressLog(formatAgentProgress(completed, total, failed, elapsedMs));
      },
      onTaskResult: (result) => {
        try {
          appendAgentResult(effectiveConfig, result);
        } catch (err) {
          progressLog(
            "警告：追加结果日志失败 task=" + result.taskId +
              " err=" + (err instanceof Error ? err.message : String(err)),
          );
        }
      },
      onProgress: (result, index, total) => {
        const judgePart = result.judge ? " judge=" + result.judge.score.toFixed(1) : "";
        const durationPart = result.durationMs > 0 ? " " + result.durationMs + "ms" : "";
        const line =
          "  [" + index + "/" + total + "] " + result.taskId +
          " (" + result.agent + ") " +
          (result.passed ? "PASS" : "FAIL") +
          judgePart +
          durationPart;
        stdout(line + "\n");
        appendLog(line.trim());
      },
    });
    try {
      finalizeAgentResultsJournal(effectiveConfig, outcome.mode, outcome.results);
    } catch (err) {
      progressLog(
        "警告：整理结果日志失败：" + (err instanceof Error ? err.message : String(err)),
      );
    }
    progressLog(
      "[agent-eval] 执行完成：tasks=" + outcome.results.length +
        " resumed=" + (outcome.resumedTasks ?? 0) +
        " passed=" + outcome.metrics.passedTasks,
    );

    const baselinePath = options.baseline ? resolve(cwd, options.baseline) : null;
    const baselineMetrics = baselinePath ? (deps.loadBaseline ?? loadBaselineMetrics)(baselinePath) : null;
    const report = buildAgentEvalReport({
      config: effectiveConfig,
      mode: outcome.mode,
      results: outcome.results,
      metrics: outcome.metrics,
      gates: outcome.gates,
      baselinePath,
      baselineMetrics,
      selection: {
        selectedTaskIds: selected.map((task) => task.id),
        totalDatasetTasks: tasks.length,
        ...(options.only.length > 0 ? { only: options.only } : {}),
        ...(options.tags.length > 0 ? { tags: options.tags } : {}),
        ...(options.agent ? { agent: options.agent } : {}),
      },
    });
    const files = (deps.writeReport ?? writeAgentEvalReport)(effectiveConfig, report);

    const metrics = outcome.metrics;
    stdout(
      "\n[agent-eval] tasks=" +
        metrics.totalTasks +
        " passed=" +
        metrics.passedTasks +
        " success=" +
        (metrics.taskSuccessRate * 100).toFixed(1) +
        "%" +
        " toolSelection=" +
        (metrics.toolSelectionRate * 100).toFixed(1) +
        "%" +
        " avgSteps=" +
        metrics.avgSteps.toFixed(1) +
        " avgTokens=" +
        metrics.avgTokens.toFixed(0) +
        " toolCompletion=" +
        (metrics.toolCompletionRate * 100).toFixed(1) +
        "%" +
        " unfinishedTools=" +
        metrics.unfinishedToolCalls +
        " runErrorTasks=" +
        metrics.runErrorTasks +
        " p50=" +
        metrics.latency.p50Ms.toFixed(0) +
        "ms p95=" +
        metrics.latency.p95Ms.toFixed(0) +
        "ms judgeErrors=" +
        metrics.judgeErrors +
        (metrics.judgeAverage === null ? "" : " judge=" + metrics.judgeAverage.toFixed(2)) +
        "\n",
    );
    for (const gate of outcome.gates) {
      stdout(
        "  gate " +
          gate.metric +
          ": " +
          gate.actual.toFixed(3) +
          " >= " +
          gate.threshold +
          " -> " +
          (gate.ok ? "PASS" : "FAIL") +
          "\n",
      );
    }
    stdout("[agent-eval] report: " + (files.markdownPath ?? files.jsonPath ?? "(未写)") + "\n");

    if (options.reportOnly) return AGENT_EVAL_EXIT_OK;
    return outcome.allPassed ? AGENT_EVAL_EXIT_OK : AGENT_EVAL_EXIT_FAILED;
  } catch (error) {
    writeCliError(stderr, error);
    return AGENT_EVAL_EXIT_ERROR;
  }
}
