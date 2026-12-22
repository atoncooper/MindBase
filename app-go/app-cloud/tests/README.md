# app-cloud 测试指南

> 面向贡献者的测试套件说明：如何运行、HTTP 测试 harness 由什么组成、74 条路由的清单/契约如何维护、覆盖边界与已知缺口。
> 服务本身见 [../README.md](../README.md)；压测资产见 [../bench/README.md](../bench/README.md)。
> 逐接口审计（74 条路由逐行对应测试函数/深度、JMeter 实测与缺口）见 [../ROUTE_COVERAGE.md](../ROUTE_COVERAGE.md)。

## 1. 快速开始

所有测试都从 **`app-go/app-cloud`** 模块目录运行（仓库根目录没有 `go.work`，不能在根目录直接 `go test ./app-go/app-cloud/...`）：

```bash
cd app-go/app-cloud

# 全量：HTTP 黑盒套件 + 各 internal 包单测（当前 218 个 Test*，无需任何外部服务）
go test ./... -count=1

# 只跑 HTTP 黑盒套件（tests/ 包）
go test ./tests -count=1

# 单测例 / 单文件（-run 支持正则）
go test ./tests -run TestUploadLifecycleHTTP -v
go test ./tests -run 'TestRouteInventoryMatchesManifest|TestRouteCountArithmetic' -v

# 真实 ffmpeg 的 HLS 启用路径（需要 PATH 上有 ffmpeg + ffprobe，否则自动 Skip）
go test ./tests -run TestHLS -v -count=1

# 静态检查
go vet ./...
```

可选：真实 MySQL 迁移幂等 / `extraction_code` 加宽守护（`internal/infra/db/guard_test.go` 的两个测试）默认 Skip，只有显式提供**一次性测试库**才运行。注意：

- **先导入仓库根 `db/system.sql`** 作为基础 schema（含 `users` 等被 FK 引用的表；空库直接 `Migrate()` 会因 FK 失败 Error 1824）；
- `APPCLOUD_TEST_MYSQL_DSN` 用 `mysql://user:pass@host:port/db` 形式（`db.Init` 解析；`root:pass@tcp(...)` 这种 Go DSN 会被拒绝并 Skip）。

```bash
cd app-go/app-cloud
mysql -h 127.0.0.1 -P 3306 -u root -p mind_base_test < ../../db/system.sql
APPCLOUD_TEST_MYSQL_DSN='mysql://root:pass@127.0.0.1:3306/mind_base_test' \
  go test ./internal/infra/db -run 'TestMigrate(IdempotentAgainstRealMySQL|WidensLegacyExtractionCodeAgainstRealMySQL)' -v
```

该路径已在真实 MySQL 上验证（`mysql://root@127.0.0.1:3307/mind_base_migtest` + `db/system.sql`）：旧 `varchar(64)` 被加宽到 255、第二次 `Migrate()` 幂等无变化、69 字符 `p1:` 码可存取校验。

环境要求：

| 依赖 | 是否必需 | 说明 |
|---|---|---|
| Go 1.25（见 `go.mod`） | 必需 | `GOTOOLCHAIN=auto` 时旧工具链可自动拉取 1.25 |
| ffmpeg + ffprobe | 可选 | 仅 [happy_hls_test.go](happy_hls_test.go) 的两个启用路径测试需要；缺失时 `t.Skip`，套件仍绿 |
| MySQL / Redis / MinIO / Mongo / app-pay / app-ts | 不需要 | 全部由进程内 fake / 兼容层替代（见 §3） |

本机实测（2026-12-21，Windows，ffmpeg 7.1.1）：`go test ./... -count=1` 全部通过（`app-cloud/tests` 约 12–21s，取决于是否跑真实 HLS 转码）；`go vet ./...` 干净。

## 2. 测试目录与文件地图

```text
app-go/app-cloud/
├── tests/                         # 黑盒 HTTP 套件（package tests，独立于被测包）
│   ├── http_harness_test.go        # 共享 HTTP harness：真实 router + 真实 service + SQLite/miniredis/fake S3/fake pay
│   ├── fake_s3_test.go             # fakeS3（httptest）+ SQLite MySQL 兼容驱动
│   ├── fixtures_test.go            # AI 读路径的 in-memory ports（summary/search/file catalog）、newAIRouter
│   ├── route_inventory_test.go     # 74 条路由 golden manifest + 计数算术
│   ├── route_contract_test.go      # 每类鉴权/门控的契约矩阵（覆盖全部 74 条）
│   ├── happy_upload_test.go        # 分片上传生命周期、校验、配额 413、webhook 结算、lazy presign
│   ├── happy_folders_test.go       # 文件夹 CRUD / 树 / 移动 / 递归删除
│   ├── happy_files_test.go         # 列表/详情/PATCH/搜索/preview/raw/process/reprocess + tags 修复回归
│   ├── happy_trash_test.go         # 回收站恢复/彻底删除/清空 + 三个批量端点
│   ├── happy_shares_test.go        # owner 分享、公开 info/attest/access、文件夹分享、过期/封禁、admin review
│   ├── happy_refs_test.go          # 引用保存/列表/原文/删除 + 文件夹分享镜像树
│   ├── happy_workspaces_test.go    # workspace CRUD / 绑定 / 文件展开 / 软删
│   ├── happy_workspace_scope_test.go # includeSubfolders=false/true 及混合绑定的修复回归
│   ├── happy_internal_test.go      # M2M 文件夹/文件（上传/替换/下载/列表/删除）/头像
│   ├── happy_hls_test.go           # 真实 ffmpeg HLS：懒入队→ready→cookie→重试→删除撤 token
│   ├── hls_lazy_test.go            # LazyEnqueueDecision 纯逻辑表驱动
│   ├── hls_queue_test.go           # HLS 入队去重 / ready 跳过 / 任务形状 / token 撤销（miniredis）
│   ├── router_ai_test.go           # summary / similar / semantic（owner + internal）HTTP 读路径
│   ├── semantic_test.go            # SearchService 聚合、片段、folder scope、similar 逻辑
│   ├── summary_test.go / summarizer_test.go # 摘要读模型与 L1 摘要生成
│   ├── document_text_test.go       # /internal/cloud/document-text 全文与 503/404/413
│   ├── kg_documents_test.go        # /internal/cloud/kg/{documents,document} 列表/游标/截断
│   ├── document_parse_test.go      # PDF/DOCX/XLSX/PPTX/OCR 解析路径（stub 网关）
│   ├── ocr_test.go                 # OCR 客户端协议、重试、断路器
│   ├── attest_test.go / share_folder_test.go / content_review_test.go # 分享子逻辑与文案
│   ├── quota_test.go / tier_status_test.go / upload_test.go           # 配额/tier/UUIDv7
│   ├── internal_folders_test.go / appts_client_test.go / batch_test.go / minio_event_test.go
│   ├── middleware_test.go / wire_dto_test.go / utils_test.go / cache_*_test.go / workerpool_test.go
│   └── ...（其余纯函数/契约辅助测试）
└── internal/**/ *_test.go         # 包级单测（config、db 迁移守护、pipeline extract、router 纯函数、
                                     service share_code、repo cleanup/vector_task、circuit、joblock）
```

当前共 **218 个 `Test*`**：`tests` 包 168 个（其中清单/契约/ happy 三组 37 个：2 个清单 + 9 个契约 + 26 个 happy HTTP），其余 50 个分布在 8 个 internal 包（`config 7 / infra 10 / router 11 / pipeline 9 / service 5 / repo 3 / circuit 3 / joblock 2`）。测试函数数会随开发变化，以 `grep -R '^func Test' app-go/app-cloud --include='*_test.go' | wc -l` 为准。

## 3. HTTP harness 架构：哪些是真的，哪些是假的

所有 `happy_*_test.go` 的 HTTP 测试都基于 [http_harness_test.go](http_harness_test.go) 的 `newCloudEnv(t)`：**用真实的 `router.New(...)` 装配真实的 handler、middleware 与 service**，只把外部基础设施换成进程内替身；没有任何生产 handler 被 stub。

```
httptest request ──► gin.Engine (router.New)
                       ├─ 真实 middleware：RequireUID / RequireInternalKey / RequireInternalUID /
                       │   RequireCapability / SecurityHeaders / CORS
                       ├─ 真实 handler（参数校验、错误码、响应映射）
                       ├─ 真实 service（UploadService / QuotaService / ShareService / RefService /
                       │   HLSService / PurgeService / BatchService / FileQueryService / ...）
                       ├─ 真实 repo（GORM）
                       ├─ SQLite 内存库      ← MySQL 兼容驱动（openCompatSQLite）
                       ├─ miniredis         ← 真实 go-redis 客户端 + Lua 脚本 / TTL
                       ├─ 真实 minio-go SDK → 进程内 fakeS3 httptest server（预签名在本地签名，不访问该 server）
                       └─ httptest 假 app-pay（membership + quota-catalog）
```

| 组件 | harness 中 | 与生产的差异 / 覆盖边界 |
|---|---|---|
| 路由 / handler / middleware | **真实** `router.New` | 不经过 APISIX / OpenResty；身份直接由测试设置 `X-Uid` 或 `apikey` 头 |
| service / repo | **真实** | 除下文 fake 端口外不 mock 业务逻辑 |
| MySQL | **SQLite 内存库 + MySQL 兼容驱动** | 见下；不等价于 MySQL 8 的全部语义 |
| Redis | **miniredis**（真实 go-redis） | 支持 hash/list/zset/script/TTL；无集群/持久化 |
| MinIO | **真实 minio-go SDK + fakeS3** | fakeS3 仅实现被调用到的 S3 子集；不校验签名/权限；预签名 URL 不会被真正请求 |
| app-pay | **httptest 假服务** | 固定返回 `FREE/active` 会员 + 四档 `cloudStorageBytes` catalog；Tier 缓存逻辑另有单测 |
| Mongo | 空 `&mongostore.MongoStore{}` | summary / semantic / similar / document-text / KG 的 happy 用 in-memory 端口（[fixtures_test.go](fixtures_test.go)）而非真实 Mongo |
| app-ts AI 核心 | **不调用** | [appts_client_test.go](appts_client_test.go) 用 httptest 校验 HTTP 契约；pipeline 用 stub |
| ffmpeg / ffprobe | **真实二进制**（仅 HLS 测试） | 缺失时跳过；单码率、关闭 ABR |
| 提取码加密密钥 | 进程级固定测试 key | `init()` 设置 `SECURITY__API_KEY_ENCRYPTION_KEY`，让 owner 可回显明文提取码，测试不依赖环境变量 |

### 3.1 cloudEnv 与构造函数

```go
type cloudEnv struct {
    T *testing.T; Cfg *config.Config; DB *gorm.DB; Engine *gin.Engine
    RDB *redis.Client; MR *miniredis.Miniredis; S3 *fakeS3; Minio *minio.Client
    Pay *httptest.Server
    Files *repo.FileRepo; Folders *repo.FolderRepo; FolderSvc *service.FolderService
    Quota *service.QuotaService; Upload *service.UploadService; Purge *service.PurgeService
    Process *service.Pipeline; Share *service.ShareService; Ref *service.RefService
    Attestor *service.DeviceAttestor; Reconciler *service.Reconciler
    Cleanup *service.AICleanupService; HLS *service.HLSService
}
```

| 构造函数 | 作用 |
|---|---|
| `newCloudEnv(t)` | 完整装配，**HLS 关闭**（`Deps.HLS == nil`，`/hls` 走 disabled/unsupported 分支） |
| `newCloudEnvWith(t, mutate)` | 装配前修改 `*config.Config`（如清空 membership URL 测 fail-closed、缩小配额、改 chunk size） |
| `newCloudEnvInternal(t, mutate, true)` | 额外构造并 **启动真实 `HLSService` worker**（ffmpeg/ffprobe 路径取自 cfg.HLS），HLS 测试专用 |

常用请求/断言助手（[http_harness_test.go](http_harness_test.go)）：

| 助手 | 说明 |
|---|---|
| `env.do(method, path, body, headers)` | 发请求；`body` 可为 `nil` / 原样字符串 / 任意可 JSON 序列化值；返回 `Code/Body/JSON/Header` |
| `env.asUID(uid, method, path, body)` | 带 `X-Uid` 的用户态请求 |
| `env.internal(method, path, body)` | 带 `apikey: internal-secret` 的 M2M 请求（`?uid=` 由调用方放在 path） |
| `env.bearer(token, method, path, body)` | `Authorization: Bearer <token>`（admin-review / MinIO event / orphans） |
| `env.expect(r, code, detail)` | 断言状态码；`detail` 非空时再断言 `{"detail": ...}` |
| `env.seedFile(&model.CloudFile{...})` / `env.seedFolder(uid, name, parent)` | 直接插入 DB 行（绕过上传流程）造已有文件/文件夹；不记配额 |
| `objectKey(uid, uploadUUID, mime)` / `fileExt(mime)` | 生成与生产一致的对象 key |
| `env.MR.Keys()` / `env.S3.object(key)` / `env.S3.keys()` | 观察 Redis key / S3 对象 |
| `newAIRouter(t, key, summary, search)`、`doJSON(...)` | [fixtures_test.go](fixtures_test.go) 的轻量 AI 路由，用 in-memory 端口注入 Summary/Search service |

注意：`init()` 里固定了 `SECURITY__API_KEY_ENCRYPTION_KEY`（以及 harness 的 `cfg.Attest.Secret` 等），因此套件**不应用 `t.Parallel()` 并行跑**（共享进程环境与测试 key）。

### 3.2 fakeS3（[fake_s3_test.go](fake_s3_test.go)）

- `httptest.Server` 实现 S3 子集：bucket location、multipart create/complete/abort、单对象 PUT/GET/HEAD/DELETE、批量 delete、ListObjectsV2（prefix/start-after/max-keys）、bucket policy 的 GET/PUT（HLS 启动时设置公有前缀策略）。
- 真实 `minio-go` 客户端会走 AWS chunked-signature 上传；fakeS3 解码 `aws-chunked` / `STREAMING-*` 请求体，测试看到的是真实对象字节。
- 预签名 URL 由 SDK 本地签名（不会给 fakeS3 发 HTTP）；测试只断言 URL 形状/参数（`/minio-proxy/...`、`uploadId`、`partNumber`、`X-Amz-Signature`、`response-content-disposition` 等）。
- 不实现/不校验：真实签名校验、bucket notification 投递、CORS、分片大小限制、Range 语义、多版本、匿名读权限执行。**webhook 测试是直接向 app-cloud 发事件的 JSON，不是让 MinIO 真正通知。**

### 3.3 SQLite 兼容层

真正的生产 SQL 是 MySQL 8 方言。测试用 `cloudtest-sqlite`（`glebarez/go-sqlite` 包装）建同一套表（含无 GORM 模型的 `cloud_quota` / `cloud_meta`），并**只对白名单内的生产 MySQL 语句**做等价重写：

- `cloud_quota` 累加 / 覆盖、`cloud_meta`、`cloud_ai_cleanup`、`cloud_derived_usage`、`cloud_vector_tasks` 的 `ON DUPLICATE KEY UPDATE` → SQLite `ON CONFLICT(...) DO UPDATE ...`（同步裁剪重复参数）。
- `FolderRepo.UpdateCounts` 的 `UPDATE ... LEFT JOIN` 聚合 → 关联子查询。
- `NOW()` → `CURRENT_TIMESTAMP`；去掉 `FOR UPDATE`（单连接内存 SQLite 无行锁）。
- 其余 SQL 原样下发；若 MySQL 特有语句没被兼容层识别，会在 SQLite 中报错——**不会静默伪造成功**。

## 4. 路由清单与契约矩阵

### 4.1 74 条路由的 golden manifest（[route_inventory_test.go](route_inventory_test.go)）

`routeManifest` 按 `METHOD /path` 排序固定了 `router.New` 的全部路由。`TestRouteInventoryMatchesManifest` 用 `router.New(router.Deps{Cfg: &config.Config{}})` 读取 Gin 注册表：

- 任一路由增/删/改方法或路径 → 与 manifest 不一致即失败；
- 重复注册同一 `METHOD /path` 失败；
- 固定 `len(want) == 74`；
- `TestRouteCountArithmetic` 固定拆分：**health 1 / metrics 1 / public share 3 / internal 19 / 其余（owner）50**。

当前拆分（与 [../README.md](../README.md) 的 API 表一致）：

| 类别 | 数量 | 鉴权方式 |
|---|---:|---|
| `GET /health` | 1 | 无 |
| `GET /metrics` | 1 | 无（仅部署层限制为集群内） |
| `/cloud/s/*` 公开分享 | 3 | 无 X-Uid；token + 提取码 + 设备 attestation |
| `/internal/cloud/*` | 19 | 14 条 `apikey`（或 Bearer）+ `?uid=`；5 条独立（MinIO webhook、orphans×2、reconcile、admin-review） |
| 其余 `/cloud/*` + `/workspaces/*` | 50 | `X-Uid`（`RequireUID`） |

### 4.2 鉴权/契约矩阵（[route_contract_test.go](route_contract_test.go)）

对 74 条路由逐一断言鉴权与"空环境可达"契约，不 stub router，直接走真实 middleware 链：

| 测试 | 覆盖 |
|---|---|
| `TestRouteInventoryMatchesManifest` | 注册表 = manifest，74 条 |
| `TestRouteCountArithmetic` | 1/1/3/19/50 拆分 |
| `TestProtectedRoutesRejectMissingOrInvalidUID` | 50 条受保护路由：缺 X-Uid / 垃圾 / 0 / 负数 / 小数 → 401，且早于任何 handler |
| `TestProtectedRoutesReachableWithValidUID` | 50 条受保护路由：合法 X-Uid 下逐条断言"空环境"的确定性状态码 + 中文 detail（不是路由未命中/401） |
| `TestInternalRoutesRequireApiKeyAndUID` | 14 条 `RequireInternalKey + RequireInternalUID` 路由：未配置 key → 503 fail-closed；错/缺 apikey → 401；合法 key 缺/错 uid → 422；`apikey` 与 `Authorization: Bearer` 都可到 handler 契约 |
| `TestPublicShareRoutesContract` | `/cloud/s/*` 不需 X-Uid；未知 token 统一 404；attest 参数校验；access 先过 X-Fp/X-Ticket 412 门 |
| `TestMinioEventWebhookContract` | webhook token 未配置 503 → 错 token 401 → 坏 payload 400 → 非 multipart 200 processed:0 → 未知会话 complete 200 processed:1 |
| `TestOrphanAdminContract` | 未配置 token 503 → 无/错 Bearer 401 → 无 reconciler 503 → 参数校验 → 孤儿报告 → dry-run 默认 → 真实删除只删已核实孤儿 |
| `TestReconcileEndpointContract` | `?uid` 校验、DB/对象/孤儿分类、`drift_bytes`、只读（不删对象） |
| `TestAdminReviewPreviewContract` | token 未配置 503 → 错 token 401 → 路径参数 422 → 未知 share 404 |
| `TestHealthAndMetricsContract` | `/health` JSON 与 `/metrics` Prometheus exposition |

`kindOf()` 按路径/方法把 manifest 路由归类为 `kindHealth / kindMetrics / kindUser / kindPublicShare / kindInternal / kindMinioEvent / kindOrphanAdmin / kindReconcile / kindAdminReview`；未归类的新路由会让 `kindOf` 直接 `t.Fatalf`，提醒更新矩阵。

### 4.3 新增/修改路由时的清单更新步骤

1. 在 `internal/router/` 注册路由（选对中间件：`RequireUID` / `internal` 组 / 公开分享组 / 自带 token）。
2. 在 [route_inventory_test.go](route_inventory_test.go) `routeManifest` 中**按排序位置**加一行 `"METHOD /path"`（用 `:param` 形式，Gin 注册表同形）。
3. 更新 `TestRouteCountArithmetic` 的期望计数：`health/metrics/publicShare/internal/owner`（`/cloud/s/*` 自动算 public；`/internal/*` 自动算 internal；其余算 owner）。
4. 在 [route_contract_test.go](route_contract_test.go) 按类别补契约：
   - 受保护（`/cloud/*`、`/workspaces/*`）：`TestProtectedRoutesReachableWithValidUID` 的 `expect` map 加状态码 + detail（否则报 "missing from valid-UID contract table"）；
   - 受 `RequireInternalKey+RequireInternalUID` 保护：`TestInternalRoutesRequireApiKeyAndUID` 的 `valid` map 加 handler 契约；计数断言 `len(keys) != 14` 也要改；
   - 公开/特殊：在对应专项契约测试里补断言；
   - 新类别：在 `kindOf` 加分支并新增测试。
5. 增加**真实 2xx 的 happy path**测试（优先新文件或对应 `happy_*_test.go`）；若路由挂 `RequireCapability`，同时测 capability 不可用时的 503 和可用时的 2xx。
6. 若该路由是 bench 热路径，更新 `bench/` 场景与覆盖表（见 [../bench/README.md](../bench/README.md)）。
7. 跑 `go test ./... -count=1` 与 `go vet ./...`。

> 不要为了"过测试"而删 manifest 行或放宽计数——这两处是审计 API 面的显式门禁。

## 5. 覆盖哲学与当前覆盖

四层覆盖，各管一件事：

1. **注册面**（manifest + 计数）：74 条路由一条不多一条不少，方法/路径/重复注册都有门禁。
2. **鉴权/契约面**（route_contract）：每条路由都验证缺失/非法身份、能力门控、关键参数校验与空环境状态码。
3. **happy path 面**（happy_* / router_ai / document_text / kg_documents / route_contract 中带数据场景）：对 74 条路由逐条施加真实（或注入端口）数据，断言 2xx 响应体与副作用（DB 行、S3 对象、Redis key、配额、审计字段）。**经逐条对表：74/74 均有 HTTP 2xx 断言**；该结论是人工审计（本 README 与主 README 的覆盖表），**没有自动化测试强制"每条路由必须被 happy test 命中"**——CI 门禁仍是清单/契约测试，加路由请自觉补 happy 测试。
4. **纯逻辑/组件单测**：share code、attest、folder tree、preview extraction、OCR 协议、提取器、cache、workerpool、joblock、circuit、config 等。

另外：

- **真实 HLS 打包**：[happy_hls_test.go](happy_hls_test.go) 启动真实 `HLSService` worker，调用 PATH 上的 ffmpeg/ffprobe，对 fake S3 跑完整转码→上传→描述符→cookie→重试→撤 token；不是 mock ffmpeg。
- **回归锚点**：两个生产缺陷已修复并由测试钉住（见 §6）。

### 74/74 happy 覆盖的诚实边界

以下路由的"happy path"依赖 **注入的端口/替身**而不是真实外部系统，解读覆盖表时请注意：

| 路由 | 覆盖方式与实际验证点 |
|---|---|
| `GET /cloud/video/:uuid/summary`、`GET /cloud/video/:uuid/similar`、`GET /cloud/search/semantic`、`GET /internal/cloud/summary`、`GET /internal/cloud/similar` | [router_ai_test.go](router_ai_test.go) + [semantic_test.go](semantic_test.go)：真实 router/handler/service，但 Summary 存储/Search 客户端/文件目录是 in-memory fake；验证响应形状、参数校验、聚合逻辑与 503，**不验证真实 Mongo/app-ts** |
| `GET /internal/cloud/document-text` | [document_text_test.go](document_text_test.go)：真实 handler + 假 reader，验证 200 身份/全文、title/hash 回退、404/503/413 |
| `GET /internal/cloud/kg/documents`、`GET /internal/cloud/kg/document` | [kg_documents_test.go](kg_documents_test.go)：分页游标、正文截断、缺失/错误 |
| `POST /cloud/video/:uuid/process`、`.../reprocess` | [happy_files_test.go](happy_files_test.go)：验证 200→`cloud_vector_tasks` 出队任务（pending_low 等）、409 重复/已完成、429 冷却；**不运行 ingestion worker、不调用 app-ts** |
| `GET /cloud/video/:uuid/preview` | [happy_files_test.go](happy_files_test.go)：真实 MinIO-on-fakeS3 的按需抽取与分页（含 rune 截断）；**不覆盖 Mongo 已解析文档的主路径**（该分支由 fake store 在其它测试覆盖） |
| `GET /cloud/video/:uuid/hls`、`POST .../hls/retry` | [happy_hls_test.go](happy_hls_test.go)：真实 ffmpeg/ffprobe + 真实 HLSService worker；**不经过 OpenResty/hls_token.lua，不实际 HTTP 拉取播放列表/分片**（只断言 S3 对象、Redis token 与 cookie） |
| `GET /internal/cloud/admin-review/.../preview` | [happy_shares_test.go](happy_shares_test.go)：真实 app-cloud 侧 token 校验 + 文本抽取/内联 URL，**不包含 app-admin 审计写入** |

## 6. 已修复缺陷的回归测试

| 缺陷 | 修复 | 回归测试 |
|---|---|---|
| `PATCH /cloud/video/{uuid}` 的 `tags` 直接把 `[]string` 交给 GORM，MySQL 生成 `tags=(?,?)` 行值赋值而报错；空数组也不能清空 | `model.StringList(req.Tags)`（`driver.Valuer` 输出 JSON 数组），空数组落 `[]`；同时只把 `gorm.ErrRecordNotFound` 映射 404，其余存储错误 500；空 `{}` PATCH 不存在的文件 404 | `TestUpdateVideoTagsPersists`、`TestUpdateVideoDBErrorIsNot404`（[happy_files_test.go](happy_files_test.go)） |
| `WorkspaceRepo.ExpandAndRecalc` 忽略 `include_subfolders=false`，绑"仅本文件夹"仍递归子目录 | 仅对 `IncludeSubfolders=true` 的 folder binding 追加递归后代，并去重 folder IDs；`false` 只含该层直接文件 | `TestWorkspaceIncludeSubfoldersSemantics`（[happy_workspace_scope_test.go](happy_workspace_scope_test.go)：false→1 文件/2 chunks；混合 true→3 文件/9 chunks；移除 false binding→2 文件/7 chunks；新 workspace 的 false 不受别处递归影响） |
| `cloud_shares.extraction_code` 为 `varchar(64)`：无加密 key 时的 PBKDF2 `p1:` 回退串固定 69 字符（16 字符最大码的 `enc:v1:` 也达 66 字符）→ MySQL `Error 1406 Data too long`，带提取码创建分享 500（bench `journey` 2026-12-21 发现） | DDL 加宽为 `varchar(255)`；启动 `ensureShareExtractionCodeWidth` 探测 `information_schema` 宽度，窄于 255 才幂等 `ALTER TABLE ... MODIFY`（不碰其它列/索引）；SQLite 不校验列宽，所以此前 Go 套件漏过 | `internal/service/share_code_test.go`：`TestExtractionCodeStoredLengthsFitWidenedColumn`（64/69/66 精确长度）、`TestEncryptedExtractionCodeMaxLengthFitsWidenedColumn`、`TestStoreExtractionCodeFallbackUsesPBKDF2WhenKeyUnavailable`；`internal/infra/db/guard_test.go`：`TestShareAlterWhitelistPinned`/`Shape`、`TestShareExtractionCodeWidenDDLShape`、`TestFreshDDLWidensShareExtractionCode`、`TestNeedsExtractionCodeWiden`；可选真实 MySQL：`TestMigrateWidensLegacyExtractionCodeAgainstRealMySQL` |

旧的 `*KnownDefect` 测试已全部移除；当前套件没有任何 `t.Skip` 的 xfail 测试。自动 Skip 只有两类：HLS 测试对 ffmpeg/ffprobe 的 `LookPath` 检查，以及默认跳过、需 `APPCLOUD_TEST_MYSQL_DSN` 才运行的真实 MySQL 迁移守护（`internal/infra/db` 的 `TestMigrateIdempotentAgainstRealMySQL` 与 `TestMigrateWidensLegacyExtractionCodeAgainstRealMySQL`）。

## 7. 已知局限与主要缺口（测试）

- **SQLite 不是 MySQL**：兼容层只转译白名单 SQL；MySQL 特有的行值赋值、**列宽/长度约束**、锁/隔离、排序规则、`ON DUPLICATE KEY` 边缘语义、索引行为不在测试内。`tags` 行值赋值与 `extraction_code varchar(64)` 截断两个缺陷都只在真实 MySQL 暴露（SQLite 不检查列宽）。现在由 `internal/infra/db/guard_test.go` 的 DDL/宽度 guard、`share_code_test.go` 的存储长度单测、以及可选真实 MySQL 迁移测试（`TestMigrateIdempotentAgainstRealMySQL`、`TestMigrateWidensLegacyExtractionCodeAgainstRealMySQL`，默认 Skip）共同守护；仍不能保证覆盖所有 MySQL 方言差异。
- **随机/并发/真实时钟**：SQLite 单连接、`FOR UPDATE` 被剥离；没有真正的并发竞态、锁等待、多副本 job lock/HLS lease 竞争测试。上传 deadline sweeper、trash sweeper、daily reconciler、孤儿自动删除、HLS janitor/retry promoter/GC、AI cleanup worker、vector worker pool 的**定时端到端**行为没有测试（只覆盖纯函数/helper）。
- **外部边界未覆盖**：APISIX forward-auth、OpenResty `auth_request` 上传鉴权与大小限制、`/cloud/s/` 直连、`/hls/` 的 `hls_token.lua` 校验/缓存、MinIO bucket policy 实际执行、预签名 URL 真正可访问性、限流/CORS 浏览器行为、TLS。
- **Mongo / app-ts / pgvector 不是真的**：summary/semantic/similar/document-text/KG 用 in-memory 端口；pipeline 的 ingest 用 stub；没有真实的 `POST /internal/rag/ingest` → 文档入库 → 检索回归。
- **HLS**：happy 测试为单码率（`ABR=false`），多码率 master playlist、自适应 ladder、`hls.eager` 上传即转码、MinIO 事件触发转码、旧版本 GC、播放 token 过期/撤销后的 Lua 行为未覆盖；ffmpeg 缺失时测试静默 Skip，所以"绿色"不等于该机器验证了 HLS。
- **bench 不在 `go test` 内**：性能/容量/饱和与真实 MinIO/HLS 播放验证由 `bench/` 单独负责（[../bench/README.md](../bench/README.md)），不要把单测绿当作性能结论。
- 测试 helper 直接 `seedFile` 绕过配额/上传校验，且 `newCloudEnv` 的默认配置为小配额/小文件（chunk 4B、max file 1MiB）；它不是生产默认配置。

## 8. 关键测试索引

- 路由清单/计数：[route_inventory_test.go](route_inventory_test.go)
- 全路由鉴权/契约：[route_contract_test.go](route_contract_test.go)
- HTTP harness 与 fake：[http_harness_test.go](http_harness_test.go)、[fake_s3_test.go](fake_s3_test.go)、[fixtures_test.go](fixtures_test.go)
- 上传/下载主链路：[happy_upload_test.go](happy_upload_test.go)、[happy_files_test.go](happy_files_test.go)
- 分享/审核：[happy_shares_test.go](happy_shares_test.go)、[attest_test.go](attest_test.go)
- HLS：[happy_hls_test.go](happy_hls_test.go)、[hls_lazy_test.go](hls_lazy_test.go)、[hls_queue_test.go](hls_queue_test.go)
- 工作区：[happy_workspaces_test.go](happy_workspaces_test.go)、[happy_workspace_scope_test.go](happy_workspace_scope_test.go)
- 内部 M2M：[happy_internal_test.go](happy_internal_test.go)、[happy_upload_test.go](happy_upload_test.go)（MinIO 事件）、[route_contract_test.go](route_contract_test.go)（reconcile/orphans/admin-review）
- 文档智能：[router_ai_test.go](router_ai_test.go)、[document_text_test.go](document_text_test.go)、[kg_documents_test.go](kg_documents_test.go)、[document_parse_test.go](document_parse_test.go)、[ocr_test.go](ocr_test.go)
- 服务级单测：`internal/config/config_test.go`、`internal/infra/db/guard_test.go`、`internal/pipeline/extract_test.go`、`internal/router/preview_extract_test.go`、`internal/router/folder_tree_test.go`、`internal/service/share_code_test.go`、`internal/repo/*_test.go`、`internal/joblock/joblock_test.go`、`internal/circuit/breaker_test.go`
