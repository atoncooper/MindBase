/**
 * 科研 P1/P2 离线评测（research eval）— plan/1.0.25 item 15。
 *
 * 纯离线、确定性、无网络/LLM/Mongo 依赖；直接调用线上同一份纯函数：
 *  - citation-render：引用渲染（[@key] / \\cite / 旧式 [key] / 缺失键 / 代码块 / LaTeX 目标）；
 *  - compliance：投稿合规（字数、双盲、CRediT、参考文献数、图表数、缺省规则跳过）；
 *  - screening（PRISMA）：计数与不变量一致性。
 *
 * 运行（在 app-ts 下）：
 *   npm run research:eval                # 表格 + JSON 报告
 *   npm run research:eval -- --json      # 只输出机器可读 JSON
 *   npm run research:eval -- --verbose   # 表格中额外打印每条断言的实际值
 *
 * 退出码：0 = 全部通过；1 = 至少一个用例失败（或运行异常）；2 = 参数错误。
 *
 * 约定：本脚本只读应用代码、不写业务数据；输出的是评测事实，不是 LLM 质量结论。
 */

// logger 在 import 时创建文件 sink（config/default.yaml log.fileEnabled=true）并打一条
// "logging configured" 日志：评测必须零副作用且 --json 必须是纯 JSON，因此在导入应用模块
// 之前关闭文件日志、静默 stdout 日志（静态 import 会先于脚本体执行，所以应用模块一律用
// 下方的动态 import 加载）。
process.env.LOG__FILE_ENABLED ??= "false";
process.env.LOG__LEVEL ??= "silent";

import type { ComplianceInput, ComplianceReport } from "../src/services/research/compliance.js";
import type { CitationEntry } from "../src/services/research/citation-format.js";
import type { AcademicDocument, AcademicLiteratureEntry } from "../src/repository/academic.js";
import type { ResearchFigure } from "../src/repository/research-artifacts.js";
import type {
  PrismaFlow,
  ScreeningDecision,
  ScreeningDecisionValue,
  ScreeningStage,
} from "../src/repository/research-screening.js";

// ---------------------------------------------------------------------------
// 断言与结果模型
// ---------------------------------------------------------------------------

/** 一条用例的断言集合：失败信息用于表格/JSON，notes 仅在 --verbose 下打印。 */
class Assertions {
  private readonly failures: string[] = [];
  private readonly notes: string[] = [];

  /** 严格相等。 */
  eq(label: string, actual: unknown, expected: unknown): void {
    this.notes.push(label + " = " + formatValue(actual));
    if (!Object.is(actual, expected)) {
      this.failures.push(label + "：期望 " + formatValue(expected) + "，实际 " + formatValue(actual));
    }
  }

  /** 深相等（键排序后比较，与对象字段顺序无关）。 */
  deepEq(label: string, actual: unknown, expected: unknown): void {
    this.notes.push(label + " = " + formatValue(actual));
    if (canonicalJson(actual) !== canonicalJson(expected)) {
      this.failures.push(label + "：期望 " + formatValue(expected) + "，实际 " + formatValue(actual));
    }
  }

  /** 布尔条件。 */
  ok(label: string, condition: boolean, detail = ""): void {
    this.notes.push(label + " = " + (condition ? "true" : "false") + (detail ? "（" + detail + "）" : ""));
    if (!condition) this.failures.push(label + (detail ? "：" + detail : "：条件不成立"));
  }

  /** 文本包含片段。 */
  includes(label: string, haystack: string, needle: string): void {
    this.notes.push(label + " contains " + formatValue(needle));
    if (!haystack.includes(needle)) {
      this.failures.push(label + "：期望包含 " + formatValue(needle) + "，实际 " + formatValue(haystack));
    }
  }

  /** 文本不包含片段。 */
  excludes(label: string, haystack: string, needle: string): void {
    this.notes.push(label + " not contains " + formatValue(needle));
    if (haystack.includes(needle)) {
      this.failures.push(label + "：不应包含 " + formatValue(needle) + "，实际 " + formatValue(haystack));
    }
  }

  get failureLines(): readonly string[] {
    return this.failures;
  }

  get noteLines(): readonly string[] {
    return this.notes;
  }
}

type SuiteId = "citation-render" | "compliance" | "prisma";

/** 指标字段名（JSON 里稳定输出，便于 CI 归档/对比）。 */
type MetricId = "citationRenderAccuracy" | "complianceHitRate" | "prismaConsistency";

interface EvalCase {
  id: string;
  title: string;
  run(assertions: Assertions): void;
}

interface EvalSuite {
  id: SuiteId;
  title: string;
  metric: MetricId;
  cases: EvalCase[];
}

interface CaseResult {
  suite: SuiteId;
  id: string;
  title: string;
  passed: boolean;
  failures: string[];
  notes?: string[];
}

interface SuiteResult {
  id: SuiteId;
  title: string;
  total: number;
  passed: number;
  failed: number;
  cases: CaseResult[];
}

interface EvalReport {
  name: "research-eval";
  plan: "1.0.25-Research-P1P2";
  offline: true;
  generatedAt: string;
  node: string;
  suites: SuiteResult[];
  metrics: Record<MetricId, number> & { overallPassRate: number };
  totals: { total: number; passed: number; failed: number };
}

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

/** 单条断言值的展示上限（表格/失败信息不会刷屏）。 */
const MAX_VALUE_CHARS = 220;

function formatValue(value: unknown): string {
  let text: string;
  if (typeof value === "string") text = value;
  else if (value === undefined) text = "undefined";
  else text = JSON.stringify(value);
  if (text === undefined) text = String(value);
  const compact = text.replace(/\r?\n/g, "\\n");
  return compact.length > MAX_VALUE_CHARS ? compact.slice(0, MAX_VALUE_CHARS - 1) + "…" : compact;
}

/** 键排序后的 JSON，用于与字段顺序无关的深比较。 */
function canonicalJson(value: unknown): string {
  const walk = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(walk);
    if (input !== null && typeof input === "object") {
      const record = input as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(record).sort()) out[key] = walk(record[key]);
      return out;
    }
    return input;
  };
  return JSON.stringify(walk(value));
}

/** 终端显示宽度（CJK/全角按 2 列，其余按 1 列），用于表格对齐。 */
function displayWidth(text: string): number {
  let width = 0;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    const wide =
      (code >= 0x1100 && code <= 0x115f) ||
      (code >= 0x2e80 && code <= 0xa4cf) ||
      (code >= 0xac00 && code <= 0xd7a3) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xfe30 && code <= 0xfe4f) ||
      (code >= 0xff00 && code <= 0xff60) ||
      (code >= 0xffe0 && code <= 0xffe6);
    width += wide ? 2 : 1;
  }
  return width;
}

function padDisplay(text: string, width: number): string {
  return text + " ".repeat(Math.max(0, width - displayWidth(text)));
}

function percent(value: number): string {
  return (value * 100).toFixed(1) + "%";
}

/** 合规报告里某条检查的状态（id 不存在 = "missing"，作为评测失败暴露）。 */
function statusOf(report: ComplianceReport, id: string): string {
  return report.checks.find((check) => check.id === id)?.status ?? "missing";
}

/** 合规报告里某条检查的说明文本。 */
function detailOf(report: ComplianceReport, id: string): string {
  return report.checks.find((check) => check.id === id)?.detail ?? "";
}

// ---------------------------------------------------------------------------
// 用例夹具（与单测同构；评测只依赖纯函数）
// ---------------------------------------------------------------------------

const CITATION_ENTRIES: CitationEntry[] = [
  { citeKey: "zhang2024", title: "A Survey", authors: ["San Zhang"], year: 2024 },
  { citeKey: "li2023", title: "Another Paper", authors: ["Si Li", "Wu Wang"], year: 2023 },
  { citeKey: "doe2022", title: "Third Paper", authors: [], year: 2022 },
];

/** 合规评测的项目夹具：只填被评估器读取的字段。 */
type ProjectFixture = NonNullable<ComplianceInput["project"]>;

function projectFixture(venueRequirements: string): ProjectFixture {
  return { title: "P", venueRequirements, citationStyle: "plain", language: "zh" };
}

/** 一条文献库记录（契约必填字段齐全；序号保证 id 唯一）。 */
function literatureEntry(index: number, overrides: Partial<AcademicLiteratureEntry> = {}): AcademicLiteratureEntry {
  return {
    id: "lit-" + index,
    uid: "u-eval",
    projectId: "p-eval",
    citeKey: "ref" + index,
    title: "Paper " + index,
    authors: ["Author " + index],
    year: 2020 + (index % 5),
    source: "manual",
    verified: false,
    importedAt: 1_000 + index,
    ...overrides,
  };
}

/** 一张图/表记录。 */
function figureRow(index: number, kind: "figure" | "table"): ResearchFigure {
  const id = kind + "-" + index;
  return { id, uid: "u-eval", projectId: "p-eval", kind, key: id, title: id, createdAt: 1_000, updatedAt: 1_000 };
}

/** 稿件夹具：章节 content 是评测输入，key 缺省按位置派生。 */
function manuscript(
  sections: Array<{ key?: string; title: string; content: string }>,
  title = "评测稿件",
): Pick<AcademicDocument, "id" | "projectId" | "title" | "sections"> {
  return {
    id: "doc-eval",
    projectId: "p-eval",
    title,
    sections: sections.map((section, index) => ({
      key: section.key ?? "s" + index,
      title: section.title,
      content: section.content,
      order: index,
      updatedAt: 1_000,
    })),
  };
}

/** 一条筛选判定记录（id 由入参派生，评测内唯一即可）。 */
function screeningDecision(
  literatureId: string,
  stage: ScreeningStage,
  decision: ScreeningDecisionValue,
  createdAt: number,
): ScreeningDecision {
  return {
    id: "decision-" + literatureId + "-" + stage + "-" + decision + "-" + createdAt,
    uid: "u-eval",
    projectId: "p-eval",
    literatureId,
    stage,
    decision,
    reviewerUid: "u-eval",
    createdAt,
  };
}

// ---------------------------------------------------------------------------
// 应用模块：动态导入（先关闭文件日志）与类型
// ---------------------------------------------------------------------------

type CitationModule = typeof import("../src/services/research/citation-render.js");
type ComplianceModule = typeof import("../src/services/research/compliance.js");
type ScreeningModule = typeof import("../src/services/research/screening.js");

interface ResearchModules {
  citation: CitationModule;
  compliance: ComplianceModule;
  screening: ScreeningModule;
}

async function loadModules(): Promise<ResearchModules> {
  const citation = await import("../src/services/research/citation-render.js");
  const compliance = await import("../src/services/research/compliance.js");
  const screening = await import("../src/services/research/screening.js");
  return { citation, compliance, screening };
}

// ---------------------------------------------------------------------------
// 套件一：引用渲染
// ---------------------------------------------------------------------------

function citationRenderSuite(m: ResearchModules): EvalSuite {
  const { renderCitations, numberCitations, citationNumbersOf } = m.citation;
  return {
    id: "citation-render",
    title: "引用渲染（citation-render）",
    metric: "citationRenderAccuracy",
    cases: [
      {
        id: "pandoc-bracket",
        title: "Pandoc [@key] 渲染为首现编号",
        run(a) {
          const result = renderCitations("已有研究 [@zhang2024] 表明。", CITATION_ENTRIES, "numbered");
          a.eq("text", result.text, "已有研究 [1] 表明。");
          a.deepEq("citations", result.citations, [{ key: "zhang2024", number: 1 }]);
          a.deepEq("missing", result.missing, []);
        },
      },
      {
        id: "latex-cite-command",
        title: "\\cite / \\citep 在 Markdown 目标下转编号",
        run(a) {
          const result = renderCitations("前文 \\cite{zhang2024} 后文 \\citep{li2023}。", CITATION_ENTRIES, "ieee");
          a.eq("text", result.text, "前文 [1] 后文 [2]。");
          a.deepEq("citations", result.citations, [
            { key: "zhang2024", number: 1 },
            { key: "li2023", number: 2 },
          ]);
        },
      },
      {
        id: "legacy-bracket-key",
        title: "旧式 [key] 括号引用",
        run(a) {
          const result = renderCitations("见 [li2023]。", CITATION_ENTRIES, "numbered");
          a.eq("text", result.text, "见 [1]。");
          a.deepEq("citations", result.citations, [{ key: "li2023", number: 1 }]);
        },
      },
      {
        id: "multi-key-group",
        title: "多键组保持为单个编号组 [1,2]",
        run(a) {
          const result = renderCitations("见 [@li2023; @zhang2024]。", CITATION_ENTRIES, "gb7714");
          a.eq("text", result.text, "见 [1,2]。");
          a.deepEq("citations", result.citations, [
            { key: "li2023", number: 1 },
            { key: "zhang2024", number: 2 },
          ]);
        },
      },
      {
        id: "apa-author-year",
        title: "APA 作者-年份标签（含无作者条目的标题+年份）",
        run(a) {
          const result = renderCitations("见 [@zhang2024] 与 [@li2023]、[@doe2022]。", CITATION_ENTRIES, "apa");
          a.includes("zhang", result.text, "(Zhang, 2024)");
          a.includes("li", result.text, "(Li & Wang, 2023)");
          a.includes("doe", result.text, '("Third Paper", 2022)');
        },
      },
      {
        id: "missing-key",
        title: "缺失键保留原文并报告 missing",
        run(a) {
          const result = renderCitations("见 [@nobody]。", CITATION_ENTRIES, "numbered");
          a.eq("text", result.text, "见 [@nobody]。");
          a.deepEq("citations", result.citations, []);
          a.deepEq("missing", result.missing, ["nobody"]);
        },
      },
      {
        id: "code-block",
        title: "代码块/行内代码中的引用不参与渲染",
        run(a) {
          const text = "示例：`[@zhang2024]` 与\n```\n[@zhang2024]\n```\n真正引用 [@li2023]";
          const result = renderCitations(text, CITATION_ENTRIES, "numbered");
          a.includes("inline-code-intact", result.text, "`[@zhang2024]`");
          a.includes("fence-intact", result.text, "[@zhang2024]\n```");
          a.includes("real-citation", result.text, "真正引用 [1]");
          a.deepEq("citations", result.citations, [{ key: "li2023", number: 1 }]);
          a.deepEq("missing", result.missing, []);
        },
      },
      {
        id: "non-citation-brackets",
        title: "图表引用 / 数字 / Markdown 链接不误判为引用",
        run(a) {
          const text = "[[fig:main]] [1] [图1] [paper](https://x.test) [@zhang2024]";
          const result = renderCitations(text, CITATION_ENTRIES, "numbered");
          a.eq("text", result.text, "[[fig:main]] [1] [图1] [paper](https://x.test) [1]");
          a.deepEq("citations", result.citations, [{ key: "zhang2024", number: 1 }]);
        },
      },
      {
        id: "latex-target",
        title: "LaTeX 目标：新引用转 \\cite 且原文公式/已有 \\cite 保留",
        run(a) {
          const result = renderCitations(
            "见 [@zhang2024]，旧 \\cite{doe2022}，公式 $E=mc^2$。",
            CITATION_ENTRIES,
            "ieee",
            { target: "latex" },
          );
          a.includes("latex-cite-new", result.text, "\\cite{zhang2024}");
          a.includes("latex-cite-existing", result.text, "\\cite{doe2022}");
          a.includes("math-preserved", result.text, "$E=mc^2$");
          a.excludes("no-pandoc-left", result.text, "[@zhang2024]");
        },
      },
      {
        id: "latex-unknown-cite",
        title: "LaTeX 目标保留未知 \\cite 并报告 missing",
        run(a) {
          const result = renderCitations("\\cite{unknown2020}", CITATION_ENTRIES, "ieee", { target: "latex" });
          a.eq("text", result.text, "\\cite{unknown2020}");
          a.deepEq("citations", result.citations, []);
          a.deepEq("missing", result.missing, ["unknown2020"]);
        },
      },
      {
        id: "section-numbering",
        title: "跨章节首现编号一致（预编号复用）",
        run(a) {
          const numbers = numberCitations(["第一段 [@zhang2024]", "第二段 [@li2023]"], CITATION_ENTRIES);
          a.deepEq("order", numbers.order, ["zhang2024", "li2023"]);
          a.eq("number:zhang2024", numbers.byKey.get("zhang2024"), 1);
          a.eq("number:li2023", numbers.byKey.get("li2023"), 2);
          const first = renderCitations("第一段 [@zhang2024]", CITATION_ENTRIES, "numbered", { numbers });
          const second = renderCitations("第二段 [@li2023]", CITATION_ENTRIES, "numbered", { numbers });
          a.eq("first-section", first.text, "第一段 [1]");
          a.eq("second-section", second.text, "第二段 [2]");
          a.deepEq("citationNumbersOf", citationNumbersOf(numbers), [
            { key: "zhang2024", number: 1 },
            { key: "li2023", number: 2 },
          ]);
        },
      },
      {
        id: "style-mapping",
        title: "渲染风格 / 项目风格互映射与校验",
        run(a) {
          a.deepEq("render-styles", [...m.citation.CITATION_RENDER_STYLES], ["plain", "numbered", "apa", "ieee", "gb7714"]);
          a.eq("to-render:apa", m.citation.toCitationRenderStyle("apa"), "apa");
          a.eq("to-render:ieee", m.citation.toCitationRenderStyle("ieee"), "ieee");
          a.eq("to-render:undefined", m.citation.toCitationRenderStyle(undefined), "plain");
          a.eq("from-render:numbered", m.citation.toAcademicCitationStyle("numbered"), "plain");
          a.eq("from-render:gb7714", m.citation.toAcademicCitationStyle("gb7714"), "gb7714");
          a.ok("valid:numbered", m.citation.isCitationRenderStyle("numbered"));
          a.ok("invalid:chicago", !m.citation.isCitationRenderStyle("chicago"));
        },
      },
    ],
  };
}

// ---------------------------------------------------------------------------
// 套件二：投稿合规（compliance）
// ---------------------------------------------------------------------------

function complianceSuite(m: ResearchModules): EvalSuite {
  const { evaluateCompliance, parseVenueRequirements, mergeRequirements } = m.compliance;
  return {
    id: "compliance",
    title: "投稿合规（compliance）",
    metric: "complianceHitRate",
    cases: [
      {
        id: "venue-parse-zh",
        title: "中文期刊要求解析（字数/页数/图表/文献/格式/声明）",
        run(a) {
          const requirements = parseVenueRequirements(
            "字数不超过 8000 字；页数 ≤ 12；图不超过 6 幅；表最多 3 个；参考文献不少于 30 篇；要求 IEEE 格式；双盲评审；需提供数据可用性声明、利益冲突声明与 CRediT 作者贡献。",
          );
          a.eq("wordLimitMax", requirements.wordLimitMax, 8_000);
          a.eq("pageLimitMax", requirements.pageLimitMax, 12);
          a.eq("figureLimitMax", requirements.figureLimitMax, 6);
          a.eq("tableLimitMax", requirements.tableLimitMax, 3);
          a.eq("referenceLimitMin", requirements.referenceLimitMin, 30);
          a.eq("citationStyle", requirements.citationStyle, "ieee");
          a.eq("anonymized", requirements.anonymized, true);
          a.eq("requireDataAvailability", requirements.requireDataAvailability, true);
          a.eq("requireConflictOfInterest", requirements.requireConflictOfInterest, true);
          a.eq("requireCredit", requirements.requireCredit, true);
        },
      },
      {
        id: "venue-parse-en",
        title: "英文期刊要求解析（页数/最少字数/图/文献/格式）",
        run(a) {
          const requirements = parseVenueRequirements(
            "Manuscripts should be no more than 12 pages and at least 3000 words; no more than 8 figures; at least 25 references; APA style.",
          );
          a.eq("pageLimitMax", requirements.pageLimitMax, 12);
          a.eq("wordLimitMin", requirements.wordLimitMin, 3_000);
          a.eq("figureLimitMax", requirements.figureLimitMax, 8);
          a.eq("referenceLimitMin", requirements.referenceLimitMin, 25);
          a.eq("citationStyle", requirements.citationStyle, "apa");
        },
      },
      {
        id: "venue-parse-empty",
        title: "空/无规则文本解析为空要求",
        run(a) {
          a.deepEq("blank", parseVenueRequirements(""), {});
          a.deepEq("no-rules", parseVenueRequirements("请按期刊官网要求排版。"), {});
        },
      },
      {
        id: "word-limit-fail",
        title: "字数超上限 → fail",
        run(a) {
          const report = evaluateCompliance({
            document: manuscript([{ title: "引言", content: "字".repeat(9_000) }]),
            project: projectFixture("字数不超过 8000 字。"),
          });
          a.ok("passed:false", !report.passed);
          a.ok("metrics.wordCount>8000", report.metrics.wordCount > 8_000, "wordCount=" + report.metrics.wordCount);
          a.eq("word-count:status", statusOf(report, "word-count"), "fail");
          a.includes("word-count:detail", detailOf(report, "word-count"), "8000");
          a.eq("page-estimate:status", statusOf(report, "page-estimate"), "pass");
        },
      },
      {
        id: "word-near-limit-warn",
        title: "字数接近上限（≥90%）→ warn 且不影响 passed",
        run(a) {
          const report = evaluateCompliance({
            document: manuscript([{ title: "引言", content: "字".repeat(7_600) }]),
            project: projectFixture("字数不超过 8000 字。"),
          });
          a.eq("word-count:status", statusOf(report, "word-count"), "warn");
          a.ok("passed:true", report.passed);
        },
      },
      {
        id: "word-limit-pass",
        title: "字数在上限内 → pass",
        run(a) {
          const report = evaluateCompliance({
            document: manuscript([{ title: "引言", content: "字".repeat(1_000) }]),
            project: projectFixture("字数不超过 8000 字。"),
          });
          a.eq("word-count:status", statusOf(report, "word-count"), "pass");
          a.ok("passed:true", report.passed);
        },
      },
      {
        id: "double-blind-fail",
        title: "双盲要求但正文含邮箱/基金/致谢 → fail",
        run(a) {
          const report = evaluateCompliance({
            document: manuscript([
              {
                title: "致谢",
                content: "联系邮箱 author@example.com；基金项目：国家自然科学基金（No. 12345）；Acknowledgements: thanks.",
              },
            ]),
            project: projectFixture("双盲评审。"),
          });
          a.eq("anonymization:status", statusOf(report, "anonymization"), "fail");
          a.includes("anonymization:detail", detailOf(report, "anonymization"), "邮箱");
          a.ok("passed:false", !report.passed);
        },
      },
      {
        id: "double-blind-pass",
        title: "双盲要求且正文无身份信息 → pass",
        run(a) {
          const report = evaluateCompliance({
            document: manuscript([{ title: "引言", content: "本文提出一种新的图神经网络方法。" }]),
            project: projectFixture("双盲评审。"),
          });
          a.eq("anonymization:status", statusOf(report, "anonymization"), "pass");
          a.ok("passed:true", report.passed);
        },
      },
      {
        id: "credit-missing",
        title: "要求 CRediT 但缺少作者贡献章节 → fail",
        run(a) {
          const report = evaluateCompliance({
            document: manuscript([{ title: "引言", content: "正文。" }]),
            project: projectFixture("需提供 CRediT 作者贡献。"),
          });
          a.eq("credit:status", statusOf(report, "credit"), "fail");
          a.includes("credit:detail", detailOf(report, "credit"), "CRediT");
          a.ok("passed:false", !report.passed);
        },
      },
      {
        id: "credit-present",
        title: "要求 CRediT 且存在作者贡献章节 → pass",
        run(a) {
          const report = evaluateCompliance({
            document: manuscript([
              { key: "intro", title: "引言", content: "正文。" },
              { key: "credit", title: "作者贡献", content: "张三：方法；李四：实验。" },
            ]),
            project: projectFixture("需提供 CRediT 作者贡献。"),
          });
          a.eq("credit:status", statusOf(report, "credit"), "pass");
          a.ok("passed:true", report.passed);
        },
      },
      {
        id: "reference-count-too-few",
        title: "参考文献数低于下限 → fail",
        run(a) {
          const report = evaluateCompliance({
            document: manuscript([{ title: "引言", content: "正文。" }]),
            project: projectFixture("参考文献不少于 30 篇。"),
            entries: Array.from({ length: 5 }, (_, index) => literatureEntry(index + 1)),
          });
          a.eq("reference-count:status", statusOf(report, "reference-count"), "fail");
          a.eq("metrics.referenceCount", report.metrics.referenceCount, 5);
          a.ok("passed:false", !report.passed);
        },
      },
      {
        id: "reference-count-pass",
        title: "参考文献数满足下限 → pass（元数据完整时格式也 pass）",
        run(a) {
          const report = evaluateCompliance({
            document: manuscript([{ title: "引言", content: "正文。" }]),
            project: projectFixture("参考文献不少于 10 篇。"),
            entries: Array.from({ length: 12 }, (_, index) => literatureEntry(index + 1)),
          });
          a.eq("reference-count:status", statusOf(report, "reference-count"), "pass");
          a.eq("reference-format:status", statusOf(report, "reference-format"), "pass");
          a.ok("passed:true", report.passed);
        },
      },
      {
        id: "figure-count-fail",
        title: "图数量超上限（图表实体行）→ fail",
        run(a) {
          const report = evaluateCompliance({
            document: manuscript([{ title: "引言", content: "见 [[fig:a]]。" }]),
            project: projectFixture("图不超过 6 幅。"),
            figures: Array.from({ length: 7 }, (_, index) => figureRow(index + 1, "figure")),
          });
          a.eq("figure-count:status", statusOf(report, "figure-count"), "fail");
          a.eq("metrics.figureCount", report.metrics.figureCount, 7);
          a.ok("passed:false", !report.passed);
        },
      },
      {
        id: "skip-without-requirements",
        title: "未指定要求时规则检查 skip、空文献库 warn，不阻断 passed",
        run(a) {
          const report = evaluateCompliance({
            document: manuscript([{ title: "引言", content: "短正文。" }]),
            project: null,
          });
          a.ok("passed:true", report.passed);
          a.deepEq("requirements", report.requirements, {});
          a.eq("word-count:status", statusOf(report, "word-count"), "skip");
          a.eq("page-estimate:status", statusOf(report, "page-estimate"), "pass");
          a.eq("reference-count:status", statusOf(report, "reference-count"), "warn");
        },
      },
      {
        id: "merge-explicit-override",
        title: "显式 requirements 逐字段覆盖解析值",
        run(a) {
          const merged = mergeRequirements({ wordLimitMax: 8_000, anonymized: true }, { wordLimitMax: 6_000 });
          a.eq("wordLimitMax", merged.wordLimitMax, 6_000);
          a.eq("anonymized", merged.anonymized, true);
          a.deepEq("merged", merged, { wordLimitMax: 6_000, anonymized: true });
        },
      },
      {
        id: "citation-count-metric",
        title: "引用键计数去重（同键多次只计一次）",
        run(a) {
          const report = evaluateCompliance({
            document: manuscript([{ title: "引言", content: "见 [@ref1] 与 [@ref2]，再引 [@ref1]。" }]),
            project: null,
          });
          a.eq("metrics.citationCount", report.metrics.citationCount, 2);
        },
      },
      {
        id: "required-sections",
        title: "显式要求的章节缺失 → fail",
        run(a) {
          const report = evaluateCompliance({
            document: manuscript([{ title: "引言", content: "正文。" }]),
            project: null,
            requirements: { requiredSections: ["引言", "方法"] },
          });
          a.eq("required-sections:status", statusOf(report, "required-sections"), "fail");
          a.includes("required-sections:detail", detailOf(report, "required-sections"), "方法");
        },
      },
    ],
  };
}

// ---------------------------------------------------------------------------
// 套件三：PRISMA 计数一致性（screening）
// ---------------------------------------------------------------------------

/** 断言一条计算出的 PRISMA 流与期望一致，并校验全部不变量。 */
function expectFlow(a: Assertions, flow: PrismaFlow, expected: PrismaFlow): void {
  a.deepEq("prisma", flow, expected);
  a.eq("invariant:sum", flow.included + flow.excluded + flow.awaiting, flow.identified);
  a.eq("invariant:dedupe", flow.deduplicated, flow.identified);
  a.ok("invariant:awaiting>=0", flow.awaiting >= 0, "awaiting=" + flow.awaiting);
  a.ok("invariant:screened<=identified", flow.screened <= flow.identified);
  a.ok("invariant:fullTextExcluded<=fullTextAssessed", flow.fullTextExcluded <= flow.fullTextAssessed);
}

function prismaSuite(m: ResearchModules): EvalSuite {
  const { computePrisma, decisionBreakdown } = m.screening;
  return {
    id: "prisma",
    title: "系统综述 PRISMA（screening）",
    metric: "prismaConsistency",
    cases: [
      {
        id: "empty-library",
        title: "空文献库 → 全零",
        run(a) {
          expectFlow(a, computePrisma([], []), {
            identified: 0,
            deduplicated: 0,
            screened: 0,
            included: 0,
            excluded: 0,
            fullTextAssessed: 0,
            fullTextExcluded: 0,
            awaiting: 0,
          });
        },
      },
      {
        id: "mixed-flow",
        title: "标题/全文混合判定 → included/excluded/awaiting 与全文计数一致",
        run(a) {
          const entries = [literatureEntry(1), literatureEntry(2), literatureEntry(3), literatureEntry(4)];
          const decisions: ScreeningDecision[] = [
            screeningDecision(entries[0].id, "title_abstract", "include", 1),
            screeningDecision(entries[1].id, "title_abstract", "include", 1),
            screeningDecision(entries[1].id, "full_text", "exclude", 2),
            screeningDecision(entries[2].id, "title_abstract", "maybe", 1),
          ];
          expectFlow(a, computePrisma(entries, decisions), {
            identified: 4,
            deduplicated: 4,
            screened: 3,
            included: 1,
            excluded: 1,
            fullTextAssessed: 1,
            fullTextExcluded: 1,
            awaiting: 2,
          });
        },
      },
      {
        id: "title-exclude-fulltext-include",
        title: "标题排除后全文纳入 → 最终以全文为准",
        run(a) {
          const entries = [literatureEntry(1), literatureEntry(2)];
          const decisions: ScreeningDecision[] = [
            screeningDecision(entries[0].id, "title_abstract", "exclude", 1),
            screeningDecision(entries[0].id, "full_text", "include", 2),
            screeningDecision(entries[1].id, "title_abstract", "exclude", 1),
          ];
          expectFlow(a, computePrisma(entries, decisions), {
            identified: 2,
            deduplicated: 2,
            screened: 2,
            included: 1,
            excluded: 1,
            fullTextAssessed: 1,
            fullTextExcluded: 0,
            awaiting: 0,
          });
        },
      },
      {
        id: "maybe-only",
        title: "仅 maybe 判定 → 计入 screened，不计入 included/excluded",
        run(a) {
          const entries = [literatureEntry(1)];
          const decisions = [screeningDecision(entries[0].id, "title_abstract", "maybe", 1)];
          expectFlow(a, computePrisma(entries, decisions), {
            identified: 1,
            deduplicated: 1,
            screened: 1,
            included: 0,
            excluded: 0,
            fullTextAssessed: 0,
            fullTextExcluded: 0,
            awaiting: 1,
          });
        },
      },
      {
        id: "latest-decision-wins",
        title: "同阶段多条判定 → 最新一条生效",
        run(a) {
          const entries = [literatureEntry(1), literatureEntry(2)];
          const decisions: ScreeningDecision[] = [
            screeningDecision(entries[0].id, "title_abstract", "maybe", 1),
            screeningDecision(entries[0].id, "title_abstract", "include", 2),
            screeningDecision(entries[1].id, "title_abstract", "include", 1),
            screeningDecision(entries[1].id, "title_abstract", "exclude", 2),
          ];
          expectFlow(a, computePrisma(entries, decisions), {
            identified: 2,
            deduplicated: 2,
            screened: 2,
            included: 1,
            excluded: 1,
            fullTextAssessed: 0,
            fullTextExcluded: 0,
            awaiting: 0,
          });
        },
      },
      {
        id: "fulltext-stage-wins",
        title: "全文阶段优先于标题阶段（不按时间先后）",
        run(a) {
          const entries = [literatureEntry(1)];
          const decisions: ScreeningDecision[] = [
            screeningDecision(entries[0].id, "full_text", "include", 1),
            screeningDecision(entries[0].id, "title_abstract", "exclude", 2),
          ];
          expectFlow(a, computePrisma(entries, decisions), {
            identified: 1,
            deduplicated: 1,
            screened: 1,
            included: 1,
            excluded: 0,
            fullTextAssessed: 1,
            fullTextExcluded: 0,
            awaiting: 0,
          });
        },
      },
      {
        id: "fulltext-maybe-then-exclude",
        title: "全文阶段 maybe → exclude：fullTextExcluded 一致",
        run(a) {
          const entries = [literatureEntry(1)];
          const decisions: ScreeningDecision[] = [
            screeningDecision(entries[0].id, "full_text", "maybe", 1),
            screeningDecision(entries[0].id, "full_text", "exclude", 2),
          ];
          expectFlow(a, computePrisma(entries, decisions), {
            identified: 1,
            deduplicated: 1,
            screened: 0,
            included: 0,
            excluded: 1,
            fullTextAssessed: 1,
            fullTextExcluded: 1,
            awaiting: 0,
          });
        },
      },
      {
        id: "breakdown-counts",
        title: "reviewer/stage 明细计数与判定条数一致",
        run(a) {
          const decisions: ScreeningDecision[] = [
            screeningDecision("lit-a", "title_abstract", "include", 1),
            screeningDecision("lit-b", "title_abstract", "include", 1),
            screeningDecision("lit-c", "full_text", "exclude", 2),
          ];
          a.deepEq("breakdown", decisionBreakdown(decisions), {
            "title_abstract:include": 2,
            "full_text:exclude": 1,
          });
        },
      },
      {
        id: "invariants-across-fixtures",
        title: "多组夹具的不变量（合流/边界）一致",
        run(a) {
          const fixtures: Array<{ entries: AcademicLiteratureEntry[]; decisions: ScreeningDecision[] }> = [];
          const entries = [literatureEntry(1), literatureEntry(2), literatureEntry(3)];
          fixtures.push({
            entries,
            decisions: [
              screeningDecision(entries[0].id, "title_abstract", "include", 1),
              screeningDecision(entries[1].id, "title_abstract", "exclude", 1),
              screeningDecision(entries[2].id, "full_text", "maybe", 1),
            ],
          });
          const entries2 = [literatureEntry(4)];
          fixtures.push({ entries: entries2, decisions: [] });
          for (const fixture of fixtures) {
            const flow = computePrisma(fixture.entries, fixture.decisions);
            a.eq(
              "sum:" + fixture.entries.length,
              flow.included + flow.excluded + flow.awaiting,
              flow.identified,
            );
            a.ok("bounds:" + fixture.entries.length, flow.fullTextExcluded <= flow.fullTextAssessed);
          }
        },
      },
    ],
  };
}

// ---------------------------------------------------------------------------
// 报告与终端输出
// ---------------------------------------------------------------------------

/** 执行全部套件；单个用例抛错计为失败（评测脚本本身不中断）。 */
function runSuite(suite: EvalSuite, verbose: boolean): SuiteResult {
  const cases: CaseResult[] = suite.cases.map((testCase) => {
    const assertions = new Assertions();
    let thrown: string | undefined;
    try {
      testCase.run(assertions);
    } catch (err) {
      thrown = err instanceof Error ? (err.stack ?? err.message) : String(err);
    }
    const failures = [...assertions.failureLines];
    if (thrown !== undefined) failures.push("用例抛出异常：" + thrown.split("\n")[0]);
    const passed = failures.length === 0;
    const result: CaseResult = { suite: suite.id, id: testCase.id, title: testCase.title, passed, failures };
    if (verbose) result.notes = [...assertions.noteLines];
    return result;
  });
  const passed = cases.filter((testCase) => testCase.passed).length;
  return { id: suite.id, title: suite.title, total: cases.length, passed, failed: cases.length - passed, cases };
}

function buildReport(suites: EvalSuite[], suiteResults: SuiteResult[]): EvalReport {
  const metrics = {
    citationRenderAccuracy: 0,
    complianceHitRate: 0,
    prismaConsistency: 0,
    overallPassRate: 0,
  };
  for (const suite of suiteResults) {
    const definition = suites.find((candidate) => candidate.id === suite.id);
    if (definition !== undefined) {
      metrics[definition.metric] = suite.total === 0 ? 0 : suite.passed / suite.total;
    }
  }
  const total = suiteResults.reduce((sum, suite) => sum + suite.total, 0);
  const passed = suiteResults.reduce((sum, suite) => sum + suite.passed, 0);
  metrics.overallPassRate = total === 0 ? 0 : passed / total;
  return {
    name: "research-eval",
    plan: "1.0.25-Research-P1P2",
    offline: true,
    generatedAt: new Date().toISOString(),
    node: process.version,
    suites: suiteResults,
    metrics,
    totals: { total, passed, failed: total - passed },
  };
}

function printTable(report: EvalReport, verbose: boolean): void {
  const widthSuite = Math.max(8, displayWidth("套件"), ...report.suites.map((suite) => displayWidth(suite.id)));
  const widthCase = Math.max(
    10,
    displayWidth("用例"),
    ...report.suites.flatMap((suite) => suite.cases.map((testCase) => displayWidth(testCase.id))),
  );
  const lines: string[] = [];
  lines.push("科研 P1/P2 离线评测（research-eval）");
  lines.push("=".repeat(widthSuite + widthCase + 34));
  lines.push(
    padDisplay("套件", widthSuite) + "  " + padDisplay("用例", widthCase) + "  " + padDisplay("结果", 4) + "  说明",
  );
  lines.push("-".repeat(widthSuite + widthCase + 34));
  for (const suite of report.suites) {
    for (const testCase of suite.cases) {
      lines.push(
        padDisplay(suite.id, widthSuite) +
          "  " +
          padDisplay(testCase.id, widthCase) +
          "  " +
          padDisplay(testCase.passed ? "PASS" : "FAIL", 4) +
          "  " +
          testCase.title,
      );
      if (verbose && testCase.notes !== undefined) {
        for (const note of testCase.notes) lines.push(" ".repeat(widthSuite + widthCase + 6) + "· " + note);
      }
      for (const failure of testCase.failures) {
        lines.push(" ".repeat(widthSuite + widthCase + 6) + "✗ " + failure);
      }
    }
  }
  lines.push("-".repeat(widthSuite + widthCase + 34));
  const total = report.totals;
  lines.push(
    "合计 " + total.total + " / 通过 " + total.passed + " / 失败 " + total.failed +
      "（" + percent(report.metrics.overallPassRate) + "）",
  );
  lines.push(
    "指标：citationRenderAccuracy=" + percent(report.metrics.citationRenderAccuracy) +
      " · complianceHitRate=" + percent(report.metrics.complianceHitRate) +
      " · prismaConsistency=" + percent(report.metrics.prismaConsistency),
  );
  console.log(lines.join("\n"));
}

/** 参数说明（--help / 未知参数时打印）。 */
const USAGE = [
  "用法：npm run research:eval [-- --json] [-- --verbose]",
  "",
  "  --json     只输出 JSON 报告（适合 CI 归档/管道）",
  "  --verbose  在表格中打印每条断言的实际值",
  "  --help     显示本帮助",
  "",
  "退出码：0 = 全部通过；1 = 存在失败用例；2 = 参数错误",
].join("\n");

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const knownFlags = new Set(["--json", "--verbose", "--help", "-h"]);
  const unknown = argv.filter((arg) => !knownFlags.has(arg));
  if (unknown.length > 0) {
    console.error("未知参数：" + unknown.join(" ") + "\n\n" + USAGE);
    process.exitCode = 2;
    return;
  }
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(USAGE);
    return;
  }
  const jsonOnly = argv.includes("--json");
  const verbose = argv.includes("--verbose");

  const modules = await loadModules();
  const suites = [citationRenderSuite(modules), complianceSuite(modules), prismaSuite(modules)];
  const suiteResults = suites.map((suite) => runSuite(suite, verbose));
  const report = buildReport(suites, suiteResults);

  if (jsonOnly) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    printTable(report, verbose);
    console.log("\nJSON 报告：");
    console.log(JSON.stringify(report, null, 2));
  }

  if (report.totals.failed > 0) process.exitCode = 1;
}

void main().catch((err) => {
  console.error("research-eval 运行失败：" + (err instanceof Error ? (err.stack ?? err.message) : String(err)));
  process.exitCode = 1;
});
