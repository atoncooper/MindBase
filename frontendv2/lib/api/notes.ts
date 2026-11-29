/**
 * Notes API - 笔记 CRUD / 锚点 / 修订 / 分享（camelCase 响应）.
 */
import { request, requestCamel, getAuthHeaders, API_BASE_URL, snakeToCamel } from "./client";
import { API_PREFIX } from "./prefix";
import { sanitizeError } from "@/lib/error-utils";

/**
 * Note API timestamps are Python-compatible naive UTC strings
 * (e.g. "2026-11-29T12:18:42", no Z). JavaScript would otherwise parse them as
 * local time in Asia/Shanghai and show an 8-hour offset. Attach Z unless the
 * payload already carries an explicit timezone.
 */
export function parseNoteTime(value: string | null | undefined): Date {
    const text = (value ?? "").trim();
    if (!text) return new Date(Number.NaN);
    if (/[zZ]$|[+-]\d{2}:?\d{2}$/.test(text)) return new Date(text);
    return new Date(text + "Z");
}

export interface NoteMeta {
    uuid: string;
    title: string;
    targetType: "video" | "cloud_file" | "conversation";
    targetId: string;
    contentLength: number;
    isPinned: boolean;
    revisionCount: number;
    createdAt: string;
    updatedAt: string;
}

export interface NoteAnchor {
    id: number;
    blockId: string;
    position: number;
    label?: string;
    createdAt: string;
}

export interface NoteDetail extends NoteMeta {
    contentMd: string;
    anchors: NoteAnchor[];
    shareToken: string | null;
    shareExpiresAt: string | null;
}

export interface NoteCreateParams {
    title?: string;
    targetType: "video" | "cloud_file" | "conversation";
    targetId: string;
    contentMd?: string;
}

export interface NoteUpdateParams {
    title?: string;
    contentMd?: string;
    isPinned?: boolean;
}

export interface NoteShareInfo {
    shareToken: string;
    shareUrl: string;
    expiresAt: string | null;
}

export interface NoteSharedView {
    title: string;
    contentMd: string;
    targetType: string;
    targetId: string;
    sharedAt: string;
    viewCount: number;
}

export interface NoteRevision {
    revisionId: string;
    revisionNote: string | null;
    createdAt: string;
}

export interface NoteListResult {
    items: NoteMeta[];
    total: number;
}

async function fetchNotesList(
    params?: { targetType?: string; targetId?: string; page?: number; pageSize?: number },
): Promise<NoteListResult> {
    const qs = new URLSearchParams();
    if (params?.targetType) qs.set("target_type", params.targetType);
    if (params?.targetId) qs.set("target_id", params.targetId);
    if (params?.page) qs.set("page", String(params.page));
    if (params?.pageSize) qs.set("page_size", String(params.pageSize));
    const q = qs.toString();
    const url = `${API_BASE_URL}/notes${q ? `?${q}` : ""}`;
    const response = await fetch(url, {
        headers: {
            "Content-Type": "application/json",
            // Same dev-proxy signal as request() - lets beforeFiles route
            // GET /notes to the backend instead of the /notes page route.
            "X-Requested-With": "XMLHttpRequest",
            ...getAuthHeaders(),
        },
    });
    if (response.status === 401) {
        if (typeof window !== "undefined") {
            const token = localStorage.getItem("session_token");
            if (token) {
                localStorage.removeItem("session_token");
                localStorage.removeItem("auth_user");
                window.dispatchEvent(new Event("auth:unauthorized"));
                throw new Error(sanitizeError({ status: 401 }));
            }
        }
    }
    if (!response.ok) {
        let rawDetail = "";
        try {
            const text = await response.text();
            const parsed = JSON.parse(text);
            rawDetail = typeof parsed.detail === "string" ? parsed.detail : "";
        } catch {}
        throw new Error(sanitizeError({ status: response.status, detail: rawDetail }));
    }
    const items = snakeToCamel<NoteMeta[]>(await response.json());
    const total = Number(response.headers.get("X-Total-Count") ?? "0");
    return { items, total: Number.isFinite(total) ? total : 0 };
}

export const notesApi = {
    list: async (params?: { targetType?: string; targetId?: string; page?: number; pageSize?: number }): Promise<NoteMeta[]> => {
        const r = await fetchNotesList(params);
        return r.items;
    },
    listWithTotal: (params?: { targetType?: string; targetId?: string; page?: number; pageSize?: number }) => {
        return fetchNotesList(params);
    },
    create: (data: NoteCreateParams) =>
        requestCamel<NoteDetail>("/notes", {
            method: "POST",
            body: JSON.stringify({
                title: data.title,
                target_type: data.targetType,
                target_id: data.targetId,
                content_md: data.contentMd,
            }),
        }),
    get: (uuid: string) =>
        requestCamel<NoteDetail>(`/notes/${uuid}`),
    update: (uuid: string, data: NoteUpdateParams, ifMatch?: string) =>
        requestCamel<NoteDetail>(`/notes/${uuid}`, {
            method: "PATCH",
            body: JSON.stringify({
                title: data.title,
                content_md: data.contentMd,
                is_pinned: data.isPinned,
            }),
            headers: ifMatch ? { "If-Match": ifMatch } : undefined,
        }),
    delete: (uuid: string) =>
        request<void>(`/notes/${uuid}`, { method: "DELETE" }),
    addAnchor: (uuid: string, data: { blockId: string; position: number; label?: string }) =>
        requestCamel<NoteAnchor>(`/notes/${uuid}/anchors`, {
            method: "POST",
            body: JSON.stringify({
                block_id: data.blockId,
                position: data.position,
                label: data.label,
            }),
        }),
    deleteAnchor: (uuid: string, anchorId: number) =>
        request<void>(`/notes/${uuid}/anchors/${anchorId}`, { method: "DELETE" }),
    listRevisions: (uuid: string) =>
        requestCamel<NoteRevision[]>(`/notes/${uuid}/revisions`),
    restoreRevision: (uuid: string, revisionId: string) =>
        requestCamel<NoteDetail>(`/notes/${uuid}/revisions/restore/${revisionId}`, { method: "POST" }),
    createShare: (uuid: string, expiresInDays?: number) =>
        requestCamel<NoteShareInfo>(`/notes/${uuid}/share`, {
            method: "POST",
            body: JSON.stringify({ expires_in_days: expiresInDays ?? null }),
        }),
    revokeShare: (uuid: string) =>
        request<void>(`/notes/${uuid}/share`, { method: "DELETE" }),
    getShared: async (token: string) => {
        // 公开阅读页的访客可能来自任意域名/IP（链接用 SHARE_DOMAIN 生成），
        // 必须同源相对路径：request() 的 API_BASE_URL 是构建期固化的部署地址
        // （如 https://localhost），远程访客会打到访客自己的 localhost。
        // X-Requested-With 让 nginx 把 XHR 分发到网关而非页面路由。
        const response = await fetch(`${API_PREFIX}/notes/shared/${encodeURIComponent(token)}`, {
            headers: { "X-Requested-With": "XMLHttpRequest" },
        });
        if (!response.ok) {
            let detail = "";
            try {
                const parsed = JSON.parse(await response.text()) as { detail?: unknown };
                if (typeof parsed.detail === "string") detail = parsed.detail;
            } catch {}
            throw new Error(detail || "分享不存在或已失效");
        }
        return snakeToCamel<NoteSharedView>(await response.json());
    },
};
