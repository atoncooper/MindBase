import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import type { LiteratureClient } from "../../src/clients/literature-client.js";
import { runWithRequestContext } from "../../src/context/request-context.js";
import { MemoryAcademicStore } from "../../src/repository/memory/academic.js";
import { ResearchCopilotService } from "../../src/services/research/research-copilot.js";
import { registerAcademicAiRoutes } from "../../src/transport/http/routes/academic-ai.js";

/**
 * POST /academic/projects/:projectId/literature/:ref/enrich (plan/1.0.28):
 * non-LLM abstract completion. Verifies the response contract for the success
 * and every no-op case, the write-back, ref encoding and the 400/404 mapping.
 */

const UID = "1001";
const BASE = "/academic";

type LookupResult = { abstract: string; source: "crossref" | "openalex" | "europepmc" | "semantic_scholar" };

function fakeClient(result: LookupResult | null) {
  const calls: string[] = [];
  const lookupWorkAbstract = async (doi: string) => {
    calls.push(doi);
    return result;
  };
  const client: Pick<LiteratureClient, "lookupDoi" | "lookupWorkAbstract"> = {
    lookupDoi: async () => null,
    lookupWorkAbstract,
  };
  return { calls, client };
}

async function buildApp(options: { client?: Pick<LiteratureClient, "lookupDoi" | "lookupWorkAbstract"> } = {}) {
  const store = new MemoryAcademicStore();
  const project = await store.create(UID, { title: "摘要补全路由测试" });
  const enrichable = await store.add(UID, project.id, {
    title: "Enrichable Paper",
    authors: ["San Zhang"],
    year: 2024,
    doi: "10.1000/abc",
  });
  const withAbstract = await store.add(UID, project.id, {
    title: "Abstract Paper",
    authors: ["Li Si"],
    year: 2023,
    abstract: "Existing abstract text.",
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
  return {
    app,
    store,
    project,
    enrichable: enrichable.entry,
    withAbstract: withAbstract.entry,
    noDoi: noDoi.entry,
  };
}

function post(
  app: ReturnType<typeof Fastify>,
  url: string,
  uid: string | null = UID,
) {
  return app.inject({
    method: "POST",
    url,
    headers: uid === null ? {} : { "x-uid": uid },
  });
}

function enrichUrl(projectId: string, ref: string): string {
  return BASE + "/projects/" + projectId + "/literature/" + encodeURIComponent(ref) + "/enrich";
}

describe("/academic literature enrich route", () => {
  it("requires the gateway uid (401)", async () => {
    const { app, project, enrichable } = await buildApp();
    const response = await post(app, enrichUrl(project.id, enrichable.id), null);
    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ detail: expect.stringContaining("X-Uid") });
  });

  it("enriches a blank abstract by literatureId and writes it back", async () => {
    const fake = fakeClient({ abstract: "Fetched abstract text.", source: "openalex" });
    const { app, store, project, enrichable } = await buildApp({ client: fake.client });

    const response = await post(app, enrichUrl(project.id, enrichable.id));

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      literatureId: enrichable.id,
      citeKey: enrichable.citeKey,
      title: "Enrichable Paper",
      abstract: "Fetched abstract text.",
      source: "openalex",
      enriched: true,
    });
    const stored = await store.get(UID, project.id, enrichable.id);
    expect(stored?.abstract).toBe("Fetched abstract text.");
    expect(fake.calls).toEqual(["10.1000/abc"]);
  });

  it("accepts a URL-encoded citeKey as the ref", async () => {
    const fake = fakeClient({ abstract: "By citeKey.", source: "crossref" });
    const { app, project, enrichable } = await buildApp({ client: fake.client });

    const response = await post(app, enrichUrl(project.id, enrichable.citeKey));

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ literatureId: enrichable.id, enriched: true });
  });

  it("answers enriched=false with a reason when the entry already has an abstract", async () => {
    const fake = fakeClient({ abstract: "Should not be used", source: "openalex" });
    const { app, project, withAbstract } = await buildApp({ client: fake.client });

    const response = await post(app, enrichUrl(project.id, withAbstract.id));

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      literatureId: withAbstract.id,
      abstract: "Existing abstract text.",
      enriched: false,
      reason: "已有摘要",
    });
    expect(response.json().source).toBeUndefined();
    expect(fake.calls).toEqual([]);
  });

  it("answers enriched=false when there is no DOI, no client or no source hit", async () => {
    const noDoiSetup = await buildApp({ client: fakeClient(null).client });
    const noDoiResponse = await post(noDoiSetup.app, enrichUrl(noDoiSetup.project.id, noDoiSetup.noDoi.id));
    expect(noDoiResponse.statusCode).toBe(200);
    expect(noDoiResponse.json()).toMatchObject({
      enriched: false,
      reason: expect.stringContaining("DOI"),
    });

    const missSetup = await buildApp({ client: fakeClient(null).client });
    const missResponse = await post(
      missSetup.app,
      enrichUrl(missSetup.project.id, missSetup.enrichable.id),
    );
    expect(missResponse.statusCode).toBe(200);
    expect(missResponse.json()).toMatchObject({
      enriched: false,
      reason: "未能从外部来源补全摘要",
    });
    expect((await missSetup.store.get(UID, missSetup.project.id, missSetup.enrichable.id))?.abstract).toBeUndefined();

    const noClientSetup = await buildApp();
    const unconfigured = await post(
      noClientSetup.app,
      enrichUrl(noClientSetup.project.id, noClientSetup.enrichable.id),
    );
    expect(unconfigured.statusCode).toBe(200);
    expect(unconfigured.json()).toMatchObject({ enriched: false, reason: "未配置文献摘要来源" });
  });

  it("maps unknown project/literature to 404 (an absurdly long path is rejected earlier)", async () => {
    const { app, project } = await buildApp();
    expect((await post(app, enrichUrl("missing-project", "x"))).statusCode).toBe(404);
    expect((await post(app, enrichUrl(project.id, "missing-ref"))).statusCode).toBe(404);
    // Fastify's maxParamLength rejects the URL before the service's own 300-char
    // guard can run; the service-level 400 is covered by the copilot test.
    const tooLong = await post(app, enrichUrl(project.id, "r".repeat(301)));
    expect([400, 414]).toContain(tooLong.statusCode);
  });

  it("does not depend on the LLM gateway switch (no ensureEnabled on enrich)", async () => {
    const store = new MemoryAcademicStore();
    const project = await store.create(UID, { title: "无网关" });
    const entry = await store.add(UID, project.id, {
      title: "Paper",
      doi: "10.3000/abc",
    });
    const fake = fakeClient({ abstract: "No gateway needed.", source: "europepmc" });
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

    const response = await post(app, enrichUrl(project.id, entry.entry.id));
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ enriched: true, source: "europepmc" });
  });
});
