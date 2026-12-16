import { describe, expect, it } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { runWithRequestContext } from "../../src/context/request-context.js";
import type {
  LiteratureClient,
  LiteratureHit,
  LiteratureSearchOptions,
} from "../../src/clients/literature-client.js";
import { MemoryAcademicStore } from "../../src/repository/memory/academic.js";
import { MemoryResearchScreeningStore } from "../../src/repository/memory/research-screening.js";
import {
  MemoryProjectCommentRepository,
  MemoryProjectMemberRepository,
  MemoryProjectShareRepository,
} from "../../src/repository/memory/research-collab.js";
import { SavedSearchService } from "../../src/services/research/saved-search.js";
import { ScreeningService } from "../../src/services/research/screening.js";
import { NarrativeReviewService } from "../../src/services/research/narrative-review.js";
import { LlmAutopilotService } from "../../src/services/research/autopilot-llm.js";
import { CollabService } from "../../src/services/research/collab.js";
import { registerAcademicReviewRoutes } from "../../src/transport/http/routes/academic-review.js";
import { registerResearchCollabRoutes } from "../../src/transport/http/routes/research-collab.js";

/**
 * HTTP contract of the research review routes (auth, {detail} errors, payload
 * shapes). Uses a bare Fastify instance + the real route modules and memory
 * stores; the request context (gateway X-Uid) is injected by an onRequest hook,
 * mirroring server.ts.
 */

const UID = "1001";
const OTHER = "9999";

class FakeLiteratureClient implements LiteratureClient {
  readonly calls: Array<{ query: string; options?: LiteratureSearchOptions }> = [];
  async search(query: string, options?: LiteratureSearchOptions): Promise<LiteratureHit[]> {
    this.calls.push(options === undefined ? { query } : { query, options });
    return [
      { source: "pubmed", title: "Route Paper", authors: ["A B"], year: 2024, doi: "10.1/x" },
    ];
  }
  async lookupDoi(): Promise<LiteratureHit | null> {
    return null;
  }
  async citationGraph() {
    return { citedBy: [], references: [], related: [] };
  }
}

async function buildApp() {
  const store = new MemoryAcademicStore();
  const screeningStore = new MemoryResearchScreeningStore();
  const members = new MemoryProjectMemberRepository();
  const comments = new MemoryProjectCommentRepository();
  const shares = new MemoryProjectShareRepository();
  const project = await store.create(UID, { title: "Route Project" });
  const entry = await store.add(UID, project.id, {
    title: "Screened Paper",
    authors: ["A B"],
    year: 2024,
  });
  const document = await store.createDocument(UID, project.id, {
    kind: "draft",
    title: "Draft",
    sections: [{ key: "intro", title: "引言", content: "正文", order: 0 }],
  });
  const client = new FakeLiteratureClient();
  const savedSearch = new SavedSearchService({
    savedSearches: screeningStore,
    projects: store,
    literature: store,
    client,
    events: store,
    defaultSources: ["pubmed"],
  });
  const screening = new ScreeningService({
    screening: screeningStore,
    projects: store,
    literature: store,
    events: store,
  });
  const narrativeReview = new NarrativeReviewService({
    projects: store,
    literature: store,
    events: store,
    generate: async () => "# 综述" + String.fromCharCode(10) + String.fromCharCode(10) +
      "## 背景" + String.fromCharCode(10) + String.fromCharCode(10) +
      "基于摘要 [@" + entry.entry.citeKey + "]" + String.fromCharCode(10) + String.fromCharCode(10) +
      "## 结论" + String.fromCharCode(10) + "结论。",
  });
  const autopilotLlm = new LlmAutopilotService({
    projects: store,
    literature: store,
    events: store,
    config: { enabled: true, mode: "suggest", budget: 5, maxSuggestions: 5 },
    generate: async () => ({ suggestions: [{ title: "下一步", reason: "原因", risk: "low" }] }),
  });
  const collab = new CollabService({
    projects: store,
    members,
    comments,
    shares,
    documents: store,
    literature: store,
    events: store,
  });

  const app = Fastify();
  app.addHook("onRequest", (req, _reply, done) => {
    const header = req.headers["x-uid"];
    runWithRequestContext(
      { requestId: "test-request", uid: typeof header === "string" ? header : undefined },
      done,
    );
  });
  registerAcademicReviewRoutes(app, {
    savedSearch,
    screening,
    narrativeReview,
    autopilotLlm,
    literatureClient: client,
  });
  registerResearchCollabRoutes(app, { collab });
  await app.ready();
  return { app, project, entry: entry.entry, document };
}

function asUid(uid = UID): Record<string, string> {
  return { "x-uid": uid };
}

describe("research P1/P2 HTTP routes", () => {
  it("returns 401 {detail} without a gateway identity", async () => {
    const { app } = await buildApp();
    const response = await app.inject({ method: "GET", url: "/academic/projects/x/saved-searches" });
    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ detail: expect.stringContaining("X-Uid") });
    await app.close();
  });

  it("serves multi-source search + saved search lifecycle + library export", async () => {
    const { app, project } = await buildApp();
    const search = await app.inject({
      method: "GET",
      url: "/academic/projects/" + project.id + "/literature/search?q=graph&sources=pubmed,openalex",
      headers: asUid(),
    });
    expect(search.statusCode).toBe(200);
    expect(search.json().hits).toHaveLength(1);

    const created = await app.inject({
      method: "POST",
      url: "/academic/projects/" + project.id + "/saved-searches",
      headers: asUid(),
      payload: { name: "S", query: "graph", sources: ["pubmed"] },
    });
    expect(created.statusCode).toBe(200);
    const savedId = created.json().savedSearch.id as string;

    const run = await app.inject({
      method: "POST",
      url: "/academic/saved-searches/" + savedId + "/run",
      headers: asUid(),
      payload: { limit: 3 },
    });
    expect(run.statusCode).toBe(200);
    expect(run.json().savedSearch.resultCount).toBe(1);

    const exportRis = await app.inject({
      method: "GET",
      url: "/academic/projects/" + project.id + "/export/library?format=ris",
      headers: asUid(),
    });
    expect(exportRis.statusCode).toBe(200);
    expect(exportRis.headers["content-disposition"]).toContain("attachment");
    expect(exportRis.body).toContain("TY  - JOUR");

    const badFormat = await app.inject({
      method: "GET",
      url: "/academic/projects/" + project.id + "/export/library?format=docx",
      headers: asUid(),
    });
    expect(badFormat.statusCode).toBe(422);
    expect(badFormat.json()).toHaveProperty("detail");
    await app.close();
  });

  it("serves screening criteria/decisions/PRISMA with {detail} errors", async () => {
    const { app, project, entry } = await buildApp();
    const empty = await app.inject({
      method: "GET",
      url: "/academic/projects/" + project.id + "/screening/criteria",
      headers: asUid(),
    });
    expect(empty.json().criteria).toBeNull();

    const criteria = await app.inject({
      method: "POST",
      url: "/academic/projects/" + project.id + "/screening/criteria",
      headers: asUid(),
      payload: { include: ["RCT"], exclude: ["pediatric"], reviewerUids: ["2002"] },
    });
    expect(criteria.statusCode).toBe(200);
    expect(criteria.json().criteria.include).toEqual(["RCT"]);

    const decision = await app.inject({
      method: "POST",
      url:
        "/academic/projects/" +
        project.id +
        "/literature/" +
        encodeURIComponent(entry.id) +
        "/screening",
      headers: asUid(),
      payload: { stage: "full_text", decision: "include" },
    });
    expect(decision.statusCode).toBe(200);
    expect(decision.json().decision.decision).toBe("include");

    const invalid = await app.inject({
      method: "POST",
      url:
        "/academic/projects/" +
        project.id +
        "/literature/" +
        encodeURIComponent(entry.id) +
        "/screening",
      headers: asUid(),
      payload: { stage: "nope", decision: "include" },
    });
    expect(invalid.statusCode).toBe(422);
    expect(typeof invalid.json().detail).toBe("string");

    const prisma = await app.inject({
      method: "GET",
      url: "/academic/projects/" + project.id + "/prisma",
      headers: asUid(),
    });
    expect(prisma.statusCode).toBe(200);
    expect(prisma.json().prisma.included).toBe(1);
    await app.close();
  });

  it("serves narrative review + LLM autopilot suggestions", async () => {
    const { app, project } = await buildApp();
    const narrative = await app.inject({
      method: "POST",
      url: "/academic/projects/" + project.id + "/narrative-review",
      headers: asUid(),
      payload: { theme: "图学习", length: "short" },
    });
    expect(narrative.statusCode).toBe(200);
    expect(narrative.json().markdown).toContain("## 背景");
    expect(narrative.json().citations).toHaveLength(1);

    const setting = await app.inject({
      method: "GET",
      url: "/academic/projects/" + project.id + "/autopilot/llm",
      headers: asUid(),
    });
    expect(setting.json()).toMatchObject({ enabled: true, mode: "suggest", budget: 5 });

    const updated = await app.inject({
      method: "PUT",
      url: "/academic/projects/" + project.id + "/autopilot/llm",
      headers: asUid(),
      payload: { budget: 2 },
    });
    expect(updated.json().budget).toBe(2);

    const tick = await app.inject({
      method: "POST",
      url: "/academic/projects/" + project.id + "/autopilot/llm/tick",
      headers: asUid(),
    });
    expect(tick.statusCode).toBe(200);
    expect(tick.json().suggestions[0].title).toBe("下一步");
    expect(tick.json().actionsToday).toBe(1);
    await app.close();
  });

  it("serves collaboration routes and the public share snapshot", async () => {
    const { app, project, document } = await buildApp();
    const member = await app.inject({
      method: "POST",
      url: "/academic/projects/" + project.id + "/members",
      headers: asUid(),
      payload: { memberUid: "2002", role: "reviewer" },
    });
    expect(member.statusCode).toBe(200);
    const members = await app.inject({
      method: "GET",
      url: "/academic/projects/" + project.id + "/members",
      headers: asUid(),
    });
    expect(members.json().members.map((row: { role: string }) => row.role)).toEqual([
      "owner",
      "reviewer",
    ]);

    const comment = await app.inject({
      method: "POST",
      url: "/academic/projects/" + project.id + "/comments",
      headers: asUid(),
      payload: { body: "评论", documentId: document.id, sectionKey: "intro" },
    });
    expect(comment.statusCode).toBe(200);
    expect(comment.json().comment.authorUid).toBe(UID);

    const share = await app.inject({
      method: "POST",
      url: "/academic/projects/" + project.id + "/shares",
      headers: asUid(),
      payload: { ttlHours: 1 },
    });
    expect(share.statusCode).toBe(200);
    const token = share.json().share.token as string;

    // Public snapshot: no X-Uid header at all.
    const snapshot = await app.inject({ method: "GET", url: "/academic/shared/" + token });
    expect(snapshot.statusCode).toBe(200);
    expect(snapshot.json().project.title).toBe("Route Project");
    expect(snapshot.json().documents[0].sections[0].key).toBe("intro");

    const revoked = await app.inject({
      method: "DELETE",
      url: "/academic/projects/" + project.id + "/shares/" + token,
      headers: asUid(),
    });
    expect(revoked.statusCode).toBe(200);
    const gone = await app.inject({ method: "GET", url: "/academic/shared/" + token });
    expect(gone.statusCode).toBe(404);

    const foreign = await app.inject({
      method: "GET",
      url: "/academic/projects/" + project.id + "/members",
      headers: asUid(OTHER),
    });
    expect(foreign.statusCode).toBe(404);
    expect(foreign.json()).toHaveProperty("detail");
    await app.close();
  });
});
