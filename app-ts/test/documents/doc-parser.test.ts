import { describe, it, expect } from "vitest";
import JSZip from "jszip";
import { parseDocument, isSupportedDocument, UnsupportedDocumentError } from "../../src/doc-parser/index.js";

/**
 * Document parser coverage: pptx (fabricated OOXML zip), docx (minimal valid
 * package fed to mammoth), html structure preservation, plain passthrough,
 * unsupported types.
 */

const slideXml = (paragraphs: string[]) => `<?xml version="1.0"?>
<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld><p:spTree>
    ${paragraphs
      .map(
        (text) =>
          `<p:sp><p:txBody><a:p><a:r><a:t>${text}</a:t></a:r></a:p></p:txBody></p:sp>`,
      )
      .join("\n")}
  </p:spTree></p:cSld>
</p:sld>`;

async function makePptx(slides: Record<number, string[]>): Promise<Buffer> {
  const zip = new JSZip();
  for (const [n, paragraphs] of Object.entries(slides)) {
    zip.file(`ppt/slides/slide${n}.xml`, slideXml(paragraphs));
  }
  return zip.generateAsync({ type: "nodebuffer" });
}

const DOCX_PARTS = {
  "[Content_Types].xml": `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
    <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
    <Default Extension="xml" ContentType="application/xml"/>
    <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
    <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
  </Types>`,
  "_rels/.rels": `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
    <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
  </Relationships>`,
  "word/_rels/document.xml.rels": `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
    <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
  </Relationships>`,
  "word/styles.xml": `<?xml version="1.0"?><w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
    <w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/></w:style>
  </w:styles>`,
  "word/document.xml": `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
    <w:body>
      <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>RAG &amp; 检索</w:t></w:r></w:p>
      <w:p><w:r><w:t>正文段落，讲述向量检索。</w:t></w:r></w:p>
      <w:tbl>
        <w:tr><w:tc><w:p><w:r><w:t>方法</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>召回</w:t></w:r></w:p></w:tc></w:tr>
      </w:tbl>
    </w:body>
  </w:document>`,
};

async function makeDocx(): Promise<Buffer> {
  const zip = new JSZip();
  for (const [path, content] of Object.entries(DOCX_PARTS)) {
    zip.file(path, content);
  }
  return zip.generateAsync({ type: "nodebuffer" });
}

/**
 * Minimal single-page PDF with one text run, valid enough for pdfjs (pdf-parse v2)
 * to load: 5 objects + a byte-accurate xref table.
 */
function makePdf(text: string): Buffer {
  const objects: string[] = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    "",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  const stream = "BT /F1 18 Tf 72 720 Td (" + text + ") Tj ET";
  objects[3] = "<< /Length " + stream.length + " >>\nstream\n" + stream + "\nendstream";
  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [];
  for (let i = 0; i < objects.length; i += 1) {
    offsets.push(pdf.length);
    pdf += i + 1 + " 0 obj\n" + objects[i] + "\nendobj\n";
  }
  const xrefStart = pdf.length;
  pdf += "xref\n0 " + (objects.length + 1) + "\n0000000000 65535 f \n";
  for (const offset of offsets) pdf += String(offset).padStart(10, "0") + " 00000 n \n";
  pdf +=
    "trailer\n<< /Size " +
    (objects.length + 1) +
    " /Root 1 0 R >>\nstartxref\n" +
    xrefStart +
    "\n%%EOF\n";
  return Buffer.from(pdf, "latin1");
}

describe("doc-parser", () => {
  it("pptx: slides in numeric order (slide10 after slide2), paragraphs joined, entities decoded", async () => {
    const buffer = await makePptx({
      1: ["向量检索", "概 & 述"],
      2: ["分块策略"],
      10: ["重排序"],
    });
    const { text, mime } = await parseDocument("deck.pptx", buffer);
    expect(mime).toContain("presentationml");

    const slideIdx = (n: number) => text.indexOf(`# 幻灯片 ${n}`);
    expect(slideIdx(1)).toBeGreaterThanOrEqual(0);
    expect(slideIdx(1)).toBeLessThan(slideIdx(2));
    expect(slideIdx(2)).toBeLessThan(slideIdx(10)); // numeric, not lexicographic

    expect(text).toContain("概 & 述"); // &amp; decoded
    expect(text).toContain("分块策略");
    expect(text).toContain("重排序");
  });

  it("pptx with no slides / broken zip → UnsupportedDocumentError", async () => {
    const empty = new JSZip();
    const emptyBuf = await empty.generateAsync({ type: "nodebuffer" });
    await expect(parseDocument("empty.pptx", emptyBuf)).rejects.toThrow(UnsupportedDocumentError);
    await expect(parseDocument("broken.pptx", Buffer.from("not a zip"))).rejects.toThrow(UnsupportedDocumentError);
  });

  it("docx: heading → markdown, paragraphs kept, table cells joined", async () => {
    const { text } = await parseDocument("report.docx", await makeDocx());
    expect(text).toContain("# RAG & 检索");
    expect(text).toContain("正文段落，讲述向量检索。");
    expect(text).toContain("方法 | 召回");
  }, 30000); // docx(mammoth) 冷加载在全量套件负载下会超 5s 默认超时

  it("pdf: extracts the text layer (pdf-parse v2 public entry)", async () => {
    const { text, mime } = await parseDocument("paper.pdf", makePdf("Hello Fulltext World"));
    expect(mime).toBe("application/pdf");
    expect(text).toContain("Hello Fulltext World");
  }, 30000); // pdfjs cold load in a loaded full suite can exceed the default timeout

  it("pdf: a corrupt payload rejects instead of returning empty text", async () => {
    await expect(parseDocument("broken.pdf", Buffer.from("not a pdf at all"))).rejects.toBeTruthy();
  }, 30000);

  it("html: headings/lists/tables survive as structure", async () => {
    const { text } = await parseDocument(
      "page.html",
      Buffer.from("<h2>标题甲</h2><p>段落乙</p><ul><li>项丙</li></ul><table><tr><td>A</td><td>B</td></tr></table>"),
    );
    expect(text).toContain("## 标题甲");
    expect(text).toContain("段落乙");
    expect(text).toContain("- 项丙");
    expect(text).toContain("A | B");
  });

  it("txt/md passthrough", async () => {
    const md = "# 标题\n\n正文";
    expect((await parseDocument("a.md", Buffer.from(md))).text).toBe(md);
  });

  it("unsupported: legacy .ppt and unknown extensions", async () => {
    await expect(parseDocument("legacy.ppt", Buffer.from("binary"))).rejects.toThrow(UnsupportedDocumentError);
    await expect(parseDocument("x.exe", Buffer.from("binary"))).rejects.toThrow(UnsupportedDocumentError);
    expect(() => {
      throw new UnsupportedDocumentError("legacy.ppt");
    }).toThrow(/pptx/);
  });

  it("isSupportedDocument: pptx yes, images require OCR", () => {
    expect(isSupportedDocument("a.pptx", false)).toBe(true);
    expect(isSupportedDocument("a.docx", false)).toBe(true);
    expect(isSupportedDocument("a.png", false)).toBe(false);
    expect(isSupportedDocument("a.png", true)).toBe(true);
  });
});
