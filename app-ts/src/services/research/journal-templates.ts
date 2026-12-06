/**
 * Journal LaTeX templates (IEEE / ACM / Elsevier / Springer / generic).
 *
 * Pure function: builds a complete .tex document around the manuscript body.
 * Only metadata (title/authors/keywords) is escaped; the body is inserted
 * verbatim so raw LaTeX from the manuscript (formulas, \cite, equation
 * environments) survives the export.
 */

/** Supported journal template ids. */
export const JOURNAL_TEMPLATE_IDS = ["ieee", "acm", "elsevier", "springer", "generic"] as const;

/** One journal template id. */
export type JournalTemplateId = (typeof JOURNAL_TEMPLATE_IDS)[number];

/** Metadata shown by the UI template picker. */
export interface JournalTemplateInfo {
  id: JournalTemplateId;
  label: string;
  description: string;
  documentClass: string;
}

/** Catalog of journal templates (order = picker order). */
export const JOURNAL_TEMPLATES: readonly JournalTemplateInfo[] = [
  {
    id: "ieee",
    label: "IEEE",
    description: "IEEEtran conference 模板，数字引用 \\cite；适合 IEEE 会议/期刊投稿。",
    documentClass: "\\documentclass[conference]{IEEEtran}",
  },
  {
    id: "acm",
    label: "ACM",
    description: "acmart sigconf 模板（双栏），适合 ACM 会议投稿。",
    documentClass: "\\documentclass[sigconf]{acmart}",
  },
  {
    id: "elsevier",
    label: "Elsevier",
    description: "elsarticle preprint 模板，适合 Elsevier 期刊投稿。",
    documentClass: "\\documentclass[preprint,12pt]{elsarticle}",
  },
  {
    id: "springer",
    label: "Springer",
    description: "Springer Nature sn-jnl 模板，适合 Springer 期刊投稿。",
    documentClass: "\\documentclass[sn-mathphys]{sn-jnl}",
  },
  {
    id: "generic",
    label: "通用（article + ctex）",
    description: "通用 article 模板，中英文均可（xelatex + ctex）。",
    documentClass: "\\documentclass[12pt]{article}",
  },
];

/** True when the value names a supported template. */
export function isJournalTemplate(value: unknown): value is JournalTemplateId {
  return typeof value === "string" && (JOURNAL_TEMPLATE_IDS as readonly string[]).includes(value);
}

/** Normalizes loose input; unknown values fall back to generic. */
export function normalizeJournalTemplate(value: unknown, fallback: JournalTemplateId = "generic"): JournalTemplateId {
  return isJournalTemplate(value) ? value : fallback;
}

/**
 * Guesses the template from the project's free-text target journal. Only used as
 * the default when the caller does not pass an explicit template.
 */
export function guessJournalTemplate(targetJournal: string | undefined): JournalTemplateId {
  const text = (targetJournal ?? "").toLowerCase();
  if (!text) return "generic";
  if (/ieee/.test(text)) return "ieee";
  if (/(^|[^a-z])acm([^a-z]|$)|association for computing machinery/.test(text)) return "acm";
  if (/elsevier/.test(text)) return "elsevier";
  if (/springer|nature/.test(text)) return "springer";
  return "generic";
}

/** LaTeX escapes for metadata (titles/authors/keywords only — body stays raw). */
const LATEX_ESCAPES: Record<string, string> = {
  "\\": "\\textbackslash{}",
  "&": "\\&",
  "%": "\\%",
  "$": "\\$",
  "#": "\\#",
  "_": "\\_",
  "{": "\\{",
  "}": "\\}",
  "~": "\\textasciitilde{}",
  "^": "\\textasciicircum{}",
};

/** Escapes LaTeX-special characters in metadata strings. */
export function escapeLatexMetadata(text: string): string {
  return text.replace(/[\\&%$#_{}~^]/g, (char) => LATEX_ESCAPES[char] ?? char);
}

/** Options accepted by renderLatexDocument. */
export interface LatexDocumentOptions {
  template?: JournalTemplateId;
  title: string;
  authors?: readonly string[];
  abstract?: string;
  keywords?: readonly string[];
  /** manuscript body: raw LaTeX (already includes \section commands / \cite) */
  body?: string;
  /** bibliography block (thebibliography) from bibliography.ts */
  references?: string;
  language?: "zh" | "en";
}

/** Comment header, appended to every template. */
function header(template: JournalTemplateId): string[] {
  return [
    "% 由 MindBase 科研工作台导出（journal template: " + template + "）",
    "% 中文稿件请使用 xelatex 编译（ctex 宏包）；投稿前请按目标期刊模板微调。",
  ];
}

/** Preamble lines for one template (ctex added for Chinese manuscripts). */
function preamble(template: JournalTemplateId, chinese: boolean): string[] {
  switch (template) {
    case "ieee":
      return [
        "\\documentclass[conference]{IEEEtran}",
        "\\usepackage{cite}",
        "\\usepackage{amsmath,amssymb,amsfonts}",
        "\\usepackage{graphicx}",
        "\\usepackage{textcomp}",
        "\\usepackage{xcolor}",
        ...(chinese ? ["\\usepackage[UTF8]{ctex}"] : []),
      ];
    case "acm":
      return ["\\documentclass[sigconf]{acmart}", "\\usepackage{booktabs}", ...(chinese ? ["\\usepackage[UTF8]{ctex}"] : [])];
    case "elsevier":
      return [
        "\\documentclass[preprint,12pt]{elsarticle}",
        "\\usepackage{graphicx}",
        ...(chinese ? ["\\usepackage[UTF8]{ctex}"] : []),
      ];
    case "springer":
      return [
        "\\documentclass[sn-mathphys]{sn-jnl}",
        "\\usepackage{graphicx}",
        "\\usepackage{amsmath}",
        ...(chinese ? ["\\usepackage[UTF8]{ctex}"] : []),
      ];
    case "generic":
    default:
      return [
        "\\documentclass[12pt]{article}",
        ...(chinese ? ["\\usepackage[UTF8]{ctex}"] : []),
        "\\usepackage{hyperref}",
        "\\usepackage[margin=2.5cm]{geometry}",
        "\\usepackage{graphicx}",
      ];
  }
}

/** \author{...} line per template; empty when no authors are known. */
function authorLine(template: JournalTemplateId, authors: readonly string[]): string | undefined {
  const escaped = authors.map((author) => escapeLatexMetadata(author.trim())).filter((author) => author !== "");
  if (escaped.length === 0) return undefined;
  if (template === "ieee") {
    return "\\author{\\IEEEauthorblockN{" + escaped.join(" \\and ") + "}}";
  }
  return "\\author{" + escaped.join(" \\and ") + "}";
}

/** Title/abstract/keywords block per template (title escaped, abstract raw). */
function frontMatter(template: JournalTemplateId, options: LatexDocumentOptions, chinese: boolean): string[] {
  const title = escapeLatexMetadata(options.title.trim());
  const author = authorLine(template, options.authors ?? []);
  const abstract = (options.abstract ?? "").trim();
  const keywords = (options.keywords ?? []).map((word) => escapeLatexMetadata(word.trim())).filter(Boolean);
  const lines: string[] = [];
  switch (template) {
    case "ieee":
      lines.push("\\title{" + title + "}");
      if (author) lines.push(author);
      lines.push("", "\\begin{document}", "\\maketitle", "");
      lines.push("\\begin{abstract}", abstract, "\\end{abstract}");
      if (keywords.length > 0) {
        lines.push("", "\\begin{IEEEkeywords}", keywords.join(", "), "\\end{IEEEkeywords}");
      }
      return lines;
    case "acm":
      lines.push("\\title{" + title + "}");
      if (author) lines.push(author);
      lines.push("", "\\begin{document}");
      lines.push("\\begin{abstract}", abstract, "\\end{abstract}");
      if (keywords.length > 0) lines.push("\\keywords{" + keywords.join(", ") + "}");
      lines.push("\\maketitle", "");
      return lines;
    case "elsevier":
      lines.push("\\begin{document}", "\\begin{frontmatter}", "\\title{" + title + "}");
      if (author) lines.push(author);
      lines.push("\\begin{abstract}", abstract, "\\end{abstract}");
      if (keywords.length > 0) lines.push("\\begin{keyword}", keywords.join(" \\sep "), "\\end{keyword}");
      lines.push("\\end{frontmatter}", "");
      return lines;
    case "springer":
      lines.push("\\title{" + title + "}");
      if (author) lines.push(author);
      lines.push("", "\\begin{document}", "\\maketitle", "");
      lines.push("\\begin{abstract}", abstract, "\\end{abstract}");
      if (keywords.length > 0) lines.push("", "\\keywords{" + keywords.join(", ") + "}");
      return lines;
    case "generic":
    default:
      lines.push("\\title{" + title + "}");
      if (author) lines.push(author);
      lines.push("\\date{\\today}", "", "\\begin{document}", "\\maketitle", "");
      lines.push("\\begin{abstract}", abstract, "\\end{abstract}");
      if (keywords.length > 0) {
        lines.push("", "\\noindent\\textbf{" + (chinese ? "关键词：" : "Keywords: ") + "}" + keywords.join(", "));
      }
      return lines;
  }
}

/** Renders a complete LaTeX document from the template, body and references. */
export function renderLatexDocument(options: LatexDocumentOptions): string {
  const template = normalizeJournalTemplate(options.template);
  const chinese = options.language !== "en";
  const body = (options.body ?? "").trim();
  const references = (options.references ?? "").trim();
  const lines: string[] = [...header(template), ...preamble(template, chinese), ...frontMatter(template, options, chinese)];
  if (body !== "") lines.push("", body);
  if (references !== "") lines.push("", references);
  lines.push("", "\\end{document}", "");
  return lines.join("\n");
}
