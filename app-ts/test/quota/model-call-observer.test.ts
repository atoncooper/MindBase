import { describe, expect, it } from "vitest";
import { observeModel, setModelCallLedger } from "../../src/llm/model-call-observer.js";
import { MemoryUsageLedger } from "../../src/repository/memory/usage-ledger.js";
import { runWithRequestContext } from "../../src/context/request-context.js";

describe("model call observation", () => {
  it("records streamed usage and incomplete streams separately", async () => {
    const ledger = new MemoryUsageLedger();
    setModelCallLedger(ledger);
    let complete = true;
    const model = observeModel({
      specificationVersion: "v2" as const, provider: "test", modelId: "stream-model", supportedUrls: {},
      async doGenerate() { throw new Error("not used"); },
      async doStream() {
        return { stream: new ReadableStream({ start(controller) {
          if (complete) controller.enqueue({ type: "finish" as const, finishReason: "stop" as const,
            usage: { inputTokens: 10, outputTokens: 3, totalTokens: 13 } });
          controller.close();
        } }) };
      },
    }, "chat", "coding_plan");
    await runWithRequestContext({ requestId: "r", uid: "7", startedAt: 1 }, async () => {
      let result = await model.doStream({ prompt: [] });
      while (!(await result.stream.getReader().read()).done) break;
      complete = false;
      result = await model.doStream({ prompt: [] });
      await result.stream.getReader().read();
    });
    const calls = await ledger.listModelCalls("7", 0, Date.now() + 1000, 10);
    expect(calls.find(c => c.status === "succeeded")).toMatchObject({ source: "coding_plan", totalTokens: 13 });
    expect(calls.find(c => c.status === "incomplete")).toBeDefined();
    setModelCallLedger(undefined);
  });
  it("records separate requests, usage, context, and failures", async () => {
    const ledger = new MemoryUsageLedger();
    setModelCallLedger(ledger);
    const headers: Array<Record<string, string | undefined> | undefined> = [];
    let fail = false;
    const model = observeModel({
      specificationVersion: "v2" as const, provider: "test", modelId: "model-a", supportedUrls: {},
      async doGenerate(options: { headers?: Record<string, string | undefined> }) {
        headers.push(options.headers);
        if (fail) throw new Error("failed");
        return { content: [], finishReason: "stop" as const, usage: { inputTokens: 4, outputTokens: 2, totalTokens: 6 }, warnings: [] };
      },
      async doStream() { throw new Error("not used"); },
    }, "chat", "gateway");
    await runWithRequestContext({ requestId: "parent", uid: "7", turnId: "turn", sessionId: "session", startedAt: 1 }, async () => {
      await model.doGenerate({ prompt: [] });
      fail = true;
      await expect(model.doGenerate({ prompt: [] })).rejects.toThrow("failed");
    });
    const calls = await ledger.listModelCalls("7", 0, Date.now() + 1000, 10);
    expect(calls).toHaveLength(2);
    expect(new Set(calls.map(c => c.id)).size).toBe(2);
    expect(calls.find(c => c.status === "succeeded")).toMatchObject({ model: "model-a", turnId: "turn", sessionId: "session", inputTokens: 4, outputTokens: 2 });
    expect(calls.find(c => c.status === "failed")).toBeDefined();
    expect(new Set(headers.map(h => h?.["X-Request-Id"]))).toEqual(new Set(calls.map(c => c.id)));
    setModelCallLedger(undefined);
  });
});
