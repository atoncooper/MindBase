import { describe, expect, it } from "vitest";
import { MemoryAcademicStore } from "../../src/repository/memory/academic.js";
import { MemoryResearchArtifactsStore } from "../../src/repository/memory/research-artifacts.js";
import { AcademicService } from "../../src/services/research/academic.js";
import { ManuscriptDocxService } from "../../src/services/research/manuscript-docx.js";
import { parseDocxSections } from "../../src/doc-parser/docx.js";
import type { LiteratureClient, LiteratureHit, LiteratureSearchOptions } from "../../src/clients/literature-client.js";

class FakeLiteratureClient implements LiteratureClient {
  async search(_query: string, _options?: LiteratureSearchOptions): Promise<LiteratureHit[]> {
    return [];
  }
  async lookupDoi(_doi: string): Promise<LiteratureHit | null> {
    return null;
  }
}

async function seed() {
  const store = new MemoryAcademicStore();
  const project = await store.create("u1", {
    title: "测试论文",
    citationStyle: "ieee",
    language: "zh",
    targetJournal: "IEEE Transactions on Software Engineering",
  });
  await store.add("u1", project.id, {
    title: "A Survey",
    authors: ["San Zhang"],
    year: 2024,
    venue: "Journal of Tests",
    doi: "10.1/x",
  });
  const doc = await store.createDocument("u1", project.id, { kind: "draft", title: "初稿" });
  await store.upsertSection("u1", doc.id, {
    key: "intro",
    title: "引言",
    content: "已有研究 [@zhang2024] 表明，公式 $E=mc^2$ 保持不变。",
    order: 0,
  });
  const service = new AcademicService({
    projects: store,
    literature: store,
    documents: store,
    events: store,
    client: new FakeLiteratureClient(),
  });
  return { store, project, doc, service };
}

describe("AcademicService.exportDocument citation rendering", () => {
  it("renders [@key] as numbered citations with a matching reference list", async () => {
    const { doc, service } = await seed();
    const markdown = await service.exportDocument("u1", doc.id, "markdown");
    expect(markdown.text).toContain("[1]");
    expect(markdown.text).not.toContain("[@zhang2024]");
    expect(markdown.text).toContain("## 参考文献");
    expect(markdown.text).toContain("[1] ");
    expect(markdown.text).toContain("A Survey");
  });

  it("keeps raw LaTeX in the body and turns citations into \\cite", async () => {
    const { doc, service } = await seed();
    const latex = await service.exportDocument("u1", doc.id, "latex");
    expect(latex.text).toContain("\\cite{zhang2024}");
    expect(latex.text).toContain("$E=mc^2$");
    expect(latex.text).toContain("\\section{引言}");
    expect(latex.text).toContain("\\begin{thebibliography}");
    expect(latex.text).toContain("\\bibitem{zhang2024}");
  });

  it("escapes only the title/metadata in LaTeX, not the section body", async () => {
    const { store, doc, service } = await seed();
    const updated = await store.updateDocument("u1", doc.id, { title: "50% 结果 & 讨论" });
    expect(updated?.title).toBe("50% 结果 & 讨论");
    const latex = await service.exportDocument("u1", doc.id, "latex");
    expect(latex.text).toContain("50\\% 结果 \\& 讨论");
  });
});

describe("AcademicService.renderDocument", () => {
  it("returns both formats with shared citation numbering and resolved style", async () => {
    const { doc, service } = await seed();
    const rendered = await service.renderDocument("u1", doc.id, {});
    expect(rendered.documentId).toBe(doc.id);
    expect(rendered.style).toBe("ieee");
    expect(rendered.citations).toEqual([{ key: "zhang2024", number: 1 }]);
    expect(rendered.markdown).toContain("[1]");
    expect(rendered.latex).toContain("\\cite{zhang2024}");
    expect(rendered.latex).toContain("\\documentclass[conference]{IEEEtran}");
  });

  it("accepts an explicit style and template override", async () => {
    const { doc, service } = await seed();
    const rendered = await service.renderDocument("u1", doc.id, { style: "apa", template: "generic" });
    expect(rendered.style).toBe("apa");
    expect(rendered.markdown).toContain("(Zhang, 2024)");
    expect(rendered.latex).toContain("\\documentclass[12pt]{article}");
  });

  it("rejects an unknown style/template with 400", async () => {
    const { doc, service } = await seed();
    await expect(service.renderDocument("u1", doc.id, { style: "chicago" })).rejects.toMatchObject({ status: 400 });
    await expect(service.renderDocument("u1", doc.id, { template: "unknown" })).rejects.toMatchObject({ status: 400 });
  });
});

describe("ManuscriptDocxService citation/figure rendering", () => {
  it("writes numbered citations, figure labels and the reference list into DOCX", async () => {
    const { store, doc } = await seed();
    const figures = new MemoryResearchArtifactsStore();
    await figures.create("u1", {
      projectId: (await store.getDocument("u1", doc.id))!.projectId,
      documentId: doc.id,
      kind: "figure",
      key: "main",
      title: "主图",
      order: 1,
    });
    await store.upsertSection("u1", doc.id, {
      key: "results",
      title: "结果",
      content: "结果见 [[fig:main]]，与 [@zhang2024] 一致。",
      order: 1,
    });
    const manuscriptDocx = new ManuscriptDocxService({
      documents: store,
      projects: store,
      workspace: {} as never,
      cloud: { configured: false } as never,
      literature: store,
      figures,
    });
    const result = await manuscriptDocx.exportDocxBuffer("u1", doc.id);
    const parsed = await parseDocxSections(result.buffer);
    const text = parsed.sections.map((section) => section.title + "\n" + section.content).join("\n");
    expect(text).toContain("[1]");
    expect(text).not.toContain("[@zhang2024]");
    expect(text).toContain("图 1");
    expect(text).toContain("图表");
    expect(text).toContain("参考文献");
    expect(text).toContain("A Survey");
  });
});
