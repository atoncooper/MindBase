import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { loadAgentEvalConfig, normalizeAgentEvalConfig, type LoadedAgentEvalConfig } from "./src/config.js";
import {
  AgentEvalDatasetError,
  isValidAgentEvalRule,
  loadAgentTasks,
} from "./src/dataset.js";

/** golden 任务集加载器单测：离线、临时目录。 */

const tempDirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "agent-eval-dataset-"));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function configFor(datasetPath: string, overrides: { format?: "jsonl" | "json"; taskField?: string } = {}): LoadedAgentEvalConfig {
  return normalizeAgentEvalConfig(
    {
      version: 1,
      dataset: {
        path: datasetPath,
        replayDir: "replay",
        ...(overrides.format ? { format: overrides.format } : {}),
        ...(overrides.taskField ? { taskField: overrides.taskField } : {}),
      },
    },
    { configPath: join(tempDir(), "agent-eval.config.yaml") },
  );
}

function writeTasks(content: unknown, name = "tasks.jsonl"): string {
  const dir = tempDir();
  const path = join(dir, name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof content === "string" ? content : JSON.stringify(content), "utf8");
  return path;
}

function writeJsonl(lines: unknown[]): string {
  return writeTasks(lines.map((line) => (typeof line === "string" ? line : JSON.stringify(line))).join("\n") + "\n");
}

function expectDatasetError(fn: () => unknown, code: string): AgentEvalDatasetError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(AgentEvalDatasetError);
    expect((err as AgentEvalDatasetError).code).toBe(code);
    return err as AgentEvalDatasetError;
  }
  throw new Error("期望抛出 AgentEvalDatasetError，但调用成功返回了");
}

const minimalTask = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: "t-001",
  task: "简单问候",
  expect: { rules: ["text_non_empty"] },
  ...overrides,
});

// ---------------------------------------------------------------------------
// 提交在包内的 golden 任务集
// ---------------------------------------------------------------------------

describe("loadAgentTasks — 包内 golden 任务集", () => {
  it("加载并校验 dataset/tasks.jsonl（覆盖 main/note/code/quiz/board）", (ctx) => {
    const cfg = loadAgentEvalConfig({ env: {} });
    // 评测数据集不入库：未携带本地数据集的检出（如 CI）跳过该校验。
    if (!existsSync(cfg.dataset.path)) {
      ctx.skip();
      return;
    }
    const tasks = loadAgentTasks(cfg);

    expect(tasks.length).toBeGreaterThanOrEqual(10);
    const ids = tasks.map((task) => task.id);
    expect(new Set(ids).size).toBe(ids.length);

    const agents = new Set(tasks.map((task) => task.agent ?? cfg.agent.name));
    for (const name of ["main", "note", "code", "quiz", "board"]) {
      expect(agents.has(name as never), "缺少 agent 覆盖：" + name).toBe(true);
    }

    for (const task of tasks) {
      expect(task.task.length).toBeGreaterThan(0);
      const expectBlock = task.expect;
      const hasAny =
        (expectBlock.tools?.mustCall?.length ?? 0) > 0 ||
        (expectBlock.tools?.mustNotCall?.length ?? 0) > 0 ||
        (expectBlock.tools?.allow?.length ?? 0) > 0 ||
        (expectBlock.artifacts?.length ?? 0) > 0 ||
        (expectBlock.rules?.length ?? 0) > 0 ||
        expectBlock.interaction !== undefined ||
        expectBlock.judge !== undefined;
      expect(hasAny).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// 规则 DSL
// ---------------------------------------------------------------------------

describe("isValidAgentEvalRule", () => {
  it("接受合法规则", () => {
    for (const rule of [
      "text_non_empty",
      "no_error",
      "must_cite_sources",
      "has_interaction",
      "text_contains:分块",
      "text_not_contains:视频",
      "artifact:file",
      "artifact:quiz_grading",
      "min_tool_calls:1",
      "max_tool_calls:3",
      "max_steps:8",
    ]) {
      expect(isValidAgentEvalRule(rule), rule).toBe(true);
    }
  });

  it("拒绝非法规则", () => {
    for (const rule of [
      "",
      "text_non_empty2",
      "text_contains:",
      "artifact:unknown",
      "artifact:",
      "min_tool_calls:0",
      "max_steps:-1",
      "max_tool_calls:3.5",
      "tool_order:a,b",
    ]) {
      expect(isValidAgentEvalRule(rule), rule).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------
// 格式 / 字段映射 / 错误
// ---------------------------------------------------------------------------

describe("loadAgentTasks — 格式与校验", () => {
  it("支持 json（数组）格式与自定义 taskField", () => {
    const path = writeTasks(
      [{ id: "t-1", question: "你好", expect: { rules: ["text_non_empty"] } }],
      "tasks.json",
    );
    const cfg = configFor(path, { format: "json", taskField: "question" });
    const tasks = loadAgentTasks(cfg);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]?.task).toBe("你好");
  });

  it("jsonl 支持空行/# 注释行", () => {
    const path = writeJsonl(["# comment", "", minimalTask()]);
    const tasks = loadAgentTasks(configFor(path));
    expect(tasks).toHaveLength(1);
  });

  it("缺文件 / JSON 损坏 / 空集 / 重复 id → 对应错误码", () => {
    expectDatasetError(() => loadAgentTasks(configFor(join(tempDir(), "nope.jsonl"))), "dataset_not_found");

    const badLine = writeTasks("{bad json");
    expectDatasetError(() => loadAgentTasks(configFor(badLine)), "dataset_parse_failed");

    const empty = writeTasks("\n");
    expectDatasetError(() => loadAgentTasks(configFor(empty)), "dataset_invalid");

    const dup = writeJsonl([minimalTask(), minimalTask()]);
    const err = expectDatasetError(() => loadAgentTasks(configFor(dup)), "dataset_invalid");
    expect(err.message).toContain("重复");
  });

  it("非法 task：空任务/未知 agent/工具重叠/未知 artifact/未知规则/空 expect", () => {
    const cases: Array<Record<string, unknown>> = [
      minimalTask({ task: "" }),
      minimalTask({ agent: "unknown" }),
      minimalTask({ expect: { tools: { mustCall: ["run_code"], mustNotCall: ["run_code"] } } }),
      minimalTask({ expect: { artifacts: ["unknown_kind"] } }),
      minimalTask({ expect: { rules: ["artifact:unknown"] } }),
      minimalTask({ expect: {} }),
    ];
    for (const item of cases) {
      const path = writeJsonl([item]);
      expectDatasetError(() => loadAgentTasks(configFor(path)), "dataset_invalid");
    }
  });

  it("未知顶层字段 → dataset_invalid（防拼写错误）", () => {
    const path = writeJsonl([minimalTask({ extra: true })]);
    const err = expectDatasetError(() => loadAgentTasks(configFor(path)), "dataset_invalid");
    expect(err.message).toContain("extra");
  });
});
