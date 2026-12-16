import { describe, it, expect, vi } from "vitest";
import { MemoryChatSessionRepository, MemoryMessageRepository } from "../../src/repository/memory/chat-store.js";
import { MemoryAgentContextStore } from "../../src/repository/memory/agent-context.js";
import { MemorySessionSummaryStore } from "../../src/repository/memory/session-summaries.js";
import { MemoryChatSessionRepository as Sessions } from "../../src/repository/memory/chat-store.js";
import { DerivedContextService } from "../../src/services/derived-context.js";
import { ContextCompressionService } from "../../src/services/context-compression.js";
import { ChatSessionsService } from "../../src/services/chat-sessions.js";
import { SessionSummaryService } from "../../src/services/session-summary.js";
import { ChatService } from "../../src/services/chat.js";
import { PromptRegistry } from "../../src/agent/prompts/loader.js";
import type { AgentHarness } from "../../src/harness/app.js";
import type { SseFrame } from "../../src/transport/sse.js";

async function seedTurns(messages: MemoryMessageRepository, sessionId: string, n: number) {
  const out: Array<{ userMsgId: string; assistantMsgId: string }> = [];
  for (let i = 0; i < n; i += 1) {
    const { userMsg, assistantMsg } = await messages.beginTurn(sessionId, `问 ${i}`);
    await messages.appendChunk(assistantMsg.id, `答 ${i}`);
    await messages.finalizeTurn(assistantMsg.id, { status: "done" });
    out.push({ userMsgId: userMsg.id, assistantMsgId: assistantMsg.id });
  }
  return out;
}

function makeWorld() {
  const sessions = new MemoryChatSessionRepository();
  const messages = new MemoryMessageRepository();
  const agentContext = new MemoryAgentContextStore();
  const summaries = new MemorySessionSummaryStore();
  const derived = new DerivedContextService(sessions, agentContext, summaries);
  const svc = new ChatSessionsService(sessions, messages, { history: derived });
  return { sessions, messages, agentContext, summaries, derived, svc };
}

describe("history invalidation of derived state", () => {
  it("clearHistory clears rolling summary, agent contexts, and stored session summaries", async () => {
    const { sessions, messages, agentContext, summaries, svc } = makeWorld();
    await sessions.getOrCreate("s1", "7");
    await seedTurns(messages, "s1", 3);
    await sessions.saveSummary("s1", { summary: "旧摘要", summarizedCount: 2, updatedAt: 1 });
    await agentContext.append("s1", "note", { role: "user", content: "旧子任务", createdAt: 1 });
    await summaries.insert({
      chatSessionId: "s1",
      uid: "7",
      content: "旧手动摘要",
      messageCount: 6,
      firstMessageAt: 1,
      lastMessageAt: 2,
    });
    const before = await sessions.getHistoryVersion("s1");

    await svc.clearHistory("7", "s1");

    expect(await messages.countBySession("s1")).toBe(0);
    expect(await sessions.getSummary("s1")).toBeUndefined();
    expect(await agentContext.countEntries("s1", "note")).toBe(0);
    expect(await summaries.latest("s1", "7")).toBeUndefined();
    expect(await sessions.getHistoryVersion("s1")).toBeGreaterThan(before);
  });

  it("truncateFrom, deleteRange, and delete also invalidate derived state", async () => {
    const { sessions, messages, agentContext, summaries, svc } = makeWorld();
    await sessions.getOrCreate("s1", "7");
    const turns = await seedTurns(messages, "s1", 3);
    await sessions.saveSummary("s1", { summary: "旧摘要", summarizedCount: 2, updatedAt: 1 });
    await agentContext.append("s1", "note", { role: "user", content: "task", createdAt: 1 });
    await summaries.insert({ chatSessionId: "s1", uid: "7", content: "S", messageCount: 1, firstMessageAt: 1, lastMessageAt: 1 });

    const deleted = await svc.deleteRange("7", "s1", turns[1].userMsgId, turns[2].userMsgId);
    expect(deleted.deleted).toBe(2);
    expect(await sessions.getSummary("s1")).toBeUndefined();
    expect(await agentContext.countEntries("s1", "note")).toBe(0);
    expect(await summaries.latest("s1", "7")).toBeUndefined();

    // Re-seed derived state and check truncate + delete paths as well.
    await sessions.saveSummary("s1", { summary: "S2", summarizedCount: 1, updatedAt: 2 });
    await agentContext.append("s1", "note", { role: "user", content: "task2", createdAt: 2 });
    await summaries.insert({ chatSessionId: "s1", uid: "7", content: "S2", messageCount: 1, firstMessageAt: 1, lastMessageAt: 1 });
    await svc.truncateFrom("7", "s1", turns[0].userMsgId);
    expect(await sessions.getSummary("s1")).toBeUndefined();
    expect(await agentContext.countEntries("s1", "note")).toBe(0);
    expect(await summaries.latest("s1", "7")).toBeUndefined();

    await sessions.saveSummary("s1", { summary: "S3", summarizedCount: 1, updatedAt: 3 });
    await agentContext.append("s1", "note", { role: "user", content: "task3", createdAt: 3 });
    await summaries.insert({ chatSessionId: "s1", uid: "7", content: "S3", messageCount: 1, firstMessageAt: 1, lastMessageAt: 1 });
    await svc.delete("7", "s1");
    expect(await agentContext.countEntries("s1", "note")).toBe(0);
    expect(await summaries.latest("s1", "7")).toBeUndefined();
    expect(await sessions.get("s1", "7")).toBeUndefined();
  });

  it("discards a background compression result that finishes after clearHistory", async () => {
    const { sessions, messages, agentContext, summaries, svc } = makeWorld();
    await sessions.getOrCreate("s1", "7");
    await seedTurns(messages, "s1", 5); // 10 done messages, above the compression threshold
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const summarize = vi.fn().mockImplementation(() => gate.then(() => "过时摘要"));
    const compression = new ContextCompressionService(sessions, messages, PromptRegistry.load(), summarize);

    const pending = compression.maybeCompress("s1");
    await vi.waitFor(() => expect(summarize).toHaveBeenCalledTimes(1));
    await svc.clearHistory("7", "s1");
    release();
    expect(await pending).toBeNull();
    expect(await sessions.getSummary("s1")).toBeUndefined();
    expect(await agentContext.countEntries("s1", "note")).toBe(0);
    expect(await summaries.latest("s1", "7")).toBeUndefined();

    // A later compression after new history starts from scratch and succeeds.
    await seedTurns(messages, "s1", 5);
    summarize.mockResolvedValueOnce("新摘要");
    const saved = await compression.maybeCompress("s1");
    expect(saved?.summary).toBe("新摘要");
    expect((await sessions.getSummary("s1"))?.summary).toBe("新摘要");
  });

  it("a cleared session no longer feeds old messages into the next turn", async () => {
    const { sessions, messages, svc } = makeWorld();
    await sessions.getOrCreate("s1", "7");
    await seedTurns(messages, "s1", 3);
    await svc.clearHistory("7", "s1");
    const captured: Array<Record<string, unknown>> = [];
    const harness = {
      dispatchStream: async function* (input: Record<string, unknown>) {
        captured.push(input);
        yield { type: "route", agent: "main" } as SseFrame;
        yield { type: "done" } as SseFrame;
      },
    } as unknown as AgentHarness;
    const chat = new ChatService(harness, sessions, messages);
    for await (const _ of chat.askStream({ query: "新话题", uid: "7", sessionId: "s1" })) void _;
    expect(captured).toHaveLength(1);
    expect(captured[0].history).toEqual([]);
  });

  it("does not persist a user-triggered session summary generated across a clear", async () => {
    const { sessions, messages, summaries, svc } = makeWorld();
    await sessions.getOrCreate("s1", "7");
    await seedTurns(messages, "s1", 2);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started!: () => void;
    const streamStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const summarySvc = new SessionSummaryService(
      sessions,
      messages,
      summaries,
      PromptRegistry.load(),
      () =>
        (async function* () {
          started();
          await gate;
          yield "过时的手动摘要";
        })(),
    );
    const prepared = await summarySvc.prepare("7", "s1");
    const frames: Array<Record<string, unknown>> = [];
    const pending = (async () => {
      for await (const frame of summarySvc.streamFrames("7", "s1", prepared)) {
        frames.push(frame as unknown as Record<string, unknown>);
      }
    })();
    await streamStarted;
    await svc.clearHistory("7", "s1");
    release();
    await pending;
    const doneFrame = frames.find((f) => f.type === "done");
    expect(doneFrame).toMatchObject({ type: "done", summary_id: null });
    expect(await summaries.latest("s1", "7")).toBeUndefined();
  });
});
