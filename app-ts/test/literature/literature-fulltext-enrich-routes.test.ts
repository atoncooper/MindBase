import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import type { LiteratureClient } from "../../src/clients/literature-client.js";
import { runWithRequestContext } from "../../src/context/request-context.js";
import { MemoryAcademicStore } from "../../src/repository/memory/academic.js";
import { ResearchCopilotService } from "../../src/services/research/research-copilot.js";
import { registerAcademicAiRoutes } from "../../src/transport/http/routes/academic-ai.js";

/**
 * POST /academic/projects/:projectId/literature/:ref/fulltext (plan/1.0.29):
 * non-LLM open-access full-text fetch. Verifies the response contract for the
 * success and every no-op case, the write-back, ref encoding and the 404 mapping.
 */

const UID = "1001";
const BASE = "/academic";

type FullTextResult = { text: string; source: string; url: string };

function fakeClient(result: FullTextResult | null, options: { throws?: boolean } = {}) {
  const calls: string[] = [];
  const lookupWorkFullText = async (doi: string) => {
    calls.push(doi);
    if (options.throws) throw new Error("network down");
    return result;
  };
  const client: Pick<LiteratureClient, "lookupDoi" | "lookupWorkAbstract" | "lookupWorkFullText"> = {
    lookupDoi: async () => null,
    lookupWorkAbstract: async () => null,
    lookupWorkFullText,
  };
  return { calls, client };
}

const FULL_TEXT = "Full text body from an open-access PDF.";

async function buildApp(
  options: {
    client?: Pick<LiteratureClient, "lookupDoi" | "lookupWorkAbstract" | "lookupWorkFullText">;
  } = {},
) {
  const store = new MemoryAcademicStore();
  const project = await store.create(UID, { title: "全文抓取路由测试" });
  const fetchable = await store.add(UID, project.id, {
    title: "Fetchable Paper",
    authors: ["San Zhang"],
    year: 2024,
    doi: "10.1000/abc",
  });
  const withFullText = await store.add(UID, project.id, {
    title: "Full Text Paper",
    authors: ["Li Si"],
    year: 2023,
    doi: "10.2000/with",
    fullText: "Stored full text.",
    fullTextAt: 111,
    fullTextSource: "unpaywall",
    fullTextUrl: "https://repo.test/stored.pdf",
  });
  const noDoi = await store.add(UID, project.id, { title: "No DOI Paper", authors: ["Wang Wu"] });
  const copilot = new ResearchCopilotService({
    projects: store,
    literature: store,
    documents: store,
    enabled: true,
    ...(options.client ? { client: options.client } : {}),
  });
  const app = Fastify();
  app.addHook("onRequest", (req, _reply, done) => {
    const raw = req.headers["x-uid"];
    runWithRequestContext(
      { requestId: "test", uid: typeof raw === "string" ? raw : undefined, startedAt: Date.now() },
      done,
    );
  });
  registerAcademicAiRoutes(app, { copilot });
  return { app, store, project, fetchable: fetchable.entry, withFullText: withFullText.entry, noDoi: noDoi.entry };
}

function post(app: ReturnType<typeof Fastify>, url: string, uid: string | null = UID) {
  return app.inject({ method: "POST", url, headers: uid === null ? {} : { "x-uid": uid } });
}

function fullTextUrl(projectId: string, ref: string): string {
  return BASE + "/projects/" + projectId + "/literature/" + encodeURIComponent(ref) + "/fulltext";
}

describe("/academic literature fulltext route", () => {
  it("requires the gateway uid (401)", async () => {
    const { app, project, fetchable } = await buildApp();
    const response = await post(app, fullTextUrl(project.id, fetchable.id), null);
    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ detail: expect.stringContaining("X-Uid") });
  });

  it("fetches an open-access full text, writes it back and answers the contract", async () => {
    const fake = fakeClient({ text: FULL_TEXT, source: "openalex", url: "https://oa.test/paper.pdf" });
    const { app, store, project, fetchable } = await buildApp({ client: fake.client });

    const response = await post(app, fullTextUrl(project.id, fetchable.id));

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      literatureId: fetchable.id,
      citeKey: fetchable.citeKey,
      title: "Fetchable Paper",
      enriched: true,
      source: "openalex",
      url: "https://oa.test/paper.pdf",
      chars: FULL_TEXT.length,
    });
    const stored = await store.get(UID, project.id, fetchable.id);
    expect(stored?.fullText).toBe(FULL_TEXT);
    expect(stored?.fullTextSource).toBe("openalex");
    expect(stored?.fullTextUrl).toBe("https://oa.test/paper.pdf");
    expect(stored?.fullTextAt).toBeGreaterThan(0);
    expect(fake.calls).toEqual(["10.1000/abc"]);
  });

  it("accepts a URL-encoded citeKey as the ref", async () => {
    const fake = fakeClient({ text: FULL_TEXT, source: "europepmc", url: "https://europepmc.test/PMC1/fullTextXML" });
    const { app, project, fetchable } = await buildApp({ client: fake.client });

    const response = await post(app, fullTextUrl(project.id, fetchable.citeKey));

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      literatureId: fetchable.id,
      enriched: true,
      source: "europepmc",
      chars: FULL_TEXT.length,
    });
  });

  it("answers enriched=false with chars/source when the entry already has full text", async () => {
    const fake = fakeClient({ text: "Should not be used", source: "openalex", url: "https://oa.test/x.pdf" });
    const { app, project, withFullText } = await buildApp({ client: fake.client });

    const response = await post(app, fullTextUrl(project.id, withFullText.id));

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      literatureId: withFullText.id,
      enriched: false,
      reason: "该文献已有全文",
      chars: "Stored full text.".length,
      source: "unpaywall",
      url: "https://repo.test/stored.pdf",
    });
    expect(fake.calls).toEqual([]);
  });

  it("answers enriched=false for no DOI, no client, no source hit or a failing lookup", async () => {
    const noDoiSetup = await buildApp({ client: fakeClient(null).client });
    const noDoiResponse = await post(noDoiSetup.app, fullTextUrl(noDoiSetup.project.id, noDoiSetup.noDoi.id));
    expect(noDoiResponse.statusCode).toBe(200);
    expect(noDoiResponse.json()).toMatchObject({
      enriched: false,
      reason: "文献缺少 DOI，无法抓取全文",
    });

    const missSetup = await buildApp({ client: fakeClient(null).client });
    const missResponse = await post(missSetup.app, fullTextUrl(missSetup.project.id, missSetup.fetchable.id));
    expect(missResponse.statusCode).toBe(200);
    expect(missResponse.json()).toMatchObject({ enriched: false, reason: "未找到可用的开放获取全文" });
    expect((await missSetup.store.get(UID, missSetup.project.id, missSetup.fetchable.id))?.fullText).toBeUndefined();

    // A throwing lookup must be swallowed by the service (best-effort contract).
    const throwSetup = await buildApp({ client: fakeClient(null, { throws: true }).client });
    const throwResponse = await post(throwSetup.app, fullTextUrl(throwSetup.project.id, throwSetup.fetchable.id));
    expect(throwResponse.statusCode).toBe(200);
    expect(throwResponse.json()).toMatchObject({ enriched: false, reason: "未找到可用的开放获取全文" });

    const noClientSetup = await buildApp();
    const unconfigured = await post(
      noClientSetup.app,
      fullTextUrl(noClientSetup.project.id, noClientSetup.fetchable.id),
    );
    expect(unconfigured.statusCode).toBe(200);
    expect(unconfigured.json()).toMatchObject({ enriched: false, reason: "未配置文献全文来源" });
  });

  it("maps unknown project/literature to 404", async () => {
    const { app, project } = await buildApp();
    expect((await post(app, fullTextUrl("missing-project", "x"))).statusCode).toBe(404);
    expect((await post(app, fullTextUrl(project.id, "missing-ref"))).statusCode).toBe(404);
  });

  it("does not depend on the LLM gateway switch (no ensureEnabled on fulltext)", async () => {
    const store = new MemoryAcademicStore();
    const project = await store.create(UID, { title: "无网关" });
    const entry = await store.add(UID, project.id, { title: "Paper", doi: "10.3000/abc" });
    const fake = fakeClient({ text: FULL_TEXT, source: "arxiv", url: "https://arxiv.org/pdf/2401.00001" });
    const copilot = new ResearchCopilotService({
      projects: store,
      literature: store,
      documents: store,
      enabled: false,
      client: fake.client,
    });
    const app = Fastify();
    app.addHook("onRequest", (req, _reply, done) => {
      const raw = req.headers["x-uid"];
      runWithRequestContext(
        { requestId: "test", uid: typeof raw === "string" ? raw : undefined, startedAt: Date.now() },
        done,
      );
    });
    registerAcademicAiRoutes(app, { copilot });

    const response = await post(app, fullTextUrl(project.id, entry.entry.id));
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ enriched: true, source: "arxiv" });
  });
});
