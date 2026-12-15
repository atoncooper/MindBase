import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  AGENT_EVAL_EXIT_ERROR,
  AGENT_EVAL_EXIT_FAILED,
  AGENT_EVAL_EXIT_OK,
  AgentEvalCliError,
  countReplayRecordings,
  filterAgentEvalTasks,
  formatAgentEvalTaskList,
  parseAgentEvalCliArgs,
  renderAgentEvalHelp,
  runAgentEvalCli,
  type AgentEvalCliDeps,
} from "./src/cli.js";
import { AgentEvalConfigError, normalizeAgentEvalConfig, type LoadedAgentEvalConfig } from "./src/config.js";
import type { AgentEvalTask } from "./src/dataset.js";
import type { AgentEvalMetrics, TaskRunResult } from "./src/metrics.js";
import type { AgentEvalReport } from "./src/report.js";
import type { AgentEvalRunOutcome, RunAgentEvalOptions } from "./src/runner.js";

/** CLI 单测：参数解析、过滤、--list、退出码与依赖注入（不落盘、不发网络请求）。 */

const tempDirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "agent-eval-cli-"));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const tasks: AgentEvalTask[] = [
  { id: "main-rag-chunking", agent: "main", task: "在云盘里总结 RAG 文档", expect: { rules: ["text_non_empty"] }, tags: ["cloud", "rag"] },
  { id: "main-rag-eval", agent: "main", task: "语义检索云盘文件", expect: { rules: ["text_non_empty"] }, tags: ["cloud"] },
  { id: "note-save-structured", agent: "note", task: "把文档保存成结构化笔记", expect: { rules: ["text_non_empty"] }, tags: ["note"] },
  { id: "code-run-sum", task: "写一段代码并运行", expect: { rules: ["text_non_empty"] } },
];

function configFixture(overrides: Record<string, unknown> = {}): LoadedAgentEvalConfig {
  return normalizeAgentEvalConfig(
    {
      version: 1,
      dataset: { path: "./dataset/tasks.jsonl", replayDir: "./dataset/replay" },
      ...overrides,
    },
    { configPath: join(tempDir(), "agent-eval.config.yaml") },
  );
}

function metricsFixture(overrides: Partial<AgentEvalMetrics> = {}): AgentEvalMetrics {
  return {
    totalTasks: 1,
    passedTasks: 1,
    taskSuccessRate: 1,
    toolSelectionRate: 1,
    avgSteps: 1,
    avgToolCalls: 0,
    avgTokens: 0,
    latency: { meanMs: 12, p50Ms: 12, p95Ms: 12 },
    tokens: {
      avgInputTokens: 0,
      avgOutputTokens: 0,
      avgTotalTokens: 0,
      p50TotalTokens: 0,
      p95TotalTokens: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
    },
    toolCompletionRate: 1,
    unfinishedToolCalls: 0,
    runErrorTasks: 0,
    errorFrameCount: 0,
    infraErrorTasks: 0,
    validTasks: 1,
    validPassedTasks: 1,
    validTaskSuccessRate: 1,
    checkPassRate: {},
    failureTaxonomy: {},
    judgeAverage: null,
    judgeCases: 0,
    judgeErrors: 0,
    successRateCi: { lower: 1, upper: 1 },
    toolSelectionCi: { lower: 1, upper: 1 },
    judgeCi: null,
    perAgent: {},
    perTag: {},
    ...overrides,
  };
}

function taskResult(taskId: string, passed: boolean, agent = "main"): TaskRunResult {
  return {
    taskId,
    agent,
    tags: [],
    passed,
    checks: [],
    toolSelectionScore: passed ? 1 : 0,
    steps: 1,
    toolCalls: 0,
    toolCallsStarted: 0,
    unfinishedToolCalls: 0,
    runErrorCount: 0,
    tokens: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    durationMs: 12,
  };
}

function outcomeFixture(overrides: Partial<AgentEvalRunOutcome> = {}): AgentEvalRunOutcome {
  return {
    mode: "replay",
    results: [],
    metrics: metricsFixture(),
    gates: [],
    allPassed: true,
    ...overrides,
  };
}

interface Captured {
  stdout: string[];
  stderr: string[];
  runOptions: RunAgentEvalOptions[];
  reports: AgentEvalReport[];
  loadConfigCalls: number;
}

function cliDeps(
  overrides: Partial<AgentEvalCliDeps> & { runOutcome?: AgentEvalRunOutcome } = {},
): { deps: AgentEvalCliDeps; captured: Captured } {
  const captured: Captured = { stdout: [], stderr: [], runOptions: [], reports: [], loadConfigCalls: 0 };
  const { runOutcome, ...rest } = overrides;
  const deps: AgentEvalCliDeps = {
    loadConfig: () => {
      captured.loadConfigCalls += 1;
      return configFixture();
    },
    loadTasks: () => tasks,
    countRecordings: () => 5,
    runEval: async (options) => {
      captured.runOptions.push(options);
      return runOutcome ?? outcomeFixture();
    },
    writeReport: (config, report) => {
      captured.reports.push(report);
      return { jsonPath: join(config.report.dir, "agent-eval-report.json"), markdownPath: join(config.report.dir, "agent-eval-report.md") };
    },
    loadBaseline: () => null,
    stdout: (text) => captured.stdout.push(text),
    stderr: (text) => captured.stderr.push(text),
    env: {},
    cwd: tempDir(),
    ...rest,
  };
  return { deps, captured };
}

function expectCliError(fn: () => unknown, code: string): void {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(AgentEvalCliError);
    expect((error as AgentEvalCliError).code).toBe(code);
    return;
  }
  throw new Error("期望抛出 AgentEvalCliError，但调用成功返回了");
}

// ---------------------------------------------------------------------------
// 参数解析
// ---------------------------------------------------------------------------

describe("parseAgentEvalCliArgs", () => {
  it("缺省值", () => {
    expect(parseAgentEvalCliArgs([])).toEqual({ only: [], tags: [], reportOnly: false, list: false, fresh: false, help: false });
    expect(parseAgentEvalCliArgs(["--fresh"]).fresh).toBe(true);
  });

  it("支持空格与 = 两种取值形式，逗号列表去空白", () => {
    const options = parseAgentEvalCliArgs([
      "--config",
      "cfg.yaml",
      "--mode=live",
      "--only",
      "main-rag-chunking, main-rag-eval",
      "--tag=cloud,rag",
      "--agent",
      "note",
      "--baseline",
      "baseline.json",
      "--report-only",
      "--list",
    ]);
    expect(options).toMatchObject({
      config: "cfg.yaml",
      mode: "live",
      only: ["main-rag-chunking", "main-rag-eval"],
      tags: ["cloud", "rag"],
      agent: "note",
      baseline: "baseline.json",
      reportOnly: true,
      list: true,
    });
  });

  it("非法模式/agent/缺取值/空列表/未知参数 → cli_usage", () => {
    const invalid: string[][] = [
      ["--mode", "record"],
      ["--agent", "academic"],
      ["--config"],
      ["--only"],
      ["--only= "],
      ["--bogus"],
      ["--list=1"],
    ];
    for (const argv of invalid) expectCliError(() => parseAgentEvalCliArgs(argv), "cli_usage");
  });

  it("--help / -h 设置 help", () => {
    expect(parseAgentEvalCliArgs(["--help"]).help).toBe(true);
    expect(parseAgentEvalCliArgs(["-h"]).help).toBe(true);
  });
});

describe("renderAgentEvalHelp", () => {
  it("包含全部参数、退出码与直接 node 启动方式", () => {
    const help = renderAgentEvalHelp();
    for (const text of ["--config", "--mode", "--only", "--tag", "--agent", "--baseline", "--report-only", "--list", "--help"]) {
      expect(help).toContain(text);
    }
    expect(help).toContain("node --import tsx scripts/agent-eval.ts");
    expect(help).toContain("退出码");
    expect(help).toContain("live.tls.caFile");
  });
});

// ---------------------------------------------------------------------------
// 过滤
// ---------------------------------------------------------------------------

describe("filterAgentEvalTasks", () => {
  it("无过滤 = 全部任务", () => {
    expect(filterAgentEvalTasks(tasks).map((task) => task.id)).toEqual([
      "main-rag-chunking",
      "main-rag-eval",
      "note-save-structured",
      "code-run-sum",
    ]);
  });

  it("--only 按 id 过滤；未知 id → cli_unknown_task", () => {
    expect(filterAgentEvalTasks(tasks, { only: ["note-save-structured", "main-rag-eval"] }).map((task) => task.id)).toEqual([
      "main-rag-eval",
      "note-save-structured",
    ]);
    expectCliError(() => filterAgentEvalTasks(tasks, { only: ["missing-task"] }), "cli_unknown_task");
  });

  it("--tag 任一命中；未知 tag → cli_unknown_tag", () => {
    expect(filterAgentEvalTasks(tasks, { tags: ["rag", "note"] }).map((task) => task.id)).toEqual([
      "main-rag-chunking",
      "note-save-structured",
    ]);
    expectCliError(() => filterAgentEvalTasks(tasks, { tags: ["nope"] }), "cli_unknown_tag");
  });

  it("--agent 按任务声明过滤，未声明时用缺省 agent", () => {
    expect(filterAgentEvalTasks(tasks, { agent: "main" }).map((task) => task.id)).toEqual([
      "main-rag-chunking",
      "main-rag-eval",
      "code-run-sum",
    ]);
    expect(filterAgentEvalTasks(tasks, { agent: "note" }).map((task) => task.id)).toEqual(["note-save-structured"]);
  });

  it("组合过滤为空 → cli_empty_selection", () => {
    expectCliError(() => filterAgentEvalTasks(tasks, { agent: "note", only: ["main-rag-chunking"] }), "cli_empty_selection");
  });
});

describe("formatAgentEvalTaskList", () => {
  it("输出任务数、id、agent、tags 与任务描述", () => {
    const text = formatAgentEvalTaskList(tasks, { defaultAgent: "main", datasetPath: "/tmp/tasks.jsonl" });
    expect(text).toContain("任务 4 个");
    expect(text).toContain("/tmp/tasks.jsonl");
    expect(text).toContain("main-rag-chunking");
    expect(text).toContain("[cloud,rag]");
    expect(text).toContain("code-run-sum");
  });
});

describe("countReplayRecordings", () => {
  it("统计 .jsonl 文件；null / 目录不存在 / 空目录 = 0", () => {
    const dir = tempDir();
    expect(countReplayRecordings(null)).toBe(0);
    expect(countReplayRecordings(join(dir, "missing"))).toBe(0);
    expect(countReplayRecordings(dir)).toBe(0);
    writeFileSync(join(dir, "main-rag-chunking.jsonl"), "{}\n", "utf8");
    writeFileSync(join(dir, "main-rag-eval.jsonl"), "{}\n", "utf8");
    writeFileSync(join(dir, "notes.txt"), "x", "utf8");
    expect(countReplayRecordings(dir)).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// 执行与退出码
// ---------------------------------------------------------------------------

describe("runAgentEvalCli", () => {
  it("--help → 0，且不加载配置", async () => {
    const { deps, captured } = cliDeps({
      loadConfig: () => {
        throw new Error("--help 不应加载配置");
      },
    });
    const code = await runAgentEvalCli(["--help"], deps);
    expect(code).toBe(AGENT_EVAL_EXIT_OK);
    expect(captured.stdout.join("")).toContain("用法");
    expect(captured.stderr).toEqual([]);
  });

  it("未知参数 → 2，且不加载配置", async () => {
    const { deps, captured } = cliDeps();
    const code = await runAgentEvalCli(["--bogus"], deps);
    expect(code).toBe(AGENT_EVAL_EXIT_ERROR);
    expect(captured.loadConfigCalls).toBe(0);
    expect(captured.stderr.join("")).toContain("未知参数");
    expect(captured.stderr.join("")).toContain("--help");
  });

  it("--list → 0，输出过滤后的任务清单且不执行评测", async () => {
    const { deps, captured } = cliDeps();
    const code = await runAgentEvalCli(["--list"], deps);
    expect(code).toBe(AGENT_EVAL_EXIT_OK);
    expect(captured.runOptions).toEqual([]);
    const out = captured.stdout.join("");
    expect(out).toContain("main-rag-chunking");
    expect(out).toContain("code-run-sum");

    const filtered = cliDeps();
    expect(await runAgentEvalCli(["--list", "--agent", "note"], filtered.deps)).toBe(AGENT_EVAL_EXIT_OK);
    const filteredOut = filtered.captured.stdout.join("");
    expect(filteredOut).toContain("note-save-structured");
    expect(filteredOut).not.toContain("main-rag-chunking");
  });

  it("--list 带未知 id → 2", async () => {
    const { deps, captured } = cliDeps();
    const code = await runAgentEvalCli(["--list", "--only", "missing-task"], deps);
    expect(code).toBe(AGENT_EVAL_EXIT_ERROR);
    expect(captured.stderr.join("")).toContain("未知任务 id");
  });

  it("replay 无录制 → 2 并提示 --mode live，不执行评测", async () => {
    const { deps, captured } = cliDeps({ countRecordings: () => 0 });
    const code = await runAgentEvalCli([], deps);
    expect(code).toBe(AGENT_EVAL_EXIT_ERROR);
    expect(captured.runOptions).toEqual([]);
    expect(captured.stderr.join("")).toContain("--mode live");
  });

  it("replay 无录制时 --report-only 仍返回 2", async () => {
    const { deps } = cliDeps({ countRecordings: () => 0 });
    expect(await runAgentEvalCli(["--report-only"], deps)).toBe(AGENT_EVAL_EXIT_ERROR);
  });

  it("replay 有录制 → 执行并写入报告；全部通过返回 0", async () => {
    const outcome = outcomeFixture({
      results: [taskResult("main-rag-chunking", true)],
      metrics: metricsFixture(),
      gates: [{ metric: "taskSuccess", threshold: 0.8, actual: 1, ok: true }],
    });
    const { deps, captured } = cliDeps({ runOutcome: outcome });
    const code = await runAgentEvalCli(["--only", "main-rag-chunking"], deps);

    expect(code).toBe(AGENT_EVAL_EXIT_OK);
    expect(captured.runOptions).toHaveLength(1);
    expect(captured.runOptions[0]?.mode).toBe("replay");
    expect(captured.runOptions[0]?.tasks?.map((task) => task.id)).toEqual(["main-rag-chunking"]);
    expect(captured.reports).toHaveLength(1);
    expect(captured.stdout.join("")).toContain("tasks=1");
    expect(captured.stdout.join("")).toContain("report:");
    expect(captured.stdout.join("")).toContain("gate taskSuccess");
  });

  it("任务/门禁失败 → 1；--report-only 时为 0", async () => {
    const failing = outcomeFixture({
      results: [taskResult("main-rag-chunking", false)],
      metrics: metricsFixture({ passedTasks: 0, taskSuccessRate: 0 }),
      gates: [{ metric: "taskSuccess", threshold: 0.8, actual: 0, ok: false }],
      allPassed: false,
    });
    const plain = cliDeps({ runOutcome: failing });
    expect(await runAgentEvalCli([], plain.deps)).toBe(AGENT_EVAL_EXIT_FAILED);

    const reportOnly = cliDeps({ runOutcome: failing });
    expect(await runAgentEvalCli(["--report-only"], reportOnly.deps)).toBe(AGENT_EVAL_EXIT_OK);
  });

  it("--agent 覆盖缺省 agent 并按任务归属过滤；live 模式不做录制检查", async () => {
    const { deps, captured } = cliDeps({
      countRecordings: () => {
        throw new Error("live 模式不应检查录制");
      },
    });
    const code = await runAgentEvalCli(["--agent", "note", "--mode", "live"], deps);
    expect(code).toBe(AGENT_EVAL_EXIT_OK);
    expect(captured.runOptions[0]?.mode).toBe("live");
    expect(captured.runOptions[0]?.config.agent.name).toBe("note");
    expect(captured.runOptions[0]?.tasks?.map((task) => task.id)).toEqual(["note-save-structured"]);
    expect(captured.stdout.join("")).toContain("mode=live");
  });

  it("过滤条件与缺省 agent 一起传给执行器", async () => {
    const { deps, captured } = cliDeps();
    await runAgentEvalCli(["--tag", "cloud,note", "--report-only"], deps);
    expect(captured.runOptions[0]?.tasks?.map((task) => task.id)).toEqual(["main-rag-chunking", "main-rag-eval", "note-save-structured"]);
    expect(captured.runOptions[0]?.config.agent.name).toBe("main");
  });

  it("--baseline 解析为绝对路径并写入报告", async () => {
    const root = tempDir();
    const { deps, captured } = cliDeps({
      cwd: root,
      loadBaseline: () => ({ taskSuccessRate: 0.5 }),
    });
    await runAgentEvalCli(["--baseline", "reports/baseline.json"], deps);
    expect(captured.reports[0]?.baseline?.path).toBe(resolve(root, "reports/baseline.json"));
    expect(captured.reports[0]?.baseline?.deltas.taskSuccessRate?.before).toBe(0.5);
  });

  it("配置错误 → 2（保留错误信息）", async () => {
    const { deps, captured } = cliDeps({
      loadConfig: () => {
        throw new AgentEvalConfigError("config_not_found", "找不到 Agent 评估配置：missing.yaml");
      },
    });
    const code = await runAgentEvalCli([], deps);
    expect(code).toBe(AGENT_EVAL_EXIT_ERROR);
    expect(captured.stderr.join("")).toContain("找不到 Agent 评估配置");
  });

  it("执行器抛异常 → 2", async () => {
    const { deps, captured } = cliDeps({
      runEval: async () => {
        throw new Error("模型网关不可用");
      },
    });
    const code = await runAgentEvalCli([], deps);
    expect(code).toBe(AGENT_EVAL_EXIT_ERROR);
    expect(captured.stderr.join("")).toContain("运行失败");
    expect(captured.stderr.join("")).toContain("模型网关不可用");
  });
});
