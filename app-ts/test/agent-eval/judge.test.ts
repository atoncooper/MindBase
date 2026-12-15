import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeAgentEvalConfig } from "./src/config.js";
import type { AgentEvalTask } from "./src/dataset.js";
import { AgentEvalJudge, AgentEvalJudgeError } from "./src/judge.js";
import type { AgentRunSummary } from "./src/replay.js";

/** judge 单测：注入 fetch，完全离线。 */

const tempDirs: string[] = [];
function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "agent-eval-judge-"));
  tempDirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function config(overrides: Record<string, unknown> = {}) {
  return normalizeAgentEvalConfig(
    {
      version: 1,
      dataset: { path: "tasks.jsonl", replayDir: "replay" },
      judge: { enabled: true, model: "judge-model", apiKey: "sk-test", baseUrl: "http://judge.local/v1" },
      ...overrides,
    },
    { configPath: join(tempDir(), "agent-eval.config.yaml") },
  );
}

const task: AgentEvalTask = {
  id: "main-rag-chunking",
  task: "总结云盘 RAG 文档",
  expect: { rules: ["text_non_empty"], judge: { points: ["分块策略"] } },
};

function summary(overrides: Partial<AgentRunSummary> = {}): AgentRunSummary {
  return {
    text: "分块目标是 750 字符。",
    reasoning: "",
    toolCalls: [{ tool: "vector_search", status: "done" }],
    artifactKinds: [],
    sourceCount: 2,
    interactionKinds: [],
    errors: [],
    maxStep: 1,
    hasDone: true,
    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    ...overrides,
  };
}

function fakeFetch(content: string, status = 200) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const impl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
      status,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  return { impl, calls };
}

function expectJudgeError(fn: () => Promise<unknown>, code: string): Promise<AgentEvalJudgeError> {
  return fn().then(
    () => {
      throw new Error("期望抛出 AgentEvalJudgeError，但调用成功返回了");
    },
    (err: unknown) => {
      expect(err).toBeInstanceOf(AgentEvalJudgeError);
      expect((err as AgentEvalJudgeError).code).toBe(code);
      return err as AgentEvalJudgeError;
    },
  );
}

describe("AgentEvalJudge", () => {
  it("解析 score/reason，按 OpenAI 兼容请求发送（带 Bearer 与 model）", async () => {
    const { impl, calls } = fakeFetch('{"score":4,"reason":"基本正确"}');
    const judge = new AgentEvalJudge({ config: config(), fetchImpl: impl });
    const outcome = await judge.judge(task, summary());

    expect(outcome).toEqual({ score: 4, reason: "基本正确" });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("http://judge.local/v1/chat/completions");
    const headers = calls[0]?.init?.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer sk-test");
    const body = JSON.parse(String(calls[0]?.init?.body ?? "{}"));
    expect(body.model).toBe("judge-model");
    expect(String(body.messages[0].content)).toContain("评分标准");
    expect(String(body.messages[1].content)).toContain("分块策略");
  });

  it("同一输入命中缓存（第二次不再请求）", async () => {
    const { impl, calls } = fakeFetch('{"score":3,"reason":"一般"}');
    const judge = new AgentEvalJudge({ config: config(), fetchImpl: impl });
    await judge.judge(task, summary());
    await judge.judge(task, summary());
    expect(calls).toHaveLength(1);
  });

  it("score 越界被截断到 0–5", async () => {
    const { impl } = fakeFetch('{"score":9,"reason":"x"}');
    const judge = new AgentEvalJudge({ config: config(), fetchImpl: impl });
    expect((await judge.judge(task, summary())).score).toBe(5);
  });

  it("judge 未启用 / HTTP 错误 / 响应非法 → 明确错误码", async () => {
    await expectJudgeError(
      () => new AgentEvalJudge({ config: config({ judge: { enabled: false } }), fetchImpl: fakeFetch("{}").impl }).judge(task, summary()),
      "judge_not_configured",
    );

    const httpError = (async () => new Response("boom", { status: 500 })) as typeof fetch;
    await expectJudgeError(() => new AgentEvalJudge({ config: config(), fetchImpl: httpError }).judge(task, summary()), "judge_request_failed");

    const badContent = fakeFetch("这里没有 JSON").impl;
    await expectJudgeError(() => new AgentEvalJudge({ config: config(), fetchImpl: badContent }).judge(task, summary()), "judge_response_invalid");

    const noFetch = (async () => {
      throw new Error("network down");
    }) as typeof fetch;
    await expectJudgeError(() => new AgentEvalJudge({ config: config(), fetchImpl: noFetch }).judge(task, summary()), "judge_request_failed");
  });
});
