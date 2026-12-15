import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SseFrame } from "../../src/transport/sse.js";
import { normalizeAgentEvalConfig, type LoadedAgentEvalConfig } from "./src/config.js";
import {
  AgentEvalReplayError,
  assertCaseId,
  readAgentRecording,
  recordAgentRun,
  recordingPath,
  summarizeAgentRecording,
  writeAgentRecording,
} from "./src/replay.js";

/** replay 录制 I/O + 摘要单测（离线）。 */

const tempDirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "agent-eval-replay-"));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function configWithReplayDir(replayDir = "replay"): LoadedAgentEvalConfig {
  return normalizeAgentEvalConfig(
    {
      version: 1,
      dataset: { path: "tasks.jsonl", replayDir },
    },
    { configPath: join(tempDir(), "agent-eval.config.yaml") },
  );
}

function sampleFrames(): SseFrame[] {
  return [
    { type: "turn", turn_id: "t1", session_id: "s1" },
    { type: "chunk", content: "根据云盘文档，" },
    { type: "reasoning", content: "先检索" },
    { type: "step", step: { step: 1, action: "vector_search", status: "start", query: "分块策略" } },
    { type: "step", step: { step: 1, action: "vector_search", status: "done", durationMs: 12 } },
    { type: "sources", sources: [{ title: "a" }, { title: "b" }] },
    { type: "chunk", content: "分块目标是 750 字符。" },
    { type: "artifact", artifacts: [{ kind: "file", data: {} }] },
    { type: "interact", interact: { kind: "clarify", question: "需要哪份文档？" } },
    { type: "usage", usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } },
    { type: "error", message: "示例错误" },
    { type: "done" },
  ];
}

function expectReplayError(fn: () => unknown, code: string): AgentEvalReplayError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(AgentEvalReplayError);
    expect((err as AgentEvalReplayError).code).toBe(code);
    return err as AgentEvalReplayError;
  }
  throw new Error("期望抛出 AgentEvalReplayError，但调用成功返回了");
}

// ---------------------------------------------------------------------------
// 录制 I/O
// ---------------------------------------------------------------------------

describe("录制 I/O", () => {
  it("write → read 往返一致，路径为 <replayDir>/<caseId>.jsonl", () => {
    const config = configWithReplayDir();
    const frames = sampleFrames();
    const path = writeAgentRecording(config, "main-rag-chunking", frames);

    expect(path).toBe(recordingPath(config, "main-rag-chunking"));
    expect(path.endsWith("main-rag-chunking.jsonl")).toBe(true);

    const read = readAgentRecording(config, "main-rag-chunking");
    expect(read).toEqual(frames);
  });

  it("recordAgentRun 消费异步帧流并逐帧落盘", async () => {
    const config = configWithReplayDir();
    async function* frames(): AsyncGenerator<SseFrame> {
      yield { type: "chunk", content: "第一段" };
      yield { type: "chunk", content: "第二段" };
      yield { type: "done" };
    }
    const result = await recordAgentRun(config, "note-save-structured", frames());
    expect(result.frames).toBe(3);
    expect(readFileSync(result.path, "utf8").trim().split("\n")).toHaveLength(3);
    expect(summarizeAgentRecording(readAgentRecording(config, "note-save-structured")).text).toBe("第一段第二段");
  });

  it("缺文件 → replay_not_found；损坏/未知帧 → replay_parse_failed/replay_invalid", () => {
    const config = configWithReplayDir();
    expectReplayError(() => readAgentRecording(config, "missing"), "replay_not_found");

    const parsePath = recordingPath(config, "bad-json");
    mkdirSync(join(parsePath, ".."), { recursive: true });
    writeFileSync(parsePath, "{not json}\n", "utf8");
    expectReplayError(() => readAgentRecording(config, "bad-json"), "replay_parse_failed");

    const invalidPath = recordingPath(config, "bad-type");
    mkdirSync(join(invalidPath, ".."), { recursive: true });
    writeFileSync(invalidPath, JSON.stringify({ type: "unknown-frame" }) + "\n", "utf8");
    expectReplayError(() => readAgentRecording(config, "bad-type"), "replay_invalid");
  });

  it("caseId 只允许字母/数字/._-（防路径穿越）", () => {
    expect(assertCaseId("main-rag-chunking")).toBe("main-rag-chunking");
    for (const bad of ["../escape", "a/b", "", ".hidden?", "x y"]) {
      expectReplayError(() => assertCaseId(bad), "invalid_case_id");
    }
  });

  it("replayDir 未配置 → replay_unconfigured（live 模式不写回放时允许为 null）", () => {
    const liveConfig = normalizeAgentEvalConfig(
      { version: 1, dataset: { path: "tasks.jsonl" }, run: { mode: "live" } },
      { configPath: join(tempDir(), "agent-eval.config.yaml") },
    );
    expect(liveConfig.dataset.replayDir).toBeNull();
    expectReplayError(() => writeAgentRecording(liveConfig, "main-rag-chunking", []), "replay_unconfigured");
  });
});

// ---------------------------------------------------------------------------
// 摘要
// ---------------------------------------------------------------------------

describe("summarizeAgentRecording", () => {
  it("汇总正文/工具调用/artifacts/sources/交互/错误/步数/usage/done", () => {
    const summary = summarizeAgentRecording(sampleFrames());

    expect(summary.text).toBe("根据云盘文档，分块目标是 750 字符。");
    expect(summary.reasoning).toBe("先检索");
    expect(summary.toolCalls).toEqual([
      { tool: "vector_search", status: "start", query: "分块策略" },
      { tool: "vector_search", status: "done", durationMs: 12 },
    ]);
    expect(summary.artifactKinds).toEqual(["file"]);
    expect(summary.sourceCount).toBe(2);
    expect(summary.interactionKinds).toEqual(["clarify"]);
    expect(summary.errors).toEqual(["示例错误"]);
    expect(summary.maxStep).toBe(1);
    expect(summary.hasDone).toBe(true);
    expect(summary.usage).toEqual({ inputTokens: 10, outputTokens: 5, totalTokens: 15 });
  });

  it("空录制返回空摘要", () => {
    expect(summarizeAgentRecording([])).toEqual({
      text: "",
      reasoning: "",
      toolCalls: [],
      artifactKinds: [],
      sourceCount: 0,
      interactionKinds: [],
      errors: [],
      maxStep: 0,
      hasDone: false,
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    });
  });
});
