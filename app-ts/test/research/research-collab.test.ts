import { describe, expect, it } from "vitest";
import { MemoryAcademicStore } from "../../src/repository/memory/academic.js";
import {
  MemoryProjectCommentRepository,
  MemoryProjectMemberRepository,
  MemoryProjectShareRepository,
} from "../../src/repository/memory/research-collab.js";
import { CollabService } from "../../src/services/research/collab.js";

/**
 * Research collaboration (research P2 item 14): members/roles, chapter comments,
 * read-only share links and the public snapshot. Offline: real memory stores.
 */

const OWNER = "1001";

function setup(options: { now?: () => number; defaultShareTtlHours?: number } = {}) {
  const store = new MemoryAcademicStore();
  const members = new MemoryProjectMemberRepository();
  const comments = new MemoryProjectCommentRepository();
  const shares = new MemoryProjectShareRepository();
  const service = new CollabService({
    projects: store,
    members,
    comments,
    shares,
    documents: store,
    literature: store,
    events: store,
    ...(options.now ? { now: options.now } : {}),
    ...(options.defaultShareTtlHours !== undefined
      ? { defaultShareTtlHours: options.defaultShareTtlHours }
      : {}),
  });
  return { store, members, comments, shares, service };
}

async function seedProject(store: MemoryAcademicStore) {
  const project = await store.create(OWNER, { title: "Collab Project", field: "CS" });
  const document = await store.createDocument(OWNER, project.id, {
    kind: "draft",
    title: "Draft",
    sections: [
      { key: "intro", title: "引言", content: "正文", order: 0 },
      { key: "method", title: "方法", content: "方法正文", order: 1 },
    ],
  });
  const entry = await store.add(OWNER, project.id, {
    title: "Library Paper",
    authors: ["San Zhang"],
    year: 2024,
    doi: "10.1/ABC",
    abstract: "abstract text",
    notes: "private reading notes",
  });
  return { project, document, entry: entry.entry };
}

describe("CollabService members", () => {
  it("synthesizes the implicit owner row first", async () => {
    const { service, store } = setup();
    const { project } = await seedProject(store);
    const { members } = await service.listMembers(OWNER, project.id);
    expect(members).toHaveLength(1);
    expect(members[0]).toMatchObject({ memberUid: OWNER, role: "owner" });
  });

  it("adds, updates and removes members (owner only)", async () => {
    const { service, store } = setup();
    const { project } = await seedProject(store);
    const added = await service.addMember(OWNER, project.id, {
      memberUid: "2002",
      uid: "2002",
      role: "reviewer",
      email: "r@example.com",
    });
    expect(added.member.role).toBe("reviewer");
    expect(added.member.ownerUid).toBe(OWNER);

    // upsert: same member with another role updates the row
    await service.addMember(OWNER, project.id, { memberUid: "2002", role: "editor" });
    const listed = await service.listMembers(OWNER, project.id);
    expect(listed.members.map((row) => row.role)).toEqual(["owner", "editor"]);

    await service.removeMember(OWNER, project.id, "2002");
    const after = await service.listMembers(OWNER, project.id);
    expect(after.members).toHaveLength(1);
    await expect(service.removeMember(OWNER, project.id, "2002")).rejects.toMatchObject({
      status: 404,
    });
  });

  it("validates roles/member uid and protects the owner", async () => {
    const { service, store } = setup();
    const { project } = await seedProject(store);
    await expect(
      service.addMember(OWNER, project.id, { memberUid: "2002", role: "owner" }),
    ).rejects.toMatchObject({ status: 422 });
    await expect(
      service.addMember(OWNER, project.id, { memberUid: "abc", role: "viewer" }),
    ).rejects.toMatchObject({ status: 422 });
    await expect(
      service.addMember(OWNER, project.id, { memberUid: OWNER, role: "viewer" }),
    ).rejects.toMatchObject({ status: 422 });
    await expect(service.removeMember(OWNER, project.id, OWNER)).rejects.toMatchObject({
      status: 422,
    });
  });

  it("hides a project from a non-owner (404)", async () => {
    const { service, store } = setup();
    const { project } = await seedProject(store);
    await expect(service.listMembers("2002", project.id)).rejects.toMatchObject({ status: 404 });
  });
});

describe("CollabService comments", () => {
  it("creates, lists, resolves and deletes comments with authorUid from the caller", async () => {
    const { service, store } = setup();
    const { project, document } = await seedProject(store);
    const created = await service.addComment(OWNER, project.id, {
      documentId: document.id,
      sectionKey: "intro",
      anchor: "正文",
      body: "这段需要引用",
    });
    expect(created.comment.authorUid).toBe(OWNER);
    expect(created.comment.resolved).toBe(false);

    const listed = await service.listComments(OWNER, project.id, document.id);
    expect(listed.comments).toHaveLength(1);

    const resolved = await service.resolveComment(OWNER, project.id, created.comment.id, {});
    expect(resolved.comment.resolved).toBe(true);

    await service.removeComment(OWNER, project.id, created.comment.id);
    const after = await service.listComments(OWNER, project.id);
    expect(after.comments).toHaveLength(0);
  });

  it("validates body/document references", async () => {
    const { service, store } = setup();
    const { project } = await seedProject(store);
    await expect(
      service.addComment(OWNER, project.id, { body: "" }),
    ).rejects.toMatchObject({ status: 422 });
    await expect(
      service.addComment(OWNER, project.id, { body: "x", documentId: "missing" }),
    ).rejects.toMatchObject({ status: 404 });
  });
});

describe("CollabService share links", () => {
  it("creates a read-only share, lists it and builds the public snapshot", async () => {
    const { service, store } = setup();
    const { project, document } = await seedProject(store);
    const { share } = await service.createShare(OWNER, project.id, { ttlHours: 24 });
    expect(share.mode).toBe("read");
    expect(share.token).toMatch(/^[a-f0-9]{32}$/);
    expect(share.expiresAt).toBeTypeOf("number");

    const listed = await service.listShares(OWNER, project.id);
    expect(listed.shares.map((row) => row.token)).toContain(share.token);

    const snapshot = await service.getSharedSnapshot(share.token);
    expect(snapshot).not.toBeNull();
    expect(snapshot?.share.token).toBe(share.token);
    expect(snapshot?.project.title).toBe("Collab Project");
    expect(snapshot?.documents).toHaveLength(1);
    expect(snapshot?.documents[0]?.sections.map((section) => section.key)).toEqual([
      "intro",
      "method",
    ]);
    expect(snapshot?.literature).toHaveLength(1);
    // Sensitive/internal fields never leak on the public snapshot.
    const serialized = JSON.stringify(snapshot);
    expect(serialized).not.toContain(OWNER);
    expect(serialized).not.toContain("private reading notes");
    expect(snapshot?.literature[0]?.abstract).toBe("abstract text");
  });

  it("404s the snapshot for expired and revoked tokens", async () => {
    let offset = 0;
    const { service, store } = setup({ now: () => Date.now() + offset });
    const { project } = await seedProject(store);
    const { share } = await service.createShare(OWNER, project.id, { ttlHours: 1 });
    expect(await service.getSharedSnapshot(share.token)).not.toBeNull();

    offset = 2 * 60 * 60 * 1000;
    expect(await service.getSharedSnapshot(share.token)).toBeNull();

    offset = 0;
    await service.revokeShare(OWNER, project.id, share.token);
    expect(await service.getSharedSnapshot(share.token)).toBeNull();
    await expect(service.revokeShare(OWNER, project.id, share.token)).rejects.toMatchObject({
      status: 404,
    });
  });

  it("supports permanent links and the configured default ttl", async () => {
    const { service, store } = setup({ defaultShareTtlHours: 168 });
    const { project } = await seedProject(store);
    const permanent = await service.createShare(OWNER, project.id, { ttlHours: 0 });
    expect(permanent.share.expiresAt).toBeUndefined();
    const defaults = await service.createShare(OWNER, project.id, {});
    expect(defaults.share.expiresAt).toBeTypeOf("number");
    await expect(
      service.createShare(OWNER, project.id, { ttlHours: -1 }),
    ).rejects.toMatchObject({ status: 422 });
  });
});

// ---------------------------------------------------------------------------
// Member permissions (plan/1.0.25 P2 item 14): reverse owner resolution
// ---------------------------------------------------------------------------

const EDITOR = "2002";
const REVIEWER = "3003";
const VIEWER = "4004";
const STRANGER = "5005";

async function setupWithMembers() {
  const context = setup();
  const { project, document } = await seedProject(context.store);
  await context.service.addMember(OWNER, project.id, { memberUid: EDITOR, role: "editor" });
  await context.service.addMember(OWNER, project.id, { memberUid: REVIEWER, role: "reviewer" });
  await context.service.addMember(OWNER, project.id, { memberUid: VIEWER, role: "viewer" });
  return { ...context, project, document };
}

describe("ProjectMemberRepository.resolveOwner", () => {
  it("maps a member back to the owner and the owner to itself", async () => {
    const { members, store } = setup();
    const { project } = await seedProject(store);
    await members.add(OWNER, {
      projectId: project.id,
      ownerUid: OWNER,
      memberUid: EDITOR,
      role: "editor",
    });
    expect(await members.resolveOwner(EDITOR, project.id)).toBe(OWNER);
    expect(await members.resolveOwner(OWNER, project.id)).toBe(OWNER);
    expect(await members.resolveOwner(STRANGER, project.id)).toBeNull();
    expect(await members.resolveOwner(EDITOR, "unknown-project")).toBeNull();

    await members.remove(OWNER, project.id, EDITOR);
    expect(await members.resolveOwner(EDITOR, project.id)).toBeNull();
  });
});

describe("CollabService member permissions", () => {
  it("lets editor/reviewer comment as themselves while viewer stays read-only", async () => {
    const { service, project } = await setupWithMembers();
    const editorComment = await service.addComment(EDITOR, project.id, { body: "editor note" });
    expect(editorComment.comment.authorUid).toBe(EDITOR);
    // owner-scoped storage: the row belongs to the owner, authorship is preserved
    expect(editorComment.comment.ownerUid).toBe(OWNER);

    const reviewerComment = await service.addComment(REVIEWER, project.id, {
      body: "reviewer note",
    });
    expect(reviewerComment.comment.authorUid).toBe(REVIEWER);

    const viewerView = await service.listComments(VIEWER, project.id);
    expect(viewerView.comments.map((comment) => comment.body).sort()).toEqual([
      "editor note",
      "reviewer note",
    ]);
    // the owner sees member comments in the same thread
    expect((await service.listComments(OWNER, project.id)).comments).toHaveLength(2);

    await expect(
      service.addComment(VIEWER, project.id, { body: "viewer write" }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      service.resolveComment(VIEWER, project.id, editorComment.comment.id, {}),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      service.removeComment(VIEWER, project.id, editorComment.comment.id),
    ).rejects.toMatchObject({ status: 403 });
  });

  it("lets editor/reviewer resolve and delete comments", async () => {
    const { service, project } = await setupWithMembers();
    const reviewerComment = await service.addComment(REVIEWER, project.id, {
      body: "check stats",
    });
    const resolved = await service.resolveComment(
      EDITOR,
      project.id,
      reviewerComment.comment.id,
      {},
    );
    expect(resolved.comment.resolved).toBe(true);
    await service.removeComment(EDITOR, project.id, reviewerComment.comment.id);
    expect((await service.listComments(OWNER, project.id)).comments).toHaveLength(0);
  });

  it("keeps member and share management owner-only (403 for members)", async () => {
    const { service, project } = await setupWithMembers();
    await expect(
      service.addMember(EDITOR, project.id, { memberUid: STRANGER, role: "viewer" }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(service.removeMember(EDITOR, project.id, VIEWER)).rejects.toMatchObject({
      status: 403,
    });
    await expect(service.listMembers(VIEWER, project.id)).rejects.toMatchObject({ status: 403 });
    await expect(service.createShare(EDITOR, project.id, {})).rejects.toMatchObject({
      status: 403,
    });
    await expect(service.listShares(VIEWER, project.id)).rejects.toMatchObject({ status: 403 });
    await expect(service.revokeShare(EDITOR, project.id, "sometoken")).rejects.toMatchObject({
      status: 403,
    });
  });

  it("hides the project again after membership removal (404)", async () => {
    const { service, project } = await setupWithMembers();
    const comment = await service.addComment(EDITOR, project.id, { body: "before removal" });
    expect(comment.comment.authorUid).toBe(EDITOR);
    await service.removeMember(OWNER, project.id, EDITOR);
    await expect(service.addComment(EDITOR, project.id, { body: "after" })).rejects.toMatchObject({
      status: 404,
    });
    await expect(service.listComments(EDITOR, project.id)).rejects.toMatchObject({ status: 404 });
  });

  it("404s an unknown project for a member too", async () => {
    const { service } = await setupWithMembers();
    await expect(service.listComments(STRANGER, "missing-project")).rejects.toMatchObject({
      status: 404,
    });
  });
});
