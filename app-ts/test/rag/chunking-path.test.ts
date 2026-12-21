import { describe, expect, it } from "vitest";
import { SemanticChunker } from "../../src/rag/chunking.js";

describe("SemanticChunker section paths", () => {
  it("tracks markdown heading hierarchy across chunks and ignores headings inside fences", () => {
    configIndependent();
    const filler = "这一段是用于填充章节篇幅的正文内容，使其能够产生多个分块。".repeat(8);
    const text = [
      "# 第一章 引言",
      "",
      filler,
      "",
      "## 1.1 背景",
      "",
      filler,
      "",
      "```md",
      "# 这不是标题，是代码块内容",
      "```",
      "",
      "## 1.2 方法",
      "",
      "方法章节的正文内容。",
    ].join("\n");
    const chunker = new SemanticChunker({ targetSize: 80, minSize: 20, maxSize: 160, overlap: 10 });
    const chunks = chunker.chunk(text);
    expect(chunks.length).toBeGreaterThan(2);
    expect(chunks.some((c) => c.sectionPath.includes("第一章 引言"))).toBe(true);
    expect(chunks.some((c) => c.sectionPath.includes("1.1 背景"))).toBe(true);
    expect(chunks.some((c) => c.sectionPath.includes("1.2 方法"))).toBe(true);
    expect(chunks.some((c) => c.sectionPath.includes("这不是标题"))).toBe(false);
    const methodChunk = chunks.find((c) => c.sectionPath.includes("1.2 方法"));
    expect(methodChunk?.displayText).toContain("方法章节");
  });

  it("supports Chinese chapter/section headings", () => {
    const filler = "这里是章节正文内容，用于验证中文标题路径的继承关系。".repeat(6);
    const text = [`第一章 总则`, filler, "第二节 细则", filler].join("\n\n");
    const chunker = new SemanticChunker({ targetSize: 80, minSize: 20, maxSize: 160, overlap: 10 });
    const chunks = chunker.chunk(text);
    expect(chunks.some((c) => c.sectionPath.includes("第一章 总则"))).toBe(true);
    expect(chunks.some((c) => c.sectionPath.includes("第二节 细则"))).toBe(true);
  });

  it("keeps sectionPath empty before the first heading", () => {
    const chunks = new SemanticChunker().chunk("这是一段没有标题的正文内容。");
    expect(chunks[0].sectionPath).toBe("");
  });
});

function configIndependent(): void {
  // Section path derivation is independent from the global config; no setup needed.
}
