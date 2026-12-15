/**
 * 学术科研 API - 科研工作台（plan/1.0.17 Phase 2）.
 *
 * 后端契约：app-ts src/transport/http/routes/academic.ts（经 APISIX → app-ts）。
 * 鉴权由网关注入 X-Uid，前端只带 session_token 的 Bearer 头；所有 JSON 均为
 * camelCase，错误体统一 { detail }（沿用 ./client 的 sanitizeError）。
 *
 * 本文件是唯一允许出现 /academic 端点的地方：组件只 import academicApi 与类型，
 * 不得自行 fetch（frontendv2 强制约束，见根 AGENTS.md §2.4）。
 */
import { API_BASE_URL, getAuthHeaders, request, requestErrorStatus } from "./client";
import { API_PREFIX } from "./prefix";

// ---------------------------------------------------------------------------
// 基础枚举
// ---------------------------------------------------------------------------

/** 科研流程六阶段（顺序即进度语义）。 */
export type AcademicStage =
    | "topic"
    | "design"
    | "advise"
    | "experiment"
    | "writing"
    | "submission";

/** 阶段状态机：locked → active → submitted → approved → frozen（rework 回 active）。 */
export type AcademicStageStatus = "locked" | "active" | "submitted" | "approved" | "frozen";

/**
 * 项目自动模式：off=全手动；assist=带 autoRule 的计划任务可自动打勾但不自动推进；
 * auto=门禁就绪时自动把当前阶段置为「待确认」并推进下一阶段。approved 永远人工。
 */
export type AcademicAutoMode = "off" | "assist" | "auto";

/** 成果类型：期刊论文 / 学位论文 / 基金申请。 */
export type AcademicPaperType = "journal" | "thesis" | "fund";

/** 写作文档类型。 */
export type AcademicDocumentKind =
    | "proposal"
    | "plan"
    | "draft"
    | "revision"
    | "cover_letter"
    | "custom";

/** 事件发起者：用户本人或代为操作的 agent。 */
export type AcademicActor = "user" | "agent";

/** 文献检索源（auto = Crossref 优先、OpenAlex 兜底）。 */
export type AcademicLiteratureSearchSource = "auto" | "crossref" | "openalex" | "arxiv";

// ---------------------------------------------------------------------------
// 项目
// ---------------------------------------------------------------------------

export type AcademicApprovalKind = "experiment" | "submission";
export type AcademicApprovalStatus = "pending" | "approved" | "rejected";

export interface AcademicApproval {
    id: string;
    projectId: string;
    kind: AcademicApprovalKind;
    status: AcademicApprovalStatus;
    note?: string;
    requestedAt: number;
    decidedAt?: number;
    decisionNote?: string;
}

export interface AcademicStageState {
    status: AcademicStageStatus;
    updatedAt: number;
    /** 自由备注（阶段确认说明 / 回退原因） */
    note?: string;
}

/** 计划任务的自动打勾规则事件（后端 gate 服务按交付物求值）。 */
export type AcademicAutoRuleEvent =
    | "manuscript.section_saved"
    | "academic.run_recorded"
    | "literature.verified"
    | "validation.passed";

/** 自动打勾规则：sectionKey 限定章节；minRuns 限定运行/文献核验数量。 */
export interface AcademicAutoRule {
    event: AcademicAutoRuleEvent;
    match?: { sectionKey?: string; minRuns?: number };
}

/** 计划任务完成来源：用户 / 事件（autoRule）/ agent。 */
export type AcademicPlanTaskDoneSource = "user" | "event" | "agent";

/** 每个阶段的执行计划任务（agent 起草、用户勾选；可带 autoRule 自动打勾）。 */
export interface AcademicPlanTask {
    id: string;
    title: string;
    done: boolean;
    note?: string;
    autoRule?: AcademicAutoRule;
    doneSource?: AcademicPlanTaskDoneSource;
}

/** 引用风格。 */
export type AcademicCitationStyle = "plain" | "apa" | "ieee" | "gb7714";

/** 项目列表项 / 详情中的项目摘要。 */
export interface AcademicProjectSummary {
    /** 回收站时间戳；存在表示项目已在回收站。 */
    archivedAt?: number;
    id: string;
    title: string;
    paperType: AcademicPaperType;
    field: string;
    targetJournal?: string;
    /** YYYY-MM-DD */
    deadline?: string;
    /** 项目元数据 */
    researchQuestion?: string;
    objectives?: string[];
    keywords?: string[];
    contributions?: string[];
    methodology?: string;
    ethicsNote?: string;
    venueRequirements?: string;
    language?: "zh" | "en";
    citationStyle?: AcademicCitationStyle;
    stage: AcademicStage;
    stages: Record<AcademicStage, AcademicStageState>;
    /** 自动模式；旧后端/旧项目缺省按 off 处理 */
    autoMode?: AcademicAutoMode;
    literatureCount: number;
    documentCount: number;
    createdAt: number;
    updatedAt: number;
}

/** 项目动态流事件。 */
export interface AcademicEventRecord {
    id: string;
    type: string;
    payload: Record<string, unknown>;
    actor: AcademicActor;
    createdAt: number;
}

/** GET /academic/projects/:id 的完整项目视图。 */
export interface AcademicProjectDetail {
    project: AcademicProjectSummary;
    plans: Partial<Record<AcademicStage, AcademicPlanTask[]>>;
    advice: Partial<Record<AcademicStage, string>>;
    events: AcademicEventRecord[];
}

// ---------------------------------------------------------------------------
// 阶段门禁 + 自动语义
// ---------------------------------------------------------------------------

/** 单个阶段的交付物门禁结果：ready=false 时 missing 是中文缺口清单。 */
export interface AcademicStageGate {
    stage: AcademicStage;
    status: AcademicStageStatus;
    ready: boolean;
    missing: string[];
    doneCount: number;
    taskCount: number;
}

/** GET /academic/projects/:id/gates 响应（只读，不写库）。 */
export interface AcademicStageGateReport {
    /** 当前阶段 */
    stage: AcademicStage;
    report: AcademicStageGate[];
}

/** 一次自动同步中被打勾的计划任务。 */
export interface AcademicGatePlanChange {
    stage: AcademicStage;
    id: string;
    title: string;
}

/** 自动推进结果：advanced=false 时 reason 说明原因。 */
export interface AcademicGateAdvance {
    advanced: boolean;
    from?: AcademicStage;
    to?: AcademicStage;
    reason?: string;
}

/** POST /academic/projects/:id/gates/sync 响应（自动打勾 + 可能的自动推进）。 */
export interface AcademicGateSyncResult {
    sync: AcademicGatePlanChange[];
    advanced: AcademicGateAdvance;
    report: AcademicStageGate[];
}

// ---------------------------------------------------------------------------
// 文献库
// ---------------------------------------------------------------------------

/** 文献库条目（DOI 已归一化，citeKey 项目内唯一）。 */
export interface AcademicLiteratureEntry {
    id: string;
    citeKey: string;
    title: string;
    authors: string[];
    year?: number;
    venue?: string;
    doi?: string;
    url?: string;
    abstract?: string;
    tags?: string[];
    notes?: string;
    /** AI 生成并持久化的总结文本（plan/1.0.28；缺省 = 尚未总结） */
    aiSummary?: string;
    /** AI 总结的保存时间（毫秒）；存在即表示已持久化 */
    aiSummaryAt?: number;
    /**
     * 开放获取全文正文（plan/1.0.29；最长约 200000 字符）。列表接口可能原样带回，
     * 仅供判断「是否已有全文」，UI 不得把整段全文渲染进行内/弹窗。
     */
    fullText?: string;
    /** 全文抓取时间（毫秒）；存在即表示曾抓到并持久化全文 */
    fullTextAt?: number;
    /** 全文来源（小写 id：unpaywall / openalex / semantic_scholar / europepmc / arxiv） */
    fullTextSource?: string;
    /** 全文来源 URL（开放获取地址） */
    fullTextUrl?: string;
    /** 后端轻量投影：是否已有全文（缺省时前端按 fullText 非空判断，便于后端瘦身） */
    hasFullText?: boolean;
    /** 后端轻量投影：已有全文的字符数（缺省时前端按 fullText.length 估算） */
    fullTextChars?: number;
    readingStatus?: "unread" | "reading" | "read";
    keywords?: string[];
    source: string;
    verified: boolean;
    verifiedAt?: number;
    importedAt: number;
}

/** 在线检索候选（尚未入库，一律未核验）。 */
export interface AcademicLiteratureHit {
    source: string;
    title: string;
    authors: string[];
    year?: number;
    venue?: string;
    doi?: string;
    url?: string;
    abstract?: string;
}

export interface AcademicLiteraturePage {
    /**
     * 列表行（plan/1.0.29 起为轻量投影）：不含 fullText 正文，仅带
     * hasFullText / fullTextChars（以及 fullTextAt/fullTextSource 元数据）；
     * 「抓取全文」入口用 hasLiteratureFullText() 判断。
     */
    entries: AcademicLiteratureEntry[];
    total: number;
}

/** 单条入库结果：duplicate=true 时 entry 为已存在的旧条目（未写入）。 */
export interface AcademicLiteratureAddResult {
    entry: AcademicLiteratureEntry;
    duplicate: boolean;
}

/** DOI 核验结果：verified=false 时 message 说明原因（未收录 / 标题不一致等）。 */
export interface AcademicLiteratureVerifyResult {
    entry: AcademicLiteratureEntry;
    verified: boolean;
    message: string;
}

// ---------------------------------------------------------------------------
// 论文稿件
// ---------------------------------------------------------------------------

export interface AcademicSection {
    /** 章节稳定标识（后端按 key 或标题 upsert） */
    key: string;
    title: string;
    content: string;
    order: number;
    updatedAt: number;
}

/** 导入已有 Word 时保留的源文件信息（原文件在项目云盘 05_论文）。 */
export interface AcademicDocumentSource {
    /** 云盘文件 uuid（原始上传的 .docx） */
    uploadUuid: string;
    fileName: string;
    mimeType: string;
    /** 05_论文 目录 id */
    folderId?: number;
}

/** 最近一次回存云盘的 Word（导出后落在项目云盘 05_论文）。 */
export interface AcademicDocumentExport {
    uploadUuid: string;
    fileName: string;
    folderId?: number;
    createdAt: number;
}

export interface AcademicDocument {
    id: string;
    projectId: string;
    kind: AcademicDocumentKind;
    title: string;
    sections: AcademicSection[];
    /** 上传的原始 Word（导入已有稿时存在） */
    source?: AcademicDocumentSource;
    /** 最近一次回存云盘的 Word */
    lastExport?: AcademicDocumentExport;
    createdAt: number;
    updatedAt: number;
}

/** GET .../documents 的列表项（不含正文，只带统计）。 */
export interface AcademicDocumentSummary {
    id: string;
    kind: AcademicDocumentKind;
    title: string;
    sectionCount: number;
    wordCount: number;
    /** 上传的原始 Word（导入已有稿时存在） */
    source?: AcademicDocumentSource;
    /** 最近一次回存云盘的 Word */
    lastExport?: AcademicDocumentExport;
    updatedAt: number;
}

/** 章节写入载荷：key 省略时后端按标题派生并匹配（标题相同即覆盖该章节）。 */
export interface AcademicSectionInput {
    key?: string;
    title: string;
    content?: string;
    order?: number;
}

// ---------------------------------------------------------------------------
// 实验（academic_experiment）
// ---------------------------------------------------------------------------

/** 实验执行状态：queued/running 可取消，其余为终态。 */
export type AcademicExperimentStatus =
    | "queued"
    | "running"
    | "succeeded"
    | "failed"
    | "interrupted"
    | "cancelled";

/** 一次实验执行记录（stdout/stderr 为后端截断后的预览）。 */
export interface AcademicExperiment {
    id: string;
    projectId: string;
    chatSessionId?: string;
    workspaceId?: string;
    title?: string;
    language: string;
    code: string;
    timeoutMs: number;
    status: AcademicExperimentStatus;
    exitCode?: number;
    stdoutPreview?: string;
    stderrPreview?: string;
    error?: string;
    createdAt: number;
    startedAt?: number;
    endedAt?: number;
}

// ---------------------------------------------------------------------------
// 证据（academic_evidence）
// ---------------------------------------------------------------------------

/** 数据集文件 / 运行产物：只有元数据，正文在对象存储。 */
export interface AcademicEvidenceFile {
    name: string;
    sizeBytes?: number;
    sha256?: string;
    url?: string;
}

/** 项目数据集（实验的输入侧）。 */
export interface AcademicDataset {
    id: string;
    projectId: string;
    name: string;
    description?: string;
    source: string;
    files: AcademicEvidenceFile[];
    createdAt: number;
}

/** 记录下来的运行结果终态。 */
export type AcademicRunStatus = "succeeded" | "failed" | "timed_out" | "recorded";

/** 一次已记录实验运行（脚本全文以 scriptSha256 标识，正文截断存储）。 */
export interface AcademicRun {
    id: string;
    projectId: string;
    datasetId?: string;
    name: string;
    script?: string;
    scriptSha256?: string;
    language: string;
    executionId?: string;
    status: AcademicRunStatus;
    exitCode?: number;
    stdoutPreview?: string;
    stderrPreview?: string;
    artifacts: AcademicEvidenceFile[];
    cpuMillis?: number;
    startedAt?: number;
    finishedAt?: number;
    createdAt: number;
}

export interface AcademicEvidencePage {
    datasets: AcademicDataset[];
    runs: AcademicRun[];
}

// ---------------------------------------------------------------------------
// 校验（academic_validation）与分析（academic_analysis）
// ---------------------------------------------------------------------------

/** 只读一致性校验报告：引用 / 运行可复现性 / 结果章节证据引用。 */
export interface AcademicValidationReport {
    pass: boolean;
    citations: { total: number; missing: string[]; unverified: string[] };
    /** invalidRefs = 正文 [[run:id]] 指向不存在或未成功的运行（会阻断导出）。 */
    runs: { total: number; unreproducible: string[]; invalidRefs: string[] };
    results: { sections: string[]; withoutEvidenceRef: string[] };
    /** 仅提示字段：正文含数字的章节 / 其中未带 run 证据的章节（不参与 pass）。 */
    sectionsWithNumbers: string[];
    sectionsMissingRunRef: string[];
    /** 数字-证据匹配（仅结果章节，不参与 pass）。 */
    numbers: {
        total: number;
        matched: number;
        unmatched: Array<{ section: string; value: string }>;
    };
    /** 表格证据（不参与 pass）。 */
    tables: {
        sections: string[];
        withoutEvidence: string[];
    };
}

/** 多 run 对比的图表数据（按指标名做系列）。 */
export interface AcademicAnalysisChart {
    categories: string[];
    series: Array<{ name: string; values: number[] }>;
}

/** 生成结果表的返回：Markdown 正文 + 尽力上传的云盘位置。 */
export interface AcademicAnalysisResult {
    markdown: string;
    uploadUuid?: string;
    folderId?: number;
    /** mode=compare 时返回的图表数据。 */
    chart?: AcademicAnalysisChart;
}

// ---------------------------------------------------------------------------
// 学术空间（research_workspace）
// ---------------------------------------------------------------------------

/** 学术空间的七个固定目录。 */
export type AcademicWorkspaceFolderKind =
    | "plan"
    | "literature"
    | "data"
    | "code"
    | "results"
    | "manuscript"
    | "submission";

export interface AcademicWorkspaceFolders {
    plan: number;
    literature: number;
    data: number;
    code: number;
    results: number;
    manuscript: number;
    submission: number;
}

/** 一个课题（科研项目）在学术空间里的云盘目录映射。 */
export interface AcademicWorkspaceProject {
    projectId: string;
    title: string;
    rootFolderId: number;
    folders: AcademicWorkspaceFolders;
}

export interface AcademicWorkspace {
    workspaceId: string;
    title: string;
    project: AcademicWorkspaceProject;
}

/** 云盘文件（字段沿用 app-cloud 的 snake_case 形状）。 */
export interface AcademicWorkspaceFile {
    upload_uuid: string;
    name: string;
    size: number;
    mime_type: string;
    sha256?: string;
    createdAt?: number;
}

export interface AcademicWorkspaceFilePage {
    kind: string;
    folderId: number;
    files: AcademicWorkspaceFile[];
}

// ---------------------------------------------------------------------------
// 项目文件聚合（project files，契约 app-ts/src/services/research/manuscript-docx.ts
// ---------------------------------------------------------------------------

/** 文件来源：学术空间目录 / 写作文档原始上传稿 / 写作文档回存稿。 */
export type AcademicProjectFileOrigin = "workspace" | "document-source" | "document-export";

/** 学术空间七个固定目录之一（项目文件列表的 workspace.folders）。 */
export interface AcademicProjectWorkspaceFolder {
    /** plan | literature | data | code | results | manuscript | submission */
    kind: string;
    /** 00_课题与计划 … 06_投稿 */
    label: string;
    folderId: number;
}

/** 项目学术空间：exists=false 表示还没创建（AI 生成文件将无处归档）。 */
export type AcademicProjectWorkspace =
    | { exists: false }
    | {
          exists: true;
          workspaceId: string;
          title: string;
          folders: AcademicProjectWorkspaceFolder[];
      };

/** 项目聚合文件条目（workspace 目录文件或写作文档来源/回存）。 */
export interface AcademicProjectFile {
    uploadUuid: string;
    name: string;
    size: number;
    mimeType: string;
    createdAt?: number;
    origin: AcademicProjectFileOrigin;
    /** workspace 文件才有（kind 同上方目录枚举） */
    folderKind?: string;
    /** workspace 文件才有（00_课题与计划 … 06_投稿） */
    folderLabel?: string;
    /** 写作文档来源/回存才有 */
    documentId?: string;
    documentTitle?: string;
}

/** GET /academic/projects/:projectId/files 的响应。 */
export interface AcademicProjectFiles {
    workspace: AcademicProjectWorkspace;
    files: AcademicProjectFile[];
}

// ---------------------------------------------------------------------------
// DAG 计划历史（plan_and_run）
// ---------------------------------------------------------------------------

export type AcademicPlanRunStatus =
    | "pending"
    | "running"
    | "paused"
    | "cancelled"
    | "completed"
    | "failed"
    | "partial";

export interface AcademicPlanRunNodeCounts {
    total: number;
    done: number;
    failed: number;
    skipped: number;
    running: number;
    pending: number;
}

/** 账号维度（跨项目）的计划运行摘要。 */
export interface AcademicPlanRunSummary {
    runId: string;
    goal: string;
    status: AcademicPlanRunStatus;
    chatSessionId: string;
    /** 计划运行所属科研项目（从科研工作台发起的对话才有；普通对话没有） */
    projectId?: string;
    createdAt: number;
    updatedAt: number;
    endedAt?: number;
    nodeCounts: AcademicPlanRunNodeCounts;
}

export type AcademicPlanNodeStatus = "pending" | "in_progress" | "done" | "failed" | "skipped";

/** DAG 快照节点：output/error 仅快照携带时存在（宽松类型，未携带则只在展开里显示状态）。 */
export interface AcademicPlanNodeView {
    id: string;
    title: string;
    agent?: string;
    deps?: string[];
    status: AcademicPlanNodeStatus;
    note?: string;
    output?: string;
    error?: string;
}

/** 计划 DAG 快照（后端 PlanSnapshot；兼容旧线性 steps）。 */
export interface AcademicPlanSnapshot {
    runId?: string;
    version?: number;
    goal?: string;
    nodes?: AcademicPlanNodeView[];
    steps?: Array<{ desc: string; status: string; note?: string }>;
    done?: number;
    total?: number;
}

/** GET /chat/plans/:runId 的详情（chat_session_id / updated_at 为后端原样字段）。 */
export interface AcademicPlanRunDetail {
    runId: string;
    status: AcademicPlanRunStatus;
    chat_session_id: string;
    updated_at: number;
    plan: AcademicPlanSnapshot;
}

// ---------------------------------------------------------------------------
// 写入载荷
// ---------------------------------------------------------------------------

export interface AcademicProjectCreateInput {
    title: string;
    paperType?: AcademicPaperType;
    field?: string;
    targetJournal?: string;
    /** YYYY-MM-DD */
    deadline?: string;
    researchQuestion?: string;
    objectives?: string[];
    keywords?: string[];
    contributions?: string[];
    methodology?: string;
    ethicsNote?: string;
    venueRequirements?: string;
    language?: "zh" | "en";
    citationStyle?: AcademicCitationStyle;
}

/** 阶段状态补丁：只传要改的字段（updatedAt 由后端补）。 */
export interface AcademicStageStatePatch {
    status?: AcademicStageStatus;
    updatedAt?: number;
    note?: string;
}

/** PATCH 载荷：stages/plans/advice 按键合并；空数组 / 空字符串表示清空。 */
export interface AcademicProjectPatchInput {
    title?: string;
    paperType?: AcademicPaperType;
    field?: string;
    targetJournal?: string;
    deadline?: string;
    researchQuestion?: string;
    objectives?: string[];
    keywords?: string[];
    contributions?: string[];
    methodology?: string;
    ethicsNote?: string;
    venueRequirements?: string;
    language?: "zh" | "en";
    citationStyle?: AcademicCitationStyle;
    stage?: AcademicStage;
    stages?: Partial<Record<AcademicStage, AcademicStageStatePatch>>;
    plans?: Partial<Record<AcademicStage, AcademicPlanTask[]>>;
    advice?: Partial<Record<AcademicStage, string>>;
    /** 自动模式（off/assist/auto） */
    autoMode?: AcademicAutoMode;
}

/** 手工入库载荷（元数据只能来自检索结果或用户输入）。 */
export interface AcademicLiteratureInput {
    title: string;
    authors?: string[];
    year?: number;
    venue?: string;
    doi?: string;
    url?: string;
    abstract?: string;
    tags?: string[];
    notes?: string;
    readingStatus?: "unread" | "reading" | "read";
    keywords?: string[];
}

/** PATCH 文献元数据载荷（身份字段不可改）。 */
export interface AcademicLiteraturePatchInput {
    tags?: string[];
    notes?: string;
    readingStatus?: "unread" | "reading" | "read";
    keywords?: string[];
    /** 手动补充/修正摘要（可用于 AI 补全失败的付费/未开放题录论文） */
    abstract?: string;
    /** 手动粘贴全文（付费墙论文自动抓取失败时；后端截断 200k 字符） */
    fullText?: string;
}

/** 研究顾问的下一步建议。 */
export interface AcademicResearchSuggestion {
    id: string;
    title: string;
    reason: string;
    action: string;
    severity: "blocker" | "warning" | "info";
}

export interface AcademicResearchAdvice {
    stage: AcademicStage;
    suggestions: AcademicResearchSuggestion[];
}

/** AI 阶段建议（只读卡片；POST /academic/projects/:id/stage-advice 的响应）。 */
export interface AcademicStageAdvice {
    projectId?: string;
    stage: AcademicStage;
    stageLabel?: string;
    /** Markdown 无序列表（3-6 条），由后端持久化到项目 advice[stage] */
    advice: string;
    generatedAt?: number;
}

/** 项目自动推进（Autopilot）。 */
export type AcademicAutopilotMode = "off" | "assist" | "auto";

export interface AcademicAutopilotSetting {
    projectId: string;
    mode: AcademicAutopilotMode;
    maxActionsPerDay: number;
    actionsToday: number;
    day: string;
    stoppedAt?: number;
    lastTickAt?: number;
    lastResult?: string;
    updatedAt: number;
}

/** 站内通知。 */
export interface AcademicNotification {
    id: string;
    projectId: string;
    type: "approval" | "experiment" | "validation" | "plan" | "system";
    title: string;
    body?: string;
    link?: string;
    readAt?: number;
    createdAt: number;
}

// ---------------------------------------------------------------------------
// 科研 P1/P2 扩展（plan/1.0.25）：文献多源 / 系统综述 / 写作交付 / 协作 / LLM Autopilot
// ---------------------------------------------------------------------------

/** 文献检索源（六源；后端部分源失败时可能只返回成功源）。 */
export const ACADEMIC_SEARCH_SOURCES = [
    "crossref",
    "openalex",
    "arxiv",
    "pubmed",
    "europepmc",
    "semantic_scholar",
] as const;

export type AcademicSearchSource = (typeof ACADEMIC_SEARCH_SOURCES)[number];

/** 多源检索命中：在既有命中字段上补充去重/来源信息（后端缺省时前端按可选处理）。 */
export interface AcademicSearchHit extends AcademicLiteratureHit {
    /** 该命中来自哪些源（多源合并去重后可能多个；单源时等于 source） */
    sources?: string[];
    /** 后端预分配/命中的 citeKey（未入库时通常缺省） */
    citeKey?: string;
    /** 是否已在项目文献库中（后端可能不返回，前端仅作提示） */
    duplicate?: boolean;
    /** 引用次数（OpenAlex/Semantic Scholar 提供） */
    citationCount?: number;
}

/** OpenAlex 引用图（plan/1.0.25 文献 P1 item 8）：被引 / 参考文献 / 相关工作。 */
export interface AcademicCitationGraph {
    /** 规范化 DOI（输入为 DOI 时） */
    doi?: string;
    /** OpenAlex work id（如 "W..."） */
    workId?: string;
    citedBy: AcademicSearchHit[];
    references: AcademicSearchHit[];
    related: AcademicSearchHit[];
}

/** 多源检索结果：hits 统一去重后的候选（save=true 时附带落库的保存检索式）。 */
export interface AcademicMultiSearchResult {
    hits: AcademicSearchHit[];
    total?: number;
    /** save=true 且带 projectId 时后端同时落库的保存检索式 */
    savedSearch?: AcademicSavedSearch;
}

/** 保存的检索式（每项目多条，可重跑）。 */
export interface AcademicSavedSearch {
    id: string;
    projectId: string;
    name: string;
    query: string;
    sources: string[];
    filters?: Record<string, string>;
    /** 最近一次运行命中的结果数（0 = 从未运行/无结果） */
    resultCount: number;
    lastRunAt?: number;
    createdAt: number;
    updatedAt: number;
}

export interface AcademicSavedSearchInput {
    name: string;
    query: string;
    sources?: string[];
    filters?: Record<string, string>;
}

/** 重跑保存检索式：返回更新后的 savedSearch + 本次 hits（total 即结果数）。 */
export interface AcademicSavedSearchRunResult {
    savedSearch?: AcademicSavedSearch;
    hits: AcademicSearchHit[];
    resultCount: number;
}

/** 系统综述筛选阶段：标题摘要 → 全文。 */
export type AcademicScreeningStage = "title_abstract" | "full_text";

/** 筛选判定：纳入 / 排除 / 待定。 */
export type AcademicScreeningDecisionValue = "include" | "exclude" | "maybe";

/** 纳排标准（PICO 等）；reviewerUids 非空时代表双人/多人筛选。 */
export interface AcademicScreeningCriteria {
    projectId?: string;
    include: string[];
    exclude: string[];
    /** 参与筛选的 reviewer uid 列表（空 = 仅项目 owner） */
    reviewerUids?: string[];
    updatedAt?: number;
}

/** 一条筛选判定（同一文献+阶段+reviewer 唯一）。 */
export interface AcademicScreeningDecision {
    id?: string;
    projectId?: string;
    literatureId: string;
    stage: AcademicScreeningStage;
    decision: AcademicScreeningDecisionValue;
    /** 排除原因（decision=exclude 时建议必填） */
    reason?: string;
    reviewerUid?: string;
    createdAt?: number;
}

/** PRISMA 流程计数（缺失字段按 0 展示）。 */
export interface AcademicPrismaFlow {
    identified: number;
    deduplicated: number;
    screened: number;
    included: number;
    excluded: number;
    fullTextAssessed: number;
    fullTextExcluded: number;
    awaiting: number;
}

/** 图表实体类型：图 / 表。 */
export type AcademicFigureKind = "figure" | "table";

/** 图表数据来源：关联实验运行 / 数据集 / 云盘文件 / Markdown-LaTeX 片段。 */
export interface AcademicFigureSource {
    runId?: string;
    datasetId?: string;
    fileUrl?: string;
    snippet?: string;
    imageUrl?: string;
    svg?: string;
}

/** 项目/文档级图表实体；正文用 [[fig:key]] / [[table:key]] 交叉引用。 */
export interface AcademicFigure {
    id: string;
    projectId: string;
    documentId?: string;
    kind: AcademicFigureKind;
    /** 正文引用用的稳定短 key（提交前唯一） */
    key: string;
    /** 导出时分配的展示编号（如「图 1」） */
    label?: string;
    /** 按 kind 各自编号的序号（后端 computed） */
    number?: number;
    title: string;
    caption?: string;
    source?: AcademicFigureSource;
    order?: number;
    createdAt: number;
    updatedAt: number;
}

export interface AcademicFigureInput {
    kind: AcademicFigureKind;
    key: string;
    title: string;
    caption?: string;
    source?: AcademicFigureSource;
    order?: number;
    documentId?: string;
}

export interface AcademicFigurePatch {
    title?: string;
    caption?: string;
    label?: string;
    source?: AcademicFigureSource;
    order?: number;
    documentId?: string | null;
}

/** 渲染结果里带编号的图表（正文 [[fig:key]] / [[table:key]] 的解析结果）。 */
export interface AcademicRenderFigure {
    id?: string;
    kind: "figure" | "table" | string;
    key: string;
    /** 展示编号（如「图 1」/「表 1」；figure 与 table 分开编号） */
    label?: string;
    number?: number;
    title?: string;
}

/** 引用渲染结果：Markdown / LaTeX 正文 + 编号引用表（key → number）+ 图表编号。 */
export interface AcademicRenderResult {
    markdown: string;
    latex: string;
    citations: Array<{ key: string; number: number }>;
    /** 渲染时解析到的图表编号（可选展示；后端缺省时不返回） */
    figures?: AcademicRenderFigure[];
    /** 正文引用了但库中不存在的 key（后端可能不返回） */
    missingKeys?: string[];
}

/** 合规检查单条结果（后端 status: pass/warn/fail/skip）。 */
export interface AcademicComplianceCheck {
    id: string;
    label?: string;
    status?: "pass" | "warn" | "fail" | "skip" | string;
    /** status 归一化后的布尔值（pass / skip 视为未失败） */
    passed: boolean;
    detail?: string;
    category?: string;
    severity?: "blocker" | "warning" | "info" | string;
    expected?: string | number;
    actual?: string | number;
}

/** 合规检查汇总计数。 */
export interface AcademicComplianceSummary {
    total?: number;
    passed?: number;
    warnings?: number;
    failed?: number;
    skipped?: number;
}

/** 合规检查抽取出的稿件指标。 */
export interface AcademicComplianceMetrics {
    wordCount?: number;
    estimatedPages?: number;
    figureCount?: number;
    tableCount?: number;
    referenceCount?: number;
    citationCount?: number;
}

/** 投稿合规检查报告（venueRequirements 结构化后逐项核对）。 */
export interface AcademicComplianceReport {
    pass: boolean;
    checks: AcademicComplianceCheck[];
    summary?: AcademicComplianceSummary;
    metrics?: AcademicComplianceMetrics;
    /** 解析后的结构化门槛（后端 venueRequirements 解析结果，原样透传） */
    requirements?: Record<string, unknown>;
    score?: number;
    warnings?: string[];
    generatedAt?: number;
}

/** 模拟审稿单维意见（方法/统计/新颖性/可复现/表达等）。 */
export interface AcademicReviewOpinion {
    dimension: string;
    /** 维度中文名（后端 label） */
    label?: string;
    /** 1-10，后端未定义时按原值展示 */
    score?: number;
    verdict?: string;
    comment: string;
    /** 该维度发现的具体问题 */
    issues?: string[];
    suggestions?: string[];
}

/** 模拟审稿结果：五维意见 + rebuttal 建议 + 总评（不自动改稿）。 */
export interface AcademicReviewSimulation {
    reviews: AcademicReviewOpinion[];
    /** 总评（后端 overall） */
    summary?: string;
    rebuttalSuggestions?: string[];
    generatedAt?: number;
}

/** 语言/相似度检查单条问题。 */
export interface AcademicLanguageIssue {
    id?: string;
    /** 规则 id（如长句/被动语态/引用密度） */
    rule?: string;
    category?: string;
    message: string;
    suggestion?: string;
    severity?: "error" | "warning" | "info" | string;
    sectionKey?: string;
    sectionTitle?: string;
    excerpt?: string;
}

/** 语言检查的稿件事务统计。 */
export interface AcademicLanguageSummary {
    words?: number;
    sentences?: number;
    avgSentenceLength?: number;
    longSentenceCount?: number;
    passiveRatio?: number;
    citationDensity?: number;
    issues?: number;
}

/** 与库内文献摘要的近似查重命中。 */
export interface AcademicLanguageSimilarityMatch {
    literatureId?: string;
    citeKey?: string;
    title?: string;
    score: number;
    excerpt?: string;
}

/** 语言/学术风格 + 近似查重报告。 */
export interface AcademicLanguageReport {
    pass?: boolean;
    score?: number;
    issues: AcademicLanguageIssue[];
    summary?: AcademicLanguageSummary;
    similarity?: {
        enabled?: boolean;
        maxScore?: number;
        /** 最相近的库内文献（后端字段名 top） */
        matches?: AcademicLanguageSimilarityMatch[];
    };
}

/** 叙述式综述生成结果（基于库内元数据/摘要/notes；纯摘要时带 warnings）。 */
export interface AcademicNarrativeReview {
    markdown: string;
    title?: string;
    theme?: string;
    /** 实际使用的篇幅（后端回显） */
    length?: AcademicNarrativeLength | number;
    /** 实际使用到的文献条数 */
    literatureUsed?: number;
    /** 正文引用到的 citeKey 列表 */
    citations?: string[];
    warnings?: string[];
    /** true = 库内缺全文，综述仅基于摘要 */
    basedOnAbstracts?: boolean;
}

/** 叙述综述篇幅档位。 */
export type AcademicNarrativeLength = "short" | "medium" | "long";

/** 项目协作角色：owner 只读展示，可管理的成员角色为 editor/reviewer/viewer。 */
export type AcademicProjectRole = "owner" | "editor" | "reviewer" | "viewer";

export interface AcademicProjectMember {
    id: string;
    projectId?: string;
    /** 成员 uid（= 后端 memberUid） */
    memberUid: string;
    email?: string;
    role: AcademicProjectRole;
    createdAt?: number;
}

/** 邀请成员：uid 与 email 至少填一个（后端按 uid 精确匹配；email 用于展示）。 */
export interface AcademicProjectMemberInput {
    uid?: string;
    /** 后端兼容字段名（等价 uid） */
    memberUid?: string;
    email?: string;
    role: Exclude<AcademicProjectRole, "owner">;
}

/** 章节评论（anchor = 选中文本引用）。 */
export interface AcademicProjectComment {
    id: string;
    projectId?: string;
    documentId?: string;
    sectionKey?: string;
    anchor?: string;
    body: string;
    authorUid?: string;
    resolved: boolean;
    createdAt?: number;
    updatedAt?: number;
}

export interface AcademicProjectCommentInput {
    documentId?: string;
    sectionKey?: string;
    anchor?: string;
    body: string;
}

/** 只读分享链接（/academic/shared/:token 公开读取，免登录）。 */
export interface AcademicProjectShare {
    token: string;
    projectId?: string;
    mode?: "read";
    expiresAt?: number;
    createdAt?: number;
}

/** LLM Autopilot 模式：off=关闭；suggest=只生成建议（绝不自动提交实验/approved）。 */
export type AcademicLlmAutopilotMode = "off" | "suggest";

/** LLM Autopilot 已执行的动作日志。 */
export interface AcademicLlmAutopilotAction {
    id?: string;
    title: string;
    status?: string;
    detail?: string;
    at?: number;
}

/** LLM Autopilot 设置（P2；与确定性 autopilot 并行，不自动提交实验/不自动 approved）。 */
export interface AcademicLlmAutopilotSetting {
    projectId?: string;
    /** LLM/网关是否可用（false 时 tick 会 skipped） */
    enabled?: boolean;
    mode: AcademicLlmAutopilotMode;
    /** 每日预算（建议条数上限，1-100） */
    budget?: number;
    actionsToday?: number;
    /** 自然日（YYYY-MM-DD） */
    day?: string;
    lastTickAt?: number;
    lastResult?: string;
    lastActions?: AcademicLlmSuggestion[];
    stoppedAt?: number;
    updatedAt?: number;
}

/** LLM Autopilot 建议：标题 + 理由 + 风险 + 是否需人工审批。 */
export interface AcademicLlmSuggestion {
    id?: string;
    title: string;
    reason?: string;
    /** low / medium / high（后端未约束时按字符串展示） */
    risk?: string;
    requiresApproval?: boolean;
    action?: string;
    stage?: string;
}

/** 手动 tick 的响应：建议列表 + 回显的预算状态（skipped=true 时 reason 说明原因）。 */
export interface AcademicLlmAutopilotTickResult {
    suggestions: AcademicLlmSuggestion[];
    mode?: AcademicLlmAutopilotMode;
    budget?: number;
    actionsToday?: number;
    lastTickAt?: number;
    skipped?: boolean;
    reason?: string;
}

// ---------------------------------------------------------------------------
// 收尾前端 S（plan/1.0.25 收尾）：公开分享快照 / 质量评价 / 全局文献库
// ---------------------------------------------------------------------------

/** 公开只读分享快照里的项目信息（后端白名单字段，不含 uid/事件/计划）。 */
export interface AcademicSharedProject {
    id: string;
    title: string;
    field: string;
    paperType: string;
    stage: string;
    language: "zh" | "en";
    citationStyle: AcademicCitationStyle;
    targetJournal?: string;
    /** YYYY-MM-DD */
    deadline?: string;
    researchQuestion?: string;
    keywords?: string[];
    contributions?: string[];
}

/** 公开分享快照里的章节（只读正文，按 order 排序）。 */
export interface AcademicSharedSection {
    key: string;
    title: string;
    content: string;
    order: number;
}

/** 公开分享快照里的稿件（章节只读渲染）。 */
export interface AcademicSharedDocument {
    id: string;
    title: string;
    kind: string;
    sections: AcademicSharedSection[];
}

/** 公开分享快照里的文献条目（只有元数据 + 摘要，无 notes/tags）。 */
export interface AcademicSharedLiteratureEntry {
    citeKey: string;
    title: string;
    authors: string[];
    year?: number;
    venue?: string;
    doi?: string;
    url?: string;
    abstract?: string;
}

/** GET /academic/shared/:token 的响应（免登录公开快照；失效 404）。 */
export interface AcademicSharedProjectSnapshot {
    share: {
        token: string;
        projectId: string;
        mode: string;
        expiresAt?: number;
        createdAt?: number;
    };
    project: AcademicSharedProject;
    documents: AcademicSharedDocument[];
    literature: AcademicSharedLiteratureEntry[];
}

/**
 * 质量评价（系统综述 methodology appraisal）：自定义维度名 → 0-5 分，
 * 可带 overall 与 notes；同一 reviewer 对同一文献仅一条（后端 upsert）。
 */
export interface AcademicQualityAppraisal {
    id?: string;
    projectId?: string;
    literatureId: string;
    /** 维度名 → 0-5 分（维度名由用户自定义，如「随机化」「盲法」） */
    dimensions: Record<string, number>;
    overall?: number;
    notes?: string;
    reviewerUid?: string;
    updatedAt?: number;
}

/** 新增/覆盖质量评价的载荷（reviewer 由后端取请求者 uid）。 */
export interface AcademicQualityInput {
    dimensions: Record<string, number>;
    overall?: number;
    notes?: string;
}

/** 全局文献库条目：跨项目文献条目 + 来源项目信息。 */
export interface AcademicGlobalLibraryEntry extends AcademicLiteratureEntry {
    /** 来源项目 id（全局库按项目归属展示） */
    projectId?: string;
    /** 来源项目标题（后端可能只给 projectId） */
    projectTitle?: string;
}

export interface AcademicGlobalLibraryPage {
    entries: AcademicGlobalLibraryEntry[];
    total: number;
}

/** 全局文献库导出格式（bibtex 文本 / RIS / CSL-JSON）。 */
export type AcademicGlobalLibraryExportFormat = "bibtex" | "ris" | "csl";

/** 粘贴导入格式（BibTeX / RIS / CSL-JSON）。 */
export type AcademicGlobalLibraryImportFormat = "bibtex" | "ris" | "csl";

/** 粘贴导入结果：imported = 新入库条数，skipped = 去重跳过条数。 */
export interface AcademicGlobalLibraryImportResult {
    imported: number;
    skipped?: number;
    entries?: AcademicLiteratureEntry[];
    message?: string;
}

// ---------------------------------------------------------------------------
// AI 科研助手（plan/1.0.27 Research Copilot）
//
// AI 输出一律只读：检索式/总结/筛选建议/审阅/引用推荐都不会自动落库或改稿；
// 涉及写操作必须由用户点击（筛选建议「采纳」复用原 screening 端点，引用推荐
// 「插入」复用编辑器的 [@key] 插入逻辑）。错误语义：项目/文档不存在 404、
// AI 网关未配置 503、模型失败 502、请求体非法 400，见各 API 方法。
// ---------------------------------------------------------------------------

/** AI 检索式中的一条：可直接执行的 query + 适用文献源 + 生成理由。 */
export interface AcademicAiSearchQuery {
    /** 简短标签（如「核心概念组合」） */
    label: string;
    /** 可直接粘贴到检索框的检索式 */
    query: string;
    /** 建议检索源（后端可能返回六源之外的字符串，UI 原样展示） */
    sources: string[];
    /** 生成理由 */
    reason: string;
}

/** POST /academic/projects/:projectId/ai/search-strategy 的返回。 */
export interface AcademicAiSearchStrategy {
    queries: AcademicAiSearchQuery[];
    /** 额外说明（可为空） */
    notes?: string;
}

/** 单篇文献的结构化 AI 总结（有全文时优先全文，否则标题/摘要/notes/标签）。 */
export interface AcademicAiLiteratureSummary {
    citeKey: string;
    title: string;
    /** 研究问题 */
    problem: string;
    /** 方法 */
    method: string;
    /** 主要发现 */
    findings: string;
    /** 局限 */
    limitations: string;
    /** 与本项目的相关性 */
    relevance: string;
    /** true = 仅基于标题/摘要（未读取全文），UI 必须显式提示；full_text 时为 false */
    basedOnAbstracts: boolean;
    /**
     * 信息充分度（plan/1.0.28 / 1.0.29；后端必返，旧后端缺省）：
     * - full_text = 依据开放获取全文（plan/1.0.29）生成；
     * - abstract = 依据摘要（可能为本次自动补全）生成；
     * - metadata = 无摘要/全文，仅题录信息，结论可靠性较低，UI 必须提示并给补全入口。
     */
    informationLevel?: "abstract" | "metadata" | "full_text";
    /**
     * 本次生成时摘要的来源（小写 source id，如 openalex / crossref / europepmc /
     * semantic_scholar；仅外部自动补全成功时出现，条目原本已有摘要时不带）。
     */
    abstractSource?: string;
    /**
     * 本次生成时采用的全文来源（plan/1.0.29；informationLevel="full_text" 时出现，
     * 小写 source id：unpaywall / openalex / semantic_scholar / europepmc / arxiv）。
     */
    fullTextSource?: string;
    /** 本次生成时使用的全文长度（字符数；informationLevel="full_text" 时出现） */
    fullTextChars?: number;
    /** 文献 id（批量/持久化接口返回；单篇旧接口可能缺省） */
    literatureId?: string;
    /** 生成时间（毫秒） */
    generatedAt?: number;
    /** 批量接口：true 表示复用了已保存的 AI 总结（未重新调用模型） */
    cached?: boolean;
    /** 批量/持久化接口：本次是否已写回文献（缺省 = 未声明） */
    persisted?: boolean;
}

/** 批量生成总结的单篇成功项。 */
export interface AcademicAiLiteratureSummaryBatchItem extends AcademicAiLiteratureSummary {
    literatureId: string;
}

/** 批量生成总结的单篇失败项（后端返回 failed 列表）。 */
export interface AcademicAiLiteratureSummaryFailure {
    literatureId: string;
    citeKey?: string;
    title?: string;
    /** 失败原因（后端 detail / error） */
    error: string;
}

/** POST /academic/projects/:projectId/ai/literature-summaries 的返回。 */
export interface AcademicAiLiteratureSummaryBatch {
    projectId?: string;
    /** 本轮成功并已写回文献的总结（含结构化字段） */
    summaries: AcademicAiLiteratureSummaryBatchItem[];
    /** 单篇失败不拖垮批次；这里列出失败原因，可重试 */
    failed: AcademicAiLiteratureSummaryFailure[];
    generatedAt?: number;
}

/**
 * POST /academic/projects/:projectId/literature/:ref/enrich 的返回（plan/1.0.28）。
 *
 * 三种 200 情况：补全成功（enriched=true + abstract/source）；文献已有摘要
 * （enriched=false + reason）；未找到摘要（enriched=false + reason，如缺 DOI /
 * 来源未命中 / 未配置来源）。enriched=false 一律视为「未补全」，不得假装成功。
 */
export interface AcademicLiteratureEnrichResult {
    literatureId?: string;
    citeKey?: string;
    title?: string;
    /** 文献当前的摘要（补全成功时为新摘要；已存在摘要时也带回原摘要） */
    abstract?: string;
    /** 摘要来源（小写 source id：crossref/openalex/europepmc/semantic_scholar） */
    source?: string;
    /** true = 本次成功补全并写回文献；false = 未补全（看 reason） */
    enriched: boolean;
    /** enriched=false 时的原因（无 DOI / 未找到 / 已有摘要 / 未配置来源） */
    reason?: string;
}

/**
 * POST /academic/projects/:projectId/literature/:ref/fulltext 的返回（plan/1.0.29）。
 *
 * 三种 200 情况：抓取成功（enriched=true + source/url/chars，并已写回文献）；
 * 已有全文（enriched=false + reason + 可能带 source/chars）；未找到（enriched=false
 * + reason，如无 DOI / 未配置来源 / 无开放获取全文）。enriched=false 一律不得
 * 当作成功展示。项目/文献不存在 → 404。
 */
export interface AcademicLiteratureFullTextResult {
    literatureId?: string;
    citeKey?: string;
    title?: string;
    /** true = 本次成功抓取开放获取全文并写回文献；false = 未抓取（看 reason） */
    enriched: boolean;
    /** 全文来源（小写 id：unpaywall / openalex / semantic_scholar / europepmc / arxiv） */
    source?: string;
    /** 开放获取全文地址（https） */
    url?: string;
    /** 抓取到的正文字符数 */
    chars?: number;
    /** enriched=false 时的原因（已有全文 / 缺少 DOI / 未配置来源 / 未找到开放获取全文） */
    reason?: string;
}

/**
 * 文献是否已有可用的开放获取全文（plan/1.0.29）。
 *
 * 列表接口返回轻量投影 hasFullText / fullTextChars，优先用这两个字段判断；
 * 单篇读取（verify/update 返回的 entry）或旧后端只带 fullText 正文时，才按
 * 正文非空回退。UI 只用它决定是否显示「抓取全文」入口，绝不把全文正文渲染进列表。
 */
export function hasLiteratureFullText(
    entry:
        | Pick<AcademicLiteratureEntry, "fullText" | "hasFullText" | "fullTextChars">
        | null
        | undefined,
): boolean {
    if (!entry) return false;
    if (entry.hasFullText === true) return true;
    if (typeof entry.fullTextChars === "number" && entry.fullTextChars > 0) return true;
    return typeof entry.fullText === "string" && entry.fullText.trim() !== "";
}

/** AI 批量筛选建议；仍由用户点「采纳」后调用原 screening 端点落库。 */
export interface AcademicAiScreeningSuggestion {
    literatureId: string;
    citeKey: string;
    title: string;
    decision: AcademicScreeningDecisionValue;
    reason: string;
    /** 置信度，统一归一化为 0-1（后端给百分数时自动折算） */
    confidence?: number;
}

/** POST /academic/projects/:projectId/ai/screening-suggestions 的返回。 */
export interface AcademicAiScreeningSuggestions {
    suggestions: AcademicAiScreeningSuggestion[];
}

/** AI 章节审阅单条问题。 */
export interface AcademicAiReviewIssue {
    /** 严重程度：high / medium / low（后端可能返回中文，原样展示） */
    severity: string;
    /** 问题类别：逻辑 / 证据 / 表达 / 引用 等 */
    category: string;
    /** 稿件原文摘录（可选） */
    quote?: string;
    /** 问题描述 */
    issue: string;
    /** 修改建议 */
    suggestion: string;
}

/** 引用缺口：缺少引用支撑的论断 + 建议检索词。 */
export interface AcademicAiCitationGap {
    claim: string;
    query: string;
}

/** POST /academic/documents/:documentId/ai/review 的返回（只读，不落草稿）。 */
export interface AcademicAiReview {
    summary: string;
    issues: AcademicAiReviewIssue[];
    citationGaps: AcademicAiCitationGap[];
}

/** AI 引用推荐条目：只推荐项目文献库内 citeKey，插入由用户点击完成。 */
export interface AcademicAiCitationSuggestion {
    citeKey: string;
    title: string;
    year?: number;
    reason: string;
}

/** POST /academic/documents/:documentId/ai/citation-suggestions 的返回。 */
export interface AcademicAiCitationSuggestions {
    suggestions: AcademicAiCitationSuggestion[];
    /** 正文中缺少引用支撑的句子（后端 missingCitations） */
    missingCitations: string[];
}

// ---------------------------------------------------------------------------
// URL 工具
// ---------------------------------------------------------------------------

/** 路径段编码：DOI 里的 / 必须编码，否则会被当成额外路径层。 */
function seg(value: string): string {
    return encodeURIComponent(value);
}

/** 拼查询串，跳过 undefined / 空串。 */
function query(params: Record<string, string | number | undefined>): string {
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
        if (value === undefined || value === "") continue;
        search.set(key, String(value));
    }
    const text = search.toString();
    return text ? `?${text}` : "";
}

const JSON_HEADERS = { "Content-Type": "application/json" } as const;

/**
 * 兼容后端两种列表返回形状：`{ key: T[] }` 或裸数组。
 * P1/P2 新端点早期实现可能直接返回数组；统一在此收敛，组件只处理数组。
 */
function unwrapList<T>(value: unknown, key: string): T[] {
    if (Array.isArray(value)) return value as T[];
    if (value && typeof value === "object") {
        const inner = (value as Record<string, unknown>)[key];
        if (Array.isArray(inner)) return inner as T[];
        // 常见别名（results / items）兜底。
        for (const alias of ["results", "items"]) {
            const candidate = (value as Record<string, unknown>)[alias];
            if (Array.isArray(candidate)) return candidate as T[];
        }
    }
    return [];
}

/**
 * 兼容 `{ key: T }` 包装与直接对象两种返回形状；包装缺失时把原对象当作 T。
 */
function unwrapItem<T>(value: unknown, key: string): T {
    if (value && typeof value === "object" && !Array.isArray(value)) {
        const record = value as Record<string, unknown>;
        const inner = record[key];
        if (inner && typeof inner === "object") return inner as T;
    }
    return value as T;
}

/**
 * 单端点未实现（404/405/501）或服务未启用（503）时返回 true：
 * 新功能后端可能尚未部署，UI 据此提示「后端未启用」而不是报通用失败。
 */
export function isEndpointUnavailable(error: unknown): boolean {
    const status = requestErrorStatus(error);
    return status === 404 || status === 405 || status === 501 || status === 503;
}

/** 后端通用状态文案（sanitizeError 在无业务 detail 时的兜底输出）。 */
function genericStatusMessage(message: string): boolean {
    return (
        message === "" ||
        message === "服务暂时不可用，请稍后重试" ||
        message === "请求的资源不存在" ||
        message === "操作失败，请重试"
    );
}

/**
 * AI 助手不可用时返回给 UI 的提示；null = 普通业务错误，调用方展示 error.message。
 *
 * 后端契约（plan/1.0.27）：AI 网关未配置 → 503；项目/文档不存在 → 404（带业务
 * detail）。因此 404 只有落到通用文案（路由不存在，即后端未部署）时才视为
 * 「AI 未启用」，带业务 detail 的 404 仍按真实错误展示，避免掩盖权限问题。
 */
export function aiUnavailableMessage(error: unknown): string | null {
    const status = requestErrorStatus(error);
    const detail = error instanceof Error ? error.message.trim() : "";
    if (status === 503) {
        if (genericStatusMessage(detail)) {
            return "AI 未启用：未配置 AI 网关（AI_GATEWAY__API_KEY），请联系管理员。";
        }
        return detail.includes("AI") || detail.includes("未启用") ? detail : "AI 未启用：" + detail;
    }
    if (status === 405 || status === 501) {
        return "AI 未启用：后端 AI 接口尚未部署，请部署最新 app-ts。";
    }
    if (status === 404 && genericStatusMessage(detail)) {
        return "AI 未启用：后端 AI 接口尚未部署，请部署最新 app-ts。";
    }
    return null;
}

/**
 * AI 调用失败（非「未启用」）的用户可读文案：优先展示后端 { detail }（client 已
 * sanitize），被 5xx 兜底成通用文案时再按状态给出更具体的提示（502 = 模型失败）。
 */
export function aiFailureMessage(error: unknown, fallback: string): string {
    const detail = error instanceof Error ? error.message.trim() : "";
    if (detail !== "" && !genericStatusMessage(detail)) return detail;
    if (requestErrorStatus(error) === 502) {
        return "AI 生成失败：模型服务暂时不可用或未返回有效结果，请稍后重试。";
    }
    return fallback;
}

/**
 * 归一化单篇 AI 总结（兼容后端直出 / {summary:...} 包装与字段别名）。
 * reference 提供 literatureId/citeKey 兜底，供批量结果逐篇对齐。
 */
function normalizeAiLiteratureSummary(
    value: unknown,
    reference: { literatureId?: string; citeKey?: string } = {},
): AcademicAiLiteratureSummary {
    const record = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
    const result: AcademicAiLiteratureSummary = {
        citeKey: typeof record.citeKey === "string" ? record.citeKey : (reference.citeKey ?? ""),
        title: typeof record.title === "string" ? record.title : "",
        problem: typeof record.problem === "string" ? record.problem : "",
        method: typeof record.method === "string" ? record.method : "",
        findings: typeof record.findings === "string" ? record.findings : "",
        limitations: typeof record.limitations === "string" ? record.limitations : "",
        relevance: typeof record.relevance === "string" ? record.relevance : "",
        basedOnAbstracts: Boolean(record.basedOnAbstracts ?? record.basedOnAbstract ?? false),
    };
    // plan/1.0.28/1.0.29：信息充分度 + 摘要/全文来源（兼容 snake_case）。
    const level = record.informationLevel ?? record.information_level;
    if (level === "abstract" || level === "metadata" || level === "full_text") {
        result.informationLevel = level;
    }
    const abstractSource = record.abstractSource ?? record.abstract_source;
    if (typeof abstractSource === "string" && abstractSource.trim() !== "") {
        result.abstractSource = abstractSource.trim();
    }
    const fullTextSource = record.fullTextSource ?? record.full_text_source;
    if (typeof fullTextSource === "string" && fullTextSource.trim() !== "") {
        result.fullTextSource = fullTextSource.trim();
    }
    const fullTextChars = finiteNumber(record.fullTextChars ?? record.full_text_chars);
    if (fullTextChars !== undefined && fullTextChars > 0) {
        result.fullTextChars = Math.trunc(fullTextChars);
    }
    const literatureId =
        typeof record.literatureId === "string" && record.literatureId !== ""
            ? record.literatureId
            : reference.literatureId;
    if (literatureId) result.literatureId = literatureId;
    const generatedAt = finiteNumber(record.generatedAt ?? record.generated_at);
    if (generatedAt !== undefined) result.generatedAt = generatedAt;
    if (typeof record.cached === "boolean") result.cached = record.cached;
    const persisted = record.persisted ?? record.saved;
    if (typeof persisted === "boolean") result.persisted = persisted;
    return result;
}

/** 有限数字；后端/旧数据可能给字符串，无法解析返回 undefined。 */
function finiteNumber(value: unknown): number | undefined {
    const num =
        typeof value === "number"
            ? value
            : typeof value === "string" && value.trim() !== ""
              ? Number(value)
              : Number.NaN;
    return Number.isFinite(num) ? num : undefined;
}

/** 字符串数组（丢弃非字符串项）。 */
function stringList(value: unknown): string[] {
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

/** 归一化质量评价（camelCase 为主，兼容 snake_case 与字符串分数）。 */
function normalizeQualityAppraisal(value: unknown): AcademicQualityAppraisal {
    const record = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
    const rawDimensions = (
        record.dimensions && typeof record.dimensions === "object" ? record.dimensions : {}
    ) as Record<string, unknown>;
    const dimensions: Record<string, number> = {};
    for (const [name, score] of Object.entries(rawDimensions)) {
        const parsed = finiteNumber(score);
        if (parsed !== undefined) dimensions[name] = parsed;
    }
    const result: AcademicQualityAppraisal = {
        literatureId: String(record.literatureId ?? record.literature_id ?? ""),
        dimensions,
    };
    if (typeof record.id === "string") result.id = record.id;
    if (typeof record.projectId === "string") result.projectId = record.projectId;
    const overall = finiteNumber(record.overall);
    if (overall !== undefined) result.overall = overall;
    if (typeof record.notes === "string") result.notes = record.notes;
    if (typeof record.reviewerUid === "string") result.reviewerUid = record.reviewerUid;
    const updatedAt = finiteNumber(record.updatedAt ?? record.updated_at);
    if (updatedAt !== undefined) result.updatedAt = updatedAt;
    return result;
}

/** 归一化全局文献库条目（在项目文献条目上补来源项目）。 */
function normalizeGlobalLibraryEntry(value: unknown): AcademicGlobalLibraryEntry {
    const record = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
    const entry: AcademicGlobalLibraryEntry = {
        id: String(record.id ?? record.literatureId ?? ""),
        citeKey: String(record.citeKey ?? record.cite_key ?? ""),
        title: String(record.title ?? ""),
        authors: stringList(record.authors),
        source: typeof record.source === "string" ? record.source : "library",
        verified: Boolean(record.verified),
        importedAt: finiteNumber(record.importedAt ?? record.imported_at) ?? 0,
    };
    const year = finiteNumber(record.year);
    if (year !== undefined) entry.year = year;
    if (typeof record.venue === "string") entry.venue = record.venue;
    if (typeof record.doi === "string") entry.doi = record.doi;
    if (typeof record.url === "string") entry.url = record.url;
    if (typeof record.abstract === "string") entry.abstract = record.abstract;
    if (typeof record.notes === "string") entry.notes = record.notes;
    if (typeof record.aiSummary === "string") entry.aiSummary = record.aiSummary;
    const aiSummaryAt = finiteNumber(record.aiSummaryAt ?? record.ai_summary_at);
    if (aiSummaryAt !== undefined) entry.aiSummaryAt = aiSummaryAt;
    if (Array.isArray(record.tags)) entry.tags = stringList(record.tags);
    if (Array.isArray(record.keywords)) entry.keywords = stringList(record.keywords);
    if (typeof record.readingStatus === "string") {
        entry.readingStatus = record.readingStatus as AcademicLiteratureEntry["readingStatus"];
    }
    const verifiedAt = finiteNumber(record.verifiedAt ?? record.verified_at);
    if (verifiedAt !== undefined) entry.verifiedAt = verifiedAt;
    if (typeof record.projectId === "string") entry.projectId = record.projectId;
    if (typeof record.projectTitle === "string") entry.projectTitle = record.projectTitle;
    else if (typeof record.projectName === "string") entry.projectTitle = record.projectName;
    return entry;
}

/** 归一化公开分享快照（只读白名单字段；缺失字段给安全空值）。 */
function normalizeSharedSnapshot(value: unknown): AcademicSharedProjectSnapshot {
    const source = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
    const shareRaw = (
        source.share && typeof source.share === "object" ? source.share : {}
    ) as Record<string, unknown>;
    const projectRaw = (
        source.project && typeof source.project === "object" ? source.project : {}
    ) as Record<string, unknown>;

    const share: AcademicSharedProjectSnapshot["share"] = {
        token: String(shareRaw.token ?? ""),
        projectId: String(shareRaw.projectId ?? ""),
        mode: typeof shareRaw.mode === "string" ? shareRaw.mode : "read",
    };
    const expiresAt = finiteNumber(shareRaw.expiresAt);
    if (expiresAt !== undefined) share.expiresAt = expiresAt;
    const createdAt = finiteNumber(shareRaw.createdAt);
    if (createdAt !== undefined) share.createdAt = createdAt;

    const project: AcademicSharedProject = {
        id: String(projectRaw.id ?? ""),
        title: typeof projectRaw.title === "string" ? projectRaw.title : "未命名项目",
        field: typeof projectRaw.field === "string" ? projectRaw.field : "",
        paperType: typeof projectRaw.paperType === "string" ? projectRaw.paperType : "",
        stage: typeof projectRaw.stage === "string" ? projectRaw.stage : "",
        language: projectRaw.language === "en" ? "en" : "zh",
        citationStyle:
            typeof projectRaw.citationStyle === "string"
                ? (projectRaw.citationStyle as AcademicCitationStyle)
                : "plain",
    };
    if (typeof projectRaw.targetJournal === "string") project.targetJournal = projectRaw.targetJournal;
    if (typeof projectRaw.deadline === "string") project.deadline = projectRaw.deadline;
    if (typeof projectRaw.researchQuestion === "string") {
        project.researchQuestion = projectRaw.researchQuestion;
    }
    if (Array.isArray(projectRaw.keywords)) project.keywords = stringList(projectRaw.keywords);
    if (Array.isArray(projectRaw.contributions)) {
        project.contributions = stringList(projectRaw.contributions);
    }

    const documents = (Array.isArray(source.documents) ? source.documents : []).map((item) => {
        const record = (item && typeof item === "object" ? item : {}) as Record<string, unknown>;
        const rawSections = Array.isArray(record.sections) ? record.sections : [];
        const sections: AcademicSharedSection[] = rawSections.map((sectionValue, index) => {
            const section = (
                sectionValue && typeof sectionValue === "object" ? sectionValue : {}
            ) as Record<string, unknown>;
            return {
                key: String(section.key ?? `section-${index + 1}`),
                title: typeof section.title === "string" ? section.title : `第 ${index + 1} 节`,
                content: typeof section.content === "string" ? section.content : "",
                order: finiteNumber(section.order) ?? index,
            };
        });
        sections.sort((a, b) => a.order - b.order || a.key.localeCompare(b.key));
        const document: AcademicSharedDocument = {
            id: String(record.id ?? ""),
            title: typeof record.title === "string" ? record.title : "未命名稿件",
            kind: typeof record.kind === "string" ? record.kind : "draft",
            sections,
        };
        return document;
    });

    const literature = (Array.isArray(source.literature) ? source.literature : []).map((item) => {
        const record = (item && typeof item === "object" ? item : {}) as Record<string, unknown>;
        const entry: AcademicSharedLiteratureEntry = {
            citeKey: String(record.citeKey ?? ""),
            title: typeof record.title === "string" ? record.title : "未命名文献",
            authors: stringList(record.authors),
        };
        const year = finiteNumber(record.year);
        if (year !== undefined) entry.year = year;
        if (typeof record.venue === "string") entry.venue = record.venue;
        if (typeof record.doi === "string") entry.doi = record.doi;
        if (typeof record.url === "string") entry.url = record.url;
        if (typeof record.abstract === "string") entry.abstract = record.abstract;
        return entry;
    });

    return { share, project, documents, literature };
}

function projectPath(projectId: string, suffix = ""): string {
    return `/academic/projects/${seg(projectId)}${suffix}`;
}

function documentPath(documentId: string, suffix = ""): string {
    return `/academic/documents/${seg(documentId)}${suffix}`;
}

/** 章节保存（POST .../sections）：body { key?, title, content? }。 */
function saveSectionRequest(documentId: string, input: AcademicSectionInput) {
    return request<{ document: AcademicDocument }>(documentPath(documentId, "/sections"), {
        method: "POST",
        headers: { ...getAuthHeaders(), ...JSON_HEADERS },
        body: JSON.stringify(input),
    });
}

/**
 * 下载二进制响应（Word / 投稿包）：带鉴权头，非 2xx 解析后端 { detail } 抛出；
 * 网关 HTML 错误页回落到兜底文案。
 */
async function downloadBlob(
    endpoint: string,
    fallback: { notFound: string; message: string },
): Promise<Blob> {
    const response = await fetch(`${API_BASE_URL}${endpoint}`, {
        headers: { ...getAuthHeaders(), "X-Requested-With": "XMLHttpRequest" },
    });
    if (!response.ok) {
        let detail = "";
        try {
            const parsed = (await response.json()) as { detail?: unknown };
            if (typeof parsed.detail === "string" && parsed.detail) detail = parsed.detail;
        } catch {
            // 非 JSON（网关 HTML 错误页）→ 走通用提示
        }
        throw new Error(detail || (response.status === 404 ? fallback.notFound : fallback.message));
    }
    return response.blob();
}

// ---------------------------------------------------------------------------
// API
// ---------------------------------------------------------------------------

/**
 * 科研工作台全部端点。写操作统一 POST/PATCH/DELETE + JSON body；读操作显式带
 * getAuthHeaders()（与其它域模块保持一致，client 也会兜底注入）。
 */
export const academicApi = {
    // ---- 人工审批 ----
    listApprovals: (projectId: string) =>
        request<AcademicApproval[]>(projectPath(projectId, "/approvals"), {
            headers: getAuthHeaders(),
        }),
    requestApproval: (projectId: string, kind: AcademicApprovalKind, note?: string) =>
        request<AcademicApproval>(projectPath(projectId, "/approvals"), {
            method: "POST",
            headers: { "Content-Type": "application/json", ...getAuthHeaders() },
            body: JSON.stringify({ kind, ...(note ? { note } : {}) }),
        }),
    decideApproval: (approvalId: string, approved: boolean, note?: string) =>
        request<AcademicApproval>(`/academic/approvals/${seg(approvalId)}/decision`, {
            method: "POST",
            headers: { "Content-Type": "application/json", ...getAuthHeaders() },
            body: JSON.stringify({ approved, ...(note ? { note } : {}) }),
        }),

    // ---- 项目 ----
    listProjects: (options: { archived?: "only" | "all" } = {}) =>
        request<{ projects: AcademicProjectSummary[] }>(
            `/academic/projects${options.archived ? `?archived=${options.archived}` : ""}`,
            { headers: getAuthHeaders() },
        ),

    createProject: (body: AcademicProjectCreateInput) =>
        request<AcademicProjectDetail>("/academic/projects", {
            method: "POST",
            headers: { ...getAuthHeaders(), ...JSON_HEADERS },
            body: JSON.stringify(body),
        }),

    getProject: (projectId: string) =>
        request<AcademicProjectDetail>(projectPath(projectId), {
            headers: getAuthHeaders(),
        }),

    updateProject: (projectId: string, patch: AcademicProjectPatchInput) =>
        request<AcademicProjectDetail>(projectPath(projectId), {
            method: "PATCH",
            headers: { ...getAuthHeaders(), ...JSON_HEADERS },
            body: JSON.stringify(patch),
        }),

    /** 移入回收站（软删除）。 */
    deleteProject: (projectId: string) =>
        request<{ deleted: boolean; archived: boolean; archivedAt: number }>(projectPath(projectId), {
            method: "DELETE",
            headers: getAuthHeaders(),
        }),

    restoreProject: (projectId: string) =>
        request<import("./academic").AcademicProjectDetail>(projectPath(projectId, "/restore"), {
            method: "POST",
            headers: getAuthHeaders(),
        }),

    /** 永久删除：级联清理子数据（回收站内操作）。 */
    purgeProject: (projectId: string) =>
        request<{ deleted: boolean; counts: Record<string, unknown> }>(projectPath(projectId, "/purge"), {
            method: "DELETE",
            headers: getAuthHeaders(),
        }),

    /** 阶段门禁 checklist（只读，不会写库；门禁服务未启用时后端 503）。 */
    getProjectGates: (projectId: string) =>
        request<AcademicStageGateReport>(projectPath(projectId, "/gates"), {
            headers: getAuthHeaders(),
        }),

    /**
     * 同步进度：按 autoRule 自动打勾计划任务；autoMode=auto 且当前阶段门禁就绪时
     * 自动推进一个阶段（当前→待确认、下一阶段→进行中）。approved 仍需人工。
     */
    syncProjectGates: (projectId: string) =>
        request<AcademicGateSyncResult>(projectPath(projectId, "/gates/sync"), {
            method: "POST",
            headers: getAuthHeaders(),
        }),

    /** 研究顾问：规则化「下一步建议」（不调用 LLM，不编造）。 */
    getNextActions: (projectId: string) =>
        request<AcademicResearchAdvice>(projectPath(projectId, "/next-actions"), {
            headers: getAuthHeaders(),
        }),

    /**
     * AI 阶段建议（只读卡片）：基于项目当前阶段状态生成并持久化到
     * advice[stage]；成功后由调用方 onChanged() 刷新详情。
     * 无 AI 网关时后端 503，失败时 502。
     */
    generateStageAdvice: async (projectId: string, stage: AcademicStage): Promise<AcademicStageAdvice> => {
        const raw = await request<Record<string, unknown>>(projectPath(projectId, "/stage-advice"), {
            method: "POST",
            headers: { ...getAuthHeaders(), ...JSON_HEADERS },
            body: JSON.stringify({ stage }),
        });
        const inner = (raw.stageAdvice ?? raw) as Record<string, unknown>;
        const result: AcademicStageAdvice = {
            stage: (typeof inner.stage === "string" ? inner.stage : stage) as AcademicStage,
            advice: typeof inner.advice === "string" ? inner.advice : "",
        };
        if (typeof inner.projectId === "string") result.projectId = inner.projectId;
        if (typeof inner.stageLabel === "string") result.stageLabel = inner.stageLabel;
        if (typeof inner.generatedAt === "number") result.generatedAt = inner.generatedAt;
        return result;
    },

    // ---- 文献库 ----
    listLiterature: (projectId: string, params: { limit?: number; offset?: number } = {}) =>
        request<AcademicLiteraturePage>(
            projectPath(projectId, `/literature${query({ limit: params.limit, offset: params.offset })}`),
            { headers: getAuthHeaders() },
        ),

    /**
     * 单篇文献详情（plan/1.0.29）：GET /academic/projects/:projectId/literature/:ref。
     * 与列表的轻量投影不同，本条读到的是完整 entry（含 fullText 正文），供阅读弹窗
     * 只读展示；ref = literatureId / citeKey / DOI。项目/文献不存在 → 404。
     */
    getLiterature: async (projectId: string, ref: string): Promise<AcademicLiteratureEntry> => {
        const reference = ref.trim();
        if (reference === "") throw new Error("缺少文献标识（literatureId / citeKey / DOI）");
        const raw = await request<Record<string, unknown>>(
            projectPath(projectId, `/literature/${seg(reference)}`),
            { headers: getAuthHeaders() },
        );
        const record = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
        // 后端返回 { entry }；兼容裸 entry（旧实现）。
        return (record.entry ?? record) as AcademicLiteratureEntry;
    },

    addLiterature: (projectId: string, input: AcademicLiteratureInput) =>
        request<AcademicLiteratureAddResult>(projectPath(projectId, "/literature"), {
            method: "POST",
            headers: { ...getAuthHeaders(), ...JSON_HEADERS },
            body: JSON.stringify(input),
        }),

    /** ref = 文献 id / citeKey / DOI */
    verifyLiterature: (projectId: string, ref: string) =>
        request<AcademicLiteratureVerifyResult>(projectPath(projectId, `/literature/${seg(ref)}/verify`), {
            method: "POST",
            headers: { ...getAuthHeaders(), ...JSON_HEADERS },
            body: JSON.stringify({}),
        }),

    /** 更新文献元数据（tags/notes/readingStatus/keywords；身份字段不可改）。 */
    updateLiterature: (projectId: string, ref: string, patch: AcademicLiteraturePatchInput) =>
        request<{ entry: AcademicLiteratureEntry }>(projectPath(projectId, `/literature/${seg(ref)}`), {
            method: "PATCH",
            headers: { ...getAuthHeaders(), ...JSON_HEADERS },
            body: JSON.stringify(patch),
        }),

    /** ref = 文献 id / citeKey / DOI */
    deleteLiterature: (projectId: string, ref: string) =>
        request<{ deleted: boolean }>(projectPath(projectId, `/literature/${seg(ref)}`), {
            method: "DELETE",
            headers: getAuthHeaders(),
        }),

    exportBibtex: (projectId: string) =>
        request<{ bibtex: string }>(projectPath(projectId, "/literature/export"), {
            headers: getAuthHeaders(),
        }),

    /** 在线检索（不需要项目）。 */
    searchLiterature: (
        q: string,
        params: { limit?: number; source?: AcademicLiteratureSearchSource } = {},
    ) =>
        request<{ hits: AcademicLiteratureHit[] }>(
            `/academic/literature/search${query({ q, limit: params.limit, source: params.source })}`,
            { headers: getAuthHeaders() },
        ),

    // ---- 稿件 ----
    listDocuments: (projectId: string) =>
        request<{ documents: AcademicDocumentSummary[] }>(projectPath(projectId, "/documents"), {
            headers: getAuthHeaders(),
        }),

    createDocument: (projectId: string, body: { kind: AcademicDocumentKind; title: string }) =>
        request<{ document: AcademicDocument }>(projectPath(projectId, "/documents"), {
            method: "POST",
            headers: { ...getAuthHeaders(), ...JSON_HEADERS },
            body: JSON.stringify(body),
        }),

    getDocument: (documentId: string) =>
        request<{ document: AcademicDocument }>(documentPath(documentId), {
            headers: getAuthHeaders(),
        }),

    /** 保存/更新章节（body { key, title, content }；key 省略时后端按标题匹配）。 */
    saveSection: saveSectionRequest,
    /** 旧名，与 saveSection 等价（保留兼容）。 */
    upsertSection: saveSectionRequest,

    deleteSection: (documentId: string, sectionKey: string) =>
        request<{ document: AcademicDocument }>(
            documentPath(documentId, `/sections/${seg(sectionKey)}`),
            { method: "DELETE", headers: getAuthHeaders() },
        ),

    exportDocument: (documentId: string, format: "markdown" | "latex") =>
        request<{ text: string; title: string }>(
            documentPath(documentId, `/export${query({ format })}`),
            { headers: getAuthHeaders() },
        ),

    /**
     * 导入已有 Word（multipart 字段 file；可选 title / kind）。
     * 后端解析章节、把原文件上传到 05_论文，返回新文档与来源信息。
     */
    importDocumentDocx: (
        projectId: string,
        file: File,
        opts: { title?: string; kind?: AcademicDocumentKind } = {},
    ) => {
        const form = new FormData();
        form.append("file", file);
        if (opts.title) form.append("title", opts.title);
        if (opts.kind) form.append("kind", opts.kind);
        // 不设置 Content-Type：由浏览器生成 multipart boundary。
        return request<{ document: AcademicDocument; source: AcademicDocumentSource }>(
            projectPath(projectId, "/documents/import"),
            { method: "POST", headers: getAuthHeaders(), body: form },
        );
    },

    /**
     * 从项目云盘导入已有 Word 作为写作文档（论文模板）：
     * body { uploadUuid, title?, kind? } → { document, source }。
     * 与导入上传稿同语义，只是文件已在云盘（无需再上传）。
     */
    importDocumentFromCloud: (
        projectId: string,
        input: { uploadUuid: string; title?: string; kind?: AcademicDocumentKind },
    ) =>
        request<{ document: AcademicDocument; source: AcademicDocumentSource }>(
            projectPath(projectId, "/documents/import-from-cloud"),
            {
                method: "POST",
                headers: { ...getAuthHeaders(), ...JSON_HEADERS },
                body: JSON.stringify(input),
            },
        ),

    /** 导出 Word 二进制（直接下载，不落云盘）；失败时解析后端 { detail }。 */
    downloadDocumentDocx: (documentId: string): Promise<Blob> =>
        downloadBlob(documentPath(documentId, "/export/docx"), {
            notFound: "文档不存在或无权访问",
            message: "导出 Word 失败",
        }),

    /**
     * 下载投稿包（zip）：后端先校验稿件并通过投稿审批，未通过返回 409/422，
     * 服务未启用返回 503；错误体 { detail } 原样交给调用方展示。
     */
    /** 项目备份（项目/文献/稿件/事件审计导出）。 */
    downloadProjectBackup: (projectId: string): Promise<Blob> =>
        downloadBlob(projectPath(projectId, "/export"), {
            notFound: "项目不存在或无权访问",
            message: "导出项目备份失败",
        }),

    downloadSubmissionPackage: (documentId: string): Promise<Blob> =>
        downloadBlob(documentPath(documentId, "/package"), {
            notFound: "文档不存在或无权访问",
            message: "下载投稿包失败",
        }),

    /** 生成 Word 并回存到项目云盘 05_论文，返回云盘文件信息（同时更新 lastExport）。 */
    saveDocumentDocx: (documentId: string) =>
        request<AcademicDocumentExport>(documentPath(documentId, "/export/docx"), {
            method: "POST",
            headers: getAuthHeaders(),
        }),

    // ---- 实验 ----
    experiments: (projectId: string, limit = 20) =>
        request<{ experiments: AcademicExperiment[] }>(
            projectPath(projectId, `/experiments${query({ limit })}`),
            { headers: getAuthHeaders() },
        ),

    /** 仅 queued/running 可取消；已终态后端返回 { cancelled: false }。 */
    cancelExperiment: (experimentId: string) =>
        request<{ cancelled: boolean }>(`/academic/experiments/${seg(experimentId)}/cancel`, {
            method: "POST",
            headers: getAuthHeaders(),
        }),

    // ---- 证据 ----
    evidence: (projectId: string, params: { limit?: number; offset?: number } = {}) =>
        request<AcademicEvidencePage>(
            projectPath(projectId, `/evidence${query({ limit: params.limit, offset: params.offset })}`),
            { headers: getAuthHeaders() },
        ),

    getEvidenceRun: (projectId: string, runId: string) =>
        request<{ run: AcademicRun }>(projectPath(projectId, `/evidence/runs/${seg(runId)}`), {
            headers: getAuthHeaders(),
        }),

    // ---- 校验 ----
    /** 只读检查（无副作用）；documentId 缺省 = 校验项目全部稿件。 */
    validateProject: (projectId: string, body: { documentId?: string } = {}) =>
        request<{ report: AcademicValidationReport }>(projectPath(projectId, "/validation"), {
            method: "POST",
            headers: { ...getAuthHeaders(), ...JSON_HEADERS },
            body: JSON.stringify(body),
        }),

    // ---- 分析 ----
    /** 生成结果表/多 run 对比；summary 写 results_summary.md，compare 写 results_comparison.md。 */
    generateResults: (
        projectId: string,
        body: { documentId?: string; mode?: "summary" | "compare"; runIds?: string[] } = {},
    ) =>
        request<AcademicAnalysisResult>(projectPath(projectId, "/analysis/results"), {
            method: "POST",
            headers: { ...getAuthHeaders(), ...JSON_HEADERS },
            body: JSON.stringify(body),
        }),

    // ---- 学术空间 ----
    getWorkspace: (projectId: string) =>
        request<{ workspace: AcademicWorkspace }>(projectPath(projectId, "/workspace"), {
            headers: getAuthHeaders(),
        }),

    /** 幂等确保空间存在（内部 ensureProject）；云盘不可用时后端 503。 */
    ensureWorkspace: (projectId: string) =>
        request<{ workspace: AcademicWorkspace }>(projectPath(projectId, "/workspace"), {
            method: "POST",
            headers: getAuthHeaders(),
        }),

    listWorkspaceFiles: (projectId: string, kind: AcademicWorkspaceFolderKind, limit = 50) =>
        request<AcademicWorkspaceFilePage>(
            projectPath(projectId, `/workspace/files${query({ kind, limit })}`),
            { headers: getAuthHeaders() },
        ),

    /** 项目文件聚合：学术空间 7 个目录 + 写作文档来源/回存（无空间时 files 仅文档条目）。 */
    listProjectFiles: (projectId: string) =>
        request<AcademicProjectFiles>(projectPath(projectId, "/files"), {
            headers: getAuthHeaders(),
        }),

    // ---- DAG 计划历史（uid 维度；传 projectId 时只看该科研项目） ----
    plans: (limit = 20, chatSessionId?: string, projectId?: string) =>
        request<{ runs: AcademicPlanRunSummary[] }>(
            `/chat/plans${query({ limit, chat_session_id: chatSessionId, project_id: projectId })}`,
            { headers: getAuthHeaders() },
        ),

    /** 详情复用 GET /chat/plans/:runId；plan 为 DAG 快照。 */
    getPlanRun: (runId: string) =>
        request<AcademicPlanRunDetail>(`/chat/plans/${seg(runId)}`, {
            headers: getAuthHeaders(),
        }),

    /** 提交稿件：要求校验通过且消耗一次已批准的 submission 审批（一次一用）。 */
    submitDocument: (documentId: string) =>
        request<{
            submitted: boolean;
            documentId: string;
            approvalId: string;
            file: { uploadUuid: string; fileName: string; folderId: number; createdAt: number };
        }>(`/academic/documents/${seg(documentId)}/submit`, {
            method: "POST",
            headers: getAuthHeaders(),
        }),

    /** 取消 running/paused 的计划运行。 */
    cancelPlanRun: (runId: string) =>
        request<{ runId: string; cancelled: boolean }>(`/chat/plans/${seg(runId)}/cancel`, {
            method: "POST",
            headers: getAuthHeaders(),
        }),

    /** 恢复 paused/failed 的计划运行；仍在审批门禁时返回 paused=true。 */
    resumePlanRun: (runId: string) =>
        request<{
            runId: string;
            ok: boolean;
            paused?: boolean;
            approvalId?: string;
            failed: string[];
            skipped: string[];
            outputs: Record<string, string>;
        }>(`/chat/plans/${seg(runId)}/resume`, {
            method: "POST",
            headers: getAuthHeaders(),
        }),

    // ---- 动态 ----
    /** SSE 事件流地址（EventSource 使用；同源 cookie 认证）。 */
    eventsStreamUrl: (projectId: string): string =>
        `${API_BASE_URL}/academic/projects/${seg(projectId)}/events/stream`,

    listEvents: (projectId: string, limit = 50, offset = 0) =>
        request<{ events: AcademicEventRecord[] }>(
            projectPath(projectId, `/events${query({ limit, offset })}`),
            { headers: getAuthHeaders() },
        ),

    // ---- 项目自动推进（Autopilot） ----
    getAutopilot: (projectId: string) =>
        request<AcademicAutopilotSetting>(projectPath(projectId, "/autopilot"), {
            headers: getAuthHeaders(),
        }),
    patchAutopilot: (
        projectId: string,
        patch: { mode?: AcademicAutopilotMode; maxActionsPerDay?: number; stopped?: boolean },
    ) =>
        request<AcademicAutopilotSetting>(projectPath(projectId, "/autopilot"), {
            method: "PATCH",
            headers: { ...getAuthHeaders(), ...JSON_HEADERS },
            body: JSON.stringify(patch),
        }),
    tickAutopilot: (projectId: string) =>
        request<Record<string, unknown>>(projectPath(projectId, "/autopilot/tick"), {
            method: "POST",
            headers: getAuthHeaders(),
        }),
    stopAutopilot: (projectId: string) =>
        request<AcademicAutopilotSetting>(projectPath(projectId, "/autopilot/stop"), {
            method: "POST",
            headers: getAuthHeaders(),
        }),
    resumeAutopilot: (projectId: string) =>
        request<AcademicAutopilotSetting>(projectPath(projectId, "/autopilot/resume"), {
            method: "POST",
            headers: getAuthHeaders(),
        }),

    // ---- 站内通知 ----
    listNotifications: (limit = 20, unreadOnly = false) =>
        request<{ notifications: AcademicNotification[]; unreadCount: number }>(
            `/academic/notifications${query({ limit, ...(unreadOnly ? { unread: 1 } : {}) })}`,
            { headers: getAuthHeaders() },
        ),

    markNotificationRead: (id: string) =>
        request<{ read: boolean }>(`/academic/notifications/${seg(id)}/read`, {
            method: "POST",
            headers: getAuthHeaders(),
        }),

    // ------------------------------------------------------------------
    // 科研 P1/P2（plan/1.0.25）：文献多源 / 系统综述 / 写作交付 / 协作 / LLM Autopilot
    // ------------------------------------------------------------------

    // ---- 文献多源检索（六源合并去重；旧 GET searchLiterature 保留） ----
    /**
     * 多源检索（POST）：body { q, sources?, limit?, projectId?, save?, name? }。
     * save=true 且带 projectId 时后端同时落一条保存检索式（返回 savedSearch）。
     */
    searchLiteratureSources: async (body: {
        q: string;
        sources?: AcademicSearchSource[];
        limit?: number;
        projectId?: string;
        save?: boolean;
        name?: string;
    }): Promise<AcademicMultiSearchResult> => {
        const raw = await request<Record<string, unknown>>("/academic/literature/search", {
            method: "POST",
            headers: { ...getAuthHeaders(), ...JSON_HEADERS },
            body: JSON.stringify({
                q: body.q,
                ...(body.sources && body.sources.length > 0 ? { sources: body.sources } : {}),
                ...(body.limit ? { limit: body.limit } : {}),
                ...(body.projectId ? { projectId: body.projectId } : {}),
                ...(body.save ? { save: true } : {}),
                ...(body.name ? { name: body.name } : {}),
            }),
        });
        const result: AcademicMultiSearchResult = { hits: unwrapList<AcademicSearchHit>(raw, "hits") };
        if (typeof raw.total === "number") result.total = raw.total;
        if (raw.savedSearch && typeof raw.savedSearch === "object") {
            result.savedSearch = raw.savedSearch as AcademicSavedSearch;
        }
        return result;
    },

    /**
     * OpenAlex 引用图（只读，可选端点）：DOI → { citedBy, references, related }。
     * 引用图服务未装配时后端 503，调用方自行展示「引用图服务未启用」。
     */
    getCitationGraph: async (doi: string, limit?: number): Promise<AcademicCitationGraph> => {
        const raw = await request<Record<string, unknown>>(
            `/academic/literature/citation-graph${query({ doi, limit })}`,
            { headers: getAuthHeaders() },
        );
        const graph = (raw.graph ?? raw) as Record<string, unknown>;
        return {
            ...(typeof graph.doi === "string" ? { doi: graph.doi } : {}),
            ...(typeof graph.workId === "string" ? { workId: graph.workId } : {}),
            citedBy: unwrapList<AcademicSearchHit>(graph, "citedBy"),
            references: unwrapList<AcademicSearchHit>(graph, "references"),
            related: unwrapList<AcademicSearchHit>(graph, "related"),
        };
    },

    // ---- 保存检索式（列表 / 新建 / 重跑 / 更新 / 删除） ----
    listSavedSearches: async (projectId: string): Promise<AcademicSavedSearch[]> =>
        unwrapList<AcademicSavedSearch>(
            await request<unknown>(projectPath(projectId, "/saved-searches"), { headers: getAuthHeaders() }),
            "savedSearches",
        ),

    createSavedSearch: async (
        projectId: string,
        input: AcademicSavedSearchInput,
    ): Promise<AcademicSavedSearch> =>
        unwrapItem<AcademicSavedSearch>(
            await request<unknown>(projectPath(projectId, "/saved-searches"), {
                method: "POST",
                headers: { ...getAuthHeaders(), ...JSON_HEADERS },
                body: JSON.stringify(input),
            }),
            "savedSearch",
        ),

    updateSavedSearch: async (
        searchId: string,
        patch: Partial<AcademicSavedSearchInput>,
    ): Promise<AcademicSavedSearch> =>
        unwrapItem<AcademicSavedSearch>(
            await request<unknown>(`/academic/saved-searches/${seg(searchId)}`, {
                method: "PATCH",
                headers: { ...getAuthHeaders(), ...JSON_HEADERS },
                body: JSON.stringify(patch),
            }),
            "savedSearch",
        ),

    /** 重跑保存检索式：命中写回 resultCount/lastRunAt，并返回本次 hits。 */
    runSavedSearch: async (
        searchId: string,
        options: { limit?: number } = {},
    ): Promise<AcademicSavedSearchRunResult> => {
        const raw = await request<Record<string, unknown>>(
            `/academic/saved-searches/${seg(searchId)}/run`,
            {
                method: "POST",
                headers: { ...getAuthHeaders(), ...JSON_HEADERS },
                body: JSON.stringify(options.limit ? { limit: options.limit } : {}),
            },
        );
        const hits = unwrapList<AcademicSearchHit>(raw, "hits");
        const savedSearch =
            raw.savedSearch && typeof raw.savedSearch === "object"
                ? (raw.savedSearch as AcademicSavedSearch)
                : undefined;
        const resultCount =
            typeof raw.total === "number"
                ? raw.total
                : typeof raw.resultCount === "number"
                  ? raw.resultCount
                  : savedSearch?.resultCount ?? hits.length;
        return { savedSearch, hits, resultCount };
    },

    deleteSavedSearch: async (searchId: string): Promise<boolean> => {
        const raw = await request<unknown>(`/academic/saved-searches/${seg(searchId)}`, {
            method: "DELETE",
            headers: getAuthHeaders(),
        });
        return raw === undefined || Boolean((raw as { deleted?: boolean }).deleted ?? true);
    },

    // ---- 系统综述：纳排标准 / 筛选判定 / PRISMA ----
    /** 未配置时返回 null（criteria:null），不报错。 */
    getScreeningCriteria: async (projectId: string): Promise<AcademicScreeningCriteria | null> => {
        const raw = await request<{ criteria?: AcademicScreeningCriteria | null }>(
            projectPath(projectId, "/screening/criteria"),
            { headers: getAuthHeaders() },
        );
        return raw?.criteria ?? null;
    },

    saveScreeningCriteria: async (
        projectId: string,
        input: { include?: string[]; exclude?: string[]; reviewerUids?: string[] },
    ): Promise<AcademicScreeningCriteria> =>
        unwrapItem<AcademicScreeningCriteria>(
            await request<unknown>(projectPath(projectId, "/screening/criteria"), {
                method: "POST",
                headers: { ...getAuthHeaders(), ...JSON_HEADERS },
                body: JSON.stringify(input),
            }),
            "criteria",
        ),

    listScreeningDecisions: async (
        projectId: string,
        literatureId?: string,
    ): Promise<AcademicScreeningDecision[]> =>
        unwrapList<AcademicScreeningDecision>(
            await request<unknown>(
                projectPath(projectId, `/screening/decisions${query({ literatureId })}`),
                { headers: getAuthHeaders() },
            ),
            "decisions",
        ),

    /** 记录一条筛选判定（reviewerUid 由后端取请求者 uid，body 不传）。 */
    decideScreening: async (
        projectId: string,
        literatureId: string,
        input: { stage: AcademicScreeningStage; decision: AcademicScreeningDecisionValue; reason?: string },
    ): Promise<AcademicScreeningDecision> =>
        unwrapItem<AcademicScreeningDecision>(
            await request<unknown>(projectPath(projectId, `/literature/${seg(literatureId)}/screening`), {
                method: "POST",
                headers: { ...getAuthHeaders(), ...JSON_HEADERS },
                body: JSON.stringify(input),
            }),
            "decision",
        ),

    getPrisma: async (projectId: string): Promise<AcademicPrismaFlow> => {
        const raw = await request<Record<string, unknown>>(projectPath(projectId, "/prisma"), {
            headers: getAuthHeaders(),
        });
        const flow = (raw.prisma ?? raw) as Record<string, unknown>;
        const num = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);
        return {
            identified: num(flow.identified),
            deduplicated: num(flow.deduplicated),
            screened: num(flow.screened),
            included: num(flow.included),
            excluded: num(flow.excluded),
            fullTextAssessed: num(flow.fullTextAssessed),
            fullTextExcluded: num(flow.fullTextExcluded),
            awaiting: num(flow.awaiting),
        };
    },

    // ---- 质量评价（系统综述 methodology appraisal：0-5 自定义维度） ----
    /** 项目全部质量评价（同一文献可多条，按 reviewerUid 区分）；端点未启用时 503。 */
    listQuality: async (projectId: string): Promise<AcademicQualityAppraisal[]> =>
        unwrapList<Record<string, unknown>>(
            await request<unknown>(projectPath(projectId, "/screening/quality"), {
                headers: getAuthHeaders(),
            }),
            "quality",
        ).map(normalizeQualityAppraisal),

    /** 新增/覆盖当前用户对某文献的质量评价（body: { dimensions, overall?, notes? }）。 */
    upsertQuality: async (
        projectId: string,
        literatureId: string,
        input: AcademicQualityInput,
    ): Promise<AcademicQualityAppraisal> => {
        const raw = await request<Record<string, unknown>>(
            projectPath(projectId, `/literature/${seg(literatureId)}/quality`),
            {
                method: "POST",
                headers: { ...getAuthHeaders(), ...JSON_HEADERS },
                body: JSON.stringify(input),
            },
        );
        return normalizeQualityAppraisal(raw.quality ?? raw);
    },

    // ---- 图表实体（figure / table） ----
    listDocumentFigures: async (documentId: string): Promise<AcademicFigure[]> =>
        unwrapList<AcademicFigure>(
            await request<unknown>(documentPath(documentId, "/figures"), { headers: getAuthHeaders() }),
            "figures",
        ),

    listProjectFigures: async (projectId: string, documentId?: string): Promise<AcademicFigure[]> =>
        unwrapList<AcademicFigure>(
            await request<unknown>(projectPath(projectId, `/figures${query({ documentId })}`), {
                headers: getAuthHeaders(),
            }),
            "figures",
        ),

    /** 项目级新建（body 可带 documentId 归属到某稿件）。 */
    createProjectFigure: async (
        projectId: string,
        input: AcademicFigureInput,
    ): Promise<AcademicFigure> =>
        unwrapItem<AcademicFigure>(
            await request<unknown>(projectPath(projectId, "/figures"), {
                method: "POST",
                headers: { ...getAuthHeaders(), ...JSON_HEADERS },
                body: JSON.stringify(input),
            }),
            "figure",
        ),

    createFigure: async (documentId: string, input: AcademicFigureInput): Promise<AcademicFigure> =>
        unwrapItem<AcademicFigure>(
            await request<unknown>(documentPath(documentId, "/figures"), {
                method: "POST",
                headers: { ...getAuthHeaders(), ...JSON_HEADERS },
                body: JSON.stringify(input),
            }),
            "figure",
        ),

    updateFigure: async (figureId: string, patch: AcademicFigurePatch): Promise<AcademicFigure> =>
        unwrapItem<AcademicFigure>(
            await request<unknown>(`/academic/figures/${seg(figureId)}`, {
                method: "PATCH",
                headers: { ...getAuthHeaders(), ...JSON_HEADERS },
                body: JSON.stringify(patch),
            }),
            "figure",
        ),

    deleteFigure: async (figureId: string): Promise<boolean> => {
        const raw = await request<unknown>(`/academic/figures/${seg(figureId)}`, {
            method: "DELETE",
            headers: getAuthHeaders(),
        });
        return raw === undefined || Boolean((raw as { deleted?: boolean }).deleted ?? true);
    },

    // ---- 写作交付：引用渲染 / 合规 / 模拟审稿 / 语言检查 / PDF ----
    /** 引用渲染预览：正文 [@key] → 编号引用；返回 markdown/latex + citations。 */
    renderDocument: async (
        documentId: string,
        body: { style?: AcademicCitationStyle | "numbered"; template?: string } = {},
    ): Promise<AcademicRenderResult> => {
        const raw = await request<Record<string, unknown>>(documentPath(documentId, "/render"), {
            method: "POST",
            headers: { ...getAuthHeaders(), ...JSON_HEADERS },
            body: JSON.stringify(body),
        });
        const inner = (raw.render ?? raw) as Record<string, unknown>;
        const result: AcademicRenderResult = {
            markdown: typeof inner.markdown === "string" ? inner.markdown : "",
            latex: typeof inner.latex === "string" ? inner.latex : "",
            citations: unwrapList<{ key: string; number: number }>(inner, "citations"),
        };
        const figures = unwrapList<Record<string, unknown>>(inner, "figures").map((figure) => {
            const item: AcademicRenderFigure = {
                kind: typeof figure.kind === "string" ? figure.kind : "figure",
                key: String(figure.key ?? ""),
            };
            if (typeof figure.id === "string") item.id = figure.id;
            if (typeof figure.label === "string") item.label = figure.label;
            if (typeof figure.number === "number") item.number = figure.number;
            if (typeof figure.title === "string") item.title = figure.title;
            return item;
        });
        if (figures.length > 0) result.figures = figures;
        if (Array.isArray(inner.missingKeys)) result.missingKeys = inner.missingKeys as string[];
        return result;
    },

    /**
     * 投稿合规检查（先 POST；若后端只提供 plan 里写的 GET，则 404/405 时自动回退 GET）。
     */
    checkCompliance: async (documentId: string): Promise<AcademicComplianceReport> => {
        let raw: Record<string, unknown>;
        try {
            raw = await request<Record<string, unknown>>(documentPath(documentId, "/compliance"), {
                method: "POST",
                headers: { ...getAuthHeaders(), ...JSON_HEADERS },
                body: JSON.stringify({}),
            });
        } catch (error) {
            const status = requestErrorStatus(error);
            if (status !== 404 && status !== 405) throw error;
            raw = await request<Record<string, unknown>>(documentPath(documentId, "/compliance"), {
                headers: getAuthHeaders(),
            });
        }
        const inner = (raw.report ?? raw) as Record<string, unknown>;
        const checks = unwrapList<Record<string, unknown>>(inner, "checks").map((check) => {
            const item: AcademicComplianceCheck = {
                id: String(check.id ?? check.key ?? "check"),
                label: typeof check.label === "string" ? check.label : undefined,
                passed:
                    typeof check.passed === "boolean"
                        ? check.passed
                        : check.status === "pass" || check.status === "skip" || check.status === "warn",
            };
            if (typeof check.status === "string") item.status = check.status;
            if (typeof check.detail === "string") item.detail = check.detail;
            if (typeof check.category === "string") item.category = check.category;
            if (typeof check.severity === "string") item.severity = check.severity;
            if (typeof check.expected === "string" || typeof check.expected === "number") {
                item.expected = check.expected;
            }
            if (typeof check.actual === "string" || typeof check.actual === "number") {
                item.actual = check.actual;
            }
            return item;
        });
        const result: AcademicComplianceReport = {
            pass: Boolean(inner.passed ?? inner.pass ?? inner.ok ?? false),
            checks,
        };
        const passedCount = checks.filter((check) => check.status === "pass").length;
        const failedCount = checks.filter((check) => check.status === "fail").length;
        const warnCount = checks.filter((check) => check.status === "warn").length;
        const skippedCount = checks.filter((check) => check.status === "skip").length;
        result.summary =
            inner.summary && typeof inner.summary === "object"
                ? (inner.summary as AcademicComplianceSummary)
                : {
                      total: checks.length,
                      passed: passedCount,
                      warnings: warnCount,
                      failed: failedCount,
                      skipped: skippedCount,
                  };
        if (inner.metrics && typeof inner.metrics === "object") {
            result.metrics = inner.metrics as AcademicComplianceMetrics;
        }
        if (inner.requirements && typeof inner.requirements === "object") {
            result.requirements = inner.requirements as Record<string, unknown>;
        }
        if (typeof inner.score === "number") result.score = inner.score;
        if (Array.isArray(inner.warnings)) result.warnings = inner.warnings as string[];
        if (typeof inner.generatedAt === "number") result.generatedAt = inner.generatedAt;
        return result;
    },

    /** 模拟审稿（LLM，五维意见；不自动改稿）。 */
    simulateReview: async (documentId: string): Promise<AcademicReviewSimulation> => {
        const raw = await request<Record<string, unknown>>(documentPath(documentId, "/review-simulation"), {
            method: "POST",
            headers: { ...getAuthHeaders(), ...JSON_HEADERS },
            body: JSON.stringify({}),
        });
        const inner = (raw.result ?? raw) as Record<string, unknown>;
        const stringList = (value: unknown): string[] =>
            Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
        const reviews = unwrapList<Record<string, unknown>>(inner, "reviews").map((review) => {
            const opinion: AcademicReviewOpinion = {
                dimension: String(review.dimension ?? review.name ?? review.title ?? review.aspect ?? "审稿意见"),
                comment: String(
                    review.comment ?? review.opinion ?? review.summary ?? review.text ??
                        (typeof review.overall === "string" ? review.overall : ""),
                ),
            };
            if (typeof review.label === "string") opinion.label = review.label;
            if (typeof review.score === "number") opinion.score = review.score;
            if (typeof review.verdict === "string") opinion.verdict = review.verdict;
            if (Array.isArray(review.issues)) opinion.issues = stringList(review.issues);
            if (Array.isArray(review.suggestions)) opinion.suggestions = stringList(review.suggestions);
            return opinion;
        });
        const result: AcademicReviewSimulation = { reviews };
        const overall = inner.overall ?? inner.summary;
        if (typeof overall === "string") result.summary = overall;
        const rebuttal = inner.rebuttal ?? inner.rebuttalSuggestions;
        if (Array.isArray(rebuttal)) result.rebuttalSuggestions = stringList(rebuttal);
        if (typeof inner.generatedAt === "number") result.generatedAt = inner.generatedAt;
        return result;
    },

    /** 语言/学术风格检查 + 与库内文献摘要近似查重。 */
    checkLanguage: async (documentId: string): Promise<AcademicLanguageReport> => {
        const raw = await request<Record<string, unknown>>(documentPath(documentId, "/language-check"), {
            method: "POST",
            headers: { ...getAuthHeaders(), ...JSON_HEADERS },
            body: JSON.stringify({}),
        });
        const inner = (raw.report ?? raw) as Record<string, unknown>;
        const issues = unwrapList<Record<string, unknown>>(inner, "issues").map((issue) => {
            const item: AcademicLanguageIssue = {
                message: String(issue.message ?? issue.description ?? issue.text ?? "问题"),
            };
            if (typeof issue.id === "string") item.id = issue.id;
            if (typeof issue.rule === "string") item.rule = issue.rule;
            if (typeof issue.category === "string") item.category = issue.category;
            if (typeof issue.suggestion === "string") item.suggestion = issue.suggestion;
            if (typeof issue.severity === "string") item.severity = issue.severity;
            if (typeof issue.sectionKey === "string") item.sectionKey = issue.sectionKey;
            if (typeof issue.sectionTitle === "string") item.sectionTitle = issue.sectionTitle;
            if (typeof issue.excerpt === "string") item.excerpt = issue.excerpt;
            return item;
        });
        const result: AcademicLanguageReport = { issues };
        if (typeof inner.pass === "boolean") result.pass = inner.pass;
        if (typeof inner.score === "number") result.score = inner.score;
        if (inner.summary && typeof inner.summary === "object") {
            result.summary = inner.summary as AcademicLanguageSummary;
        }
        if (inner.similarity && typeof inner.similarity === "object") {
            const similarity = inner.similarity as Record<string, unknown>;
            const matches = Array.isArray(similarity.matches)
                ? similarity.matches
                : Array.isArray(similarity.top)
                  ? similarity.top
                  : undefined;
            result.similarity = {
                enabled: typeof similarity.enabled === "boolean" ? similarity.enabled : undefined,
                maxScore: typeof similarity.maxScore === "number" ? similarity.maxScore : undefined,
                matches: matches as AcademicLanguageSimilarityMatch[] | undefined,
            };
        }
        return result;
    },

    /** 导出 PDF（docx→PDF；失败时解析后端 { detail }）。 */
    downloadDocumentPdf: (documentId: string, options: { force?: boolean } = {}): Promise<Blob> =>
        downloadBlob(documentPath(documentId, `/export/pdf${options.force ? "?force=true" : ""}`), {
            notFound: "文档不存在或无权访问",
            message: "导出 PDF 失败",
        }),

    /** 文献库导出 RIS / CSL JSON（文本附件）。 */
    downloadLibraryExport: (projectId: string, format: "ris" | "csl"): Promise<Blob> =>
        downloadBlob(projectPath(projectId, `/export/library?format=${format}`), {
            notFound: "项目不存在或无权访问",
            message: "导出文献库失败",
        }),

    // ---- 全局文献库（plan/1.0.25 文献 P1 item 12：跨项目复用 / 导入导出） ----
    // 端点约定（后端未部署时 404/405，UI 用 isEndpointUnavailable 提示「未启用」）：
    //   GET  /academic/library?q=&projectId=&limit=&offset=
    //   GET  /academic/library/export?format=bibtex|ris|csl
    //   POST /academic/library/import   { format, text, projectId? }
    //   POST /academic/library/copy     { projectId, entryId | citeKey | doi }
    /**
     * 跨项目全局文献库（搜索 / 分页 / 来源项目）。
     * 兼容 `{ entries, total }`、`{ items, total }` 与裸数组三种返回形状。
     */
    listGlobalLibrary: async (
        params: { q?: string; projectId?: string; limit?: number; offset?: number } = {},
    ): Promise<AcademicGlobalLibraryPage> => {
        const raw = await request<unknown>(
            `/academic/library${query({
                q: params.q,
                projectId: params.projectId,
                limit: params.limit,
                offset: params.offset,
            })}`,
            { headers: getAuthHeaders() },
        );
        const entries = unwrapList<Record<string, unknown>>(raw, "entries").map(
            normalizeGlobalLibraryEntry,
        );
        const record = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
        const total = finiteNumber(record.total) ?? entries.length;
        return { entries, total };
    },

    /** 导出全局文献库（bibtex 文本 / ris / csl → 文本附件下载）。 */
    downloadGlobalLibrary: (format: AcademicGlobalLibraryExportFormat): Promise<Blob> =>
        downloadBlob(`/academic/library/export?format=${format}`, {
            notFound: "全局文献库未启用",
            message: "导出全局文献库失败",
        }),

    /** 粘贴导入（BibTeX/RIS/CSL-JSON 文本；projectId = 目标项目，省略则只入库到全局库）。 */
    importGlobalLibrary: async (input: {
        format: AcademicGlobalLibraryImportFormat;
        text: string;
        projectId?: string;
    }): Promise<AcademicGlobalLibraryImportResult> => {
        const raw = await request<Record<string, unknown>>("/academic/library/import", {
            method: "POST",
            headers: { ...getAuthHeaders(), ...JSON_HEADERS },
            body: JSON.stringify({
                format: input.format,
                text: input.text,
                ...(input.projectId ? { projectId: input.projectId } : {}),
            }),
        });
        const result: AcademicGlobalLibraryImportResult = {
            imported: finiteNumber(raw.imported) ?? finiteNumber(raw.added) ?? 0,
        };
        const skipped = finiteNumber(raw.skipped) ?? finiteNumber(raw.duplicates);
        if (skipped !== undefined) result.skipped = skipped;
        if (typeof raw.message === "string") result.message = raw.message;
        if (Array.isArray(raw.entries)) {
            result.entries = raw.entries as AcademicLiteratureEntry[];
        }
        return result;
    },

    /** 把全局库条目复制到目标项目（后端去重：duplicate=true 表示项目库已有该文献）。 */
    copyGlobalLibraryEntry: async (input: {
        projectId: string;
        entryId?: string;
        citeKey?: string;
        doi?: string;
    }): Promise<AcademicLiteratureAddResult> => {
        const raw = await request<Record<string, unknown>>("/academic/library/copy", {
            method: "POST",
            headers: { ...getAuthHeaders(), ...JSON_HEADERS },
            body: JSON.stringify(input),
        });
        const entry = (raw.entry ?? raw.literature ?? raw) as AcademicLiteratureEntry;
        return { entry, duplicate: Boolean(raw.duplicate) };
    },

    // ---- 叙述式综述生成 ----
    /** 基于库内元数据/摘要/notes 生成带 [@key] 的主题综述（LLM；无网关时 502）。 */
    generateNarrativeReview: async (
        projectId: string,
        body: { theme?: string; length?: AcademicNarrativeLength | number; documentId?: string },
    ): Promise<AcademicNarrativeReview> => {
        const raw = await request<Record<string, unknown>>(projectPath(projectId, "/narrative-review"), {
            method: "POST",
            headers: { ...getAuthHeaders(), ...JSON_HEADERS },
            body: JSON.stringify(body),
        });
        const inner = (raw.review ?? raw) as Record<string, unknown>;
        const result: AcademicNarrativeReview = {
            markdown: typeof inner.markdown === "string" ? inner.markdown : "",
        };
        if (typeof inner.title === "string") result.title = inner.title;
        if (typeof inner.theme === "string") result.theme = inner.theme;
        if (typeof inner.length === "string" || typeof inner.length === "number") {
            result.length = inner.length as AcademicNarrativeLength | number;
        }
        if (typeof inner.literatureUsed === "number") result.literatureUsed = inner.literatureUsed;
        if (Array.isArray(inner.citations)) result.citations = inner.citations as string[];
        if (Array.isArray(inner.warnings)) result.warnings = inner.warnings as string[];
        if (typeof inner.basedOnAbstracts === "boolean") result.basedOnAbstracts = inner.basedOnAbstracts;
        return result;
    },

    // ---- 协作：成员 / 章节评论 / 只读分享 ----
    listMembers: async (projectId: string): Promise<AcademicProjectMember[]> =>
        unwrapList<AcademicProjectMember>(
            await request<unknown>(projectPath(projectId, "/members"), { headers: getAuthHeaders() }),
            "members",
        ),

    addMember: async (
        projectId: string,
        input: AcademicProjectMemberInput,
    ): Promise<AcademicProjectMember> => {
        const uid = input.uid ?? input.memberUid;
        const body: Record<string, string> = { role: input.role };
        if (uid) body.uid = uid;
        if (input.memberUid) body.memberUid = input.memberUid;
        if (input.email) body.email = input.email;
        return unwrapItem<AcademicProjectMember>(
            await request<unknown>(projectPath(projectId, "/members"), {
                method: "POST",
                headers: { ...getAuthHeaders(), ...JSON_HEADERS },
                body: JSON.stringify(body),
            }),
            "member",
        );
    },

    removeMember: async (projectId: string, memberUid: string): Promise<boolean> => {
        const raw = await request<unknown>(
            projectPath(projectId, `/members/${seg(memberUid)}`),
            { method: "DELETE", headers: getAuthHeaders() },
        );
        return raw === undefined || Boolean((raw as { deleted?: boolean }).deleted ?? true);
    },

    listComments: async (projectId: string, documentId?: string): Promise<AcademicProjectComment[]> =>
        unwrapList<AcademicProjectComment>(
            await request<unknown>(projectPath(projectId, `/comments${query({ documentId })}`), {
                headers: getAuthHeaders(),
            }),
            "comments",
        ),

    addComment: async (
        projectId: string,
        input: AcademicProjectCommentInput,
    ): Promise<AcademicProjectComment> =>
        unwrapItem<AcademicProjectComment>(
            await request<unknown>(projectPath(projectId, "/comments"), {
                method: "POST",
                headers: { ...getAuthHeaders(), ...JSON_HEADERS },
                body: JSON.stringify(input),
            }),
            "comment",
        ),

    resolveComment: async (
        projectId: string,
        commentId: string,
        resolved = true,
    ): Promise<AcademicProjectComment> =>
        unwrapItem<AcademicProjectComment>(
            await request<unknown>(projectPath(projectId, `/comments/${seg(commentId)}/resolve`), {
                method: "POST",
                headers: { ...getAuthHeaders(), ...JSON_HEADERS },
                body: JSON.stringify({ resolved }),
            }),
            "comment",
        ),

    deleteComment: async (projectId: string, commentId: string): Promise<boolean> => {
        const raw = await request<unknown>(projectPath(projectId, `/comments/${seg(commentId)}`), {
            method: "DELETE",
            headers: getAuthHeaders(),
        });
        return raw === undefined || Boolean((raw as { deleted?: boolean }).deleted ?? true);
    },

    listShares: async (projectId: string): Promise<AcademicProjectShare[]> =>
        unwrapList<AcademicProjectShare>(
            await request<unknown>(projectPath(projectId, "/shares"), { headers: getAuthHeaders() }),
            "shares",
        ),

    /** 创建只读分享链接（ttlHours 1-8760，缺省由后端决定）。 */
    createShare: async (projectId: string, ttlHours?: number): Promise<AcademicProjectShare> =>
        unwrapItem<AcademicProjectShare>(
            await request<unknown>(projectPath(projectId, "/shares"), {
                method: "POST",
                headers: { ...getAuthHeaders(), ...JSON_HEADERS },
                body: JSON.stringify(ttlHours ? { ttlHours } : {}),
            }),
            "share",
        ),

    revokeShare: async (projectId: string, token: string): Promise<boolean> => {
        const raw = await request<unknown>(projectPath(projectId, `/shares/${seg(token)}`), {
            method: "DELETE",
            headers: getAuthHeaders(),
        });
        return raw === undefined || Boolean((raw as { revoked?: boolean }).revoked ?? true);
    },

    /**
     * 公开只读分享快照（GET /academic/shared/:token，免登录）。
     *
     * 刻意不走 request()：
     * - 访客通常未登录，不能带 Authorization；
     * - request() 在 401 时会清本地登录态并弹「登录已过期」，而该端点的失败只
     *   表示分享失效（404），不能把访客踢出登录态；
     * - 分享链接可外发到任意域名/IP，必须用同源相对路径：API_BASE_URL 是构建期
     *   固化的部署地址，远程访客会打到自己机器；X-Requested-With 让 nginx 把
     *   XHR 分发到网关而不是页面路由。
     */
    getSharedProject: async (token: string): Promise<AcademicSharedProjectSnapshot> => {
        const response = await fetch(`${API_PREFIX}/academic/shared/${seg(token)}`, {
            headers: { "X-Requested-With": "XMLHttpRequest" },
        });
        if (!response.ok) {
            let detail = "";
            try {
                const parsed = (await response.json()) as { detail?: unknown };
                if (typeof parsed.detail === "string") detail = parsed.detail;
            } catch {
                // 非 JSON（网关 HTML 错误页）→ 走兜底文案
            }
            const error = new Error(
                detail ||
                    (response.status === 404
                        ? "分享链接不存在、已撤销或已过期"
                        : "加载分享内容失败"),
            );
            throw Object.assign(error, { status: response.status });
        }
        return normalizeSharedSnapshot(await response.json());
    },

    /** 公开只读分享页路径（配 lib/api/share 的 buildShareUrl 生成绝对链接）。 */
    sharedPagePath: (token: string): string => `/research/shared/${seg(token)}`,

    /** 公开只读分享数据地址（免登录 JSON；页面见 /research/shared/:token）。 */
    sharedDataUrl: (token: string): string => `${API_BASE_URL}/academic/shared/${seg(token)}`,

    // ---- LLM Autopilot（建议模式；绝不自动提交实验/approved） ----
    getLlmAutopilot: async (projectId: string): Promise<AcademicLlmAutopilotSetting> => {
        const raw = await request<Record<string, unknown>>(projectPath(projectId, "/autopilot/llm"), {
            headers: getAuthHeaders(),
        });
        const setting = (raw.setting ?? raw) as Record<string, unknown>;
        return {
            ...(setting as unknown as AcademicLlmAutopilotSetting),
            lastActions: Array.isArray(setting.lastActions)
                ? normalizeLlmSuggestions(setting.lastActions)
                : undefined,
        };
    },

    saveLlmAutopilot: async (
        projectId: string,
        patch: { mode?: AcademicLlmAutopilotMode; budget?: number },
    ): Promise<AcademicLlmAutopilotSetting> => {
        const raw = await request<Record<string, unknown>>(projectPath(projectId, "/autopilot/llm"), {
            method: "PUT",
            headers: { ...getAuthHeaders(), ...JSON_HEADERS },
            body: JSON.stringify(patch),
        });
        const setting = (raw.setting ?? raw) as Record<string, unknown>;
        return {
            ...(setting as unknown as AcademicLlmAutopilotSetting),
            lastActions: Array.isArray(setting.lastActions)
                ? normalizeLlmSuggestions(setting.lastActions)
                : undefined,
        };
    },

    /** 手动 tick：只生成建议（skipped=true 时 reason 说明原因，如 LLM 未启用）。 */
    tickLlmAutopilot: async (projectId: string): Promise<AcademicLlmAutopilotTickResult> => {
        const raw = await request<Record<string, unknown>>(projectPath(projectId, "/autopilot/llm/tick"), {
            method: "POST",
            headers: { ...getAuthHeaders(), ...JSON_HEADERS },
            body: JSON.stringify({}),
        });
        const result: AcademicLlmAutopilotTickResult = {
            suggestions: normalizeLlmSuggestions(unwrapList<unknown>(raw, "suggestions")),
        };
        if (typeof raw.mode === "string") result.mode = raw.mode as AcademicLlmAutopilotMode;
        if (typeof raw.budget === "number") result.budget = raw.budget;
        if (typeof raw.actionsToday === "number") result.actionsToday = raw.actionsToday;
        if (typeof raw.lastTickAt === "number") result.lastTickAt = raw.lastTickAt;
        if (typeof raw.skipped === "boolean") result.skipped = raw.skipped;
        if (typeof raw.reason === "string") result.reason = raw.reason;
        return result;
    },

    // ---- AI 科研助手（plan/1.0.27 Research Copilot；输出只读，写操作走原端点） ----
    /**
     * 生成 3-5 条可执行检索式（依据项目研究问题/关键词/目标期刊）。
     * 只读建议：调用方把 query/sources 填入检索框，由用户点「检索」执行。
     */
    generateSearchStrategy: async (projectId: string): Promise<AcademicAiSearchStrategy> => {
        const raw = await request<Record<string, unknown>>(
            projectPath(projectId, "/ai/search-strategy"),
            {
                method: "POST",
                headers: { ...getAuthHeaders(), ...JSON_HEADERS },
                body: JSON.stringify({}),
            },
        );
        const inner = unwrapItem<Record<string, unknown>>(raw, "strategy");
        const queries = unwrapList<Record<string, unknown>>(inner, "queries").map((query) => ({
            label: String(query.label ?? "检索式"),
            query: String(query.query ?? ""),
            sources: stringList(query.sources),
            reason: typeof query.reason === "string" ? query.reason : "",
        }));
        const result: AcademicAiSearchStrategy = { queries };
        const notes = inner.notes ?? raw.notes;
        if (typeof notes === "string" && notes.trim() !== "") result.notes = notes;
        return result;
    },

    /**
     * 单篇文献 AI 总结（有全文时优先基于全文，否则标题/摘要/notes/标签；
     * basedOnAbstracts=true 时 UI 必须提示「基于摘要」）。默认只生成不落库；
     * persist=true 时后端把总结写回文献的 aiSummary/aiSummaryAt（plan/1.0.28）。
     */
    summarizeLiterature: async (
        projectId: string,
        reference: { literatureId?: string; citeKey?: string },
        options: { persist?: boolean } = {},
    ): Promise<AcademicAiLiteratureSummary> => {
        const raw = await request<Record<string, unknown>>(
            projectPath(projectId, "/ai/literature-summary"),
            {
                method: "POST",
                headers: { ...getAuthHeaders(), ...JSON_HEADERS },
                body: JSON.stringify({
                    ...(reference.literatureId ? { literatureId: reference.literatureId } : {}),
                    ...(reference.citeKey ? { citeKey: reference.citeKey } : {}),
                    ...(options.persist ? { persist: true } : {}),
                }),
            },
        );
        const inner = unwrapItem<Record<string, unknown>>(raw, "summary");
        const result = normalizeAiLiteratureSummary(inner, reference);
        if (options.persist && result.persisted === undefined) {
            // 后端未显式声明 persisted 时，HTTP 成功即视为已保存（plan 契约）。
            result.persisted = true;
        }
        return result;
    },

    /**
     * 批量生成并持久化文献总结（plan/1.0.28）。
     * - 默认选取项目内尚未总结的文献，最多 limit 篇（后端默认 5，1-10）；
     * - literatureIds 指定时最多 10 篇；force=true 时重新生成已有总结；
     * - 单篇失败不拖垮批次，失败项在 failed 中返回（调用方可重试）；
     * - 错误语义：项目/文献不存在 404、无候选 400、AI 网关未配置 503、全部失败 502。
     */
    summarizeLiteratureBatch: async (
        projectId: string,
        options: { literatureIds?: string[]; limit?: number; force?: boolean } = {},
    ): Promise<AcademicAiLiteratureSummaryBatch> => {
        const literatureIds = (options.literatureIds ?? [])
            .map((item) => item.trim())
            .filter((item) => item !== "");
        const raw = await request<Record<string, unknown>>(
            projectPath(projectId, "/ai/literature-summaries"),
            {
                method: "POST",
                headers: { ...getAuthHeaders(), ...JSON_HEADERS },
                body: JSON.stringify({
                    ...(literatureIds.length > 0 ? { literatureIds } : {}),
                    ...(options.limit !== undefined ? { limit: options.limit } : {}),
                    ...(options.force ? { force: true } : {}),
                }),
            },
        );
        const inner = unwrapItem<Record<string, unknown>>(raw, "result");
        const summaries = unwrapList<Record<string, unknown>>(inner, "summaries").map(
            (item): AcademicAiLiteratureSummaryBatchItem => {
                const record = (item && typeof item === "object" ? item : {}) as Record<string, unknown>;
                const summary = normalizeAiLiteratureSummary(record);
                return {
                    ...summary,
                    literatureId:
                        summary.literatureId ??
                        (typeof record.literatureId === "string" ? record.literatureId : ""),
                };
            },
        );
        const failed = unwrapList<Record<string, unknown>>(inner, "failed").map(
            (item): AcademicAiLiteratureSummaryFailure => {
                const record = (item && typeof item === "object" ? item : {}) as Record<string, unknown>;
                const errorText =
                    typeof record.error === "string" && record.error.trim() !== ""
                        ? record.error
                        : typeof record.message === "string" && record.message.trim() !== ""
                          ? record.message
                          : "AI 总结失败";
                const failure: AcademicAiLiteratureSummaryFailure = {
                    literatureId:
                        typeof record.literatureId === "string"
                            ? record.literatureId
                            : typeof record.id === "string"
                              ? record.id
                              : "",
                    error: errorText,
                };
                if (typeof record.citeKey === "string") failure.citeKey = record.citeKey;
                if (typeof record.title === "string") failure.title = record.title;
                return failure;
            },
        );
        const record = (inner && typeof inner === "object" ? inner : raw) as Record<string, unknown>;
        const projectIdValue =
            typeof record.projectId === "string" ? record.projectId : projectId;
        const generatedAt = finiteNumber(record.generatedAt ?? record.generated_at);
        const result: AcademicAiLiteratureSummaryBatch = {
            projectId: projectIdValue,
            summaries,
            failed,
        };
        if (generatedAt !== undefined) result.generatedAt = generatedAt;
        return result;
    },

    /**
     * 补全文献摘要（plan/1.0.28）：按 literatureId / citeKey / DOI 从外部来源
     * （Crossref / OpenAlex / Europe PMC / Semantic Scholar）抓取摘要并写回文献。
     *
     * 后端 200 恒返回 enriched 标志：true = 本次补全成功；false = 未补全（已有摘要 /
     * 无 DOI / 来源未命中 / 未配置来源），reason 给出原因。调用方必须把 false 当作
     * 「未找到摘要」展示，绝不能谎报成功。项目/文献不存在 → 404。
     */
    enrichLiterature: async (
        projectId: string,
        ref: string,
    ): Promise<AcademicLiteratureEnrichResult> => {
        const reference = ref.trim();
        if (reference === "") throw new Error("缺少文献标识（literatureId / citeKey / DOI），无法补全摘要");
        const raw = await request<Record<string, unknown>>(
            projectPath(projectId, `/literature/${seg(reference)}/enrich`),
            {
                method: "POST",
                headers: { ...getAuthHeaders(), ...JSON_HEADERS },
                body: JSON.stringify({}),
            },
        );
        const record = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
        const result: AcademicLiteratureEnrichResult = {
            enriched: record.enriched === true,
        };
        if (typeof record.literatureId === "string") result.literatureId = record.literatureId;
        if (typeof record.citeKey === "string") result.citeKey = record.citeKey;
        if (typeof record.title === "string") result.title = record.title;
        if (typeof record.abstract === "string") result.abstract = record.abstract;
        const source = record.source ?? record.abstractSource;
        if (typeof source === "string" && source.trim() !== "") result.source = source.trim();
        const reason = record.reason ?? record.message ?? record.detail;
        if (typeof reason === "string" && reason.trim() !== "") result.reason = reason.trim();
        return result;
    },

    /**
     * 抓取开放获取全文（plan/1.0.29）：按 DOI 依次尝试 Unpaywall / OpenAlex /
     * Semantic Scholar / Europe PMC / arXiv，PDF 解析为文本后写回文献（不绕过
     * 付费墙，只抓 https 开放获取来源）。
     *
     * 后端 200 恒返回 enriched 标志：true = 本次抓取成功并已写库；false = 未抓取
     * （已有全文 / 无 DOI / 未配置来源 / 未找到开放获取全文），reason 给出原因。
     * 调用方必须把 false 当作「未抓到」展示，绝不能谎报成功。
     */
    fetchLiteratureFullText: async (
        projectId: string,
        ref: string,
    ): Promise<AcademicLiteratureFullTextResult> => {
        const reference = ref.trim();
        if (reference === "") {
            throw new Error("缺少文献标识（literatureId / citeKey / DOI），无法抓取全文");
        }
        const raw = await request<Record<string, unknown>>(
            projectPath(projectId, `/literature/${seg(reference)}/fulltext`),
            {
                method: "POST",
                headers: { ...getAuthHeaders(), ...JSON_HEADERS },
                body: JSON.stringify({}),
            },
        );
        const record = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
        const result: AcademicLiteratureFullTextResult = {
            enriched: record.enriched === true,
        };
        if (typeof record.literatureId === "string") result.literatureId = record.literatureId;
        if (typeof record.citeKey === "string") result.citeKey = record.citeKey;
        if (typeof record.title === "string") result.title = record.title;
        if (typeof record.source === "string" && record.source.trim() !== "") {
            result.source = record.source.trim();
        }
        if (typeof record.url === "string" && record.url.trim() !== "") {
            result.url = record.url.trim();
        }
        const chars = finiteNumber(record.chars);
        if (chars !== undefined && chars > 0) result.chars = Math.trunc(chars);
        const reason = record.reason ?? record.message ?? record.detail;
        if (typeof reason === "string" && reason.trim() !== "") result.reason = reason.trim();
        return result;
    },

    /**
     * AI 批量筛选建议（include/exclude/maybe + 理由 + 置信度）。
     * 只生成建议：调用方必须让用户逐条「采纳」，采纳时调用 decideScreening 落库。
     */
    suggestScreening: async (
        projectId: string,
        literatureIds?: string[],
    ): Promise<AcademicAiScreeningSuggestions> => {
        const raw = await request<Record<string, unknown>>(
            projectPath(projectId, "/ai/screening-suggestions"),
            {
                method: "POST",
                headers: { ...getAuthHeaders(), ...JSON_HEADERS },
                body: JSON.stringify(
                    literatureIds && literatureIds.length > 0 ? { literatureIds } : {},
                ),
            },
        );
        const inner = unwrapItem<Record<string, unknown>>(raw, "result");
        const suggestions = unwrapList<Record<string, unknown>>(inner, "suggestions").map(
            (item): AcademicAiScreeningSuggestion => {
                const rawDecision =
                    typeof item.decision === "string" ? item.decision.trim().toLowerCase() : "";
                const decision: AcademicScreeningDecisionValue =
                    rawDecision === "include" || rawDecision === "exclude" || rawDecision === "maybe"
                        ? rawDecision
                        : "maybe";
                const suggestion: AcademicAiScreeningSuggestion = {
                    literatureId: String(item.literatureId ?? item.id ?? ""),
                    citeKey: String(item.citeKey ?? ""),
                    title: typeof item.title === "string" ? item.title : "",
                    decision,
                    reason: typeof item.reason === "string" ? item.reason : "",
                };
                const confidence = finiteNumber(item.confidence);
                if (confidence !== undefined) {
                    // 后端可能给 0-1 或 0-100，统一归一化为 0-1。
                    suggestion.confidence =
                        confidence > 1 ? Math.min(1, confidence / 100) : Math.max(0, confidence);
                }
                return suggestion;
            },
        );
        return { suggestions };
    },

    /** AI 章节审阅：只输出 summary / issues / citationGaps，不直接改稿。 */
    reviewDocument: async (
        documentId: string,
        options: { sectionKey?: string } = {},
    ): Promise<AcademicAiReview> => {
        const raw = await request<Record<string, unknown>>(
            documentPath(documentId, "/ai/review"),
            {
                method: "POST",
                headers: { ...getAuthHeaders(), ...JSON_HEADERS },
                body: JSON.stringify(options.sectionKey ? { sectionKey: options.sectionKey } : {}),
            },
        );
        const inner = unwrapItem<Record<string, unknown>>(raw, "review");
        const issues = unwrapList<Record<string, unknown>>(inner, "issues").map((issue) => {
            const item: AcademicAiReviewIssue = {
                severity: typeof issue.severity === "string" ? issue.severity : "medium",
                category: typeof issue.category === "string" ? issue.category : "其他",
                issue: String(issue.issue ?? issue.problem ?? issue.message ?? ""),
                suggestion: typeof issue.suggestion === "string" ? issue.suggestion : "",
            };
            if (typeof issue.quote === "string" && issue.quote.trim() !== "") item.quote = issue.quote;
            return item;
        });
        const citationGaps = unwrapList<Record<string, unknown>>(inner, "citationGaps").map(
            (gap) => ({
                claim: String(gap.claim ?? ""),
                query: typeof gap.query === "string" ? gap.query : "",
            }),
        );
        return {
            summary: typeof inner.summary === "string" ? inner.summary : "",
            issues,
            citationGaps,
        };
    },

    /** AI 引用推荐：只推荐项目文献库内 citeKey；「插入」由父组件写入光标处。 */
    suggestDocumentCitations: async (
        documentId: string,
        options: { sectionKey?: string } = {},
    ): Promise<AcademicAiCitationSuggestions> => {
        const raw = await request<Record<string, unknown>>(
            documentPath(documentId, "/ai/citation-suggestions"),
            {
                method: "POST",
                headers: { ...getAuthHeaders(), ...JSON_HEADERS },
                body: JSON.stringify(options.sectionKey ? { sectionKey: options.sectionKey } : {}),
            },
        );
        const inner = unwrapItem<Record<string, unknown>>(raw, "result");
        const suggestions = unwrapList<Record<string, unknown>>(inner, "suggestions").map((item) => {
            const suggestion: AcademicAiCitationSuggestion = {
                citeKey: String(item.citeKey ?? ""),
                title: typeof item.title === "string" ? item.title : "",
                reason: typeof item.reason === "string" ? item.reason : "",
            };
            const year = finiteNumber(item.year);
            if (year !== undefined) suggestion.year = Math.trunc(year);
            return suggestion;
        });
        return { suggestions, missingCitations: stringList(inner.missingCitations) };
    },
};

/** 把后端 suggestion/action 的宽松形状归一化成 AcademicLlmSuggestion。 */
function normalizeLlmSuggestions(value: unknown): AcademicLlmSuggestion[] {
    const list = Array.isArray(value) ? value : [];
    return list.map((item) => {
        const record = (item && typeof item === "object" ? item : {}) as Record<string, unknown>;
        const suggestion: AcademicLlmSuggestion = {
            title: String(record.title ?? record.name ?? record.action ?? "建议"),
        };
        if (typeof record.id === "string") suggestion.id = record.id;
        if (typeof record.reason === "string") suggestion.reason = record.reason;
        if (typeof record.risk === "string") suggestion.risk = record.risk;
        if (typeof record.requiresApproval === "boolean") {
            suggestion.requiresApproval = record.requiresApproval;
        }
        if (typeof record.action === "string") suggestion.action = record.action;
        if (typeof record.stage === "string") suggestion.stage = record.stage;
        return suggestion;
    });
}
