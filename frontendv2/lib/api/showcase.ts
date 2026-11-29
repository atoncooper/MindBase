/**
 * Public showcase API.
 *
 * Landing / dashboard homepage security content: GET /showcase (APISIX public
 * route -> app-admin /api/showcase/public), no auth required. Failure is not
 * fatal: the component keeps its built-in static fallback copy.
 */
import { request } from "./client";

/** Visual demo enum — maps to the six existing Demo* components. */
export type ShowcaseVisualKey = "chat" | "pipeline" | "mindmap" | "quiz" | "cloud" | "graph";

export type ShowcaseTone = "light" | "gray";

/** GET /showcase item (enabled + sorted by the backend). */
export interface PublicShowcaseItem {
  key: string;
  eyebrow: string;
  title: string;
  description: string;
  bullets: string[];
  visualKey: ShowcaseVisualKey | string;
  ctaLabel?: string | null;
  ctaHref?: string | null;
  tone?: ShowcaseTone | string | null;
  flip?: boolean | null;
}

export const showcaseApi = {
  /** Public read-only showcase list (no auth). */
  publicList: () => request<{ items: PublicShowcaseItem[] }>("/showcase"),
};
