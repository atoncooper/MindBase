import { describe, expect, it } from "vitest";
import { PlanRunner } from "../../src/agent/dag/runner.js";
import type { PlanGraph } from "../../src/agent/dag/types.js";

const graph: PlanGraph = {
  version: 1,
  goal: "pipeline",
  agents: [],
  nodes: [
    { id: "a", title: "A", agent: "note", deps: [], task: "a", acceptance: "" },
    { id: "b", title: "B", agent: "code", deps: ["a"], task: "b", acceptance: "" },
  ],
};

describe("PlanRunner", () => {
  it("does not mark an unverified research node as completed", async () => {
    const lifecycle = {
      registeredAgents: () => [{ name: "note", breaker: "closed" }],
      invokeReentrant: async () => ({ content: "结论", sources: [], failed: false, artifacts: [], interactions: [] }),
    };
    const runner = new PlanRunner({
      lifecycle: lifecycle as never,
      runtime: { listToolDefs: () => [1] } as never,
      prompts: { render: () => "" } as never,
      reflect: { review: async () => ({ pass: false, unverified: true, critique: "验收服务不可用" }) } as never,
    });
    const result = await runner.run({
      graph: { ...graph, nodes: [{ ...graph.nodes[0], acceptance: "核对证据" }] },
      sessionId: "s1", uid: "1", academicProjectId: "p1", scope: {},
    });
    expect(result.ok).toBe(false);
    expect(result.failed).toEqual(["a"]);
  });

  it("executes dependencies in topological order and injects upstream output", async () => {
    const calls: string[] = [];
    const lifecycle = {
      registeredAgents: () => [{ name: "note", breaker: "closed" }, { name: "code", breaker: "closed" }],
      invokeReentrant: async (name: string, _session: string, input: { query: string }) => {
        calls.push(name);
        if (name === "code") expect(input.query).toContain("A 的结果");
        return { content: name === "note" ? "A 的结果" : "B 的结果", sources: [], failed: false, artifacts: [], interactions: [] };
      },
      invokeEphemeral: async () => ({ content: "", sources: [], failed: false, artifacts: [], interactions: [] }),
    };
    const runner = new PlanRunner({
      lifecycle: lifecycle as never,
      runtime: { listToolDefs: () => [1] } as never,
      prompts: { render: () => "" } as never,
    });
    const updates: string[] = [];
    const result = await runner.run({
      graph,
      sessionId: "s1",
      scope: {},
      onUpdate: (snapshot) => {
        const statuses = (snapshot.nodes ?? []).map((n) => n.id + ":" + n.status).join(",");
        updates.push(statuses);
      },
    });
    expect(updates.some((u) => u.includes("a:in_progress"))).toBe(true);
    expect(updates.some((u) => u.includes("b:in_progress"))).toBe(true);
    expect(updates.at(-1)).toContain("b:done");
    expect(calls).toEqual(["note", "code"]);
    expect(result.ok).toBe(true);
    expect(result.outputs.b).toContain("B 的结果");
  });

  it("skips dependants when a node fails", async () => {
    const lifecycle = {
      registeredAgents: () => [{ name: "note", breaker: "closed" }, { name: "code", breaker: "closed" }],
      invokeReentrant: async (name: string) => ({
        content: name === "note" ? "boom" : "should not run",
        sources: [],
        failed: name === "note",
        artifacts: [],
        interactions: [],
      }),
      invokeEphemeral: async () => ({ content: "", sources: [], failed: false, artifacts: [], interactions: [] }),
    };
    const runner = new PlanRunner({
      lifecycle: lifecycle as never,
      runtime: { listToolDefs: () => [1] } as never,
      prompts: { render: () => "" } as never,
    });
    const result = await runner.run({ graph, sessionId: "s1", scope: {} });
    expect(result.ok).toBe(false);
    expect(result.failed).toEqual(["a"]);
    expect(result.skipped).toEqual(["b"]);
  });

  it("propagates regeneration suppression and history version to node agents", async () => {
    const captured: Array<Record<string, unknown>> = [];
    const lifecycle = {
      registeredAgents: () => [{ name: "note", breaker: "closed" }, { name: "code", breaker: "closed" }],
      invokeReentrant: async (_name: string, _session: string, input: Record<string, unknown>) => {
        captured.push(input);
        return { content: "ok", sources: [], failed: false, artifacts: [], interactions: [] };
      },
      invokeEphemeral: async () => ({ content: "", sources: [], failed: false, artifacts: [], interactions: [] }),
    };
    const runner = new PlanRunner({
      lifecycle: lifecycle as never,
      runtime: { listToolDefs: () => [1] } as never,
      prompts: { render: () => "" } as never,
    });
    const result = await runner.run({
      graph,
      sessionId: "s1",
      scope: {},
      suppressDerivedContext: true,
      historyVersion: 7,
    });
    expect(result.ok).toBe(true);
    expect(captured).toHaveLength(2);
    for (const input of captured) {
      expect(input.suppressDerivedContext).toBe(true);
      expect(input.historyVersion).toBe(7);
    }
  });
});
