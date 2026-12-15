import { describe, it, expect } from "vitest";
import { SemanticChunker } from "../../src/rag/chunking.js";

const paragraph = (n: number, tag: string) =>
  Array.from({ length: n }, (_, i) => `${tag}这是第${i}句测试内容，用于填充分块器的长度统计。`).join(" ");

describe("SemanticChunker", () => {
  it("短文本返回单 chunk", () => {
    const chunker = new SemanticChunker();
    const chunks = chunker.chunk("这是一个很短的测试文本。");
    expect(chunks).toHaveLength(1);
    expect(chunks[0].displayText).toContain("测试文本");
  });

  it("空文本返回空数组", () => {
    expect(new SemanticChunker().chunk("")).toHaveLength(0);
  });

  it("长文本按 max_size 切分", () => {
    const chunker = new SemanticChunker({ targetSize: 100, minSize: 30, maxSize: 200, overlap: 20 });
    const text = paragraph(120, "A"); // Far beyond 200 characters
    const chunks = chunker.chunk(text);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) {
      expect(c.displayText.length).toBeLessThanOrEqual(400);
    }
  });

  it("embedding_text 带标题前缀且去重", () => {
    const chunker = new SemanticChunker();
    const chunks = chunker.chunk("正文内容。", "视频标题", "P1", null);
    expect(chunks[0].embeddingText.startsWith("P1 | 视频标题\n")).toBe(true);
  });

  it("标题行识别为 outline 内容类型", () => {
    const chunker = new SemanticChunker();
    const chunks = chunker.chunk("# 第一章\n\n第一章的具体内容，足够长。");
    expect(chunks[0].contentType).toBe("outline");
  });

  it("outline 边界切分", () => {
    const chunker = new SemanticChunker({ targetSize: 50, minSize: 10, maxSize: 90, overlap: 10 });
    const outline = "第一章 引言\n第二章 方法";
    const filler = "这一段是详细的阐述内容，用来把每个章节撑到超过目标块大小。".repeat(4);
    const text = `第一章 引言\n${filler}\n第二章 方法\n${filler}`;
    const chunks = chunker.chunk(text, "t", null, outline);
    expect(chunks.length).toBeGreaterThanOrEqual(2);
  });
});

describe("SemanticChunker protected Markdown blocks", () => {
  it("fenced code block 保持完整：内部空行/句子不在块内切分", () => {
    const chunker = new SemanticChunker({ targetSize: 120, minSize: 40, maxSize: 200, overlap: 20 });
    const code = [
      "```ts",
      "const first = 1;",
      "",
      "const second = first + 1。",
      "console.log(second);",
      "```",
    ].join("\n");
    const text = `下面是一段示例代码。\n\n${code}\n\n代码输出 2。`;
    const chunks = chunker.chunk(text);

    const holders = chunks.filter((c) => c.displayText.includes("const first = 1;"));
    expect(holders).toHaveLength(1);
    const holder = holders[0].displayText;
    // The whole block survives verbatim in one chunk (adjacent prose may share it).
    expect(holder).toContain(code);
  });

  it("Markdown 表格作为受保护块整体保留", () => {
    const chunker = new SemanticChunker({ targetSize: 80, minSize: 20, maxSize: 400, overlap: 10 });
    const table = ["| 名称 | 数值 |", "| --- | --- |", "| alpha | 1 |", "| beta | 2 |"].join("\n");
    const text = `下表列出主要指标。\n\n${table}\n\n以上指标用于对比。`;
    const chunks = chunker.chunk(text);

    const holders = chunks.filter((c) => c.displayText.includes("| alpha | 1 |"));
    expect(holders).toHaveLength(1);
    for (const row of ["| 名称 | 数值 |", "| --- | --- |", "| beta | 2 |"]) {
      expect(holders[0].displayText).toContain(row);
    }
  });

  it("省略首尾竖线的 Markdown 表格同样受保护", () => {
    const chunker = new SemanticChunker({ targetSize: 80, minSize: 20, maxSize: 400, overlap: 10 });
    const table = ["列A | 列B", "--- | ---", "alpha | 1", "beta | 2"].join("\n");
    const text = `下表列出主要指标。\n\n${table}\n\n以上指标用于对比。`;
    const chunks = chunker.chunk(text);

    const holders = chunks.filter((c) => c.displayText.includes("alpha | 1"));
    expect(holders).toHaveLength(1);
    for (const row of ["列A | 列B", "--- | ---", "beta | 2"]) {
      expect(holders[0].displayText).toContain(row);
    }
  });

  it("超长表格按行切分且每个分块重复表头", () => {
    const rows = Array.from({ length: 12 }, (_, i) => `| row-${i}-name | ${i} | ${"x".repeat(30)} |`);
    const table = ["| 名称 | 数值 | 说明 |", "| --- | --- | --- |", ...rows].join("\n");
    const chunker = new SemanticChunker({ targetSize: 100, minSize: 20, maxSize: 160, overlap: 10 });
    const chunks = chunker.chunk(table);

    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.displayText).toContain("| 名称 | 数值 | 说明 |");
      expect(chunk.displayText).toContain("| --- | --- | --- |");
    }
    const all = chunks.map((c) => c.displayText).join("\n");
    for (let i = 0; i < 12; i++) {
      expect(all).toContain(`| row-${i}-name | ${i} |`);
    }
  });

  it("连续列表块不参与句子切分：同一列表的条目留在同一分块", () => {
    const chunker = new SemanticChunker({ targetSize: 60, minSize: 20, maxSize: 200, overlap: 10 });
    const list = ["- 第一项：安装依赖。", "- 第二项：配置环境变量。", "- 第三项：启动服务。"].join("\n");
    const text = `操作步骤如下。\n\n${list}\n\n完成后即可使用。`;
    const chunks = chunker.chunk(text);

    const holders = chunks.filter((c) => c.displayText.includes("第一项"));
    expect(holders).toHaveLength(1);
    for (const item of ["第一项", "第二项", "第三项"]) {
      expect(holders[0].displayText).toContain(item);
    }
  });

  it("嵌套列表与续行保持在同一受保护块", () => {
    const chunker = new SemanticChunker({ targetSize: 50, minSize: 20, maxSize: 400, overlap: 10 });
    const list = [
      "1. 准备环境",
      "   - 安装 Node.js",
      "   - 安装依赖",
      "2. 启动服务",
      "   运行 npm run dev 即可。",
    ].join("\n");
    const chunks = chunker.chunk(`步骤：\n\n${list}`);
    const holder = chunks.find((c) => c.displayText.includes("准备环境"));
    expect(holder).toBeDefined();
    for (const line of ["安装 Node.js", "安装依赖", "启动服务", "运行 npm run dev 即可。"]) {
      expect(holder?.displayText).toContain(line);
    }
  });

  it("超长 fenced code 按行切分并保留围栏", () => {
    const lines = ["```js", ...Array.from({ length: 20 }, (_, i) => `const value${i} = ${i};`), "```"];
    const chunker = new SemanticChunker({ targetSize: 120, minSize: 20, maxSize: 160, overlap: 10 });
    const chunks = chunker.chunk(lines.join("\n"));

    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.displayText.startsWith("```js")).toBe(true);
      expect(chunk.displayText.trimEnd().endsWith("```")).toBe(true);
    }
    const all = chunks.map((c) => c.displayText).join("\n");
    for (let i = 0; i < 20; i++) {
      expect(all).toContain(`const value${i} = ${i};`);
    }
  });

  it("代码块之外的普通段落仍按段落/句子规则切分", () => {
    const chunker = new SemanticChunker({ targetSize: 100, minSize: 30, maxSize: 200, overlap: 20 });
    const text = [paragraph(40, "A"), "```", "code-line", "```", paragraph(40, "B")].join("\n\n");
    const chunks = chunker.chunk(text);
    expect(chunks.length).toBeGreaterThan(2);
    expect(chunks.some((c) => c.displayText.includes("code-line"))).toBe(true);
  });
});
