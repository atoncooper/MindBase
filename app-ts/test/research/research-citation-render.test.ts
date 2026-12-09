import { describe, expect, it } from "vitest";
import {
  CITATION_RENDER_STYLES,
  citationNumbersOf,
  isCitationRenderStyle,
  numberCitations,
  renderCitations,
  toAcademicCitationStyle,
  toCitationRenderStyle,
  type CitationRenderEntry,
} from "../../src/services/research/citation-render.js";

/** Two library entries used by the renderer tests (structural subset of a library row). */
const ENTRIES: CitationRenderEntry[] = [
  { citeKey: "zhang2024", title: "A Survey", authors: ["San Zhang"], year: 2024 },
  { citeKey: "li2023", title: "Another Paper", authors: ["Si Li", "Wu Wang"], year: 2023 },
  { citeKey: "doe2022", title: "Third Paper", authors: [], year: 2022 },
];

describe("numberCitations", () => {
  it("numbers by first appearance across concatenated sections", () => {
    const numbers = numberCitations(["先 [@li2023]", "再 [@zhang2024] 与 [@li2023]"], ENTRIES);
    expect(numbers.order).toEqual(["li2023", "zhang2024"]);
    expect(numbers.byKey.get("li2023")).toBe(1);
    expect(numbers.byKey.get("zhang2024")).toBe(2);
    expect(numbers.missing).toEqual([]);
  });

  it("reports unknown keys without assigning numbers", () => {
    const numbers = numberCitations("见 [@nobody] 与 [@zhang2024]", ENTRIES);
    expect(numbers.missing).toEqual(["nobody"]);
    expect(numbers.byKey.has("nobody")).toBe(false);
  });
});

describe("renderCitations markdown/docx", () => {
  it("replaces Pandoc and legacy tokens with first-appearance numbers", () => {
    const result = renderCitations("A [@li2023] B [@zhang2024] C [li2023]", ENTRIES, "numbered");
    expect(result.text).toBe("A [1] B [2] C [1]");
    expect(result.citations).toEqual([
      { key: "li2023", number: 1 },
      { key: "zhang2024", number: 2 },
    ]);
  });

  it("turns existing LaTeX cite commands into numbers in markdown", () => {
    const result = renderCitations("前文 \\cite{zhang2024} 后文", ENTRIES, "ieee");
    expect(result.text).toBe("前文 [1] 后文");
    expect(result.citations).toEqual([{ key: "zhang2024", number: 1 }]);
  });

  it("keeps a multi-key group as one numeric group [1,2]", () => {
    const result = renderCitations("见 [@li2023; @zhang2024]", ENTRIES, "gb7714");
    expect(result.text).toBe("见 [1,2]");
  });

  it("renders APA author-year labels", () => {
    const result = renderCitations("见 [@zhang2024] 与 [@li2023]", ENTRIES, "apa");
    expect(result.text).toContain("(Zhang, 2024)");
    expect(result.text).toContain("(Li & Wang, 2023)");
  });

  it("renders a no-author entry as title, year", () => {
    const result = renderCitations("见 [@doe2022]", ENTRIES, "apa");
    expect(result.text).toContain('("Third Paper", 2022)');
  });

  it("keeps an unknown citation token and reports it in missing", () => {
    const result = renderCitations("见 [@nobody]", ENTRIES, "numbered");
    expect(result.text).toBe("见 [@nobody]");
    expect(result.citations).toEqual([]);
    expect(result.missing).toEqual(["nobody"]);
  });

  it("does not treat figure references, numbers or markdown links as citations", () => {
    const text = "[[fig:main]] [1] [图1] [paper](https://x.test) [@zhang2024]";
    const result = renderCitations(text, ENTRIES, "numbered");
    expect(result.text).toBe("[[fig:main]] [1] [图1] [paper](https://x.test) [1]");
  });

  it("ignores citation-looking text inside code fences and inline code", () => {
    const text = "示例：\`[@zhang2024]\` 与 \n\`\`\`\n[@zhang2024]\n\`\`\`\n真正引用 [@li2023]";
    const result = renderCitations(text, ENTRIES, "numbered");
    expect(result.text).toContain("示例：\`[@zhang2024]\`");
    expect(result.text).toContain("真正引用 [1]");
    expect(result.citations).toEqual([{ key: "li2023", number: 1 }]);
  });

  it("reuses a passed numbering so section-by-section rendering stays consistent", () => {
    const numbers = numberCitations(["第一段 [@zhang2024]", "第二段 [@li2023]"], ENTRIES);
    const first = renderCitations("第一段 [@zhang2024]", ENTRIES, "numbered", { numbers });
    const second = renderCitations("第二段 [@li2023]", ENTRIES, "numbered", { numbers });
    expect(first.text).toBe("第一段 [1]");
    expect(second.text).toBe("第二段 [2]");
    expect(citationNumbersOf(numbers)).toEqual([
      { key: "zhang2024", number: 1 },
      { key: "li2023", number: 2 },
    ]);
  });
});

describe("renderCitations latex target", () => {
  it("turns Pandoc/legacy tokens into \\cite and keeps raw LaTeX untouched", () => {
    const text = "公式 $E=mc^2$ 见 [@zhang2024]，另见 [li2023]，旧 \\cite{doe2022}。";
    const result = renderCitations(text, ENTRIES, "ieee", { target: "latex" });
    expect(result.text).toContain("$E=mc^2$");
    expect(result.text).toContain("\\cite{zhang2024}");
    expect(result.text).toContain("\\cite{li2023}");
    expect(result.text).toContain("\\cite{doe2022}");
    expect(result.text).not.toContain("[@zhang2024]");
  });

  it("does not escape percent signs or braces in the body", () => {
    const result = renderCitations("准确率 95% 时 {raw} 保留 [@zhang2024]", ENTRIES, "plain", { target: "latex" });
    expect(result.text).toContain("95%");
    expect(result.text).toContain("{raw}");
  });

  it("keeps unknown LaTeX citations (existing \\cite is passed through)", () => {
    const result = renderCitations("\\cite{unknown2020}", ENTRIES, "ieee", { target: "latex" });
    expect(result.text).toBe("\\cite{unknown2020}");
    expect(result.citations).toEqual([]);
    expect(result.missing).toEqual(["unknown2020"]);
  });
});

describe("style helpers", () => {
  it("maps the four project styles and validates render styles", () => {
    expect(CITATION_RENDER_STYLES).toContain("numbered");
    expect(toCitationRenderStyle("apa")).toBe("apa");
    expect(toCitationRenderStyle(undefined)).toBe("plain");
    expect(toAcademicCitationStyle("numbered")).toBe("plain");
    expect(toAcademicCitationStyle("ieee")).toBe("ieee");
    expect(isCitationRenderStyle("numbered")).toBe(true);
    expect(isCitationRenderStyle("chicago")).toBe(false);
  });
});
