import { describe, expect, it } from "vitest";
import { MemoryAcademicStore } from "../../src/repository/memory/academic.js";
import {
  LlmAutopilotError,
  LlmAutopilotService,
  buildLlmAutopilotPrompt,
  normalizeSuggestions,
  type LlmAutopilotGenerator,
} from "../../src/services/research/autopilot-llm.js";
import type { ResearchStageGateService } from "../../src/services/research/research-stage-gates.js";

/**
 * LLM autopilot suggestion mode (research P2 item 13). Offline: memory academic
 * store, a recording fake LLM generator and a read-only gate report double.
 *
 * Safety assertions: a tick only generates suggestions, never mutates the
 * project and never touches an approval/experiment engine (the service has no
 * such collaborator by construction).
 */

const UID = "1001";

type Evaluate = Pick<ResearchStageGateService, "evaluate">;

function setup(options: {
  enabled?: boolean;
  budget?: number;
  maxSuggestions?: number;
  mode?: "off" | "suggest";
  now?: () => number;
} = {}) {
  const store = new MemoryAcademicStore();
  const calls: Array<{ uid: string; projectId: string; prompt: string; maxSuggestions: number }> = [];
  let nextResult: unknown = {
    suggestions: [
      { title: "补齐实验", reason: "阶段缺口", risk: "high" },
      { title: "检索文献", reason: "数量不足", risk: "low", requiresApproval: false },
    ],
  };
  let generatorError: Error | undefined;
  const generate: LlmAutopilotGenerator = async (args) => {
    calls.push(args);
    if (generatorError) throw generatorError;
    return nextResult;
  };
  const evaluateCalls: string[] = [];
  const gates: Evaluate = {
    evaluate: async (_uid: string, projectId: string) => {
      evaluateCalls.push(projectId);
      return {
        stage: "experiment",
        report: [
          {
            stage: "experiment",
            status: "active",
            ready: false,
            missing: ["结果章节缺少证据"],
            doneCount: 1,
            taskCount: 3,
          },
        ],
      };
    },
  };
  const service = new LlmAutopilotService({
    projects: store,
    literature: store,
    events: store,
    gates,
    config: {
      enabled: options.enabled ?? true,
      mode: options.mode ?? "suggest",
      budget: options.budget ?? 10,
      maxSuggestions: options.maxSuggestions ?? 5,
    },
    generate,
    ...(options.now ? { now: options.now } : {}),
  });
  return {
    store,
    service,
    calls,
    gates,
    evaluateCalls,
    setResult: (value: unknown) => {
      nextResult = value;
    },
    failGenerator: (error: Error) => {
      generatorError = error;
    },
  };
}

async function seedProject(store: MemoryAcademicStore) {
  const project = await store.create(UID, {
    title: "Autopilot Project",
    researchQuestion: "图学习是否有效",
  });
  await store.add(UID, project.id, { title: "Paper A", authors: ["A B"], year: 2024 });
  return project;
}

describe("LlmAutopilotService settings", () => {
  it("exposes config defaults and accepts mode/budget overrides", async () => {
    const { service, store } = setup({ budget: 7 });
    const project = await seedProject(store);
    const initial = await service.get(UID, project.id);
    expect(initial).toMatchObject({ enabled: true, mode: "suggest", budget: 7, actionsToday: 0 });
    expect(initial.lastActions).toEqual([]);

    const updated = await service.update(UID, project.id, { mode: "off", maxActionsPerDay: 3 });
    expect(updated.mode).toBe("off");
    expect(updated.budget).toBe(3);
  });

  it("validates mode/budget and hides foreign projects", async () => {
    const { service, store } = setup();
    const project = await seedProject(store);
    await expect(service.update(UID, project.id, { mode: "auto" })).rejects.toBeInstanceOf(
      LlmAutopilotError,
    );
    await expect(service.update(UID, project.id, { budget: 0 })).rejects.toMatchObject({
      status: 422,
    });
    await expect(service.update(UID, project.id, { budget: 101 })).rejects.toMatchObject({
      status: 422,
    });
    await expect(service.get("9999", project.id)).rejects.toMatchObject({ status: 404 });
  });
});

describe("LlmAutopilotService tick", () => {
  it("generates at most five normalized suggestions without mutating the project", async () => {
    const { service, store, calls, evaluateCalls, setResult } = setup({ maxSuggestions: 5 });
    const project = await seedProject(store);
    setResult({
      suggestions: [
        { title: "A", reason: "r1", risk: "low" },
        { title: "B", reason: "r2", risk: "unknown" },
        { title: "", reason: "dropped", risk: "low" },
        { title: "C", reason: "r3", risk: "high", requiresApproval: false },
        { title: "D", reason: "r4" },
        { title: "E", reason: "r5" },
        { title: "F", reason: "r6" },
      ],
    });
    const before = await store.get(UID, project.id);
    const result = await service.tick(UID, project.id);
    expect(result.skipped).toBe(false);
    expect(result.suggestions).toHaveLength(5);
    expect(result.suggestions.map((row) => row.title)).toEqual(["A", "B", "C", "D", "E"]);
    expect(result.suggestions[0]).toMatchObject({ risk: "low", requiresApproval: false });
    expect(result.suggestions[1]?.risk).toBe("medium");
    expect(result.suggestions[2]?.requiresApproval).toBe(false);
    expect(result.actionsToday).toBe(1);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.prompt).toContain("Autopilot Project");
    expect(calls[0]?.prompt).toContain("实验");
    expect(calls[0]?.prompt).toContain("文献库数量：1");
    expect(evaluateCalls).toContain(project.id);

    const after = await store.get(UID, project.id);
    expect(after?.updatedAt).toBe(before?.updatedAt);
    expect(after?.stage).toBe(before?.stage);
    const events = await store.listEvents(UID, project.id);
    expect(events.map((event) => event.type)).toContain("autopilot.llm.suggestions");
  });

  it("enforces the daily budget and resets it on the next local day", async () => {
    let now = Date.parse("2026-01-01T02:00:00Z");
    const { service, store } = setup({ budget: 1, now: () => now });
    const project = await seedProject(store);
    const first = await service.tick(UID, project.id);
    expect(first.skipped).toBe(false);
    const second = await service.tick(UID, project.id);
    expect(second.skipped).toBe(true);
    expect(second.reason).toContain("预算");

    now += 24 * 60 * 60 * 1000;
    const third = await service.tick(UID, project.id);
    expect(third.skipped).toBe(false);
    expect(third.actionsToday).toBe(1);
  });

  it("skips when mode is off and fails loudly when disabled in config", async () => {
    const { service, store } = setup({ mode: "off" });
    const project = await seedProject(store);
    await service.update(UID, project.id, { mode: "off" });
    const skipped = await service.tick(UID, project.id);
    expect(skipped.skipped).toBe(true);

    const disabled = setup({ enabled: false });
    const disabledProject = await seedProject(disabled.store);
    await expect(disabled.service.tick(UID, disabledProject.id)).rejects.toMatchObject({
      status: 503,
    });
  });

  it("maps a generator failure to a 502 domain error", async () => {
    const { service, store, failGenerator } = setup();
    const project = await seedProject(store);
    failGenerator(new Error("gateway 401"));
    await expect(service.tick(UID, project.id)).rejects.toMatchObject({ status: 502 });
  });
});

describe("autopilot LLM prompt + normalization", () => {
  it("tells the model it only proposes actions", () => {
    const project = {
      id: "p1",
      uid: UID,
      title: "T",
      paperType: "journal" as const,
      field: "CS",
      stage: "experiment" as const,
      stages: {},
      plans: {},
      advice: {},
      createdAt: 1,
      updatedAt: 1,
    };
    const prompt = buildLlmAutopilotPrompt(
      {
        project,
        gateMissing: ["缺实验"],
        gateReady: false,
        taskCount: 3,
        doneCount: 2,
        recentEvents: [{ type: "literature.verified", createdAt: 1 }],
        literatureCount: 4,
      },
      5,
    );
    expect(prompt).toContain("绝不执行任何操作");
    expect(prompt).toContain("requiresApproval=true");
    expect(prompt).toContain("缺口：缺实验");
    expect(prompt).toContain("literature.verified");
  });

  it("normalizes risk/approval/action and caps the list", () => {
    const suggestions = normalizeSuggestions(
      {
        suggestions: [
          { title: "X", reason: "", risk: "HIGH", action: "academic_project(action=brief)" },
          { title: "Y", risk: "bogus", requiresApproval: true },
          { title: "Z", risk: "low", requiresApproval: false, action: "" },
        ],
      },
      2,
    );
    expect(suggestions).toHaveLength(2);
    expect(suggestions[0]).toMatchObject({
      title: "X",
      risk: "high",
      requiresApproval: true,
      action: "academic_project(action=brief)",
    });
    expect(suggestions[1]).toMatchObject({ title: "Y", risk: "medium", requiresApproval: true });
    expect(suggestions[1]?.action).toBeUndefined();
  });
});
