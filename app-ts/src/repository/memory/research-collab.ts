/**
 * In-process implementations of the research collaboration repositories
 * (contract: repository/research-collab.ts): project members/roles, section
 * comments and read-only share links.
 *
 * Layer: repository implementations - services/routes import the contract only;
 * bootstrap/container.ts instantiates these classes as the test doubles and the
 * Mongo-unreachable fallbacks for the Mongo* counterparts.
 *
 * Why three classes instead of one store: the three interfaces collide on method
 * names. Every one declares list(ownerUid, projectId) with a different element
 * type, and member.remove / comment.remove are signature-identical, so a single
 * object cannot implement all three without ambiguous runtime dispatch. One
 * class per interface keeps every method uid/owner-scoped and unambiguous.
 *
 * Invariants (all three):
 * - process-local and non-durable; state dies with the process;
 * - reads/writes are scoped by ownerUid (the project owner / tenancy key); a row
 *   belonging to another owner behaves like a missing row (null/false);
 * - reads and writes deep-copy (structuredClone), so callers never alias stored
 *   state and a patch cannot be mutated into the store afterwards.
 */
import { randomUUID } from "node:crypto";
import type {
  ProjectComment,
  ProjectCommentInput,
  ProjectCommentRepository,
  ProjectMember,
  ProjectMemberInput,
  ProjectMemberRepository,
  ProjectRole,
  ProjectShare,
  ProjectShareRepository,
} from "../research-collab.js";

/** Deep copy used on every read/write so stored state never aliases caller objects. */
function copy<T>(value: T): T {
  return structuredClone(value);
}

/**
 * Share tokens are opaque, URL-safe and unguessable: a dash-free random UUID (32
 * hex chars). Collision probability is negligible; create() returns the stored
 * row so a caller never sees a token it did not just create.
 */
function newShareToken(): string {
  return randomUUID().replace(/-/g, "");
}

// ---------------------------------------------------------------------------
// Members / roles
// ---------------------------------------------------------------------------

/**
 * In-memory member store. add() is an upsert keyed by
 * (ownerUid, projectId, memberUid): a repeated add updates role/email and keeps
 * id/createdAt. The owner is implicit - roleOf(ownerUid, projectId, ownerUid) is
 * always "owner" even without a member row.
 */
export class MemoryProjectMemberRepository implements ProjectMemberRepository {
  private readonly members = new Map<string, ProjectMember>();

  /** Project members in creation order (createdAt asc, id asc tie-break). */
  async list(ownerUid: string, projectId: string): Promise<ProjectMember[]> {
    const out: ProjectMember[] = [];
    for (const member of this.members.values()) {
      if (member.ownerUid === ownerUid && member.projectId === projectId) out.push(member);
    }
    return out.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id)).map(copy);
  }

  /**
   * Adds a member, or updates the role/email of an existing one. The ownerUid
   * parameter is authoritative over input.ownerUid (redundant with it); role can
   * never be "owner" here because owner identity is implicit in ownerUid.
   */
  async add(ownerUid: string, input: ProjectMemberInput): Promise<ProjectMember> {
    for (const existing of this.members.values()) {
      if (
        existing.ownerUid === ownerUid &&
        existing.projectId === input.projectId &&
        existing.memberUid === input.memberUid
      ) {
        const next: ProjectMember = {
          id: existing.id,
          projectId: existing.projectId,
          ownerUid: existing.ownerUid,
          memberUid: existing.memberUid,
          ...(input.email !== undefined ? { email: input.email } : {}),
          role: input.role,
          createdAt: existing.createdAt,
        };
        this.members.set(next.id, next);
        return copy(next);
      }
    }
    const member: ProjectMember = {
      id: randomUUID(),
      projectId: input.projectId,
      ownerUid,
      memberUid: input.memberUid,
      ...(input.email !== undefined ? { email: input.email } : {}),
      role: input.role,
      createdAt: Date.now(),
    };
    this.members.set(member.id, member);
    return copy(member);
  }

  /** Removes one member row; false when it did not exist (idempotent). */
  async remove(ownerUid: string, projectId: string, memberUid: string): Promise<boolean> {
    for (const member of this.members.values()) {
      if (
        member.ownerUid === ownerUid &&
        member.projectId === projectId &&
        member.memberUid === memberUid
      ) {
        this.members.delete(member.id);
        return true;
      }
    }
    return false;
  }

  /**
   * Authorization lookup: the project owner is always "owner" (even without a
   * member row), a known member gets their persisted role, everyone else null.
   */
  async roleOf(ownerUid: string, projectId: string, uid: string): Promise<ProjectRole | null> {
    if (uid === ownerUid) return "owner";
    for (const member of this.members.values()) {
      if (member.ownerUid === ownerUid && member.projectId === projectId && member.memberUid === uid) {
        return member.role;
      }
    }
    return null;
  }

  /**
   * Reverse mapping used by the member-facing routes: a member row of this
   * project returns the owner uid it belongs to; the owner itself returns itself.
   * One pass over the member rows (the table is small), first match wins.
   */
  async resolveOwner(uid: string, projectId: string): Promise<string | null> {
    let asMember: string | null = null;
    for (const member of this.members.values()) {
      if (member.projectId !== projectId) continue;
      // The uid appears as an owner of this project: it owns it (even when the
      // implicit owner row was never persisted, another member row proves it).
      if (member.ownerUid === uid) return uid;
      if (asMember === null && member.memberUid === uid) asMember = member.ownerUid;
    }
    return asMember;
  }
}

// ---------------------------------------------------------------------------
// Section comments
// ---------------------------------------------------------------------------

/**
 * In-memory comment store. Comments are ordered oldest-first so a thread reads
 * top-to-bottom; resolve() is the only mutation and bumps updatedAt monotonically.
 */
export class MemoryProjectCommentRepository implements ProjectCommentRepository {
  private readonly comments = new Map<string, ProjectComment>();

  /**
   * Comments of one project (optionally narrowed to one document), oldest first
   * (createdAt asc, id asc tie-break).
   */
  async list(ownerUid: string, projectId: string, documentId?: string): Promise<ProjectComment[]> {
    const out: ProjectComment[] = [];
    for (const comment of this.comments.values()) {
      if (comment.ownerUid !== ownerUid || comment.projectId !== projectId) continue;
      if (documentId !== undefined && comment.documentId !== documentId) continue;
      out.push(comment);
    }
    return out.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id)).map(copy);
  }

  /** Adds an unresolved comment; authorUid is the authenticated commenter. */
  async add(ownerUid: string, input: ProjectCommentInput): Promise<ProjectComment> {
    const at = Date.now();
    const comment: ProjectComment = {
      id: randomUUID(),
      projectId: input.projectId,
      ownerUid,
      ...(input.documentId !== undefined ? { documentId: input.documentId } : {}),
      ...(input.sectionKey !== undefined ? { sectionKey: input.sectionKey } : {}),
      ...(input.anchor !== undefined ? { anchor: input.anchor } : {}),
      body: input.body,
      authorUid: input.authorUid,
      resolved: false,
      createdAt: at,
      updatedAt: at,
    };
    this.comments.set(comment.id, comment);
    return copy(comment);
  }

  /**
   * Marks a comment resolved/unresolved and bumps updatedAt monotonically; null
   * for an unknown/foreign comment.
   */
  async resolve(
    ownerUid: string,
    projectId: string,
    commentId: string,
    resolved: boolean,
  ): Promise<ProjectComment | null> {
    const comment = this.comments.get(commentId);
    if (!comment || comment.ownerUid !== ownerUid || comment.projectId !== projectId) return null;
    const next = copy(comment);
    next.resolved = resolved;
    next.updatedAt = Math.max(Date.now(), comment.updatedAt + 1);
    this.comments.set(commentId, next);
    return copy(next);
  }

  /** Deletes one comment; false when it did not exist (idempotent). */
  async remove(ownerUid: string, projectId: string, commentId: string): Promise<boolean> {
    const comment = this.comments.get(commentId);
    if (!comment || comment.ownerUid !== ownerUid || comment.projectId !== projectId) return false;
    this.comments.delete(commentId);
    return true;
  }
}

// ---------------------------------------------------------------------------
// Read-only share links
// ---------------------------------------------------------------------------

/**
 * In-memory share-link store. create() generates the token; expiry is carried
 * on the row but not enforced here (the service distinguishes expired from
 * revoked/unknown by reading expiresAt), and revoke() deletes the row.
 */
export class MemoryProjectShareRepository implements ProjectShareRepository {
  private readonly shares = new Map<string, ProjectShare>();

  /**
   * Creates a read-only share link. ttlHours omitted/non-positive/non-finite
   * means a permanent link (no expiresAt); a positive value expires that many
   * hours after creation.
   */
  async create(ownerUid: string, projectId: string, ttlHours?: number): Promise<ProjectShare> {
    const at = Date.now();
    const ttlMs =
      ttlHours !== undefined && Number.isFinite(ttlHours) && ttlHours > 0 ? ttlHours * 3_600_000 : undefined;
    const share: ProjectShare = {
      token: newShareToken(),
      projectId,
      ownerUid,
      mode: "read",
      ...(ttlMs !== undefined ? { expiresAt: at + Math.round(ttlMs) } : {}),
      createdAt: at,
    };
    this.shares.set(share.token, share);
    return copy(share);
  }

  /**
   * Resolves a share token (public, unauthenticated read path). Expiry is
   * deliberately not enforced: the returned row carries expiresAt so callers can
   * distinguish expired from revoked/unknown links; null means unknown.
   */
  async get(token: string): Promise<ProjectShare | null> {
    const share = this.shares.get(token);
    return share ? copy(share) : null;
  }

  /** Project share links, newest first (createdAt desc, token asc tie-break). */
  async list(ownerUid: string, projectId: string): Promise<ProjectShare[]> {
    const out: ProjectShare[] = [];
    for (const share of this.shares.values()) {
      if (share.ownerUid === ownerUid && share.projectId === projectId) out.push(share);
    }
    return out.sort((a, b) => b.createdAt - a.createdAt || a.token.localeCompare(b.token)).map(copy);
  }

  /** Revokes one share under its owner; false when the token is unknown/foreign. */
  async revoke(ownerUid: string, projectId: string, token: string): Promise<boolean> {
    const share = this.shares.get(token);
    if (!share || share.ownerUid !== ownerUid || share.projectId !== projectId) return false;
    this.shares.delete(token);
    return true;
  }
}
