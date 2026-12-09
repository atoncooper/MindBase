import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { simulateReadableStream, type LanguageModelV2StreamPart } from "ai";
import { MockLanguageModelV2 } from "ai/test";
import { z } from "zod";
import {
  createReactAgent,
  isContextLengthError,
  isProviderConnectionError,
  type ReactAgentOptions,
  type RetryVerdict,
} from "../../src/agent/react.js";
import { defineTool } from "../../src/tools/base.js";
import type { AgentRuntime } from "../../src/agent/runtime.js";
import type { AgentInvokeInput } from "../../src/agent/types.js";
import type { SseFrame } from "../../src/transport/sse.js";
import { config } from "../../src/config/index.js";
import { AgentHarness } from "../../src/harness/app.js";

/**
 * Provider-disconnect recovery (A):
 *  - network/connectivity/rate-limit/5xx failures retry with bounded exponential
 *    backoff (agent.providerRetry, 16 attempts by default);
 *  - completed ReAct steps are checkpointed and replayed as history, so a retried
 *    attempt resumes instead of re-executing finished tool steps;
 *  - each retry emits a `retry` SSE frame and replays the committed text prefix
 *    after a `reset` (client-visible answer stays continuous);
 *  - the optional LLM judge can abort early; judge failure defaults to continue;
 *  - abort signal stops the turn immediately (including mid-backoff);
 *  - context-length / auth failures keep their existing (non-retry) behaviour.
 */

const metadata = { id: "r1", modelId: "mock", timestamp: new Date() };

/** stream-start + response-metadata preamble shared by every mocked step. */
function parts(...rest: LanguageModelV2StreamPart[]): LanguageModelV2StreamPart[] {
  return [
    { type: "stream-start", warnings: [] },
    { type: "response-metadata", ...metadata },
    ...rest,
  ];
}

function textStep(text: string, finishReason: "stop" | "tool-calls" = "stop"): LanguageModelV2StreamPart[] {
  return parts(
    { type: "text-start", id: "t0" },
    { type: "text-delta", id: "t0", delta: text },
    { type: "text-end", id: "t0" },
    { type: "finish", finishReason, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
  );
}

function textAndToolCallStep(text: string, toolCallId = "call-1"): LanguageModelV2StreamPart[] {
  return parts(
    { type: "text-start", id: "t0" },
    { type: "text-delta", id: "t0", delta: text },
    { type: "text-end", id: "t0" },
    { type: "tool-call", toolCallId, toolName: "echo_tool", input: JSON.stringify({ query: "x" }) },
    { type: "finish", finishReason: "tool-calls", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
  );
}

function errorStep(message: string): LanguageModelV2StreamPart[] {
  return parts({ type: "error", error: new Error(message) });
}

/** Model whose doStream returns the given steps in order (the last one repeats). */
function mockModel(steps: Array<() => LanguageModelV2StreamPart[]>): MockLanguageModelV2 {
  let call = 0;
  return new MockLanguageModelV2({
    doStream: async () => {
      const index = Math.min(call, steps.length - 1);
      call += 1;
      return { stream: simulateReadableStream({ initialDelayInMs: 1, chunks: steps[index]() }) };
    },
  });
}

let toolRuns = 0;
const echoTool = defineTool({
  name: "echo_tool",
  description: "echo",
  inputSchema: z.object({ query: z.string() }),
  execute: async () => {
    toolRuns += 1;
    return "回声";
  },
});

function makeAgent(model: MockLanguageModelV2, extra: Partial<ReactAgentOptions> = {}) {
  const runtime = { buildSdkTools: () => ({ echo_tool: echoTool }) } as unknown as AgentRuntime;
  return createReactAgent({
    name: "main",
    description: "main",
    runtime,
    toolNames: ["echo_tool"],
    purpose: "chat",
    buildSystemPrompt: async () => "sys",
    model,
    ...extra,
  });
}

async function collect(stream: AsyncIterable<SseFrame>): Promise<SseFrame[]> {
  const frames: SseFrame[] = [];
  for await (const frame of stream) frames.push(frame);
  return frames;
}

const baseInput = (over: Partial<AgentInvokeInput> = {}): AgentInvokeInput => ({
  query: "问",
  scope: {},
  history: [],
  ...over,
});

/** Replay chunk/reset semantics like the chat service: reset clears visible text. */
function visibleText(frames: SseFrame[]): string {
  let text = "";
  for (const frame of frames) {
    if (frame.type === "chunk") text += frame.content;
    else if (frame.type === "reset") text = "";
  }
  return text;
}

const continueJudge = async (): Promise<RetryVerdict> => "continue";

const savedProviderRetry = { ...config.agent.providerRetry };

beforeEach(() => {
  toolRuns = 0;
  config.agent.providerRetry = { maxAttempts: 16, baseDelayMs: 1, maxDelayMs: 1, judge: true };
});

afterEach(() => {
  config.agent.providerRetry = { ...savedProviderRetry };
});

describe("provider retry config", () => {
  it("default.yaml carries 16 attempts / 1s-10min backoff / judge and a 70min turn timeout", () => {
    expect(savedProviderRetry).toEqual({ maxAttempts: 16, baseDelayMs: 1000, maxDelayMs: 600000, judge: true });
    expect(config.agent.turnTimeoutMs).toBe(4_200_000);
  });
});

describe("isProviderConnectionError", () => {
  it("retryable: connectivity / timeout / rate limit / 5xx", () => {
    for (const msg of [
      "Cannot connect to API: ECONNREFUSED 127.0.0.1:18080",
      "Request timed out after 30000 ms",
      "AI_RetryError: Failed after 3 attempts. Last error: fetch failed",
      "socket hang up",
      "read ECONNRESET",
      "network error",
      "status code: 429 rate limit exceeded",
      "status code: 502 bad gateway",
    ]) {
      expect(isProviderConnectionError(msg), msg).toBe(true);
    }
  });

  it("fatal: auth / bad request / context length are never connection retries", () => {
    for (const msg of [
      "status code: 401 unauthorized",
      "invalid api key provided",
      "status code: 400 invalid request payload",
      "status code: 404 not found",
      "prompt is too long: context length exceeded",
      "",
    ]) {
      expect(isProviderConnectionError(msg), msg).toBe(false);
    }
    // context-length keeps its dedicated classification
    expect(isContextLengthError("prompt is too long: context length exceeded")).toBe(true);
  });
});

describe("provider retry loop", () => {
  it("retries a connection failure once and emits a retry frame (attempt/maxAttempts/delayMs/message)", async () => {
    const model = mockModel([
      () => errorStep("fetch failed"),
      () => textStep("最终回答"),
    ]);
    const agent = makeAgent(model, { retryJudge: continueJudge });
    const frames = await collect(agent.run(baseInput()));

    expect(model.doStreamCalls.length).toBe(2);
    const retry = frames.find((f) => f.type === "retry");
    expect(retry).toBeDefined();
    if (retry?.type === "retry") {
      expect(retry.attempt).toBe(2);
      expect(retry.maxAttempts).toBe(16);
      expect(retry.delayMs).toBe(1);
      expect(typeof retry.message).toBe("string");
      expect(retry.message).toContain("第 2/16 次");
    }
    expect(frames.some((f) => f.type === "error")).toBe(false);
    expect(visibleText(frames)).toBe("最终回答");
    expect(frames[frames.length - 1].type).toBe("done");
  });

  it("resumes from the checkpoint: completed tool steps are not re-executed", async () => {
    const model = mockModel([
      () => textAndToolCallStep("先检索"),
      () => errorStep("ECONNRESET"),
      () => textStep("继续回答完成"),
    ]);
    const agent = makeAgent(model, { retryJudge: continueJudge });
    const frames = await collect(agent.run(baseInput()));

    // step 1 (tool) committed, step 2 connection error, retry resumes at step 3
    expect(model.doStreamCalls.length).toBe(3);
    expect(toolRuns).toBe(1); // the completed step was replayed, not re-executed

    const retryIndex = frames.findIndex((f) => f.type === "retry");
    const resetIndex = frames.findIndex((f) => f.type === "reset");
    expect(retryIndex).toBeGreaterThanOrEqual(0);
    expect(resetIndex).toBeGreaterThan(retryIndex);
    // committed text is replayed right after the reset
    expect(frames[resetIndex + 1]).toEqual({ type: "chunk", content: "先检索" });

    // client-visible answer stays continuous across the reconnect
    expect(visibleText(frames)).toBe("先检索继续回答完成");
    expect(frames.some((f) => f.type === "error")).toBe(false);

    // the resumed attempt receives the checkpoint messages (assistant tool call + tool result)
    const resumedPrompt = JSON.stringify(model.doStreamCalls[2].prompt);
    expect(resumedPrompt).toContain("echo_tool");
    expect(resumedPrompt).toContain("回声");
    expect(resumedPrompt).toContain("先检索");
    const resumedMessages = model.doStreamCalls[2].prompt as Array<{ role: string }>;
    expect(resumedMessages[resumedMessages.length - 1].role).toBe("tool");
  });

  it("keeps the committed prefix when a checkpointed attempt hits a context-length error", async () => {
    // Context-length retries resume from the checkpoint too: the prefix produced
    // by completed steps is replayed, not lost, and the tool is not re-executed.
    const model = mockModel([
      () => textAndToolCallStep("查询结果"),
      () => errorStep("This model's maximum context length is exceeded"),
      () => textStep("补充完成"),
    ]);
    const agent = makeAgent(model);
    const frames = await collect(
      agent.run(
        baseInput({
          history: [
            { role: "user", content: "旧问题" },
            { role: "assistant", content: "旧回答" },
          ],
        }),
      ),
    );

    expect(model.doStreamCalls.length).toBe(3);
    expect(toolRuns).toBe(1);
    expect(visibleText(frames)).toBe("查询结果补充完成");
    expect(frames.some((f) => f.type === "error")).toBe(false);
  });

  it("fails with an explicit terminal error after exhausting maxAttempts", async () => {
    config.agent.providerRetry = { maxAttempts: 4, baseDelayMs: 1, maxDelayMs: 1, judge: true };
    const model = mockModel([() => errorStep("fetch failed")]);
    const agent = makeAgent(model, { retryJudge: continueJudge });
    const frames = await collect(agent.run(baseInput()));

    expect(model.doStreamCalls.length).toBe(4);
    const retries = frames.filter((f) => f.type === "retry");
    expect(retries.length).toBe(3);
    const error = frames.find((f) => f.type === "error");
    expect(error).toBeDefined();
    if (error?.type === "error") {
      expect(error.message).toContain("连续 4 次连接失败，已终止");
    }
    expect(frames[frames.length - 1].type).toBe("done");
  });

  it("judge abort terminates the turn with a clear error and no extra attempt", async () => {
    const model = mockModel([() => errorStep("fetch failed")]);
    const judge = async (): Promise<RetryVerdict> => "abort";
    const agent = makeAgent(model, { retryJudge: judge });
    const frames = await collect(agent.run(baseInput()));

    expect(model.doStreamCalls.length).toBe(1);
    expect(frames.some((f) => f.type === "retry")).toBe(false);
    const error = frames.find((f) => f.type === "error");
    if (error?.type === "error") expect(error.message).toContain("重试判断器建议终止");
  });

  it("judge failure defaults to continue (the probe is never a gate)", async () => {
    const model = mockModel([
      () => errorStep("fetch failed"),
      () => textStep("判断器挂了也能继续"),
    ]);
    const judge = async (): Promise<RetryVerdict> => {
      throw new Error("judge gateway down");
    };
    const agent = makeAgent(model, { retryJudge: judge });
    const frames = await collect(agent.run(baseInput()));

    expect(model.doStreamCalls.length).toBe(2);
    expect(visibleText(frames)).toBe("判断器挂了也能继续");
    expect(frames.some((f) => f.type === "error")).toBe(false);
  });

  it("does not retry fatal auth errors", async () => {
    const model = mockModel([() => errorStep("status code: 401 unauthorized")]);
    const agent = makeAgent(model, { retryJudge: continueJudge });
    const frames = await collect(agent.run(baseInput()));

    expect(model.doStreamCalls.length).toBe(1);
    expect(frames.some((f) => f.type === "retry")).toBe(false);
    const error = frames.find((f) => f.type === "error");
    if (error?.type === "error") expect(error.message).toContain("401");
  });

  it("aborts immediately during the backoff when the turn signal fires", async () => {
    config.agent.providerRetry = { maxAttempts: 16, baseDelayMs: 5000, maxDelayMs: 6000, judge: false };
    const model = mockModel([() => errorStep("fetch failed")]);
    const agent = makeAgent(model);
    const controller = new AbortController();
    const frames: SseFrame[] = [];
    const startedAt = Date.now();
    for await (const frame of agent.run(baseInput({ signal: controller.signal }))) {
      frames.push(frame);
      if (frame.type === "retry") controller.abort();
    }
    expect(Date.now() - startedAt).toBeLessThan(1500);
    expect(frames.some((f) => f.type === "error")).toBe(false);
    expect(frames[frames.length - 1].type).toBe("done");
  });
});

describe("step-boundary checkpoint hook", () => {
  it("emits one cumulative checkpoint per completed step", async () => {
    const model = mockModel([
      () => textAndToolCallStep("先检索"),
      () => textStep("再回答"),
    ]);
    const agent = makeAgent(model);
    const checkpoints: Array<{ messages: unknown[]; stepIndex: number; savedAt: number }> = [];
    const frames = await collect(
      agent.run(
        baseInput({
          onCheckpoint: (checkpoint) => {
            checkpoints.push(checkpoint);
          },
        }),
      ),
    );

    expect(checkpoints.length).toBe(2);
    expect(checkpoints[0].stepIndex).toBe(1);
    expect(checkpoints[1].stepIndex).toBe(2);
    expect(typeof checkpoints[0].savedAt).toBe("number");
    expect(checkpoints[1].messages.length).toBeGreaterThan(checkpoints[0].messages.length);
    const serialized = JSON.stringify(checkpoints[1].messages);
    expect(serialized).toContain("echo_tool");
    expect(serialized).toContain("回声");
    expect(visibleText(frames)).toBe("先检索再回答");
  });

  it("swallows callback exceptions (persistence failure never breaks generation)", async () => {
    const model = mockModel([
      () => textAndToolCallStep("A"),
      () => textStep("B"),
    ]);
    const agent = makeAgent(model);
    const frames = await collect(
      agent.run(
        baseInput({
          onCheckpoint: () => {
            throw new Error("checkpoint store down");
          },
        }),
      ),
    );
    expect(visibleText(frames)).toBe("AB");
    expect(frames.some((f) => f.type === "error")).toBe(false);
    expect(frames[frames.length - 1].type).toBe("done");
  });
});

describe("harness checkpoint forwarding", () => {
  it("passes onCheckpoint through dispatchStream to the agent loop", async () => {
    const model = mockModel([() => textStep("ok")]);
    const agent = makeAgent(model);
    let forwarded: AgentInvokeInput | undefined;
    const lifecycle = {
      stream: (_name: string, _sessionId: string, input: AgentInvokeInput) => {
        forwarded = input;
        return agent.run(input);
      },
    };
    const harness = new AgentHarness(
      {} as never,
      {} as never,
      { route: async () => "main" } as never,
      lifecycle as never,
    );
    const checkpoints: Array<{ messages: unknown[]; stepIndex: number; savedAt: number }> = [];
    const frames = await collect(
      harness.dispatchStream({
        sessionId: "s1",
        query: "问",
        scope: {},
        history: [],
        onCheckpoint: (checkpoint) => checkpoints.push(checkpoint),
      }),
    );

    expect(frames[0]).toEqual({ type: "route", agent: "main" });
    expect(forwarded?.onCheckpoint).toBeDefined();
    expect(checkpoints.length).toBe(1);
    expect(checkpoints[0].stepIndex).toBe(1);
  });
});
