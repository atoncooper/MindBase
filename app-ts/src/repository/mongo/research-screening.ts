/**
 * MongoDB adapter for the systematic-review repositories (durable counterpart of
 * repository/memory/research-screening.ts, contract:
 * repository/research-screening.ts): saved searches, screening criteria/decisions
 * and quality appraisals.
 *
 * Storage: the app-ts-owned database (mind_base_ts).
 * Collections are research_saved_searches / research_screening_criteria /
 * research_screening_decisions / research_quality_appraisals; _id mirrors the
 * entity id (criteria rows use an internal generated id and are keyed by
 * (uid, projectId)).
 *
 * Lifecycle: construct only through connect(conn), which binds the injected
 * MongoConnection and creates the compound indexes idempotently (best-effort). The
 * composition root owns connect/close via infra.connectMongo; this adapter never
 * reads connection config and must not be used after the connection is closed.
 *
 * Tenancy: every filter carries uid - a row owned by another tenant matches
 * nothing and resolves to null/false, exactly like a missing row.
 *
 * Upsert identity keys mirror the unique indexes exactly (see connect()):
 * criteria = (uid, projectId); decision = (uid, projectId, literatureId, stage,
 * reviewerUid); quality = (uid, projectId, literatureId, reviewerUid). Upserts
 * replace the caller-owned payload, so an omitted optional field is unset on an
 * existing row instead of keeping a stale value (same as the memory store).
 */
import { type Collection, type Document as MongoDoc } from "mongodb";
import { randomUUID } from "node:crypto";
import { createLogger } from "../../logger.js";
import type { MongoConnection } from "../../infra/mongo.js";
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

const log = createLogger("MONGO");

/** Collections of the app-ts-owned mind_base_ts database. */
const SAVED_SEARCHES = "research_saved_searches";
const CRITERIA = "research_screening_criteria";
const DECISIONS = "research_screening_decisions";
const QUALITY = "research_quality_appraisals";

// ---------------------------------------------------------------------------
// Documents as stored in Mongo (_id mirrors the entity id)
// ---------------------------------------------------------------------------

interface SavedSearchDoc extends MongoDoc {
  _id: string;
  uid: string;
  projectId: string;
  name: string;
  query: string;
  sources: string[];
  filters?: Record<string, string>;
  resultCount: number;
  lastRunAt?: number;
  createdAt: number;
  updatedAt: number;
}

interface CriteriaDoc extends MongoDoc {
  /** Internal row id (criteria has no entity id); the row is keyed by uid+projectId. */
  _id: string;
  uid: string;
  projectId: string;
  include: string[];
  exclude: string[];
  reviewerUids?: string[];
  updatedAt: number;
}

interface DecisionDoc extends MongoDoc {
  _id: string;
  uid: string;
  projectId: string;
  literatureId: string;
  stage: ScreeningStage;
  decision: ScreeningDecision["decision"];
  reason?: string;
  reviewerUid: string;
  createdAt: number;
}

interface QualityDoc extends MongoDoc {
  _id: string;
  uid: string;
  projectId: string;
  literatureId: string;
  dimensions: Record<string, number>;
  overall?: number;
  notes?: string;
  reviewerUid: string;
  updatedAt: number;
}

// ---------------------------------------------------------------------------
// Entity <-> document mapping
// ---------------------------------------------------------------------------

/** Maps a saved search to its stored form; optional fields are emitted only when present. */
function toSavedSearchDoc(search: SavedSearch): SavedSearchDoc {
  return {
    _id: search.id,
    uid: search.uid,
    projectId: search.projectId,
    name: search.name,
    query: search.query,
    sources: search.sources,
    ...(search.filters !== undefined ? { filters: search.filters } : {}),
    resultCount: search.resultCount,
    ...(search.lastRunAt !== undefined ? { lastRunAt: search.lastRunAt } : {}),
    createdAt: search.createdAt,
    updatedAt: search.updatedAt,
  };
}

/** Maps a stored saved search back to the entity, defaulting sources for legacy rows. */
function toSavedSearch(doc: SavedSearchDoc): SavedSearch {
  return {
    id: doc._id,
    uid: doc.uid,
    projectId: doc.projectId,
    name: doc.name,
    query: doc.query,
    sources: doc.sources ?? [],
    ...(doc.filters !== undefined ? { filters: doc.filters } : {}),
    resultCount: doc.resultCount,
    ...(doc.lastRunAt !== undefined ? { lastRunAt: doc.lastRunAt } : {}),
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

/** Maps a stored criteria row to the entity. */
function toCriteria(doc: CriteriaDoc): ScreeningCriteria {
  return {
    projectId: doc.projectId,
    uid: doc.uid,
    include: doc.include ?? [],
    exclude: doc.exclude ?? [],
    ...(doc.reviewerUids !== undefined ? { reviewerUids: doc.reviewerUids } : {}),
    updatedAt: doc.updatedAt,
  };
}

/** Maps a stored decision row to the entity. */
function toDecision(doc: DecisionDoc): ScreeningDecision {
  return {
    id: doc._id,
    uid: doc.uid,
    projectId: doc.projectId,
    literatureId: doc.literatureId,
    stage: doc.stage,
    decision: doc.decision,
    ...(doc.reason !== undefined ? { reason: doc.reason } : {}),
    reviewerUid: doc.reviewerUid,
    createdAt: doc.createdAt,
  };
}

/** Maps a stored quality appraisal row to the entity, defaulting dimensions to {}. */
function toQuality(doc: QualityDoc): QualityAppraisal {
  return {
    id: doc._id,
    uid: doc.uid,
    projectId: doc.projectId,
    literatureId: doc.literatureId,
    dimensions: doc.dimensions ?? {},
    ...(doc.overall !== undefined ? { overall: doc.overall } : {}),
    ...(doc.notes !== undefined ? { notes: doc.notes } : {}),
    reviewerUid: doc.reviewerUid,
    updatedAt: doc.updatedAt,
  };
}

/**
 * MongoDB implementation of SavedSearchRepository and ScreeningRepository. Same
 * contract semantics as MemoryResearchScreeningStore: uid-scoped reads/writes,
 * full-replacement upserts, deterministic list ordering.
 */
export class MongoResearchScreeningStore implements SavedSearchRepository, ScreeningRepository {
  private constructor(
    private readonly searches: Collection<SavedSearchDoc>,
    private readonly criteria: Collection<CriteriaDoc>,
    private readonly decisions: Collection<DecisionDoc>,
    private readonly quality: Collection<QualityDoc>,
  ) {}

  /**
   * Binds the injected Mongo connection and creates the screening indexes.
   * Index DDL is best-effort: the connection is already verified and the queries
   * stay correct (just slower) without indexes.
   */
  static async connect(conn: MongoConnection): Promise<MongoResearchScreeningStore> {
    const db = conn.db;
    const searches = db.collection<SavedSearchDoc>(SAVED_SEARCHES);
    const criteria = db.collection<CriteriaDoc>(CRITERIA);
    const decisions = db.collection<DecisionDoc>(DECISIONS);
    const quality = db.collection<QualityDoc>(QUALITY);
    try {
      await Promise.all([
        // list(uid, projectId): saved searches, newest first.
        searches.createIndex({ uid: 1, projectId: 1, createdAt: -1 }),
        // One criteria row per project (upsert identity).
        criteria.createIndex({ uid: 1, projectId: 1 }, { unique: true }),
        // One decision per reviewer per literature per stage (upsert identity); its
        // prefix also serves listDecisions(uid, projectId[, literatureId]).
        decisions.createIndex(
          { uid: 1, projectId: 1, literatureId: 1, stage: 1, reviewerUid: 1 },
          { unique: true },
        ),
        // One quality appraisal per reviewer per literature (upsert identity); its
        // prefix also serves listQuality(uid, projectId).
        quality.createIndex(
          { uid: 1, projectId: 1, literatureId: 1, reviewerUid: 1 },
          { unique: true },
        ),
      ]);
    } catch (err) {
      log.error(
        `[MONGO] research screening index creation failed (queries stay correct but may be slower): ${
          err instanceof Error ? err.message : err
        }`,
      );
    }
    return new MongoResearchScreeningStore(searches, criteria, decisions, quality);
  }

  // ---- saved searches ----------------------------------------------------

  /** Saved searches of one project, newest first (createdAt desc, _id asc tie-break). */
  async list(uid: string, projectId: string): Promise<SavedSearch[]> {
    const docs = await this.searches
      .find({ uid, projectId }, { sort: { createdAt: -1, _id: 1 } })
      .toArray();
    return docs.map(toSavedSearch);
  }

  /** Saved search by id, scoped by uid; null when missing or foreign. */
  async get(uid: string, id: string): Promise<SavedSearch | null> {
    const doc = await this.searches.findOne({ _id: id, uid });
    return doc ? toSavedSearch(doc) : null;
  }

  /** Creates a saved search; sources defaults to [] and resultCount to 0 (never run yet). */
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
    await this.searches.insertOne(toSavedSearchDoc(search));
    return search;
  }

  /**
   * Patches the editable fields (name/query/sources/filters/last-run stats) and
   * bumps updatedAt; null for an unknown/foreign row.
   */
  async update(
    uid: string,
    id: string,
    patch: Partial<
      Pick<SavedSearch, "name" | "query" | "sources" | "filters" | "resultCount" | "lastRunAt">
    >,
  ): Promise<SavedSearch | null> {
    const set: Record<string, unknown> = { updatedAt: Date.now() };
    if (patch.name !== undefined) set.name = patch.name;
    if (patch.query !== undefined) set.query = patch.query;
    if (patch.sources !== undefined) set.sources = [...patch.sources];
    if (patch.filters !== undefined) set.filters = { ...patch.filters };
    if (patch.resultCount !== undefined) set.resultCount = patch.resultCount;
    if (patch.lastRunAt !== undefined) set.lastRunAt = patch.lastRunAt;
    const doc = await this.searches.findOneAndUpdate(
      { _id: id, uid },
      { $set: set },
      { returnDocument: "after" },
    );
    return doc ? toSavedSearch(doc) : null;
  }

  /** Deletes one saved search under uid; false when nothing matched. */
  async remove(uid: string, id: string): Promise<boolean> {
    const result = await this.searches.deleteOne({ _id: id, uid });
    return result.deletedCount > 0;
  }

  // ---- screening criteria ------------------------------------------------

  /** The project's single criteria row, or null when nothing was configured yet. */
  async getCriteria(uid: string, projectId: string): Promise<ScreeningCriteria | null> {
    const doc = await this.criteria.findOne({ uid, projectId });
    return doc ? toCriteria(doc) : null;
  }

  /**
   * Creates or replaces the project's criteria row (unique per uid+projectId). The
   * whole payload is replaced, so an omitted reviewerUids unsets the reviewer list.
   */
  async upsertCriteria(
    uid: string,
    projectId: string,
    input: Omit<ScreeningCriteria, "uid" | "projectId" | "updatedAt">,
  ): Promise<ScreeningCriteria> {
    const set: Record<string, unknown> = {
      include: [...input.include],
      exclude: [...input.exclude],
      updatedAt: Date.now(),
    };
    const unset: Record<string, ""> = {};
    if (input.reviewerUids !== undefined) set.reviewerUids = [...input.reviewerUids];
    else unset.reviewerUids = "";
    const doc = await this.criteria.findOneAndUpdate(
      { uid, projectId },
      {
        $set: set,
        ...(Object.keys(unset).length > 0 ? { $unset: unset } : {}),
        $setOnInsert: { _id: randomUUID() },
      },
      { upsert: true, returnDocument: "after" },
    );
    // The upsert always yields a row; the non-null assertion is guarded by the branch above.
    return toCriteria(doc as CriteriaDoc);
  }

  // ---- screening decisions -----------------------------------------------

  /**
   * Decisions of one project (optionally narrowed to one literature entry), in
   * chronological order (createdAt asc, _id asc tie-break).
   */
  async listDecisions(uid: string, projectId: string, literatureId?: string): Promise<ScreeningDecision[]> {
    const filter: Record<string, unknown> = { uid, projectId };
    if (literatureId !== undefined) filter.literatureId = literatureId;
    const docs = await this.decisions
      .find(filter, { sort: { createdAt: 1, _id: 1 } })
      .toArray();
    return docs.map(toDecision);
  }

  /**
   * Upserts one reviewer's decision for (literature, stage). The filter carries the
   * identity key, so an existing row keeps its _id/createdAt and only
   * decision/reason change; a missing reason is unset. Equality fields of the
   * filter are copied into the inserted document by MongoDB on upsert.
   */
  async upsertDecision(
    uid: string,
    input: Omit<ScreeningDecision, "uid" | "id" | "createdAt">,
  ): Promise<ScreeningDecision> {
    const set: Record<string, unknown> = { decision: input.decision };
    if (input.reason !== undefined) set.reason = input.reason;
    const doc = await this.decisions.findOneAndUpdate(
      {
        uid,
        projectId: input.projectId,
        literatureId: input.literatureId,
        stage: input.stage,
        reviewerUid: input.reviewerUid,
      },
      {
        $set: set,
        ...(input.reason === undefined ? { $unset: { reason: "" as const } } : {}),
        $setOnInsert: { _id: randomUUID(), createdAt: Date.now() },
      },
      { upsert: true, returnDocument: "after" },
    );
    return toDecision(doc as DecisionDoc);
  }

  /** Removes one reviewer's decision; false when it did not exist. */
  async removeDecision(
    uid: string,
    projectId: string,
    literatureId: string,
    stage: ScreeningStage,
    reviewerUid: string,
  ): Promise<boolean> {
    const result = await this.decisions.deleteOne({ uid, projectId, literatureId, stage, reviewerUid });
    return result.deletedCount > 0;
  }

  // ---- quality appraisal -------------------------------------------------

  /**
   * Upserts one reviewer's quality appraisal of a literature entry. The identity
   * key (uid, projectId, literatureId, reviewerUid) keeps the row id and replaces
   * dimensions/overall/notes, refreshing updatedAt; omitted optional fields unset.
   */
  async upsertQuality(
    uid: string,
    input: Omit<QualityAppraisal, "uid" | "id" | "updatedAt">,
  ): Promise<QualityAppraisal> {
    const set: Record<string, unknown> = {
      dimensions: { ...input.dimensions },
      updatedAt: Date.now(),
    };
    if (input.overall !== undefined) set.overall = input.overall;
    if (input.notes !== undefined) set.notes = input.notes;
    const unset: Record<string, ""> = {};
    if (input.overall === undefined) unset.overall = "";
    if (input.notes === undefined) unset.notes = "";
    const doc = await this.quality.findOneAndUpdate(
      {
        uid,
        projectId: input.projectId,
        literatureId: input.literatureId,
        reviewerUid: input.reviewerUid,
      },
      {
        $set: set,
        ...(Object.keys(unset).length > 0 ? { $unset: unset } : {}),
        $setOnInsert: { _id: randomUUID() },
      },
      { upsert: true, returnDocument: "after" },
    );
    return toQuality(doc as QualityDoc);
  }

  /** Project appraisals grouped by literature entry (literatureId asc, reviewerUid asc). */
  async listQuality(uid: string, projectId: string): Promise<QualityAppraisal[]> {
    const docs = await this.quality
      .find({ uid, projectId }, { sort: { literatureId: 1, reviewerUid: 1, _id: 1 } })
      .toArray();
    return docs.map(toQuality);
  }
}
