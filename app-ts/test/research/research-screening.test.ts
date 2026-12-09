import { describe, expect, it } from "vitest";
import type {
  AcademicLiteratureEntry,
  AcademicProject,
  AcademicProjectRepository,
} from "../../src/repository/academic.js";
import { MemoryAcademicStore } from "../../src/repository/memory/academic.js";
import { MemoryResearchScreeningStore } from "../../src/repository/memory/research-screening.js";
import {
  ScreeningService,
  computePrisma,
  decisionBreakdown,
} from "../../src/services/research/screening.js";
import type { ScreeningDecision } from "../../src/repository/research-screening.js";

/**
 * Systematic-review screening (research P1 item 10): criteria, reviewer
 * authorization, exclusion reasons, quality appraisal and PRISMA counting.
 * Offline: memory academic store + memory screening store as repository doubles.
 */

const OWNER = "1001";

async function setup() {
  const store = new MemoryAcademicStore();
  const screening = new MemoryResearchScreeningStore();
  const project = await store.create(OWNER, { title: "Screening Project" });
  const service = new ScreeningService({
    screening,
    projects: store,
    literature: store,
    events: store,
  });
  return { store, screening, project, service };
}

async function seedEntry(
  store: MemoryAcademicStore,
  projectId: string,
  title: string,
): Promise<AcademicLiteratureEntry> {
  const result = await store.add(OWNER, projectId, { title, authors: ["A B"], year: 2024 });
  return result.entry;
}

describe("ScreeningService criteria", () => {
  it("returns null before configuration and upserts a full criteria row", async () => {
    const { service, project } = await setup();
    const before = await service.getCriteria(OWNER, project.id);
    expect(before.criteria).toBeNull();

    const saved = await service.setCriteria(OWNER, project.id, {
      include: ["RCT", "adults"],
      exclude: ["pediatric"],
      reviewerUids: ["2002"],
    });
    expect(saved.criteria.include).toEqual(["RCT", "adults"]);
    expect(saved.criteria.exclude).toEqual(["pediatric"]);
    expect(saved.criteria.reviewerUids).toEqual(["2002"]);

    const reread = await service.getCriteria(OWNER, project.id);
    expect(reread.criteria?.reviewerUids).toEqual(["2002"]);
  });

  it("validates body shapes with 422", async () => {
    const { service, project } = await setup();
    await expect(service.setCriteria(OWNER, project.id, {})).rejects.toMatchObject({ status: 422 });
    await expect(
      service.setCriteria(OWNER, project.id, { include: [42] }),
    ).rejects.toMatchObject({ status: 422 });
    await expect(
      service.setCriteria(OWNER, project.id, { reviewerUids: "2002" }),
    ).rejects.toMatchObject({ status: 422 });
  });
});

describe("ScreeningService decisions", () => {
  it("records an owner decision and persists the library screening status", async () => {
    const { service, project, store } = await setup();
    const entry = await seedEntry(store, project.id, "Included Paper");
    const result = await service.decide(OWNER, project.id, entry.id, {
      stage: "full_text",
      decision: "include",
    });
    expect(result.decision.stage).toBe("full_text");
    expect(result.decision.decision).toBe("include");
    expect(result.decision.reviewerUid).toBe(OWNER);
    expect(result.literatureStatus).toBe("included");
    const stored = await store.get(OWNER, project.id, entry.id);
    expect(stored?.screeningStatus).toBe("included");
  });

  it("requires an exclusion reason", async () => {
    const { service, project, store } = await setup();
    const entry = await seedEntry(store, project.id, "Excluded Paper");
    await expect(
      service.decide(OWNER, project.id, entry.id, {
        stage: "title_abstract",
        decision: "exclude",
      }),
    ).rejects.toMatchObject({ status: 422 });
    const decided = await service.decide(OWNER, project.id, entry.id, {
      stage: "title_abstract",
      decision: "exclude",
      reason: "wrong population",
    });
    expect(decided.decision.reason).toBe("wrong population");
    expect(decided.literatureStatus).toBe("excluded");
    const stored = await store.get(OWNER, project.id, entry.id);
    expect(stored?.screeningStatus).toBe("excluded");
    expect(stored?.exclusionReason).toBe("wrong population");
  });

  it("rejects a non-owner reviewer that is not listed in criteria", async () => {
    const { store, screening, project } = await setup();
    // A resolved project whose caller is not its owner (collaboration path):
    // the fake project lookup returns the row regardless of uid, so the
    // reviewer gate is what the service checks.
    const projects: Pick<AcademicProjectRepository, "get"> = {
      get: async (_uid: string, id: string): Promise<AcademicProject | null> =>
        id === project.id ? (project as AcademicProject) : null,
    };
    // The reviewer runs against a project they do not own: the literature
    // lookup is scoped to the project owner in the real deployment, so the test
    // double delegates to the owner-scoped store explicitly.
    const literature: Pick<typeof store, "list" | "update"> = {
      list: (_uid: string, projectId: string) => store.list(OWNER, projectId),
      update: (_uid: string, projectId: string, ref: string, patch) =>
        store.update(OWNER, projectId, ref, patch),
    };
    const service = new ScreeningService({ screening, projects, literature, events: store });
    const entry = await seedEntry(store, project.id, "Reviewer Paper");
    await expect(
      service.decide("2002", project.id, entry.id, { stage: "title_abstract", decision: "include" }),
    ).rejects.toMatchObject({ status: 403 });

    await service.setCriteria(OWNER, project.id, { reviewerUids: ["2002"] });
    const decided = await service.decide("2002", project.id, entry.id, {
      stage: "title_abstract",
      decision: "include",
    });
    expect(decided.decision.reviewerUid).toBe("2002");
  });

  it("resolves entries by citeKey/DOI and rejects unknown references", async () => {
    const { service, project, store } = await setup();
    const entry = await seedEntry(store, project.id, "Keyed Paper");
    const byKey = await service.decide(OWNER, project.id, entry.citeKey, {
      stage: "title_abstract",
      decision: "include",
    });
    expect(byKey.decision.literatureId).toBe(entry.id);
    await expect(
      service.decide(OWNER, project.id, "does-not-exist", {
        stage: "title_abstract",
        decision: "include",
      }),
    ).rejects.toMatchObject({ status: 404 });
  });

  it("lists decisions and filters by literature id", async () => {
    const { service, project, store } = await setup();
    const first = await seedEntry(store, project.id, "First");
    const second = await seedEntry(store, project.id, "Second");
    await service.decide(OWNER, project.id, first.id, {
      stage: "title_abstract",
      decision: "include",
    });
    await service.decide(OWNER, project.id, second.id, {
      stage: "title_abstract",
      decision: "include",
    });
    const all = await service.listDecisions(OWNER, project.id);
    expect(all.decisions).toHaveLength(2);
    const filtered = await service.listDecisions(OWNER, project.id, first.id);
    expect(filtered.decisions).toHaveLength(1);
    expect(filtered.decisions[0]?.literatureId).toBe(first.id);
  });
});

describe("ScreeningService quality appraisal", () => {
  it("upserts dimension scores and the overall score onto the entry", async () => {
    const { service, project, store } = await setup();
    const entry = await seedEntry(store, project.id, "Quality Paper");
    const { quality } = await service.upsertQuality(OWNER, project.id, entry.id, {
      dimensions: { randomization: 4, blinding: 3 },
      overall: 4,
      notes: "ok",
    });
    expect(quality.dimensions).toEqual({ randomization: 4, blinding: 3 });
    expect(quality.reviewerUid).toBe(OWNER);
    const stored = await store.get(OWNER, project.id, entry.id);
    expect(stored?.qualityScore).toBe(4);

    const listed = await service.listQuality(OWNER, project.id);
    expect(listed.quality).toHaveLength(1);

    await expect(
      service.upsertQuality(OWNER, project.id, entry.id, { dimensions: { r: 9 } }),
    ).rejects.toMatchObject({ status: 422 });
    await expect(
      service.upsertQuality(OWNER, project.id, entry.id, { dimensions: {} }),
    ).rejects.toMatchObject({ status: 422 });
  });
});

describe("PRISMA flow", () => {
  it("computes stage-aware PRISMA counts from decisions", async () => {
    const { service, project, store } = await setup();
    const included = await seedEntry(store, project.id, "Included");
    const excluded = await seedEntry(store, project.id, "Excluded");
    const titleOnly = await seedEntry(store, project.id, "Title only");
    await seedEntry(store, project.id, "Unscreened");

    await service.decide(OWNER, project.id, included.id, {
      stage: "title_abstract",
      decision: "include",
    });
    await service.decide(OWNER, project.id, included.id, {
      stage: "full_text",
      decision: "include",
    });
    await service.decide(OWNER, project.id, excluded.id, {
      stage: "title_abstract",
      decision: "include",
    });
    await service.decide(OWNER, project.id, excluded.id, {
      stage: "full_text",
      decision: "exclude",
      reason: "no control group",
    });
    await service.decide(OWNER, project.id, titleOnly.id, {
      stage: "title_abstract",
      decision: "include",
    });

    const result = await service.prisma(OWNER, project.id);
    expect(result.prisma).toEqual({
      identified: 4,
      deduplicated: 4,
      screened: 3,
      included: 2,
      excluded: 1,
      fullTextAssessed: 2,
      fullTextExcluded: 1,
      awaiting: 1,
    });
    expect(result.breakdown["full_text:exclude"]).toBe(1);
    expect(result.breakdown["title_abstract:include"]).toBe(3);
  });

  it("computes PRISMA invariants directly (pure function)", async () => {
    const entries = [{ id: "a" }, { id: "b" }] as unknown as AcademicLiteratureEntry[];
    const decisions: ScreeningDecision[] = [
      {
        id: "d1",
        uid: OWNER,
        projectId: "p",
        literatureId: "a",
        stage: "full_text",
        decision: "include",
        reviewerUid: OWNER,
        createdAt: 1,
      },
    ];
    const flow = computePrisma(entries, decisions);
    expect(flow.identified).toBe(2);
    expect(flow.included).toBe(1);
    expect(flow.awaiting).toBe(1);
    expect(flow.included + flow.excluded + flow.awaiting).toBe(flow.identified);
    expect(decisionBreakdown(decisions)).toEqual({ "full_text:include": 1 });
  });
});
