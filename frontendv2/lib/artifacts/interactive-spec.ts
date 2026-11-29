// Declarative specs for interactive chat artifacts (plot / diagram).
//
// The model emits a small JSON spec; the client validates it and renders a
// trusted React component (canvas / SVG). Nothing executable is involved, so
// these kinds can render in the chat page without an iframe sandbox.
//
// Limits mirror app-ts/src/artifacts/interactive.ts (server-side validation).

export const SPEC_VERSION = 1;
export const MAX_SPEC_BYTES = 32 * 1024;
export const MAX_CURVES = 4;
export const MAX_PARAMS = 8;
export const MAX_NODES = 60;
export const MAX_EDGES = 120;
// Interactive artifact limits (chart / comparison) — must stay in sync with
// app-ts/src/artifacts/interactive.ts.
export const MAX_CHART_CATEGORIES = 24;
export const MAX_CHART_SERIES = 6;
export const MAX_COMPARISON_ITEMS = 4;

export interface PlotParamSpec {
  name: string;
  label?: string;
  min: number;
  max: number;
  step: number;
  value: number;
}

export interface PlotCurveSpec {
  expr: string;
  label?: string;
  color?: string;
}

export interface PlotSpec {
  version?: number;
  id?: string;
  title: string;
  subtitle?: string;
  xMin: number;
  xMax: number;
  yMin?: number;
  yMax?: number;
  curves: PlotCurveSpec[];
  params?: PlotParamSpec[];
}

export type DiagramShape = "rect" | "round" | "diamond" | "ellipse";
export type DiagramTone = "default" | "accent" | "success" | "warning";

export interface DiagramNodeSpec {
  id: string;
  label: string;
  x: number;
  y: number;
  w?: number;
  h?: number;
  shape?: DiagramShape;
  tone?: DiagramTone;
}

export interface DiagramEdgeSpec {
  from: string;
  to: string;
  label?: string;
  dashed?: boolean;
}

export interface DiagramSpec {
  version?: number;
  id?: string;
  title: string;
  nodes: DiagramNodeSpec[];
  edges: DiagramEdgeSpec[];
}

export type ChartType = "bar" | "line" | "pie";

export interface ChartSeriesSpec {
  name: string;
  values: number[];
}

export interface ChartSpec {
  version?: number;
  id?: string;
  title: string;
  subtitle?: string;
  chartType: ChartType;
  categories: string[];
  series: ChartSeriesSpec[];
  unit?: string;
  xLabel?: string;
  yLabel?: string;
}

export interface ComparisonAttrSpec {
  label: string;
  value: string;
}

export interface ComparisonItemSpec {
  name: string;
  summary?: string;
  pros?: string[];
  cons?: string[];
  attrs?: ComparisonAttrSpec[];
}

export interface ComparisonSpec {
  version?: number;
  id?: string;
  title: string;
  subtitle?: string;
  items: ComparisonItemSpec[];
  recommendation?: string;
}

// 3D math artifact (three.js, declarative only) — limits mirror
// app-ts/src/artifacts/interactive.ts.
export const MAX_THREE_BYTES = 64 * 1024;
export const MAX_THREE_MESHES = 8;
export const MAX_THREE_SURFACE_SAMPLES = 48;
export const MAX_THREE_PARAMETRIC_SAMPLES = 600;
export const MAX_THREE_POINTS = 2000;
export const MAX_THREE_VECTORS = 64;
export const MAX_THREE_LABEL_CHARS = 80;
export const MAX_THREE_COORD = 1e6;
const MAX_THREE_EXPR_CHARS = 300;
const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;

export type Vec3 = [number, number, number];

export interface ThreeSurfaceMeshSpec {
  type: "surface";
  expr: string;
  xMin: number;
  xMax: number;
  yMin: number;
  yMax: number;
  samples?: number;
  color?: string;
}

export interface ThreeParametricMeshSpec {
  type: "parametric";
  x: string;
  y: string;
  z: string;
  tMin: number;
  tMax: number;
  samples?: number;
  color?: string;
  label?: string;
}

export interface ThreeCurveMeshSpec {
  type: "curve";
  points: Vec3[];
  color?: string;
  dashed?: boolean;
}

export interface ThreePointsMeshSpec {
  type: "points";
  points: Vec3[];
  size?: number;
  color?: string;
}

export interface ThreeVectorSpec {
  from: Vec3;
  to: Vec3;
  color?: string;
}

export interface ThreeVectorsMeshSpec {
  type: "vectors";
  vectors: ThreeVectorSpec[];
}

export type ThreeMeshSpec =
  | ThreeSurfaceMeshSpec
  | ThreeParametricMeshSpec
  | ThreeCurveMeshSpec
  | ThreePointsMeshSpec
  | ThreeVectorsMeshSpec;

export interface ThreeCameraSpec {
  position: Vec3;
  target?: Vec3;
}

export interface ThreeSpec {
  version?: number;
  id?: string;
  title: string;
  subtitle?: string;
  camera?: ThreeCameraSpec;
  axes?: boolean;
  grid?: boolean;
  /** 坐标轴含义（渲染在轴末端与图下）。 */
  axisLabels?: { x?: string; y?: string; z?: string };
  /** 图注：坐标范围、图元含义与结论。 */
  caption?: string;
  meshes: ThreeMeshSpec[];
}

export type InteractiveSpec = PlotSpec | DiagramSpec | ChartSpec | ComparisonSpec | ThreeSpec;

const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** Structural guard: enough to render safely; the server has already enforced the tight limits. */
export function isPlotSpec(value: unknown): value is PlotSpec {
  if (!record(value)) return false;
  const s = value as unknown as PlotSpec;
  return (
    typeof s.title === "string" &&
    finite(s.xMin) &&
    finite(s.xMax) &&
    s.xMax > s.xMin &&
    Array.isArray(s.curves) &&
    s.curves.length > 0 &&
    s.curves.length <= MAX_CURVES &&
    s.curves.every((c) => record(c) && typeof c.expr === "string" && c.expr.length > 0 && c.expr.length <= 300) &&
    (s.params === undefined ||
      (Array.isArray(s.params) &&
        s.params.length <= MAX_PARAMS &&
        s.params.every(
          (p) =>
            record(p) &&
            typeof p.name === "string" &&
            finite(p.min) &&
            finite(p.max) &&
            finite(p.step) &&
            finite(p.value) &&
            p.max > p.min,
        )))
  );
}

export function isDiagramSpec(value: unknown): value is DiagramSpec {
  if (!record(value)) return false;
  const s = value as unknown as DiagramSpec;
  return (
    typeof s.title === "string" &&
    Array.isArray(s.nodes) &&
    s.nodes.length > 0 &&
    s.nodes.length <= MAX_NODES &&
    s.nodes.every(
      (n) =>
        record(n) &&
        typeof n.id === "string" &&
        typeof n.label === "string" &&
        finite(n.x) &&
        finite(n.y),
    ) &&
    Array.isArray(s.edges) &&
    s.edges.length <= MAX_EDGES &&
    s.edges.every((e) => record(e) && typeof e.from === "string" && typeof e.to === "string")
  );
}

const CHART_TYPES: readonly ChartType[] = ["bar", "line", "pie"];

function optionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === "string";
}

function stringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

/** Structural guard: enough to render safely; the server has already enforced the tight limits. */
export function isChartSpec(value: unknown): value is ChartSpec {
  if (!record(value)) return false;
  const s = value as unknown as ChartSpec;
  if (typeof s.title !== "string" || s.title.length === 0) return false;
  if (!CHART_TYPES.includes(s.chartType)) return false;
  if (!optionalString(s.subtitle) || !optionalString(s.unit) || !optionalString(s.xLabel) || !optionalString(s.yLabel)) {
    return false;
  }
  if (!Array.isArray(s.categories) || s.categories.length === 0 || s.categories.length > MAX_CHART_CATEGORIES) {
    return false;
  }
  if (!s.categories.every((category) => typeof category === "string" && category.length > 0)) return false;
  if (!Array.isArray(s.series) || s.series.length === 0 || s.series.length > MAX_CHART_SERIES) return false;
  if (s.chartType === "pie" && s.series.length !== 1) return false;
  const categoryCount = s.categories.length;
  return s.series.every(
    (series) =>
      record(series) &&
      typeof series.name === "string" &&
      series.name.length > 0 &&
      Array.isArray(series.values) &&
      series.values.length === categoryCount &&
      series.values.every((v) => finite(v) && Math.abs(v) <= 1e12),
  );
}

export function isComparisonSpec(value: unknown): value is ComparisonSpec {
  if (!record(value)) return false;
  const s = value as unknown as ComparisonSpec;
  if (typeof s.title !== "string" || s.title.length === 0) return false;
  if (!optionalString(s.subtitle) || !optionalString(s.recommendation)) return false;
  if (!Array.isArray(s.items) || s.items.length < 2 || s.items.length > MAX_COMPARISON_ITEMS) return false;
  const names = new Set<string>();
  for (const item of s.items) {
    if (!record(item)) return false;
    if (typeof item.name !== "string" || item.name.length === 0) return false;
    if (names.has(item.name)) return false;
    names.add(item.name);
    if (!optionalString(item.summary)) return false;
    if (item.pros !== undefined && !stringArray(item.pros)) return false;
    if (item.cons !== undefined && !stringArray(item.cons)) return false;
    if (
      item.attrs !== undefined &&
      (!Array.isArray(item.attrs) ||
        !item.attrs.every((attr) => record(attr) && typeof attr.label === "string" && typeof attr.value === "string"))
    ) {
      return false;
    }
  }
  return true;
}

function isVec3(value: unknown): value is Vec3 {
  return (
    Array.isArray(value) &&
    value.length === 3 &&
    value.every((coord) => finite(coord) && Math.abs(coord) <= MAX_THREE_COORD)
  );
}

function isThreeColor(value: unknown): value is string | undefined {
  return value === undefined || (typeof value === "string" && HEX_COLOR.test(value));
}

function isThreeExpr(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_THREE_EXPR_CHARS;
}

function isThreeSamples(value: unknown, max: number): value is number | undefined {
  return value === undefined || (Number.isInteger(value) && (value as number) >= 2 && (value as number) <= max);
}

function isThreeMesh(value: unknown): value is ThreeMeshSpec {
  if (!record(value)) return false;
  const mesh = value as unknown as ThreeMeshSpec;
  switch (mesh.type) {
    case "surface":
      return (
        isThreeExpr(mesh.expr) &&
        finite(mesh.xMin) &&
        finite(mesh.xMax) &&
        finite(mesh.yMin) &&
        finite(mesh.yMax) &&
        mesh.xMax > mesh.xMin &&
        mesh.yMax > mesh.yMin &&
        isThreeSamples(mesh.samples, MAX_THREE_SURFACE_SAMPLES) &&
        isThreeColor(mesh.color)
      );
    case "parametric":
      return (
        isThreeExpr(mesh.x) &&
        isThreeExpr(mesh.y) &&
        isThreeExpr(mesh.z) &&
        finite(mesh.tMin) &&
        finite(mesh.tMax) &&
        mesh.tMax > mesh.tMin &&
        isThreeSamples(mesh.samples, MAX_THREE_PARAMETRIC_SAMPLES) &&
        isThreeColor(mesh.color) &&
        (mesh.label === undefined ||
          (typeof mesh.label === "string" && mesh.label.length > 0 && mesh.label.length <= MAX_THREE_LABEL_CHARS))
      );
    case "curve":
      return (
        Array.isArray(mesh.points) &&
        mesh.points.length >= 2 &&
        mesh.points.length <= MAX_THREE_POINTS &&
        mesh.points.every(isVec3) &&
        isThreeColor(mesh.color) &&
        (mesh.dashed === undefined || typeof mesh.dashed === "boolean")
      );
    case "points":
      return (
        Array.isArray(mesh.points) &&
        mesh.points.length >= 1 &&
        mesh.points.length <= MAX_THREE_POINTS &&
        mesh.points.every(isVec3) &&
        isThreeColor(mesh.color) &&
        (mesh.size === undefined || (finite(mesh.size) && mesh.size > 0 && mesh.size <= 1))
      );
    case "vectors":
      return (
        Array.isArray(mesh.vectors) &&
        mesh.vectors.length >= 1 &&
        mesh.vectors.length <= MAX_THREE_VECTORS &&
        mesh.vectors.every(
          (vector) =>
            record(vector) && isVec3(vector.from) && isVec3(vector.to) && isThreeColor(vector.color),
        )
      );
    default:
      return false;
  }
}

/** Structural guard: enough to render safely; the server enforced the tight limits. */
export function isThreeSpec(value: unknown): value is ThreeSpec {
  if (!record(value)) return false;
  const spec = value as unknown as ThreeSpec;
  if (typeof spec.title !== "string" || spec.title.length === 0) return false;
  if (!optionalString(spec.subtitle)) return false;
  if (spec.axes !== undefined && typeof spec.axes !== "boolean") return false;
  if (spec.grid !== undefined && typeof spec.grid !== "boolean") return false;
  if (spec.caption !== undefined && (typeof spec.caption !== "string" || spec.caption.length > 200)) return false;
  if (spec.axisLabels !== undefined) {
    if (!record(spec.axisLabels)) return false;
    for (const key of ["x", "y", "z"] as const) {
      const value = spec.axisLabels[key];
      if (value !== undefined && (typeof value !== "string" || value.length > 40)) return false;
    }
  }
  if (spec.camera !== undefined) {
    if (!record(spec.camera) || !isVec3(spec.camera.position)) return false;
    if (spec.camera.target !== undefined && !isVec3(spec.camera.target)) return false;
  }
  return (
    Array.isArray(spec.meshes) &&
    spec.meshes.length >= 1 &&
    spec.meshes.length <= MAX_THREE_MESHES &&
    spec.meshes.every(isThreeMesh)
  );
}

export function specByteSize(value: unknown): number {
  try {
    return new TextEncoder().encode(JSON.stringify(value)).length;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}
