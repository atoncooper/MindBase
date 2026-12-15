import { describe, expect, it } from "vitest";
import { ChatTurnManager } from "../../src/services/chat-turn-manager.js";
import {
  MemoryChatTurnRepository,
  MemoryChatTurnEventRepository,
  MemoryChatTurnNotificationRepository,
} from "../../src/repository/memory/chat-turns.js";
import type { ChatService } from "../../src/services/chat.js";
import type { MessageRepository } from "../../src/repository/persistence.js";
import type { SseFrame } from "../../src/transport/sse.js";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function fakeChat(frames: SseFrame[], opts: { waitForAbort?: boolean; delayMs?: number } = {}): ChatService {
  return {
    async *askStream(req: { signal?: AbortSignal }) {
      for (const frame of frames) {
        if (req.signal?.aborted) return;
        yield frame;
        await sleep(opts.delayMs ?? 5);
      }
      if (opts.waitForAbort && !req.signal?.aborted) {
        await new Promise<void>((resolve) => req.signal?.addEventListener("abort", () => resolve(), { once: true }));
      }
    },
  } as unknown as ChatService;
}

function buildManager(chat: ChatService, extra: {
  turns?: MemoryChatTurnRepository;
  events?: MemoryChatTurnEventRepository;
  notifications?: MemoryChatTurnNotificationRepository;
  messages?: MessageRepository;
} = {}) {
  const turns = extra.turns ?? new MemoryChatTurnRepository();
  const events = extra.events ?? new MemoryChatTurnEventRepository();
  const notifications = extra.notifications ?? new MemoryChatTurnNotificationRepository();
  const manager = new ChatTurnManager({ turns, events, notifications, chat, ...(extra.messages ? { messages: extra.messages } : {}) });
  return { manager, turns, events, notifications };
}

/** Attach and collect wire chunks until the stream ends. */
async function attach(manager: ChatTurnManager, turnId: string, uid: string, after = 0) {
  const chunks: string[] = [];
  await manager.attach(turnId, uid, after, (chunk) => { chunks.push(chunk); return true; }, async () => undefined, () => false);
  return chunks.join("");
}

describe("ChatTurnManager", () => {
  it("runs in the background after the subscriber detaches and persists a notification", async () => {
    const { manager, turns, notifications } = buildManager(fakeChat([{ type: "chunk", content: "hel" }, { type: "chunk", content: "lo" }, { type: "done" }]));
    const turn = await manager.start({ query: "hi", uid: "u1", sessionId: "s1" });
    // First event is the synthetic turn frame (seq 1).
    await attach(manager, turn.id, "u1", 1); // consume nothing beyond seq 1, then detach
    await sleep(60);
    const status = await manager.getTurn(turn.id, "u1");
    expect(status?.status).toBe("done");
    expect((await notifications.list("u1", { limit: 10 })).some((n) => n.turnId === turn.id && n.type === "turn_done")).toBe(true);
    const wired = await attach(manager, turn.id, "u1", 0);
    expect(wired).toContain("hel");
    expect(wired).toContain("lo");
    expect(wired).toContain('"type":"turn"');
  });

  it("replays only events after the requested seq without gaps", async () => {
    const { manager } = buildManager(fakeChat([{ type: "chunk", content: "A" }, { type: "chunk", content: "B" }, { type: "done" }]));
    const turn = await manager.start({ query: "q", uid: "u1", sessionId: "s1" });
    await sleep(80);
    const all = await attach(manager, turn.id, "u1", 0);
    // Coalescing merges adjacent chunk deltas: A+B may share one event, but the
    // replay must preserve total content and ordering.
    expect(all).toContain("A");
    expect(all).toContain("B");
    const messages = all
      .split("\n\n")
      .filter((block) => block.includes("data: "))
      .map((block) => {
        const idLine = block.split("\n").find((line) => line.startsWith("id: ")) ?? "id: 0";
        const dataLine = block.split("\n").find((line) => line.startsWith("data: ")) ?? "data: {}";
        return { id: Number(idLine.slice(4)), frame: JSON.parse(dataLine.slice(6)) as { type: string; content?: string } };
      });
    const ids = messages.map((m) => m.id);
    expect(ids.every((id, i) => i === 0 || id > ids[i - 1])).toBe(true);
    const chunkEvent = messages.find((m) => m.frame.type === "chunk");
    expect(chunkEvent).toBeDefined();
    // Replaying after the chunk event must not resend already-seen content.
    const tail = await attach(manager, turn.id, "u1", chunkEvent!.id);
    expect(tail).not.toContain("A");
    expect(tail).toContain("\"type\":\"done\"");
  });

  it("cancels a running turn and marks it cancelled", async () => {
    const { manager, notifications } = buildManager(fakeChat([], { waitForAbort: true }));
    const turn = await manager.start({ query: "long", uid: "u1", sessionId: "s1" });
    await sleep(20);
    const cancelled = await manager.cancel(turn.id, "u1");
    expect(cancelled).toBeDefined();
    await sleep(60);
    const status = await manager.getTurn(turn.id, "u1");
    expect(status?.status).toBe("cancelled");
    const notes = await notifications.list("u1", { limit: 10 });
    expect(notes.some((n) => n.type === "turn_cancelled")).toBe(true);
  });

  it("enforces ownership and 404s unknown turns", async () => {
    const { manager } = buildManager(fakeChat([{ type: "done" }]));
    const turn = await manager.start({ query: "q", uid: "u1", sessionId: "s1" });
    expect(await manager.getTurn(turn.id, "u2")).toBeUndefined();
    await expect(attach(manager, turn.id, "u2", 0)).rejects.toThrow("turn_not_found");
  });

  it("recovers stale running turns after a restart", async () => {
    const turns = new MemoryChatTurnRepository();
    await turns.create({
      id: "stale1", sessionId: "s1", uid: "u1", status: "running", seq: 3,
      queryPreview: "q", createdAt: Date.now() - 3600_000, updatedAt: Date.now() - 3600_000,
      startedAt: Date.now() - 3600_000, assistantMessageId: "m1",
    });
    const finalized: string[] = [];
    const messages = {
      finalizeTurn: async (id: string) => { finalized.push(id); },
    } as unknown as MessageRepository;
    const { manager, notifications } = buildManager(fakeChat([{ type: "done" }]), { turns, messages });
    expect(await manager.recoverStale()).toBe(1);
    const status = await turns.get("stale1");
    expect(status?.status).toBe("failed");
    expect(finalized).toContain("m1");
    expect((await notifications.list("u1", { limit: 5 })).some((n) => n.type === "turn_failed")).toBe(true);
  });

  it("coalesces high-frequency deltas into fewer persisted events", async () => {
    const frames: SseFrame[] = [];
    for (let i = 0; i < 200; i += 1) frames.push({ type: "chunk", content: String(i % 10) });
    frames.push({ type: "done" });
    const { manager, events } = buildManager(fakeChat(frames, { delayMs: 0 }));
    const turn = await manager.start({ query: "many", uid: "u1", sessionId: "s1" });
    // Wait for the runner to reach a terminal state instead of guessing timing
    // (200 deltas each yield a macrotask, and flushes are async).
    for (let i = 0; i < 80; i += 1) {
      const status = await (manager as unknown as { getTurn: (id: string, uid: string) => Promise<{ status?: string } | undefined> }).getTurn(turn.id, "u1");
      if (status?.status === "done" || status?.status === "failed") break;
      await sleep(50);
    }
    await sleep(100);
    const persisted = await events.listAfter(turn.id, 0, 1000);
    // Coalescing must cut writes substantially; the exact count depends on
    // timer scheduling under load, so assert a conservative upper bound
    // (200 deltas -> well under 50 events) while content stays exact.
    expect(persisted.length).toBeLessThan(50);
    const text = persisted.map((e) => (e.frame.type === "chunk" ? e.frame.content : "")).join("");
    expect(text).toBe(frames.slice(0, 200).map((f) => (f as { content: string }).content).join(""));
  }, 15000);

  it("exposes only the session owner active turn", async () => {
    const { manager } = buildManager(fakeChat([], { waitForAbort: true }));
    const turn = await manager.start({ query: "q", uid: "u1", sessionId: "s1" });
    await sleep(20);
    expect((await manager.activeTurn("s1", "u1"))?.id).toBe(turn.id);
    expect(await manager.activeTurn("s1", "u2")).toBeUndefined();
    await manager.cancel(turn.id, "u1");
  });

  it("persists one checkpoint per step and stores the latest snapshot", async () => {
    const checkpoints: Array<{ messages: unknown[]; stepIndex: number; savedAt: number }> = [
      { messages: [{ role: "user", content: "q" }], stepIndex: 1, savedAt: 100 },
      // Same step index again must NOT cause a second write (per-step throttle).
      { messages: [{ role: "user", content: "q" }], stepIndex: 1, savedAt: 101 },
      {
        messages: [{ role: "user", content: "q" }, { role: "assistant", content: "a" }],
        stepIndex: 2,
        savedAt: 102,
      },
    ];
    const chat = {
      async *askStream(req: { onCheckpoint?: (checkpoint: (typeof checkpoints)[number]) => void }) {
        for (const checkpoint of checkpoints) req.onCheckpoint?.(checkpoint);
        yield { type: "chunk", content: "ok" } as SseFrame;
        yield { type: "done" } as SseFrame;
      },
    } as unknown as ChatService;
    const turns = new MemoryChatTurnRepository();
    const written: unknown[] = [];
    const originalUpdate = turns.update.bind(turns);
    turns.update = async (id, patch) => {
      if (patch.checkpoint !== undefined) written.push(patch.checkpoint);
      return originalUpdate(id, patch);
    };
    const { manager } = buildManager(chat, { turns });
    const turn = await manager.start({ query: "q", uid: "u1", sessionId: "s1" });
    for (let i = 0; i < 100; i += 1) {
      const status = await manager.getTurn(turn.id, "u1");
      if (status?.status === "done" || status?.status === "failed") break;
      await sleep(10);
    }
    const saved = await turns.get(turn.id);
    expect(saved?.status).toBe("done");
    // Exactly steps 1 and 2 reached storage; the repeated step 1 was throttled.
    expect(written).toHaveLength(2);
    expect(saved?.checkpoint).toEqual(checkpoints[2]);
  });

  it("drops a non-JSON-serializable checkpoint without failing the turn", async () => {
    const circular: Record<string, unknown> = { messages: [], stepIndex: 1, savedAt: 1 };
    circular.self = circular;
    const chat = {
      async *askStream(req: { onCheckpoint?: (checkpoint: unknown) => void }) {
        req.onCheckpoint?.(circular);
        req.onCheckpoint?.({ messages: [{ role: "user", content: "q" }], stepIndex: 2, savedAt: 2 });
        yield { type: "chunk", content: "ok" } as SseFrame;
        yield { type: "done" } as SseFrame;
      },
    } as unknown as ChatService;
    const turns = new MemoryChatTurnRepository();
    const { manager } = buildManager(chat, { turns });
    const turn = await manager.start({ query: "q", uid: "u1", sessionId: "s1" });
    for (let i = 0; i < 100; i += 1) {
      const status = await manager.getTurn(turn.id, "u1");
      if (status?.status === "done" || status?.status === "failed") break;
      await sleep(10);
    }
    const saved = await turns.get(turn.id);
    expect(saved?.status).toBe("done");
    // The circular snapshot was dropped; the next valid step still persisted.
    expect(saved?.checkpoint).toEqual({ messages: [{ role: "user", content: "q" }], stepIndex: 2, savedAt: 2 });
  });

  it("keeps generating when checkpoint persistence throws", async () => {
    const chat = {
      async *askStream(req: { onCheckpoint?: (checkpoint: unknown) => void }) {
        req.onCheckpoint?.({ messages: [], stepIndex: 1, savedAt: 1 });
        yield { type: "chunk", content: "still here" } as SseFrame;
        yield { type: "done" } as SseFrame;
      },
    } as unknown as ChatService;
    const turns = new MemoryChatTurnRepository();
    const originalUpdate = turns.update.bind(turns);
    turns.update = async (id, patch) => {
      if (patch.checkpoint !== undefined) throw new Error("storage down");
      return originalUpdate(id, patch);
    };
    const { manager } = buildManager(chat, { turns });
    const turn = await manager.start({ query: "q", uid: "u1", sessionId: "s1" });
    for (let i = 0; i < 100; i += 1) {
      const status = await manager.getTurn(turn.id, "u1");
      if (status?.status === "done" || status?.status === "failed") break;
      await sleep(10);
    }
    const saved = await turns.get(turn.id);
    expect(saved?.status).toBe("done");
    expect(saved?.checkpoint).toBeUndefined();
    const wire = await attach(manager, turn.id, "u1", 0);
    expect(wire).toContain("still here");
  });
});
