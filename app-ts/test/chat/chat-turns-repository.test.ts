import { describe, expect, it } from "vitest";
import { MemoryChatTurnRepository } from "../../src/repository/memory/chat-turns.js";
import { splitChatTurnPatch, type ChatTurn } from "../../src/repository/chat-turns.js";

/**
 * ChatTurn checkpoint persistence contract (part B of the crash-recovery plan).
 *
 * The checkpoint is opaque JSON-safe state written by ChatTurnManager after every
 * completed ReAct step. Both adapters share the same patch semantics via
 * splitChatTurnPatch (undefined = leave unchanged, null = clear, else overwrite),
 * so the memory adapter here pins the behavior every backend must honor.
 */
function baseTurn(): ChatTurn {
  return {
    id: "turn-1",
    sessionId: "s-1",
    uid: "u-1",
    status: "running",
    seq: 3,
    queryPreview: "q",
    createdAt: 1,
    updatedAt: 1,
  };
}

const checkpoint = {
  messages: [
    { role: "user", content: "什么是闭包？" },
    { role: "assistant", content: "闭包是函数与其词法环境的组合。" },
    { role: "assistant", content: [{ type: "tool-call", toolName: "vector_search" }] },
  ],
  stepIndex: 2,
  savedAt: 1_700_000_000_000,
};

describe("ChatTurn checkpoint persistence", () => {
  it("writes a JSON-safe checkpoint and keeps it across unrelated patches", async () => {
    const repo = new MemoryChatTurnRepository();
    await repo.create(baseTurn());

    const updated = await repo.update("turn-1", { checkpoint });
    expect(updated?.checkpoint).toEqual(checkpoint);
    // The persisted value must survive a JSON round-trip unchanged (Mongo stores BSON).
    expect(JSON.parse(JSON.stringify(updated?.checkpoint))).toEqual(checkpoint);

    await repo.update("turn-1", { status: "done", finishedAt: 42 });
    const reread = await repo.get("turn-1");
    expect(reread?.status).toBe("done");
    expect(reread?.finishedAt).toBe(42);
    expect(reread?.checkpoint).toEqual(checkpoint);
  });

  it("overwrites with the newest step snapshot", async () => {
    const repo = new MemoryChatTurnRepository();
    await repo.create(baseTurn());
    await repo.update("turn-1", { checkpoint: { messages: [], stepIndex: 1, savedAt: 1 } });
    await repo.update("turn-1", { checkpoint: { messages: [], stepIndex: 2, savedAt: 2 } });
    expect((await repo.get("turn-1"))?.checkpoint).toEqual({ messages: [], stepIndex: 2, savedAt: 2 });
  });

  it("clears the checkpoint when the patch is null", async () => {
    const repo = new MemoryChatTurnRepository();
    await repo.create({ ...baseTurn(), checkpoint });
    await repo.update("turn-1", { checkpoint: null });
    const reread = await repo.get("turn-1");
    expect(reread).toBeDefined();
    expect(reread?.checkpoint).toBeUndefined();
    expect("checkpoint" in (reread as ChatTurn)).toBe(false);
  });

  it("splitChatTurnPatch distinguishes unchanged / cleared / overwritten fields", () => {
    const { set, unset } = splitChatTurnPatch({
      status: "done",
      error: null,
      checkpoint: { stepIndex: 1 },
    });
    expect(set).toEqual({ status: "done", checkpoint: { stepIndex: 1 } });
    expect(unset).toEqual(["error"]);
    // undefined never lands in either bucket.
    expect(splitChatTurnPatch({ startedAt: undefined })).toEqual({ set: {}, unset: [] });
  });
});
