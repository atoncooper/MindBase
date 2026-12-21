/**
 * Cloud drive API - 文件夹 / 视频 / 分块上传 / 处理 / 文档预览.
 */
import { request, getAuthHeaders, snakeToCamel } from "./client";
import { API_PREFIX } from "./prefix";
import type { OfficeDocumentData } from "@/lib/artifacts/office-document-spec";

export interface CloudFolderTreeItem {
    id: number;
    parentId: number | null;
    name: string;
    videoCount: number;
    children: CloudFolderTreeItem[];
}

export interface CloudFolderTreeResponse {
    folders: CloudFolderTreeItem[];
}

export interface CloudFolderResponse {
    id: number;
    parentId: number | null;
    name: string;
    videoCount: number;
}

export interface CloudFolderCreateParams {
    parentId?: number | null;
    name: string;
}

export interface CloudFolderUpdateParams {
    name?: string;
    parentId?: number | null;
}

export interface CloudFolderDeleteResponse {
    deleted: boolean;
    affectedFiles: number;
}

export interface CloudVideoItem {
    uploadUuid: string;
    originalName: string;
    fileSize: number;
    mimeType: string;
    duration: number | null;
    asrStatus: string;
    vectorStatus: string;
    vectorChunkCount: number | null;
    title: string | null;
    coverUrl: string | null;
    createdAt: string;
}

export interface CloudVideoListResponse {
    videos: CloudVideoItem[];
    total: number;
    page: number;
    pageSize: number;
    hasMore: boolean;
}

export interface CloudVideoDetailResponse {
    uploadUuid: string;
    originalName: string;
    fileSize: number;
    mimeType: string;
    duration: number | null;
    asrStatus: string;
    vectorStatus: string;
    title: string | null;
    coverUrl: string | null;
    createdAt: string;
    description: string | null;
    tags: string[] | null;
    folderId: number | null;
    folderName: string | null;
    asrPreview: string | null;
    vectorChunkCount: number;
}

export interface CloudVideoUpdateParams {
    title?: string;
    description?: string;
    tags?: string[];
    folderId?: number | null;
    /** 重命名：仅改显示名，不移动对象 */
    originalName?: string;
}

export interface CloudUploadPart {
    PartNumber: number;
    ETag: string;
}

export interface CloudUploadInitParams {
    filename: string;
    fileSize: number;
    mimeType: string;
    folderId?: number | null;
    /** Ask the backend to skip signing every chunk up front. */
    lazyPresign?: boolean;
}

export interface CloudUploadPresignResponse {
    uploadUuid: string;
    chunks: CloudPresignedUrlItem[];
}

export interface CloudPresignedUrlItem {
    chunkIndex: number;
    chunkSize: number;
    url: string;
}

export interface CloudUploadInitResponse {
    uploadUuid: string;
    sessionUuid: string;
    minioUploadId: string;
    chunkCount: number;
    chunkSize: number;
    presignedUrls: CloudPresignedUrlItem[];
}

export interface CloudUploadCompleteResponse {
    uploadUuid: string;
    etag: string;
    status: string;
}

export interface CloudResumeChunk {
    chunkIndex: number;
    chunkSize: number;
    url: string;
}

export interface CloudResumeResponse {
    uploadUuid: string;
    minioUploadId: string;
    pendingChunks: CloudResumeChunk[];
}

export interface CloudVideoProcessResponse {
    uploadUuid: string;
    asrTaskId?: string | null;
    vectorTaskId?: string | null;
}

export interface CloudVideoReprocessResponse {
    uploadUuid: string;
    taskId?: string;
}

export interface CloudVideoStatusResponse {
    asrStatus: string;
    asrProgress: number;
    vectorStatus: string;
    vectorChunkCount: number;
}

export interface CloudDocumentPreviewResponse {
    uploadUuid: string;
    fileName: string;
    mimeType: string;
    vectorizable: boolean;
    preview: string;
    docMeta: Record<string, unknown> | null;
    offset: number;
    limit: number;
    totalChars: number;
    hasMore: boolean;
    nextOffset: number | null;
}

// ── Office 文档预览（app-ts /chat/office/document）──

/**
 * 云盘 Office 文档的结构化预览结果（与聊天 artifact kind="office-document"
 * 的 data 同构）：
 * - available=true  → data 可直接交给 OfficeDocumentCard 渲染（纸张式正文，
 *   不再是页面截图）；
 * - available=false → 解析 / 渲染不可用等「可展示提示」的降级态，展示 detail
 *   文案即可，不当作错误。
 * 文件不存在或无权（404）与服务不可用（503）由 request() 抛错，调用方按状态码分支。
 */
export type CloudOfficeDocumentResponse =
    | { available: true; data: OfficeDocumentData }
    | { available: false; detail: string };

export type CloudViewMode =
    | "video"
    | "audio"
    | "image"
    | "pdf"
    | "html"
    | "markdown"
    | "text"
    | "unsupported";

export interface CloudHlsResponse {
    ready: boolean;
    /** disabled | unsupported | queued | processing | ready | failed */
    status: string;
    playlistUrl?: string;
    /** Derived poster (cover.jpg) under the same versioned HLS prefix. */
    posterUrl?: string;
    expiresIn?: number;
    /** Coarse packaging progress (0-100) while queued/processing. */
    progress?: number;
    /** Automatic retry attempt counter for transient packaging failures. */
    attempts?: number;
    /** Whether a failed packaging run can be retried by the user. */
    retryable?: boolean;
}

export interface CloudRawFileResponse {
    url: string;
    content: string | null;
    mimeType: string;
    fileName: string;
    fileSize: number;
    viewMode: CloudViewMode;
    /** Presigned URL lifetime in seconds; used by the player to prefetch/refresh. */
    expiresIn: number;
}

// ── AI 摘要 / 语义检索 / 相似文件（app-cloud 智能能力）──

/**
 * 文件 AI 摘要正文。字段全部为可选语义的展示字段：
 * topics/entities 是 AI 标签，keyPoints 是关键点，todos 是可执行待办，
 * answersQuestions 是该文件能够回答的问题。
 */
export interface CloudSummary {
    overview: string;
    topics: string[];
    entities: string[];
    keyPoints: string[];
    todos: string[];
    answersQuestions: string[];
    language: string;
    sizeChars: number;
}

/**
 * 单个文件的摘要可用性。
 * available=false（summary=null）表示尚未生成或生成失败；
 * stale=true 表示内容已变化（如重新上传/重新入库后），摘要可能过时。
 */
export interface CloudSummaryResponse {
    uploadUuid: string;
    available: boolean;
    stale: boolean;
    model: string | null;
    summary: CloudSummary | null;
}

/** 语义/混合检索的一条命中：文件元数据 + 相似度 + 命中片段。 */
export interface SemanticHit {
    uploadUuid: string;
    originalName: string;
    title: string | null;
    mimeType: string;
    fileSize: number;
    score: number;
    snippets: string[];
}

export interface SemanticSearchResponse {
    mode: "semantic";
    results: SemanticHit[];
    total: number;
}

export interface SimilarResponse {
    items: SemanticHit[];
}

// ── New (app-cloud Go service): quota / search / trash / share ──

export interface CloudQuotaResponse {
    used: number;
    quota: number;
    tier: string;
    /** in-flight upload bytes (registered at init, consumed on complete) */
    pending: number;
    error?: string;
}

export interface CloudTrashItem {
    uploadUuid: string;
    originalName: string;
    fileSize: number;
    mimeType: string;
    deletedAt: string | null;
    purgeAt: string | null;
}

export interface CloudTrashResponse {
    items: CloudTrashItem[];
    total: number;
}

/** 批量操作（移入回收站 / 恢复 / 彻底删除）中单个文件的结果 */
export interface CloudBatchItemResult {
    uploadUuid: string;
    ok: boolean;
    /** ok=false 时的中文原因（不存在 / 不属于当前账号 / 服务异常） */
    detail?: string;
}

/** 三个批量端点的统一响应：成功/失败计数 + 逐项结果（顺序与请求一致） */
export interface CloudBatchOperationResponse {
    succeeded: number;
    failed: number;
    results: CloudBatchItemResult[];
}

export interface CloudShareCreateParams {
    code?: string;
    expiresInDays?: number;
    maxDownloads?: number | null;
    /** 合规警告已确认（app-cloud 强制 true，缺省/拒绝 → 422） */
    legalAck?: boolean;
    /**
     * 内容审核告知单独确认（app-cloud 强制 true，缺省/拒绝 → 422）。
     * 确认后管理员可依法审核该分享的文件内容（受控预览，不提供下载）。
     */
    contentReviewAck?: boolean;
}

export interface CloudShareView {
    id: number;
    fileId: number;
    hasCode: boolean;
    /** 属主可见的明文提取码（legacy 哈希行为空 —— 用重设提取码换新码） */
    extractionCode?: string;
    expiresAt: string | null;
    maxDownloads: number | null;
    viewCount: number;
    downloadCount: number;
    isRevoked: boolean;
    createdAt: string | null;
    shareToken?: string;
    shareUrl?: string;
    /** 分享目标类型（文件夹分享支持新增后） */
    targetType?: "file" | "folder";
    /** target_type='folder' 时指向共享的 cloud_folders.id */
    folderId?: number | null;
    /** 合规警告已确认 */
    legalAck?: boolean;
    /** 内容审核告知单独确认（true 后管理员可受控预览该分享内容） */
    contentReviewAck?: boolean;
    /** 内容审核告知文案版本（确认留档） */
    contentReviewPolicyVersion?: string | null;
    moderationStatus?: "active" | "approved" | "banned";
    moderationReason?: string | null;
    moderationTime?: string | null;
    moderationBy?: string | null;
}

export interface CloudShareInfoResponse {
    fileName?: string;
    fileSize?: number;
    mimeType?: string;
    requiresCode: boolean;
    /** 提取码已通过（或无提取码）；false 时目标元数据/文件列表被隐藏 */
    authorized?: boolean;
    createdAt: string | null;
    expiresAt: string | null;
    /** 浏览器设备证明挑战（签名 + token 绑定 + 10 分钟时效） */
    challenge?: string;
    /** "file" | "folder"（文件夹分享公开面） */
    targetType?: "file" | "folder";
    /** folder 分享：共享文件夹名 */
    folderName?: string;
    /** folder 分享：递归全部存活文件（上限 2000） */
    files?: CloudSharePublicFile[];
    /** files 超过 2000 条时截断 */
    truncated?: boolean;
}

/** folder 分享公开面的单文件元数据（fileId=cloud_files.id，access 时携带） */
export interface CloudSharePublicFile {
    fileId: number;
    name: string;
    size: number;
    mimeType: string;
    /** 相对共享文件夹的路径，如 "a/b" */
    path: string;
}

export interface CloudAttestation {
    fp: string;
    ticket: string;
}

export interface CloudShareAccessResponse {
    url: string;
    viewMode: CloudViewMode;
    mimeType: string;
    fileName: string;
    fileSize: number;
    expiresIn: number;
}

// ── cloud_refs 引用（保存到我的云盘，非复制） ──

export interface RefItem {
    id: number;
    name: string;
    size: number;
    mimeType: string;
    folderId: number | null;
    /** 'alive' | 'dead'（dead = 原文件删除 / 来源分享被封禁等，不可预览） */
    status: "alive" | "dead";
    shareId: number;
    sourceUploadUuid: string;
    /** 实时原文件名（快照兜底） */
    sourceName: string | null;
    createdAt: string | null;
    isRef: true;
}

export interface RefListResponse {
    refs: RefItem[];
    total: number;
}

export interface SaveShareToDriveParams {
    token: string;
    /** 分享设置了提取码时必带（错 → 401/403 同既有语义） */
    code?: string;
    /** 保存进的目标文件夹，缺省 = 根目录 */
    targetFolderId?: number | null;
}

export interface SaveShareToDriveResponse {
    saved: number;
    /** folder 分享镜像建立的顶层文件夹 id */
    rootFolderId?: number | null;
}

/** GET /cloud/refs/:id/raw（经原对象 presign；失效 → 404「引用已失效」） */
export interface CloudRefRawResponse {
    url: string;
    viewMode: CloudViewMode;
    mimeType: string;
    fileName: string;
    fileSize: number;
    expiresIn: number;
}

/** 解析 app-cloud 公开端点的 {detail} 错误消息（401=需要/提取码错误 等） */
async function publicShareError(res: Response, fallback: string): Promise<string> {
    try {
        const parsed = JSON.parse(await res.text()) as { detail?: unknown };
        if (typeof parsed.detail === "string" && parsed.detail) return parsed.detail;
    } catch {}
    return fallback;
}

export function formatBytes(bytes: number): string {
    if (bytes === 0) return "0 B";
    if (!Number.isFinite(bytes) || bytes < 0) return "-";
    const k = 1024;
    // TB 必须在表内：SVIP 配额 1 TiB 级别，缺 TB 会显示 "1 undefined"
    const sizes = ["B", "KB", "MB", "GB", "TB", "PB"];
    const i = Math.min(Math.floor(Math.log(bytes) / Math.log(k)), sizes.length - 1);
    return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + " " + sizes[i];
}

/** 批量创建分享的逐项结果（后端没有多文件分享行：多选分享 = 每文件一条同配置分享） */
export interface CloudBulkShareCreated {
    uploadUuid: string;
    name: string;
    share: CloudShareView;
}

export interface CloudBulkShareFailed {
    uploadUuid: string;
    name: string;
    detail: string;
}

export interface CloudBulkShareResult {
    created: CloudBulkShareCreated[];
    failed: CloudBulkShareFailed[];
}

/** 单文件分享创建的共享实现（createShare / createShares 复用同一 snake→camel 映射）。 */
async function createFileShare(
    uploadUuid: string,
    data: CloudShareCreateParams,
): Promise<CloudShareView> {
    // app-cloud 返回 snake_case（share_url/share_token），必须转换，
    // 否则 share-dialog 拿到 undefined 生成无 token 的 /cloud/s/ 链接
    // （已导致 301 循环 + 限流 503）。
    const raw = await request<Record<string, unknown>>(`/cloud/video/${uploadUuid}/share`, {
        method: "POST",
        headers: getAuthHeaders(),
        body: JSON.stringify(data),
    });
    return snakeToCamel<CloudShareView>(raw);
}

/**
 * 顺序为每个文件创建同配置分享（提取码/有效期/下载上限/合规确认一致）。
 * 逐项隔离失败并返回明细，弹窗据此展示「复制每个链接」与逐文件重试。
 * onProgress 用于展示「正在创建 i/n」。
 */
async function createFileShares(
    files: { uploadUuid: string; name: string }[],
    data: CloudShareCreateParams,
    onProgress?: (done: number, total: number) => void,
): Promise<CloudBulkShareResult> {
    const created: CloudBulkShareCreated[] = [];
    const failed: CloudBulkShareFailed[] = [];
    for (let i = 0; i < files.length; i += 1) {
        const file = files[i];
        try {
            const share = await createFileShare(file.uploadUuid, data);
            created.push({ uploadUuid: file.uploadUuid, name: file.name, share });
        } catch (err) {
            failed.push({
                uploadUuid: file.uploadUuid,
                name: file.name,
                detail: err instanceof Error ? err.message : "创建失败",
            });
        }
        onProgress?.(i + 1, files.length);
    }
    return { created, failed };
}

export const cloudApi = {
    // ── Folders ──
    listFolders: async () => {
        const raw = await request<CloudFolderTreeResponse>("/cloud/folders", {
            headers: getAuthHeaders(),
        });
        return snakeToCamel<CloudFolderTreeResponse>(raw);
    },

    createFolder: (data: CloudFolderCreateParams) =>
        request<CloudFolderResponse>("/cloud/folders", {
            method: "POST",
            headers: getAuthHeaders(),
            body: JSON.stringify(data),
        }),

    updateFolder: (id: number, data: CloudFolderUpdateParams) =>
        request<CloudFolderResponse>(`/cloud/folders/${id}`, {
            method: "PATCH",
            headers: getAuthHeaders(),
            body: JSON.stringify(data),
        }),

    deleteFolder: (id: number, force = false) =>
        request<CloudFolderDeleteResponse>(`/cloud/folders/${id}?force=${force}`, {
            method: "DELETE",
            headers: getAuthHeaders(),
        }),

    // ── Videos ──
    listVideos: async (folderId?: number | null, page = 1, pageSize = 50, sort = "created_at", order = "desc") => {
        let url = `/cloud/videos?page=${page}&pageSize=${pageSize}&sort=${sort}&order=${order}`;
        if (folderId != null) url += `&folderId=${folderId}`;
        const raw = await request<CloudVideoListResponse>(url, { headers: getAuthHeaders() });
        return snakeToCamel<CloudVideoListResponse>(raw);
    },

    getVideoDetail: async (uploadUuid: string) => {
        const raw = await request<CloudVideoDetailResponse>(`/cloud/video/${uploadUuid}`, {
            headers: getAuthHeaders(),
        });
        return snakeToCamel<CloudVideoDetailResponse>(raw);
    },

    updateVideo: (uploadUuid: string, data: CloudVideoUpdateParams) =>
        request<CloudVideoDetailResponse>(`/cloud/video/${uploadUuid}`, {
            method: "PATCH",
            headers: getAuthHeaders(),
            body: JSON.stringify(data),
        }),

    deleteVideo: (uploadUuid: string) =>
        request<{ deleted: boolean; uploadUuid: string }>(`/cloud/video/${uploadUuid}`, {
            method: "DELETE",
            headers: getAuthHeaders(),
        }),

    /** 批量移入回收站（软删除；服务端逐项返回成功/失败，单文件端点保留） */
    batchDeleteVideos: async (uploadUuids: string[]) => {
        const raw = await request<CloudBatchOperationResponse>("/cloud/videos/batch-delete", {
            method: "POST",
            headers: getAuthHeaders(),
            body: JSON.stringify({ uuids: uploadUuids }),
        });
        return snakeToCamel<CloudBatchOperationResponse>(raw);
    },

    // ── Upload ──
    initUpload: (data: CloudUploadInitParams) =>
        request<CloudUploadInitResponse>("/cloud/upload/init", {
            method: "POST",
            headers: getAuthHeaders(),
            body: JSON.stringify(data),
        }),

    presignChunks: (uploadUuid: string, chunks: number[]) =>
        request<CloudUploadPresignResponse>(`/cloud/upload/${uploadUuid}/presign`, {
            method: "POST",
            headers: getAuthHeaders(),
            body: JSON.stringify({ chunks }),
        }),

    completeUpload: (uploadUuid: string, parts: CloudUploadPart[]) =>
        request<CloudUploadCompleteResponse>(`/cloud/upload/${uploadUuid}/complete`, {
            method: "POST",
            headers: getAuthHeaders(),
            body: JSON.stringify({ parts }),
        }),

    heartbeat: (sessionUuid: string) =>
        request<{ ack: boolean }>("/cloud/upload/heartbeat", {
            method: "POST",
            headers: getAuthHeaders(),
            body: JSON.stringify({ sessionUuid }),
        }),

    resumeUpload: (uploadUuid: string) =>
        request<CloudResumeResponse>(`/cloud/upload/${uploadUuid}/resume`, {
            method: "POST",
            headers: getAuthHeaders(),
        }),

    // ── Processing ──
    triggerProcess: (uploadUuid: string) =>
        request<CloudVideoProcessResponse>(`/cloud/video/${uploadUuid}/process`, {
            method: "POST",
            headers: getAuthHeaders(),
        }),

    reprocessVideo: (uploadUuid: string) =>
        request<CloudVideoReprocessResponse>(`/cloud/video/${uploadUuid}/reprocess`, {
            method: "POST",
            headers: getAuthHeaders(),
        }),

    getVideoStatus: (uploadUuid: string) =>
        request<CloudVideoStatusResponse>(`/cloud/video/${uploadUuid}/status`, {
            headers: getAuthHeaders(),
        }),

    getDocumentPreview: async (
        uploadUuid: string,
        offset: number = 0,
        limit: number = 5000,
    ) => {
        const params = new URLSearchParams({
            offset: String(offset),
            limit: String(limit),
        });
        const raw = await request<CloudDocumentPreviewResponse>(
            `/cloud/video/${uploadUuid}/preview?${params}`,
            { headers: getAuthHeaders() },
        );
        return snakeToCamel<CloudDocumentPreviewResponse>(raw);
    },

    // ── Office 文档预览（云盘 docx → 结构化文档块）──
    /**
     * 读取该云盘 docx 的结构化文档内容（纸张式正文预览，不生成页面截图）。
     * 成功返回 available 判别联合；404/503 按 client 既有约定抛错（含 status）。
     */
    getOfficeDocument: async (uploadUuid: string) => {
        const params = new URLSearchParams({ upload_uuid: uploadUuid });
        const raw = await request<CloudOfficeDocumentResponse>(
            `/chat/office/document?${params.toString()}`,
            { headers: getAuthHeaders() },
        );
        return snakeToCamel<CloudOfficeDocumentResponse>(raw);
    },

    // ── Original file (raw) ──
    getHls: async (uploadUuid: string) => {
        const raw = await request<CloudHlsResponse>(`/cloud/video/${uploadUuid}/hls`, {
            headers: getAuthHeaders(),
        });
        return snakeToCamel<CloudHlsResponse>(raw);
    },

    /** Requeue a failed HLS packaging job (returns the same descriptor shape). */
    retryHls: async (uploadUuid: string) => {
        const raw = await request<CloudHlsResponse>(`/cloud/video/${uploadUuid}/hls/retry`, {
            method: "POST",
            headers: getAuthHeaders(),
        });
        return snakeToCamel<CloudHlsResponse>(raw);
    },

    getRawFile: async (uploadUuid: string) => {
        const raw = await request<CloudRawFileResponse>(
            `/cloud/video/${uploadUuid}/raw`,
            { headers: getAuthHeaders() },
        );
        return snakeToCamel<CloudRawFileResponse>(raw);
    },

    // ── Quota / Search / Trash / Share (app-cloud) ──
    getQuota: async () => {
        const raw = await request<CloudQuotaResponse>("/cloud/quota", { headers: getAuthHeaders() });
        return snakeToCamel<CloudQuotaResponse>(raw);
    },

    searchFiles: async (q: string) => {
        const raw = await request<{ results: CloudVideoItem[]; total: number }>(
            `/cloud/search?q=${encodeURIComponent(q)}`,
            { headers: getAuthHeaders() },
        );
        return snakeToCamel<{ results: CloudVideoItem[]; total: number }>(raw);
    },

    // ── AI 摘要 / 语义检索 / 相似文件 ──
    /** 单文件 AI 摘要（无摘要时 available=false，不报错）。 */
    getSummary: async (uploadUuid: string) => {
        const raw = await request<CloudSummaryResponse>(
            `/cloud/video/${uploadUuid}/summary`,
            { headers: getAuthHeaders() },
        );
        return snakeToCamel<CloudSummaryResponse>(raw);
    },

    /**
     * 语义/混合检索。folderId 有值时只在该文件夹（含子文件夹）内检索；
     * 语义后端不可用时返回 503（调用方降级为文件名搜索）。
     */
    searchSemantic: async (params: { q: string; folderId?: number | null; limit?: number }) => {
        const qs = new URLSearchParams({ q: params.q });
        if (params.folderId != null) qs.set("folderId", String(params.folderId));
        if (params.limit != null) qs.set("limit", String(params.limit));
        const raw = await request<SemanticSearchResponse>(
            `/cloud/search/semantic?${qs.toString()}`,
            { headers: getAuthHeaders() },
        );
        return snakeToCamel<SemanticSearchResponse>(raw);
    },

    /** 与指定文件内容相似的其他文件（排除自身）。 */
    getSimilar: async (uploadUuid: string, limit = 5) => {
        const raw = await request<SimilarResponse>(
            `/cloud/video/${uploadUuid}/similar?limit=${limit}`,
            { headers: getAuthHeaders() },
        );
        return snakeToCamel<SimilarResponse>(raw);
    },

    listTrash: async () => {
        const raw = await request<CloudTrashResponse>("/cloud/trash", { headers: getAuthHeaders() });
        return snakeToCamel<CloudTrashResponse>(raw);
    },

    restoreTrash: (uploadUuid: string) =>
        request<{ restored: boolean }>(`/cloud/trash/${uploadUuid}/restore`, {
            method: "POST",
            headers: getAuthHeaders(),
        }),

    purgeTrashItem: (uploadUuid: string) =>
        request<{ purged: boolean }>(`/cloud/trash/${uploadUuid}`, {
            method: "DELETE",
            headers: getAuthHeaders(),
        }),

    emptyTrash: () =>
        request<{ purged: number }>("/cloud/trash", {
            method: "DELETE",
            headers: getAuthHeaders(),
        }),

    /** 批量恢复回收站文件（逐项返回成功/失败） */
    batchRestoreTrash: async (uploadUuids: string[]) => {
        const raw = await request<CloudBatchOperationResponse>("/cloud/trash/batch-restore", {
            method: "POST",
            headers: getAuthHeaders(),
            body: JSON.stringify({ uuids: uploadUuids }),
        });
        return snakeToCamel<CloudBatchOperationResponse>(raw);
    },

    /** 批量彻底删除回收站文件（不可恢复；逐项返回成功/失败） */
    batchPurgeTrash: async (uploadUuids: string[]) => {
        const raw = await request<CloudBatchOperationResponse>("/cloud/trash/batch-purge", {
            method: "POST",
            headers: getAuthHeaders(),
            body: JSON.stringify({ uuids: uploadUuids }),
        });
        return snakeToCamel<CloudBatchOperationResponse>(raw);
    },

    createShare: createFileShare,

    /** 多选分享：逐文件创建同配置分享（顺序执行，部分失败可逐项重试）。 */
    createShares: createFileShares,

    listShares: async (uploadUuid: string) => {
        const raw = await request<{ shares: CloudShareView[]; total: number }>(
            `/cloud/video/${uploadUuid}/shares`,
            { headers: getAuthHeaders() },
        );
        return snakeToCamel<{ shares: CloudShareView[]; total: number }>(raw);
    },

    revokeShare: (shareId: number) =>
        request<{ revoked: boolean }>(`/cloud/shares/${shareId}`, {
            method: "DELETE",
            headers: getAuthHeaders(),
        }),

    /** 重设提取码（链接与 token 不变，仅换码）—— 解决"忘记提取码" */
    updateShareCode: (shareId: number, code: string) =>
        request<{ updated: boolean }>(`/cloud/shares/${shareId}/code`, {
            method: "PATCH",
            headers: getAuthHeaders(),
            body: JSON.stringify({ code }),
        }),

    // ── Folder share（属主侧）──
    /** 对文件夹创建分享（合规警告前置：data.legalAck 必须 true，否则 422） */
    createFolderShare: async (folderId: number, data: CloudShareCreateParams) => {
        const raw = await request<Record<string, unknown>>(`/cloud/folders/${folderId}/share`, {
            method: "POST",
            headers: getAuthHeaders(),
            body: JSON.stringify(data),
        });
        return snakeToCamel<CloudShareView>(raw);
    },

    listFolderShares: async (folderId: number) => {
        const raw = await request<{ shares: CloudShareView[]; total: number }>(
            `/cloud/folders/${folderId}/shares`,
            { headers: getAuthHeaders() },
        );
        return snakeToCamel<{ shares: CloudShareView[]; total: number }>(raw);
    },

    // ── cloud_refs 引用面（保存到我的云盘 = 引用，非复制）──
    /** 把公开分享保存为引用（未复制对象、不计配额）。folder 分享 → 镜像建文件夹 + 每文件一行。 */
    saveShareToDrive: async (data: SaveShareToDriveParams) => {
        const raw = await request<SaveShareToDriveResponse>("/cloud/refs", {
            method: "POST",
            headers: getAuthHeaders(),
            body: JSON.stringify(data),
            // 该端点用 401 表示「分享需要提取码」（与 public access 语义一致），
            // 不是登录过期；不能让通用 request() 清掉会话。页面会处理该状态。
            preserveAuthOn401: true,
        });
        return snakeToCamel<SaveShareToDriveResponse>(raw);
    },

    /** 当前用户在指定文件夹下的引用列表（folderId 缺省 = 根目录） */
    listRefs: async (folderId?: number | null) => {
        const url = folderId != null ? `/cloud/refs?folderId=${folderId}` : "/cloud/refs";
        const raw = await request<RefListResponse>(url, { headers: getAuthHeaders() });
        return snakeToCamel<RefListResponse>(raw);
    },

    /** 删除引用（uid 校验软删；只动引用，原文件/原文件夹不受影响） */
    deleteRef: (id: number) =>
        request<{ deleted: boolean }>(`/cloud/refs/${id}`, {
            method: "DELETE",
            headers: getAuthHeaders(),
        }),

    /** 引用原对象 presign URL（失效 → 404「引用已失效」；download=1 触发下载 disposition） */
    rawRefFile: async (id: number, download = false) => {
        const raw = await request<CloudRefRawResponse>(
            `/cloud/refs/${id}/raw${download ? "?download=1" : ""}`,
            { headers: getAuthHeaders() },
        );
        return snakeToCamel<CloudRefRawResponse>(raw);
    },

    // ── Public share endpoints（/cloud/s/*，匿名访客）──
    // 必须同源相对路径：分享页访客来自任意域名/IP（链接用 SHARE_DOMAIN 生成），
    // request() 的 API_BASE_URL 是构建期固化的部署地址，远程访客会打到自己
    // 的 localhost。X-Requested-With 让 nginx 把 XHR 分发到 app-cloud。
    getSharedInfo: async (token: string, code?: string) => {
        const qs = code && code.trim() ? `?code=${encodeURIComponent(code.trim())}` : "";
        const res = await fetch(`${API_PREFIX}/cloud/s/${encodeURIComponent(token)}${qs}`, {
            headers: { "X-Requested-With": "XMLHttpRequest" },
        });
        if (!res.ok) {
            throw new Error(await publicShareError(res, "分享不存在或已失效"));
        }
        return (await res.json()) as CloudShareInfoResponse;
    },

    attestShared: async (token: string, body: { challenge: string; fingerprint: string }) => {
        const res = await fetch(`${API_PREFIX}/cloud/s/${encodeURIComponent(token)}/attest`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "X-Requested-With": "XMLHttpRequest",
            },
            body: JSON.stringify(body),
        });
        if (!res.ok) {
            throw new Error(await publicShareError(res, "设备证明失败"));
        }
        return (await res.json()) as { ticket: string; expiresIn: number };
    },

    accessShared: async (
        token: string,
        body: { code?: string; download?: boolean },
        attest?: CloudAttestation,
    ) => {
        const res = await fetch(`${API_PREFIX}/cloud/s/${encodeURIComponent(token)}/access`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "X-Requested-With": "XMLHttpRequest",
                // 设备证明票据（attest 签发，绑定 token + 指纹，15 分钟时效）
                ...(attest ? { "X-Fp": attest.fp, "X-Ticket": attest.ticket } : {}),
            },
            body: JSON.stringify(body),
        });
        if (!res.ok) {
            throw new Error(await publicShareError(res, "请求失败"));
        }
        return (await res.json()) as CloudShareAccessResponse;
    },

    // ── Helper: chunked upload ──
    /** Upload a file to the cloud drive with chunked multipart upload */
    uploadFile: async (
        file: File,
        folderId: number | null,
        onProgress?: (pct: number) => void,
    ): Promise<CloudUploadCompleteResponse> => {
        // 1. Init
        const init = await cloudApi.initUpload({
            filename: file.name,
            fileSize: file.size,
            mimeType: file.type || "application/octet-stream",
            folderId,
            lazyPresign: true,
        });

        // 2. Upload each chunk to MinIO with real-time byte progress via XHR
        const parts: CloudUploadPart[] = [];
        const heartbeatInterval = setInterval(() => {
            cloudApi.heartbeat(init.sessionUuid).catch(() => {});
        }, 60_000);

        try {
            let totalUploaded = 0;
            const uploadChunk = async (chunk: CloudPresignedUrlItem) => {
                const start = chunk.chunkIndex * init.chunkSize;
                const end = Math.min(start + chunk.chunkSize, file.size);
                const blob = file.slice(start, end);

                await new Promise<void>((resolve, reject) => {
                    const xhr = new XMLHttpRequest();
                    xhr.open("PUT", chunk.url);
                    // Edge Lua upload guard validates the session before proxying
                    // the bytes to MinIO (presigned URL still authorizes MinIO).
                    const authHeader = getAuthHeaders();
                    if (authHeader.Authorization) {
                        xhr.setRequestHeader("Authorization", authHeader.Authorization);
                    }
                    // Track real-time bytes uploaded within this chunk
                    xhr.upload.onprogress = (e) => {
                        if (e.lengthComputable) {
                            const uploaded = totalUploaded + e.loaded;
                            const pct = Math.round((uploaded / file.size) * 100);
                            onProgress?.(pct);
                        }
                    };
                    xhr.onload = () => {
                        if (xhr.status >= 200 && xhr.status < 300) {
                            const etag = xhr.getResponseHeader("ETag") ?? "";
                            parts.push({ PartNumber: chunk.chunkIndex + 1, ETag: etag });
                            totalUploaded += blob.size;
                            resolve();
                        } else {
                            reject(new Error(`Chunk ${chunk.chunkIndex} upload failed: ${xhr.status}`));
                        }
                    };
                    xhr.onerror = () => reject(new Error(`Chunk ${chunk.chunkIndex} network error`));
                    xhr.ontimeout = () => reject(new Error(`Chunk ${chunk.chunkIndex} timeout`));
                    xhr.send(blob);
                });
            };

            // New backends return no URLs from init; sign 32 chunks at a time.
            // Older backends still return all URLs, so keep that path working.
            if (init.presignedUrls.length > 0) {
                for (const chunk of init.presignedUrls) {
                    await uploadChunk(chunk);
                }
            } else {
                const BATCH = 32;
                for (let startIndex = 0; startIndex < init.chunkCount; startIndex += BATCH) {
                    const indices: number[] = [];
                    const endIndex = Math.min(startIndex + BATCH, init.chunkCount);
                    for (let i = startIndex; i < endIndex; i++) {
                        indices.push(i);
                    }
                    const batch = await cloudApi.presignChunks(init.uploadUuid, indices);
                    for (const chunk of batch.chunks) {
                        await uploadChunk(chunk);
                    }
                }
            }
        } finally {
            clearInterval(heartbeatInterval);
        }

        // 3. Complete
        return cloudApi.completeUpload(init.uploadUuid, parts);
    },
};
