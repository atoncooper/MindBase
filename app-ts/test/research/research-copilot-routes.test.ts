import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { runWithRequestContext } from "../../src/context/request-context.js";
import { MemoryAcademicStore } from "../../src/repository/memory/academic.js";
import { registerAcademicAiRoutes } from "../../src/transport/http/routes/academic-ai.js";
import {
  ResearchCopilotService,
  type ResearchCopilotGenerator,
} from "../../src/services/research/research-copilot.js";

/**
 * /academic/**\/ai/* routes (plan/1.0.27): thin HTTP layer over the read-only
 * Research Copilot. Verifies the endpoint inventory, uid handling, body parsing
 * (400) and the 404/502/503 mapping delegated to the service.
 */

const UID = "1001";
const BASE = "/academic";

async function buildApp(options: { enabled?: boolean; fail?: boolean } = {}) {
  const store = new MemoryAcademicStore();
  const project = await store.create(UID, {
    title: "Copilot 路由测试",
    field: "人工智能",
    researchQuestion: "LLM 能否辅助科研写作？",
    keywords: ["LLM"],
    targetJournal: "Nature",
  });
  const first = await store.add(UID, project.id, {
    title: "Paper One",
    authors: ["San Zhang"],
    year: 2024,
    abstract: "Large language models help.",
    keywords: ["LLM"],
  });
  const second = await store.add(UID, project.id, {
    title: "Paper Two",
    authors: ["Li Si"],
    year: 2023,
    abstract: "Survey methods.",
  });
  const document = await store.createDocument(UID, project.id, { kind: "draft", title: "初稿" });
  await store.upsertSection(UID, document.id, {
    key: "intro",
    title: "引言",
    content: "已有研究 [@zhang2024] 表明，LLM 可以辅助写作。",
    order: 0,
  });

  const generate: ResearchCopilotGenerator = async (args) => {
    if (options.fail) throw new Error("gateway timeout");
    switch (args.operation) {
      case "search-strategy":
        return {
          queries: [
            { label: "核心概念", query: "LLM AND screening", sources: ["crossref"], reason: "覆盖主题" },
          ],
          notes: "",
        };
      case "literature-summary":
        return { problem: "P", method: "M", findings: "F", limitations: "仅基于摘要", relevance: "R" };
      case "screening-suggestions":
        return {
          suggestions: [
            { literatureId: first.entry.id, decision: "include", reason: "符合纳入标准", confidence: 0.9 },
          ],
        };
      case "document-review":
        return {
          summary: "总体尚可",
          issues: [
            {
              severity: "high",
              category: "citation",
              quote: "已有研究",
              issue: "缺少引用",
              suggestion: "补充引用",
            },
          ],
          citationGaps: [{ claim: "LLM 可以辅助写作", query: "LLM AND writing" }],
        };
      case "citation-suggestions":
        return {
          suggestions: [
            { citeKey: first.entry.citeKey, reason: "直接相关" },
            { citeKey: "fabricated2099", reason: "编造" },
          ],
        };
    }
  };

  const copilot = new ResearchCopilotService({
    projects: store,
    literature: store,
    documents: store,
    generate,
    enabled: options.enabled ?? true,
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
  return { app, store, project, document, first: first.entry, second: second.entry };
}

/** One POST helper with the gateway uid header. */
function post(
  app: ReturnType<typeof Fastify>,
  url: string,
  payload?: Record<string, unknown>,
  uid: string | null = UID,
) {
  return app.inject({
    method: "POST",
    url,
    headers: uid === null ? {} : { "x-uid": uid },
    ...(payload !== undefined ? { payload } : {}),
  });
}

describe("/academic ai routes", () => {
  it("requires the gateway uid (401) on every endpoint", async () => {
    const { app, project, document } = await buildApp();
    const urls = [
      BASE + "/projects/" + project.id + "/ai/search-strategy",
      BASE + "/projects/" + project.id + "/ai/literature-summary",
      BASE + "/projects/" + project.id + "/ai/literature-summaries",
      BASE + "/projects/" + project.id + "/ai/screening-suggestions",
      BASE + "/documents/" + document.id + "/ai/review",
      BASE + "/documents/" + document.id + "/ai/citation-suggestions",
    ];
    for (const url of urls) {
      const response = await post(app, url, {}, null);
      expect(response.statusCode).toBe(401);
      expect(response.json()).toMatchObject({ detail: expect.stringContaining("X-Uid") });
    }
  });

  it("returns an AI search strategy", async () => {
    const { app, project } = await buildApp();
    const response = await post(app, BASE + "/projects/" + project.id + "/ai/search-strategy", {});
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.projectId).toBe(project.id);
    expect(Array.isArray(body.queries)).toBe(true);
    expect(typeof body.generatedAt).toBe("number");
  });

  it("summarizes a paper by literatureId or citeKey and 400s without a ref", async () => {
    const { app, project, first, second } = await buildApp();
    const base = BASE + "/projects/" + project.id + "/ai/literature-summary";
    const byId = await post(app, base, { literatureId: first.id });
    expect(byId.statusCode).toBe(200);
    expect(byId.json()).toMatchObject({ literatureId: first.id, citeKey: first.citeKey, basedOnAbstracts: true });

    const byKey = await post(app, base, { citeKey: second.citeKey });
    expect(byKey.statusCode).toBe(200);
    expect(byKey.json().citeKey).toBe(second.citeKey);

    const missing = await post(app, base, {});
    expect(missing.statusCode).toBe(400);
    expect(missing.json().detail).toContain("literatureId");
  });

  it("persists the single summary only with body.persist=true", async () => {
    const { app, store, project, first } = await buildApp();
    const base = BASE + "/projects/" + project.id + "/ai/literature-summary";
    const readOnly = await post(app, base, { literatureId: first.id });
    expect(readOnly.statusCode).toBe(200);
    expect((await store.get(UID, project.id, first.id))?.aiSummary).toBeUndefined();

    const persisted = await post(app, base, { literatureId: first.id, persist: true });
    expect(persisted.statusCode).toBe(200);
    expect(persisted.json().literatureId).toBe(first.id);
    const stored = await store.get(UID, project.id, first.id);
    expect(stored?.aiSummary).toContain("研究问题：P");
    expect(stored?.aiSummaryAt).toBe(persisted.json().generatedAt);

    expect((await post(app, base, { literatureId: first.id, persist: "yes" })).statusCode).toBe(400);
  });

  it("batch-summarizes literature, persists cards and validates the body", async () => {
    const { app, store, project, first, second } = await buildApp();
    const base = BASE + "/projects/" + project.id + "/ai/literature-summaries";
    const ok = await post(app, base, { limit: 2 });
    expect(ok.statusCode).toBe(200);
    const body = ok.json();
    expect(body.projectId).toBe(project.id);
    expect(body.summaries).toHaveLength(2);
    expect(body.summaries.every((summary: { cached: boolean }) => summary.cached === false)).toBe(true);
    expect(body.failed).toEqual([]);
    expect(typeof body.generatedAt).toBe("number");
    expect(body.summaries[0]).toMatchObject({ basedOnAbstracts: true, problem: "P" });
    const stored = await store.get(UID, project.id, first.id);
    expect(stored?.aiSummary).toContain("研究问题：P");
    expect(typeof stored?.aiSummaryAt).toBe("number");

    // default scope is empty now; explicit ids come back cached without an LLM call
    expect((await post(app, base, {})).statusCode).toBe(400);
    const cached = await post(app, base, { literatureIds: [first.id, second.citeKey] });
    expect(cached.statusCode).toBe(200);
    expect(cached.json().summaries.map((summary: { cached: boolean }) => summary.cached)).toEqual([
      true,
      true,
    ]);

    // body validation
    expect((await post(app, base, { literatureIds: "not-an-array" })).statusCode).toBe(400);
    expect(
      (
        await post(app, base, {
          literatureIds: Array.from({ length: 11 }, (_value, index) => "id-" + index),
        })
      ).statusCode,
    ).toBe(400);
    expect((await post(app, base, { limit: 0 })).statusCode).toBe(400);
    expect((await post(app, base, { limit: 11 })).statusCode).toBe(400);
    expect((await post(app, base, { limit: 1.5 })).statusCode).toBe(400);
    expect((await post(app, base, { limit: "3" })).statusCode).toBe(400);
    expect((await post(app, base, { force: "yes" })).statusCode).toBe(400);
    expect((await post(app, base, { literatureIds: ["missing-id"] })).statusCode).toBe(404);
    expect(
      (await post(app, BASE + "/projects/missing/ai/literature-summaries", {})).statusCode,
    ).toBe(404);
  });

  it("maps batch gateway/model failures to 503/502", async () => {
    const disabled = await buildApp({ enabled: false });
    const disabledResponse = await post(
      disabled.app,
      BASE + "/projects/" + disabled.project.id + "/ai/literature-summaries",
      {},
    );
    expect(disabledResponse.statusCode).toBe(503);
    const failing = await buildApp({ fail: true });
    const failingResponse = await post(
      failing.app,
      BASE + "/projects/" + failing.project.id + "/ai/literature-summaries",
      {},
    );
    expect(failingResponse.statusCode).toBe(502);
  });

  it("returns screening suggestions and validates literatureIds", async () => {
    const { app, project, first } = await buildApp();
    const base = BASE + "/projects/" + project.id + "/ai/screening-suggestions";
    const ok = await post(app, base, {});
    expect(ok.statusCode).toBe(200);
    expect(ok.json().suggestions).toHaveLength(1);
    expect(ok.json().suggestions[0]).toMatchObject({
      literatureId: first.id,
      decision: "include",
      confidence: 0.9,
    });

    const badType = await post(app, base, { literatureIds: "not-an-array" });
    expect(badType.statusCode).toBe(400);
    const tooMany = await post(app, base, {
      literatureIds: Array.from({ length: 21 }, (_value, index) => "id-" + index),
    });
    expect(tooMany.statusCode).toBe(400);
    const unknown = await post(app, base, { literatureIds: ["missing-id"] });
    expect(unknown.statusCode).toBe(404);
  });

  it("reviews a section (or the whole document) without touching it", async () => {
    const { app, document, store } = await buildApp();
    const base = BASE + "/documents/" + document.id + "/ai/review";
    const section = await post(app, base, { sectionKey: "intro" });
    expect(section.statusCode).toBe(200);
    expect(section.json()).toMatchObject({ documentId: document.id, sectionKey: "intro" });
    expect(section.json().issues[0]).toMatchObject({ severity: "high", category: "citation", quote: "已有研究" });
    expect(section.json().citationGaps).toHaveLength(1);

    const full = await post(app, base, {});
    expect(full.statusCode).toBe(200);
    expect(full.json().sectionKey).toBeUndefined();

    const unknownSection = await post(app, base, { sectionKey: "nope" });
    expect(unknownSection.statusCode).toBe(404);
    const badSection = await post(app, base, { sectionKey: 42 });
    expect(badSection.statusCode).toBe(400);

    const stored = await store.getDocument(UID, document.id);
    expect(stored?.sections.find((entry) => entry.key === "intro")?.content).toBe(
      "已有研究 [@zhang2024] 表明，LLM 可以辅助写作。",
    );
  });

  it("validates recommended citation keys against the library", async () => {
    const { app, document, first } = await buildApp();
    const response = await post(app, BASE + "/documents/" + document.id + "/ai/citation-suggestions", {
      sectionKey: "intro",
    });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.suggestions).toHaveLength(1);
    expect(body.suggestions[0]).toMatchObject({ citeKey: first.citeKey, title: "Paper One", year: 2024 });
    expect(body.missingCitations).toEqual(["fabricated2099"]);
  });

  it("maps unknown projects/documents to 404", async () => {
    const { app } = await buildApp();
    expect((await post(app, BASE + "/projects/missing/ai/search-strategy", {})).statusCode).toBe(404);
    expect((await post(app, BASE + "/documents/missing/ai/review", {})).statusCode).toBe(404);
    expect((await post(app, BASE + "/projects/missing/ai/literature-summary", { citeKey: "x" })).statusCode).toBe(404);
  });

  it("answers 503 when the copilot is disabled", async () => {
    const { app, project } = await buildApp({ enabled: false });
    const response = await post(app, BASE + "/projects/" + project.id + "/ai/search-strategy", {});
    expect(response.statusCode).toBe(503);
    expect(response.json().detail).toContain("未启用");
  });

  it("maps model failures to 502", async () => {
    const { app, project } = await buildApp({ fail: true });
    const response = await post(app, BASE + "/projects/" + project.id + "/ai/search-strategy", {});
    expect(response.statusCode).toBe(502);
    expect(response.json().detail).toContain("gateway timeout");
  });
});
