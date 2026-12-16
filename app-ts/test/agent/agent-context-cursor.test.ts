import { describe, it, expect, vi } from "vitest";
import { MemoryAgentContextStore } from "../../src/repository/memory/agent-context.js";
import { ContextCompressionService } from "../../src/services/context-compression.js";
import { PromptRegistry } from "../../src/agent/prompts/loader.js";
import { MemoryChatSessionRepository, MemoryMessageRepository } from "../../src/repository/memory/chat-store.js";

function makeService(summarize: (system: string, prompt: string) => Promise<string>, sessions = new MemoryChatSessionRepository()) {
  return new ContextCompressionService(sessions, new MemoryMessageRepository(), PromptRegistry.load(), summarize);
}

async function appendExchanges(
  store: MemoryAgentContextStore,
  sessionId: string,
  agentName: string,
  from: number,
  count: number,
  historyVersion?: number,
) {
  for (let i = from; i < from + count; i += 1) {
    const options = historyVersion !== undefined ? { historyVersion } : undefined;
    await store.append(sessionId, agentName, { role: "user", content: `任务 ${i}`, createdAt: i }, options);
    await store.append(sessionId, agentName, { role: "assistant", content: `结果 ${i}`, createdAt: i }, options);
  }
}

describe("agent context compression cursors", () => {
  it("uses a monotonic cursor across multiple compression rounds without omission", async () => {
    const sessions = new MemoryChatSessionRepository();
    await sessions.getOrCreate("s1", "7");
    const version = await sessions.bumpHistoryVersion("s1");
    const store = new MemoryAgentContextStore();
    await appendExchanges(store, "s1", "note", 0, 5, version); // seq 1..10

    const summarize = vi.fn().mockResolvedValueOnce("S1").mockResolvedValueOnce("S2");
    const svc = makeService(summarize, sessions);
    const first = await svc.maybeCompressAgent("s1", "note", store);
    expect(first).toMatchObject({ summary: "S1", summarizedCount: 4, summarizedSeq: 4 });
    const summary1 = await store.getSummary("s1", "note");
    expect(summary1).toMatchObject({
      summarizedSeq: 4,
      summarizedCount: 4,
      historyVersion: version,
      sessionId: "s1",
      agentName: "note",
    });
    expect((await store.listEntries("s1", "note", 0, 100)).map((e) => e.seq)).toEqual([5, 6, 7, 8, 9, 10]);
    expect(summarize.mock.calls[0][1]).toContain("任务 0");
    expect(summarize.mock.calls[0][1]).not.toContain("任务 4");

    // Four more entries (seq 11..14): the next round must cover retained seq 5..8,
    // not re-offset by the cumulative summarizedCount (4) or trim by count.
    await appendExchanges(store, "s1", "note", 5, 2, version); // seq 11..14
    const second = await svc.maybeCompressAgent("s1", "note", store);
    expect(second).toMatchObject({ summary: "S2", summarizedCount: 8, summarizedSeq: 8 });
    expect(summarize.mock.calls[1][1]).toContain("已有摘要\nS1");
    expect(summarize.mock.calls[1][1]).toContain("任务 2");
    expect(summarize.mock.calls[1][1]).toContain("结果 3");
    expect(summarize.mock.calls[1][1]).not.toContain("任务 0");
    expect(summarize.mock.calls[1][1]).not.toContain("任务 4");
    const summary2 = await store.getSummary("s1", "note");
    expect(summary2?.summarizedSeq).toBe(8);
    expect(summary2?.summarizedCount).toBe(8);
    expect((await store.listEntries("s1", "note", 0, 100)).map((e) => e.seq)).toEqual([9, 10, 11, 12, 13, 14]);
  });

  it("keeps entries appended while compression is in flight", async () => {
    const sessions = new MemoryChatSessionRepository();
    await sessions.getOrCreate("s1", "7");
    const version = await sessions.bumpHistoryVersion("s1");
    const store = new MemoryAgentContextStore();
    await appendExchanges(store, "s1", "note", 0, 5, version);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const svc = makeService(() => gate.then(() => "S"), sessions);
    const pending = svc.maybeCompressAgent("s1", "note", store);
    await vi.waitFor(async () => {
      expect(await store.countEntries("s1", "note")).toBe(10);
    });
    // Let the compression reach the LLM call, then append two new entries.
    await new Promise((resolve) => setTimeout(resolve, 10));
    await store.append("s1", "note", { role: "user", content: "任务 5", createdAt: 5 }, { historyVersion: version });
    await store.append("s1", "note", { role: "assistant", content: "结果 5", createdAt: 5 }, { historyVersion: version });
    release();
    const saved = await pending;
    expect(saved?.summarizedSeq).toBe(4);
    const entries = await store.listEntries("s1", "note", 0, 100);
    expect(entries.map((e) => e.seq)).toEqual([5, 6, 7, 8, 9, 10, 11, 12]);
    expect(entries.some((e) => e.content === "任务 5")).toBe(true);
    expect(entries.some((e) => e.content === "结果 5")).toBe(true);
  });

  it("discards a compression result after history invalidation or version bump", async () => {
    for (const mode of ["clear-and-append", "bump"] as const) {
      const sessions = new MemoryChatSessionRepository();
      await sessions.getOrCreate("s1", "7");
      const version = await sessions.bumpHistoryVersion("s1");
      const store = new MemoryAgentContextStore();
      await appendExchanges(store, "s1", "note", 0, 5, version);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const summarize = vi.fn().mockImplementation(() => gate.then(() => "S"));
      const svc = makeService(summarize, sessions);
      const pending = svc.maybeCompressAgent("s1", "note", store);
      await vi.waitFor(() => expect(summarize).toHaveBeenCalledTimes(1));
      if (mode === "clear-and-append") {
        await store.clear("s1");
        const nextVersion = await sessions.bumpHistoryVersion("s1");
        await appendExchanges(store, "s1", "note", 0, 1, nextVersion);
      } else {
        await sessions.bumpHistoryVersion("s1");
      }
      release();
      expect(await pending).toBeNull();
      if (mode === "clear-and-append") {
        expect(await store.getSummary("s1", "note")).toBeUndefined();
        expect(await store.countEntries("s1", "note")).toBe(2);
      } else {
        expect(await store.getSummary("s1", "note")).toBeUndefined();
        expect(await store.countEntries("s1", "note")).toBe(10);
      }
    }
  });

  it("lets only one of two concurrent compressions commit the same cursor", async () => {
    const sessions = new MemoryChatSessionRepository();
    await sessions.getOrCreate("s1", "7");
    const version = await sessions.bumpHistoryVersion("s1");
    const store = new MemoryAgentContextStore();
    await appendExchanges(store, "s1", "note", 0, 5, version);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const summarize = vi.fn().mockImplementation(() => gate.then(() => "S"));
    const svcA = makeService(summarize, sessions);
    const svcB = makeService(summarize, sessions);
    const a = svcA.maybeCompressAgent("s1", "note", store);
    const b = svcB.maybeCompressAgent("s1", "note", store);
    await vi.waitFor(() => expect(summarize).toHaveBeenCalledTimes(2));
    release();
    const results = await Promise.all([a, b]);
    expect(results.filter((r) => r !== null)).toHaveLength(1);
    expect(await store.countEntries("s1", "note")).toBe(6);
    expect((await store.getSummary("s1", "note"))?.summarizedSeq).toBe(4);
  });

  it("rebuilds from retained entries when a legacy summary has no cursor", async () => {
    const sessions = new MemoryChatSessionRepository();
    const store = new MemoryAgentContextStore();
    await appendExchanges(store, "s1", "note", 0, 5); // no historyVersion on legacy entries
    await store.saveSummary("s1", "note", { summary: "旧格式摘要", summarizedCount: 4, updatedAt: 1 });
    const summarize = vi.fn().mockResolvedValue("重建摘要");
    const svc = makeService(summarize, sessions);
    const saved = await svc.maybeCompressAgent("s1", "note", store);
    expect(saved).toMatchObject({ summary: "重建摘要", summarizedCount: 4, summarizedSeq: 4 });
    expect(summarize.mock.calls[0][1]).not.toContain("旧格式摘要");
    expect(summarize.mock.calls[0][1]).toContain("任务 0");
    expect(await store.countEntries("s1", "note")).toBe(6);
    expect((await store.getSummary("s1", "note"))?.summarizedSeq).toBe(4);
  });
});
