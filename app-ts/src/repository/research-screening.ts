/** Systematic-review workspace: saved searches, screening criteria/decisions, quality appraisal. */
export interface SavedSearch {
  id: string;
  uid: string;
  projectId: string;
  name: string;
  query: string;
  sources: string[];
  filters?: Record<string, string>;
  /** result count of the last run (0 when never run) */
  resultCount: number;
  lastRunAt?: number;
  createdAt: number;
  updatedAt: number;
}

export interface SavedSearchInput {
  projectId: string;
  name: string;
  query: string;
  sources?: string[];
  filters?: Record<string, string>;
}

export interface ScreeningCriteria {
  projectId: string;
  uid: string;
  include: string[];
  exclude: string[];
  /** uid list of reviewers allowed to screen; empty = owner only */
  reviewerUids?: string[];
  updatedAt: number;
}

export const SCREENING_STAGES = ["title_abstract", "full_text"] as const;
export type ScreeningStage = (typeof SCREENING_STAGES)[number];
export const SCREENING_DECISIONS = ["include", "exclude", "maybe"] as const;
export type ScreeningDecisionValue = (typeof SCREENING_DECISIONS)[number];

export interface ScreeningDecision {
  id: string;
  uid: string;
  projectId: string;
  literatureId: string;
  stage: ScreeningStage;
  decision: ScreeningDecisionValue;
  reason?: string;
  reviewerUid: string;
  createdAt: number;
}

export interface QualityAppraisal {
  id: string;
  uid: string;
  projectId: string;
  literatureId: string;
  /** dimension name -> 0-5 score */
  dimensions: Record<string, number>;
  overall?: number;
  notes?: string;
  reviewerUid: string;
  updatedAt: number;
}

export interface PrismaFlow {
  identified: number;
  deduplicated: number;
  screened: number;
  included: number;
  excluded: number;
  fullTextAssessed: number;
  fullTextExcluded: number;
  awaiting: number;
}

export interface SavedSearchRepository {
  list(uid: string, projectId: string): Promise<SavedSearch[]>;
  get(uid: string, id: string): Promise<SavedSearch | null>;
  create(uid: string, input: SavedSearchInput): Promise<SavedSearch>;
  update(uid: string, id: string, patch: Partial<Pick<SavedSearch, "name" | "query" | "sources" | "filters" | "resultCount" | "lastRunAt">>): Promise<SavedSearch | null>;
  remove(uid: string, id: string): Promise<boolean>;
}

export interface ScreeningRepository {
  getCriteria(uid: string, projectId: string): Promise<ScreeningCriteria | null>;
  upsertCriteria(uid: string, projectId: string, input: Omit<ScreeningCriteria, "uid" | "projectId" | "updatedAt">): Promise<ScreeningCriteria>;
  listDecisions(uid: string, projectId: string, literatureId?: string): Promise<ScreeningDecision[]>;
  upsertDecision(uid: string, input: Omit<ScreeningDecision, "uid" | "id" | "createdAt">): Promise<ScreeningDecision>;
  removeDecision(uid: string, projectId: string, literatureId: string, stage: ScreeningStage, reviewerUid: string): Promise<boolean>;
  upsertQuality(uid: string, input: Omit<QualityAppraisal, "uid" | "id" | "updatedAt">): Promise<QualityAppraisal>;
  listQuality(uid: string, projectId: string): Promise<QualityAppraisal[]>;
}
