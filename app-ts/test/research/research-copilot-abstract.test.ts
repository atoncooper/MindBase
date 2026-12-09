import { describe, expect, it } from "vitest";
import type { LiteratureClient } from "../../src/clients/literature-client.js";
import { MemoryAcademicStore } from "../../src/repository/memory/academic.js";
import {
  ResearchCopilotService,
  type ResearchCopilotGenerator,
} from "../../src/services/research/research-copilot.js";

/**
 * Abstract auto-completion around literature summaries (plan/1.0.28):
 * - an entry with a blank abstract + DOI gets a best-effort DOI lookup before
 *   the prompt is built; a hit is written back to entry.abstract;
 * - results report informationLevel ("abstract" | "metadata") and
 *   abstractSource (only when THIS call auto-completed);
 * - the non-LLM enrich endpoint logic (enrichLiteratureAbstract) answers
 *   enriched=false + reason for every no-op case.
 */

const UID = "1001";
const FULL_REPLY = { problem: "P", method: "M", findings: "F", limitations: "L", relevance: "R" };
const RECOVERED = "Recovered abstract text.";

type LookupResult = { abstract: string; source: "crossref" | "openalex" | "europepmc" | "semantic_scholar" };

function fakeClient(result: LookupResult | null | Error) {
  const calls: string[] = [];
  const lookupWorkAbstract = async (doi: string) => {
    calls.push(doi);
    if (result instanceof Error) throw result;
    return result;
  };
  const client: Pick<LiteratureClient, "lookupDoi" | "lookupWorkAbstract"> = {
    lookupDoi: async () => null,
    lookupWorkAbstract,
  };
  return { calls, client };
}

interface SetupOptions {
  client?: Pick<LiteratureClient, "lookupDoi" | "lookupWorkAbstract">;
  enabled?: boolean;
}

async function setup(options: SetupOptions = {}) {
  const store = new MemoryAcademicStore();
  const project = await store.create(UID, {
    title: "摘要补全测试",
    researchQuestion: "摘要能否自动补全？",
  });
  const enrichable = await store.add(UID, project.id, {
    title: "Enrichable Paper",
    authors: ["San Zhang"],
    year: 2024,
    // scheme/uppercase DOI is normalized by the repository; the lookup must see the canonical form
    doi: "https://doi.org/10.1000/ABC",
    notes: "保留的阅读笔记",
  });
  const withAbstract = await store.add(UID, project.id, {
    title: "Abstract Paper",
    authors: ["Li Si"],
    year: 2023,
    doi: "10.2000/with",
    abstract: "Existing abstract text.",
  });
  const noDoi = await store.add(UID, project.id, {
    title: "No DOI Paper",
    authors: ["Wang Wu"],
    year: 2022,
  });

  const calls: string[] = [];
  const generate: ResearchCopilotGenerator = async (args) => {
    calls.push(args.prompt);
    return FULL_REPLY;
  };
  const service = new ResearchCopilotService({
    projects: store,
    literature: store,
    documents: store,
    generate,
    enabled: options.enabled ?? true,
    ...(options.client ? { client: options.client } : {}),
  });
  return {
    store,
    project,
    enrichable: enrichable.entry,
    withAbstract: withAbstract.entry,
    noDoi: noDoi.entry,
    service,
    prompts: calls,
  };
}

describe("literature summary abstract auto-completion", () => {
  it("completes a blank abstract from the DOI, writes it back and reports provenance", async () => {
    const fake = fakeClient({ abstract: RECOVERED, source: "openalex" });
    const { service, project, store, enrichable, prompts } = await setup({ client: fake.client });

    const result = await service.literatureSummary(UID, project.id, enrichable.id);

    expect(fake.calls).toEqual(["10.1000/abc"]);
    expect(result).toMatchObject({
      literatureId: enrichable.id,
      informationLevel: "abstract",
      abstractSource: "openalex",
      basedOnAbstracts: true,
    });
    // the prompt is built from the enriched entry, not the stored blank one
    expect(prompts[0]).toContain(RECOVERED);
    const stored = await store.get(UID, project.id, enrichable.id);
    expect(stored?.abstract).toBe(RECOVERED);
    // unrelated fields survive the write-back
    expect(stored?.notes).toBe("保留的阅读笔记");
  });

  it("does not look up or overwrite an entry that already has an abstract", async () => {
    const fake = fakeClient({ abstract: "Should not be used", source: "crossref" });
    const { service, project, withAbstract, prompts } = await setup({ client: fake.client });

    const result = await service.literatureSummary(UID, project.id, withAbstract.id);

    expect(fake.calls).toEqual([]);
    expect(result).toMatchObject({ informationLevel: "abstract" });
    expect(result.abstractSource).toBeUndefined();
    expect(prompts[0]).toContain("Existing abstract text.");
  });

  it("degrades to metadata when the entry has no DOI, no client or a lookup miss", async () => {
    const noDoiSetup = await setup({ client: fakeClient({ abstract: RECOVERED, source: "openalex" }).client });
    const noDoiResult = await noDoiSetup.service.literatureSummary(
      UID,
      noDoiSetup.project.id,
      noDoiSetup.noDoi.id,
    );
    expect(noDoiResult).toMatchObject({ informationLevel: "metadata" });
    expect(noDoiResult.abstractSource).toBeUndefined();

    const missFake = fakeClient(null);
    const missSetup = await setup({ client: missFake.client });
    const missResult = await missSetup.service.literatureSummary(
      UID,
      missSetup.project.id,
      missSetup.enrichable.id,
    );
    expect(missResult.informationLevel).toBe("metadata");
    expect(missFake.calls).toEqual(["10.1000/abc"]);
    expect((await missSetup.store.get(UID, missSetup.project.id, missSetup.enrichable.id))?.abstract).toBeUndefined();

    const noClient = await setup();
    const noClientResult = await noClient.service.literatureSummary(
      UID,
      noClient.project.id,
      noClient.enrichable.id,
    );
    expect(noClientResult.informationLevel).toBe("metadata");
  });

  it("never fails the summary when the lookup throws", async () => {
    const fake = fakeClient(new Error("network down"));
    const { service, project, store, enrichable } = await setup({ client: fake.client });

    const result = await service.literatureSummary(UID, project.id, enrichable.id);

    expect(result.informationLevel).toBe("metadata");
    expect(result.problem).toBe("P");
    expect((await store.get(UID, project.id, enrichable.id))?.abstract).toBeUndefined();
  });

  it("persist=true still writes the card after an auto-completed abstract", async () => {
    const fake = fakeClient({ abstract: RECOVERED, source: "europepmc" });
    const { service, project, store, enrichable } = await setup({ client: fake.client });

    const result = await service.literatureSummary(UID, project.id, enrichable.id, { persist: true });

    const stored = await store.get(UID, project.id, enrichable.id);
    expect(stored?.abstract).toBe(RECOVERED);
    expect(stored?.aiSummary).toContain("研究问题：P");
    expect(stored?.aiSummaryAt).toBe(result.generatedAt);
  });

  it("batch summaries auto-complete each entry and report per-row levels", async () => {
    const fake = fakeClient({ abstract: RECOVERED, source: "semantic_scholar" });
    const { service, project, store, enrichable } = await setup({ client: fake.client });

    const result = await service.summarizeLiteratureBatch(UID, project.id, { limit: 10 });

    expect(result.failed).toEqual([]);
    expect(result.summaries).toHaveLength(3);
    const enrichRow = result.summaries.find((item) => item.literatureId === enrichable.id)!;
    const abstractRow = result.summaries.find((item) => item.title === "Abstract Paper")!;
    const noDoiRow = result.summaries.find((item) => item.title === "No DOI Paper")!;
    expect(enrichRow).toMatchObject({ informationLevel: "abstract", abstractSource: "semantic_scholar", cached: false });
    expect(abstractRow).toMatchObject({ informationLevel: "abstract", cached: false });
    expect(abstractRow.abstractSource).toBeUndefined();
    expect(noDoiRow).toMatchObject({ informationLevel: "metadata", cached: false });
    expect(fake.calls).toEqual(["10.1000/abc"]);
    expect((await store.get(UID, project.id, enrichable.id))?.abstract).toBe(RECOVERED);
  });

  it("cached batch rows derive informationLevel from the stored entry", async () => {
    const { service, project, store, withAbstract, noDoi } = await setup();
    await store.update(UID, project.id, withAbstract.id, { aiSummary: "研究问题：旧", aiSummaryAt: 111 });
    await store.update(UID, project.id, noDoi.id, { aiSummary: "研究问题：旧", aiSummaryAt: 222 });

    const result = await service.summarizeLiteratureBatch(UID, project.id, {
      literatureIds: [withAbstract.id, noDoi.id],
    });

    const abstractRow = result.summaries.find((item) => item.literatureId === withAbstract.id)!;
    const noDoiRow = result.summaries.find((item) => item.literatureId === noDoi.id)!;
    expect(abstractRow).toMatchObject({ cached: true, informationLevel: "abstract" });
    expect(noDoiRow).toMatchObject({ cached: true, informationLevel: "metadata" });
    expect(abstractRow.abstractSource).toBeUndefined();
    expect(noDoiRow.abstractSource).toBeUndefined();
  });
});

describe("enrichLiteratureAbstract (non-LLM endpoint logic)", () => {
  it("fetches and stores an abstract, answering the enriched contract", async () => {
    const fake = fakeClient({ abstract: RECOVERED, source: "crossref" });
    const { service, project, store, enrichable } = await setup({ client: fake.client });

    const result = await service.enrichLiteratureAbstract(UID, project.id, "10.1000/abc");

    expect(result).toEqual({
      literatureId: enrichable.id,
      citeKey: enrichable.citeKey,
      title: enrichable.title,
      abstract: RECOVERED,
      source: "crossref",
      enriched: true,
    });
    expect((await store.get(UID, project.id, enrichable.id))?.abstract).toBe(RECOVERED);
  });

  it("answers enriched=false with a reason for every no-op case", async () => {
    const fake = fakeClient({ abstract: RECOVERED, source: "openalex" });
    const { service, project, enrichable, withAbstract, noDoi } = await setup({ client: fake.client });

    const already = await service.enrichLiteratureAbstract(UID, project.id, withAbstract.id);
    expect(already).toMatchObject({
      literatureId: withAbstract.id,
      abstract: "Existing abstract text.",
      enriched: false,
      reason: "已有摘要",
    });
    expect(already.source).toBeUndefined();

    const noDoiResult = await service.enrichLiteratureAbstract(UID, project.id, noDoi.id);
    expect(noDoiResult).toMatchObject({ enriched: false, reason: expect.stringContaining("DOI") });

    const missFake = fakeClient(null);
    const missSetup = await setup({ client: missFake.client });
    const miss = await missSetup.service.enrichLiteratureAbstract(
      UID,
      missSetup.project.id,
      missSetup.enrichable.id,
    );
    expect(miss).toMatchObject({ enriched: false, reason: "未能从外部来源补全摘要" });

    const noClient = await setup();
    const unconfigured = await noClient.service.enrichLiteratureAbstract(
      UID,
      noClient.project.id,
      noClient.enrichable.id,
    );
    expect(unconfigured).toMatchObject({ enriched: false, reason: "未配置文献摘要来源" });

    // the fake client was never asked for the no-op rows
    expect(fake.calls.every((doi) => doi === "10.1000/abc")).toBe(true);
    expect(enrichable.doi).toBe("10.1000/abc");
  });

  it("answers 404 for unknown project/literature and 400 for a blank ref", async () => {
    const { service, project } = await setup();
    await expect(
      service.enrichLiteratureAbstract(UID, "missing-project", "x"),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      service.enrichLiteratureAbstract(UID, project.id, "missing-ref"),
    ).rejects.toMatchObject({ status: 404 });
    await expect(service.enrichLiteratureAbstract(UID, project.id, "  ")).rejects.toMatchObject({
      status: 400,
    });
  });
});

describe("academic literature abstract patch mapping", () => {
  it("updates entry.abstract without touching the other persisted fields", async () => {
    const store = new MemoryAcademicStore();
    const project = await store.create(UID, { title: "映射" });
    const added = await store.add(UID, project.id, {
      title: "Paper",
      abstract: "old abstract",
      notes: "note",
      aiSummary: "研究问题：Q",
      aiSummaryAt: 123,
    });
    const patched = await store.update(UID, project.id, added.entry.id, { abstract: "new abstract" });
    expect(patched).toMatchObject({
      abstract: "new abstract",
      notes: "note",
      aiSummary: "研究问题：Q",
      aiSummaryAt: 123,
    });
    const listed = await store.list(UID, project.id);
    expect(listed.find((entry) => entry.id === added.entry.id)?.abstract).toBe("new abstract");
  });
});
