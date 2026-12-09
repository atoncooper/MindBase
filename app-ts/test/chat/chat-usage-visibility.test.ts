import { describe, expect, it } from "vitest";
import { ChatService } from "../../src/services/chat.js";
import { ChatSessionsService } from "../../src/services/chat-sessions.js";
import { MemoryChatSessionRepository, MemoryMessageRepository } from "../../src/repository/memory/chat-store.js";
import type { AgentHarness } from "../../src/harness/app.js";
import type { SseFrame } from "../../src/transport/sse.js";

/**
 * Token consumption visibility (backend side):
 *  - the harness' internal `usage` frame must reach the SSE stream (before done),
 *    while still being persisted on the assistant message;
 *  - history must expose tokens_used plus the input/output split.
 */

async function drain(gen: AsyncGenerator<SseFrame>, guardMs = 4000): Promise<SseFrame[]> {
  const frames: SseFrame[] = [];
  const deadline = Date.now() + guardMs;
  while (Date.now() < deadline) {
    const r = await gen.next();
    if (r.done) break;
    frames.push(r.value);
  }
  return frames;
}

function usageHarness(): AgentHarness {
  return {
    dispatchStream: async function* (): AsyncGenerator<SseFrame> {
      yield { type: "route", agent: "main" };
      yield { type: "chunk", content: "答案" };
      yield { type: "usage", usage: { inputTokens: 800, outputTokens: 434, totalTokens: 1234 } };
      yield { type: "done" };
    },
  } as unknown as AgentHarness;
}

describe("chat token usage visibility", () => {
  it("forwards the usage frame to the client right before done", async () => {
    const sessions = new MemoryChatSessionRepository();
    const messages = new MemoryMessageRepository();
    const chat = new ChatService(usageHarness(), sessions, messages);
    const frames = await drain(chat.askStream({ query: "用量", sessionId: "s-usage", uid: "u1" }));

    expect(frames.map((f) => f.type)).toEqual(["route", "chunk", "usage", "done"]);
    const usageFrame = frames.find((f) => f.type === "usage");
    expect(usageFrame).toBeDefined();
    if (usageFrame?.type === "usage") {
      expect(usageFrame.usage).toEqual({ inputTokens: 800, outputTokens: 434, totalTokens: 1234 });
    }
    // Persistence is unchanged: the assistant message keeps the usage.
    const recent = await messages.recentMessages("s-usage", 5);
    const assistant = recent.find((m) => m.role === "assistant");
    expect(assistant?.usage).toEqual({ inputTokens: 800, outputTokens: 434, totalTokens: 1234 });
  });

  it("history carries tokens_used and the input/output split", async () => {
    const sessions = new MemoryChatSessionRepository();
    const messages = new MemoryMessageRepository();
    const chat = new ChatService(usageHarness(), sessions, messages);
    await drain(chat.askStream({ query: "用量", sessionId: "s-history", uid: "u1" }));

    const svc = new ChatSessionsService(sessions, messages);
    const page = await svc.history("u1", "s-history", 1, 50);
    const assistant = page.messages.find((m) => m.role === "assistant");
    expect(assistant).toBeDefined();
    expect(assistant?.tokens_used).toBe(1234);
    expect(assistant?.input_tokens).toBe(800);
    expect(assistant?.output_tokens).toBe(434);
  });

  it("derives tokens_used from the split when totalTokens is absent", async () => {
    const sessions = new MemoryChatSessionRepository();
    const messages = new MemoryMessageRepository();
    const chat = new ChatService(
      {
        dispatchStream: async function* (): AsyncGenerator<SseFrame> {
          yield { type: "chunk", content: "ok" };
          yield { type: "usage", usage: { inputTokens: 120, outputTokens: 30 } };
          yield { type: "done" };
        },
      } as unknown as AgentHarness,
      sessions,
      messages,
    );
    await drain(chat.askStream({ query: "split", sessionId: "s-split", uid: "u1" }));

    const svc = new ChatSessionsService(sessions, messages);
    const page = await svc.history("u1", "s-split", 1, 50);
    const assistant = page.messages.find((m) => m.role === "assistant");
    expect(assistant?.tokens_used).toBe(150);
    expect(assistant?.input_tokens).toBe(120);
    expect(assistant?.output_tokens).toBe(30);
  });
});
