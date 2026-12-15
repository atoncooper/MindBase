import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeAgentEvalConfig, type LoadedAgentEvalConfig } from "./src/config.js";
import type { AgentEvalTask } from "./src/dataset.js";
import type { AgentEvalJudge } from "./src/judge.js";
import type { AgentRunner } from "./src/live.js";
import { readAgentRecording, recordingPath, writeAgentRecording } from "./src/replay.js";
import { runAgentEval } from "./src/runner.js";
import type { SseFrame } from "../../src/transport/sse.js";

/** 执行器单测：replay 摘要断言 + live 注入 runner 录制（全程离线）。 */

const tempDirs: string[] = [];
function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "agent-eval-runner-"));
  tempDirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function config(overrides: Record<string, unknown> = {}): LoadedAgentEvalConfig {
  return normalizeAgentEvalConfig(
    {
      version: 1,
      dataset: { path: "tasks.jsonl", replayDir: join(tempDir(), "replay") },
      thresholds: { taskSuccess: 1 },
      ...overrides,
    },
    { configPath: join(tempDir(), "agent-eval.config.yaml") },
  );
}

const task = (id: string, overrides: Partial<AgentEvalTask> = {}): AgentEvalTask => ({
  id,
  task: "总结云盘文档",
  expect: { tools: { mustCall: ["vector_search"] }, rules: ["text_non_empty", "must_cite_sources"] },
  ...overrides,
});

function passingFrames(): SseFrame[] {
  return [
    { type: "chunk", content: "答案是分块 750 字符。" },
    { type: "step", step: { step: 1, action: "vector_search", status: "done" } },
    { type: "sources", sources: [{ title: "doc" }] },
    { type: "usage", usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } },
    { type: "done" },
  ];
}

describe("runAgentEval — replay", () => {
  it("缺录制 → 任务失败（recording），门禁不通过", async () => {
    const cfg = config();
    const outcome = await runAgentEval({ config: cfg, tasks: [task("t-1")] });
    expect(outcome.mode).toBe("replay");
    expect(outcome.results[0]?.passed).toBe(false);
    expect(outcome.results[0]?.checks[0]?.name).toBe("recording");
    expect(outcome.gates[0]?.ok).toBe(false);
    expect(outcome.allPassed).toBe(false);
  });

  it("录制满足工具/来源/正文 → 通过，指标与 token 正确", async () => {
    const cfg = config();
    writeAgentRecording(cfg, "t-1", passingFrames());
    const outcome = await runAgentEval({ config: cfg, tasks: [task("t-1")] });

    const result = outcome.results[0]!;
    expect(result.passed).toBe(true);
    expect(result.toolCalls).toBe(1);
    expect(result.tokens.totalTokens).toBe(15);
    expect(result.recordingPath).toBe(recordingPath(cfg, "t-1"));
    expect(outcome.metrics.taskSuccessRate).toBe(1);
    expect(outcome.gates[0]?.ok).toBe(true);
    expect(outcome.allPassed).toBe(true);
  });

  it("规则失败 → 任务失败且带失败明细", async () => {
    const cfg = config({ thresholds: {} });
    writeAgentRecording(cfg, "t-1", [
      { type: "chunk", content: "答案" },
      { type: "step", step: { step: 1, action: "vector_search", status: "done" } },
      { type: "done" },
    ]);
    const outcome = await runAgentEval({ config: cfg, tasks: [task("t-1")] });
    const failed = outcome.results[0]?.checks.filter((check) => !check.ok).map((check) => check.name);
    expect(failed).toContain("rule:must_cite_sources");
    expect(outcome.allPassed).toBe(false);
  });

  it("结果顺序与任务顺序一致（并发不影响）", async () => {
    const cfg = config({ thresholds: {} });
    const ids = ["t-1", "t-2", "t-3"];
    for (const id of ids) writeAgentRecording(cfg, id, passingFrames());
    const outcome = await runAgentEval({ config: cfg, tasks: ids.map((id) => task(id)), });
    expect(outcome.results.map((result) => result.taskId)).toEqual(ids);
  });
});

describe("runAgentEval — live（注入 runner）", () => {
  it("消费帧流、落盘录制、断言通过", async () => {
    const cfg = config({ run: { mode: "live" }, thresholds: {} });
    const runner: AgentRunner = {
      async *run() {
        yield* passingFrames();
      },
    };
    const outcome = await runAgentEval({ config: cfg, tasks: [task("live-1")], mode: "live", runner });

    expect(outcome.mode).toBe("live");
    expect(outcome.results[0]?.passed).toBe(true);
    expect(readAgentRecording(cfg, "live-1")).toEqual(passingFrames());
  });

  it("error 帧 → run:infra，且不覆盖已有 last-good 录制", async () => {
    const cfg = config({ run: { mode: "live" }, thresholds: {} });
    writeAgentRecording(cfg, "live-1", passingFrames());
    let calls = 0;
    const runner: AgentRunner = {
      async *run() {
        calls += 1;
        yield { type: "error", message: "Upstream request failed: [400001]" };
        yield { type: "usage", usage: {} };
        yield { type: "done" };
      },
    };

    const outcome = await runAgentEval({
      config: cfg,
      tasks: [task("live-1")],
      runner,
      infraRetries: 1,
      infraRetryDelayMs: 0,
    });

    expect(calls).toBe(2);
    expect(outcome.results[0]?.passed).toBe(false);
    expect(outcome.results[0]?.failureCategory).toBe("run");
    expect(outcome.results[0]?.checks.some((check) => check.name === "run:infra")).toBe(true);
    expect(readAgentRecording(cfg, "live-1")).toEqual(passingFrames());
    expect(outcome.metrics.infraErrorTasks).toBe(1);
    expect(outcome.metrics.validTasks).toBe(0);
  });

  it("首次 infra 错误后重试成功 → 通过并写入新录制", async () => {
    const cfg = config({ run: { mode: "live" }, thresholds: {} });
    const good = passingFrames();
    let calls = 0;
    const runner: AgentRunner = {
      async *run() {
        calls += 1;
        if (calls === 1) {
          yield { type: "error", message: "Upstream request failed: [400001]" };
          yield { type: "done" };
          return;
        }
        yield* good;
      },
    };

    const outcome = await runAgentEval({
      config: cfg,
      tasks: [task("live-1")],
      runner,
      infraRetries: 1,
      infraRetryDelayMs: 0,
    });

    expect(calls).toBe(2);
    expect(outcome.results[0]?.passed).toBe(true);
    expect(outcome.results[0]?.runErrorCount).toBe(0);
    expect(readAgentRecording(cfg, "live-1")).toEqual(good);
    expect(outcome.metrics.infraErrorTasks).toBe(0);
  });

  it("runner 抛错 → 任务失败（run），不中断其它任务", async () => {
    const cfg = config({ run: { mode: "live" }, thresholds: {} });
    const runner: AgentRunner = {
      async *run(current: AgentEvalTask) {
        if (current.id === "bad") throw new Error("stream boom");
        yield* passingFrames();
      },
    };
    const outcome = await runAgentEval({ config: cfg, tasks: [task("bad"), task("good")], runner });
    expect(outcome.results[0]?.passed).toBe(false);
    expect(outcome.results[0]?.checks[0]?.detail).toContain("stream boom");
    expect(outcome.results[1]?.passed).toBe(true);
  });

  it("judge 注入后写入 result.judge，并参与 minScore 门禁", async () => {
    const cfg = config({
      run: { mode: "live" },
      thresholds: {},
      judge: { enabled: true, model: "judge", apiKey: "sk", minScore: 3 },
    });
    const runner: AgentRunner = {
      async *run() {
        yield* passingFrames();
      },
    };
    const judge = {
      enabled: true,
      judge: async () => ({ score: 4, reason: "好" }),
    } as unknown as AgentEvalJudge;

    const outcome = await runAgentEval({ config: cfg, tasks: [task("live-1")], runner, judge });
    expect(outcome.results[0]?.judge).toEqual({ score: 4, reason: "好" });
    expect(outcome.metrics.judgeAverage).toBe(4);
    expect(outcome.gates.find((gate) => gate.metric === "judge")?.ok).toBe(true);
  });

  it("断点续跑：复用结果不再调用 runner，结果按任务顺序合并", async () => {
    const cfg = config({ run: { mode: "live" }, thresholds: {} });
    const calls: string[] = [];
    const runner: AgentRunner = {
      async *run(item) {
        calls.push(item.id);
        yield* passingFrames();
      },
    };
    const first = await runAgentEval({ config: cfg, tasks: [task("live-1")], runner });
    calls.length = 0;

    const seen: string[] = [];
    const second = await runAgentEval({
      config: cfg,
      tasks: [task("live-1"), task("live-2")],
      runner,
      resumeResults: first.results,
      onTaskResult: (result) => seen.push(result.taskId),
    });
    expect(calls).toEqual(["live-2"]);
    expect(seen).toEqual(["live-2"]);
    expect(second.resumedTasks).toBe(1);
    expect(second.results.map((result) => result.taskId)).toEqual(["live-1", "live-2"]);
  });
});
