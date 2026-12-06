/**
 * In-process implementation of the research figure/table repository
 * (contract: repository/research-artifacts.ts).
 *
 * Layer: repository implementation — services/routes import the contract only;
 * bootstrap/container.ts instantiates this class as the test double and the
 * Mongo-unreachable fallback for MongoResearchArtifactsStore, so the two must
 * keep identical observable semantics (ordering, cloning, uid scoping).
 *
 * Invariants:
 * - process-local and non-durable: state dies with the process;
 * - every lookup is uid-scoped — a figure id owned by another tenant resolves to
 *   null/false exactly like a missing id, never to the row;
 * - reads and writes deep-copy (structuredClone), so callers never alias stored
 *   state and an update patch cannot be mutated into the store afterwards;
 * - list() returns the effective export order: the explicit order hint
 *   ascending, creation order when it is absent, createdAt/id as tie-breaks, so
 *   same-millisecond writes stay deterministic;
 * - figure keys are stored verbatim (no rewrite, no uniqueness enforcement):
 *   key uniqueness inside a project is a caller concern.
 */
import { randomUUID } from "node:crypto";
import type {
  ResearchFigure,
  ResearchFigureInput,
  ResearchFigurePatch,
  ResearchFigureRepository,
} from "../research-artifacts.js";

/** Deep copy used on every read/write so stored state never aliases caller objects. */
function copy<T>(value: T): T {
  return structuredClone(value);
}

/**
 * Effective sort key of a figure: an explicit order hint wins, otherwise the
 * creation timestamp acts as the order so project-level lists keep insertion
 * order without the caller having to assign order values.
 */
function effectiveOrder(figure: ResearchFigure): number {
  return figure.order ?? figure.createdAt;
}

/**
 * Canonical figure order: effective order ascending, then createdAt and id so
 * equal order hints (or same-millisecond creates) still sort deterministically.
 */
function compareFigures(a: ResearchFigure, b: ResearchFigure): number {
  return effectiveOrder(a) - effectiveOrder(b) || a.createdAt - b.createdAt || a.id.localeCompare(b.id);
}

/**
 * In-memory figure store. One Map keyed by figure id; lists filter by
 * (uid, projectId[, documentId]) and re-sort, which keeps the implementation a
 * plain Map while matching the indexed Mongo queries.
 */
export class MemoryResearchArtifactsStore implements ResearchFigureRepository {
  private readonly figures = new Map<string, ResearchFigure>();

  /**
   * Figures of one project, optionally narrowed to one document. Returns a fresh
   * array of deep copies ordered by the effective export order.
   */
  async list(uid: string, projectId: string, documentId?: string): Promise<ResearchFigure[]> {
    const out: ResearchFigure[] = [];
    for (const figure of this.figures.values()) {
      if (figure.uid !== uid || figure.projectId !== projectId) continue;
      if (documentId !== undefined && figure.documentId !== documentId) continue;
      out.push(figure);
    }
    return out.sort(compareFigures).map(copy);
  }

  /** Figure by id, scoped by uid; null when missing or owned by another tenant. */
  async get(uid: string, id: string): Promise<ResearchFigure | null> {
    const figure = this.figures.get(id);
    return figure && figure.uid === uid ? copy(figure) : null;
  }

  /**
   * Creates a figure for uid. Timestamps are stamped here; optional fields are
   * omitted (not set to undefined) so the object graph matches what the Mongo
   * adapter round-trips.
   */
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
      ...(input.source !== undefined ? { source: copy(input.source) } : {}),
      ...(input.order !== undefined ? { order: input.order } : {}),
      createdAt: at,
      updatedAt: at,
    };
    this.figures.set(figure.id, figure);
    return copy(figure);
  }

  /**
   * Applies a partial update and returns the stored result, or null for an
   * unknown/foreign figure. documentId: null detaches the figure from its
   * document (project-level figure); undefined leaves it untouched. updatedAt is
   * monotonic so a same-millisecond update is still observable.
   */
  async update(uid: string, id: string, patch: ResearchFigurePatch): Promise<ResearchFigure | null> {
    const figure = this.figures.get(id);
    if (!figure || figure.uid !== uid) return null;
    const next = copy(figure);
    if (patch.title !== undefined) next.title = patch.title;
    if (patch.caption !== undefined) next.caption = patch.caption;
    if (patch.label !== undefined) next.label = patch.label;
    if (patch.source !== undefined) next.source = copy(patch.source);
    if (patch.order !== undefined) next.order = patch.order;
    if (patch.documentId === null) delete next.documentId;
    else if (patch.documentId !== undefined) next.documentId = patch.documentId;
    next.updatedAt = Math.max(Date.now(), figure.updatedAt + 1);
    this.figures.set(id, next);
    return copy(next);
  }

  /** Deletes one figure by id under uid; false when nothing matched (idempotent). */
  async remove(uid: string, id: string): Promise<boolean> {
    const figure = this.figures.get(id);
    if (!figure || figure.uid !== uid) return false;
    this.figures.delete(id);
    return true;
  }
}
