/**
 * Systematic-review screening (research P1 item 10): inclusion/exclusion
 * criteria, dual-reviewer decisions, exclusion reasons, quality appraisal and
 * PRISMA flow counts.
 *
 * Layer: service. Validation, reviewer authorization and PRISMA aggregation live
 * here; the ScreeningRepository contract owns storage and AcademicLiteratureRepository
 * persists the final screening status on the library entry (one row per paper,
 * no duplicate ledger).
 *
 * Reviewer authorization: the project owner is always allowed; a decision by any
 * other uid requires that uid in criteria.reviewerUids. The current repository
 * contracts are owner-scoped (no project -> owner reverse lookup), so in
 * practice non-owner reviewers can only act once such a lookup exists; the check
 * is still enforced at the service boundary.
 */
import {
  SCREENING_DECISIONS,
  SCREENING_STAGES,
  type PrismaFlow,
  type QualityAppraisal,
  type ScreeningCriteria,
  type ScreeningDecision,
  type ScreeningDecisionValue,
  type ScreeningRepository,
  type ScreeningStage,
} from "../../repository/research-screening.js";
import type {
  AcademicEventRepository,
  AcademicLiteratureEntry,
  AcademicLiteraturePatch,
  AcademicLiteratureRepository,
  AcademicProject,
  AcademicProjectRepository,
} from "../../repository/academic.js";
import { createLogger } from "../../logger.js";

const log = createLogger("SCREENING");

/** Domain error mapped onto an HTTP status by the route layer. */
export class ScreeningError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "ScreeningError";
  }
}

/** Criteria list caps (a systematic review never needs thousands of rules). */
const MAX_CRITERIA_ITEMS = 50;
const MAX_CRITERIA_CHARS = 500;
const MAX_REVIEWERS = 20;
/** Exclusion reason / quality notes caps. */
const MAX_REASON_CHARS = 1000;
const MAX_NOTES_CHARS = 4000;
const MAX_DIMENSIONS = 30;

type ProjectLookup = Pick<AcademicProjectRepository, "get">;
type LiteratureStore = Pick<AcademicLiteratureRepository, "list" | "update">;
type EventSink = Pick<AcademicEventRepository, "append">;

/** Composition-root injected collaborators. */
export interface ScreeningServiceDeps {
  screening: ScreeningRepository;
  projects: ProjectLookup;
  literature: LiteratureStore;
  events?: EventSink;
  /** clock injection for tests; defaults to Date.now. */
  now?: () => number;
}

/** One decision result (stored row + the project it belongs to). */
export interface ScreeningDecisionResult {
  decision: ScreeningDecision;
  /** screening status written back to the library entry (best-effort). */
  literatureStatus?: string;
}

/** PRISMA aggregation plus the raw reviewer-stage breakdown used by the UI. */
export interface PrismaResult {
  prisma: PrismaFlow;
  /** decisions count per (stage, decision) — display helper, not a PRISMA number. */
  breakdown: Record<string, number>;
}

/**
 * Screening service: criteria CRUD, dual-reviewer decisions, quality appraisal and
 * PRISMA counting.
 *
 * PRISMA invariants (documented so the numbers are auditable):
 * - identified = deduplicated = library size (the library already de-duplicates
 *   on import, there is no separate dedupe ledger);
 * - the report stage of an entry is its highest stage with any decision:
 *   full_text when present, else title_abstract;
 * - included/excluded are the entry's final decision at that stage (a title
 *   include is provisional and still counts as included until full-text review
 *   starts, matching how the UI shows progress);
 * - awaiting = identified - included - excluded (never negative);
 * - fullTextAssessed counts entries with at least one full_text decision and
 *   fullTextExcluded those with a full_text exclude.
 */
export class ScreeningService {
  constructor(private readonly deps: ScreeningServiceDeps) {}

  /** Current criteria, or null when the project never configured them. */
  async getCriteria(uid: string, projectId: string): Promise<{ criteria: ScreeningCriteria | null }> {
    await this.requireProject(uid, projectId, true);
    return { criteria: await this.deps.screening.getCriteria(uid, projectId) };
  }

  /** Upsert criteria (whole-row replace: omitted reviewerUids clears the list). */
  async setCriteria(uid: string, projectId: string, body: unknown): Promise<{ criteria: ScreeningCriteria }> {
    await this.requireProject(uid, projectId);
    const b = (body ?? {}) as Record<string, unknown>;
    const hasAny = b.include !== undefined || b.exclude !== undefined || b.reviewerUids !== undefined;
    if (!hasAny) {
      throw new ScreeningError(422, "至少提供 include / exclude / reviewerUids 之一");
    }
    const existing = await this.deps.screening.getCriteria(uid, projectId);
    const criteria = await this.deps.screening.upsertCriteria(uid, projectId, {
      include: b.include !== undefined ? parseCriteriaList(b.include, "include") : (existing?.include ?? []),
      exclude: b.exclude !== undefined ? parseCriteriaList(b.exclude, "exclude") : (existing?.exclude ?? []),
      reviewerUids:
        b.reviewerUids !== undefined
          ? parseReviewerUids(b.reviewerUids)
          : (existing?.reviewerUids ?? []),
    });
    await this.event(uid, projectId, "screening.criteria_updated", {
      include: criteria.include.length,
      exclude: criteria.exclude.length,
      reviewers: criteria.reviewerUids?.length ?? 0,
    });
    return { criteria };
  }

  /** Decisions of the project, optionally narrowed to one library entry. */
  async listDecisions(
    uid: string,
    projectId: string,
    literatureId?: unknown,
  ): Promise<{ decisions: ScreeningDecision[] }> {
    await this.requireProject(uid, projectId, true);
    const entryId =
      typeof literatureId === "string" && literatureId.trim() ? literatureId.trim() : undefined;
    return { decisions: await this.deps.screening.listDecisions(uid, projectId, entryId) };
  }

  /**
   * Record one reviewer decision for a library entry.
   *
   * The entry is resolved by id / citeKey / DOI inside the project library, the
   * caller must be the owner or a configured reviewer, and an exclusion must
   * carry a reason. The final screening status is written back to the library
   * entry (best-effort: a persistence hiccup must not lose the decision itself).
   */
  async decide(
    uid: string,
    projectId: string,
    literatureId: string,
    body: unknown,
  ): Promise<ScreeningDecisionResult> {
    const project = await this.requireProject(uid, projectId);
    await this.requireReviewer(uid, project);
    const entry = await this.findEntry(uid, projectId, literatureId);
    const b = (body ?? {}) as Record<string, unknown>;
    const stage = parseStage(b.stage);
    const decision = parseDecision(b.decision);
    const reason = optionalString(b.reason, "reason", MAX_REASON_CHARS);
    if (decision === "exclude" && !reason) {
      throw new ScreeningError(422, "排除时必须填写排除原因（reason）");
    }
    const stored = await this.deps.screening.upsertDecision(uid, {
      projectId,
      literatureId: entry.id,
      stage,
      decision,
      ...(reason !== undefined ? { reason } : {}),
      reviewerUid: uid,
    });
    const literatureStatus = await this.persistLibraryStatus(uid, projectId, entry, stage, decision, reason);
    await this.event(uid, projectId, "screening.decided", {
      literatureId: entry.id,
      citeKey: entry.citeKey,
      stage,
      decision,
    });
    return { decision: stored, ...(literatureStatus ? { literatureStatus } : {}) };
  }

  /**
   * Back-compat alias body shape for POST /academic/screening/:literatureId/decision:
   * the project id travels in the body instead of the path.
   */
  async decideByLiterature(uid: string, literatureId: string, body: unknown): Promise<ScreeningDecisionResult> {
    const b = (body ?? {}) as Record<string, unknown>;
    const projectId = requireString(b.projectId, "projectId", 100);
    return this.decide(uid, projectId, literatureId, b);
  }

  /** Upsert one reviewer quality appraisal (dimension scores 0-5). */
  async upsertQuality(
    uid: string,
    projectId: string,
    literatureId: string,
    body: unknown,
  ): Promise<{ quality: QualityAppraisal }> {
    const project = await this.requireProject(uid, projectId);
    await this.requireReviewer(uid, project);
    const entry = await this.findEntry(uid, projectId, literatureId);
    const b = (body ?? {}) as Record<string, unknown>;
    const dimensions = parseDimensions(b.dimensions);
    const overall = optionalScore(b.overall, "overall");
    const notes = optionalString(b.notes, "notes", MAX_NOTES_CHARS);
    const quality = await this.deps.screening.upsertQuality(uid, {
      projectId,
      literatureId: entry.id,
      dimensions,
      ...(overall !== undefined ? { overall } : {}),
      ...(notes !== undefined ? { notes } : {}),
      reviewerUid: uid,
    });
    if (overall !== undefined) {
      await this.persistEntryPatch(uid, projectId, entry.id, { qualityScore: overall });
    }
    await this.event(uid, projectId, "screening.quality_appraised", {
      literatureId: entry.id,
      citeKey: entry.citeKey,
      overall,
    });
    return { quality };
  }

  /** All quality appraisals of the project. */
  async listQuality(uid: string, projectId: string): Promise<{ quality: QualityAppraisal[] }> {
    await this.requireProject(uid, projectId, true);
    return { quality: await this.deps.screening.listQuality(uid, projectId) };
  }

  /** PRISMA flow + reviewer/stage breakdown. */
  async prisma(uid: string, projectId: string): Promise<PrismaResult> {
    await this.requireProject(uid, projectId, true);
    const [entries, decisions] = await Promise.all([
      this.deps.literature.list(uid, projectId),
      this.deps.screening.listDecisions(uid, projectId),
    ]);
    return { prisma: computePrisma(entries, decisions), breakdown: decisionBreakdown(decisions) };
  }

  // ---- internals ----------------------------------------------------------

  /**
   * Denormalized screening status persisted on the library entry:
   * - full_text decisions are final: include -> "included", exclude -> "excluded"
   *   (+ exclusionReason);
   * - title_abstract exclusions are recorded too (the library list should show
   *   them), while a title include stays provisional and does not overwrite the
   *   entry status;
   * - "maybe" never changes the stored status.
   */
  private async persistLibraryStatus(
    uid: string,
    projectId: string,
    entry: AcademicLiteratureEntry,
    stage: ScreeningStage,
    decision: ScreeningDecisionValue,
    reason: string | undefined,
  ): Promise<string | undefined> {
    if (decision === "maybe") return undefined;
    if (stage === "title_abstract" && decision === "include") return undefined;
    if (stage === "title_abstract" && decision === "exclude") {
      await this.persistEntryPatch(uid, projectId, entry.id, {
        screeningStatus: "excluded",
        ...(reason ? { exclusionReason: reason } : {}),
      });
      return "excluded";
    }
    if (decision === "exclude") {
      await this.persistEntryPatch(uid, projectId, entry.id, {
        screeningStatus: "excluded",
        ...(reason ? { exclusionReason: reason } : {}),
      });
      return "excluded";
    }
    await this.persistEntryPatch(uid, projectId, entry.id, {
      screeningStatus: "included",
      exclusionReason: "",
    });
    return "included";
  }

  /** Best-effort extended library patch (fields land with the data-layer extension). */
  private async persistEntryPatch(
    uid: string,
    projectId: string,
    literatureId: string,
    patch: AcademicLiteraturePatch,
  ): Promise<void> {
    try {
      await this.deps.literature.update(uid, projectId, literatureId, patch);
    } catch (err) {
      log.warn(
        "[SCREENING] library status persist failed project=%s literature=%s: %s",
        projectId,
        literatureId,
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  /** Resolve a library entry by id / citeKey / DOI (foreign/missing -> 404). */
  private async findEntry(
    uid: string,
    projectId: string,
    reference: string,
  ): Promise<AcademicLiteratureEntry> {
    const ref = requireString(reference, "literatureId", 200);
    const entries = await this.deps.literature.list(uid, projectId);
    const normalizedDoi = ref.trim().replace(/^https?:\/\/(dx\.)?doi\.org\//i, "").toLowerCase();
    const entry = entries.find(
      (item) =>
        item.id === ref ||
        item.citeKey.toLowerCase() === ref.toLowerCase() ||
        (item.doi !== undefined && item.doi.toLowerCase() === normalizedDoi),
    );
    if (!entry) throw new ScreeningError(404, "文献不存在或无权访问");
    return entry;
  }

  /**
   * Reviewer gate: owner always allowed, otherwise the uid must be listed in
   * criteria.reviewerUids. A missing criteria row therefore blocks non-owners
   * (only the owner can start screening).
   */
  private async requireReviewer(uid: string, project: AcademicProject): Promise<void> {
    if (uid === project.uid) return;
    const criteria = await this.deps.screening.getCriteria(project.uid, project.id);
    const reviewers = criteria?.reviewerUids ?? [];
    if (!reviewers.includes(uid)) {
      throw new ScreeningError(403, "无筛选权限：仅项目 owner 或 criteria.reviewerUids 中的审稿人可操作");
    }
  }

  private async requireProject(
    uid: string,
    projectId: string,
    allowArchived = false,
  ): Promise<AcademicProject> {
    const id = requireString(projectId, "projectId", 100);
    const project = await this.deps.projects.get(uid, id);
    if (!project) throw new ScreeningError(404, "项目不存在或无权访问");
    if (!allowArchived && project.archivedAt !== undefined) {
      throw new ScreeningError(404, "项目已在回收站，请先恢复后再操作");
    }
    return project;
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
        "[SCREENING] event append failed type=%s project=%s: %s",
        type,
        projectId,
        err instanceof Error ? err.message : String(err),
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Pure helpers (PRISMA aggregation + validation)
// ---------------------------------------------------------------------------

/** Highest-stage final decision of one library entry (see class docblock). */
function finalDecisionOf(
  entryId: string,
  decisions: readonly ScreeningDecision[],
): ScreeningDecisionValue | undefined {
  const own = decisions.filter((decision) => decision.literatureId === entryId);
  if (own.length === 0) return undefined;
  const fullText = own.filter((decision) => decision.stage === "full_text");
  const relevant = fullText.length > 0 ? fullText : own;
  // Deterministic tie-break: latest decision wins (createdAt asc per contract),
  // with include/exclude outranking "maybe" when timestamps collide.
  const rank: Record<ScreeningDecisionValue, number> = { include: 2, exclude: 2, maybe: 1 };
  let best = relevant[0] as ScreeningDecision;
  for (const decision of relevant.slice(1)) {
    if (decision.createdAt > best.createdAt) best = decision;
    else if (decision.createdAt === best.createdAt && rank[decision.decision] >= rank[best.decision]) {
      best = decision;
    }
  }
  return best.decision;
}

/** Compute the PRISMA flow from library entries + screening decisions. */
export function computePrisma(
  entries: readonly AcademicLiteratureEntry[],
  decisions: readonly ScreeningDecision[],
): PrismaFlow {
  const identified = entries.length;
  let screened = 0;
  let included = 0;
  let excluded = 0;
  let fullTextAssessed = 0;
  let fullTextExcluded = 0;
  for (const entry of entries) {
    const own = decisions.filter((decision) => decision.literatureId === entry.id);
    if (own.some((decision) => decision.stage === "title_abstract")) screened += 1;
    const fullText = own.filter((decision) => decision.stage === "full_text");
    if (fullText.length > 0) {
      fullTextAssessed += 1;
      if (fullText.some((decision) => decision.decision === "exclude")) fullTextExcluded += 1;
    }
    const final = finalDecisionOf(entry.id, decisions);
    if (final === "include") included += 1;
    else if (final === "exclude") excluded += 1;
  }
  return {
    identified,
    deduplicated: identified,
    screened,
    included,
    excluded,
    fullTextAssessed,
    fullTextExcluded,
    awaiting: Math.max(0, identified - included - excluded),
  };
}

/** Display helper: decision counts per "stage:decision" pair. */
export function decisionBreakdown(
  decisions: readonly ScreeningDecision[],
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const decision of decisions) {
    const key = decision.stage + ":" + decision.decision;
    out[key] = (out[key] ?? 0) + 1;
  }
  return out;
}

function requireString(value: unknown, field: string, max: number): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new ScreeningError(422, field + " 不能为空");
  }
  const trimmed = value.trim();
  if (trimmed.length > max) throw new ScreeningError(422, field + " 过长（上限 " + max + " 字符）");
  return trimmed;
}

function optionalString(value: unknown, field: string, max: number): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") throw new ScreeningError(422, field + " 必须是字符串");
  const trimmed = value.trim();
  if (trimmed.length > max) throw new ScreeningError(422, field + " 过长（上限 " + max + " 字符）");
  return trimmed === "" ? undefined : trimmed;
}

/** Criteria list: array of non-empty strings, bounded; a bare string is accepted as one item. */
function parseCriteriaList(raw: unknown, field: string): string[] {
  const values = typeof raw === "string" ? [raw] : raw;
  if (!Array.isArray(values)) throw new ScreeningError(422, field + " 必须是字符串数组");
  const out: string[] = [];
  for (const item of values) {
    if (typeof item !== "string") throw new ScreeningError(422, field + " 的元素必须是字符串");
    const trimmed = item.trim();
    if (!trimmed) continue;
    if (trimmed.length > MAX_CRITERIA_CHARS) {
      throw new ScreeningError(422, field + " 的单个条目过长（上限 " + MAX_CRITERIA_CHARS + " 字符）");
    }
    if (out.length >= MAX_CRITERIA_ITEMS) break;
    out.push(trimmed);
  }
  return out;
}

/** Reviewer uid list: non-empty strings (uids are numeric strings at the gateway). */
function parseReviewerUids(raw: unknown): string[] {
  if (!Array.isArray(raw)) throw new ScreeningError(422, "reviewerUids 必须是字符串数组");
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") throw new ScreeningError(422, "reviewerUids 的元素必须是字符串");
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    if (trimmed.length > 64) throw new ScreeningError(422, "reviewerUids 的元素过长");
    seen.add(trimmed);
    if (out.length >= MAX_REVIEWERS) break;
    out.push(trimmed);
  }
  return out;
}

function parseStage(raw: unknown): ScreeningStage {
  if (typeof raw !== "string" || !(SCREENING_STAGES as readonly string[]).includes(raw)) {
    throw new ScreeningError(422, "stage 不合法（可选：" + SCREENING_STAGES.join(" / ") + "）");
  }
  return raw as ScreeningStage;
}

function parseDecision(raw: unknown): ScreeningDecisionValue {
  if (typeof raw !== "string" || !(SCREENING_DECISIONS as readonly string[]).includes(raw)) {
    throw new ScreeningError(422, "decision 不合法（可选：" + SCREENING_DECISIONS.join(" / ") + "）");
  }
  return raw as ScreeningDecisionValue;
}

function optionalScore(value: unknown, field: string): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const score = Number(value);
  if (!Number.isFinite(score) || score < 0 || score > 5) {
    throw new ScreeningError(422, field + " 必须是 0-5 的数字");
  }
  return Math.round(score * 100) / 100;
}

/** Quality dimensions: { name: 0-5 score }, bounded. */
function parseDimensions(raw: unknown): Record<string, number> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new ScreeningError(422, "dimensions 必须是对象（维度名 -> 0-5 分）");
  }
  const out: Record<string, number> = {};
  let count = 0;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (count >= MAX_DIMENSIONS) break;
    const name = key.trim();
    if (!name) continue;
    const score = optionalScore(value, "dimensions." + name);
    if (score === undefined) continue;
    out[name.slice(0, 80)] = score;
    count += 1;
  }
  if (Object.keys(out).length === 0) {
    throw new ScreeningError(422, "dimensions 至少提供一个维度分数");
  }
  return out;
}
