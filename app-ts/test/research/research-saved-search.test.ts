import { afterEach, describe, expect, it } from "vitest";
import type {
  LiteratureClient,
  LiteratureHit,
  LiteratureSearchOptions,
} from "../../src/clients/literature-client.js";
import { MemoryAcademicStore } from "../../src/repository/memory/academic.js";
import { MemoryResearchScreeningStore } from "../../src/repository/memory/research-screening.js";
import { SavedSearchError, SavedSearchService } from "../../src/services/research/saved-search.js";

/**
 * Saved literature searches (research P1 item 9) + library export (RIS/CSL).
 * Offline: the real memory academic store / memory screening store as the
 * repository doubles, a recording fake LiteratureClient, no network.
 */

const UID = "1001";

const HITS: LiteratureHit[] = [
  { source: "pubmed", title: "Graph Learning", authors: ["A B"], year: 2024, doi: "10.1/ABC" },
  { source: "openalex", title: "Second Paper", authors: ["C D"], year: 2023 },
];

class RecordingLiteratureClient implements LiteratureClient {
  readonly calls: Array<{ query: string; options?: LiteratureSearchOptions }> = [];
  hits: LiteratureHit[] = HITS;
  failure?: Error;

  async search(query: string, options?: LiteratureSearchOptions): Promise<LiteratureHit[]> {
    this.calls.push(options === undefined ? { query } : { query, options });
    if (this.failure) throw this.failure;
    return this.hits.map((hit) => ({ ...hit, authors: [...hit.authors] }));
  }

  async lookupDoi(): Promise<LiteratureHit | null> {
    return null;
  }
}

async function setup() {
  const store = new MemoryAcademicStore();
  const screening = new MemoryResearchScreeningStore();
  const project = await store.create(UID, { title: "Saved Search Project" });
  const client = new RecordingLiteratureClient();
  const service = new SavedSearchService({
    savedSearches: screening,
    projects: store,
    literature: store,
    client,
    events: store,
    defaultSources: ["pubmed", "openalex"],
    maxResults: 10,
  });
  return { store, screening, project, client, service };
}

afterEach(() => {
  // nothing global to restore: every test builds its own stores
});

describe("SavedSearchService CRUD", () => {
  it("creates, lists and removes a saved search", async () => {
    const { service, project } = await setup();
    const created = await service.create(UID, project.id, {
      name: "主题检索",
      query: "graph neural network",
      sources: ["pubmed", "semantic-scholar"],
      filters: { year: "2020-2024" },
    });
    expect(created.savedSearch.query).toBe("graph neural network");
    expect(created.savedSearch.sources).toEqual(["pubmed", "semantic_scholar"]);
    expect(created.savedSearch.resultCount).toBe(0);

    const listed = await service.list(UID, project.id);
    expect(listed.savedSearches.map((row) => row.id)).toContain(created.savedSearch.id);

    await service.remove(UID, created.savedSearch.id);
    const after = await service.list(UID, project.id);
    expect(after.savedSearches).toHaveLength(0);
  });

  it("rejects an empty name / query and invalid sources with 422", async () => {
    const { service, project } = await setup();
    await expect(service.create(UID, project.id, { name: "", query: "q" })).rejects.toMatchObject({
      status: 422,
    });
    await expect(service.create(UID, project.id, { name: "n", query: "" })).rejects.toMatchObject({
      status: 422,
    });
    await expect(
      service.create(UID, project.id, { name: "n", query: "q", sources: ["not-a-source"] }),
    ).rejects.toBeInstanceOf(SavedSearchError);
  });

  it("updates name/query/sources and rejects an empty patch", async () => {
    const { service, project } = await setup();
    const created = await service.create(UID, project.id, { name: "old", query: "old q" });
    const updated = await service.update(UID, created.savedSearch.id, {
      name: "new",
      sources: ["crossref"],
    });
    expect(updated.savedSearch.name).toBe("new");
    expect(updated.savedSearch.sources).toEqual(["crossref"]);
    await expect(service.update(UID, created.savedSearch.id, {})).rejects.toMatchObject({
      status: 422,
    });
  });

  it("hides another user's project behind a 404", async () => {
    const { service, project } = await setup();
    await expect(service.list("9999", project.id)).rejects.toMatchObject({ status: 404 });
  });
});

describe("SavedSearchService run", () => {
  it("re-runs with the stored expression and updates resultCount/lastRunAt", async () => {
    const { service, project, client } = await setup();
    const created = await service.create(UID, project.id, {
      name: "rerun",
      query: "deep learning",
      sources: ["pubmed"],
    });
    client.hits = HITS;
    const result = await service.run(UID, created.savedSearch.id, { limit: 5 });
    expect(result.total).toBe(2);
    expect(result.hits).toHaveLength(2);
    expect(result.savedSearch.resultCount).toBe(2);
    expect(result.savedSearch.lastRunAt).toBeTypeOf("number");
    expect(client.calls[0]).toEqual({
      query: "deep learning",
      options: { limit: 5, sources: ["pubmed"] },
    });
  });

  it("falls back to the configured default sources when the row has none", async () => {
    const { service, project, client } = await setup();
    const created = await service.create(UID, project.id, { name: "defaults", query: "q1" });
    await service.run(UID, created.savedSearch.id, {});
    expect(client.calls[0]?.options?.sources).toEqual(["pubmed", "openalex"]);
  });

  it("maps a client failure to a 502 domain error", async () => {
    const { service, project, client } = await setup();
    const created = await service.create(UID, project.id, { name: "fail", query: "q" });
    client.failure = new Error("upstream down");
    await expect(service.run(UID, created.savedSearch.id, {})).rejects.toMatchObject({
      status: 502,
    });
  });

  it("404s for an unknown saved search", async () => {
    const { service } = await setup();
    await expect(service.run(UID, "missing", {})).rejects.toMatchObject({ status: 404 });
  });
});

describe("SavedSearchService multi-source search", () => {
  it("searches the project with defaults and can persist the expression", async () => {
    const { service, project, client } = await setup();
    const result = await service.searchProject(UID, project.id, {
      q: "transformer",
      save: "true",
      name: "transformer search",
      limit: "3",
    });
    expect(result.total).toBe(2);
    expect(result.savedSearch?.name).toBe("transformer search");
    expect(client.calls[0]?.options?.sources).toEqual(["pubmed", "openalex"]);
    expect(client.calls[0]?.options?.limit).toBe(3);
    const listed = await service.list(UID, project.id);
    expect(listed.savedSearches.map((row) => row.id)).toContain(result.savedSearch?.id);
  });

  it("accepts a comma-separated source list in the global search body", async () => {
    const { service, client } = await setup();
    const result = await service.searchGlobal(UID, {
      q: "crispr",
      sources: "europepmc,arxiv",
    });
    expect(result.hits).toHaveLength(2);
    expect(client.calls[0]?.options?.sources).toEqual(["europepmc", "arxiv"]);
  });
});

describe("SavedSearchService library export", () => {
  it("exports RIS with the mapped fields", async () => {
    const { service, project, store } = await setup();
    await store.add(UID, project.id, {
      title: "Cited Paper",
      authors: ["San Zhang"],
      year: 2024,
      venue: "Nature",
      doi: "10.1000/abc",
      url: "https://doi.org/10.1000/abc",
      abstract: "line1" + String.fromCharCode(10) + "line2",
      tags: ["graph"],
    });
    const ris = await service.exportLibrary(UID, project.id, "ris");
    expect(ris.format).toBe("ris");
    expect(ris.filename).toBe("library.ris");
    expect(ris.text).toContain("TY  - JOUR");
    expect(ris.text).toContain("TI  - Cited Paper");
    expect(ris.text).toContain("AU  - San Zhang");
    expect(ris.text).toContain("PY  - 2024");
    expect(ris.text).toContain("DO  - 10.1000/abc");
    expect(ris.text).toContain("ER  - ");
  });

  it("exports CSL JSON and rejects an unknown format", async () => {
    const { service, project, store } = await setup();
    await store.add(UID, project.id, { title: "CSL Paper", authors: ["Alice Smith"], year: 2022 });
    const csl = await service.exportLibrary(UID, project.id, "csl");
    const parsed = JSON.parse(csl.text) as Array<Record<string, unknown>>;
    expect(parsed).toHaveLength(1);
    expect(parsed[0]?.title).toBe("CSL Paper");
    expect(parsed[0]?.type).toBe("article-journal");
    expect(parsed[0]?.author).toEqual([{ family: "Smith", given: "Alice" }]);
    await expect(service.exportLibrary(UID, project.id, "bibtex")).rejects.toMatchObject({
      status: 422,
    });
  });
});
