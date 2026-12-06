/**
 * Research collaboration (research P2 item 14): project members/roles, section
 * comments and read-only share links with a public snapshot.
 *
 * Layer: service. Authorization and snapshot shaping live here; the three
 * collaboration repositories own storage and the academic repositories provide
 * the project/document/literature rows.
 *
 * Authorization model (roles from PROJECT_ROLES):
 * - owner: implicit (no member row needed) and the only role that may add/remove
 *   members and create/revoke share links (403 for an invited member, 404 for a
 *   foreign project);
 * - editor/reviewer: may read AND write chapter comments;
 * - viewer: read-only (may read comments but never create/resolve/delete them);
 * - every non-owner request is first mapped back to the project owner through
 *   ProjectMemberRepository.resolveOwner(), then the owner-scoped repositories
 *   run with that ownerUid; authorUid on a comment stays the authenticated
 *   caller so member activity is attributable and the owner still sees it;
 * - the public /academic/shared/:token snapshot is the one unauthenticated
 *   surface: it resolves the owner from the share row and returns a whitelisted
 *   read-only view (no uid, no events, no notes, no plans/advice).
 */
import {
  PROJECT_ROLES,
  type ProjectComment,
  type ProjectCommentRepository,
  type ProjectMember,
  type ProjectMemberRepository,
  type ProjectRole,
  type ProjectShare,
  type ProjectShareRepository,
} from "../../repository/research-collab.js";
import type {
  AcademicDocumentRepository,
  AcademicEventRepository,
  AcademicLiteratureEntry,
  AcademicLiteratureRepository,
  AcademicProject,
  AcademicProjectRepository,
} from "../../repository/academic.js";
import { createLogger } from "../../logger.js";

const log = createLogger("RESEARCH-COLLAB");

/** Domain error mapped onto an HTTP status by the route layer. */
export class CollabError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "CollabError";
  }
}

/** Comment/body caps. */
const MAX_COMMENT_BODY = 5000;
const MAX_ANCHOR = 1000;
const MAX_SECTION_KEY = 80;
const MAX_EMAIL = 200;
/** Share TTL bounds (hours); 0 means a permanent link. */
const MAX_SHARE_TTL_HOURS = 24 * 365;
/** Synthetic owner-row id prefix (never persisted). */
const OWNER_ROW_PREFIX = "owner:";

type ProjectLookup = Pick<AcademicProjectRepository, "get">;
type DocumentLookup = Pick<AcademicDocumentRepository, "listDocuments">;
type LiteratureLookup = Pick<AcademicLiteratureRepository, "list">;
type EventSink = Pick<AcademicEventRepository, "append">;

/** Composition-root injected collaborators. */
export interface CollabServiceDeps {
  projects: ProjectLookup;
  members: ProjectMemberRepository;
  comments: ProjectCommentRepository;
  shares: ProjectShareRepository;
  documents: DocumentLookup;
  literature: LiteratureLookup;
  events?: EventSink;
  /** default share TTL in hours when a request omits ttlHours (0 = permanent) */
  defaultShareTtlHours?: number;
  /** clock injection for tests; defaults to Date.now. */
  now?: () => number;
}

/** A project resolved for an authenticated caller (owner or invited member). */
interface ResolvedProject {
  project: AcademicProject;
  /** project owner uid: every repository call is scoped with this value. */
  ownerUid: string;
  /** effective role of the caller ("owner" for the implicit owner). */
  role: ProjectRole;
}

/** Public read-only project snapshot returned by GET /academic/shared/:token. */
export interface SharedProjectSnapshot {
  share: {
    token: string;
    projectId: string;
    mode: "read";
    expiresAt?: number;
    createdAt: number;
  };
  project: {
    id: string;
    title: string;
    field: string;
    paperType: string;
    stage: string;
    language: string;
    citationStyle: string;
    targetJournal?: string;
    deadline?: string;
    researchQuestion?: string;
    keywords?: string[];
    contributions?: string[];
  };
  documents: Array<{
    id: string;
    title: string;
    kind: string;
    sections: Array<{ key: string; title: string; content: string; order: number }>;
  }>;
  literature: Array<{
    citeKey: string;
    title: string;
    authors: string[];
    year?: number;
    venue?: string;
    doi?: string;
    url?: string;
    abstract?: string;
  }>;
}

/**
 * Collaboration service: membership, comments, share links and the public
 * snapshot.
 */
export class CollabService {
  constructor(private readonly deps: CollabServiceDeps) {}

  // ---- members ------------------------------------------------------------

  /** Members of the project; the owner is synthesized as the first row (role owner). */
  async listMembers(uid: string, projectId: string): Promise<{ members: ProjectMember[] }> {
    const project = await this.requireOwner(uid, projectId);
    const stored = await this.deps.members.list(uid, projectId);
    return { members: withImplicitOwner(project, stored) };
  }

  /** Add or update a member (owner only; role cannot be owner). */
  async addMember(uid: string, projectId: string, body: unknown): Promise<{ member: ProjectMember }> {
    const project = await this.requireOwner(uid, projectId);
    const b = (body ?? {}) as Record<string, unknown>;
    const rawUid = b.memberUid ?? b.uid;
    const memberUid = requireText(rawUid, "memberUid", 64);
    if (!/^\d+$/.test(memberUid)) {
      throw new CollabError(422, "memberUid 必须是数字用户 id");
    }
    if (memberUid === project.uid) {
      throw new CollabError(422, "项目 owner 是隐式成员，无需添加");
    }
    const role = parseAssignableRole(b.role);
    const email = optionalString(b.email, "email", MAX_EMAIL);
    if (email !== undefined && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      throw new CollabError(422, "email 格式不合法");
    }
    const member = await this.deps.members.add(uid, {
      projectId,
      ownerUid: uid,
      memberUid,
      role,
      ...(email !== undefined ? { email } : {}),
    });
    await this.event(uid, projectId, "collab.member_added", { memberUid, role });
    return { member };
  }

  /** Remove a member (owner only; the owner itself can never be removed). */
  async removeMember(uid: string, projectId: string, memberUid: string): Promise<{ deleted: true }> {
    const project = await this.requireOwner(uid, projectId);
    const target = requireText(memberUid, "memberUid", 64);
    if (target === project.uid) {
      throw new CollabError(422, "不能移除项目 owner");
    }
    const deleted = await this.deps.members.remove(uid, projectId, target);
    if (!deleted) throw new CollabError(404, "成员不存在或无权访问");
    await this.event(uid, projectId, "collab.member_removed", { memberUid: target });
    return { deleted: true };
  }

  // ---- comments -----------------------------------------------------------

  /** List chapter comments (every project role may read). */
  async listComments(
    uid: string,
    projectId: string,
    documentId?: unknown,
  ): Promise<{ comments: ProjectComment[] }> {
    const resolved = await this.requireCommentAccess(uid, projectId, false, true);
    const docId =
      typeof documentId === "string" && documentId.trim() ? documentId.trim() : undefined;
    return { comments: await this.deps.comments.list(resolved.ownerUid, resolved.project.id, docId) };
  }

  /** Create a comment; authorUid always comes from the authenticated caller. */
  async addComment(uid: string, projectId: string, body: unknown): Promise<{ comment: ProjectComment }> {
    const resolved = await this.requireCommentAccess(uid, projectId, true);
    const b = (body ?? {}) as Record<string, unknown>;
    const text = requireText(b.body, "body", MAX_COMMENT_BODY);
    const documentId = optionalString(b.documentId, "documentId", 100);
    if (documentId !== undefined) {
      const documents = await this.deps.documents.listDocuments(
        resolved.ownerUid,
        resolved.project.id,
      );
      if (!documents.some((document) => document.id === documentId)) {
        throw new CollabError(404, "文档不存在或无权访问");
      }
    }
    const sectionKey = optionalString(b.sectionKey, "sectionKey", MAX_SECTION_KEY);
    const anchor = optionalString(b.anchor, "anchor", MAX_ANCHOR);
    const comment = await this.deps.comments.add(resolved.ownerUid, {
      projectId: resolved.project.id,
      ...(documentId !== undefined ? { documentId } : {}),
      ...(sectionKey !== undefined ? { sectionKey } : {}),
      ...(anchor !== undefined ? { anchor } : {}),
      body: text,
      authorUid: uid,
    });
    await this.event(resolved.ownerUid, resolved.project.id, "collab.comment_added", {
      commentId: comment.id,
      documentId,
      sectionKey,
      authorUid: uid,
    });
    return { comment };
  }

  /** Resolve/unresolve a comment (owner/editor/reviewer; viewer is read-only). */
  async resolveComment(
    uid: string,
    projectId: string,
    commentId: string,
    body: unknown,
  ): Promise<{ comment: ProjectComment }> {
    const resolvedProject = await this.requireCommentAccess(uid, projectId, true);
    const b = (body ?? {}) as Record<string, unknown>;
    let resolved = true;
    if (b.resolved !== undefined) {
      if (typeof b.resolved !== "boolean") throw new CollabError(422, "resolved 必须是 boolean");
      resolved = b.resolved;
    }
    const comment = await this.deps.comments.resolve(
      resolvedProject.ownerUid,
      resolvedProject.project.id,
      commentId,
      resolved,
    );
    if (!comment) throw new CollabError(404, "评论不存在或无权访问");
    await this.event(resolvedProject.ownerUid, resolvedProject.project.id, "collab.comment_resolved", {
      commentId,
      resolved,
      actorUid: uid,
    });
    return { comment };
  }

  /** Delete a comment (owner/editor/reviewer; viewer is read-only). */
  async removeComment(uid: string, projectId: string, commentId: string): Promise<{ deleted: true }> {
    const resolved = await this.requireCommentAccess(uid, projectId, true);
    const deleted = await this.deps.comments.remove(
      resolved.ownerUid,
      resolved.project.id,
      commentId,
    );
    if (!deleted) throw new CollabError(404, "评论不存在或无权访问");
    await this.event(resolved.ownerUid, resolved.project.id, "collab.comment_removed", {
      commentId,
      actorUid: uid,
    });
    return { deleted: true };
  }

  // ---- share links --------------------------------------------------------

  /** List active share links (expiry is not filtered here: the UI shows it). */
  async listShares(uid: string, projectId: string): Promise<{ shares: ProjectShare[] }> {
    await this.requireOwner(uid, projectId, true);
    return { shares: await this.deps.shares.list(uid, projectId) };
  }

  /** Create a read-only share link; ttlHours=0/omitted uses the configured default (0 = permanent). */
  async createShare(uid: string, projectId: string, body: unknown): Promise<{ share: ProjectShare }> {
    await this.requireOwner(uid, projectId);
    const b = (body ?? {}) as Record<string, unknown>;
    const ttl = resolveShareTtl(b.ttlHours, this.deps.defaultShareTtlHours);
    const share = await this.deps.shares.create(uid, projectId, ttl);
    await this.event(uid, projectId, "collab.share_created", {
      token: share.token,
      expiresAt: share.expiresAt,
    });
    return { share };
  }

  /** Revoke a share link (idempotency not promised: an unknown token is a 404). */
  async revokeShare(uid: string, projectId: string, token: string): Promise<{ revoked: true }> {
    await this.requireOwner(uid, projectId);
    const value = requireText(token, "token", 128);
    const revoked = await this.deps.shares.revoke(uid, projectId, value);
    if (!revoked) throw new CollabError(404, "分享链接不存在或已撤销");
    await this.event(uid, projectId, "collab.share_revoked", { token: value });
    return { revoked: true };
  }

  /**
   * Resolve a public share token into a read-only snapshot. Unknown, revoked and
   * expired tokens all return null so the route answers 404 without leaking
   * which state the token is in.
   */
  async getSharedSnapshot(token: string): Promise<SharedProjectSnapshot | null> {
    const value = typeof token === "string" ? token.trim() : "";
    if (!value || value.length > 128) return null;
    const share = await this.deps.shares.get(value);
    if (!share) return null;
    if (share.expiresAt !== undefined && share.expiresAt <= this.now()) return null;
    const project = await this.deps.projects.get(share.ownerUid, share.projectId);
    if (!project) return null;
    const [documents, literature] = await Promise.all([
      this.deps.documents.listDocuments(share.ownerUid, share.projectId),
      this.deps.literature.list(share.ownerUid, share.projectId),
    ]);
    return {
      share: {
        token: share.token,
        projectId: share.projectId,
        mode: share.mode,
        ...(share.expiresAt !== undefined ? { expiresAt: share.expiresAt } : {}),
        createdAt: share.createdAt,
      },
      project: {
        id: project.id,
        title: project.title,
        field: project.field,
        paperType: project.paperType,
        stage: project.stage,
        language: project.language ?? "zh",
        citationStyle: project.citationStyle ?? "plain",
        ...(project.targetJournal ? { targetJournal: project.targetJournal } : {}),
        ...(project.deadline ? { deadline: project.deadline } : {}),
        ...(project.researchQuestion ? { researchQuestion: project.researchQuestion } : {}),
        ...(project.keywords && project.keywords.length > 0 ? { keywords: project.keywords } : {}),
        ...(project.contributions && project.contributions.length > 0
          ? { contributions: project.contributions }
          : {}),
      },
      documents: documents.map((document) => ({
        id: document.id,
        title: document.title,
        kind: document.kind,
        sections: [...document.sections]
          .sort((a, b) => a.order - b.order || a.key.localeCompare(b.key))
          .map((section) => ({
            key: section.key,
            title: section.title,
            content: section.content,
            order: section.order,
          })),
      })),
      literature: literature.map((entry) => publicLiterature(entry)),
    };
  }

  // ---- internals ----------------------------------------------------------

  /**
   * Owner gate for members and share links (owner-only surfaces): an invited
   * member gets 403 because they already know the project exists; a foreign or
   * unknown project keeps behaving exactly like a missing one (404).
   */
  private async requireOwner(
    uid: string,
    projectId: string,
    allowArchived = false,
  ): Promise<AcademicProject> {
    const resolved = await this.resolveProject(uid, projectId, allowArchived);
    if (resolved.role !== "owner") {
      throw new CollabError(403, "仅项目 owner 可以管理成员与分享链接");
    }
    return resolved.project;
  }

  /**
   * Comment gate: every project role may read comments; owner/editor/reviewer may
   * write them and viewer is read-only (403).
   */
  private async requireCommentAccess(
    uid: string,
    projectId: string,
    write: boolean,
    allowArchived = false,
  ): Promise<ResolvedProject> {
    const resolved = await this.resolveProject(uid, projectId, allowArchived);
    if (write && resolved.role === "viewer") {
      throw new CollabError(403, "只读成员（viewer）不能评论或修改评论");
    }
    return resolved;
  }

  /**
   * Resolve a project for an authenticated caller. The owner path goes straight
   * through the owner-scoped project lookup; an invited member is mapped back to
   * the owner uid through the membership table first, then the same lookup runs
   * (the project/comment repositories are owner-scoped by contract). Every
   * failure is a 404, so a foreign project and a removed membership are
   * indistinguishable.
   */
  private async resolveProject(
    uid: string,
    projectId: string,
    allowArchived = false,
  ): Promise<ResolvedProject> {
    const id = requireText(projectId, "projectId", 100);
    const direct = await this.deps.projects.get(uid, id);
    if (direct) {
      assertProjectUsable(direct, allowArchived);
      return { project: direct, ownerUid: uid, role: "owner" };
    }
    const ownerUid = await this.deps.members.resolveOwner(uid, id);
    if (!ownerUid) throw new CollabError(404, "项目不存在或无权访问");
    const project = await this.deps.projects.get(ownerUid, id);
    if (!project) throw new CollabError(404, "项目不存在或无权访问");
    assertProjectUsable(project, allowArchived);
    const role = await this.deps.members.roleOf(ownerUid, id, uid);
    if (!role) throw new CollabError(404, "项目不存在或无权访问");
    return { project, ownerUid, role };
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  private async event(
    uid: string,
    projectId: string,
    type: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    try {
      await this.deps.events?.append(uid, projectId, type, payload, "user");
    } catch (err) {
      log.warn(
        "[RESEARCH-COLLAB] event append failed type=%s project=%s: %s",
        type,
        projectId,
        err instanceof Error ? err.message : String(err),
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

/** Reject archived projects unless the caller explicitly allows the recycle bin. */
function assertProjectUsable(project: AcademicProject, allowArchived: boolean): void {
  if (!allowArchived && project.archivedAt !== undefined) {
    throw new CollabError(404, "项目已在回收站，请先恢复后再操作");
  }
}

/** Prepend the implicit owner row (deduped against stored rows). */
function withImplicitOwner(project: AcademicProject, stored: readonly ProjectMember[]): ProjectMember[] {
  const ownerRow: ProjectMember = {
    id: OWNER_ROW_PREFIX + project.id,
    projectId: project.id,
    ownerUid: project.uid,
    memberUid: project.uid,
    role: "owner",
    createdAt: project.createdAt,
  };
  return [ownerRow, ...stored.filter((member) => member.memberUid !== project.uid)];
}

/** Whitelist of literature fields safe to expose on the public snapshot. */
function publicLiterature(entry: AcademicLiteratureEntry): SharedProjectSnapshot["literature"][number] {
  return {
    citeKey: entry.citeKey,
    title: entry.title,
    authors: [...entry.authors],
    ...(entry.year !== undefined ? { year: entry.year } : {}),
    ...(entry.venue ? { venue: entry.venue } : {}),
    ...(entry.doi ? { doi: entry.doi } : {}),
    ...(entry.url ? { url: entry.url } : {}),
    ...(entry.abstract ? { abstract: entry.abstract } : {}),
  };
}

/** Assignable roles: owner is implicit and never accepted in a body. */
function parseAssignableRole(raw: unknown): Exclude<ProjectRole, "owner"> {
  const assignable = PROJECT_ROLES.filter((role) => role !== "owner") as Array<Exclude<ProjectRole, "owner">>;
  if (typeof raw !== "string" || !assignable.includes(raw as Exclude<ProjectRole, "owner">)) {
    throw new CollabError(422, "role 不合法（可选：" + assignable.join(" / ") + "）");
  }
  return raw as Exclude<ProjectRole, "owner">;
}

/** ttlHours: omitted = configured default; 0 = permanent; bounds 1..8760 when positive. */
function resolveShareTtl(raw: unknown, configuredDefault: number | undefined): number | undefined {
  if (raw === undefined || raw === null || raw === "") {
    const fallback = configuredDefault ?? 0;
    return fallback > 0 ? fallback : undefined;
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) {
    throw new CollabError(422, "ttlHours 必须是非负数字（0 = 永久链接）");
  }
  const hours = Math.floor(value);
  if (hours === 0) return undefined;
  if (hours > MAX_SHARE_TTL_HOURS) {
    throw new CollabError(422, "ttlHours 不能超过 " + MAX_SHARE_TTL_HOURS + " 小时（1 年）");
  }
  return hours;
}

function optionalString(value: unknown, field: string, max: number): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") throw new CollabError(422, field + " 必须是字符串");
  const trimmed = value.trim();
  if (trimmed.length > max) throw new CollabError(422, field + " 过长（上限 " + max + " 字符）");
  return trimmed === "" ? undefined : trimmed;
}

function requireText(value: unknown, field: string, max: number): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new CollabError(422, field + " 不能为空");
  }
  const trimmed = value.trim();
  if (trimmed.length > max) throw new CollabError(422, field + " 过长（上限 " + max + " 字符）");
  return trimmed;
}
