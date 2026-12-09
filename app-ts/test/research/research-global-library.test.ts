import Fastify, { type FastifyInstance } from "fastify";
import { describe, expect, it } from "vitest";
import { runWithRequestContext } from "../../src/context/request-context.js";
import { MemoryAcademicStore } from "../../src/repository/memory/academic.js";
import {
  GlobalLibraryService,
  detectLibraryFormat,
  parseBibtex,
  parseCsl,
  parseLibraryText,
  parseRis,
} from "../../src/services/research/global-library.js";
import { registerAcademicLibraryRoutes } from "../../src/transport/http/routes/academic-library.js";

/**
 * Global literature library (research P1 item 12): BibTeX/RIS/CSL parsing,
 * cross-project aggregation + dedupe, import/export and copy. Offline: the real
 * memory academic store is the repository double; no network.
 */

const UID = "1001";
const OTHER = "9999";

// ---------------------------------------------------------------------------
// Parsers
// ---------------------------------------------------------------------------

const BIBTEX = [
  "@article{zhang2024,",
  "  title = {Graph {Neural} Networks},",
  "  author = {Zhang, San and Li, Si},",
  "  year = {2024},",
  "  journal = {Journal of Graphs},",
  "  doi = {https://doi.org/10.1000/ABC},",
  "  url = {https://example.com/gnn},",
  "  abstract = {An {important} abstract}",
  "}",
  "@comment{this entry is skipped}",
  "@book{untitled, author = {X Y}}",
].join("\n");

const CSL = JSON.stringify([
  {
    id: "uuid-1",
    "citation-key": "wang2023",
    title: "Deep Learning",
    author: [{ family: "Wang", given: "Wu" }, { literal: "OpenAI" }],
    issued: { "date-parts": [[2023, 5]] },
    "container-title": "Nature",
    DOI: "https://doi.org/10.2000/CSL",
    URL: "https://example.org/dl",
    abstract: "csl abstract",
  },
  { id: "uuid-2", title: "  " },
]);

const RIS = [
  "TY  - JOUR",
  "TI  - Systematic Review Methods",
  "AU  - Smith, John",
  "AU  - Doe, Jane",
  "PY  - 2022",
  "JO  - Research Synthesis Methods",
  "DO  - 10.3000/RIS",
  "UR  - https://example.net/ris",
  "AB  - First line of the abstract",
  "      continued on a wrapped line.",
  "KW  - review",
  "ER  - ",
  "",
  "TY  - CONF",
  "TI  - Conference Paper",
  "AU  - Lee, Kim",
  "PY  - 2021/06/01",
  "T2  - Proceedings of X",
  "ER  - ",
].join("\r\n");

describe("global library parsers", () => {
  it("parses BibTeX entries with nested braces and Last, First authors", () => {
    const entries = parseBibtex(BIBTEX);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      citeKey: "zhang2024",
      title: "Graph Neural Networks",
      authors: ["San Zhang", "Si Li"],
      year: 2024,
      venue: "Journal of Graphs",
      doi: "10.1000/abc",
      url: "https://example.com/gnn",
      abstract: "An important abstract",
    });
    expect(detectLibraryFormat(BIBTEX)).toBe("bibtex");
  });

  it("parses CSL-JSON arrays and {items:[...]} wrappers", () => {
    const entries = parseCsl(CSL);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      citeKey: "wang2023",
      title: "Deep Learning",
      authors: ["Wu Wang", "OpenAI"],
      year: 2023,
      venue: "Nature",
      doi: "10.2000/csl",
      url: "https://example.org/dl",
      abstract: "csl abstract",
    });
    const wrapped = parseCsl(JSON.stringify({ items: JSON.parse(CSL) }));
    expect(wrapped).toHaveLength(1);
    expect(detectLibraryFormat(CSL)).toBe("csl");
  });

  it("parses RIS records with folded continuation lines", () => {
    const entries = parseRis(RIS);
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({
      title: "Systematic Review Methods",
      authors: ["Smith, John", "Doe, Jane"],
      year: 2022,
      venue: "Research Synthesis Methods",
      doi: "10.3000/ris",
      url: "https://example.net/ris",
      abstract: "First line of the abstract continued on a wrapped line.",
    });
    expect(entries[1]).toMatchObject({
      title: "Conference Paper",
      authors: ["Lee, Kim"],
      year: 2021,
      venue: "Proceedings of X",
    });
    expect(detectLibraryFormat(RIS)).toBe("ris");
  });

  it("auto-detects the format and rejects unknown/garbage payloads", () => {
    expect(parseLibraryText(BIBTEX).format).toBe("bibtex");
    expect(parseLibraryText(CSL).format).toBe("csl");
    expect(parseLibraryText(RIS).format).toBe("ris");
    expect(detectLibraryFormat("just some prose")).toBeNull();
    expect(() => parseLibraryText("just some prose")).toThrowError(/无法识别/);
    expect(() => parseLibraryText("   ")).toThrowError(/不能为空/);
    // explicit format that does not match the payload
    expect(() => parseLibraryText(BIBTEX, "ris")).toThrowError(/未能解析/);
  });
});

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

async function setup() {
  const store = new MemoryAcademicStore();
  const alpha = await store.create(UID, { title: "Alpha" });
  const beta = await store.create(UID, { title: "Beta" });
  const archived = await store.create(UID, { title: "Archived" });
  const aGraph = (
    await store.add(UID, alpha.id, {
      title: "Graph Neural Networks",
      authors: ["San Zhang"],
      year: 2024,
      doi: "https://doi.org/10.1000/XYZ",
      tags: ["alpha"],
    })
  ).entry;
  const aTitleOnly = (
    await store.add(UID, alpha.id, {
      title: "Title Only Paper",
      authors: ["A B"],
      year: 2023,
      tags: ["a"],
    })
  ).entry;
  await store.add(UID, alpha.id, { title: "Shared By Title", authors: ["C D"], year: 2022 });
  const bGraph = (
    await store.add(UID, beta.id, {
      title: "Graph Neural Networks",
      authors: ["San Zhang"],
      year: 2024,
      doi: "10.1000/xyz",
      tags: ["beta"],
    })
  ).entry;
  await store.setVerified(UID, beta.id, bGraph.id, true);
  await store.add(UID, beta.id, { title: "Shared By Title", authors: ["C D"], year: 2022 });
  const bUnique = (
    await store.add(UID, beta.id, {
      title: "Unique Beta Paper",
      authors: ["E F"],
      year: 2020,
      doi: "10.1000/beta",
    })
  ).entry;
  await store.add(UID, archived.id, { title: "Archived Paper", authors: ["G H"], year: 2019 });
  await store.setArchived(UID, archived.id, Date.now());
  const service = new GlobalLibraryService({ projects: store, literature: store });
  return {
    store,
    service,
    alpha,
    beta,
    archived,
    aGraph,
    aTitleOnly,
    bGraph,
    bUnique,
  };
}

describe("GlobalLibraryService.list", () => {
  it("aggregates all projects, dedupes by DOI or title+year and skips archived", async () => {
    const { service, alpha, beta } = await setup();
    const view = await service.list(UID);
    expect(view.total).toBe(4);
    expect(view.entries).toHaveLength(4);
    expect(view.projects.map((project) => project.id).sort()).toEqual([alpha.id, beta.id].sort());
    expect(view.projects.every((project) => project.count === 3)).toBe(true);

    const graph = view.entries.find((entry) => entry.title === "Graph Neural Networks");
    expect(graph).toBeDefined();
    // representative row/project identifiers for the web copy action
    expect(graph?.id).toBeTruthy();
    expect(graph?.projectId).toBeTruthy();
    expect(graph?.projectTitle).toBeTruthy();
    expect(graph?.doi).toBe("10.1000/xyz");
    expect(graph?.verified).toBe(true);
    expect([...(graph?.projectIds ?? [])].sort()).toEqual([alpha.id, beta.id].sort());
    expect(graph?.tags?.sort()).toEqual(["alpha", "beta"]);

    const shared = view.entries.find((entry) => entry.title === "Shared By Title");
    expect(shared?.projectIds).toHaveLength(2);
    expect(view.entries.some((entry) => entry.title === "Archived Paper")).toBe(false);
    expect(view.entries.some((entry) => entry.title === "Unique Beta Paper")).toBe(true);
  });

  it("returns an empty view for a user without projects", async () => {
    const { service } = await setup();
    expect(await service.list(OTHER)).toEqual({ entries: [], total: 0, projects: [] });
  });

  it("filters by keyword/source project and paginates with the total intact", async () => {
    const { service, alpha, beta } = await setup();
    const byKeyword = await service.list(UID, { q: "graph" });
    expect(byKeyword.total).toBe(1);
    expect(byKeyword.entries.map((entry) => entry.title)).toEqual(["Graph Neural Networks"]);

    const byProject = await service.list(UID, { projectId: alpha.id });
    expect(byProject.total).toBe(3);
    expect(byProject.entries.every((entry) => entry.projectIds.includes(alpha.id))).toBe(true);

    const page = await service.list(UID, { limit: 2, offset: 2 });
    expect(page.total).toBe(4);
    expect(page.entries).toHaveLength(2);
    // the default (unpaginated) call still returns everything
    expect((await service.list(UID)).entries).toHaveLength(4);
    // duplicate source project ids are fine: the filter uses the merged provenance
    expect((await service.list(UID, { projectId: beta.id })).total).toBe(3);
  });
});

describe("GlobalLibraryService.import", () => {
  it("imports BibTeX with auto detection and reports duplicates on re-import", async () => {
    const { service, store, alpha } = await setup();
    const content = [
      "@article{new2024, title = {New Imported Paper}, author = {New, Author}, year = {2024}, journal = {J}, doi = {10.9999/import}},",
      "@article{zhang2024, title = {Graph Neural Networks}, author = {San Zhang}, year = {2024}, doi = {10.1000/xyz}}",
    ].join("\n");
    const result = await service.import(UID, { projectId: alpha.id, content });
    expect(result).toMatchObject({ format: "bibtex", imported: 1, duplicates: 1, total: 2 });

    const entries = await store.list(UID, alpha.id);
    const imported = entries.find((entry) => entry.title === "New Imported Paper");
    expect(imported).toMatchObject({ source: "bibtex", doi: "10.9999/import" });
    expect(imported?.authors).toEqual(["Author New"]);

    const again = await service.import(UID, { projectId: alpha.id, content });
    expect(again).toMatchObject({ imported: 0, duplicates: 2, skipped: 2 });

    // web client field name: the same payload posts "text" instead of "content"
    const viaText = await service.import(UID, {
      projectId: alpha.id,
      format: "bibtex",
      text: "@article{text2025, title = {Text Alias}, author = {T A}, year = {2025}}",
    });
    expect(viaText).toMatchObject({ format: "bibtex", imported: 1, skipped: 0 });
  });

  it("imports RIS (source=manual) and CSL content", async () => {
    const { service, store, alpha } = await setup();
    const ris = await service.import(UID, { projectId: alpha.id, content: RIS });
    expect(ris).toMatchObject({ format: "ris", imported: 2, duplicates: 0 });
    const risEntries = await store.list(UID, alpha.id);
    expect(risEntries.find((entry) => entry.title === "Systematic Review Methods")?.source).toBe(
      "manual",
    );

    const csl = await service.import(UID, {
      projectId: alpha.id,
      format: "csl",
      content: CSL,
    });
    expect(csl).toMatchObject({ format: "csl", imported: 1 });
    expect(
      (await store.list(UID, alpha.id)).find((entry) => entry.title === "Deep Learning")?.source,
    ).toBe("csl");
  });

  it("rejects invalid payloads, bad formats and foreign/archived projects", async () => {
    const { service, alpha, archived } = await setup();
    await expect(service.import(UID, { projectId: alpha.id, content: "" })).rejects.toMatchObject({
      status: 422,
    });
    await expect(
      service.import(UID, { projectId: alpha.id, content: "not a library" }),
    ).rejects.toMatchObject({ status: 422 });
    await expect(
      service.import(UID, { projectId: alpha.id, content: BIBTEX, format: "ris" }),
    ).rejects.toMatchObject({ status: 422 });
    await expect(
      service.import(UID, { projectId: alpha.id, content: BIBTEX, format: "docx" }),
    ).rejects.toMatchObject({ status: 422 });
    await expect(
      service.import(OTHER, { projectId: alpha.id, content: BIBTEX }),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      service.import(UID, { projectId: archived.id, content: BIBTEX }),
    ).rejects.toMatchObject({ status: 404 });
  });
});

describe("GlobalLibraryService.export", () => {
  it("exports the deduped library as BibTeX / RIS / CSL-JSON", async () => {
    const { service } = await setup();
    const bibtex = await service.export(UID, "bibtex");
    expect(bibtex.count).toBe(4);
    expect(bibtex.filename).toBe("library.bib");
    expect(bibtex.text).toContain("@article{");
    expect(bibtex.text).toContain("Graph Neural Networks");

    const ris = await service.export(UID, "ris");
    expect(ris.count).toBe(4);
    expect(ris.text).toContain("TY  - JOUR");
    expect(ris.text).toContain("DO  - 10.1000/xyz");

    const csl = await service.export(UID, "csl");
    expect(csl.count).toBe(4);
    const parsed = JSON.parse(csl.text) as Array<Record<string, unknown>>;
    expect(parsed).toHaveLength(4);
    const graph = parsed.find((item) => item.title === "Graph Neural Networks");
    expect(graph).toMatchObject({ "citation-key": expect.any(String), DOI: "10.1000/xyz" });

    await expect(service.export(UID, "docx")).rejects.toMatchObject({ status: 422 });
  });

  it("uniquifies colliding BibTeX keys from different projects", async () => {
    const store = new MemoryAcademicStore();
    const first = await store.create(UID, { title: "First" });
    const second = await store.create(UID, { title: "Second" });
    await store.add(UID, first.id, { title: "Paper One", authors: ["A B"], year: 2021, citeKey: "same2020" });
    await store.add(UID, second.id, { title: "Paper Two", authors: ["C D"], year: 2022, citeKey: "same2020" });
    const service = new GlobalLibraryService({ projects: store, literature: store });
    const bibtex = await service.export(UID, "bibtex");
    expect(bibtex.count).toBe(2);
    expect(bibtex.text).toContain("@article{same2020,");
    expect(bibtex.text).toContain("@article{same2020a,");
  });
});

describe("GlobalLibraryService.copy", () => {
  it("copies resolved refs across projects and reports duplicates/missing refs", async () => {
    const { service, store, alpha, beta, aTitleOnly } = await setup();
    await store.update(UID, alpha.id, aTitleOnly.id, {
      tags: ["copytag"],
      notes: "reading note",
      screeningStatus: "included",
    });
    const result = await service.copy(UID, {
      fromProjectId: alpha.id,
      toProjectId: beta.id,
      refs: [aTitleOnly.id, "10.1000/xyz", "missing-ref"],
    });
    expect(result.requested).toBe(3);
    expect(result.copied).toBe(1);
    expect(result.duplicates).toBe(1);
    expect(result.missing).toEqual(["missing-ref"]);

    const target = (await store.list(UID, beta.id)).find(
      (entry) => entry.title === "Title Only Paper",
    );
    expect(target).toBeDefined();
    expect(target?.tags).toEqual(["copytag"]);
    expect(target?.notes).toBe("reading note");
    // review-only fields stay with the source project's systematic review
    expect(target?.screeningStatus).toBeUndefined();

    const second = await service.copy(UID, {
      fromProjectId: alpha.id,
      toProjectId: beta.id,
      refs: [aTitleOnly.id],
    });
    expect(second).toMatchObject({ copied: 0, duplicates: 1 });
  });

  it("validates project ids, refs and ownership", async () => {
    const { service, alpha, beta } = await setup();
    await expect(
      service.copy(UID, { fromProjectId: alpha.id, toProjectId: alpha.id, refs: ["x"] }),
    ).rejects.toMatchObject({ status: 422 });
    await expect(
      service.copy(UID, { fromProjectId: alpha.id, toProjectId: beta.id, refs: [] }),
    ).rejects.toMatchObject({ status: 422 });
    await expect(
      service.copy(OTHER, { fromProjectId: alpha.id, toProjectId: beta.id, refs: ["x"] }),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      service.copy(UID, { fromProjectId: alpha.id, toProjectId: beta.id, refs: ["nope"] }),
    ).rejects.toMatchObject({ status: 404 });
  });

  it("supports the web panel single-entry contract ({projectId, entryId/citeKey/doi})", async () => {
    const { service, store, alpha, beta } = await setup();
    const view = await service.list(UID);
    const titleOnly = view.entries.find((entry) => entry.title === "Title Only Paper");
    const graph = view.entries.find((entry) => entry.title === "Graph Neural Networks");
    expect(titleOnly?.projectId).toBe(alpha.id);

    // locate by citeKey and copy into beta (not present there yet)
    const byCiteKey = await service.copy(UID, {
      projectId: beta.id,
      citeKey: titleOnly?.citeKey,
    });
    expect(byCiteKey).toMatchObject({ copied: 1, duplicates: 0, duplicate: false });
    expect(byCiteKey.entry?.title).toBe("Title Only Paper");
    expect((await store.list(UID, beta.id)).some((entry) => entry.title === "Title Only Paper")).toBe(
      true,
    );

    // by DOI: the paper already lives in beta -> duplicate reported, nothing added
    const byDoi = await service.copy(UID, { projectId: beta.id, doi: graph?.doi });
    expect(byDoi).toMatchObject({ copied: 0, duplicates: 1, duplicate: true });
    expect(byDoi.entry?.title).toBe("Graph Neural Networks");

    // by representative row id: same duplicate outcome
    const byEntryId = await service.copy(UID, { projectId: alpha.id, entryId: graph?.id });
    expect(byEntryId).toMatchObject({ copied: 0, duplicate: true });

    // validation: no identifier = 422; unknown paper = 404
    await expect(service.copy(UID, { projectId: beta.id })).rejects.toMatchObject({ status: 422 });
    await expect(
      service.copy(UID, { projectId: beta.id, citeKey: "does-not-exist" }),
    ).rejects.toMatchObject({ status: 404 });
  });
});

// ---------------------------------------------------------------------------
// HTTP surface
// ---------------------------------------------------------------------------

async function buildApp(): Promise<{ app: FastifyInstance; service: GlobalLibraryService; projectId: string }> {
  const { service, alpha } = await setup();
  const app = Fastify();
  app.addHook("onRequest", (req, _reply, done) => {
    const header = req.headers["x-uid"];
    runWithRequestContext(
      { requestId: "test-request", uid: typeof header === "string" ? header : undefined },
      done,
    );
  });
  registerAcademicLibraryRoutes(app, { library: service });
  await app.ready();
  return { app, service, projectId: alpha.id };
}

function asUid(uid = UID): Record<string, string> {
  return { "x-uid": uid };
}

describe("global library HTTP routes", () => {
  it("requires the gateway identity", async () => {
    const { app } = await buildApp();
    const response = await app.inject({ method: "GET", url: "/academic/library" });
    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ detail: expect.stringContaining("X-Uid") });
    await app.close();
  });

  it("serves the aggregated view, import, export and copy", async () => {
    const { app, projectId } = await buildApp();
    const view = await app.inject({ method: "GET", url: "/academic/library", headers: asUid() });
    expect(view.statusCode).toBe(200);
    expect(view.json()).toMatchObject({ total: 4 });
    expect(view.json().projects).toHaveLength(2);
    expect(view.json().entries[0]).toHaveProperty("projectId");
    expect(view.json().entries[0]).toHaveProperty("id");

    const filtered = await app.inject({
      method: "GET",
      url: "/academic/library?q=graph&limit=1&offset=0",
      headers: asUid(),
    });
    expect(filtered.statusCode).toBe(200);
    expect(filtered.json()).toMatchObject({ total: 1 });
    expect(filtered.json().entries).toHaveLength(1);

    const imported = await app.inject({
      method: "POST",
      url: "/academic/library/import",
      headers: asUid(),
      payload: {
        projectId,
        format: "bibtex",
        // the web panel posts the content as "text"; the route accepts both
        text: "@article{route2025, title = {Route Import}, author = {R S}, year = {2025}}",
      },
    });
    expect(imported.statusCode).toBe(200);
    expect(imported.json()).toMatchObject({ format: "bibtex", imported: 1, skipped: 0 });

    const exported = await app.inject({
      method: "GET",
      url: "/academic/library/export?format=ris",
      headers: asUid(),
    });
    expect(exported.statusCode).toBe(200);
    expect(exported.headers["content-disposition"]).toContain("attachment");
    expect(exported.headers["content-type"]).toContain("research-info-systems");
    expect(exported.body).toContain("TY  - JOUR");

    // panel contract: target project + a global entry located by citeKey
    const copy = await app.inject({
      method: "POST",
      url: "/academic/library/copy",
      headers: asUid(),
      payload: { projectId, citeKey: "zhang2024" },
    });
    expect(copy.statusCode).toBe(200);
    expect(copy.json()).toHaveProperty("duplicate");

    const badCopy = await app.inject({
      method: "POST",
      url: "/academic/library/copy",
      headers: asUid(),
      payload: { fromProjectId: projectId, toProjectId: projectId, refs: ["x"] },
    });
    expect(badCopy.statusCode).toBe(422);
    expect(typeof badCopy.json().detail).toBe("string");

    const badFormat = await app.inject({
      method: "GET",
      url: "/academic/library/export?format=docx",
      headers: asUid(),
    });
    expect(badFormat.statusCode).toBe(422);
    await app.close();
  });
});
