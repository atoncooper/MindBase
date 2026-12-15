import { afterEach, describe, expect, it } from "vitest";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeAgentEvalConfig, type LoadedAgentEvalConfig } from "./src/config.js";
import {
  agentResultsJournalPath,
  agentResultsMetaPath,
  appendAgentResult,
  buildAgentResultsFingerprint,
  finalizeAgentResultsJournal,
  prepareAgentResultsJournal,
} from "./src/results-journal.js";
import type { TaskRunResult } from "./src/metrics.js";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup(overrides: Record<string, unknown> = {}): { dir: string; config: LoadedAgentEvalConfig } {
  const dir = mkdtempSync(join(tmpdir(), "agent-eval-journal-"));
  tempDirs.push(dir);
  writeFileSync(join(dir, "tasks.jsonl"), "{}\n", "utf8");
  const config = normalizeAgentEvalConfig(
    {
      version: 1,
      dataset: { path: "./tasks.jsonl", replayDir: "./replay" },
      ...overrides,
    },
    { configPath: join(dir, "agent-eval.config.yaml") },
  );
  return { dir, config };
}

function result(taskId: string, overrides: Partial<TaskRunResult> = {}): TaskRunResult {
  return {
    taskId,
    agent: "main",
    tags: ["rag"],
    passed: true,
    checks: [{ name: "rule:text_non_empty", ok: true }],
    toolSelectionScore: 1,
    steps: 2,
    toolCalls: 1,
    toolCallsStarted: 1,
    unfinishedToolCalls: 0,
    runErrorCount: 0,
    tokens: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
    durationMs: 100,
    ...overrides,
  };
}

describe("results journal — 断点续跑", () => {
  it("append 后准备返回已完成结果；finalize 按顺序原子重写", () => {
    const { config } = setup();
    const first = prepareAgentResultsJournal(config, "replay");
    expect(first.fresh).toBe(true);
    expect(existsSync(agentResultsMetaPath(config))).toBe(true);

    appendAgentResult(config, result("t-1"));
    appendAgentResult(config, result("t-2", { passed: false }));
    const second = prepareAgentResultsJournal(config, "replay");
    expect(second.fresh).toBe(false);
    expect(second.results.map((item) => item.taskId)).toEqual(["t-1", "t-2"]);

    finalizeAgentResultsJournal(config, "replay", [result("t-2", { passed: false }), result("t-1")]);
    const lines = readFileSync(agentResultsJournalPath(config), "utf8").trim().split("\n");
    expect(lines.map((line) => JSON.parse(line).taskId)).toEqual(["t-2", "t-1"]);
  });

  it("run/timeout 基础设施失败不参与复用；损坏行被剔除", () => {
    const { config } = setup();
    prepareAgentResultsJournal(config, "replay");
    appendAgentResult(config, result("ok"));
    appendAgentResult(config, result("boom", { passed: false, failureCategory: "timeout" }));
    appendFileSync(agentResultsJournalPath(config), "not-json\n", "utf8");

    const state = prepareAgentResultsJournal(config, "replay");
    expect(state.results.map((item) => item.taskId)).toEqual(["ok"]);
    expect(state.retriedFatal).toBe(1);
    expect(state.corruptLines).toBe(1);
    const lines = readFileSync(agentResultsJournalPath(config), "utf8").trim().split("\n");
    expect(lines).toHaveLength(1);
  });

  it("配置指纹变化归档旧结果；force 同样归档", () => {
    const { config } = setup();
    prepareAgentResultsJournal(config, "replay");
    appendAgentResult(config, result("old"));

    const changed = normalizeAgentEvalConfig(
      {
        version: 1,
        dataset: { path: "./tasks.jsonl", replayDir: "./replay" },
        agent: { name: "main", model: "different" },
      },
      { configPath: join(config.configDir, "agent-eval.config.yaml") },
    );
    const state = prepareAgentResultsJournal(changed, "replay");
    expect(state.fresh).toBe(true);
    expect(state.archivedPath).not.toBeNull();
    expect(existsSync(state.archivedPath as string)).toBe(true);

    appendAgentResult(changed, result("forced-old"));
    const forced = prepareAgentResultsJournal(changed, "replay", { force: true });
    expect(forced.fresh).toBe(true);
    expect(forced.archivedPath).not.toBeNull();
  });

  it("fingerprint 对 live/replay 不同且对关键配置敏感", () => {
    const { config } = setup();
    const replay = buildAgentResultsFingerprint(config, "replay").fingerprint;
    const live = buildAgentResultsFingerprint(config, "live").fingerprint;
    expect(replay).not.toBe(live);
    const changed = normalizeAgentEvalConfig(
      {
        version: 1,
        dataset: { path: "./tasks.jsonl", replayDir: "./replay" },
        judge: { enabled: true, model: "m", baseUrl: "http://127.0.0.1:11434/v1", apiKey: "k" },
      },
      { configPath: join(config.configDir, "agent-eval.config.yaml") },
    );
    expect(buildAgentResultsFingerprint(changed, "replay").fingerprint).not.toBe(replay);
  });
});
