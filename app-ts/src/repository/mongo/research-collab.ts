/**
 * MongoDB adapters for the research collaboration repositories (durable
 * counterparts of repository/memory/research-collab.ts, contract:
 * repository/research-collab.ts): project members/roles, section comments and
 * read-only share links.
 *
 * Why three classes: the three contract interfaces collide on method names
 * (list(ownerUid, projectId) returns three different element types, and
 * member.remove / comment.remove are signature-identical), so one object cannot
 * implement them all without ambiguous dispatch. One class per interface mirrors
 * the memory file.
 *
 * Storage: the app-ts-owned database (mind_base_ts).
 * Collections are research_members / research_comments / research_shares; _id
 * mirrors the entity id (shares use the token as _id, which is also the unique
 * index).
 *
 * Lifecycle: construct only through connect(conn), which binds the injected
 * MongoConnection and creates the compound indexes idempotently (best-effort). The
 * composition root owns connect/close via infra.connectMongo; this adapter never
 * reads connection config and must not be used after the connection is closed.
 *
 * Tenancy: every filter carries ownerUid - a row belonging to another owner
 * matches nothing and resolves to null/false, exactly like a missing row.
 */
import { type Collection, type Document as MongoDoc } from "mongodb";
import { randomUUID } from "node:crypto";
import { createLogger } from "../../logger.js";
import type { MongoConnection } from "../../infra/mongo.js";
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

const log = createLogger("MONGO");

/** Collections of the app-ts-owned mind_base_ts database. */
const MEMBERS = "research_members";
const COMMENTS = "research_comments";
const SHARES = "research_shares";

// ---------------------------------------------------------------------------
// Members / roles
// ---------------------------------------------------------------------------

interface MemberDoc extends MongoDoc {
  _id: string;
  projectId: string;
  ownerUid: string;
  memberUid: string;
  email?: string;
  role: ProjectRole;
  createdAt: number;
}

/** Maps a stored member document to the entity. */
function toMember(doc: MemberDoc): ProjectMember {
  return {
    id: doc._id,
    projectId: doc.projectId,
    ownerUid: doc.ownerUid,
    memberUid: doc.memberUid,
    ...(doc.email !== undefined ? { email: doc.email } : {}),
    role: doc.role,
    createdAt: doc.createdAt,
  };
}

/**
 * MongoDB member store. add() upserts by (ownerUid, projectId, memberUid); the
 * owner is implicit in roleOf() and needs no member row.
 */
export class MongoProjectMemberRepository implements ProjectMemberRepository {
  private constructor(private readonly members: Collection<MemberDoc>) {}

  /**
   * Binds the injected connection and creates the member indexes (best-effort).
   */
  static async connect(conn: MongoConnection): Promise<MongoProjectMemberRepository> {
    const members = conn.db.collection<MemberDoc>(MEMBERS);
    // Index DDL is best-effort: data is already durable, only query speed is at stake.
    try {
      // One row per member of a project (add() upsert identity); the same index
      // serves list(ownerUid, projectId) through its equality prefix.
      await members.createIndex({ ownerUid: 1, projectId: 1, memberUid: 1 }, { unique: true });
      // resolveOwner(uid, projectId): member-side reverse lookup (project -> owner).
      await members.createIndex({ projectId: 1, memberUid: 1 });
    } catch (err) {
      log.error(`[MONGO] research members index creation failed (queries stay correct): ${err instanceof Error ? err.message : err}`);
    }
    return new MongoProjectMemberRepository(members);
  }

  /** Project members in creation order (createdAt asc, _id asc tie-break). */
  async list(ownerUid: string, projectId: string): Promise<ProjectMember[]> {
    const docs = await this.members
      .find({ ownerUid, projectId }, { sort: { createdAt: 1, _id: 1 } })
      .toArray();
    return docs.map(toMember);
  }

  /**
   * Adds a member, or updates the role/email of an existing one (identity:
   * ownerUid + projectId + memberUid). On upsert MongoDB copies the filter's
   * equality fields into the inserted document, so only the mutable fields and
   * the insert-only id/createdAt are in the update document.
   */
  async add(ownerUid: string, input: ProjectMemberInput): Promise<ProjectMember> {
    const set: Record<string, unknown> = { role: input.role };
    const unset: Record<string, ""> = {};
    if (input.email !== undefined) set.email = input.email;
    else unset.email = "";
    const doc = await this.members.findOneAndUpdate(
      { ownerUid, projectId: input.projectId, memberUid: input.memberUid },
      {
        $set: set,
        ...(Object.keys(unset).length > 0 ? { $unset: unset } : {}),
        $setOnInsert: { _id: randomUUID(), createdAt: Date.now() },
      },
      { upsert: true, returnDocument: "after" },
    );
    return toMember(doc as MemberDoc);
  }

  /** Removes one member row; false when it did not exist (idempotent). */
  async remove(ownerUid: string, projectId: string, memberUid: string): Promise<boolean> {
    const result = await this.members.deleteOne({ ownerUid, projectId, memberUid });
    return result.deletedCount > 0;
  }

  /**
   * Authorization lookup: the project owner is always "owner" (even without a
   * member row), a known member gets their persisted role, everyone else null.
   */
  async roleOf(ownerUid: string, projectId: string, uid: string): Promise<ProjectRole | null> {
    if (uid === ownerUid) return "owner";
    const doc = await this.members.findOne({ ownerUid, projectId, memberUid: uid });
    return doc ? doc.role : null;
  }

  /**
   * Reverse mapping used by the member-facing routes: a member row of this
   * project returns the owner uid it belongs to; the owner itself returns itself
   * (any member row of the project is already owned by it). Point lookups only,
   * backed by the { projectId, memberUid } and { ownerUid, projectId } indexes.
   */
  async resolveOwner(uid: string, projectId: string): Promise<string | null> {
    const owned = await this.members.findOne(
      { ownerUid: uid, projectId },
      { projection: { _id: 1 } },
    );
    if (owned) return uid;
    const member = await this.members.findOne(
      { projectId, memberUid: uid },
      { projection: { ownerUid: 1 } },
    );
    return member ? member.ownerUid : null;
  }
}

// ---------------------------------------------------------------------------
// Section comments
// ---------------------------------------------------------------------------

interface CommentDoc extends MongoDoc {
  _id: string;
  projectId: string;
  ownerUid: string;
  documentId?: string;
  sectionKey?: string;
  anchor?: string;
  body: string;
  authorUid: string;
  resolved: boolean;
  createdAt: number;
  updatedAt: number;
}

/** Maps a stored comment document to the entity. */
function toComment(doc: CommentDoc): ProjectComment {
  return {
    id: doc._id,
    projectId: doc.projectId,
    ownerUid: doc.ownerUid,
    ...(doc.documentId !== undefined ? { documentId: doc.documentId } : {}),
    ...(doc.sectionKey !== undefined ? { sectionKey: doc.sectionKey } : {}),
    ...(doc.anchor !== undefined ? { anchor: doc.anchor } : {}),
    body: doc.body,
    authorUid: doc.authorUid,
    resolved: doc.resolved ?? false,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

/** MongoDB comment store: oldest-first thread order, resolve() as the only mutation. */
export class MongoProjectCommentRepository implements ProjectCommentRepository {
  private constructor(private readonly comments: Collection<CommentDoc>) {}

  /**
   * Binds the injected connection and creates the comment indexes (best-effort).
   */
  static async connect(conn: MongoConnection): Promise<MongoProjectCommentRepository> {
    const comments = conn.db.collection<CommentDoc>(COMMENTS);
    try {
      await Promise.all([
        // list(ownerUid, projectId): whole-project thread, oldest first.
        comments.createIndex({ ownerUid: 1, projectId: 1, createdAt: 1 }),
        // list(ownerUid, projectId, documentId): one manuscript document's thread.
        comments.createIndex({ ownerUid: 1, projectId: 1, documentId: 1 }),
      ]);
    } catch (err) {
      log.error(`[MONGO] research comments index creation failed (queries stay correct): ${err instanceof Error ? err.message : err}`);
    }
    return new MongoProjectCommentRepository(comments);
  }

  /** Comments of one project (optionally one document), oldest first. */
  async list(ownerUid: string, projectId: string, documentId?: string): Promise<ProjectComment[]> {
    const filter: Record<string, unknown> = { ownerUid, projectId };
    if (documentId !== undefined) filter.documentId = documentId;
    const docs = await this.comments
      .find(filter, { sort: { createdAt: 1, _id: 1 } })
      .toArray();
    return docs.map(toComment);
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
    await this.comments.insertOne({
      _id: comment.id,
      projectId: comment.projectId,
      ownerUid: comment.ownerUid,
      ...(comment.documentId !== undefined ? { documentId: comment.documentId } : {}),
      ...(comment.sectionKey !== undefined ? { sectionKey: comment.sectionKey } : {}),
      ...(comment.anchor !== undefined ? { anchor: comment.anchor } : {}),
      body: comment.body,
      authorUid: comment.authorUid,
      resolved: comment.resolved,
      createdAt: comment.createdAt,
      updatedAt: comment.updatedAt,
    });
    return comment;
  }

  /** Marks a comment resolved/unresolved; null for an unknown/foreign comment. */
  async resolve(
    ownerUid: string,
    projectId: string,
    commentId: string,
    resolved: boolean,
  ): Promise<ProjectComment | null> {
    const doc = await this.comments.findOneAndUpdate(
      { _id: commentId, ownerUid, projectId },
      { $set: { resolved, updatedAt: Date.now() } },
      { returnDocument: "after" },
    );
    return doc ? toComment(doc) : null;
  }

  /** Deletes one comment; false when it did not exist (idempotent). */
  async remove(ownerUid: string, projectId: string, commentId: string): Promise<boolean> {
    const result = await this.comments.deleteOne({ _id: commentId, ownerUid, projectId });
    return result.deletedCount > 0;
  }
}

// ---------------------------------------------------------------------------
// Read-only share links
// ---------------------------------------------------------------------------

interface ShareDoc extends MongoDoc {
  /** The share token itself - globally unique, so it doubles as _id. */
  _id: string;
  projectId: string;
  ownerUid: string;
  mode: "read";
  expiresAt?: number;
  createdAt: number;
}

/** Maps a stored share document to the entity (token = _id). */
function toShare(doc: ShareDoc): ProjectShare {
  return {
    token: doc._id,
    projectId: doc.projectId,
    ownerUid: doc.ownerUid,
    mode: doc.mode,
    ...(doc.expiresAt !== undefined ? { expiresAt: doc.expiresAt } : {}),
    createdAt: doc.createdAt,
  };
}

/**
 * MongoDB share-link store. Tokens are generated here (dash-free random UUID, 32
 * hex chars) and used as _id, so global uniqueness is enforced by the primary
 * key. Expiry is carried on the row but not enforced by get(): the service
 * distinguishes expired from revoked/unknown links by reading expiresAt.
 */
export class MongoProjectShareRepository implements ProjectShareRepository {
  private constructor(private readonly shares: Collection<ShareDoc>) {}

  /**
   * Binds the injected connection and creates the share indexes (best-effort).
   */
  static async connect(conn: MongoConnection): Promise<MongoProjectShareRepository> {
    const shares = conn.db.collection<ShareDoc>(SHARES);
    try {
      // list(ownerUid, projectId): project links, newest first.
      await shares.createIndex({ ownerUid: 1, projectId: 1, createdAt: -1 });
    } catch (err) {
      log.error(`[MONGO] research shares index creation failed (queries stay correct): ${err instanceof Error ? err.message : err}`);
    }
    return new MongoProjectShareRepository(shares);
  }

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
      token: randomUUID().replace(/-/g, ""),
      projectId,
      ownerUid,
      mode: "read",
      ...(ttlMs !== undefined ? { expiresAt: at + Math.round(ttlMs) } : {}),
      createdAt: at,
    };
    await this.shares.insertOne({
      _id: share.token,
      projectId: share.projectId,
      ownerUid: share.ownerUid,
      mode: share.mode,
      ...(share.expiresAt !== undefined ? { expiresAt: share.expiresAt } : {}),
      createdAt: share.createdAt,
    });
    return share;
  }

  /**
   * Resolves a share token (public, unauthenticated read path). Expiry is
   * deliberately not enforced: the returned row carries expiresAt so callers can
   * distinguish expired from revoked/unknown links; null means unknown.
   */
  async get(token: string): Promise<ProjectShare | null> {
    const doc = await this.shares.findOne({ _id: token });
    return doc ? toShare(doc) : null;
  }

  /** Project share links, newest first (createdAt desc, token asc tie-break). */
  async list(ownerUid: string, projectId: string): Promise<ProjectShare[]> {
    const docs = await this.shares
      .find({ ownerUid, projectId }, { sort: { createdAt: -1, _id: 1 } })
      .toArray();
    return docs.map(toShare);
  }

  /** Revokes one share under its owner; false when the token is unknown/foreign. */
  async revoke(ownerUid: string, projectId: string, token: string): Promise<boolean> {
    const result = await this.shares.deleteOne({ _id: token, ownerUid, projectId });
    return result.deletedCount > 0;
  }
}
