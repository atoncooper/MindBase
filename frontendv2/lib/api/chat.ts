/**
 * Chat API - 问答 / 流式 / 会话管理 / 历史消息.
 */
import { request, getAuthHeaders, API_BASE_URL } from "./client";
import type { ChatArtifact } from "@/lib/chat-stream";
export type { ChatScopeInfo, ChatScopeSource } from "@/lib/chat-stream";

// Chat session（app-ts mind_base_ts 会话；唯一身份是 chat_session_id 字符串）
export interface ChatSession {
    chat_session_id: string;
    uid?: number;
    title?: string;
    status: string;
    created_at: string;
    updated_at: string;
    last_message_at?: string;
    /** 绑定的科研项目 id（新建会话时可选绑定）；null = 普通对话 */
    academic_project_id?: string | null;
}

// 聊天消息 (v2: MongoDB-backed, msg_id is str)
export interface ChatMessage {
    msg_id: string;
    chat_session_id: string;
    role: "user" | "assistant" | "system";
    content: string;
    status: "pending" | "completed" | "failed";
    sources?: Array<{
        title: string;
        url?: string;
        /** 云盘文件引用（app-cloud upload_uuid；历史字段可能是 snake_case） */
        upload_uuid?: string;
        uploadUuid?: string;
    }>;
    /** attached images: presigned MinIO URLs (durable) or legacy inline data URLs */
    images?: string[];
    // Binary outputs (e.g. run_code images) persisted with the message;
    // url is a freshly presigned link refreshed by the history endpoint.
    artifacts?: ChatArtifact[];
    /** 本轮消耗 token 总数（provider usage；历史消息可选） */
    tokens_used?: number;
    /** tokens_used 的输入/输出拆分（app-ts 新增字段，老消息/老后端缺省） */
    input_tokens?: number;
    output_tokens?: number;
    model?: string;
    latency_ms?: number;
    error?: string;
    created_at: string;
}

// 聊天历史响应
export interface ChatHistoryResponse {
    messages: ChatMessage[];
    total: number;
    page: number;
    page_size: number;
    has_more: boolean;
    next_cursor?: string | null;
}

// 会话列表响应
export interface ChatSessionListResponse {
    sessions: ChatSession[];
}

export interface ChatSessionUpdatePayload {
    title: string;
}

// 聊天模型目录（app-ts/config/model.json → GET /chat/models）：models 是服务端
// 允许用户在聊天里显式选择的模型；default 是未显式选择时使用的模型。
export interface ChatModel {
    id: string;
    label: string;
    description?: string;
    /** 是否支持图片输入（vision）；前端仅作展示，不强制校验 */
    vision?: boolean;
}

export interface ChatModelsResponse {
    default: string;
    models: ChatModel[];
}

// Durable turn (resume / background) —— 后端 ChatTurnManager 的 wire 形状。
export interface ChatTurnInfo {
    turn_id: string;
    session_id: string;
    status: "queued" | "running" | "done" | "failed" | "cancelled";
    seq: number;
    error?: string;
    assistant_message_id?: string;
}

export interface ActiveTurnResponse {
    turn: ChatTurnInfo | null;
}

export interface ChatTurnNotification {
    id: string;
    turnId?: string;
    turn_id?: string;
    sessionId?: string;
    session_id?: string;
    type: "turn_done" | "turn_failed" | "turn_cancelled";
    title: string;
    preview: string;
    read: boolean;
    createdAt?: number;
    created_at?: number;
}

export interface ChatTurnNotificationList {
    notifications: ChatTurnNotification[];
    unread: number;
}

// 会话文档（app-ts /chat/documents）：pdf/docx/pptx/txt/md/html，解析切块后
// 只在当前会话内检索（不进全局向量库）。
export interface SessionDocument {
    id: string;
    session_id: string;
    filename: string;
    size_bytes: number;
    chunk_count: number;
    created_at: number;
    /** 原始文件下载(相对预签名 URL,经 nginx /minio-proxy/);旧数据/未存时缺省 */
    download_url?: string;
}

export interface SessionDocumentListResponse {
    documents: SessionDocument[];
}

export interface SessionDocumentDeleteResponse {
    success: boolean;
    deleted: boolean;
}

/**
 * 单轮对话的文件范围（POST /chat/ask/agent/stream 的 scope 字段）。三种模式：
 * - 显式文件：uploadUuids 非空，只在这些云盘文件内检索/回答（优先级最高）；
 * - 显式不限文件：{ uploadUuids: [], inherit: false }，不沿用历史来源（默认通用对话不传）；
 * - 默认沿用：不传 scope（或 uploadUuids 为空且未传 inherit: false），后端沿用上一条
 *   助手回答来源中的云盘文件，无来源时不限定文件。
 */
export interface ChatRequestScope {
    uploadUuids?: string[];
    inherit?: boolean;
}

// 对话请求载荷（统一构造方式）
export interface ChatRequestPayload {
    question: string;
    session_id?: string;
    chat_session_id?: string;  // 新增：聊天会话 ID
    skill_ids?: string[];  // 强制注入本次对话的已安装技能（全文进 system prompt）
    images?: string[];  // 多模态：随消息附带的图片（data URL；需当前模型 vision=true）
    board_uuid?: string;  // 板聊：请求限定在某块板子上（后端直路由 board agent）
    board_anchor_text?: string;  // 板聊：画布当前选中节点纯文本（作为建议锚点上下文）
    academic_project_id?: string;  // 科研项目上下文：后端解析项目并注入受控项目 section（/research → /chat）
    // 用户选择的系统模型 id（来自 GET /chat/models 的 models[].id）；不传 = 服务端默认模型。
    // 前端只传目录里的 id，后端另行校验。
    model?: string;
    // 用户选择的 Coding Plan 模型（来自 /settings/coding-plans/{id}/models）。
    // 与 model 互斥：传这个时不传 model，后端用用户自己的套餐额度。
    coding_plan_model?: string;
    // 重新生成：被替换的上一轮 user msg id（后端成功后才删除旧轮次）。
    regenerate_from_msg_id?: string;
    // 推理强度（输入框滑动选择器）：连续 0–100；旧版 min|mid|high|max 仍被后端兼容
    reasoning_effort?: number | "min" | "mid" | "high" | "max";
    // 文件范围（模式见 ChatRequestScope）：显式文件、显式不限文件或默认沿用历史来源。
    // /chat?upload_uuid=<uuid> 进入文件级问答时默认传 uploadUuids=[uuid]。
    scope?: ChatRequestScope;
}

export const chatApi = {
    // === 流式接口（唯一问答入口）===
    // askStream: hit the gateway directly instead of going through Next.js dev
    // rewrites - the dev proxy buffers SSE, collapsing token-by-token streaming
    // into one bulk delivery. In the browser we resolve the direct target from
    // NEXT_PUBLIC_APISIX_HOST (dev) or NEXT_PUBLIC_API_URL (prod, nginx). On the
    // server (SSR) we fall back to the docker service name.
    askStream: async (
        payload: ChatRequestPayload,
        signal?: AbortSignal
    ): Promise<{ stream: ReadableStream<Uint8Array>; turnId?: string }> => {
        // Use API_BASE_URL directly: in the browser it's "" (relative) so fetch
        // hits the current origin (nginx in prod, which has proxy_buffering off
        // for /chat); SSR gets the internal absolute URL (http://nginx:80). Do
        // NOT fall back to NEXT_PUBLIC_APISIX_HOST - in docker prod it's the
        // container name "nginx:80" which the browser can't DNS-resolve, which
        // was the root cause of "生成失败". Dev: set NEXT_PUBLIC_API_URL to an
        // absolute apisix URL to bypass dev-proxy SSE buffering.
        const streamBase = API_BASE_URL;
        const res = await fetch(`${streamBase}/chat/ask/agent/stream`, {
            method: "POST",
            headers: { "Content-Type": "application/json", ...getAuthHeaders() },
            body: JSON.stringify(payload),
            signal,
        });

        // 会话失效：清本地登录态并通知 AuthProvider 统一跳转（替代硬刷新）
        if (res.status === 401) {
            if (typeof window !== "undefined") {
                localStorage.removeItem("session_token");
                localStorage.removeItem("auth_user");
                window.dispatchEvent(new Event("auth:unauthorized"));
            }
            throw new Error("会话已过期，请重新登录");
        }

        if (!res.ok || !res.body) {
            // 透传后端的业务 detail（如「当前模型 X 不支持视觉，无法识别图片」），
            // 不要用含糊的"流式接口不可用"吞掉明确原因。
            let detail = "";
            try {
                const parsed = (await res.json()) as { detail?: unknown };
                if (typeof parsed.detail === "string") detail = parsed.detail;
            } catch {
                // 非 JSON 响应体（网关层 HTML 错误页）
            }
            throw new Error(detail || "流式接口不可用");
        }
        return { stream: res.body, ...(res.headers.get("X-Turn-Id") ? { turnId: res.headers.get("X-Turn-Id")! } : {}) };
    },

    /**
     * 断线续跑：GET /chat/turns/:id/stream?after=<seq>（SSE）。
     * after 传客户端最后收到的 SSE id；0 = 从 turn 帧开始完整重放。
     */
    resumeTurnStream: async (
        turnId: string,
        after = 0,
        signal?: AbortSignal
    ): Promise<ReadableStream<Uint8Array>> => {
        const res = await fetch(
            `${API_BASE_URL}/chat/turns/${encodeURIComponent(turnId)}/stream?after=${Math.max(0, after)}`,
            { method: "GET", headers: { ...getAuthHeaders(), "X-Requested-With": "XMLHttpRequest" }, signal }
        );
        if (res.status === 401) {
            if (typeof window !== "undefined") {
                localStorage.removeItem("session_token");
                localStorage.removeItem("auth_user");
                window.dispatchEvent(new Event("auth:unauthorized"));
            }
            throw new Error("会话已过期，请重新登录");
        }
        if (!res.ok || !res.body) throw new Error("续传流不可用");
        return res.body;
    },

    cancelTurn: (turnId: string) =>
        request<{ turn_id: string; status: string; cancelled: boolean }>(
            `/chat/turns/${encodeURIComponent(turnId)}/cancel`,
            { method: "POST" }
        ),

    getActiveTurn: (sessionId: string) =>
        request<ActiveTurnResponse>(
            `/chat/sessions/${encodeURIComponent(sessionId)}/active-turn`
        ),

    listTurnNotifications: (unreadOnly = true) =>
        request<ChatTurnNotificationList>(
            `/chat/notifications?unread=${unreadOnly ? 1 : 0}&limit=20`
        ),

    markTurnNotificationsRead: (ids?: string[]) =>
        request<{ marked: number }>("/chat/notifications/read", {
            method: "POST",
            body: JSON.stringify(ids && ids.length > 0 ? { ids } : { all: true }),
        }),

    /** 聊天可选模型目录（GET /chat/models）；失败时调用方退化为服务端默认模型。 */
    listModels: () =>
        request<ChatModelsResponse>("/chat/models", {
            headers: getAuthHeaders(),
        }),

    // === 会话管理 ===
    /**
     * 新建会话。academicProjectId 可选：绑定一个科研项目，会话会记住该绑定
     * （重开历史会话仍带项目上下文）；不传 = 普通对话。
     */
    createSession: (title?: string, academicProjectId?: string) =>
        request<ChatSession>("/chat/sessions", {
            method: "POST",
            headers: getAuthHeaders(),
            body: JSON.stringify({
                ...(title ? { title } : {}),
                ...(academicProjectId ? { academic_project_id: academicProjectId } : {}),
            }),
        }),

    listSessions: () =>
        request<ChatSessionListResponse>("/chat/sessions", {
            headers: getAuthHeaders(),
        }),

    updateSession: (chatSessionId: string, payload: ChatSessionUpdatePayload) =>
        request<ChatSession>(`/chat/sessions/${chatSessionId}`, {
            method: "PATCH",
            body: JSON.stringify(payload),
        }),

    deleteSession: (chatSessionId: string) =>
        request(`/chat/sessions/${chatSessionId}`, { method: "DELETE" }),

    // === 历史消息 ===
    getHistory: (chatSessionId: string, page = 1, pageSize = 50) =>
        request<ChatHistoryResponse>(
            `/chat/history?chat_session_id=${chatSessionId}&page=${page}&page_size=${pageSize}`
        ),

    clearHistory: (chatSessionId: string) =>
        request(`/chat/history?chat_session_id=${chatSessionId}`, { method: "DELETE" }),

    // Delete msg_id and all later messages of the session (per-turn regenerate:
    // the target turn is truncated server-side, then re-asked).
    truncateHistoryFrom: (chatSessionId: string, msgId: string) =>
        request<{ success: boolean; deleted: number }>(
            `/chat/history/from/${msgId}?chat_session_id=${chatSessionId}`,
            { method: "DELETE" }
        ),

    // === 会话文件（当前会话上传的文档，服务端解析切块、随会话检索）===
    uploadDocument: (file: File, sessionId: string) => {
        const form = new FormData();
        form.append("file", file);
        form.append("session_id", sessionId);
        // FormData 走 request()：client 对 FormData 不注入 Content-Type，由浏览器
        // 自带 multipart 边界（见 lib/api/client.ts）。
        return request<SessionDocument>("/chat/documents", {
            method: "POST",
            body: form,
        });
    },

    listDocuments: (sessionId: string) =>
        request<SessionDocumentListResponse>(
            `/chat/documents?session_id=${encodeURIComponent(sessionId)}`
        ),

    deleteDocument: (sessionId: string, docId: string) =>
        request<SessionDocumentDeleteResponse>(
            `/chat/documents?session_id=${encodeURIComponent(sessionId)}&id=${encodeURIComponent(docId)}`,
            { method: "DELETE" }
        ),
};
