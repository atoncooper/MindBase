import { describe, it, expect } from "vitest";
import { MemoryChatSessionRepository, MemoryMessageRepository } from "../../src/repository/memory/chat-store.js";
import { SessionOwnershipError } from "../../src/repository/persistence.js";
import { ChatAccessError, ChatService } from "../../src/services/chat.js";
import { ChatTurnManager } from "../../src/services/chat-turn-manager.js";
import {
  MemoryChatTurnRepository,
  MemoryChatTurnEventRepository,
} from "../../src/repository/memory/chat-turns.js";
import type { AgentHarness } from "../../src/harness/app.js";
import type { SseFrame } from "../../src/transport/sse.js";

/** Harness that records the context it receives and yields one complete turn. */
function recordingHarness() {
  const calls: Array<Record<string, unknown>> = [];
  const harness = {
    dispatchStream: async function* (input: Record<string, unknown>) {
      calls.push(input);
      yield { type: "route", agent: "main" } as SseFrame;
      yield { type: "chunk", content: "ok" } as SseFrame;
      yield { type: "done" } as SseFrame;
    },
  } as unknown as AgentHarness;
  return { harness, calls };
}

async function drain(stream: AsyncGenerator<SseFrame>): Promise<SseFrame[]> {
  const frames: SseFrame[] = [];
  for await (const frame of stream) frames.push(frame);
  return frames;
}

describe("chat session ownership (repository)", () => {
  it("getOrCreate rejects another owner and never reuses the row", async () => {
    const sessions = new MemoryChatSessionRepository();
    const created = await sessions.getOrCreate("s1", "7");
    expect(created.uid).toBe("7");
    await expect(sessions.getOrCreate("s1", "8")).rejects.toBeInstanceOf(SessionOwnershipError);
    await expect(sessions.getOrCreate("s1")).rejects.toBeInstanceOf(SessionOwnershipError);
    expect(await sessions.get("s1", "8")).toBeUndefined();
    expect((await sessions.get("s1", "7"))?.id).toBe("s1");
  });

  it("assertOwnedOrAbsent distinguishes absent, owned, and foreign sessions", async () => {
    const sessions = new MemoryChatSessionRepository();
    expect(await sessions.assertOwnedOrAbsent("missing", "8")).toBeUndefined();
    await sessions.getOrCreate("s1", "7");
    expect((await sessions.assertOwnedOrAbsent("s1", "7"))?.id).toBe("s1");
    await expect(sessions.assertOwnedOrAbsent("s1", "8")).rejects.toBeInstanceOf(SessionOwnershipError);
    await expect(sessions.assertOwnedOrAbsent("s1")).rejects.toBeInstanceOf(SessionOwnershipError);
  });
});

describe("chat turn ownership (ChatService)", () => {
  it("rejects a foreign session before any persistence or harness call", async () => {
    const sessions = new MemoryChatSessionRepository();
    const messages = new MemoryMessageRepository();
    const { harness, calls } = recordingHarness();
    const chat = new ChatService(harness, sessions, messages);

    const frames = await drain(chat.askStream({ query: "first", uid: "7", sessionId: "s1" }));
    expect(frames.some((f) => f.type === "chunk")).toBe(true);
    const before = await messages.listBySession("s1");
    const versionBefore = await sessions.getHistoryVersion("s1");
    expect(calls).toHaveLength(1);

    await expect(
      drain(chat.askStream({ query: "hijack", uid: "8", sessionId: "s1" })),
    ).rejects.toMatchObject({ name: "ChatAccessError", status: 404 });
    await expect(
      drain(chat.askStream({ query: "anon", sessionId: "s1" })),
    ).rejects.toMatchObject({ name: "ChatAccessError", status: 404 });

    expect(await messages.listBySession("s1")).toHaveLength(before.length);
    expect(await sessions.getHistoryVersion("s1")).toBe(versionBefore);
    expect(calls).toHaveLength(1);
  });

  it("validates the regeneration anchor against the caller's own session", async () => {
    const sessions = new MemoryChatSessionRepository();
    const messages = new MemoryMessageRepository();
    const { harness } = recordingHarness();
    const chat = new ChatService(harness, sessions, messages);
    await drain(chat.askStream({ query: "owner turn", uid: "7", sessionId: "s1" }));
    const [ownerUser, ownerAssistant] = await messages.listBySession("s1");
    await drain(chat.askStream({ query: "other turn", uid: "8", sessionId: "s2" }));
    const otherTurn = await messages.listBySession("s2");

    // Another user cannot reuse an anchor from someone else's session.
    await expect(
      chat.assertTurnAccess("s2", "8", ownerUser.id),
    ).rejects.toMatchObject({ status: 404 });
    // A foreign session id is rejected even when the anchor belongs to it.
    await expect(chat.assertTurnAccess("s1", "8", ownerUser.id)).rejects.toMatchObject({ status: 404 });
    // The anchor must be a user message of the session.
    await expect(chat.assertTurnAccess("s1", "7", ownerAssistant.id)).rejects.toMatchObject({ status: 400 });
    await expect(chat.assertTurnAccess("s1", "7", otherTurn[0].id)).rejects.toMatchObject({ status: 404 });
    await expect(chat.assertTurnAccess("s1", "7", ownerUser.id)).resolves.toBeUndefined();
  });

  it("allows creating a brand-new session for a different user", async () => {
    const sessions = new MemoryChatSessionRepository();
    const messages = new MemoryMessageRepository();
    const { harness } = recordingHarness();
    const chat = new ChatService(harness, sessions, messages);
    await drain(chat.askStream({ query: "fresh", uid: "8", sessionId: "s-new" }));
    expect((await sessions.get("s-new", "8"))?.uid).toBe("8");
    await expect(chat.askStream({ query: "x", uid: "7", sessionId: "s-new" }).next()).rejects.toBeInstanceOf(
      ChatAccessError,
    );
  });
});

describe("chat turn ownership (ChatTurnManager)", () => {
  it("rejects a foreign durable turn before creating turn rows", async () => {
    const turns = new MemoryChatTurnRepository();
    const events = new MemoryChatTurnEventRepository();
    const chat = {
      assertTurnAccess: async () => {
        throw new ChatAccessError(404, "会话不存在");
      },
      askStream: async function* () {
        yield { type: "done" } as SseFrame;
      },
    } as unknown as ChatService;
    const manager = new ChatTurnManager({ turns, events, chat });
    await expect(manager.start({ query: "x", uid: "8", sessionId: "s1" })).rejects.toMatchObject({
      status: 404,
    });
    expect(await turns.findActiveBySession("s1")).toBeUndefined();
    manager.stop();
  });
});
