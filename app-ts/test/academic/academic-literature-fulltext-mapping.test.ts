import { describe, expect, it } from "vitest";
import {
  MAX_ACADEMIC_LITERATURE_FULL_TEXT_CHARS,
  clampAcademicLiteratureFullText,
  toLiteratureListEntry,
} from "../../src/repository/academic.js";
import { MemoryAcademicStore } from "../../src/repository/memory/academic.js";

/**
 * Plan/1.0.29 data layer: the fullText body is persisted (clamped at 200k), and
 * list rows are the lightweight projection (no body, hasFullText/fullTextChars).
 */

const UID = "1001";

describe("academic literature full-text persistence (memory adapter)", () => {
  it("clamps input full text at 200000 chars on add and keeps fetch metadata", async () => {
    const store = new MemoryAcademicStore();
    const project = await store.create(UID, { title: "全文" });
    const oversized = "x".repeat(MAX_ACADEMIC_LITERATURE_FULL_TEXT_CHARS + 12_345);
    const added = await store.add(UID, project.id, {
      title: "Paper",
      fullText: oversized,
      fullTextAt: 123,
      fullTextSource: "unpaywall",
      fullTextUrl: "https://repo.test/paper.pdf",
    });

    expect(added.entry.fullText).toHaveLength(MAX_ACADEMIC_LITERATURE_FULL_TEXT_CHARS);
    expect(added.entry.fullTextAt).toBe(123);
    expect(added.entry.fullTextSource).toBe("unpaywall");
    expect(added.entry.fullTextUrl).toBe("https://repo.test/paper.pdf");

    // single-entry read keeps the full body
    const fetched = await store.get(UID, project.id, added.entry.id);
    expect(fetched?.fullText).toHaveLength(MAX_ACADEMIC_LITERATURE_FULL_TEXT_CHARS);
  });

  it("clamps patch full text and leaves omitted fields untouched", async () => {
    const store = new MemoryAcademicStore();
    const project = await store.create(UID, { title: "全文" });
    const added = await store.add(UID, project.id, {
      title: "Paper",
      fullText: "old text",
      fullTextAt: 1,
      fullTextSource: "openalex",
      fullTextUrl: "https://oa.test/old.pdf",
      notes: "keep me",
    });

    const patched = await store.update(UID, project.id, added.entry.id, {
      fullText: "y".repeat(MAX_ACADEMIC_LITERATURE_FULL_TEXT_CHARS + 10),
      fullTextAt: 2,
      fullTextSource: "europepmc",
      fullTextUrl: "https://europepmc.test/PMC1/fullTextXML",
    });

    expect(patched?.fullText).toHaveLength(MAX_ACADEMIC_LITERATURE_FULL_TEXT_CHARS);
    expect(patched?.fullTextAt).toBe(2);
    expect(patched?.fullTextSource).toBe("europepmc");
    expect(patched?.fullTextUrl).toBe("https://europepmc.test/PMC1/fullTextXML");
    expect(patched?.notes).toBe("keep me");
  });

  it("list rows omit the fullText body but carry hasFullText/fullTextChars", async () => {
    const store = new MemoryAcademicStore();
    const project = await store.create(UID, { title: "全文" });
    const withText = await store.add(UID, project.id, {
      title: "With Text",
      fullText: "abcdef",
      fullTextAt: 1,
      fullTextSource: "arxiv",
      fullTextUrl: "https://arxiv.org/pdf/2401.00001",
    });
    const withoutText = await store.add(UID, project.id, { title: "Without Text" });

    const rows = await store.list(UID, project.id);
    const withRow = rows.find((row) => row.id === withText.entry.id)!;
    const withoutRow = rows.find((row) => row.id === withoutText.entry.id)!;

    expect((withRow as { fullText?: string }).fullText).toBeUndefined();
    expect(withRow).toMatchObject({
      hasFullText: true,
      fullTextChars: 6,
      fullTextSource: "arxiv",
      fullTextUrl: "https://arxiv.org/pdf/2401.00001",
    });
    expect(withoutRow).toMatchObject({ hasFullText: false, fullTextChars: 0 });
    expect((withoutRow as { fullText?: string }).fullText).toBeUndefined();
  });

  it("toLiteratureListEntry is a pure projection and clamp helper is idempotent", async () => {
    const store = new MemoryAcademicStore();
    const project = await store.create(UID, { title: "全文" });
    const added = await store.add(UID, project.id, {
      title: "Paper",
      fullText: "  padded text  ",
      fullTextAt: 5,
      fullTextSource: "semantic_scholar",
    });
    const row = toLiteratureListEntry(added.entry);
    expect(row.fullTextChars).toBe("  padded text  ".trim().length);
    expect(row.hasFullText).toBe(true);
    expect("fullText" in row).toBe(false);

    const clamped = clampAcademicLiteratureFullText("z".repeat(10));
    expect(clamped).toBe("z".repeat(10));
    expect(clampAcademicLiteratureFullText("a".repeat(MAX_ACADEMIC_LITERATURE_FULL_TEXT_CHARS + 1))).toHaveLength(
      MAX_ACADEMIC_LITERATURE_FULL_TEXT_CHARS,
    );
  });
});
