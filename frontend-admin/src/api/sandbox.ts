// 沙箱管理 API：前端只与 app-admin 代理的 /api/sandbox/* 交互。
//
// 组件禁止直接 fetch —— 全部经 ../api/client 的 request/post/qs：
//   · session cookie 鉴权（credentials: include）、401 统一清态跳登录；
//   · 错误契约 {detail: string} 由 client 转成 ApiError（message 即 detail）；
//   · uid 是 bigint（> 2^53），client 在 JSON.parse 前把 ≥16 位数字字面量保留为
//     字符串，故类型为 number | string，仅用于展示/查询串，不做数值运算。

import { post, qs, request } from "./client";

/** uid 运行时可能是 number 或 string（见文件头 bigint 说明）。 */
export type SandboxUid = number | string;

/** 统一分页响应（page 从 1 起、pageSize 1..100，默认 20）。 */
export interface SandboxPaged<T> {
  items: T[];
  total: number;
  page?: number;
  pageSize?: number;
}

// ---------------------------------------------------------------------------
// 概览
// ---------------------------------------------------------------------------

/** 租约状态计数（状态机：creating→ready→busy→idle→releasing→terminated/failed）。 */
export interface SandboxLeaseCounts {
  creating: number;
  ready: number;
  busy: number;
  idle: number;
  releasing: number;
  terminated: number;
  failed: number;
  total: number;
}

/** 执行状态计数（注意：终端超时状态在控制层是 "timeout"，概览计数键为 timed_out）。 */
export interface SandboxExecutionCounts {
  queued: number;
  running: number;
  succeeded: number;
  failed: number;
  timed_out: number;
  canceled: number;
  total: number;
}

export interface SandboxOverview {
  leases: SandboxLeaseCounts;
  executions: SandboxExecutionCounts;
  last24h: { executions: number; failures: number };
  quotaEnabled: boolean;
}

// ---------------------------------------------------------------------------
// 执行记录
// ---------------------------------------------------------------------------

export interface SandboxExecutionItem {
  id: string;
  uid: SandboxUid;
  projectId: string;
  language: string;
  /** queued / running / succeeded / failed / timeout / canceled */
  status: string;
  exitCode?: number | null;
  durationMs?: number | null;
  leaseId: string;
  errorCode?: string;
  createdAt: string;
  startedAt?: string | null;
  finishedAt?: string | null;
  artifactCount?: number;
  artifactBytes?: number;
  /** 截断预览（控制层 previewBytes 上限；不含完整代码正文） */
  stdoutPreview?: string;
  stderrPreview?: string;
}

/** 产物元数据（对象字节在 MinIO；前端只展示元信息，不提供下载）。 */
export interface SandboxArtifactItem {
  id?: string;
  name: string;
  sizeBytes?: number;
  sha256?: string;
  contentType?: string;
  createdAt?: string;
}

/** 审计记录（沙箱控制层 audit；与后台自身审计日志是两套，双留痕）。 */
export interface SandboxAuditItem {
  id: string;
  uid: SandboxUid;
  action: string;
  /** 动作发起者：agent / user / system / admin（控制层 1.0.19 起写入） */
  actor?: string;
  executionId?: string;
  leaseId?: string;
  projectId?: string;
  image?: string;
  outcome?: string;
  durationMs?: number | null;
  exitCode?: number | null;
  detail?: string;
  requestId?: string;
  createdAt: string;
}

/**
 * 执行详情 = 列表视图 + 产物元数据 + 审计时间线。
 * 接口约定只要求「预览、产物元数据、审计事件」，未固定后两者字段名：这里同时接受
 * audit / events 两种上游命名，避免与并行落地的 Go handler 命名不一致时页面空白。
 */
export interface SandboxExecutionDetail extends SandboxExecutionItem {
  artifacts?: SandboxArtifactItem[];
  audit?: SandboxAuditItem[];
  events?: SandboxAuditItem[];
}

// ---------------------------------------------------------------------------
// 租约
// ---------------------------------------------------------------------------

export interface SandboxLeaseItem {
  id: string;
  uid: SandboxUid;
  projectId: string;
  purpose: string;
  state: string;
  runtime: string;
  runtimeId: string;
  createdAt: string;
  expiresAt: string;
  lastUsedAt: string;
}

// ---------------------------------------------------------------------------
// 配额 / 配置
// ---------------------------------------------------------------------------

/** 四个固定配额维度（与 app-sandbox config.QuotaKinds 一致；-1 表示不限）。 */
export interface SandboxQuotaLimits {
  academic_run?: number;
  sandbox_concurrent?: number;
  sandbox_cpu_seconds?: number;
  sandbox_artifact_bytes?: number;
}

export interface SandboxQuotaView {
  uid: SandboxUid;
  /** 业务本地日期 YYYY-MM-DD */
  day: string;
  executions: number;
  cpuMillis: number;
  artifactBytes: number;
  /** free / vip / svip */
  tier: string;
  limits: SandboxQuotaLimits;
}

/** 运行时配置只读摘要（控制层 /internal/admin/config；字段全部可选以容错）。 */
export interface SandboxConfigView {
  runtime?: string;
  image?: string;
  resources?: { cpu?: string; memory?: string };
  leaseTtlSeconds?: number;
  admission?: {
    maxConcurrent?: number;
    maxPerUid?: number;
    queueSize?: number;
    queueTimeoutMs?: number;
  };
  quotaEnabled?: boolean;
}

// ---------------------------------------------------------------------------
// 查询参数
// ---------------------------------------------------------------------------

/** 查询串参数：带索引签名以便直接交给 client 的 qs()。 */
export interface SandboxExecutionQuery {
  uid?: string;
  projectId?: string;
  status?: string;
  /** RFC3339 时间（起/止） */
  from?: string;
  to?: string;
  page?: number;
  pageSize?: number;
  [key: string]: string | number | undefined;
}

export interface SandboxLeaseQuery {
  uid?: string;
  state?: string;
  page?: number;
  pageSize?: number;
  [key: string]: string | number | undefined;
}

export interface SandboxAuditQuery {
  uid?: string;
  action?: string;
  from?: string;
  to?: string;
  page?: number;
  pageSize?: number;
  [key: string]: string | number | undefined;
}


// ---------------------------------------------------------------------------
// 依赖管理（智能沙箱，docs/smart-sandbox.md §4/§5）
//
// 上游 app-sandbox 的 packages/storage 视图统一 snake_case；app-admin 只做
// 透传，所以这里的类型直接按控制层字段命名。字段全部可选/可空：更新版本的
// 控制层新增字段无需前端改动，旧版本缺字段时表格显示 "-"。
// ---------------------------------------------------------------------------

/** 已安装包（来自 active build 的解析结果）。 */
export interface SandboxInstalledPackage {
  name: string;
  version?: string;
  size_bytes?: number;
  source?: string;
  installed_at?: string | null;
  build_id?: string;
}

/** 当前生效的包层（单行 manifest）。 */
export interface SandboxActiveLayer {
  build_id?: string;
  subpath?: string;
  python_version?: string;
  activated_at?: string | null;
  package_count?: number;
  total_size_bytes?: number;
  specs?: string[];
}

/** 包层卷容量状态。 */
export interface SandboxPackageLayerStatus {
  volume?: string;
  max_bytes?: number;
  used_bytes?: number;
}

/** GET /api/sandbox/packages。 */
export interface SandboxPackagesView {
  active?: SandboxActiveLayer | null;
  packages?: SandboxInstalledPackage[];
  layer?: SandboxPackageLayerStatus;
}

/** 缺失依赖事件（被拦截的安装尝试 / ModuleNotFoundError 归并）。 */
export interface SandboxPackageEvent {
  name?: string;
  module?: string;
  /** blocked_install | import_error */
  source?: string;
  count?: number;
  first_seen_at?: string | null;
  last_seen_at?: string | null;
  sample_uid?: SandboxUid | null;
  sample_purpose?: string;
  sample_execution_id?: string;
}

export interface SandboxPackageEventList {
  items?: SandboxPackageEvent[];
  total?: number;
}

/** 解析结果里的一行依赖（name/version/size 由解析器给出）。 */
export interface SandboxResolvedPackage {
  name: string;
  version?: string;
  size_bytes?: number;
  source?: string;
}

/** 解析结果（dry-run）：依赖树 + 冲突 + 体积。 */
export interface SandboxResolvedTree {
  packages?: SandboxResolvedPackage[];
  conflicts?: string[];
  total_size_bytes?: number;
  python?: string;
}

/** 解析/安装任务（kind=resolve|install）。 */
export interface SandboxPackageJob {
  id: string;
  /** resolve | install */
  kind?: string;
  specs?: string[];
  /** queued | resolving | installing | published | failed */
  status?: string;
  stage?: string;
  resolved?: SandboxResolvedTree | null;
  log?: string;
  volume_subpath?: string;
  python_version?: string;
  created_by?: string;
  created_at?: string | null;
  started_at?: string | null;
  finished_at?: string | null;
  error?: string;
}

export interface SandboxPackageJobList {
  items?: SandboxPackageJob[];
  total?: number;
  limit?: number;
}

/** POST resolve/install 的上游返回（兼容 snake_case 与 camelCase）。 */
export interface SandboxPackageJobStarted {
  job_id?: string;
  jobId?: string;
}

/** 包搜索命中（GET /api/sandbox/packages/search）。 */
export interface SandboxPackageSearchHit {
  name: string;
  /** 上游若顺带返回摘要则展示；契约只保证 name 必填。 */
  summary?: string;
}

/** 包搜索响应：index_ready=false 表示索引尚未就绪（可降级手填 spec）。 */
export interface SandboxPackageSearchResult {
  items: SandboxPackageSearchHit[];
  /** 实际生效的查询词（后端可能做归一化）。 */
  query: string;
  total: number;
  /** 搜索索引是否可用；false 时仍可能返回缓存/空结果。 */
  index_ready: boolean;
}

/** 包版本响应（GET /api/sandbox/packages/versions）。 */
export interface SandboxPackageVersions {
  name: string;
  /** 最新版本（"最新（自动）"的展示值；为空表示上游未知）。 */
  latest_version?: string;
  summary?: string;
  versions?: string[];
}

/** 解析预览请求：只接受包名/版本约束，依赖由后端解析。 */
export interface SandboxPackageResolveRequest {
  specs: string[];
  python?: string;
}

export interface SandboxPackageInstallRequest {
  specs: string[];
  note?: string;
}

// ---------------------------------------------------------------------------
// 存储管理
// ---------------------------------------------------------------------------

/** 工作区/产物汇总的一段计数。 */
export interface SandboxStorageCounts {
  count?: number;
  used_bytes?: number;
  pinned?: number;
  expiring_soon?: number;
  cleanup_pending?: number;
}

export interface SandboxStorageTiers {
  free?: number;
  vip?: number;
  svip?: number;
}

/** GET /api/sandbox/storage/overview（配额按会员档位；无单一总额字段）。 */
export interface SandboxStorageOverview {
  workspaces?: SandboxStorageCounts;
  artifacts?: SandboxStorageCounts;
  workspace_quota_by_tier?: SandboxStorageTiers;
  artifact_quota_by_tier?: SandboxStorageTiers;
  ttl?: {
    workspace_seconds?: number;
    artifacts_by_tier?: SandboxStorageTiers;
  };
  config?: {
    workspace_enabled?: boolean;
    backend?: string;
    sweep_interval_seconds?: number;
    artifact_sweep_interval_seconds?: number;
    orphan_dry_run?: boolean;
  };
}

/** 每 uid 工作区用量。 */
export interface SandboxWorkspaceItem {
  uid: SandboxUid;
  volume_name?: string;
  /** pvc | host */
  backend?: string;
  /** active | cleanup_pending | empty | failed */
  state?: string;
  used_bytes?: number;
  last_access_at?: string | null;
  last_write_at?: string | null;
  expires_at?: string | null;
  pinned?: boolean;
  created_at?: string | null;
  updated_at?: string | null;
}

export interface SandboxWorkspaceList {
  items?: SandboxWorkspaceItem[];
  total?: number;
  limit?: number;
}

/** 产物明细（只有元数据；后台不提供下载）。 */
export interface SandboxStorageArtifact {
  id?: string;
  uid?: SandboxUid;
  name?: string;
  object_key?: string;
  size_bytes?: number;
  sha256?: string;
  content_type?: string;
  execution_id?: string;
  created_at?: string | null;
  expires_at?: string | null;
  pinned?: boolean;
  last_access_at?: string | null;
}

export interface SandboxArtifactList {
  /** 控制层汇总：count / used_bytes / pinned / expiring_soon（无 bytes 字段）。 */
  summary?: {
    count?: number;
    used_bytes?: number;
    pinned?: number;
    expiring_soon?: number;
  };
  items?: SandboxStorageArtifact[];
  total?: number;
  limit?: number;
}

/** POST /api/sandbox/storage/artifacts/purge：uid / before 至少一个。 */
export interface SandboxArtifactPurgeRequest {
  uid?: SandboxUid;
  before?: string;
  /** 仅写后台审计，不转发上游 */
  reason?: string;
}

/** 工作区排序：used_bytes（默认，降序）| last_access_at | expires_at */
export type SandboxWorkspaceSort = "used_bytes" | "last_access_at" | "expires_at";
/** 产物排序：created_at（默认降序）| size_bytes | expires_at */
export type SandboxArtifactSort = "created_at" | "size_bytes" | "expires_at";

// ---------------------------------------------------------------------------
// 运维终端（ADMIN ONLY）
//
// 控制层只允许连接「活跃且已有运行时沙箱 ID」的租约；一次请求执行一条 shell
// 命令（无 PTY）。stdout/stderr 各截断 64 KiB，timeout 默认 15s、最大 30s。
// 代理会把上游 4xx 的 {detail} 原样回显，页面据此展示中文错误。
// ---------------------------------------------------------------------------

/** 可连接沙箱（GET /api/sandbox/console/targets 的 items[]）。 */
export interface SandboxConsoleTarget {
  lease_id: string;
  uid: SandboxUid;
  project_id?: string;
  purpose?: string;
  /** ready / idle / busy */
  state: string;
  runtime_id: string;
  created_at?: string;
  expires_at?: string;
  last_used_at?: string;
}

export interface SandboxConsoleTargets {
  items: SandboxConsoleTarget[];
}

/** POST /api/sandbox/console/exec 请求（前端 camelCase → 上游 snake_case）。 */
export interface SandboxConsoleExecRequest {
  leaseId: string;
  command: string;
  /** 终端虚拟当前目录（绝对路径；缺省 /workspace），用于跨命令保持 cd */
  cwd?: string;
  /** 1..30；缺省/0 = 控制层默认 15s */
  timeoutSeconds?: number;
}

/** 命令执行结果；truncated 表示 stdout/stderr 任一被截断。 */
export interface SandboxConsoleExecResult {
  lease_id: string;
  runtime_id: string;
  command: string;
  /** 执行后的虚拟当前目录（控制层返回的 PWD） */
  cwd: string;
  stdout: string;
  stderr: string;
  exit_code: number;
  /** true = execd 未返回 execution_complete（常见于非零退出），退出码未知 */
  incomplete: boolean;
  timed_out: boolean;
  duration_ms: number;
  truncated: boolean;
}

// ---------------------------------------------------------------------------
// API
// ---------------------------------------------------------------------------

/** app-admin 代理端点（viewer 可读；cancel/release 仅 admin，由后端 403 兜底）。 */
export const sandboxApi = {
  overview: () => request<SandboxOverview>("/api/sandbox/overview"),
  config: () => request<SandboxConfigView>("/api/sandbox/config"),

  executions: (params: SandboxExecutionQuery) =>
    request<SandboxPaged<SandboxExecutionItem>>(`/api/sandbox/executions${qs(params)}`),
  execution: (id: string) =>
    request<SandboxExecutionDetail>(`/api/sandbox/executions/${encodeURIComponent(id)}`),
  cancelExecution: (id: string) =>
    post<void>(`/api/sandbox/executions/${encodeURIComponent(id)}/cancel`),

  leases: (params: SandboxLeaseQuery) =>
    request<SandboxPaged<SandboxLeaseItem>>(`/api/sandbox/leases${qs(params)}`),
  releaseLease: (id: string) => post<void>(`/api/sandbox/leases/${encodeURIComponent(id)}/release`),

  quota: (params: { uid: string; day?: string }) =>
    request<SandboxQuotaView>(`/api/sandbox/quota${qs(params)}`),

  audit: (params: SandboxAuditQuery) =>
    request<SandboxPaged<SandboxAuditItem>>(`/api/sandbox/audit${qs(params)}`),

  // —— 依赖管理（viewer 可读；resolve/install/rollback 仅 admin） ——
  packages: () => request<SandboxPackagesView>("/api/sandbox/packages"),
  /** 包名搜索（min 2 字符由调用方保证；5xx/502/503 = 搜索索引加载失败/不可用）。 */
  packageSearch: (params: { q: string; limit?: number }) =>
    request<SandboxPackageSearchResult>(`/api/sandbox/packages/search${qs(params)}`),
  /** 包版本列表（名称即 PyPI 包名，如 python-docx）。 */
  packageVersions: (name: string) =>
    request<SandboxPackageVersions>(`/api/sandbox/packages/versions${qs({ name })}`),
  packageEvents: (params: { limit?: number; source?: string }) =>
    request<SandboxPackageEventList>(`/api/sandbox/packages/events${qs(params)}`),
  packageJobs: (params: { limit?: number }) =>
    request<SandboxPackageJobList>(`/api/sandbox/packages/jobs${qs(params)}`),
  packageJob: (id: string) =>
    request<SandboxPackageJob>(`/api/sandbox/packages/jobs/${encodeURIComponent(id)}`),
  resolvePackages: (body: SandboxPackageResolveRequest) =>
    post<SandboxPackageJobStarted>("/api/sandbox/packages/resolve", body),
  installPackages: (body: SandboxPackageInstallRequest) =>
    post<SandboxPackageJobStarted>("/api/sandbox/packages/install", body),
  rollbackPackages: (buildId: string, reason?: string) =>
    post<void>("/api/sandbox/packages/rollback", { buildId, reason: reason || undefined }),

  // —— 存储管理（viewer 可读；purge 仅 admin） ——
  storageOverview: () => request<SandboxStorageOverview>("/api/sandbox/storage/overview"),
  storageWorkspaces: (params: {
    limit?: number;
    sort?: SandboxWorkspaceSort;
    state?: string;
  }) => request<SandboxWorkspaceList>(`/api/sandbox/storage/workspaces${qs(params)}`),
  purgeWorkspace: (uid: SandboxUid, reason?: string) =>
    post<void>(`/api/sandbox/storage/workspaces/${encodeURIComponent(String(uid))}/purge`, {
      reason: reason || undefined,
    }),
  storageArtifacts: (params: {
    uid?: SandboxUid;
    limit?: number;
    sort?: SandboxArtifactSort;
  }) => request<SandboxArtifactList>(`/api/sandbox/storage/artifacts${qs(params)}`),
  purgeArtifacts: (body: SandboxArtifactPurgeRequest) =>
    post<{ deleted?: number }>("/api/sandbox/storage/artifacts/purge", body),

  // —— 运维终端（ADMIN ONLY；viewer 由后端 403 兜底，页面不发请求） ——
  consoleTargets: () => request<SandboxConsoleTargets>("/api/sandbox/console/targets"),
  consoleExec: (body: SandboxConsoleExecRequest, signal?: AbortSignal) =>
    request<SandboxConsoleExecResult>("/api/sandbox/console/exec", {
      method: "POST",
      body: JSON.stringify({
        lease_id: body.leaseId,
        command: body.command,
        cwd: body.cwd || undefined,
        timeout_seconds: body.timeoutSeconds || undefined,
      }),
      signal,
    }),
};