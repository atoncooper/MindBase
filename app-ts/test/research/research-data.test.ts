import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import { MemoryResearchArtifactsStore } from "../../src/repository/memory/research-artifacts.js";
import { MemoryResearchScreeningStore } from "../../src/repository/memory/research-screening.js";
import {
  MemoryProjectCommentRepository,
  MemoryProjectMemberRepository,
  MemoryProjectShareRepository,
} from "../../src/repository/memory/research-collab.js";

/**
 * Repository tests for the plan/1.0.25 research data layer (A):
 * figures/tables (research-artifacts), saved searches + screening + quality
 * appraisal (research-screening) and members/comments/shares (research-collab).
 *
 * The memory implementations run the full suite offline. The Mongo adapters are
 * exercised only when a local MongoDB (docker compose) is listening - same
 * pattern as academic-repository.test.ts - against the dedicated test database so
 * the real mind_base_ts collections are never touched.
 */

// The Mongo adapters are imported dynamically in beforeAll so these env vars are
// in place before config/index.ts is evaluated (ESM hoists static imports).
if (!process.env.MONGO__URI) process.env.MONGO__URI = "mongodb://127.0.0.1:27017";
if (!process.env.MONGO__DATABASE) process.env.MONGO__DATABASE = "mind_base_ts_test";

function freshUid(): string {
  return "u-" + randomUUID();
}

/** Lets two consecutive creates get distinct Date.now() stamps for order assertions. */
function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 3));
}

// ---------------------------------------------------------------------------
// Figures / tables (MemoryResearchArtifactsStore)
// ---------------------------------------------------------------------------

describe("MemoryResearchArtifactsStore", () => {
  it("create stamps id/uid/timestamps and stores the optional payload", async () => {
    const store = new MemoryResearchArtifactsStore();
    const uid = freshUid();
    const figure = await store.create(uid, {
      projectId: "p1",
      documentId: "doc-1",
      kind: "figure",
      key: "fig-arch",
      title: "架构图",
      caption: "系统架构",
      source: { runId: "run-1", snippet: "graph TD" },
      order: 3,
    });
    expect(figure.uid).toBe(uid);
    expect(figure.projectId).toBe("p1");
    expect(figure.documentId).toBe("doc-1");
    expect(figure.kind).toBe("figure");
    expect(figure.key).toBe("fig-arch");
    expect(figure.title).toBe("架构图");
    expect(figure.caption).toBe("系统架构");
    expect(figure.source).toEqual({ runId: "run-1", snippet: "graph TD" });
    expect(figure.order).toBe(3);
    expect(figure.createdAt).toBeGreaterThan(0);
    expect(figure.updatedAt).toBe(figure.createdAt);
  });

  it("list orders by the effective export order and filters by document", async () => {
    const store = new MemoryResearchArtifactsStore();
    const uid = freshUid();
    const projectId = "p-order";
    const orderTwo = await store.create(uid, {
      projectId,
      kind: "figure",
      key: "fig-b",
      title: "B",
      order: 2,
    });
    const noOrder = await store.create(uid, {
      projectId,
      documentId: "doc-1",
      kind: "table",
      key: "tab-a",
      title: "A",
    });
    const orderOne = await store.create(uid, {
      projectId,
      kind: "figure",
      key: "fig-c",
      title: "C",
      order: 1,
    });
    expect((await store.list(uid, projectId)).map((figure) => figure.key)).toEqual([
      "fig-c",
      "fig-b",
      "tab-a",
    ]);
    expect((await store.list(uid, projectId, "doc-1")).map((figure) => figure.key)).toEqual(["tab-a"]);
    expect(await store.list(freshUid(), projectId)).toEqual([]);
    expect(await store.list(uid, "other-project")).toEqual([]);
    // The unordered figure sorts after explicit orders (createdAt fallback).
    expect(noOrder.order).toBeUndefined();
    expect(orderTwo.order).toBe(2);
    expect(orderOne.order).toBe(1);
  });

  it("get is uid-scoped and returns deep copies", async () => {
    const store = new MemoryResearchArtifactsStore();
    const uid = freshUid();
    const created = await store.create(uid, {
      projectId: "p1",
      kind: "figure",
      key: "fig-copy",
      title: "Copy",
      source: { snippet: "original" },
    });
    expect((await store.get(uid, created.id))!.id).toBe(created.id);
    expect(await store.get(freshUid(), created.id)).toBeNull();
    expect(await store.get(uid, "missing")).toBeNull();
    // Caller mutation of the returned object must not leak into the store.
    const fetched = (await store.get(uid, created.id))!;
    fetched.title = "mutated";
    fetched.source!.snippet = "mutated";
    const reread = (await store.get(uid, created.id))!;
    expect(reread.title).toBe("Copy");
    expect(reread.source!.snippet).toBe("original");
  });

  it("update patches fields, detaches documentId with null and bumps updatedAt", async () => {
    const store = new MemoryResearchArtifactsStore();
    const uid = freshUid();
    const created = await store.create(uid, {
      projectId: "p1",
      documentId: "doc-1",
      kind: "figure",
      key: "fig-update",
      title: "Old",
    });
    const patchSource = { fileUrl: "https://cdn/x.png" };
    const updated = (await store.update(uid, created.id, {
      title: "New",
      caption: "cap",
      label: "图 1",
      order: 0,
      source: patchSource,
      documentId: null,
    }))!;
    expect(updated.title).toBe("New");
    expect(updated.caption).toBe("cap");
    expect(updated.label).toBe("图 1");
    expect(updated.order).toBe(0);
    expect(updated.documentId).toBeUndefined();
    expect(updated.updatedAt).toBeGreaterThan(created.updatedAt);
    // The patch object is cloned on write: later mutation must not reach the store.
    patchSource.fileUrl = "https://cdn/mutated.png";
    expect((await store.get(uid, created.id))!.source!.fileUrl).toBe("https://cdn/x.png");
    // Tenancy / unknown ids resolve to null, never throw.
    expect(await store.update(freshUid(), created.id, { title: "hijack" })).toBeNull();
    expect(await store.update(uid, "missing", { title: "x" })).toBeNull();
  });

  it("remove is uid-scoped and idempotent", async () => {
    const store = new MemoryResearchArtifactsStore();
    const uid = freshUid();
    const created = await store.create(uid, {
      projectId: "p1",
      kind: "table",
      key: "tab-rm",
      title: "Remove me",
    });
    expect(await store.remove(freshUid(), created.id)).toBe(false);
    expect(await store.remove(uid, created.id)).toBe(true);
    expect(await store.remove(uid, created.id)).toBe(false);
    expect(await store.get(uid, created.id)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Saved searches + screening criteria/decisions + quality appraisal
// ---------------------------------------------------------------------------

describe("MemoryResearchScreeningStore · saved searches", () => {
  it("create defaults sources/resultCount and get/list are uid-scoped", async () => {
    const store = new MemoryResearchScreeningStore();
    const uid = freshUid();
    const search = await store.create(uid, { projectId: "p1", name: "RAG", query: "retrieval augmented" });
    expect(search.sources).toEqual([]);
    expect(search.resultCount).toBe(0);
    expect(search.lastRunAt).toBeUndefined();
    expect((await store.get(uid, search.id))!.name).toBe("RAG");
    expect(await store.get(freshUid(), search.id)).toBeNull();
    expect(await store.list(uid, "other-project")).toEqual([]);
  });

  it("list returns newest-first, update patches rerun stats and clones arrays", async () => {
    const store = new MemoryResearchScreeningStore();
    const uid = freshUid();
    const first = await store.create(uid, { projectId: "p1", name: "first", query: "q1" });
    await tick();
    const second = await store.create(uid, {
      projectId: "p1",
      name: "second",
      query: "q2",
      sources: ["pubmed"],
      filters: { from: "2020" },
    });
    expect((await store.list(uid, "p1")).map((search) => search.id)).toEqual([second.id, first.id]);

    const sources = ["pubmed", "openalex"];
    const updated = (await store.update(uid, first.id, {
      name: "renamed",
      query: "q1-v2",
      sources,
      filters: { from: "2019", type: "rct" },
      resultCount: 42,
      lastRunAt: 1700000000000,
    }))!;
    expect(updated.name).toBe("renamed");
    expect(updated.query).toBe("q1-v2");
    expect(updated.sources).toEqual(["pubmed", "openalex"]);
    expect(updated.filters).toEqual({ from: "2019", type: "rct" });
    expect(updated.resultCount).toBe(42);
    expect(updated.lastRunAt).toBe(1700000000000);
    expect(updated.updatedAt).toBeGreaterThan(first.updatedAt);
    // Patch arrays/maps are cloned on write.
    sources.push("arxiv");
    expect((await store.get(uid, first.id))!.sources).toEqual(["pubmed", "openalex"]);
    // Tenancy: foreign uid can neither patch nor delete.
    expect(await store.update(freshUid(), first.id, { name: "hijack" })).toBeNull();
    expect(await store.remove(freshUid(), first.id)).toBe(false);
    expect(await store.remove(uid, second.id)).toBe(true);
    expect(await store.remove(uid, second.id)).toBe(false);
  });
});

describe("MemoryResearchScreeningStore · criteria", () => {
  it("upsert replaces the whole row (omitted reviewerUids is cleared)", async () => {
    const store = new MemoryResearchScreeningStore();
    const uid = freshUid();
    expect(await store.getCriteria(uid, "p1")).toBeNull();

    const include = ["randomized trial"];
    const first = await store.upsertCriteria(uid, "p1", {
      include,
      exclude: ["animal"],
      reviewerUids: ["r1", "r2"],
    });
    expect(first.uid).toBe(uid);
    expect(first.projectId).toBe("p1");
    expect(first.include).toEqual(["randomized trial"]);
    expect(first.reviewerUids).toEqual(["r1", "r2"]);
    expect(first.updatedAt).toBeGreaterThan(0);

    const second = await store.upsertCriteria(uid, "p1", { include: ["cohort"], exclude: [] });
    expect(second.include).toEqual(["cohort"]);
    expect(second.exclude).toEqual([]);
    expect(second.reviewerUids).toBeUndefined();
    expect((await store.getCriteria(uid, "p1"))!.include).toEqual(["cohort"]);

    // Input arrays are cloned on write.
    include.push("mutated");
    expect((await store.getCriteria(uid, "p1"))!.include).toEqual(["cohort"]);
    // Tenancy: criteria are keyed by uid + projectId.
    expect(await store.getCriteria(freshUid(), "p1")).toBeNull();
  });
});

describe("MemoryResearchScreeningStore · decisions", () => {
  it("upsert is idempotent per reviewer/literature/stage and replaces reason", async () => {
    const store = new MemoryResearchScreeningStore();
    const uid = freshUid();
    const first = await store.upsertDecision(uid, {
      projectId: "p1",
      literatureId: "lit-1",
      stage: "title_abstract",
      decision: "include",
      reviewerUid: "r1",
    });
    expect(first.id).toBeTruthy();
    expect(first.reason).toBeUndefined();

    const second = await store.upsertDecision(uid, {
      projectId: "p1",
      literatureId: "lit-1",
      stage: "title_abstract",
      decision: "exclude",
      reason: "off-topic",
      reviewerUid: "r1",
    });
    expect(second.id).toBe(first.id);
    expect(second.createdAt).toBe(first.createdAt);
    expect(second.decision).toBe("exclude");
    expect(second.reason).toBe("off-topic");

    // Full replacement: omitting reason clears it.
    const third = await store.upsertDecision(uid, {
      projectId: "p1",
      literatureId: "lit-1",
      stage: "title_abstract",
      decision: "include",
      reviewerUid: "r1",
    });
    expect(third.reason).toBeUndefined();

    // A second reviewer is a distinct row; a second stage is a distinct row too.
    const otherReviewer = await store.upsertDecision(uid, {
      projectId: "p1",
      literatureId: "lit-1",
      stage: "title_abstract",
      decision: "maybe",
      reviewerUid: "r2",
    });
    const otherStage = await store.upsertDecision(uid, {
      projectId: "p1",
      literatureId: "lit-1",
      stage: "full_text",
      decision: "exclude",
      reason: "no full text",
      reviewerUid: "r1",
    });
    expect(otherReviewer.id).not.toBe(first.id);
    expect(otherStage.id).not.toBe(first.id);

    expect(await store.listDecisions(uid, "p1")).toHaveLength(3);
    expect(await store.listDecisions(uid, "p1", "lit-1")).toHaveLength(3);
    expect(await store.listDecisions(uid, "p1", "lit-2")).toEqual([]);
    expect(await store.listDecisions(freshUid(), "p1")).toEqual([]);

    expect(await store.removeDecision(uid, "p1", "lit-1", "full_text", "r1")).toBe(true);
    expect(await store.removeDecision(uid, "p1", "lit-1", "full_text", "r1")).toBe(false);
    expect(await store.removeDecision(freshUid(), "p1", "lit-1", "title_abstract", "r1")).toBe(false);
    expect(await store.listDecisions(uid, "p1")).toHaveLength(2);
  });
});

describe("MemoryResearchScreeningStore · quality appraisal", () => {
  it("upsert keeps the row id and replaces dimensions/overall/notes", async () => {
    const store = new MemoryResearchScreeningStore();
    const uid = freshUid();
    const dimensions = { randomization: 4, blinding: 3 };
    const first = await store.upsertQuality(uid, {
      projectId: "p1",
      literatureId: "lit-1",
      dimensions,
      overall: 4,
      notes: "solid",
      reviewerUid: "r1",
    });
    expect(first.dimensions).toEqual({ randomization: 4, blinding: 3 });
    expect(first.overall).toBe(4);
    expect(first.notes).toBe("solid");

    const second = await store.upsertQuality(uid, {
      projectId: "p1",
      literatureId: "lit-1",
      dimensions: { randomization: 2 },
      reviewerUid: "r1",
    });
    expect(second.id).toBe(first.id);
    expect(second.dimensions).toEqual({ randomization: 2 });
    expect(second.overall).toBeUndefined();
    expect(second.notes).toBeUndefined();
    expect(second.updatedAt).toBeGreaterThan(first.updatedAt);

    await store.upsertQuality(uid, {
      projectId: "p1",
      literatureId: "lit-2",
      dimensions: { randomization: 5 },
      reviewerUid: "r2",
    });
    const all = await store.listQuality(uid, "p1");
    expect(all.map((row) => row.literatureId)).toEqual(["lit-1", "lit-2"]);
    expect(await store.listQuality(freshUid(), "p1")).toEqual([]);
    // Input dimensions are cloned on write.
    dimensions.randomization = 1;
    expect((await store.listQuality(uid, "p1"))[0].dimensions).toEqual({ randomization: 2 });
  });
});

// ---------------------------------------------------------------------------
// Collaboration (members / comments / shares)
// ---------------------------------------------------------------------------

describe("MemoryProjectMemberRepository", () => {
  it("roleOf treats the owner as implicit and add() upserts role/email", async () => {
    const repo = new MemoryProjectMemberRepository();
    const owner = freshUid();
    expect(await repo.roleOf(owner, "p1", owner)).toBe("owner");

    const first = await repo.add(owner, {
      projectId: "p1",
      ownerUid: owner,
      memberUid: "u-editor",
      email: "editor@example.com",
      role: "editor",
    });
    expect(first.id).toBeTruthy();
    expect(await repo.roleOf(owner, "p1", "u-editor")).toBe("editor");

    // Repeated add = upsert: same row id/createdAt, role/email replaced (omitted email clears).
    const second = await repo.add(owner, {
      projectId: "p1",
      ownerUid: owner,
      memberUid: "u-editor",
      role: "reviewer",
    });
    expect(second.id).toBe(first.id);
    expect(second.createdAt).toBe(first.createdAt);
    expect(second.role).toBe("reviewer");
    expect(second.email).toBeUndefined();

    await tick();
    await repo.add(owner, {
      projectId: "p1",
      ownerUid: owner,
      memberUid: "u-viewer",
      role: "viewer",
    });
    expect((await repo.list(owner, "p1")).map((member) => member.memberUid)).toEqual([
      "u-editor",
      "u-viewer",
    ]);
    expect(await repo.roleOf(owner, "p1", "stranger")).toBeNull();
    expect(await repo.roleOf(freshUid(), "p1", "u-editor")).toBeNull();

    // The ownerUid parameter is authoritative over the redundant input field.
    const otherOwner = freshUid();
    const scoped = await repo.add(otherOwner, {
      projectId: "p1",
      ownerUid: owner,
      memberUid: "u-other",
      role: "viewer",
    });
    expect(scoped.ownerUid).toBe(otherOwner);
    expect(await repo.roleOf(otherOwner, "p1", "u-other")).toBe("viewer");
    expect(await repo.roleOf(owner, "p1", "u-other")).toBeNull();

    expect(await repo.remove(owner, "p1", "u-editor")).toBe(true);
    expect(await repo.remove(owner, "p1", "u-editor")).toBe(false);
    expect(await repo.remove(freshUid(), "p1", "u-viewer")).toBe(false);
  });
});

describe("MemoryProjectCommentRepository", () => {
  it("add/list/resolve/remove is owner-scoped and oldest-first", async () => {
    const repo = new MemoryProjectCommentRepository();
    const owner = freshUid();
    const first = await repo.add(owner, {
      projectId: "p1",
      documentId: "doc-1",
      sectionKey: "intro",
      anchor: "selected quote",
      body: "Please rephrase",
      authorUid: "u-editor",
    });
    expect(first.resolved).toBe(false);
    await tick();
    const second = await repo.add(owner, { projectId: "p1", body: "General remark", authorUid: owner });

    expect((await repo.list(owner, "p1")).map((comment) => comment.id)).toEqual([first.id, second.id]);
    expect((await repo.list(owner, "p1", "doc-1")).map((comment) => comment.id)).toEqual([first.id]);
    expect(await repo.list(freshUid(), "p1")).toEqual([]);

    const resolved = (await repo.resolve(owner, "p1", first.id, true))!;
    expect(resolved.resolved).toBe(true);
    expect(resolved.updatedAt).toBeGreaterThan(first.updatedAt);
    // Unresolving flips it back and bumps the stamp again.
    const reopened = (await repo.resolve(owner, "p1", first.id, false))!;
    expect(reopened.resolved).toBe(false);
    // Tenancy / unknown ids.
    expect(await repo.resolve(freshUid(), "p1", first.id, false)).toBeNull();
    expect(await repo.resolve(owner, "p1", "missing", true)).toBeNull();
    expect(await repo.remove(freshUid(), "p1", first.id)).toBe(false);
    expect(await repo.remove(owner, "p1", second.id)).toBe(true);
    expect(await repo.remove(owner, "p1", second.id)).toBe(false);
    expect((await repo.list(owner, "p1")).map((comment) => comment.id)).toEqual([first.id]);
  });
});

describe("MemoryProjectShareRepository", () => {
  it("create generates an opaque read-only token; ttlHours controls expiry", async () => {
    const repo = new MemoryProjectShareRepository();
    const owner = freshUid();
    const permanent = await repo.create(owner, "p1");
    expect(permanent.token).toMatch(/^[0-9a-f]{32}$/);
    expect(permanent.mode).toBe("read");
    expect(permanent.expiresAt).toBeUndefined();
    expect(permanent.createdAt).toBeGreaterThan(0);

    const before = Date.now();
    await tick();
    const expiring = await repo.create(owner, "p1", 24);
    expect(expiring.expiresAt).toBeGreaterThanOrEqual(before + 24 * 3_600_000);
    expect(expiring.expiresAt).toBeLessThanOrEqual(Date.now() + 24 * 3_600_000 + 1000);
    await tick();
    const zero = await repo.create(owner, "p1", 0);
    expect(zero.expiresAt).toBeUndefined();
    await tick();
    const negative = await repo.create(owner, "p1", -5);
    expect(negative.expiresAt).toBeUndefined();

    expect((await repo.get(permanent.token))!.projectId).toBe("p1");
    expect(await repo.get("unknown-token")).toBeNull();

    // Newest first (tick() above keeps createdAt strictly increasing).
    expect((await repo.list(owner, "p1")).map((share) => share.token)).toEqual([
      negative.token,
      zero.token,
      expiring.token,
      permanent.token,
    ]);
    expect(await repo.list(freshUid(), "p1")).toEqual([]);
  });

  it("revoke only removes the owner's own token (idempotent)", async () => {
    const repo = new MemoryProjectShareRepository();
    const owner = freshUid();
    const share = await repo.create(owner, "p1", 1);
    expect(await repo.revoke(freshUid(), "p1", share.token)).toBe(false);
    expect(await repo.revoke(owner, "other-project", share.token)).toBe(false);
    expect(await repo.revoke(owner, "p1", "unknown")).toBe(false);
    expect(await repo.revoke(owner, "p1", share.token)).toBe(true);
    expect(await repo.revoke(owner, "p1", share.token)).toBe(false);
    expect(await repo.get(share.token)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Mongo adapters (skipped when no local MongoDB is reachable)
// ---------------------------------------------------------------------------

let mongoArtifacts: import("../../src/repository/mongo/research-artifacts.js").MongoResearchArtifactsStore | null = null;
let mongoScreening: import("../../src/repository/mongo/research-screening.js").MongoResearchScreeningStore | null = null;
let mongoMembers: import("../../src/repository/mongo/research-collab.js").MongoProjectMemberRepository | null = null;
let mongoComments: import("../../src/repository/mongo/research-collab.js").MongoProjectCommentRepository | null = null;
let mongoShares: import("../../src/repository/mongo/research-collab.js").MongoProjectShareRepository | null = null;

let mongoConn: import("../../src/infra/mongo.js").MongoConnection | null = null;

beforeAll(async () => {
  const { connectMongo } = await import("../../src/infra/mongo.js");
  const artifactsModule = await import("../../src/repository/mongo/research-artifacts.js");
  const screeningModule = await import("../../src/repository/mongo/research-screening.js");
  const collabModule = await import("../../src/repository/mongo/research-collab.js");
  mongoConn = await connectMongo();
  if (!mongoConn) return;
  const [artifacts, screening, members, comments, shares] = await Promise.all([
    artifactsModule.MongoResearchArtifactsStore.connect(mongoConn),
    screeningModule.MongoResearchScreeningStore.connect(mongoConn),
    collabModule.MongoProjectMemberRepository.connect(mongoConn),
    collabModule.MongoProjectCommentRepository.connect(mongoConn),
    collabModule.MongoProjectShareRepository.connect(mongoConn),
  ]);
  mongoArtifacts = artifacts;
  mongoScreening = screening;
  mongoMembers = members;
  mongoComments = comments;
  mongoShares = shares;
}, 40_000);

afterAll(async () => {
  await mongoConn?.close();
});

describe("MongoResearchArtifactsStore", () => {
  it("connect returns a store (or the whole group skips without MongoDB)", (ctx) => {
    if (!mongoArtifacts) return ctx.skip();
    expect(mongoArtifacts).toBeInstanceOf(Object);
  });

  it("figures: create -> ordered list -> documentId detach -> remove", async (ctx) => {
    if (!mongoArtifacts) return ctx.skip();
    const store = mongoArtifacts;
    const uid = freshUid();
    const a = await store.create(uid, { projectId: "p1", kind: "figure", key: "mongo-a", title: "A", order: 2 });
    const b = await store.create(uid, {
      projectId: "p1",
      documentId: "doc-1",
      kind: "table",
      key: "mongo-b",
      title: "B",
    });
    const c = await store.create(uid, {
      projectId: "p1",
      kind: "figure",
      key: "mongo-c",
      title: "C",
      order: 1,
      source: { snippet: "svg" },
    });
    expect((await store.list(uid, "p1")).map((figure) => figure.key)).toEqual(["mongo-c", "mongo-a", "mongo-b"]);
    expect((await store.list(uid, "p1", "doc-1")).map((figure) => figure.key)).toEqual(["mongo-b"]);
    expect(await store.get(freshUid(), a.id)).toBeNull();
    expect((await store.get(uid, c.id))!.source).toEqual({ snippet: "svg" });

    const updated = (await store.update(uid, b.id, { label: "表 1", documentId: null, order: 0 }))!;
    expect(updated.documentId).toBeUndefined();
    expect(updated.label).toBe("表 1");
    expect(await store.list(uid, "p1", "doc-1")).toEqual([]);
    expect((await store.list(uid, "p1")).map((figure) => figure.key)[0]).toBe("mongo-b");
    expect(await store.update(freshUid(), b.id, { title: "hijack" })).toBeNull();

    expect(await store.remove(freshUid(), a.id)).toBe(false);
    expect(await store.remove(uid, a.id)).toBe(true);
    expect(await store.get(uid, a.id)).toBeNull();
  });
});

describe("MongoResearchScreeningStore", () => {
  it("saved searches/criteria/decisions/quality round-trip with the documented semantics", async (ctx) => {
    if (!mongoScreening) return ctx.skip();
    const store = mongoScreening;
    const uid = freshUid();
    const projectId = "mongo-p1";

    const search = await store.create(uid, { projectId, name: "s", query: "q", sources: ["pubmed"] });
    expect(search.sources).toEqual(["pubmed"]);
    expect(search.resultCount).toBe(0);
    const patched = (await store.update(uid, search.id, { resultCount: 7, lastRunAt: 123, name: "renamed" }))!;
    expect(patched.resultCount).toBe(7);
    expect(patched.lastRunAt).toBe(123);
    expect(await store.update(freshUid(), search.id, { name: "hijack" })).toBeNull();

    const criteria = await store.upsertCriteria(uid, projectId, {
      include: ["rct"],
      exclude: ["animal"],
      reviewerUids: ["r1"],
    });
    expect(criteria.reviewerUids).toEqual(["r1"]);
    const replaced = await store.upsertCriteria(uid, projectId, { include: ["cohort"], exclude: [] });
    expect(replaced.include).toEqual(["cohort"]);
    expect(replaced.reviewerUids).toBeUndefined();
    expect((await store.getCriteria(uid, projectId))!.include).toEqual(["cohort"]);
    expect(await store.getCriteria(freshUid(), projectId)).toBeNull();

    const decision = await store.upsertDecision(uid, {
      projectId,
      literatureId: "lit-1",
      stage: "title_abstract",
      decision: "include",
      reviewerUid: "r1",
    });
    const decided = await store.upsertDecision(uid, {
      projectId,
      literatureId: "lit-1",
      stage: "title_abstract",
      decision: "exclude",
      reason: "off-topic",
      reviewerUid: "r1",
    });
    expect(decided.id).toBe(decision.id);
    expect(decided.createdAt).toBe(decision.createdAt);
    expect(decided.decision).toBe("exclude");
    expect(decided.reason).toBe("off-topic");
    const cleared = await store.upsertDecision(uid, {
      projectId,
      literatureId: "lit-1",
      stage: "title_abstract",
      decision: "include",
      reviewerUid: "r1",
    });
    expect(cleared.reason).toBeUndefined();
    expect(await store.listDecisions(uid, projectId)).toHaveLength(1);
    expect(await store.listDecisions(uid, projectId, "lit-1")).toHaveLength(1);
    expect(await store.listDecisions(freshUid(), projectId)).toEqual([]);

    const appraisal = await store.upsertQuality(uid, {
      projectId,
      literatureId: "lit-1",
      dimensions: { randomization: 4 },
      overall: 4,
      notes: "ok",
      reviewerUid: "r1",
    });
    const appraised = await store.upsertQuality(uid, {
      projectId,
      literatureId: "lit-1",
      dimensions: { randomization: 2 },
      reviewerUid: "r1",
    });
    expect(appraised.id).toBe(appraisal.id);
    expect(appraised.overall).toBeUndefined();
    expect(appraised.notes).toBeUndefined();
    expect(appraised.dimensions).toEqual({ randomization: 2 });
    expect(await store.listQuality(uid, projectId)).toHaveLength(1);

    expect(await store.removeDecision(uid, projectId, "lit-1", "title_abstract", "r1")).toBe(true);
    expect(await store.remove(uid, search.id)).toBe(true);
  });
});

describe("Mongo collab repositories", () => {
  it("members: implicit owner -> add/upsert -> roleOf -> remove", async (ctx) => {
    if (!mongoMembers) return ctx.skip();
    const repo = mongoMembers;
    const owner = freshUid();
    expect(await repo.roleOf(owner, "p1", owner)).toBe("owner");
    const added = await repo.add(owner, {
      projectId: "p1",
      ownerUid: owner,
      memberUid: "u-editor",
      email: "e@x",
      role: "editor",
    });
    expect(await repo.roleOf(owner, "p1", "u-editor")).toBe("editor");
    const upserted = await repo.add(owner, {
      projectId: "p1",
      ownerUid: owner,
      memberUid: "u-editor",
      role: "reviewer",
    });
    expect(upserted.id).toBe(added.id);
    expect(upserted.createdAt).toBe(added.createdAt);
    expect(upserted.email).toBeUndefined();
    expect((await repo.list(owner, "p1")).map((member) => member.memberUid)).toEqual(["u-editor"]);
    expect(await repo.roleOf(freshUid(), "p1", "u-editor")).toBeNull();
    expect(await repo.remove(freshUid(), "p1", "u-editor")).toBe(false);
    expect(await repo.remove(owner, "p1", "u-editor")).toBe(true);
    expect(await repo.remove(owner, "p1", "u-editor")).toBe(false);
  });

  it("comments: add -> list(filter) -> resolve -> remove", async (ctx) => {
    if (!mongoComments) return ctx.skip();
    const repo = mongoComments;
    const owner = freshUid();
    const first = await repo.add(owner, { projectId: "p1", documentId: "doc-1", body: "fix", authorUid: "u-editor" });
    await tick();
    const second = await repo.add(owner, { projectId: "p1", body: "general", authorUid: owner });
    expect((await repo.list(owner, "p1", "doc-1")).map((comment) => comment.id)).toEqual([first.id]);
    expect((await repo.list(owner, "p1")).map((comment) => comment.id)).toEqual([first.id, second.id]);
    expect(await repo.list(freshUid(), "p1")).toEqual([]);
    const resolved = (await repo.resolve(owner, "p1", first.id, true))!;
    expect(resolved.resolved).toBe(true);
    expect(await repo.resolve(freshUid(), "p1", first.id, false)).toBeNull();
    expect(await repo.remove(owner, "p1", second.id)).toBe(true);
    expect(await repo.remove(owner, "p1", second.id)).toBe(false);
  });

  it("shares: create -> get -> list -> revoke (expiry is carried, not enforced)", async (ctx) => {
    if (!mongoShares) return ctx.skip();
    const repo = mongoShares;
    const owner = freshUid();
    const permanent = await repo.create(owner, "p1");
    expect(permanent.token).toMatch(/^[0-9a-f]{32}$/);
    expect(permanent.expiresAt).toBeUndefined();
    const expiring = await repo.create(owner, "p1", 2);
    expect(expiring.expiresAt).toBeGreaterThan(Date.now());
    expect((await repo.get(permanent.token))!.mode).toBe("read");
    expect(await repo.get("unknown-token")).toBeNull();
    expect((await repo.list(owner, "p1")).map((share) => share.token).sort()).toEqual(
      [permanent.token, expiring.token].sort(),
    );
    expect(await repo.list(freshUid(), "p1")).toEqual([]);
    expect(await repo.revoke(freshUid(), "p1", permanent.token)).toBe(false);
    expect(await repo.revoke(owner, "p1", permanent.token)).toBe(true);
    expect(await repo.get(permanent.token)).toBeNull();
  });
});
