import { describe, expect, it } from "vitest";
import { MemoryChatSessionRepository } from "../../src/repository/memory/chat-store.js";
import { createSummaryCheckpointsTool } from "../../src/tools/memory/summary-checkpoints.js";
import { ResultCollector } from "../../src/context/types.js";
import { buildConversationSection, summaryBudgetFor } from "../../src/context/conversation.js";
import { MemoryAgentContextStore } from "../../src/repository/memory/agent-context.js";
import { buildAgentContextSections } from "../../src/agent/context-sections.js";
import { createReactAgent } from "../../src/agent/react.js";
import { MockLanguageModelV2 } from "ai/test";
import { simulateReadableStream, type LanguageModelV2StreamPart } from "ai";

describe("conversation summary checkpoints", () => {
  it("allocates more summary budget for a larger model window and less for a busy prompt", () => {
    expect(summaryBudgetFor(8192, 0.2, 4096, 1000)).toBe(1638);
    expect(summaryBudgetFor(32000, 0.2, 4096, 1000)).toBe(6400);
    expect(summaryBudgetFor(8192, 0.2, 4096, 4000)).toBe(96);
    expect(summaryBudgetFor(8192, 0.2, 4096, 9000)).toBe(0);
  });
  it("keeps committed snapshots, rejects stale writes and hides old branches after clear", async () => {
    const sessions = new MemoryChatSessionRepository();
    await sessions.getOrCreate("s1", "u1");
    expect(await sessions.saveSummaryIfVersion("s1", { summary: "选题 A", summarizedCount: 4, updatedAt: 1 }, 0, 0)).toBe(true);
    expect(await sessions.saveSummaryIfVersion("s1", { summary: "选题 A，实验 B", summarizedCount: 8, updatedAt: 2 }, 0, 4)).toBe(true);
    expect(await sessions.saveSummaryIfVersion("s1", { summary: "过期", summarizedCount: 8, updatedAt: 3 }, 0, 4)).toBe(false);
    const rows = await sessions.listSummaryCheckpoints("s1", 10);
    expect(rows.map((row) => row.summary)).toEqual(["选题 A，实验 B", "选题 A"]);
    expect((await sessions.listSummaryCheckpoints("s1", 10, rows[0].id))[0].id).toBe(rows[1].id);
    await sessions.bumpHistoryVersion("s1");
    await sessions.clearSummary("s1");
    expect(await sessions.listSummaryCheckpoints("s1", 10, rows[0].id)).toEqual([]);
    expect(await sessions.listSummaryCheckpoints("s1", 10)).toEqual([]);
  });

  it("limits recalled text to the remaining per-turn allowance and checks ownership", async () => {
    const sessions = new MemoryChatSessionRepository();
    await sessions.getOrCreate("s1", "u1");
    await sessions.saveSummaryIfVersion("s1", { summary: "甲".repeat(300) + "研究结论" + "乙".repeat(300), summarizedCount: 4, updatedAt: 1 }, 0, 0);
    const tool = createSummaryCheckpointsTool(sessions);
    const ctx = { uid: "u1", chatSessionId: "s1", scope: {}, collector: new ResultCollector(), summaryCheckpointBudget: { remaining: 512 } };
    const output = await tool.execute({ query: "研究结论" }, ctx);
    expect(typeof output).toBe("string");
    expect(output).toContain("研究结论");
    expect(Buffer.byteLength(output as string, "utf8")).toBeLessThanOrEqual(512);
    expect(ctx.summaryCheckpointBudget.remaining).toBeLessThan(512);
    const foreign = await tool.execute({}, { ...ctx, uid: "u2", summaryCheckpointBudget: { remaining: 512 } });
    expect(foreign).not.toContain("研究结论");
    const id = (await sessions.listSummaryCheckpoints("s1", 1))[0].id;
    const firstChunk = await tool.execute({ checkpointId: id, offset: 0 }, { ...ctx, summaryCheckpointBudget: { remaining: 400 } });
    expect(firstChunk).toContain("后续 offset=");
    expect(Buffer.byteLength(firstChunk as string, "utf8")).toBeLessThanOrEqual(400);
    const next = Number(/后续 offset=(\d+)/.exec(firstChunk as string)?.[1]);
    expect(next).toBeGreaterThan(0);
    const nextChunk = await tool.execute({ checkpointId: id, offset: next }, { ...ctx, summaryCheckpointBudget: { remaining: 400 } });
    expect(nextChunk).not.toEqual(firstChunk);
  });

  it("finds an older checkpoint from partial Chinese keywords while keeping chronological pagination", async () => {
    const sessions = new MemoryChatSessionRepository();
    await sessions.getOrCreate("s1", "u1");
    await sessions.saveSummaryIfVersion("s1", { summary: "研究数据来自公开数据集", summarizedCount: 4, updatedAt: 1 }, 0, 0);
    await sessions.saveSummaryIfVersion("s1", { summary: "本轮讨论界面布局", summarizedCount: 8, updatedAt: 2 }, 0, 4);
    const tool = createSummaryCheckpointsTool(sessions);
    const output = await tool.execute({ query: "实验 数据方案" }, { uid: "u1", chatSessionId: "s1", scope: {}, collector: new ResultCollector(), summaryCheckpointBudget: { remaining: 1000 } });
    expect(output).toContain("研究数据来自公开数据集");
    expect(output).not.toContain("界面布局");
  });

  it("clips the overall summary to a supplied token estimate without changing stored data", async () => {
    const sessions = new MemoryChatSessionRepository();
    await sessions.saveSummary("s1", { summary: "重要信息".repeat(1000), summarizedCount: 4, updatedAt: 1 });
    const result = await buildConversationSection((id) => sessions.getSummary(id), "s1", 512);
    expect(result).toContain("摘要按本轮预算截断");
    expect((await sessions.getSummary("s1"))?.summary.length).toBe(4000);
  });

  it("isolates sub-agent checkpoints by agent and invalidates them on clear", async () => {
    const sessions = new MemoryChatSessionRepository();
    await sessions.getOrCreate("s1", "u1");
    const agents = new MemoryAgentContextStore();
    for (const name of ["note", "code"]) {
      await agents.append("s1", name, { role: "user", content: "任务", createdAt: 1 }, { historyVersion: 0 });
      expect(await agents.commitCompression("s1", name, { expectedCursor: 0, expectedHistoryVersion: 0, summary: { summary: `${name}私有摘要`, summarizedCount: 1, summarizedSeq: 1, updatedAt: 1 } })).toBe(true);
    }
    const tool = createSummaryCheckpointsTool(sessions, agents);
    const base = { uid: "u1", chatSessionId: "s1", scope: {}, collector: new ResultCollector(), summaryCheckpointBudget: { remaining: 1000 } };
    const output = await tool.execute({}, { ...base, agentName: "note" });
    expect(output).toContain("note私有摘要");
    expect(output).not.toContain("code私有摘要");
    await agents.clear("s1", "note");
    expect(await agents.listSummaryCheckpoints("s1", "note", 10)).toEqual([]);
    expect(await agents.listSummaryCheckpoints("s1", "code", 10)).toHaveLength(1);
  });

  it("bounds the sub-agent private and shared summaries together", () => {
    const own = { summary: "自".repeat(3000), summarizedCount: 1, updatedAt: 1 };
    const shared = { summary: "共".repeat(3000), summarizedCount: 1, updatedAt: 1 };
    const section = buildAgentContextSections(own, shared, 600);
    expect(Buffer.byteLength(section, "utf8")).toBeLessThanOrEqual(600);
    expect(section).toContain("摘要按本轮预算截断");
    expect(section).toContain("共享摘要已截断");
    expect(own.summary.length).toBe(3000);
  });

  it("uses the selected model window when injecting a sub-agent summary", async () => {
    const promptSizes: number[] = [];
    for (const window of [8192, 32000]) {
      const agents = new MemoryAgentContextStore();
      await agents.saveSummary("s1", "note", { summary: "X".repeat(10000), summarizedCount: 1, updatedAt: 1 });
      const model = new MockLanguageModelV2({
        doStream: async () => ({ stream: simulateReadableStream({ chunks: [
          { type: "stream-start", warnings: [] },
          { type: "text-start", id: "text" },
          { type: "text-delta", id: "text", delta: "完成" },
          { type: "text-end", id: "text" },
          { type: "finish", finishReason: "stop", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
        ] as LanguageModelV2StreamPart[] }) }),
      });
      const agent = createReactAgent({ name: "note", description: "test", purpose: "note", toolNames: [],
        runtime: { buildSdkTools: () => ({}) } as never, model, buildSystemPrompt: async () => "system",
        context: { port: agents, contextWindowTokens: () => window } });
      for await (const _ of agent.run({ query: "当前任务", chatSessionId: "s1", scope: {}, history: [] })) { /* consume */ }
      promptSizes.push(JSON.stringify(model.doStreamCalls[0].prompt).length);
    }
    expect(promptSizes[1]).toBeGreaterThan(promptSizes[0] + 1000);
  });
});
