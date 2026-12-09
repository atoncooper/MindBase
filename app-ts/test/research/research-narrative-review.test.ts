import { describe, expect, it } from "vitest";
import { MemoryAcademicStore } from "../../src/repository/memory/academic.js";
import {
  NarrativeReviewService,
  buildNarrativePrompt,
  resolveLength,
  type NarrativeReviewGenerator,
} from "../../src/services/research/narrative-review.js";

/**
 * Narrative review generation (research P1 item 11): themed Markdown from the
 * project library with [@citeKey] citations, library-validated citations,
 * explicit "基于摘要" warnings and bounded length. LLM is a fake.
 */

const UID = "1001";

async function setup(options: { enabled?: boolean } = {}) {
  const store = new MemoryAcademicStore();
  const project = await store.create(UID, {
    title: "Narrative Project",
    field: "NLP",
    researchQuestion: "LLM 能否用于综述写作？",
    keywords: ["LLM", "review"],
  });
  await store.add(UID, project.id, {
    title: "Paper One",
    authors: ["San Zhang"],
    year: 2024,
    venue: "Nature",
    abstract: "First abstract about large language models.",
    notes: "关键方法",
    tags: ["LLM"],
  });
  await store.add(UID, project.id, {
    title: "Paper Two",
    authors: ["Li Si"],
    year: 2023,
    abstract: "Second abstract.",
  });
  const calls: Array<{ uid: string; prompt: string; maxChars: number }> = [];
  let reply =
    "# 主题综述" + String.fromCharCode(10) + String.fromCharCode(10) +
    "## 背景" + String.fromCharCode(10) + String.fromCharCode(10) +
    "已有研究 [@zhang2024] 讨论了该问题。" + String.fromCharCode(10) + String.fromCharCode(10) +
    "## 主题一" + String.fromCharCode(10) + String.fromCharCode(10) +
    "对比 [@zhang2024] 与 [@si2023]；另见 [@nonexistent]。" + String.fromCharCode(10) + String.fromCharCode(10) +
    "## 结论" + String.fromCharCode(10) + String.fromCharCode(10) + "综上。";
  let failure: Error | undefined;
  const generate: NarrativeReviewGenerator = async (args) => {
    calls.push(args);
    if (failure) throw failure;
    return reply;
  };
  const service = new NarrativeReviewService({
    projects: store,
    literature: store,
    events: store,
    generate,
    enabled: options.enabled ?? true,
  });
  return {
    store,
    project,
    service,
    calls,
    setReply: (value: string) => {
      reply = value;
    },
    fail: (error: Error) => {
      failure = error;
    },
  };
}

describe("NarrativeReviewService", () => {
  it("generates Markdown with library-validated citations and warnings", async () => {
    const { service, project, store, calls } = await setup();
    const result = await service.generate(UID, project.id, { length: "medium" });
    expect(result.markdown).toContain("# 主题综述");
    expect(result.title).toBe("主题综述");
    expect(result.literatureUsed).toBe(2);
    expect(result.citations.sort()).toEqual(["si2023", "zhang2024"]);
    expect(result.basedOnAbstracts).toBe(true);
    expect(result.warnings.join("")).toContain("基于摘要");
    expect(result.warnings.join("")).toContain("nonexistent");
    expect(result.maxChars).toBe(3000);
    expect(calls[0]?.prompt).toContain("[@zhang2024]");
    expect(calls[0]?.prompt).toContain("First abstract");
    const events = await store.listEvents(UID, project.id);
    expect(events.map((event) => event.type)).toContain("narrative_review.generated");
  });

  it("resolves length presets and numeric budgets with bounds", async () => {
    expect(resolveLength(undefined)).toEqual({ label: "medium", maxChars: 3000 });
    expect(resolveLength("short")).toEqual({ label: "short", maxChars: 1500 });
    expect(resolveLength("long")).toEqual({ label: "long", maxChars: 6000 });
    expect(resolveLength(1234)).toEqual({ label: "1234", maxChars: 1234 });
    expect(resolveLength(10)).toEqual({ label: "500", maxChars: 500 });
    expect(resolveLength(999999)).toEqual({ label: "8000", maxChars: 8000 });
    expect(() => resolveLength("huge")).toThrow();
  });

  it("truncates over-budget output and always validates the library", async () => {
    const { service, project, setReply } = await setup();
    setReply("x".repeat(2000));
    const result = await service.generate(UID, project.id, { length: "short" });
    expect(result.markdown.length).toBeLessThanOrEqual(1500);
    expect(result.warnings.join("")).toContain("截断");
    expect(result.citations).toEqual([]);
  });

  it("rejects invalid bodies, empty libraries and missing LLM", async () => {
    const { service, project } = await setup();
    await expect(
      service.generate(UID, project.id, { length: "gigantic" }),
    ).rejects.toMatchObject({ status: 422 });
    await expect(
      service.generate(UID, project.id, { theme: "" }),
    ).resolves.toBeTypeOf("object");

    const empty = await setup();
    const emptyProject = await empty.store.create(UID, { title: "Empty" });
    await expect(
      empty.service.generate(UID, emptyProject.id, {}),
    ).rejects.toMatchObject({ status: 422 });

    const disabled = new NarrativeReviewService({
      projects: empty.store,
      literature: empty.store,
      events: empty.store,
      enabled: false,
    });
    const project2 = await empty.store.create(UID, { title: "No LLM" });
    await empty.store.add(UID, project2.id, { title: "P" });
    await expect(disabled.generate(UID, project2.id, {})).rejects.toMatchObject({
      status: 503,
    });
  });

  it("maps generator failures to 502", async () => {
    const { service, project, fail } = await setup();
    fail(new Error("gateway timeout"));
    await expect(service.generate(UID, project.id, {})).rejects.toMatchObject({ status: 502 });
  });

  it("builds a prompt that forbids fabricated citations", async () => {
    const store = new MemoryAcademicStore();
    const project = await store.create(UID, { title: "Prompt Project" });
    const added = await store.add(UID, project.id, {
      title: "Cited",
      authors: ["A B"],
      year: 2020,
      notes: "note",
    });
    const prompt = buildNarrativePrompt({
      project,
      entries: [added.entry],
      theme: "T",
      maxChars: 2000,
    });
    expect(prompt).toContain("不得编造文献或 citeKey");
    expect(prompt).toContain("[@" + added.entry.citeKey + "]");
    expect(prompt).toContain("基于摘要");
    expect(prompt).toContain("不超过 2000 字符");
  });
});
