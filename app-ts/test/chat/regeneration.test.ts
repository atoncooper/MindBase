import { describe, it, expect } from "vitest";
import { MemoryChatSessionRepository, MemoryMessageRepository } from "../../src/repository/memory/chat-store.js";
import { MemoryAgentContextStore } from "../../src/repository/memory/agent-context.js";
import { MemorySessionSummaryStore } from "../../src/repository/memory/session-summaries.js";
import { DerivedContextService } from "../../src/services/derived-context.js";
import { ChatSessionsService } from "../../src/services/chat-sessions.js";
import { ChatService, resolveChatScope } from "../../src/services/chat.js";
import type { AgentHarness } from "../../src/harness/app.js";
import type { SseFrame } from "../../src/transport/sse.js";

interface SeededTurn {
  userMsgId: string;
  assistantMsgId: string;
}

async function seedTurn(
  messages: MemoryMessageRepository,
  sessionId: string,
  query: string,
  answer: string,
  sourceUuid?: string,
): Promise<SeededTurn> {
  const { userMsg, assistantMsg } = await messages.beginTurn(sessionId, query);
  await messages.appendChunk(assistantMsg.id, answer);
  await messages.finalizeTurn(assistantMsg.id, {
    status: "done",
    ...(sourceUuid ? { sources: [{ uploadUuid: sourceUuid, title: sourceUuid + ".pdf" }] } : {}),
  });
  return { userMsgId: userMsg.id, assistantMsgId: assistantMsg.id };
}

/** Harness with configurable frames; records every dispatch input. */
function scriptedHarness(frames: SseFrame[], opts: { fail?: boolean } = {}) {
  const calls: Array<Record<string, unknown>> = [];
  const harness = {
    dispatchStream: async function* (input: Record<string, unknown>) {
      calls.push(input);
      if (opts.fail) throw new Error("provider down");
      for (const frame of frames) yield frame;
    },
  } as unknown as AgentHarness;
  return { harness, calls };
}

function makeWorld(harness: AgentHarness) {
  const sessions = new MemoryChatSessionRepository();
  const messages = new MemoryMessageRepository();
  const agentContext = new MemoryAgentContextStore();
  const summaries = new MemorySessionSummaryStore();
  const derived = new DerivedContextService(sessions, agentContext, summaries);
  const chatSessions = new ChatSessionsService(sessions, messages, { history: derived });
  const chat = new ChatService(
    harness,
    sessions,
    messages,
    undefined,
    undefined,
    null,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    derived,
  );
  return { sessions, messages, agentContext, summaries, derived, chatSessions, chat };
}

describe("resolveChatScope", () => {
  const history = [
    {
      id: "a1",
      sessionId: "s",
      role: "assistant" as const,
      content: "ans",
      status: "done" as const,
      createdAt: 1,
      sources: [{ uploadUuid: "u-last" }],
    },
  ];
  it("explicit file selection wins", () => {
    expect(resolveChatScope({ uploadUuids: ["u-explicit"] }, history)).toEqual({
      scope: { uploadUuids: ["u-explicit"] },
      source: "explicit",
    });
  });
  it("explicit inherit=false searches all files instead of inheriting", () => {
    expect(resolveChatScope({ uploadUuids: [], inherit: false }, history)).toEqual({ scope: {}, source: "all" });
  });
  it("inherits files from the last answer that cited sources", () => {
    expect(resolveChatScope(undefined, history)).toEqual({
      scope: { uploadUuids: ["u-last"] },
      source: "inherited",
    });
  });
  it("falls back to all cloud files when history has no citations", () => {
    expect(resolveChatScope(undefined, [])).toEqual({ scope: {}, source: "all" });
  });
});

describe("regeneration against the pre-anchor branch", () => {
  it("uses only history before the anchor even when it is outside the recent window, and replaces on success", async () => {
    const { harness, calls } = scriptedHarness([
      { type: "route", agent: "main" },
      { type: "chunk", content: "新答案" },
      { type: "done" },
    ]);
    const { sessions, messages, agentContext, summaries, chat } = makeWorld(harness);
    await sessions.getOrCreate("s1", "7");
    const turns: SeededTurn[] = [];
    for (let i = 1; i <= 5; i += 1) {
      turns.push(await seedTurn(messages, "s1", `问题 ${i}`, `旧答案 ${i}`, `u${i}`));
    }
    const anchor = turns[2].userMsgId;
    await sessions.saveSummary("s1", { summary: "旧分支摘要", summarizedCount: 4, updatedAt: 1 });
    await agentContext.append("s1", "note", { role: "user", content: "旧分支子任务", createdAt: 1 });
    await summaries.insert({ chatSessionId: "s1", uid: "7", content: "旧手动摘要", messageCount: 6, firstMessageAt: 1, lastMessageAt: 2 });

    const frames: SseFrame[] = [];
    for await (const frame of chat.askStream({
      query: "重写问题 3",
      uid: "7",
      sessionId: "s1",
      regenerateFromMsgId: anchor,
      historyLimit: 2,
    })) {
      frames.push(frame);
    }

    expect(calls).toHaveLength(1);
    const input = calls[0];
    // Only the two messages immediately before the anchor (turn 2) are in context.
    const history = input.history as Array<{ content: string }>;
    expect(history.map((m) => m.content)).toEqual(["问题 2", "旧答案 2"]);
    expect(history.some((m) => m.content.includes("旧答案 3") || m.content.includes("重写问题 3"))).toBe(false);
    // Derived context is suppressed and scope is inherited from the pre-anchor branch.
    expect(input.suppressDerivedContext).toBe(true);
    expect(input.scope).toEqual({ uploadUuids: ["u2"] });
    expect(frames).toContainEqual({
      type: "scope",
      scope: { uploadUuids: ["u2"], source: "inherited" },
    });

    // Success replaces the anchor turn and everything after it with the new turn.
    const after = await messages.listBySession("s1");
    expect(after.map((m) => m.content)).toEqual([
      "问题 1",
      "旧答案 1",
      "问题 2",
      "旧答案 2",
      "重写问题 3",
      "新答案",
    ]);
    // Derived state from the replaced branch is invalidated.
    expect(await sessions.getSummary("s1")).toBeUndefined();
    expect(await agentContext.countEntries("s1", "note")).toBe(0);
    expect(await summaries.latest("s1", "7")).toBeUndefined();
  });

  it("keeps the old history and derived state intact when regeneration fails", async () => {
    const { harness, calls } = scriptedHarness([
      { type: "route", agent: "main" },
      { type: "error", message: "模型失败" },
      { type: "done" },
    ]);
    const { sessions, messages, agentContext, summaries, chat } = makeWorld(harness);
    await sessions.getOrCreate("s1", "7");
    const turns: SeededTurn[] = [];
    for (let i = 1; i <= 5; i += 1) {
      turns.push(await seedTurn(messages, "s1", `问题 ${i}`, `旧答案 ${i}`, `u${i}`));
    }
    const anchor = turns[2].userMsgId;
    await sessions.saveSummary("s1", { summary: "旧分支摘要", summarizedCount: 4, updatedAt: 1 });
    await agentContext.append("s1", "note", { role: "user", content: "旧分支子任务", createdAt: 1 });
    await summaries.insert({ chatSessionId: "s1", uid: "7", content: "旧手动摘要", messageCount: 6, firstMessageAt: 1, lastMessageAt: 2 });

    const frames: SseFrame[] = [];
    for await (const frame of chat.askStream({
      query: "重写问题 3",
      uid: "7",
      sessionId: "s1",
      regenerateFromMsgId: anchor,
    })) {
      frames.push(frame);
    }

    expect(frames.some((f) => f.type === "error")).toBe(true);
    expect(calls[0].suppressDerivedContext).toBe(true);
    const after = await messages.listBySession("s1");
    expect(after).toHaveLength(10);
    expect(after.map((m) => m.content)).toEqual([
      "问题 1", "旧答案 1", "问题 2", "旧答案 2", "问题 3", "旧答案 3", "问题 4", "旧答案 4", "问题 5", "旧答案 5",
    ]);
    expect((await sessions.getSummary("s1"))?.summary).toBe("旧分支摘要");
    expect(await agentContext.countEntries("s1", "note")).toBe(1);
    expect((await summaries.latest("s1", "7"))?.content).toBe("旧手动摘要");
  });

  it("drops the provisional turn when regeneration throws before streaming", async () => {
    const { harness } = scriptedHarness([], { fail: true });
    const { sessions, messages, chat } = makeWorld(harness);
    await sessions.getOrCreate("s1", "7");
    const turns: SeededTurn[] = [];
    for (let i = 1; i <= 3; i += 1) {
      turns.push(await seedTurn(messages, "s1", `问题 ${i}`, `旧答案 ${i}`, `u${i}`));
    }
    await sessions.saveSummary("s1", { summary: "旧摘要", summarizedCount: 2, updatedAt: 1 });
    const frames: SseFrame[] = [];
    for await (const frame of chat.askStream({
      query: "重写问题 2",
      uid: "7",
      sessionId: "s1",
      regenerateFromMsgId: turns[1].userMsgId,
    })) {
      frames.push(frame);
    }
    expect(frames.some((f) => f.type === "error")).toBe(true);
    expect((await messages.listBySession("s1")).map((m) => m.content)).toEqual([
      "问题 1", "旧答案 1", "问题 2", "旧答案 2", "问题 3", "旧答案 3",
    ]);
    expect((await sessions.getSummary("s1"))?.summary).toBe("旧摘要");
  });

  it("keeps the old branch when persisting the regenerated answer fails", async () => {
    const { harness } = scriptedHarness([
      { type: "route", agent: "main" },
      { type: "chunk", content: "新答案" },
      { type: "done" },
    ]);
    const { sessions, messages, chat } = makeWorld(harness);
    await sessions.getOrCreate("s1", "7");
    const turns: SeededTurn[] = [];
    for (let i = 1; i <= 3; i += 1) {
      turns.push(await seedTurn(messages, "s1", `问题 ${i}`, `旧答案 ${i}`, `u${i}`));
    }
    await sessions.saveSummary("s1", { summary: "旧摘要", summarizedCount: 2, updatedAt: 1 });
    const originalFinalize = messages.finalizeTurn.bind(messages);
    messages.finalizeTurn = async () => {
      throw new Error("db write failed");
    };
    try {
      for await (const _ of chat.askStream({
        query: "重写问题 2",
        uid: "7",
        sessionId: "s1",
        regenerateFromMsgId: turns[1].userMsgId,
      })) {
        void _;
      }
    } finally {
      messages.finalizeTurn = originalFinalize;
    }
    expect((await messages.listBySession("s1")).map((m) => m.content)).toEqual([
      "问题 1", "旧答案 1", "问题 2", "旧答案 2", "问题 3", "旧答案 3",
    ]);
    expect((await sessions.getSummary("s1"))?.summary).toBe("旧摘要");
  });

  it("rejects a missing or foreign regeneration anchor without writing a turn", async () => {
    const { harness } = scriptedHarness([]);
    const { sessions, messages, chat } = makeWorld(harness);
    await sessions.getOrCreate("s1", "7");
    await seedTurn(messages, "s1", "问题 1", "旧答案 1", "u1");
    const before = await messages.countBySession("s1");
    await expect(
      chat.askStream({ query: "x", uid: "7", sessionId: "s1", regenerateFromMsgId: "missing" }).next(),
    ).rejects.toMatchObject({ status: 404 });
    expect(await messages.countBySession("s1")).toBe(before);
  });
});

describe("normal turns and scope rollback", () => {
  it("does not duplicate the current query in model history and inherits scope from earlier answers", async () => {
    const { harness, calls } = scriptedHarness([
      { type: "route", agent: "main" },
      { type: "chunk", content: "答复" },
      { type: "done" },
    ]);
    const { sessions, messages, chat } = makeWorld(harness);
    await sessions.getOrCreate("s1", "7");
    await seedTurn(messages, "s1", "问题 1", "旧答案 1", "u1");
    await seedTurn(messages, "s1", "问题 2", "旧答案 2", "u2");
    const frames: SseFrame[] = [];
    for await (const frame of chat.askStream({ query: "当前问题", uid: "7", sessionId: "s1", historyLimit: 10 })) {
      frames.push(frame);
    }
    const history = calls[0].history as Array<{ content: string }>;
    expect(history.map((m) => m.content)).toEqual(["问题 1", "旧答案 1", "问题 2", "旧答案 2"]);
    expect(history.some((m) => m.content === "当前问题")).toBe(false);
    expect(calls[0].scope).toEqual({ uploadUuids: ["u2"] });
    expect(calls[0].suppressDerivedContext).toBe(false);
    expect(frames).toContainEqual({ type: "scope", scope: { uploadUuids: ["u2"], source: "inherited" } });
    expect(frames.some((f) => f.type === "chunk" && f.content === "答复")).toBe(true);
  });

  it("rolls scope back after truncating the turn that cited the files", async () => {
    const { harness, calls } = scriptedHarness([
      { type: "route", agent: "main" },
      { type: "chunk", content: "新答复" },
      { type: "done" },
    ]);
    const { sessions, messages, chat, chatSessions } = makeWorld(harness);
    await sessions.getOrCreate("s1", "7");
    const turns: SeededTurn[] = [];
    for (let i = 1; i <= 5; i += 1) {
      turns.push(await seedTurn(messages, "s1", `问题 ${i}`, `旧答案 ${i}`, `u${i}`));
    }
    // Regenerate from turn 3 drops turns 3-5, including the latest citations u5/u4.
    await chatSessions.truncateFrom("7", "s1", turns[2].userMsgId);
    const frames: SseFrame[] = [];
    for await (const frame of chat.askStream({ query: "继续", uid: "7", sessionId: "s1", historyLimit: 10 })) {
      frames.push(frame);
    }
    expect(calls[0].scope).toEqual({ uploadUuids: ["u2"] });
    expect(frames).toContainEqual({ type: "scope", scope: { uploadUuids: ["u2"], source: "inherited" } });
    expect(frames.some((f) => f.type === "scope" && f.scope.uploadUuids.includes("u5"))).toBe(false);
  });

  it("stops inheriting after history is cleared and supports explicit all-cloud scope", async () => {
    const { harness, calls } = scriptedHarness([
      { type: "route", agent: "main" },
      { type: "chunk", content: "答复" },
      { type: "done" },
    ]);
    const { sessions, messages, chat, chatSessions } = makeWorld(harness);
    await sessions.getOrCreate("s1", "7");
    await seedTurn(messages, "s1", "问题 1", "旧答案 1", "u1");
    await chatSessions.clearHistory("7", "s1");
    for await (const _ of chat.askStream({ query: "重开", uid: "7", sessionId: "s1" })) void _;
    expect(calls[0].scope).toEqual({});

    // Seed a citation again, then ask with an explicit all-cloud override.
    await seedTurn(messages, "s1", "问题 2", "旧答案 2", "u2");
    const frames: SseFrame[] = [];
    for await (const frame of chat.askStream({
      query: "搜索全部",
      uid: "7",
      sessionId: "s1",
      scope: { uploadUuids: [], inherit: false },
    })) {
      frames.push(frame);
    }
    expect(calls[1].scope).toEqual({});
    expect(frames).toContainEqual({ type: "scope", scope: { uploadUuids: [], source: "all" } });
  });
});
