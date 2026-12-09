import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import {
  ACADEMIC_SCREENING_STATUSES,
  type AcademicLiteraturePatch,
} from "../../src/repository/academic.js";
import { MemoryAcademicStore } from "../../src/repository/memory/academic.js";

/**
 * plan/1.0.25 data layer (A): systematic-review metadata added to
 * AcademicLiteratureEntry (screeningStatus / exclusionReason / qualityScore /
 * extraction / fullTextUrl / citationCount) must round-trip through the
 * memory and Mongo academic stores and stay backwards compatible for rows that
 * do not set the new optional fields.
 *
 * The memory store runs the full suite offline; the Mongo block is skipped when
 * no local MongoDB is listening (same pattern as academic-repository.test.ts).
 */

// Env must be set before the dynamic Mongo import evaluates config/index.ts.
if (!process.env.MONGO__URI) process.env.MONGO__URI = "mongodb://127.0.0.1:27017";
if (!process.env.MONGO__DATABASE) process.env.MONGO__DATABASE = "mind_base_ts_test";

function freshUid(): string {
  return "u-" + randomUUID();
}

describe("ACADEMIC_SCREENING_STATUSES", () => {
  it("matches the screening verdict tri-state", () => {
    expect([...ACADEMIC_SCREENING_STATUSES]).toEqual(["unreviewed", "included", "excluded"]);
  });
});

describe("MemoryAcademicStore · literature screening metadata", () => {
  it("add persists the new metadata and clones the extraction map", async () => {
    const store = new MemoryAcademicStore();
    const uid = freshUid();
    const extraction = { population: "adults", sampleSize: "n=120" };
    const { entry, duplicate } = await store.add(uid, "p1", {
      title: "Effect of X on Y",
      authors: ["San Zhang"],
      year: 2024,
      doi: "https://doi.org/10.1/ABC",
      screeningStatus: "excluded",
      exclusionReason: "wrong population",
      qualityScore: 3,
      extraction,
      fullTextUrl: "https://example.org/paper.pdf",
      citationCount: 42,
    });
    expect(duplicate).toBe(false);
    expect(entry.doi).toBe("10.1/abc");
    expect(entry.screeningStatus).toBe("excluded");
    expect(entry.exclusionReason).toBe("wrong population");
    expect(entry.qualityScore).toBe(3);
    expect(entry.extraction).toEqual({ population: "adults", sampleSize: "n=120" });
    expect(entry.fullTextUrl).toBe("https://example.org/paper.pdf");
    expect(entry.citationCount).toBe(42);

    // The caller-owned extraction map is cloned on write.
    extraction.population = "mutated";
    expect((await store.get(uid, "p1", entry.id))!.extraction).toEqual({
      population: "adults",
      sampleSize: "n=120",
    });
    // ... and on read: mutating the returned map must not leak into the store.
    const fetched = (await store.get(uid, "p1", entry.citeKey))!;
    fetched.extraction!.population = "mutated-again";
    expect((await store.get(uid, "p1", entry.id))!.extraction!.population).toBe("adults");
  });

  it("keeps the new fields absent for legacy-style adds (no defaults materialized)", async () => {
    const store = new MemoryAcademicStore();
    const uid = freshUid();
    const { entry } = await store.add(uid, "p1", { title: "Plain paper" });
    expect(entry.screeningStatus).toBeUndefined();
    expect(entry.exclusionReason).toBeUndefined();
    expect(entry.qualityScore).toBeUndefined();
    expect(entry.extraction).toBeUndefined();
    expect(entry.fullTextUrl).toBeUndefined();
    expect(entry.citationCount).toBeUndefined();
  });

  it("a duplicate add keeps the stored row's screening metadata untouched", async () => {
    const store = new MemoryAcademicStore();
    const uid = freshUid();
    const first = await store.add(uid, "p1", {
      title: "Duplicated",
      year: 2020,
      doi: "10.2/dup",
      screeningStatus: "included",
      qualityScore: 4,
    });
    const second = await store.add(uid, "p1", {
      title: "Duplicated again",
      year: 2020,
      doi: "10.2/DUP",
      screeningStatus: "excluded",
      qualityScore: 1,
      citationCount: 99,
    });
    expect(second.duplicate).toBe(true);
    expect(second.entry.id).toBe(first.entry.id);
    expect(second.entry.screeningStatus).toBe("included");
    expect(second.entry.qualityScore).toBe(4);
    expect(second.entry.citationCount).toBeUndefined();
  });

  it("addMany carries per-input metadata and dedupes within the batch", async () => {
    const store = new MemoryAcademicStore();
    const uid = freshUid();
    const results = await store.addMany(uid, "p1", [
      { title: "Batch A", doi: "10.3/a", screeningStatus: "included", qualityScore: 5 },
      { title: "Batch A again", doi: "10.3/A", screeningStatus: "excluded" },
      {
        title: "Batch B",
        doi: "10.3/b",
        extraction: { outcome: "mortality" },
        fullTextUrl: "https://example.org/b.pdf",
        citationCount: 7,
      },
    ]);
    expect(results.map((result) => result.duplicate)).toEqual([false, true, false]);
    expect(results[0].entry.screeningStatus).toBe("included");
    expect(results[1].entry.id).toBe(results[0].entry.id);
    expect(results[1].entry.screeningStatus).toBe("included");
    expect(results[2].entry.extraction).toEqual({ outcome: "mortality" });
    expect(results[2].entry.fullTextUrl).toBe("https://example.org/b.pdf");
    expect(results[2].entry.citationCount).toBe(7);
  });

  it("update patches the new metadata and leaves omitted fields unchanged", async () => {
    const store = new MemoryAcademicStore();
    const uid = freshUid();
    const { entry } = await store.add(uid, "p1", {
      title: "Patch me",
      screeningStatus: "unreviewed",
      citationCount: 3,
      notes: "keep me",
    });
    const patch: AcademicLiteraturePatch = {
      screeningStatus: "included",
      exclusionReason: "",
      qualityScore: 5,
      extraction: { design: "rct" },
      fullTextUrl: "https://example.org/p.pdf",
    };
    const updated = (await store.update(uid, "p1", entry.citeKey, patch))!;
    expect(updated.id).toBe(entry.id);
    expect(updated.screeningStatus).toBe("included");
    expect(updated.qualityScore).toBe(5);
    expect(updated.extraction).toEqual({ design: "rct" });
    expect(updated.fullTextUrl).toBe("https://example.org/p.pdf");
    // Untouched fields (including the old-style ones) survive the patch.
    expect(updated.citationCount).toBe(3);
    expect(updated.notes).toBe("keep me");

    // A later partial patch keeps the previously written screening fields.
    const second = (await store.update(uid, "p1", entry.id, { exclusionReason: "duplicate cohort" }))!;
    expect(second.screeningStatus).toBe("included");
    expect(second.qualityScore).toBe(5);
    expect(second.exclusionReason).toBe("duplicate cohort");

    // Tenancy: a foreign uid resolves the entry to null instead of patching it.
    expect(await store.update(freshUid(), "p1", entry.id, { qualityScore: 1 })).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Mongo adapter (skipped when no local MongoDB is reachable)
// ---------------------------------------------------------------------------

let mongo: import("../../src/repository/mongo/academic.js").MongoAcademicStore | null = null;
let conn: import("../../src/infra/mongo.js").MongoConnection | null = null;

beforeAll(async () => {
  const { connectMongo } = await import("../../src/infra/mongo.js");
  const { MongoAcademicStore } = await import("../../src/repository/mongo/academic.js");
  conn = await connectMongo();
  mongo = conn ? await MongoAcademicStore.connect(conn) : null;
}, 15_000);

afterAll(async () => {
  await conn?.close();
});

describe("MongoAcademicStore · literature screening metadata", () => {
  it("connect returns a store (or the whole group skips without MongoDB)", (ctx) => {
    if (!mongo) return ctx.skip();
    expect(mongo).toBeInstanceOf(Object);
  });

  it("add/get/list round-trip the new metadata", async (ctx) => {
    if (!mongo) return ctx.skip();
    const store = mongo;
    const uid = freshUid();
    const extraction = { assay: "ELISA" };
    const added = await store.add(uid, "p1", {
      title: "Mongo screening paper",
      doi: "10.4/mongo",
      screeningStatus: "included",
      exclusionReason: "n/a",
      qualityScore: 4,
      extraction,
      fullTextUrl: "https://example.org/mongo.pdf",
      citationCount: 11,
    });
    expect(added.duplicate).toBe(false);
    const fetched = (await store.get(uid, "p1", added.entry.citeKey))!;
    expect(fetched.screeningStatus).toBe("included");
    expect(fetched.qualityScore).toBe(4);
    expect(fetched.extraction).toEqual({ assay: "ELISA" });
    expect(fetched.fullTextUrl).toBe("https://example.org/mongo.pdf");
    expect(fetched.citationCount).toBe(11);
    expect((await store.list(uid, "p1")).map((entry) => entry.id)).toEqual([added.entry.id]);
    // Caller mutation of the extraction map does not reach the stored row.
    extraction.assay = "mutated";
    expect((await store.get(uid, "p1", added.entry.id))!.extraction).toEqual({ assay: "ELISA" });
  });

  it("update patches the new metadata; a duplicate add keeps the stored row", async (ctx) => {
    if (!mongo) return ctx.skip();
    const store = mongo;
    const uid = freshUid();
    const first = await store.add(uid, "p1", {
      title: "Mongo patch",
      doi: "10.5/mongo",
      screeningStatus: "unreviewed",
      citationCount: 2,
    });
    const updated = (await store.update(uid, "p1", first.entry.id, {
      screeningStatus: "excluded",
      exclusionReason: "wrong outcome",
      qualityScore: 2,
      extraction: { design: "cohort" },
      fullTextUrl: "https://example.org/x.pdf",
    }))!;
    expect(updated.screeningStatus).toBe("excluded");
    expect(updated.exclusionReason).toBe("wrong outcome");
    expect(updated.qualityScore).toBe(2);
    expect(updated.extraction).toEqual({ design: "cohort" });
    expect(updated.fullTextUrl).toBe("https://example.org/x.pdf");
    expect(updated.citationCount).toBe(2);

    const duplicate = await store.add(uid, "p1", {
      title: "Mongo patch again",
      doi: "10.5/mongo",
      screeningStatus: "included",
      qualityScore: 5,
    });
    expect(duplicate.duplicate).toBe(true);
    expect(duplicate.entry.id).toBe(first.entry.id);
    expect(duplicate.entry.screeningStatus).toBe("excluded");
    expect(await store.update(freshUid(), "p1", first.entry.id, { qualityScore: 1 })).toBeNull();
  });
});
