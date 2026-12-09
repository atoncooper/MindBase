import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { runWithRequestContext } from "../../src/context/request-context.js";
import { registerAcademicWritingRoutes } from "../../src/transport/http/routes/academic-writing.js";
import { MemoryAcademicStore } from "../../src/repository/memory/academic.js";
import { MemoryResearchArtifactsStore } from "../../src/repository/memory/research-artifacts.js";
import { AcademicService } from "../../src/services/research/academic.js";
import { ResearchComplianceService } from "../../src/services/research/compliance.js";
import { LanguageCheckService } from "../../src/services/research/language-check.js";
import {
  REVIEW_DIMENSIONS,
  ReviewerSimulationService,
  type ReviewGenerator,
} from "../../src/services/research/reviewer-simulation.js";
import { PdfExportService } from "../../src/services/research/pdf-export.js";
import type { LiteratureClient, LiteratureHit, LiteratureSearchOptions } from "../../src/clients/literature-client.js";
import type { OfficeRenderPort } from "../../src/services/office-render/renderer.js";

class FakeLiteratureClient implements LiteratureClient {
  async search(_query: string, _options?: LiteratureSearchOptions): Promise<LiteratureHit[]> {
    return [];
  }
  async lookupDoi(_doi: string): Promise<LiteratureHit | null> {
    return null;
  }
}

/** Stub PDF renderer: the route only needs a valid "%PDF-" payload. */
const fakeRenderer: OfficeRenderPort = {
  available: true,
  render: async () => [],
  convertToPdf: async () => ({ data: Buffer.from("%PDF-1.7 fake pdf"), pageCount: 1 }),
};

async function buildApp() {
  const store = new MemoryAcademicStore();
  const figures = new MemoryResearchArtifactsStore();
  const academic = new AcademicService({
    projects: store,
    literature: store,
    documents: store,
    events: store,
    client: new FakeLiteratureClient(),
    figures,
  });
  const project = await store.create("u1", {
    title: "写作测试",
    citationStyle: "ieee",
    venueRequirements: "字数不超过 8000 字；图不超过 6 幅；参考文献不少于 1 篇。",
  });
  await store.add("u1", project.id, { title: "A Survey", authors: ["San Zhang"], year: 2024 });
  const document = await store.createDocument("u1", project.id, { kind: "draft", title: "初稿" });
  await store.upsertSection("u1", document.id, {
    key: "intro",
    title: "引言",
    content: "已有研究 [@zhang2024] 表明，见 [[fig:main]]，公式 $E=mc^2$。",
    order: 0,
  });
  await figures.create("u1", {
    projectId: project.id,
    kind: "figure",
    key: "main",
    title: "主图",
    source: { imageUrl: "https://cdn.test/main.png" },
    order: 1,
  });

  const compliance = new ResearchComplianceService({ documents: store, projects: store, literature: store, figures });
  const languageCheck = new LanguageCheckService({ documents: store, projects: store, literature: store });
  const generate: ReviewGenerator = async () => ({
    reviews: REVIEW_DIMENSIONS.map((dimension) => ({
      dimension,
      score: 8,
      summary: "简要意见",
      issues: ["问题一条"],
      suggestions: ["建议一条"],
    })),
    rebuttal: ["回复要点"],
    overall: "总体意见",
  });
  const reviewerSimulation = new ReviewerSimulationService({
    documents: store,
    projects: store,
    enabled: true,
    generate,
  });
  const pdfExport = new PdfExportService({ renderer: fakeRenderer });
  const manuscriptDocx = {
    exportDocxBuffer: async () => ({ buffer: Buffer.from("fake-docx"), title: "初稿", fileName: "初稿.docx" }),
  };

  const app = Fastify();
  app.addHook("onRequest", (req, _reply, done) => {
    const raw = req.headers["x-uid"];
    runWithRequestContext(
      { requestId: "test", uid: typeof raw === "string" ? raw : undefined, startedAt: Date.now() },
      done,
    );
  });
  registerAcademicWritingRoutes(app, {
    academic,
    figures,
    compliance,
    languageCheck,
    reviewerSimulation,
    pdfExport,
    manuscriptDocx,
  });
  return { app, store, project, document, figures };
}

describe("/academic writing routes", () => {
  it("requires the gateway uid (401)", async () => {
    const { app, document } = await buildApp();
    const response = await app.inject({ method: "GET", url: "/academic/documents/" + document.id + "/compliance" });
    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ detail: expect.stringContaining("X-Uid") });
  });

  it("renders markdown/latex with citation numbers and figure labels", async () => {
    const { app, document } = await buildApp();
    const response = await app.inject({
      method: "POST",
      url: "/academic/documents/" + document.id + "/render",
      headers: { "x-uid": "u1" },
      payload: {},
    });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.citations).toEqual([{ key: "zhang2024", number: 1 }]);
    expect(body.style).toBe("ieee");
    expect(body.markdown).toContain("图 1");
    expect(body.markdown).not.toContain("[[fig:main]]");
    expect(body.latex).toContain("\\cite{zhang2024}");
    expect(body.latex).toContain("$E=mc^2$");
    expect(body.figures[0]).toMatchObject({ key: "main", number: 1, label: "图 1" });
  });

  it("returns a compliance report through GET and POST aliases", async () => {
    const { app, document } = await buildApp();
    const get = await app.inject({
      method: "GET",
      url: "/academic/documents/" + document.id + "/compliance",
      headers: { "x-uid": "u1" },
    });
    expect(get.statusCode).toBe(200);
    const report = get.json();
    expect(report.passed).toBe(true);
    expect(Array.isArray(report.checks)).toBe(true);
    expect(report.checks.some((check: { id: string }) => check.id === "word-count")).toBe(true);
    expect(report.metrics.referenceCount).toBe(1);

    const post = await app.inject({
      method: "POST",
      url: "/academic/documents/" + document.id + "/compliance",
      headers: { "x-uid": "u1" },
      payload: {},
    });
    expect(post.statusCode).toBe(200);
  });

  it("runs the language check and returns { report }", async () => {
    const { app, document } = await buildApp();
    const response = await app.inject({
      method: "POST",
      url: "/academic/documents/" + document.id + "/language-check",
      headers: { "x-uid": "u1" },
      payload: { language: "zh", similarity: true },
    });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.report.documentId).toBe(document.id);
    expect(body.report.summary.words).toBeGreaterThan(0);
    expect(Array.isArray(body.report.issues)).toBe(true);
    expect(body.report.similarity.enabled).toBe(true);
  });

  it("returns five review dimensions without rewrite text", async () => {
    const { app, document } = await buildApp();
    const response = await app.inject({
      method: "POST",
      url: "/academic/documents/" + document.id + "/review-simulation",
      headers: { "x-uid": "u1" },
      payload: {},
    });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.reviews).toHaveLength(5);
    expect(body.reviews.map((review: { dimension: string }) => review.dimension)).toEqual([...REVIEW_DIMENSIONS]);
    expect(body.reviews[0].issues).toEqual(["问题一条"]);
    expect(body.reviewText).toBeUndefined();
  });

  it("streams a PDF produced from the DOCX export", async () => {
    const { app, document } = await buildApp();
    const response = await app.inject({
      method: "GET",
      url: "/academic/documents/" + document.id + "/export/pdf",
      headers: { "x-uid": "u1" },
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toContain("application/pdf");
    expect(response.headers["content-disposition"]).toContain(".pdf");
    expect(response.rawPayload.subarray(0, 5).toString("latin1")).toBe("%PDF-");
  });

  it("lists, creates, patches and deletes figures/tables", async () => {
    const { app, project, document } = await buildApp();
    const list = await app.inject({
      method: "GET",
      url: "/academic/projects/" + project.id + "/figures",
      headers: { "x-uid": "u1" },
    });
    expect(list.statusCode).toBe(200);
    expect(list.json().figures).toHaveLength(1);
    expect(list.json().figures[0].label).toBe("图 1");

    const created = await app.inject({
      method: "POST",
      url: "/academic/documents/" + document.id + "/figures",
      headers: { "x-uid": "u1" },
      payload: { kind: "table", key: "params", title: "参数表", source: { snippet: "| a |" } },
    });
    expect(created.statusCode).toBe(200);
    const figure = created.json().figure;
    expect(figure).toMatchObject({ kind: "table", key: "params", label: "表 1" });

    const patched = await app.inject({
      method: "PATCH",
      url: "/academic/figures/" + figure.id,
      headers: { "x-uid": "u1" },
      payload: { title: "参数表（更新）" },
    });
    expect(patched.statusCode).toBe(200);
    expect(patched.json().figure.title).toBe("参数表（更新）");

    const docList = await app.inject({
      method: "GET",
      url: "/academic/documents/" + document.id + "/figures",
      headers: { "x-uid": "u1" },
    });
    expect(docList.statusCode).toBe(200);
    expect(docList.json().figures).toHaveLength(1);

    const removed = await app.inject({
      method: "DELETE",
      url: "/academic/figures/" + figure.id,
      headers: { "x-uid": "u1" },
    });
    expect(removed.statusCode).toBe(200);
    expect(removed.json().deleted).toBe(true);
  });
});
