import { describe, expect, it } from "vitest";
import {
  figureLabel,
  indexFigures,
  numberFigures,
  renderFigureDocxCaptions,
  renderFigureReferences,
  renderFiguresDocxSection,
  renderFiguresLatex,
  renderFiguresMarkdown,
} from "../../src/services/research/figures.js";
import type { ResearchFigure } from "../../src/repository/research-artifacts.js";

/** Builds a figure row with only the fields the renderer reads overridden. */
function figure(overrides: Partial<ResearchFigure> & Pick<ResearchFigure, "id" | "kind" | "key">): ResearchFigure {
  return {
    uid: "u1",
    projectId: "p1",
    title: overrides.title ?? overrides.key,
    createdAt: 1_000,
    updatedAt: 1_000,
    ...overrides,
  };
}

const FIGURES: ResearchFigure[] = [
  figure({ id: "f2", kind: "figure", key: "results", title: "结果图", order: 2 }),
  figure({ id: "f1", kind: "figure", key: "main", title: "主图", order: 1, source: { imageUrl: "https://cdn.test/f1.png" } }),
  figure({ id: "t1", kind: "table", key: "params", title: "参数表", order: 1, source: { snippet: "| a | b |\n| - | - |\n| 1 | 2 |" } }),
];

describe("numberFigures", () => {
  it("numbers figures and tables independently in order", () => {
    const numbered = numberFigures(FIGURES);
    expect(numbered.map((item) => [item.key, item.number, item.label])).toEqual([
      ["main", 1, "图 1"],
      ["params", 1, "表 1"],
      ["results", 2, "图 2"],
    ]);
  });

  it("falls back to createdAt and key when order is absent", () => {
    const rows = [
      figure({ id: "b", kind: "figure", key: "b", createdAt: 20 }),
      figure({ id: "a", kind: "figure", key: "a", createdAt: 10 }),
    ];
    expect(numberFigures(rows).map((item) => item.key)).toEqual(["a", "b"]);
  });

  it("indexes by kind + key so a figure cannot be referenced as a table", () => {
    const index = indexFigures(FIGURES);
    expect(index.get("figure:main")?.label).toBe("图 1");
    expect(index.get("table:main")).toBeUndefined();
    expect(figureLabel("table", 3)).toBe("表 3");
  });
});

describe("renderFigureReferences", () => {
  it("resolves [[fig:key]] and [[table:key]] to display labels", () => {
    const result = renderFigureReferences("见 [[fig:main]] 与 [[table:params]]，另见 [[fig:main]]", FIGURES);
    expect(result.text).toBe("见 图 1 与 表 1，另见 图 1");
    expect(result.references).toEqual([
      { key: "main", kind: "figure", number: 1, label: "图 1" },
      { key: "params", kind: "table", number: 1, label: "表 1" },
    ]);
  });

  it("keeps unknown tokens and reports missing keys", () => {
    const result = renderFigureReferences("见 [[fig:ghost]]", FIGURES);
    expect(result.text).toBe("见 [[fig:ghost]]");
    expect(result.missing).toEqual(["ghost"]);
  });
});

describe("markdown rendering", () => {
  it("embeds images, snippets, captions and headings", () => {
    const markdown = renderFiguresMarkdown(FIGURES);
    expect(markdown).toContain("## 图表");
    expect(markdown).toContain("### 图 1 主图");
    expect(markdown).toContain("![图 1 主图](https://cdn.test/f1.png)");
    expect(markdown).toContain("### 图 2 结果图");
    expect(markdown).toContain("_（暂无图片）_");
    expect(markdown).toContain("### 表 1 参数表");
    expect(markdown).toContain("| a | b |");
  });
});

describe("latex rendering", () => {
  it("emits figure/table environments with captions and labels", () => {
    const latex = renderFiguresLatex(FIGURES, { escape: (text) => text });
    expect(latex).toContain("\\section*{图表}");
    expect(latex).toContain("\\begin{figure}[htbp]");
    expect(latex).toContain("\\includegraphics[width=\\linewidth]{https://cdn.test/f1.png}");
    expect(latex).toContain("\\caption{主图}");
    expect(latex).toContain("\\label{figure:main}");
    expect(latex).toContain("\\begin{table}[htbp]");
    expect(latex).toContain("\\label{table:params}");
    expect(latex).toContain("| a | b |");
  });

  it("uses a placeholder when no image/snippet exists", () => {
    const latex = renderFiguresLatex([figure({ id: "x", kind: "figure", key: "empty", title: "空图" })]);
    expect(latex).toContain("图片待补充");
  });
});

describe("docx captions", () => {
  it("returns caption lines and a dedicated section", () => {
    expect(renderFigureDocxCaptions(FIGURES)).toContain("图 1 主图");
    expect(renderFiguresDocxSection(FIGURES)?.title).toBe("图表");
    expect(renderFiguresDocxSection(FIGURES)?.content).toContain("表 1 参数表");
    expect(renderFiguresDocxSection([])).toBeNull();
  });
});
