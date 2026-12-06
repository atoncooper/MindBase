/**
 * In-process implementation of the systematic-review repositories
 * (contract: repository/research-screening.ts): saved searches, screening
 * criteria/decisions and quality appraisals.
 *
 * Layer: repository implementation — services/routes import the contract only;
 * bootstrap/container.ts instantiates this class as the test double and the
 * Mongo-unreachable fallback for MongoResearchScreeningStore, so the two must
 * keep identical observable semantics (ordering, cloning, upsert keys).
 *
 * Invariants:
 * - process-local and non-durable; state dies with the process;
 * - every read/write is uid-scoped; a row owned by another tenant behaves like a
 *   missing row (null/false), never like an error;
 * - reads and writes deep-copy (structuredClone), so callers never alias stored
 *   arrays/objects and a patch cannot be mutated into the store afterwards;
 * - upsert identity keys match the Mongo unique indexes:
 *   criteria = (uid, projectId); decision = (uid, projectId, literatureId,
 *   stage, reviewerUid); quality = (uid, projectId, literatureId, reviewerUid);
 * - upserts are full replacements of the caller-owned payload: an omitted
 *   optional field (criteria.reviewerUids, decision.reason, quality.overall /
 *   notes) is cleared, not preserved, so both backends round-trip the same row.
 */
import { randomUUID } from "node:crypto";
import type {
  QualityAppraisal,
  SavedSearch,
  SavedSearchInput,
  SavedSearchRepository,
  ScreeningCriteria,
  ScreeningDecision,
  ScreeningRepository,
  ScreeningStage,
} from "../research-screening.js";

/** Deep copy used on every read/write so stored state never aliases caller objects. */
function copy<T>(value: T): T {
  return structuredClone(value);
}

/**
 * Composite in-memory key for the one-row-per-project criteria map. uid and
 * projectId are server-generated and never contain NUL, so the fixed separator
 * cannot collide across tenants.
 */
function scopeKey(uid: string, projectId: string): string {
  return `${uid}\u0000${projectId}`;
}

/**
 * In-memory screening store. Plain Maps keyed by row id (criteria by scope);
 * list methods filter and re-sort, which keeps the implementation simple while
 * matching the indexed Mongo queries and their documented ordering.
 */
export class MemoryResearchScreeningStore implements SavedSearchRepository, ScreeningRepository {
  private readonly searches = new Map<string, SavedSearch>();
  private readonly criteria = new Map<string, ScreeningCriteria>();
  private readonly decisions = new Map<string, ScreeningDecision>();
  private readonly appraisals = new Map<string, QualityAppraisal>();

  // ---- saved searches ----------------------------------------------------

  /** Saved searches of one project, newest first (createdAt desc, id asc tie-break). */
  async list(uid: string, projectId: string): Promise<SavedSearch[]> {
    const out: SavedSearch[] = [];
    for (const search of this.searches.values()) {
      if (search.uid === uid && search.projectId === projectId) out.push(search);
    }
    return out
      .sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id))
      .map(copy);
  }

  /** Saved search by id, scoped by uid; null when missing or foreign. */
  async get(uid: string, id: string): Promise<SavedSearch | null> {
    const search = this.searches.get(id);
    return search && search.uid === uid ? copy(search) : null;
  }

  /**
   * Creates a saved search. sources defaults to [] and resultCount to 0 (never
   * run yet); the caller-owned arrays/maps are cloned on write.
   */
  async create(uid: string, input: SavedSearchInput): Promise<SavedSearch> {
    const at = Date.now();
    const search: SavedSearch = {
      id: randomUUID(),
      uid,
      projectId: input.projectId,
      name: input.name,
      query: input.query,
      sources: input.sources ? [...input.sources] : [],
      ...(input.filters !== undefined ? { filters: { ...input.filters } } : {}),
      resultCount: 0,
      createdAt: at,
      updatedAt: at,
    };
    this.searches.set(search.id, search);
    return copy(search);
  }

  /**
   * Patches the editable fields (name/query/sources/filters/last-run stats) and
   * bumps updatedAt monotonically; null for an unknown/foreign row.
   */
  async update(
    uid: string,
    id: string,
    patch: Partial<
      Pick<SavedSearch, "name" | "query" | "sources" | "filters" | "resultCount" | "lastRunAt">
    >,
  ): Promise<SavedSearch | null> {
    const search = this.searches.get(id);
    if (!search || search.uid !== uid) return null;
    const next = copy(search);
    if (patch.name !== undefined) next.name = patch.name;
    if (patch.query !== undefined) next.query = patch.query;
    if (patch.sources !== undefined) next.sources = [...patch.sources];
    if (patch.filters !== undefined) next.filters = { ...patch.filters };
    if (patch.resultCount !== undefined) next.resultCount = patch.resultCount;
    if (patch.lastRunAt !== undefined) next.lastRunAt = patch.lastRunAt;
    next.updatedAt = Math.max(Date.now(), search.updatedAt + 1);
    this.searches.set(id, next);
    return copy(next);
  }

  /** Deletes one saved search under uid; false when nothing matched. */
  async remove(uid: string, id: string): Promise<boolean> {
    const search = this.searches.get(id);
    if (!search || search.uid !== uid) return false;
    this.searches.delete(id);
    return true;
  }

  // ---- screening criteria ------------------------------------------------

  /** The project's single criteria row, or null when nothing was configured yet. */
  async getCriteria(uid: string, projectId: string): Promise<ScreeningCriteria | null> {
    const row = this.criteria.get(scopeKey(uid, projectId));
    return row ? copy(row) : null;
  }

  /**
   * Creates or replaces the project's criteria row (one per uid+projectId). The
   * whole payload is replaced: an omitted reviewerUids clears the reviewer list.
   */
  async upsertCriteria(
    uid: string,
    projectId: string,
    input: Omit<ScreeningCriteria, "uid" | "projectId" | "updatedAt">,
  ): Promise<ScreeningCriteria> {
    const row: ScreeningCriteria = {
      projectId,
      uid,
      include: [...input.include],
      exclude: [...input.exclude],
      ...(input.reviewerUids !== undefined ? { reviewerUids: [...input.reviewerUids] } : {}),
      updatedAt: Date.now(),
    };
    this.criteria.set(scopeKey(uid, projectId), row);
    return copy(row);
  }

  // ---- screening decisions -----------------------------------------------

  /**
   * Decisions of one project (optionally narrowed to one literature entry), in
   * chronological order (createdAt asc, id asc tie-break).
   */
  async listDecisions(
    uid: string,
    projectId: string,
    literatureId?: string,
  ): Promise<ScreeningDecision[]> {
    const out: ScreeningDecision[] = [];
    for (const decision of this.decisions.values()) {
      if (decision.uid !== uid || decision.projectId !== projectId) continue;
      if (literatureId !== undefined && decision.literatureId !== literatureId) continue;
      out.push(decision);
    }
    return out.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id)).map(copy);
  }

  /**
   * Upserts one reviewer's decision for (literature, stage). The identity key is
   * (uid, projectId, literatureId, stage, reviewerUid): a re-submitted decision
   * keeps the original id/createdAt and replaces decision/reason. An omitted
   * reason is stored as cleared, matching the Mongo full-replacement update.
   */
  async upsertDecision(
    uid: string,
    input: Omit<ScreeningDecision, "uid" | "id" | "createdAt">,
  ): Promise<ScreeningDecision> {
    for (const existing of this.decisions.values()) {
      if (
        existing.uid === uid &&
        existing.projectId === input.projectId &&
        existing.literatureId === input.literatureId &&
        existing.stage === input.stage &&
        existing.reviewerUid === input.reviewerUid
      ) {
        const next: ScreeningDecision = {
          ...copy(existing),
          decision: input.decision,
          ...(input.reason !== undefined ? { reason: input.reason } : {}),
        };
        if (input.reason === undefined) delete next.reason;
        this.decisions.set(next.id, next);
        return copy(next);
      }
    }
    const decision: ScreeningDecision = {
      id: randomUUID(),
      uid,
      projectId: input.projectId,
      literatureId: input.literatureId,
      stage: input.stage,
      decision: input.decision,
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
      reviewerUid: input.reviewerUid,
      createdAt: Date.now(),
    };
    this.decisions.set(decision.id, decision);
    return copy(decision);
  }

  /** Removes one reviewer's decision; false when it did not exist. */
  async removeDecision(
    uid: string,
    projectId: string,
    literatureId: string,
    stage: ScreeningStage,
    reviewerUid: string,
  ): Promise<boolean> {
    for (const decision of this.decisions.values()) {
      if (
        decision.uid === uid &&
        decision.projectId === projectId &&
        decision.literatureId === literatureId &&
        decision.stage === stage &&
        decision.reviewerUid === reviewerUid
      ) {
        this.decisions.delete(decision.id);
        return true;
      }
    }
    return false;
  }

  // ---- quality appraisal -------------------------------------------------

  /**
   * Upserts one reviewer's quality appraisal of a literature entry. The identity
   * key is (uid, projectId, literatureId, reviewerUid); a re-submitted appraisal
   * keeps its id and replaces dimensions/overall/notes, refreshing updatedAt.
   */
  async upsertQuality(
    uid: string,
    input: Omit<QualityAppraisal, "uid" | "id" | "updatedAt">,
  ): Promise<QualityAppraisal> {
    for (const existing of this.appraisals.values()) {
      if (
        existing.uid === uid &&
        existing.projectId === input.projectId &&
        existing.literatureId === input.literatureId &&
        existing.reviewerUid === input.reviewerUid
      ) {
        const next: QualityAppraisal = {
          ...copy(existing),
          dimensions: { ...input.dimensions },
          ...(input.overall !== undefined ? { overall: input.overall } : {}),
          ...(input.notes !== undefined ? { notes: input.notes } : {}),
          updatedAt: Math.max(Date.now(), existing.updatedAt + 1),
        };
        if (input.overall === undefined) delete next.overall;
        if (input.notes === undefined) delete next.notes;
        this.appraisals.set(next.id, next);
        return copy(next);
      }
    }
    const appraisal: QualityAppraisal = {
      id: randomUUID(),
      uid,
      projectId: input.projectId,
      literatureId: input.literatureId,
      dimensions: { ...input.dimensions },
      ...(input.overall !== undefined ? { overall: input.overall } : {}),
      ...(input.notes !== undefined ? { notes: input.notes } : {}),
      reviewerUid: input.reviewerUid,
      updatedAt: Date.now(),
    };
    this.appraisals.set(appraisal.id, appraisal);
    return copy(appraisal);
  }

  /** Project appraisals grouped by literature entry (literatureId asc, reviewerUid asc). */
  async listQuality(uid: string, projectId: string): Promise<QualityAppraisal[]> {
    const out: QualityAppraisal[] = [];
    for (const appraisal of this.appraisals.values()) {
      if (appraisal.uid === uid && appraisal.projectId === projectId) out.push(appraisal);
    }
    return out
      .sort(
        (a, b) => a.literatureId.localeCompare(b.literatureId) || a.reviewerUid.localeCompare(b.reviewerUid),
      )
      .map(copy);
  }
}

