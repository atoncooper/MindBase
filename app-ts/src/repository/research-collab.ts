/** Research project collaboration: members/roles, section comments, read-only share links. */
export const PROJECT_ROLES = ["owner", "editor", "reviewer", "viewer"] as const;
export type ProjectRole = (typeof PROJECT_ROLES)[number];

export interface ProjectMember {
  id: string;
  projectId: string;
  /** project owner uid (tenancy key for every read/write) */
  ownerUid: string;
  /** member uid; may equal ownerUid for the implicit owner row */
  memberUid: string;
  email?: string;
  role: ProjectRole;
  createdAt: number;
}

export interface ProjectMemberInput {
  projectId: string;
  ownerUid: string;
  memberUid: string;
  email?: string;
  role: Exclude<ProjectRole, "owner">;
}

export interface ProjectComment {
  id: string;
  projectId: string;
  ownerUid: string;
  documentId?: string;
  sectionKey?: string;
  /** selected text anchor (quote) */
  anchor?: string;
  body: string;
  authorUid: string;
  resolved: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface ProjectCommentInput {
  projectId: string;
  documentId?: string;
  sectionKey?: string;
  anchor?: string;
  body: string;
  authorUid: string;
}

export interface ProjectShare {
  token: string;
  projectId: string;
  ownerUid: string;
  mode: "read";
  expiresAt?: number;
  createdAt: number;
}

export interface ProjectMemberRepository {
  list(ownerUid: string, projectId: string): Promise<ProjectMember[]>;
  add(ownerUid: string, input: ProjectMemberInput): Promise<ProjectMember>;
  remove(ownerUid: string, projectId: string, memberUid: string): Promise<boolean>;
  /** member role lookup for authorization (owner included). */
  roleOf(ownerUid: string, projectId: string, uid: string): Promise<ProjectRole | null>;
  /**
   * Reverse membership lookup used by the collaboration routes (plan/1.0.25 P2
   * item 14): resolve the project OWNER uid from the member side so an invited
   * editor/reviewer/viewer can be authorized even though every other repository
   * method is owner-scoped.
   *
   * - a member row of the project returns its ownerUid;
   * - the owner itself resolves to itself (the caller already holds the project,
   *   but returning uid keeps this method total for "who owns this project?");
   * - null means "not the owner and not a member" (the service maps it to 404,
   *   exactly like a foreign project).
   *
   * Unlike the owner-scoped methods above this lookup is intentionally not
   * scoped by owner: its whole purpose is to find the owner. Project ids are
   * server-generated unique ids, so no cross-tenant row can be reached.
   */
  resolveOwner(uid: string, projectId: string): Promise<string | null>;
}

export interface ProjectCommentRepository {
  list(ownerUid: string, projectId: string, documentId?: string): Promise<ProjectComment[]>;
  add(ownerUid: string, input: ProjectCommentInput): Promise<ProjectComment>;
  resolve(ownerUid: string, projectId: string, commentId: string, resolved: boolean): Promise<ProjectComment | null>;
  remove(ownerUid: string, projectId: string, commentId: string): Promise<boolean>;
}

export interface ProjectShareRepository {
  create(ownerUid: string, projectId: string, ttlHours?: number): Promise<ProjectShare>;
  get(token: string): Promise<ProjectShare | null>;
  list(ownerUid: string, projectId: string): Promise<ProjectShare[]>;
  revoke(ownerUid: string, projectId: string, token: string): Promise<boolean>;
}
