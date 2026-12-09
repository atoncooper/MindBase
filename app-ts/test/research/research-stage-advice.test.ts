import { describe, expect, it } from "vitest";
import type { LanguageModel } from "ai";
import { StageAdviceService } from "../../src/services/research/stage-advice.js";
import { initialStageStates } from "../../src/repository/academic.js";
import type { AcademicProject, AcademicProjectPatch } from "../../src/repository/academic.js";

function project(overrides: Partial<AcademicProject> = {}): AcademicProject {
  const at = Date.now();
  return {
    id: "p1", uid: "u1", title: "测试项目", paperType: "journal", field: "AI",
    researchQuestion: "如何评测?", objectives: ["目标1"], keywords: ["kg"],
    stage: "topic", stages: initialStageStates(at), plans: {}, advice: {},
    createdAt: at, updatedAt: at, ...overrides,
  };
}

function build(opts: { project?: AcademicProject | null; enabled?: boolean; generate?: any; append?: any } = {}) {
  const updates: AcademicProjectPatch[] = [];
  const events: any[] = [];
  const service = new StageAdviceService({
    projects: {
      get: async () => ("project" in opts ? opts.project : project()),
      update: async (_uid, _id, patch) => { updates.push(patch); return project(); },
    },
    literature: { count: async () => 5, list: async () => [] },
    documents: { listDocuments: async () => [] },
    events: { append: async (...args: any[]) => { events.push(args); return {} as any; } },
    enabled: opts.enabled ?? true,
    model: {} as LanguageModel,
    generate: opts.generate ?? (async () => ({ advice: "- 先补齐研究问题\n- 再检索 3 篇文献" })),
  });
  return { service, updates, events };
}

describe("StageAdviceService", () => {
  it("generates AI advice and persists it on the stage", async () => {
    const { service, updates, events } = build();
    const result = await service.generate("u1", "p1", "topic");
    expect(result.advice).toContain("补齐研究问题");
    expect(result.stage).toBe("topic");
    expect(updates).toHaveLength(1);
    expect(updates[0]?.advice?.topic).toContain("补齐研究问题");
    expect(events[0]?.[2]).toBe("advice.generated");
  });

  it("returns 404 for a foreign project and never calls the model", async () => {
    const { service } = build({ project: null });
    await expect(service.generate("u1", "p1", "topic")).rejects.toMatchObject({ status: 404 });
  });

  it("returns 503 when the AI gateway is not configured", async () => {
    const { service } = build({ enabled: false });
    await expect(service.generate("u1", "p1", "topic")).rejects.toMatchObject({ status: 503 });
  });

  it("maps model failures to 502 without persisting", async () => {
    const { service, updates } = build({ generate: async () => { throw new Error("gateway down"); } });
    await expect(service.generate("u1", "p1", "topic")).rejects.toMatchObject({ status: 502 });
    expect(updates).toHaveLength(0);
  });
});
