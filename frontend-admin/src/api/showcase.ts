// 首页展品管理（app-admin /api/showcase）：管理台 CRUD + 排序 + 上下架。
// 组件禁止直接 fetch：统一经 client.ts 的 request / post。
import { post, request } from "./client";

/** 视觉演示枚举 —— 对应前端现有 6 个 Demo 组件（DemoChat / DemoPipeline / ...）。 */
export type ShowcaseVisualKey = "chat" | "pipeline" | "mindmap" | "quiz" | "cloud" | "graph";

/** 版块底色（与 ShowcaseSection tone 一致）。 */
export type ShowcaseTone = "light" | "gray";

/** GET /api/showcase 的列表项（按 sortOrder 升序）。 */
export interface ShowcaseItem {
  id: number;
  key: string;
  eyebrow: string;
  title: string;
  description: string;
  bullets: string[];
  visualKey: ShowcaseVisualKey;
  ctaLabel: string;
  ctaHref: string;
  tone: ShowcaseTone;
  flip: boolean;
  sortOrder: number;
  enabled: boolean;
  createdAt: string | null;
  updatedAt: string | null;
}

/** POST /api/showcase、PUT /api/showcase/:id 的请求体（sortOrder 由后端/排序接口维护）。 */
export interface ShowcasePayload {
  key: string;
  eyebrow: string;
  title: string;
  description: string;
  bullets: string[];
  visualKey: ShowcaseVisualKey;
  ctaLabel: string;
  ctaHref: string;
  tone: ShowcaseTone;
  flip: boolean;
  enabled: boolean;
  /** 仅编辑时回传，保持现有顺位 */
  sortOrder?: number;
}

export const showcaseAdminApi = {
  /** 全部展品（含停用项，按 sortOrder 升序） */
  list: () => request<{ items: ShowcaseItem[] }>("/api/showcase"),

  /** 新建（后端追加到末尾并分配 sortOrder） */
  create: (body: ShowcasePayload) => post<ShowcaseItem>("/api/showcase", body),

  /** 编辑（key 不可修改；sortOrder 原样回传） */
  update: (id: number, body: ShowcasePayload) =>
    request<ShowcaseItem>(`/api/showcase/${id}`, {
      method: "PUT",
      body: JSON.stringify(body),
    }),

  /** 删除 */
  remove: (id: number) => request<void>(`/api/showcase/${id}`, { method: "DELETE" }),

  /** 重新排序：ids 为完整的展品 id 顺序（按新顺序提交） */
  reorder: (ids: number[]) => post<{ ok?: boolean }>("/api/showcase/reorder", { ids }),
};
