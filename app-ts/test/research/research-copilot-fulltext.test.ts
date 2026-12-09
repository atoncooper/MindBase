import { describe, expect, it } from "vitest";
import type { LiteratureClient } from "../../src/clients/literature-client.js";
import { MemoryAcademicStore } from "../../src/repository/memory/academic.js";
import {
  ResearchCopilotService,
  type ResearchCopilotGenerator,
} from "../../src/services/research/research-copilot.js";

/**
 * Full-text aware literature summaries (plan/1.0.29):
 * - stored full text is used directly (informationLevel="full_text",
 *   basedOnAbstracts=false, fullTextSource/fullTextChars);
 * - otherwise a DOI triggers an open-access fetch whose result is written back
 *   before the prompt is built;
 * - a fetch miss/failure falls back to the plan/1.0.28 abstract path, then metadata;
 * - the prompt clips full text to 40000 chars and explicitly forbids fabrication;
 * - batch calls reuse the same layering and persist the card; cached rows derive
 *   full_text from the persisted entry flags even though list rows omit the body.
 */

const UID = "1001";
const FULL_REPLY = { problem: "P", method: "M", findings: "F", limitations: "L", relevance: "R" };
const STORED_TEXT = "Stored full text about federated learning and privacy budgets.";
const FETCHED_TEXT = "Fetched full text from an open-access repository copy.";

type FullTextReply = { text: string; source: string; url: string } | null | Error;

interface ClientMap {
  fullText: Record<string, FullTextReply>;
  abstract?: Record<string, { abstract: string; source: "crossref" | "openalex" | "europepmc" | "semantic_scholar" } | null>;
}

function fakeClient(map: ClientMap) {
  const calls: string[] = [];
  const lookupWorkFullText = async (doi: string) => {
    calls.push("full:" + doi);
    const reply = map.fullText[doi];
    if (reply instanceof Error) throw reply;
    return reply ?? null;
  };
  const lookupWorkAbstract = async (doi: string) => {
    calls.push("abstract:" + doi);
    return map.abstract?.[doi] ?? null;
  };
  const client: Pick<LiteratureClient, "lookupDoi" | "lookupWorkAbstract" | "lookupWorkFullText"> = {
    lookupDoi: async () => null,
    lookupWorkAbstract,
    lookupWorkFullText,
  };
  return { client, calls };
}

interface SetupOptions {
  client?: Pick<LiteratureClient, "lookupDoi" | "lookupWorkAbstract" | "lookupWorkFullText">;
}

async function setup(options: SetupOptions = {}) {
  const store = new MemoryAcademicStore();
  const project = await store.create(UID, {
    title: "全文总结测试",
    researchQuestion: "全文能否提升速读卡质量？",
  });
  const stored = await store.add(UID, project.id, {
    title: "Stored Full Text Paper",
    authors: ["San Zhang"],
    year: 2024,
    doi: "10.1000/stored",
    fullText: STORED_TEXT,
    fullTextAt: 111,
    fullTextSource: "unpaywall",
    fullTextUrl: "https://repo.test/stored.pdf",
  });
  const fetchable = await store.add(UID, project.id, {
    title: "Fetchable Paper",
    authors: ["Li Si"],
    year: 2023,
    doi: "10.1000/fetch",
    abstract: "Old abstract that should be superseded by the full text.",
  });
  const abstractOnly = await store.add(UID, project.id, {
    title: "Abstract Only Paper",
    authors: ["Wang Wu"],
    year: 2022,
    doi: "10.1000/abs",
    abstract: "Existing abstract text.",
  });
  const missNoAbstract = await store.add(UID, project.id, {
    title: "Miss No Abstract Paper",
    authors: ["Zhao Liu"],
    year: 2021,
    doi: "10.1000/miss",
  });
  const noDoi = await store.add(UID, project.id, { title: "No DOI Paper", authors: ["Qian Qi"] });

  const prompts: string[] = [];
  const generate: ResearchCopilotGenerator = async (args) => {
    prompts.push(args.prompt);
    return FULL_REPLY;
  };
  const service = new ResearchCopilotService({
    projects: store,
    literature: store,
    documents: store,
    generate,
    enabled: true,
    ...(options.client ? { client: options.client } : {}),
  });
  return {
    store,
    project,
    service,
    prompts,
    stored: stored.entry,
    fetchable: fetchable.entry,
    abstractOnly: abstractOnly.entry,
    missNoAbstract: missNoAbstract.entry,
    noDoi: noDoi.entry,
  };
}

describe("literature summary full-text layering", () => {
  it("uses a stored full text directly, without any lookup", async () => {
    const fake = fakeClient({ fullText: { "10.1000/stored": new Error("must not look up") } });
    const { service, project, stored, prompts } = await setup({ client: fake.client });

    const result = await service.literatureSummary(UID, project.id, stored.id);

    expect(fake.calls).toEqual([]);
    expect(result).toMatchObject({
      literatureId: stored.id,
      informationLevel: "full_text",
      basedOnAbstracts: false,
      fullTextSource: "unpaywall",
      fullTextChars: STORED_TEXT.length,
    });
    expect(prompts[0]).toContain(STORED_TEXT);
    expect(prompts[0]).toContain("必须基于全文总结");
    expect(prompts[0]).toContain("不得编造");
  });

  it("fetches an open-access full text before the abstract, writes it back and grounds the prompt", async () => {
    const fake = fakeClient({
      fullText: {
        "10.1000/fetch": { text: FETCHED_TEXT, source: "openalex", url: "https://oa.test/fetch.pdf" },
      },
    });
    const { service, project, store, fetchable, prompts } = await setup({ client: fake.client });

    const result = await service.literatureSummary(UID, project.id, fetchable.id);

    expect(fake.calls).toEqual(["full:10.1000/fetch"]);
    expect(result).toMatchObject({
      informationLevel: "full_text",
      basedOnAbstracts: false,
      fullTextSource: "openalex",
      fullTextChars: FETCHED_TEXT.length,
    });
    expect(prompts[0]).toContain(FETCHED_TEXT);
    const stored = await store.get(UID, project.id, fetchable.id);
    expect(stored?.fullText).toBe(FETCHED_TEXT);
    expect(stored?.fullTextSource).toBe("openalex");
    expect(stored?.fullTextUrl).toBe("https://oa.test/fetch.pdf");
    expect(stored?.fullTextAt).toBeGreaterThan(0);
  });

  it("falls back to the abstract when the full-text fetch misses or throws", async () => {
    const missFake = fakeClient({
      fullText: { "10.1000/miss": null },
      abstract: { "10.1000/miss": { abstract: "Recovered abstract.", source: "europepmc" } },
    });
    const missSetup = await setup({ client: missFake.client });
    const missResult = await missSetup.service.literatureSummary(
      UID,
      missSetup.project.id,
      missSetup.missNoAbstract.id,
    );
    expect(missFake.calls).toEqual(["full:10.1000/miss", "abstract:10.1000/miss"]);
    expect(missResult).toMatchObject({
      informationLevel: "abstract",
      basedOnAbstracts: true,
      abstractSource: "europepmc",
    });
    expect(missResult.fullTextSource).toBeUndefined();
    expect(missResult.fullTextChars).toBeUndefined();

    const throwFake = fakeClient({
      fullText: { "10.1000/miss": new Error("network down") },
      abstract: { "10.1000/miss": null },
    });
    const throwSetup = await setup({ client: throwFake.client });
    const throwResult = await throwSetup.service.literatureSummary(
      UID,
      throwSetup.project.id,
      throwSetup.missNoAbstract.id,
    );
    expect(throwFake.calls).toEqual(["full:10.1000/miss", "abstract:10.1000/miss"]);
    expect(throwResult.informationLevel).toBe("metadata");
  });

  it("does not look up an entry whose abstract already exists once the full-text fetch misses", async () => {
    const fake = fakeClient({ fullText: { "10.1000/abs": null } });
    const { service, project, abstractOnly, prompts } = await setup({ client: fake.client });

    const result = await service.literatureSummary(UID, project.id, abstractOnly.id);

    expect(fake.calls).toEqual(["full:10.1000/abs"]);
    expect(result).toMatchObject({ informationLevel: "abstract", basedOnAbstracts: true });
    expect(prompts[0]).toContain("Existing abstract text.");
  });

  it("clips the full text prompt at 40000 chars (tail never reaches the model)", async () => {
    const store = new MemoryAcademicStore();
    const project = await store.create(UID, { title: "截断" });
    const tail = "TAIL_MARKER_NOT_IN_PROMPT";
    const entry = await store.add(UID, project.id, {
      title: "Long Full Text Paper",
      doi: "10.1000/long",
      fullText: "a".repeat(45_000) + tail,
      fullTextAt: 1,
      fullTextSource: "arxiv",
    });
    const prompts: string[] = [];
    const service = new ResearchCopilotService({
      projects: store,
      literature: store,
      documents: store,
      generate: async (args) => {
        prompts.push(args.prompt);
        return FULL_REPLY;
      },
      enabled: true,
    });

    const result = await service.literatureSummary(UID, project.id, entry.entry.id);

    expect(result).toMatchObject({ informationLevel: "full_text", fullTextChars: 45_000 + tail.length });
    expect(prompts[0]).toContain("…（后文已截断）");
    expect(prompts[0]).not.toContain(tail);
  });

  it("batch summaries load the full-text body from the list projection and persist the card", async () => {
    const { service, project, store, stored, abstractOnly } = await setup();

    // Repository list rows are the lightweight projection (plan/1.0.29).
    const rows = await store.list(UID, project.id);
    const storedRow = rows.find((row) => row.id === stored.id);
    expect(storedRow).toBeDefined();
    expect((storedRow as { fullText?: string }).fullText).toBeUndefined();
    expect(storedRow?.hasFullText).toBe(true);
    expect(storedRow?.fullTextChars).toBe(STORED_TEXT.length);

    const result = await service.summarizeLiteratureBatch(UID, project.id, {
      literatureIds: [stored.id, abstractOnly.id],
    });

    expect(result.failed).toEqual([]);
    const storedSummary = result.summaries.find((item) => item.literatureId === stored.id)!;
    const abstractSummary = result.summaries.find((item) => item.literatureId === abstractOnly.id)!;
    expect(storedSummary).toMatchObject({
      informationLevel: "full_text",
      basedOnAbstracts: false,
      fullTextSource: "unpaywall",
      fullTextChars: STORED_TEXT.length,
      cached: false,
    });
    expect(abstractSummary).toMatchObject({ informationLevel: "abstract", cached: false });
    const persisted = await store.get(UID, project.id, stored.id);
    expect(persisted?.aiSummary).toContain("研究问题：P");
  });

  it("cached batch rows derive full_text from the persisted entry flags", async () => {
    const { service, project, store, stored } = await setup();
    await store.update(UID, project.id, stored.id, { aiSummary: "研究问题：旧", aiSummaryAt: 222 });

    const result = await service.summarizeLiteratureBatch(UID, project.id, { literatureIds: [stored.id] });

    expect(result.summaries[0]).toMatchObject({
      cached: true,
      informationLevel: "full_text",
      basedOnAbstracts: false,
      fullTextSource: "unpaywall",
      fullTextChars: STORED_TEXT.length,
    });
  });
});
