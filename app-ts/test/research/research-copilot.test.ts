import { describe, expect, it } from "vitest";
import { MemoryAcademicStore } from "../../src/repository/memory/academic.js";
import { MemoryResearchScreeningStore } from "../../src/repository/memory/research-screening.js";
import {
  COPILOT_SYSTEM_PROMPT,
  MAX_LITERATURE_SUMMARY_ITEMS,
  ResearchCopilotService,
  hasPersistedSummary,
  parseLiteratureSummaryText,
  renderLiteratureSummaryText,
  type ResearchCopilotGenerator,
} from "../../src/services/research/research-copilot.js";

/**
 * Research Copilot service (plan/1.0.27): five read-only operations over
 * memory repositories with an injected fake LLM. Covers the normal paths, the
 * 404/503/502/400 degradation ladder, screening decision normalization, and the
 * citation-key validation that keeps the model from inventing references.
 */

const UID = "1001";
const OTHER_UID = "2002";

interface FakeCall {
  operation: string;
  prompt: string;
  system: string;
  uid: string;
}

interface SetupOptions {
  enabled?: boolean;
  criteria?: { include: string[]; exclude: string[] };
}

async function setup(options: SetupOptions = {}) {
  const store = new MemoryAcademicStore();
  const screening = new MemoryResearchScreeningStore();
  const project = await store.create(UID, {
    title: "LLM 辅助科研",
    field: "人工智能",
    researchQuestion: "大语言模型能否提升文献综述效率？",
    objectives: ["构建检索式", "验证筛选一致性"],
    keywords: ["LLM", "systematic review"],
    targetJournal: "Nature Methods",
  });
  const first = await store.add(UID, project.id, {
    title: "Paper One",
    authors: ["San Zhang"],
    year: 2024,
    venue: "Nature",
    abstract: "Large language models can help screen abstracts.",
    keywords: ["LLM", "screening"],
    tags: ["核心"],
    notes: "重点看方法",
    doi: "10.1/abc",
  });
  const second = await store.add(UID, project.id, {
    title: "Paper Two",
    authors: ["Li Si"],
    year: 2023,
    abstract: "A review of systematic review methods.",
    keywords: ["review"],
  });
  const document = await store.createDocument(UID, project.id, { kind: "draft", title: "初稿" });
  await store.upsertSection(UID, document.id, {
    key: "intro",
    title: "引言",
    content: "已有研究 [@zhang2024] 表明，LLM 可以辅助筛选。",
    order: 0,
  });
  await store.upsertSection(UID, document.id, {
    key: "method",
    title: "方法",
    content: "我们使用检索式进行系统综述。",
    order: 1,
  });
  if (options.criteria) {
    await screening.upsertCriteria(UID, project.id, {
      include: options.criteria.include,
      exclude: options.criteria.exclude,
      reviewerUids: [],
    });
  }

  const calls: FakeCall[] = [];
  let reply: unknown = {};
  let failure: Error | undefined;
  /** Optional per-call override: return a value to answer this call, throw to fail it. */
  let hook: ((call: FakeCall, index: number) => unknown) | undefined;
  const generate: ResearchCopilotGenerator = async (args) => {
    const call = { operation: args.operation, prompt: args.prompt, system: args.system, uid: args.uid };
    calls.push(call);
    if (hook) {
      const hooked = await hook(call, calls.length - 1);
      if (hooked !== undefined) return hooked;
    }
    if (failure) throw failure;
    return reply;
  };
  const service = new ResearchCopilotService({
    projects: store,
    literature: store,
    documents: store,
    screening,
    generate,
    enabled: options.enabled ?? true,
  });
  return {
    store,
    screening,
    project,
    document,
    first: first.entry,
    second: second.entry,
    service,
    calls,
    setReply: (value: unknown) => {
      reply = value;
    },
    fail: (error: Error) => {
      failure = error;
    },
    setHook: (fn: ((call: FakeCall, index: number) => unknown) | undefined) => {
      hook = fn;
    },
  };
}

describe("ResearchCopilotService search strategy", () => {
  it("generates normalized, project-grounded queries", async () => {
    const { service, project, calls, setReply } = await setup();
    setReply({
      queries: [
        {
          label: "核心概念组合",
          query: '"large language model" AND screening',
          sources: ["PubMed", "openalex", "unknown-source"],
          reason: "覆盖核心主题",
        },
        { label: "", query: 'LLM AND "systematic review"', sources: [], reason: "同义词补充" },
        { label: "方法学", query: "methodology AND review", sources: ["semantic scholar"], reason: "方法学角度" },
      ],
      notes: "建议限定近五年",
    });
    const result = await service.searchStrategy(UID, project.id);
    expect(result.projectId).toBe(project.id);
    expect(result.queries).toHaveLength(3);
    expect(result.queries[0]).toMatchObject({
      label: "核心概念组合",
      query: '"large language model" AND screening',
      sources: ["pubmed", "openalex"],
    });
    // no sources -> configured defaults; empty label gets a positional fallback
    expect(result.queries[1]?.sources).toEqual(["crossref", "openalex"]);
    expect(result.queries[1]?.label).toBe("检索式 2");
    expect(result.queries[2]?.sources).toEqual(["semantic_scholar"]);
    expect(result.notes).toBe("建议限定近五年");
    // prompt carries the project question + the existing library, and the system
    // prompt is the shared read-only/anti-fabrication contract
    expect(calls[0]?.prompt).toContain("大语言模型能否提升文献综述效率？");
    expect(calls[0]?.prompt).toContain("zhang2024");
    expect(calls[0]?.system).toBe(COPILOT_SYSTEM_PROMPT);
    expect(calls[0]?.system).toContain("严禁编造");
    expect(calls[0]?.system).toContain("只读");
  });

  it("caps queries at five and maps an empty answer to 502", async () => {
    const { service, project, setReply } = await setup();
    setReply({
      queries: Array.from({ length: 7 }, (_value, index) => ({
        label: "L" + index,
        query: "q" + index,
        sources: ["crossref"],
        reason: "r",
      })),
      notes: "",
    });
    const result = await service.searchStrategy(UID, project.id);
    expect(result.queries).toHaveLength(5);

    // comma-separated sources from the model are split and normalized
    setReply({
      queries: [{ label: "L", query: "q", sources: "crossref, PubMed", reason: "r" }],
      notes: "",
    });
    const commaSources = await service.searchStrategy(UID, project.id);
    expect(commaSources.queries[0]?.sources).toEqual(["crossref", "pubmed"]);

    setReply({ queries: [], notes: "nothing" });
    await expect(service.searchStrategy(UID, project.id)).rejects.toMatchObject({ status: 502 });
  });
});

describe("ResearchCopilotService literature summary", () => {
  it("summarizes a paper by id and by citeKey, always marked abstract-based", async () => {
    const { service, project, first, second, calls, setReply } = await setup();
    setReply({
      problem: "能否自动筛选摘要？",
      method: "对摘要做分类",
      findings: "可以提升效率",
      limitations: "仅基于摘要判断",
      relevance: "与本项目研究问题直接相关",
    });
    const byId = await service.literatureSummary(UID, project.id, first.id);
    expect(byId).toMatchObject({
      literatureId: first.id,
      citeKey: first.citeKey,
      title: "Paper One",
      problem: "能否自动筛选摘要？",
      basedOnAbstracts: true,
    });
    expect(calls[0]?.prompt).toContain("Large language models can help screen abstracts.");
    expect(calls[0]?.prompt).toContain("重点看方法");

    const byKey = await service.literatureSummary(UID, project.id, second.citeKey);
    expect(byKey.literatureId).toBe(second.id);
    expect(byKey.citeKey).toBe(second.citeKey);
  });

  it("answers 404 for an unknown project or literature entry", async () => {
    const { service, project } = await setup();
    await expect(service.literatureSummary(UID, project.id, "missing-ref")).rejects.toMatchObject({
      status: 404,
    });
    await expect(service.literatureSummary(UID, "missing-project", "x")).rejects.toMatchObject({
      status: 404,
    });
    // another tenant cannot read the project
    await expect(service.literatureSummary(OTHER_UID, project.id, "x")).rejects.toMatchObject({
      status: 404,
    });
  });

  it("maps empty model output to 502", async () => {
    const { service, project, first, setReply } = await setup();
    setReply({ problem: "", method: "", findings: "", limitations: "", relevance: "" });
    await expect(service.literatureSummary(UID, project.id, first.id)).rejects.toMatchObject({
      status: 502,
    });
  });

  it("persists the card only when persist=true", async () => {
    const { service, project, first, store, calls, setReply } = await setup();
    setReply({
      problem: "能否自动筛选摘要？",
      method: "对摘要做分类",
      findings: "可以提升效率",
      limitations: "仅基于摘要判断",
      relevance: "直接相关",
    });
    // default: read-only, the entry keeps no summary
    const readOnly = await service.literatureSummary(UID, project.id, first.id);
    const untouched = await store.get(UID, project.id, first.id);
    expect(untouched?.aiSummary).toBeUndefined();
    expect(untouched?.aiSummaryAt).toBeUndefined();

    const persisted = await service.literatureSummary(UID, project.id, first.id, { persist: true });
    expect(readOnly.literatureId).toBe(first.id);
    expect(persisted).toMatchObject({
      literatureId: first.id,
      basedOnAbstracts: true,
      problem: "能否自动筛选摘要？",
    });
    const stored = await store.get(UID, project.id, first.id);
    expect(stored?.aiSummary).toContain("研究问题：能否自动筛选摘要？");
    expect(stored?.aiSummary).toContain("局限：仅基于摘要判断");
    expect(stored?.aiSummaryAt).toBe(persisted.generatedAt);
    expect(calls).toHaveLength(2);
    // the list projection carries the persisted fields to the UI
    const listed = await store.list(UID, project.id);
    expect(listed.find((entry) => entry.id === first.id)?.aiSummary).toBe(stored?.aiSummary);
  });
});

describe("ResearchCopilotService screening suggestions", () => {
  it("uses the project criteria, normalizes decisions and never writes", async () => {
    const { service, project, first, second, store, calls, setReply } = await setup({
      criteria: { include: ["RCT", "成人"], exclude: ["儿科"] },
    });
    setReply({
      suggestions: [
        { literatureId: first.id, citeKey: "", decision: "Include", reason: "满足纳入标准", confidence: 0.85 },
        { literatureId: second.id, citeKey: "", decision: "儿科", reason: "", confidence: "40%" },
      ],
    });
    const result = await service.screeningSuggestions(UID, project.id, {});
    expect(result.criteria).toEqual({ include: ["RCT", "成人"], exclude: ["儿科"] });
    expect(result.suggestions).toHaveLength(2);
    expect(result.suggestions[0]).toMatchObject({
      literatureId: first.id,
      citeKey: first.citeKey,
      title: "Paper One",
      decision: "include",
      confidence: 0.85,
    });
    // unknown decision -> maybe; missing reason -> explicit fallback
    expect(result.suggestions[1]).toMatchObject({ decision: "maybe", confidence: 0.4 });
    expect(result.suggestions[1]?.reason).toContain("人工复核");
    expect(calls[0]?.prompt).toContain("RCT");
    expect(calls[0]?.prompt).toContain(first.id);
    // read-only: the library rows are untouched
    const stored = await store.get(UID, project.id, first.id);
    expect(stored?.screeningStatus).toBeUndefined();

    // default scope only includes entries the project has not screened yet
    await store.update(UID, project.id, second.id, { screeningStatus: "included" });
    const scoped = await service.screeningSuggestions(UID, project.id, {});
    expect(scoped.suggestions.map((suggestion) => suggestion.literatureId)).toEqual([first.id]);
  });

  it("validates explicit ids and the empty-batch case", async () => {
    const { service, project } = await setup();
    await expect(
      service.screeningSuggestions(UID, project.id, { literatureIds: ["missing-id"] }),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      service.screeningSuggestions(UID, project.id, {
        literatureIds: Array.from({ length: 21 }, (_value, index) => "id-" + index),
      }),
    ).rejects.toMatchObject({ status: 400 });

    const empty = await setup();
    const emptyProject = await empty.store.create(UID, { title: "空项目" });
    await expect(empty.service.screeningSuggestions(UID, emptyProject.id, {})).rejects.toMatchObject({
      status: 400,
    });
    // an explicitly named (already screened) entry is still allowed: the explicit
    // request wins over the "default = unscreened only" scope.
    const added = await empty.store.add(UID, emptyProject.id, { title: "P", authors: ["A B"], year: 2020 });
    await empty.store.update(UID, emptyProject.id, added.entry.id, { screeningStatus: "excluded" });
    empty.setReply({
      suggestions: [
        { literatureId: added.entry.id, decision: "maybe", reason: "需要人工复核", confidence: 0.5 },
      ],
    });
    const explicit = await empty.service.screeningSuggestions(UID, emptyProject.id, {
      literatureIds: [added.entry.citeKey],
    });
    expect(explicit.suggestions[0]?.literatureId).toBe(added.entry.id);
  });
});

describe("ResearchCopilotService document review", () => {
  it("reviews one section and drops quotes that are not in the text", async () => {
    const { service, document, store, calls, setReply } = await setup();
    setReply({
      summary: "结构基本清晰，但引用不足。",
      issues: [
        {
          severity: "high",
          category: "citation",
          quote: "LLM 可以辅助筛选",
          issue: "该论断缺少引用",
          suggestion: "补充相关文献",
        },
        {
          severity: "minor",
          category: "表达",
          quote: "这句话不在原文中",
          issue: "表达不清",
          suggestion: "精简句子",
        },
      ],
      citationGaps: [{ claim: "LLM 可以辅助筛选", query: "LLM AND screening" }],
    });
    const result = await service.documentReview(UID, document.id, { sectionKey: "intro" });
    expect(result.documentId).toBe(document.id);
    expect(result.sectionKey).toBe("intro");
    expect(result.summary).toContain("引用不足");
    expect(result.issues).toHaveLength(2);
    expect(result.issues[0]).toMatchObject({ severity: "high", category: "citation", quote: "LLM 可以辅助筛选" });
    // fabricated quote is dropped, the issue itself is kept
    expect(result.issues[1]?.quote).toBeUndefined();
    expect(result.issues[1]?.severity).toBe("low");
    expect(result.issues[1]?.category).toBe("expression");
    expect(result.citationGaps).toEqual([{ claim: "LLM 可以辅助筛选", query: "LLM AND screening" }]);
    expect(calls[0]?.prompt).toContain("引言");
    expect(calls[0]?.prompt).toContain("LLM 可以辅助筛选");
    // the manuscript is never modified
    const stored = await store.getDocument(UID, document.id);
    expect(stored?.sections.find((section) => section.key === "intro")?.content).toBe(
      "已有研究 [@zhang2024] 表明，LLM 可以辅助筛选。",
    );

    // whole-document review works without a sectionKey
    const full = await service.documentReview(UID, document.id, {});
    expect(full.sectionKey).toBeUndefined();
    expect(calls[1]?.prompt).toContain("全文");
    expect(calls[1]?.prompt).toContain("系统综述");
  });

  it("answers 404/400 for unknown sections and empty documents", async () => {
    const { service, document, store, project } = await setup();
    await expect(
      service.documentReview(UID, document.id, { sectionKey: "nope" }),
    ).rejects.toMatchObject({ status: 404 });
    await expect(service.documentReview(UID, "missing-doc", {})).rejects.toMatchObject({ status: 404 });

    const emptyDocument = await store.createDocument(UID, project.id, { kind: "custom", title: "空文档" });
    await expect(service.documentReview(UID, emptyDocument.id, {})).rejects.toMatchObject({ status: 400 });

    // an entirely empty model answer is a model failure, not a valid "no issues" review
    const { service: reviewService, document: reviewDocument, setReply } = await setup();
    setReply({ summary: "", issues: [], citationGaps: [] });
    await expect(reviewService.documentReview(UID, reviewDocument.id, {})).rejects.toMatchObject({
      status: 502,
    });
  });
});

describe("ResearchCopilotService citation suggestions", () => {
  it("only recommends library citeKeys and reports invented keys", async () => {
    const { service, document, first, second, calls, setReply } = await setup();
    setReply({
      suggestions: [
        { citeKey: first.citeKey, reason: "支持筛选论断" },
        { citeKey: "[" + second.citeKey + "]", reason: "综述方法参考" },
        { citeKey: "fabricated2099", reason: "编造的文献" },
        { citeKey: first.citeKey, reason: "重复建议" },
      ],
    });
    const result = await service.citationSuggestions(UID, document.id, { sectionKey: "intro" });
    expect(result.sectionKey).toBe("intro");
    expect(result.suggestions.map((suggestion) => suggestion.citeKey)).toEqual([
      first.citeKey,
      second.citeKey,
    ]);
    expect(result.suggestions[0]).toMatchObject({
      citeKey: first.citeKey,
      title: "Paper One",
      year: 2024,
    });
    expect(result.suggestions[1]).toMatchObject({ title: "Paper Two", year: 2023 });
    expect(result.missingCitations).toEqual(["fabricated2099"]);
    expect(calls[0]?.prompt).toContain("Paper One");
    expect(calls[0]?.prompt).toContain("Large language models can help screen abstracts.");
    expect(calls[0]?.prompt).toContain("LLM 可以辅助筛选");
  });

  it("answers 400 for an empty library and 502 for an empty model answer", async () => {
    const empty = await setup();
    const emptyProject = await empty.store.create(UID, { title: "空项目" });
    const emptyDocument = await empty.store.createDocument(UID, emptyProject.id, {
      kind: "draft",
      title: "空稿",
    });
    await empty.store.upsertSection(UID, emptyDocument.id, {
      key: "intro",
      title: "引言",
      content: "需要引用支持的论断。",
      order: 0,
    });
    await expect(
      empty.service.citationSuggestions(UID, emptyDocument.id, {}),
    ).rejects.toMatchObject({ status: 400 });

    const { service, document, setReply } = await setup();
    setReply({ suggestions: [] });
    await expect(service.citationSuggestions(UID, document.id, {})).rejects.toMatchObject({ status: 502 });
  });
});

describe("ResearchCopilotService degradation", () => {
  it("answers 503 on every operation when the copilot is disabled", async () => {
    const { service, project, document, first } = await setup({ enabled: false });
    await expect(service.searchStrategy(UID, project.id)).rejects.toMatchObject({ status: 503 });
    await expect(service.literatureSummary(UID, project.id, first.id)).rejects.toMatchObject({
      status: 503,
    });
    await expect(service.screeningSuggestions(UID, project.id, {})).rejects.toMatchObject({
      status: 503,
    });
    await expect(service.documentReview(UID, document.id, {})).rejects.toMatchObject({ status: 503 });
    await expect(service.citationSuggestions(UID, document.id, {})).rejects.toMatchObject({
      status: 503,
    });
  });

  it("maps generator failures and malformed answers to 502", async () => {
    const { service, project, document, fail } = await setup();
    fail(new Error("gateway timeout"));
    await expect(service.searchStrategy(UID, project.id)).rejects.toMatchObject({
      status: 502,
      message: expect.stringContaining("gateway timeout"),
    });
    await expect(service.documentReview(UID, document.id, {})).rejects.toMatchObject({ status: 502 });

    const malformed = await setup();
    malformed.setReply({ queries: "not-an-array" });
    await expect(malformed.service.searchStrategy(UID, malformed.project.id)).rejects.toMatchObject({
      status: 502,
    });
    const malformedSummary = await setup();
    malformedSummary.setReply({ problem: 42 });
    await expect(
      malformedSummary.service.literatureSummary(
        UID,
        malformedSummary.project.id,
        malformedSummary.first.id,
      ),
    ).rejects.toMatchObject({ status: 502 });
  });
});

describe("ResearchCopilotService batch literature summary", () => {
  const FULL_REPLY = { problem: "P", method: "M", findings: "F", limitations: "L", relevance: "R" };

  it("defaults to unsummarized entries, persists each card and then reports no candidates", async () => {
    const { service, project, first, second, store, calls, setReply } = await setup();
    setReply(FULL_REPLY);
    const result = await service.summarizeLiteratureBatch(UID, project.id, {});
    expect(result.projectId).toBe(project.id);
    expect(result.failed).toEqual([]);
    expect(result.summaries).toHaveLength(2);
    expect(result.summaries.map((summary) => summary.literatureId).sort()).toEqual(
      [first.id, second.id].sort(),
    );
    expect(result.summaries.every((summary) => summary.cached === false)).toBe(true);
    expect(result.summaries[0]).toMatchObject({
      citeKey: expect.any(String),
      title: expect.any(String),
      problem: "P",
      method: "M",
      findings: "F",
      limitations: "L",
      relevance: "R",
      basedOnAbstracts: true,
      generatedAt: expect.any(Number),
    });
    expect(typeof result.generatedAt).toBe("number");
    expect(calls).toHaveLength(2);
    // persisted on both entries: plain-text labelled card + timestamp
    const storedFirst = await store.get(UID, project.id, first.id);
    expect(storedFirst?.aiSummary).toContain("研究问题：P");
    expect(storedFirst?.aiSummary).toContain("与本项目相关性：R");
    expect(storedFirst?.aiSummaryAt).toBeGreaterThan(0);
    expect(hasPersistedSummary((await store.get(UID, project.id, second.id))!)).toBe(true);
    // no unsummarized entries left -> 400 (nothing to do without force)
    await expect(service.summarizeLiteratureBatch(UID, project.id, {})).rejects.toMatchObject({
      status: 400,
    });
  });

  it("returns cached rows without an LLM call; force regenerates and rewrites", async () => {
    const { service, project, first, store, calls, setReply } = await setup();
    await store.update(UID, project.id, first.id, {
      aiSummary: "研究问题：旧问题\n方法：旧方法",
      aiSummaryAt: 111,
    });
    setReply({ problem: "新问题", method: "新方法", findings: "", limitations: "", relevance: "" });
    const cached = await service.summarizeLiteratureBatch(UID, project.id, {
      literatureIds: [first.id],
    });
    expect(calls).toHaveLength(0);
    expect(cached.summaries).toHaveLength(1);
    expect(cached.summaries[0]).toMatchObject({
      literatureId: first.id,
      cached: true,
      problem: "旧问题",
      method: "旧方法",
      generatedAt: 111,
    });
    const forced = await service.summarizeLiteratureBatch(UID, project.id, {
      literatureIds: [first.citeKey],
      force: true,
    });
    expect(calls).toHaveLength(1);
    expect(forced.summaries[0]).toMatchObject({
      literatureId: first.id,
      cached: false,
      problem: "新问题",
    });
    const stored = await store.get(UID, project.id, first.id);
    expect(stored?.aiSummary).toContain("研究问题：新问题");
    expect(stored?.aiSummary).not.toContain("旧问题");
    expect(stored?.aiSummaryAt).toBeGreaterThan(111);
  });

  it("caps candidates by limit and validates ids/limit", async () => {
    const { service, project, calls, setReply } = await setup();
    setReply(FULL_REPLY);
    const capped = await service.summarizeLiteratureBatch(UID, project.id, { limit: 1 });
    expect(capped.summaries).toHaveLength(1);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.prompt).toContain("项目信息");

    await expect(service.summarizeLiteratureBatch(UID, project.id, { limit: 0 })).rejects.toMatchObject({
      status: 400,
    });
    await expect(service.summarizeLiteratureBatch(UID, project.id, { limit: 11 })).rejects.toMatchObject({
      status: 400,
    });
    await expect(service.summarizeLiteratureBatch(UID, project.id, { limit: 1.5 })).rejects.toMatchObject({
      status: 400,
    });
    await expect(
      service.summarizeLiteratureBatch(UID, project.id, {
        literatureIds: Array.from({ length: MAX_LITERATURE_SUMMARY_ITEMS + 1 }, (_value, index) => "id-" + index),
      }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(service.summarizeLiteratureBatch(UID, "missing-project", {})).rejects.toMatchObject({
      status: 404,
    });
    await expect(
      service.summarizeLiteratureBatch(UID, project.id, { literatureIds: ["missing-id"] }),
    ).rejects.toMatchObject({ status: 404 });
  });

  it("collects per-paper failures and only fails the whole batch when nothing succeeded", async () => {
    const partialSetup = await setup();
    partialSetup.setHook((call) => {
      if (call.prompt.includes("Paper Two")) throw new Error("model exploded");
      return FULL_REPLY;
    });
    const partial = await partialSetup.service.summarizeLiteratureBatch(UID, partialSetup.project.id, {});
    expect(partial.summaries).toHaveLength(1);
    expect(partial.summaries[0]?.cached).toBe(false);
    expect(partial.failed).toHaveLength(1);
    expect(partial.failed[0]).toMatchObject({
      citeKey: expect.any(String),
      error: expect.stringContaining("model exploded"),
    });
    const failedEntry = (await partialSetup.store.get(
      UID,
      partialSetup.project.id,
      partial.failed[0]!.literatureId,
    ))!;
    expect(failedEntry.aiSummary).toBeUndefined();

    const broken = await setup();
    broken.setHook(() => {
      throw new Error("gateway down");
    });
    await expect(broken.service.summarizeLiteratureBatch(UID, broken.project.id, {})).rejects.toMatchObject({
      status: 502,
      message: expect.stringContaining("均未生成"),
    });
  });

  it("answers 400 for an empty library and only needs the gateway when generating", async () => {
    const empty = await setup();
    const emptyProject = await empty.store.create(UID, { title: "空项目" });
    await expect(empty.service.summarizeLiteratureBatch(UID, emptyProject.id, {})).rejects.toMatchObject({
      status: 400,
    });

    const disabled = await setup({ enabled: false });
    await expect(disabled.service.summarizeLiteratureBatch(UID, disabled.project.id, {})).rejects.toMatchObject({
      status: 503,
    });
    // an all-cached explicit batch does not need the model, so it still answers 200
    await disabled.store.update(UID, disabled.project.id, disabled.first.id, {
      aiSummary: "研究问题：已存\n方法：已存",
      aiSummaryAt: 222,
    });
    const cached = await disabled.service.summarizeLiteratureBatch(UID, disabled.project.id, {
      literatureIds: [disabled.first.id],
    });
    expect(cached.summaries).toHaveLength(1);
    expect(cached.summaries[0]).toMatchObject({ cached: true, problem: "已存", method: "已存" });
  });
});

describe("academic literature aiSummary repository mapping", () => {
  it("stores aiSummary on add, keeps it on patch and projects it from list", async () => {
    const store = new MemoryAcademicStore();
    const project = await store.create(UID, { title: "映射" });
    const added = await store.add(UID, project.id, {
      title: "Imported Paper",
      aiSummary: "预置摘要",
      aiSummaryAt: 123,
    });
    expect(added.entry).toMatchObject({ aiSummary: "预置摘要", aiSummaryAt: 123 });
    const patched = await store.update(UID, project.id, added.entry.id, {
      aiSummary: "更新摘要",
      aiSummaryAt: 456,
    });
    expect(patched).toMatchObject({ aiSummary: "更新摘要", aiSummaryAt: 456 });
    const listed = await store.list(UID, project.id);
    expect(listed.find((entry) => entry.id === added.entry.id)).toMatchObject({
      aiSummary: "更新摘要",
      aiSummaryAt: 456,
    });
    // omitted fields stay unchanged (patch semantics)
    const untouched = await store.update(UID, project.id, added.entry.id, { tags: ["x"] });
    expect(untouched).toMatchObject({ aiSummary: "更新摘要", aiSummaryAt: 456 });
  });

  it("round-trips the persisted card text", () => {
    const fields = {
      problem: "问题",
      method: "方法\n第二行",
      findings: "发现",
      limitations: "",
      relevance: "相关",
    };
    const text = renderLiteratureSummaryText(fields);
    expect(text).toBe("研究问题：问题\n方法：方法\n第二行\n主要发现：发现\n与本项目相关性：相关");
    expect(parseLiteratureSummaryText(text)).toEqual(fields);
    // text before the first known label is ignored
    expect(parseLiteratureSummaryText("旧格式文本\n研究问题：Q")).toEqual({
      problem: "Q",
      method: "",
      findings: "",
      limitations: "",
      relevance: "",
    });
  });
});
