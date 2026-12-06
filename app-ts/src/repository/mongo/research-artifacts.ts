/**
 * MongoDB adapter for the research figure/table repository (durable counterpart
 * of repository/memory/research-artifacts.ts, contract:
 * repository/research-artifacts.ts).
 *
 * Storage: the app-ts-owned database (mind_base_ts),
 * collection research_figures; _id mirrors the entity id.
 *
 * Lifecycle: construct only through connect(conn), which binds the injected
 * MongoConnection and creates the compound indexes idempotently (best-effort). The
 * composition root owns connect/close via infra.connectMongo; this adapter never
 * reads connection config and must not be used after the connection is closed.
 *
 * Tenancy: every filter carries uid - a figure id owned by another tenant matches
 * nothing and resolves to null/false, exactly like a missing id.
 *
 * Ordering: list() fetches the project rows through the uid-prefixed index and
 * sorts in memory by the effective export order (explicit order hint ascending,
 * creation order when absent), because Mongo cannot express the
 * order ?? createdAt fallback in a single indexed sort. A project holds a small
 * number of figures, so the in-memory sort is bounded.
 */
import { type Collection, type Document as MongoDoc } from "mongodb";
import { randomUUID } from "node:crypto";
import { createLogger } from "../../logger.js";
import type { MongoConnection } from "../../infra/mongo.js";
import type {
  ResearchFigure,
  ResearchFigureInput,
  ResearchFigurePatch,
  ResearchFigureRepository,
} from "../research-artifacts.js";

const log = createLogger("MONGO");

/** Collection of the app-ts-owned mind_base_ts database. */
const FIGURES = "research_figures";

/** Stored figure shape: entity fields plus _id (mirrors ResearchFigure.id) and the root uid used by every filter. */
interface FigureDoc extends MongoDoc {
  _id: string;
  uid: string;
  projectId: string;
  documentId?: string;
  kind: ResearchFigure["kind"];
  key: string;
  title: string;
  caption?: string;
  label?: string;
  source?: ResearchFigure["source"];
  order?: number;
  createdAt: number;
  updatedAt: number;
}

/** Maps an entity to its stored form; optional fields are emitted only when present so documents do not accumulate nulls. */
function toFigureDoc(figure: ResearchFigure): FigureDoc {
  return {
    _id: figure.id,
    uid: figure.uid,
    projectId: figure.projectId,
    ...(figure.documentId !== undefined ? { documentId: figure.documentId } : {}),
    kind: figure.kind,
    key: figure.key,
    title: figure.title,
    ...(figure.caption !== undefined ? { caption: figure.caption } : {}),
    ...(figure.label !== undefined ? { label: figure.label } : {}),
    ...(figure.source !== undefined ? { source: figure.source } : {}),
    ...(figure.order !== undefined ? { order: figure.order } : {}),
    createdAt: figure.createdAt,
    updatedAt: figure.updatedAt,
  };
}

/** Maps a stored figure document back to the entity (drops _id noise). */
function toFigure(doc: FigureDoc): ResearchFigure {
  return {
    id: doc._id,
    uid: doc.uid,
    projectId: doc.projectId,
    ...(doc.documentId !== undefined ? { documentId: doc.documentId } : {}),
    kind: doc.kind,
    key: doc.key,
    title: doc.title,
    ...(doc.caption !== undefined ? { caption: doc.caption } : {}),
    ...(doc.label !== undefined ? { label: doc.label } : {}),
    ...(doc.source !== undefined ? { source: doc.source } : {}),
    ...(doc.order !== undefined ? { order: doc.order } : {}),
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

/**
 * Effective sort key of a figure: an explicit order hint wins, otherwise the
 * creation timestamp acts as the order. Kept in sync with the memory store so
 * both backends return the same order.
 */
function effectiveOrder(figure: ResearchFigure): number {
  return figure.order ?? figure.createdAt;
}

/** Canonical figure order: effective order ascending, then createdAt/id as tie-breaks. */
function compareFigures(a: ResearchFigure, b: ResearchFigure): number {
  return effectiveOrder(a) - effectiveOrder(b) || a.createdAt - b.createdAt || a.id.localeCompare(b.id);
}

/**
 * MongoDB implementation of ResearchFigureRepository. Same contract semantics as
 * MemoryResearchArtifactsStore: uid-scoped reads/writes, monotonic update stamps,
 * effective-order listing and documentId:null detachment.
 */
export class MongoResearchArtifactsStore implements ResearchFigureRepository {
  private constructor(private readonly figures: Collection<FigureDoc>) {}

  /**
   * Binds the injected Mongo connection and creates the compound indexes the
   * queries rely on. Index DDL is best-effort: the connection itself is already
   * verified, and a failure here must NOT drop the durable data path (queries
   * stay correct, just slower), so log loudly and keep Mongo.
   */
  static async connect(conn: MongoConnection): Promise<MongoResearchArtifactsStore> {
    const figures = conn.db.collection<FigureDoc>(FIGURES);
    try {
      await Promise.all([
        // list(uid, projectId): project figures in creation order (the index prefix
        // also serves the documentId variant below).
        figures.createIndex({ uid: 1, projectId: 1, createdAt: 1 }),
        // list(uid, projectId, documentId): figures of one manuscript document.
        figures.createIndex({ uid: 1, projectId: 1, documentId: 1 }),
      ]);
    } catch (err) {
      log.error(
        `[MONGO] research artifacts index creation failed (queries stay correct but may be slower): ${
          err instanceof Error ? err.message : err
        }`,
      );
    }
    return new MongoResearchArtifactsStore(figures);
  }

  /** Figures of one project (optionally one document), sorted by the effective export order. */
  async list(uid: string, projectId: string, documentId?: string): Promise<ResearchFigure[]> {
    const filter: Record<string, unknown> = { uid, projectId };
    if (documentId !== undefined) filter.documentId = documentId;
    const docs = await this.figures.find(filter).toArray();
    return docs.map(toFigure).sort(compareFigures);
  }

  /** Figure by id, scoped by uid; null when missing or foreign. */
  async get(uid: string, id: string): Promise<ResearchFigure | null> {
    const doc = await this.figures.findOne({ _id: id, uid });
    return doc ? toFigure(doc) : null;
  }

  /** Creates a figure and inserts it; the freshly built entity is returned (no re-read needed). */
  async create(uid: string, input: ResearchFigureInput): Promise<ResearchFigure> {
    const at = Date.now();
    const figure: ResearchFigure = {
      id: randomUUID(),
      uid,
      projectId: input.projectId,
      ...(input.documentId !== undefined ? { documentId: input.documentId } : {}),
      kind: input.kind,
      key: input.key,
      title: input.title,
      ...(input.caption !== undefined ? { caption: input.caption } : {}),
      ...(input.source !== undefined ? { source: structuredClone(input.source) } : {}),
      ...(input.order !== undefined ? { order: input.order } : {}),
      createdAt: at,
      updatedAt: at,
    };
    await this.figures.insertOne(toFigureDoc(figure));
    return figure;
  }

  /**
   * One atomic findOneAndUpdate: each defined patch field becomes a $set, and
   * documentId:null becomes a $unset (detach from the document). The uid filter
   * keeps foreign rows untouchable; null = unknown/foreign figure.
   */
  async update(uid: string, id: string, patch: ResearchFigurePatch): Promise<ResearchFigure | null> {
    const set: Record<string, unknown> = { updatedAt: Date.now() };
    const unset: Record<string, ""> = {};
    if (patch.title !== undefined) set.title = patch.title;
    if (patch.caption !== undefined) set.caption = patch.caption;
    if (patch.label !== undefined) set.label = patch.label;
    if (patch.source !== undefined) set.source = structuredClone(patch.source);
    if (patch.order !== undefined) set.order = patch.order;
    if (patch.documentId === null) unset.documentId = "";
    else if (patch.documentId !== undefined) set.documentId = patch.documentId;
    const doc = await this.figures.findOneAndUpdate(
      { _id: id, uid },
      { $set: set, ...(Object.keys(unset).length > 0 ? { $unset: unset } : {}) },
      { returnDocument: "after" },
    );
    return doc ? toFigure(doc) : null;
  }

  /** Deletes one figure by id under uid; false when nothing matched (idempotent). */
  async remove(uid: string, id: string): Promise<boolean> {
    const result = await this.figures.deleteOne({ _id: id, uid });
    return result.deletedCount > 0;
  }
}
