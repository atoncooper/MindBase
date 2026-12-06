/** Research figures/tables (numbered artifacts referenced from manuscript text). */
export const RESEARCH_FIGURE_KINDS = ["figure", "table"] as const;
export type ResearchFigureKind = (typeof RESEARCH_FIGURE_KINDS)[number];

export interface ResearchFigureSource {
  /** experiment run id that produced the data/figure */
  runId?: string;
  /** dataset id used by the run */
  datasetId?: string;
  /** cloud-drive file url / upload uuid */
  fileUrl?: string;
  /** markdown/LaTeX snippet used for the figure body when no binary is stored */
  snippet?: string;
  /** stored binary (MinIO/webp/png/svg) url */
  imageUrl?: string;
  /** SVG markup for inline rendering/export */
  svg?: string;
}

export interface ResearchFigure {
  id: string;
  uid: string;
  projectId: string;
  /** optional owning document; project-level figures have no documentId */
  documentId?: string;
  kind: ResearchFigureKind;
  /** stable short key used in text: [[fig:key]] / [[table:key]] */
  key: string;
  /** display label, e.g. "图 1" / "表 2"; assigned at export when absent */
  label?: string;
  title: string;
  caption?: string;
  source?: ResearchFigureSource;
  /** explicit ordering hint (ascending), defaults to creation order */
  order?: number;
  createdAt: number;
  updatedAt: number;
}

export interface ResearchFigureInput {
  projectId: string;
  documentId?: string;
  kind: ResearchFigureKind;
  key: string;
  title: string;
  caption?: string;
  source?: ResearchFigureSource;
  order?: number;
}

export interface ResearchFigurePatch {
  title?: string;
  caption?: string;
  label?: string;
  source?: ResearchFigureSource;
  order?: number;
  documentId?: string | null;
}

export interface ResearchFigureRepository {
  list(uid: string, projectId: string, documentId?: string): Promise<ResearchFigure[]>;
  get(uid: string, id: string): Promise<ResearchFigure | null>;
  create(uid: string, input: ResearchFigureInput): Promise<ResearchFigure>;
  update(uid: string, id: string, patch: ResearchFigurePatch): Promise<ResearchFigure | null>;
  remove(uid: string, id: string): Promise<boolean>;
}
