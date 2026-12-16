import { loadConfigFiles } from "./loader.js";
import { loadAppTsEnvFile } from "../bootstrap/env.js";

/**
 * Typed application config. The single source of truth for VALUES is the layered
 * YAML (config/default.yaml → config.yaml → local.yaml → env); this file owns the
 * TYPE (mirroring Python's pydantic sections) plus derived fields that YAML cannot
 * express. Secrets never live here — YAML references them via ${VAR} placeholders.
 */

export interface AppConfig {
  server: {
    host: string;
    port: number;
    /** internal TLS (stage 2): when enabled, Fastify serves HTTPS on the same port */
    tls: {
      enabled: boolean;
      /** PEM leaf certificate path (mounted at /app/certs in containers) */
      cert: string;
      /** PEM private key path */
      key: string;
    };
  };
  redis: {
    /** quota counters (rolling 5h/day/month windows); empty = in-process fallback */
    url: string;
  };
  appAuth: {
    /** auth service internal user lookup (email resolution for task delivery) */
    baseUrl: string;
    apiKey: string;
    timeoutMs: number;
  };
  appUserSettings: {
    /** settings listener of app-user: Coding Plan M2M face (/internal/settings/coding-plan/{uid}) */
    baseUrl: string;
    apiKey: string;
    timeoutMs: number;
  };
  appCloud: {
    /** cloud-drive service internal face (/internal/cloud/*, apikey-guarded) */
    baseUrl: string;
    apiKey: string;
    timeoutMs: number;
  };
  internal: {
    /**
     * Shared apikey for the app-cloud → app-ts M2M RAG face
     * (/internal/rag/{ingest,delete,search}). Empty = fail-closed: every call is
     * rejected with 503. Env override: INTERNAL__API_KEY (default.yaml expands
     * APISIX_CONSUMER_KEY so one shared key covers all internal faces).
     */
    apiKey: string;
  };
  aiTasks: {
    /** Master switch for user-scheduled AI tasks. */
    enabled: boolean;
    /** Scheduler poll interval (ms). */
    intervalMs: number;
    /** Max task executions in flight. */
    maxConcurrent: number;
    /** Max due tasks claimed per poll. */
    maxRunsPerTick: number;
    /** Scheduler lease before a crashed runner can be reclaimed. */
    leaseMs: number;
    /** Hard timeout for one task agent turn. */
    timeoutMs: number;
  };
  chatTurns: {
    /** Master switch for durable chat turns (background run + resume + notifications). */
    enabled: boolean;
    /** Event-log TTL: how long a client may resume an old turn (hours). */
    eventTtlHours: number;
    /** Turn/notification retention (hours). */
    retentionHours: number;
    /** SSE heartbeat cadence for attached streams (ms). */
    heartbeatMs: number;
    /** A queued/running turn untouched for this long is failed by the reaper (ms). */
    staleMs: number;
    /** Create an in-app notification when a turn terminates. */
    notify: boolean;
    /** Coalesce chunk/reasoning deltas for this long before persisting (ms). */
    chunkFlushMs: number;
    /** Hard cap on buffered deltas before an early flush (memory bound). */
    maxBufferedFrames: number;
  };
  minio: {
    /** object storage for skill zips; empty endpoint = skills subsystem disabled */
    endpoint: string;
    /** optional base prefixed to chat-image display URLs (/minio-proxy/…);
     * empty = same-origin relative (nginx serves /minio-proxy/ on the app origin) */
    publicEndpoint: string;
    accessKey: string;
    secretKey: string;
    bucket: string;
    secure: boolean;
  };
  skills: {
    /** false = /skills/* + load_skill not served (no storage) */
    enabled: boolean;
    storeApiUrl: string;
    storeTopic: string;
    storeApiKey: string;
  };
  aiGateway: {
    baseUrl: string;
    nativeBaseUrl: string; // derived: baseUrl with trailing /v1 → /api/v1 (rerank etc.)
    apiKey: string;
  };
  llm: { model: string; /** 后台结构化任务(quiz 出题等)模型:glm flash 对长中文 JSON Schema 遵循度差 */ quizModel: string; temperature: number };
  embedding: {
    model: string;
    dimension: number;
    batchSize: number;
    /** Concurrent embedding batches for one document (results keep input order). */
    concurrency: number;
    /** In-process LRU entries for query embeddings; 0 disables the cache. */
    queryCacheSize: number;
    /** Reuse embeddings for identical chunk text (sha256) across ingests. */
    chunkCacheEnabled: boolean;
  };
  rerank: {
    enabled: boolean;
    model: string;
    timeoutMs: number;
    /** Hard ceiling of over-recall candidates. */
    topN: number;
    /** Adaptive over-recall: effective = clamp(k * topNPerK, topNMin, topN). */
    topNPerK: number;
    topNMin: number;
    /** Candidates below this rerank score are dropped (0 = keep all). */
    minRelevanceScore: number;
  };
  postgres: {
    host: string;
    port: number;
    database: string;
    user: string;
    password: string;
    /** TLS switch (env POSTGRES__SSL; YAML/env placeholders are coerced at connect time) */
    ssl: boolean;
    /** dev CA bundle used to verify the PostgreSQL server cert (empty = system roots) */
    tlsRootCert: string;
    /** SNI / SAN name to verify (docker service alias; the cert carries service SANs) */
    tlsServerName: string;
    /** connection pool ceiling */
    poolMax: number;
    connectionTimeoutMs: number;
    /** per-statement deadline (ms); 0-like values are clamped at connect time */
    statementTimeoutMs: number;
  };
  vector: {
    /** pgvector chunk table (former vector-store collection) */
    table: string;
    /** none = exact scan (recommended below ~1M rows); hnsw = build an HNSW index */
    indexMode: "none" | "hnsw";
    hnswM: number;
    hnswEfConstruction: number;
    hnswEfSearch: number;
    /** off | relaxed_order | strict_order (pgvector >= 0.8; older versions fall back with one warning) */
    iterativeScan: "off" | "relaxed_order" | "strict_order";
    /** On a dimension mismatch, rename the incompatible table instead of dropping it. */
    keepRecreatedTable: boolean;
    /** TTL for cached chunk/document statistics served by /health (ms). */
    statsCacheTtlMs: number;
    /** In-process cache TTL for identical searches (ms); 0 disables the cache. */
    searchCacheTtlMs: number;
    searchCacheMaxEntries: number;
    lexical: {
      /** Fuse a trigram/substring lexical leg with dense results via RRF. */
      enabled: boolean;
      /** Candidates taken from the lexical leg before fusion. */
      candidateLimit: number;
      /** Minimum pg_trgm similarity for a lexical candidate. */
      minSimilarity: number;
      /** Create the GIN(gin_trgm_ops) index on first initialization. */
      indexEnabled: boolean;
    };
    dedupe: {
      enabled: boolean;
      /** Max chunks kept per document after rerank (0 = unlimited). */
      maxChunksPerDocument: number;
      /** Near-duplicate threshold on normalized text similarity (0 = id-only dedupe). */
      minTextSimilarity: number;
    };
    neighborExpansion: {
      /** Append adjacent chunks around each hit to restore split context. */
      enabled: boolean;
      /** Chunk-index radius to fetch on each side. */
      radius: number;
      /** Hard ceiling of chunks after expansion. */
      maxChunks: number;
    };
  };
  mongo: {
    uri: string;
    database: string;
    timeoutMs: number;
    /** Mongo ORM implementation for adapters that opt in (MikroORM pilot). */
    orm: "mikro" | "driver";
    sessionsCollection: string;
    messagesCollection: string;
  };
  appPay: {
    /** membership tier lookup via APISIX key-auth internal route (app-pay) */
    baseUrl: string;
    apiKey: string;
    timeoutMs: number;
    /** 成功档位结果的本地缓存 TTL（实际 TTL 会做 ±15% 抖动错峰） */
    cacheTtlMs: number;
    /** 回源失败（网络/鉴权/未配置 key）的短缓存 TTL：支付恢复后最长这么久即可回到权威档位 */
    failureCacheTtlMs: number;
  };
  appQuiz: {
    /** app-quiz storage writes via the APISIX key-auth internal route (/internal/quiz/*) */
    baseUrl: string;
    apiKey: string;
    timeoutMs: number;
  };
  contentMcp: {
    /**
     * Content-domain MCP: one merged server (app-content-mcp) exposes
     * the 12 board+note+quiz tools behind a single /mcp endpoint.
     * false = NO tool of any of the three domains is registered (graceful
     * degradation when app-content-mcp is not deployed).
     */
    enabled: boolean;
    /** app-content-mcp streamable-http endpoint */
    url: string;
    /** service-mode apikey (uid rides the per-call X-Uid header, never LLM args) */
    apiKey: string;
    /** external-host Bearer token (alternative to apiKey) */
    bearerToken: string;
    timeoutMs: number;
    /** per-tool LLM context budget for bridged MCP tool output (truncation ceiling) */
    maxContentChars: number;
    /** hard cap on bytes read from an MCP response body (enforced while streaming; default 10MB) */
    maxResponseBytes: number;
    /** bounded tools/list pagination for boot-time dynamic bridging */
    discovery: { maxPages: number; maxTools: number; timeoutMs: number };
    /** optional model override for /chat/board/complete; empty = llm.model */
    completionModel: string;
  };
  userMcp: {
    /** Register the mcp_user_call tool (connections themselves live in app-user). */
    enabled: boolean;
    timeoutMs: number;
    maxContentChars: number;
    /** TTL for the per-uid app-user connection cache (edits appear within it). */
    cacheTtlMs: number;
    /** Allow localhost/private/LAN MCP endpoints (dev/test escape hatch; default false; does not imply insecure HTTP). */
    allowPrivateHosts: boolean;
    /** Allow plain http:// MCP endpoints (default false: HTTPS required). */
    allowInsecureHttp: boolean;
    /** Follow 3xx redirects; default false (redirect responses are rejected). Each hop is re-validated and re-pinned. */
    allowRedirects: boolean;
    /** Max redirect hops when allowRedirects is enabled (hard cap 3). */
    maxRedirects: number;
    /** Hard cap on bytes read from an MCP response body (enforced while streaming; default 10MB). */
    maxResponseBytes: number;
    /** Bounded tools/list pagination for user-connection discovery. */
    discovery: { maxPages: number; maxTools: number; timeoutMs: number };
    /** Prompt-catalog caps and field length caps for third-party tool metadata. */
    catalog: {
      maxServers: number;
      maxToolsPerServer: number;
      maxNameChars: number;
      maxDescriptionChars: number;
      maxUrlChars: number;
    };
    /** Optional tool allowlist ("tool", "server/tool", "server/*", "*"); empty = allow all. */
    allowedTools: string[];
    /** Tool denylist; deny wins over the allowlist. */
    blockedTools: string[];
  };
  externalMcp: {
    /** Enable third-party MCP servers declared below. */
    enabled: boolean;
    /** Optional global cap for bridged tool output sent to the model. */
    maxContentChars: number;
    /** Hard cap on bytes read from an MCP response body (enforced while streaming; default 10MB). */
    maxResponseBytes: number;
    servers: Array<{
      name: string;
      enabled: boolean;
      /** Streamable-HTTP MCP endpoint. */
      url: string;
      /** Static auth/extra headers (keep secrets in local.yaml / env). */
      headers: Record<string, string>;
      timeoutMs: number;
      /** Empty = bridge every discovered tool; otherwise exact server tool names. */
      includeTools: string[];
      /** Temporary non-zero uid for boot-time tools/list when the server requires identity. */
      discoveryUid?: string;
    }>;
  };
  sandbox: {
    /**
     * Code execution: false = run_code uses the Noop port
     * (honest "not executed" degradation); true = remote app-sandbox control plane.
     */
    enabled: boolean;
    /** app-sandbox control-plane base URL (APISIX key-auth internal route) */
    baseUrl: string;
    /** shared M2M key (apikey for APISIX + X-API-Key for app-sandbox) */
    apiKey: string;
    /** local deadline for create+poll (ms) */
    timeoutMs: number;
    /** execution-status poll interval (ms) */
    pollIntervalMs: number;
  };
  tempFiles: {
    /**
     * Local scratch files for agent-side document parsing (download → local file
     * → parse → deleted by the program when the whole turn ends). Tools can only
     * CREATE files; no delete API is exposed to the agent.
     * false = parsing stays in memory (no local temp files at all).
     */
    enabled: boolean;
    /** Root directory; empty = os.tmpdir()/mindbase-agent. */
    dir: string;
    /** Scratch files allowed in one turn (default 4). */
    maxFilesPerTurn: number;
    /** Bytes allowed in one turn (default 64MB). */
    maxBytesPerTurn: number;
    /** Bytes allowed for one scratch file (default 20MB). */
    maxFileBytes: number;
    /** Scratch files alive across all turns (default 32) — fd-exhaustion guard. */
    maxGlobalFiles: number;
    /** Concurrent scratch-file writes (default 8). */
    maxConcurrentWrites: number;
    /** Crash residue older than this is removed by the sweep (default 6h). */
    staleTtlMs: number;
    /** Periodic sweep interval in ms (default 10min; 0 = no timer). */
    sweepIntervalMs: number;
  };
  officeExport: {
    /** Optional JSON file with template/brand overrides; empty = built-in templates only. */
    templatesFile: string;
    /**
     * Root cloud-drive folder (under the user's drive root) that receives every
     * generated Office file. Created at registration and auto-created on demand;
     * folderPath/folderId on the tool narrow the destination further.
     */
    rootFolder: string;
    /** Folder-id cache TTL (ms) so repeated exports do not list the drive. */
    folderCacheTtlMs: number;
    /** Output ceiling per file in bytes; exceeding it rejects the export. */
    maxBytes: number;
  };
  officeRender: {
    /** Master switch: false = renderer disabled (structure-only inspection). */
    enabled: boolean;
    /** Rendering backend: soffice = LibreOffice inside the image, http = remote converter (Gotenberg). */
    backend: "soffice" | "http";
    /** Remote converter settings (backend=http). */
    http: {
      url: string;
      endpoint: string;
      timeoutMs: number;
    };
    /** soffice binary; empty = resolved from PATH. */
    sofficePath: string;
    /** pdftoppm binary (poppler); empty = resolved from PATH. */
    pdftoppmPath: string;
    /** Whole render budget (soffice + rasterize), ms. */
    timeoutMs: number;
    /** Hard page ceiling per render. */
    maxPages: number;
    /** Default page count when the caller does not ask. */
    defaultPages: number;
    /** Rasterization DPI. */
    dpi: number;
    /** Max page images sent to the vision model in one review. */
    maxImages: number;
    /** Vision model id; empty = reuse the OCR vision model. */
    visionModel: string;
  };
  search: {
    defaultK: number;
    /** Body preview length (characters) in file-level search responses. */
    previewChars: number;
  };
  web: {
    maxBytes: number;
    maxRedirects: number;
    userAgent: string;
    /** politeness: min gap between requests to the same host */
    perHostIntervalMs: number;
    /** fetch_webpage 额外信任的域名（用户消息里出现的 URL/域名始终允许）。 */
    allowedFetchHosts: string[];
    /** 联网搜索源（引擎链按序：deepseek → tavily → searxng → baidu → bing）。无任何配置时只剩爬虫兜底（质量不可靠） */
    searchTavilyApiKey: string;
    searchSearxngUrl: string;
    /** DeepSeek 官方搜索/抓取 API key（api-docs.deepseek.com/zh-cn/guides/search）；空 = 不接入 */
    deepseekApiKey: string;
    /** DeepSeek Search/Fetch 基址（可指向网关/代理） */
    deepseekApiBaseUrl: string;
    /** fetch_webpage 默认走 DeepSeek Fetch API（云端代抓 Markdown），失败回退本地抓取；false = 本地先行 */
    deepseekFetchPrimary: boolean;
  };

  tools: {
    /** budget when the model omits timeoutMs */
    defaultTimeoutMs: number;
    /** clamp floor — prevents 0/near-0 budgets */
    minTimeoutMs: number;
    /** clamp ceiling — the manager never honors more than 1 hour */
    maxTimeoutMs: number;
    /** global concurrent tool executions (protects PostgreSQL/Mongo/gateway from fan-out) */
    maxConcurrent: number;
    /** bounded wait for a free slot before failing fast */
    queueWaitMs: number;
    /** consecutive failures/timeouts → tool breaker opens */
    breakerThreshold: number;
    /** cooldown before the breaker half-opens a probe call */
    breakerCooldownMs: number;
  };
  agent: {
    maxSteps: number;
    /** Per-agent ReAct step budget overrides (missing → maxSteps). */
    maxStepsByAgent: Record<string, number>;
    routingTimeoutMs: number;
    circuitFailureThreshold: number;
    circuitCooldownMs: number;
    /** turn-level retries for retryable failures (reset + fresh attempt) */
    turnRetries: number;
    /**
     * Long-horizon provider-disconnect retry (network / connection / rate-limit /
     * 5xx): bounded exponential backoff, resuming from the last completed ReAct
     * step (checkpoint messages) instead of replaying the whole turn. A failed
     * attempt is retried with a `retry` SSE frame; the optional LLM judge may
     * abort early when the provider looks persistently unavailable.
     */
    providerRetry: {
      /** total attempts allowed, including the initial one (16 = initial + 15 retries) */
      maxAttempts: number;
      /** backoff base (ms): delay = min(maxDelayMs, baseDelayMs * 2^(attempt-1)) */
      baseDelayMs: number;
      /** backoff ceiling (ms) */
      maxDelayMs: number;
      /** ask the platform gateway model (5s budget) whether retrying is worthwhile */
      judge: boolean;
    };
    /** same tool + same args rejected on the Nth identical call within one turn */
    toolRepeatLimit: number;
    /** whole-turn deadline (ms): a stalled LLM stream can never keep a turn alive forever */
    turnTimeoutMs: number;
    /** idle-stream deadline (ms): no frames for this long with no tool in flight aborts the turn */
    streamIdleTimeoutMs: number;
    /** planner/supervisor DAG execution (custom ReAct agents + topological scheduling) */
    plan: {
      enabled: boolean;
      maxAgents: number;
      maxNodes: number;
      maxConcurrency: number;
      customAgentMaxSteps: number;
      nodeTimeoutMs: number;
      reflectAttempts: number;
      reflectTimeoutMs: number;
      maxDepth: number;
      allowedTools: string[];
    };
  };
  scheduling: {
    /** turn-level weighted admission queue for chat (services/admission.ts) */
    enabled: boolean;
    /** chat turns executing at once */
    maxConcurrent: number;
    /** waiting queue capacity — a full queue rejects immediately */
    queueMaxSize: number;
    /** queue wait ceiling before the turn errors out */
    queueTimeoutMs: number;
    /** dequeue priority by membership tier (promax > svip > vip > free), FIFO within a tier */
    tierWeights: Record<string, number>;
    /** effective weight grows by agingStep per agingWindowMs of waiting (anti-starvation) */
    agingWindowMs: number;
    agingStep: number;
    /** interval between SSE queue-progress frames while waiting */
    queueFrameIntervalMs: number;
  };
  chunk: { targetSize: number; minSize: number; maxSize: number; overlap: number };
  log: {
    /** logical service name emitted as `service` on every record */
    service: string;
    level: string;
    /** false = stdout only (JSON lines) */
    fileEnabled: boolean;
    dir: string;
    fileName: string;
    /** rotating file sink (only used when fileEnabled) */
    rotation: {
      enabled: boolean;
      /** rotate when the live file reaches this size (e.g. 20M) */
      size: string;
      /** rotate on an interval (e.g. 1d) */
      interval: string;
      /** rotated files kept; older ones deleted */
      maxFiles: number;
      /** "gzip"/true compresses rotated files; "none"/false disables */
      compress: string | boolean;
    };
    /** structured access log (server onResponse hook) */
    accessLog: {
      enabled: boolean;
      /** requests slower than this also emit slow_request=true */
      slowRequestMs: number;
    };
  };
  rateLimit: { windowMs: number; max: number };
  quota: {
    /** false = 配额门整体跳过（放行）；计量与账本照常 */
    enabled: boolean;
    /**
     * 统一额度单位：标准 token（按模型 list price 归一，不是条数）。
     * 模型权重 = 单价 / referencePricePerMTok；贵模型每个真实 token 扣更多额度。
     */
    referencePricePerMTok: number;
    /** 订阅权益倍率：额度价值 = 价格 × planBonus（默认 10 → ¥48 档 ≈ ¥480 等值） */
    planBonus: number;
    /** 滚动窗口长度（分钟）与 5h 窗口的桶粒度（分钟） */
    fiveHourMinutes: number;
    bucketMinutes: number;
    /** 各档 token 预算；monthlyTokens 缺省 = priceYuan × planBonus / reference × 1e6 */
    plans: Record<string, {
      priceYuan: number;
      monthlyTokens?: number;
      dailyTokens: number;
      fiveHourTokens: number;
    }>;
    /**
     * 旧版按次限额，仅保留一类非 token 语义：
     *  - coding_plan：用户自带第三方套餐的每日轮次上限（不消耗平台 token；
     *    实际 token 用量另由 QuotaService.recordExternalTurn 独立计量）
     */
    limits: Record<string, { free: number; vip: number; svip: number; promax: number }>;
    /** L1 省流的单轮输出 token 预算（0 = 不设限） */
    l1MaxOutputTokens: number;
    /** 当日额度使用率达到该百分比 → L1 省流（按 token，不再按条数） */
    degradeAtPercent: Record<string, number>;
    /** 当日累计成本软阈值（微元）→ L1 降级；0 = 关闭（token 窗口为主口径） */
    costSoftMicroYuan: Record<string, number>;
    /** 成本熔断：开关 + 各档阈值（微元）；仅作 token 窗口之外的兜底 */
    costGuardEnabled: boolean;
    costGuardMicroYuan: Record<string, number>;
    /** 双账本对账周期（毫秒；0 = 关闭） */
    reconIntervalMs: number;
    /** 模型单价（元/百万 token）——成本账本 + 额度权重共用 */
    prices: Record<string, { input: number; output: number }>;
    /** 显式额度权重覆盖（缺省按价格推导）；input/output 省略 = 用推导值 */
    modelWeights: Record<string, { input?: number; output?: number }>;
    /** 非聊天 AI 操作的估算标准 token 消耗（一次操作扣多少） */
    kindTokenCost: Record<string, number>;
    /**
     * 平台代付之外的模型（Coding Plan）：不消耗平台 token 额度 / 成本，但
     * 实际 token 用量仍计入 external 独立计数（/quota/summary 的 codingPlan 段）。
     */
    externalModels: string[];
    usageDailyCollection: string;
    gatewayUsageCollection: string;
    /** /internal/ai-usage 可选共享令牌（空 = 不校验，仅内网可达） */
    gatewayUsageToken: string;
  };
  prompts: { dir: string };
  context: { compressThreshold: number; recentKeep: number };
  timezone: { name: string };
  langsmith: {
    /** tracing via OTLP → LangSmith; missing apiKey = disabled (zero overhead) */
    apiKey: string;
    projectName: string;
    baseUrl: string;
  };
  openrouter: {
    modelsUrl: string;
    refreshHours: number;
    timeoutMs: number;
    overridesJson: string;
  };
  academic: {
    /**
     * Master switch for the academic workspace: false = the three
     * academic tools are not registered and the academic sub-agent is not created,
     * so delegate_to_agent reports it as unavailable (graceful degradation).
     */
    enabled: boolean;
    /** Temporary folder retention (data/code/results); papers/literature are permanent. */
    retentionTempDays: number;
    /** Retention sweeper interval (ms). */
    retentionSweepMs: number;
    /** Project autopilot scheduler: deterministic gate sync/advance only. */
    autopilot: {
      enabled: boolean;
      intervalMs: number;
    };
    /** Background research experiment runner limits. */
    experiments: {
      /** simultaneously executing experiments */
      maxConcurrent: number;
      /** queued + running experiments before submit is rejected */
      maxQueued: number;
      /** identical code/language/project submissions inside this window are deduped */
      dedupeWindowMs: number;
      /** automatic AI callback turns per user per day (0 = unlimited) */
      callbackDailyLimit: number;
    };
    literature: {
      /** Crossref REST base URL — primary search source, and the only authority used for DOI verification. */
      crossrefBaseUrl: string;
      /** OpenAlex REST base URL — fallback used when Crossref errors or maps to zero hits. */
      openalexBaseUrl: string;
      /** arXiv Atom API base URL — preprint search only; never used to verify a DOI. */
      arxivBaseUrl: string;
      /** PubMed E-utilities base URL (esearch/efetch). */
      pubmedBaseUrl: string;
      /** Europe PMC REST base URL (search endpoint). */
      europePmcBaseUrl: string;
      /** Semantic Scholar Graph API base URL. */
      semanticScholarBaseUrl: string;
      /**
       * Semantic Scholar API key — env only (ACADEMIC__LITERATURE__SEMANTIC_SCHOLAR_API_KEY).
       * Empty = anonymous shared pool (works, stricter rate limits).
       */
      semanticScholarApiKey: string;
      /** Per-request deadline for literature HTTP calls (an independent budget, not the shared tool timeout). */
      timeoutMs: number;
      /** polite-pool contact for Crossref/OpenAlex; empty = no contact param */
      mailto: string;
      /** per-query result cap (1-25 enforced by the client) */
      maxResults: number;
      /**
       * Sources used by the project-scoped multi-source search when the request
       * omits `sources`. Unknown names are ignored by the client.
       */
      defaultSources: string[];
    };
    /**
     * Research feature switches. Added as one block so a deployment can
     * turn the new surfaces off without touching the core academic workspace.
     */
    p1p2: {
      /** sources used by GET /academic/projects/:id/literature/search (fallback when the request omits sources) */
      sources: string[];
      /** systematic-review screening endpoints (criteria/decisions/PRISMA) */
      screening: boolean;
      /** collaboration endpoints (members/comments/shares + public read-only snapshot) */
      collab: boolean;
      /** LLM autopilot suggestion mode (never executes experiments, never approves) */
      llmAutopilot: {
        enabled: boolean;
        /** "off" | "suggest" */
        mode: string;
        /** max suggestions-producing ticks per local day (1-100) */
        budget: number;
        /** hard cap on suggestions returned per tick (1-5) */
        maxSuggestions: number;
      };
      /**
       * Read-only Research Copilot AI endpoints: search strategy,
       * literature summary, screening suggestions, section review and citation
       * suggestions. false = /academic/**\/ai/* routes are not registered; a
       * configured switch with a missing gateway answers 503 per request.
       */
      aiCopilot: {
        enabled: boolean;
      };
    };
  };
  ocr: {
    enabled: boolean;
    model: string;
    prompt: string;
    maxImageBytes: number;
    timeoutMs: number;
  };
}

/**
 * tempFiles env alias: ops/docs use TEMPFILES__<KEY> while the generic loader
 * derives TEMP_FILES__<KEY> from the camelCase key. Both forms work; the alias is
 * applied after the loader so TEMPFILES__* wins when both are set.
 */
function applyTempFilesEnvAlias(tempFiles: AppConfig["tempFiles"]): void {
  const values = tempFiles as unknown as Record<string, unknown>;
  for (const [key, value] of Object.entries(values)) {
    const snake = key.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toUpperCase();
    const alias = process.env["TEMPFILES__" + snake];
    if (alias === undefined) continue;
    if (typeof value === "number") {
      const parsed = Number(alias);
      if (!Number.isNaN(parsed)) values[key] = parsed;
    } else if (typeof value === "boolean") {
      values[key] = alias === "1" || alias.toLowerCase() === "true";
    } else {
      values[key] = alias;
    }
  }
}

// Local runtime: app-ts/.env, not the repo-root .env. Compose keeps injecting
// env_file at container level, and real env vars still win (dotenv override=false).
// Tests are isolated from a developer's local .env.
if (!process.env.VITEST && process.env.NODE_ENV !== "test") {
  loadAppTsEnvFile();
}

const loaded = loadConfigFiles();

export const configSources: string[] = loaded.sources;

export const config: AppConfig = (() => {
  const raw = loaded.value as unknown as AppConfig;
  // derived field: native (non-OpenAI) gateway surface, env can override explicitly
  raw.aiGateway.nativeBaseUrl =
    process.env.AI_GATEWAY__NATIVE_BASE_URL ??
    raw.aiGateway.baseUrl.replace(/\/v1\/?$/, "") + "/api/v1";
  applyTempFilesEnvAlias(raw.tempFiles);
  applyExternalMcpEnv(raw.externalMcp);
  return raw;
})();

/**
 * Single-server deployment shortcut for third-party MCP:
 * EXTERNAL_MCP__URL + EXTERNAL_MCP__HEADERS_JSON. Multiple servers still use
 * the externalMcp.servers YAML list.
 */
function applyExternalMcpEnv(section: AppConfig["externalMcp"]): void {
  const url = process.env.EXTERNAL_MCP__URL;
  if (!url) return;
  const enabled = process.env.EXTERNAL_MCP__ENABLED;
  section.enabled = enabled === undefined ? true : enabled === "true" || enabled === "1";
  let headers: Record<string, string> = {};
  const rawHeaders = process.env.EXTERNAL_MCP__HEADERS_JSON;
  if (rawHeaders) {
    try {
      const parsed = JSON.parse(rawHeaders) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        headers = Object.fromEntries(
          Object.entries(parsed as Record<string, unknown>)
            .filter(([, value]) => typeof value === "string")
            .map(([key, value]) => [key, value as string]),
        );
      }
    } catch {
      headers = {};
    }
  }
  section.servers = [
    {
      name: process.env.EXTERNAL_MCP__NAME || "external",
      enabled: true,
      url,
      headers,
      timeoutMs: Number(process.env.EXTERNAL_MCP__TIMEOUT_MS || 30000),
      includeTools: (process.env.EXTERNAL_MCP__INCLUDE_TOOLS || "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
      ...(process.env.EXTERNAL_MCP__DISCOVERY_UID
        ? { discoveryUid: process.env.EXTERNAL_MCP__DISCOVERY_UID }
        : {}),
    },
  ];
}
