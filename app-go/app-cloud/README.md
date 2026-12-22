# app-cloud — 云盘服务（Go + Gin）

MindBase 的**云盘权威服务**：负责文件/文件夹元数据、分片直传与结算、存储配额账本、分享（提取码 + 设备证明 + 审核态）、"保存到我的云盘"引用（refs）、RAG 工作区、回收站与批量操作、文档解析与向量化任务状态、HLS 异步打包与播放凭证、以及给 app-ts / app-user / app-admin 使用的内部 M2M 接口。

> 一句话边界：**云盘数据与对象归 app-cloud；切块/embedding/向量库/语义检索归 app-ts；会员与支付归 app-pay；会话认证归 app-user/网关；管理台审核归 app-admin。** app-cloud 不直接读写向量库（PostgreSQL/pgvector），不验证用户 session。

- 测试指南：[tests/README.md](tests/README.md)（harness、74 路由清单/契约、覆盖边界）
- 基准/压测：[bench/README.md](bench/README.md)（JMeter 5.6.3；load / stress / concurrency / media / journey）
- 部署：[docs/kubernetes/components/app-cloud.md](../../docs/kubernetes/components/app-cloud.md) · [docs/deploy/README.md](../../docs/deploy/README.md)
- 架构与配置：[docs/architecture/architecture.md](../../docs/architecture/architecture.md) · [docs/architecture/configuration.md](../../docs/architecture/configuration.md) · [docs/architecture/openresty-edge.md](../../docs/architecture/openresty-edge.md)

**目录**：[1. 职责与边界](#1-职责与调用边界) · [2. 架构](#2-架构) · [3. 配置](#3-配置) · [4. 本地运行](#4-本地运行) · [5. API 参考](#5-api-参考全部-74-条路由) · [6. 关键流程](#6-关键流程) · [7. 测试与覆盖摘要](#7-测试与覆盖摘要) · [8. 基准测试](#8-基准测试bench) · [9. 安全与运维](#9-安全与运维注意事项) · [10. 已知限制](#10-已知限制与未验证项) · [11. 相关文档](#11-相关文档)

---

## 1. 职责与调用边界

### 1.1 负责 / 不负责

| 能力 | app-cloud | 协作方 |
|---|---|---|
| 云盘元数据（文件、文件夹、回收站、分享、引用、配额、工作区） | ✅ 权威，落在共享 MySQL `mind_base` | app-ts 经内部 API 读取；不直读这些表 |
| 对象存储（上传/下载/预览/分享/头像） | ✅ 持有 MinIO 凭证并签发预签名 URL | 浏览器字节走 OpenResty `/minio-proxy`；HLS 播放走 `/hls/` |
| 分片上传、断点续传、结算（客户端 complete + MinIO webhook 双路径） | ✅ | Redis 存会话/配额预约/deadline；MinIO 存 multipart |
| 存储配额 | ✅ 账本 + 待结算预约（`cloud_quota` + Redis pending） | 档位来自 app-pay（`/internal/pay/membership/{uid}`）；容量目录来自 `/internal/pay/quota-catalog`，失败回退 YAML |
| 分享、提取码、设备 attestation、下载上限、审核状态 | ✅ | 封禁/解封/审核列由 app-admin 写；受控预览接口给 app-admin |
| "保存到我的云盘"（refs） | ✅ 只建引用账本，不复制对象、不占配额 | 复用分享解析与预签名策略 |
| RAG 工作区（绑定文件夹/文件、展开、计数） | ✅ | 供前端 workspaceApi / app-ts 检索作用域 |
| 文档解析、OCR、L1 摘要、解析正文 | ✅ 解析后写 Mongo `cloud_drive_documents` | 切块/embedding/向量写入由 app-ts `/internal/rag/ingest` 完成 |
| 语义检索 / 相似文件 | 只做鉴权、文件元数据聚合与转发 | app-ts `/internal/rag/search`；不直连 pgvector |
| HLS 打包（ffmpeg）、播放 token/cookie | ✅ 异步队列 + worker | 播放字节由 OpenResty → MinIO，app-cloud 不在媒体字节路径上 |
| 用户认证 / session / RBAC | ❌ | app-user `/internal/auth/verify` + APISIX forward-auth；边缘上传路径 `auth_request` |
| 会员/订单/支付 | ❌ | app-pay；app-cloud 仅按会员档位取配额 |
| AI 对话、agent、工具编排 | ❌ | app-ts |

### 1.2 依赖、调用方向与失败策略

| 依赖 | 方向 | 地址 / 凭证 | 不可用时的行为 |
|---|---|---|---|
| MySQL（共享 `mind_base`） | app-cloud → MySQL | `APPCLOUD__RDBMS__URL`；启动时 `db.Migrate()` | **启动失败**（必需的权威账本） |
| Redis | app-cloud → Redis | `REDIS__URL` 或 `APPCLOUD__REDIS__URL` | **启动失败**（上传会话无法工作） |
| MinIO（bucket `minio.bucket`，默认 `drive-videos`） | app-cloud → MinIO SDK；MinIO → app-cloud webhook | `MINIO__ACCESS_KEY/SECRET_KEY`、`MINIO__ENDPOINT` | **启动失败**（校验与 EnsureBucket 失败即退出） |
| Mongo（`mongo.database` + collection `cloud_drive_documents`） | app-cloud → Mongo | `MONGO__URI` | 可选：启动降级；preview/summary/KG/document-text 退化为空/503/404 |
| app-ts（AI 核心） | app-cloud → `{app_ts.base_url}/internal/rag/{ingest,delete,search}` | `apikey` = `APPCLOUD__APP_TS__API_KEY`（默认取 `APISIX_CONSUMER_KEY`） | 启动不阻塞；ingest 失败任务失败、delete 走 outbox 重试、search 503；未配置则 pipeline/search 关闭 |
| app-pay（会员/配额目录，经 APISIX key-auth） | app-cloud → `{quota.membership_base_url}/membership/{uid}`、`.../quota-catalog` | `apikey` = `APISIX_CONSUMER_KEY` | **fail-closed 到 free**（容量按 free 档；健康缓存短 TTL）；目录失败回退 YAML `quota.*` |
| app-user | app-user → app-cloud M2M：`/internal/cloud/folders`、`/internal/cloud/avatar` | `apikey` + `?uid=` | app-cloud 不反调 app-user；认证由网关完成 |
| app-ts（作为消费方） | app-ts → app-cloud M2M：summary/similar/document-text/KG、内部文件夹/文件（artifact/稿件） | 同上 | — |
| app-admin | app-admin → `GET /internal/cloud/admin-review/.../preview` | `Authorization: Bearer APPCLOUD__ADMIN_REVIEW__TOKEN` | token 空 → 503 fail-closed |
| MinIO bucket notification | MinIO → `POST /internal/cloud/minio/events` | `Authorization: Bearer MINIO__EVENT_TOKEN` | token 空 → 503；上传仍可由客户端 complete 结算 |
| 网关 / 边缘 | 浏览器 → OpenResty → APISIX → app-cloud；上传与会话、公开分享、HLS 有 OpenResty 直连例外 | — | app-cloud 只信任网关注入的 `X-Uid` |

> ⚠️ **不要把 8007 直接暴露到公网**：除公开分享与自有 token 的内部端点外，所有用户路由只读 `X-Uid` 请求头，由 APISIX forward-auth（或边缘 `auth_request`）注入。

### 1.3 边缘路径（与 app-cloud 的接口）

| 浏览器/JMeter 路径 | 走向 | 说明 |
|---|---|---|
| `/mindbase/api/v1/cloud/*`（普通云盘 API） | OpenResty → APISIX `cloud_user`（forward-auth 调 app-user，注入 X-Uid）→ app-cloud | 限流在边缘 |
| `/mindbase/api/v1/cloud/upload/*` | OpenResty **直连** app-cloud；先 `auth_request` 到 app-user | 上传会话元数据（init/presign/heartbeat/complete/resume）绕过 APISIX |
| 预签名 PUT/GET 分片（`/minio-proxy/{bucket}/{key}?...` 或配置的 public_endpoint） | 浏览器 → OpenResty → MinIO | 字节不经过 app-cloud |
| `/mindbase/api/v1/cloud/s/*` | OpenResty **直连** app-cloud（无 forward-auth） | 公开分享：token + 提取码 + attestation 自校验 |
| `/hls/{uid}/{uuid}/{version}/...` | 浏览器 → OpenResty `hls_token.lua` → MinIO | 校验 `hls_token` + `hls_ctx` cookie 与 Redis token，再代理/缓存 MinIO 对象；不经过 app-cloud |
| `/mindbase/api/v1/workspaces*` | APISIX `workspaces_user` → app-cloud | camelCase 契约 |
| `/metrics` | 集群内直连 app-cloud；OpenResty 不路由 | Prometheus 抓取 |
| `/internal/*`（外部 edge） | OpenResty 一律 404 | M2M 只能服务网内直连；`reconcile` 依赖部署层限制（见 §10） |

---

## 2. 架构

### 2.1 组件图

```text
                        浏览器 / 前端 / 移动端
                                  │
                       OpenResty (TLS, /minio-proxy, /hls, auth_request)
                        │                            │
                        ▼                            ├──► MinIO (drive-videos) ◄── HLS 分段/预签名对象
                 APISIX (forward-auth → app-user)    │            ▲
                        │  X-Uid / X-Roles           │            │ 预签名 PUT/GET
                        ▼                            │            │
   ┌──────────────── app-cloud :8007 (HTTP/HTTPS) ──┴────────────┘
   │  Gin: SecurityHeaders → CORS → 路由组鉴权 (RequireUID / apikey+uid / Bearer) → handler
   │  service 层 ──►  repo (GORM) ──►  MySQL mind_base（云盘表）
   │        │  ├──►  Redis（会话/配额预约/HLS 队列与 token/租约/deadline）
   │        │  ├──►  MinIO SDK（对象/预签名/HLS 资产/事件规则）
   │        │  └──►  Mongo cloud_drive_documents（可选；解析正文 + 摘要）
   │        ├──►  app-ts /internal/rag/{ingest,delete,search}   （AI 核心）
   │        └──►  APISIX key-auth → app-pay /internal/pay/{membership,quota-catalog}
   │
   │  background: HLS workers/janitor、upload deadline sweeper、trash sweeper、
   │              daily reconciler（含孤儿清扫）、vector worker pool、AI cleanup outbox
   │
   ├──◄ app-admin (admin-review preview, Bearer token)
   ├──◄ app-ts / app-user (M2M: summary/similar/document-text/kg/files/folders/avatar)
   └──◄ MinIO bucket notification (POST /internal/cloud/minio/events)
```

### 2.2 分层与目录

```text
app-go/app-cloud/
├── main.go                     # 组合根：config → MySQL migrate → MinIO → Redis → Mongo(可选)
│                               # → services/cache/workers → router.New → HTTP(S) 监听 + 优雅退出
├── default.yaml                # 内嵌默认配置（//go:embed）；APPCLOUD__ 环境变量覆盖
├── Dockerfile                  # Go 1.25 构建 → alpine 3.21（含 ffmpeg/tzdata/ca），USER 10001，EXPOSE 8007
├── go.mod / go.sum             # module app-cloud（Go 1.25）
├── internal/
│   ├── config/                 # YAML + 共享 env + APPCLOUD__ 覆盖；Validate；Attest key 解析
│   ├── router/                 # Gin 路由与 handler（参数校验/身份读取/错误码映射）
│   │   ├── router.go           # middleware 链、/health、/metrics、组装各域
│   │   ├── cloud.go            # 上传/文件夹/文件/预览/回收站
│   │   ├── cloud_ai.go         # summary/similar/semantic + M2M KG/document-text
│   │   ├── cloud_hls.go        # GET hls / retry，cookie 下发
│   │   ├── share.go            # 属主分享 + 公开 /cloud/s/* + reconcile + admin-review
│   │   ├── ref.go / batch.go / workspace.go / workspace_{files,folders}_ai.go
│   │   ├── orphan_admin.go / minio_events.go / avatar.go / preview_extract.go
│   ├── service/                # 业务编排
│   │   ├── upload.go / pending.go / quota.go        # 上传状态机、配额账本/预约
│   │   ├── share.go / attest.go / codecipher.go     # 分享、提取码、设备证明、加解密
│   │   ├── ref.go / batch.go / purge.go / folder.go / file_query.go / ai_cleanup.go
│   │   ├── hls*.go                                   # 队列、状态、probe/plan、ffmpeg 打包、播放 token、janitor
│   │   ├── semantic.go / summary.go / summarizer.go / workerpool.go
│   │   ├── reconcile.go                              # 对账/孤儿发现
│   │   └── cache_cost.go / util.go
│   ├── pipeline/               # 解析引擎：extract(PDF/OOXML/text/html/md) / ocr(视觉) / pdfimages / engine
│   ├── repo/                   # GORM 数据访问（file/folder/share/ref/vector_task/ai_cleanup/workspace）
│   ├── infra/
│   │   ├── db/                 # MySQL 初始化、owned tables DDL、幂等 ALTER、索引、配额回填
│   │   ├── minio/              # MinIO 客户端：分片、预签名、对象、HLS 公有前缀策略
│   │   ├── mongostore/         # cloud_drive_documents 读写（nil-safe）
│   │   └── cache/              # 进程内缓存接口/工厂/local（TTL + single-flight + 容量上限）
│   ├── clients/appts/          # app-ts /internal/rag/* HTTP 客户端（apikey、超时、错误分类）
│   ├── middleware/             # RequireUID / RequireInternalKey / RequireInternalUID /
│   │                           # RequireCapability / SecurityHeaders / CORS / Metrics
│   ├── model/                  # GORM 模型 + StringList(driver.Valuer)
│   ├── dto/                    # wire 结构（统一 {"detail": "..."} 错误形状）
│   ├── joblock/                # Redis 租约（trash-sweeper / daily-reconciler 单赢家）
│   ├── circuit/                # OCR 网关用极简熔断器
│   ├── logger/ / metrics/ / utils/
├── tests/                      # 黑盒 HTTP 测试套件（见 tests/README.md；package tests）
├── bench/                      # JMeter 压测 + 分析器 + seed（见 bench/README.md）
└── README.md                   # 本文件
```

分层约定：`router` 只做 HTTP 参数解析、身份读取、错误码/响应映射；业务编排在 `service`；数据访问在 `repo`/`infra`；跨域只走 HTTP M2M，不直读他域表。**现状偏差**：`workspace.go` 与 `batch.go` 的少量路径在 router 层直接组合 `repo`/轻量 service（历史遗留/轻量读写），新增功能仍应走 service 层。

### 2.3 数据归属

**MySQL `mind_base`（app-cloud 拥有的表；`db.Migrate()` 以 `CREATE TABLE IF NOT EXISTS` 建表，不用 GORM AutoMigrate）**

| 表 | 用途 |
|---|---|
| `cloud_files` | 文件元数据（`upload_uuid` 唯一、uid、folder_id、名称/MIME/size、bucket/object_key/etag、向量/asr 状态、tags、`deleted_at` 软删） |
| `cloud_folders` | 文件夹树（uid、parent_id、name、`video_count` 直接文件数、`deleted_at`）、排序 |
| `cloud_shares` | 分享（token、target_type file/folder、file_id/folder_id、提取码、过期、下载上限、计数、is_revoked、legal/content-review ack + policy version/ack 时间、moderation_status/reason/time/by） |
| `cloud_refs` | "保存到我的云盘"引用账本（指向源文件、目标目录、状态、share_id） |
| `cloud_quota` | 每 uid 的 `used_bytes`（含回收站；垃圾回收/彻底删除才减少） |
| `cloud_meta` | 对账游标/一次性标记（如 quota 回填） |
| `cloud_vector_tasks` | 向量化任务 outbox（status/priority/attempts/claim） |
| `cloud_ai_cleanup` | 向量清理 outbox（软删/替换后通知 app-ts 删除） |
| `cloud_derived_usage` | HLS 等派生对象占用（计入配额） |
| `workspaces` / `workspace_bindings` | RAG 工作区与绑定（folder/file、include_subfolders） |

`internal/infra/db/guard_test.go` 用测试钉死 DDL 只触碰这些 owned 表、只做幂等 ALTER/索引新增。`users` 仅作为 FK 被引用（不读用户资料）。

**Mongo（可选；`mongo.database`，默认 `mind_base`）**：`cloud_drive_documents` —— 每个文件的解析正文、content hash、size_chars、标题与 L1 摘要。Mongo 不可用时 preview 按需抽取、summary 报 unavailable、KG/document-text 降级。

**MinIO（bucket `drive-videos`，兼容 Python 时代键布局）**

- 源对象：`{uid}/{upload_uuid}/file{ext}`（与旧后端同形，零迁移）。
- HLS：`{hls.prefix}/{uid}/{upload_uuid}/{version}/`（version = `v` + 12 hex；含 `index.m3u8` 或 `master.m3u8`、`seg-*.ts`、可选 `cover.jpg`）。
- 头像：`avatars/{uid}/{7位随机}.{png|jpg|webp}`。
- 桶通知：启动时尝试安装 `s3:ObjectCreated:CompleteMultipartUpload` → `https://app-cloud:8007/internal/cloud/minio/events`（ARN `minio.webhook_arn`；失败只告警）。
- HLS 前缀的匿名读 bucket policy 限制在 `hls.allowed_source_cidrs`（默认私网 + 回环），由边缘校验 token 后代理。

**Redis key 空间（`mind-base:cloud:*` 与 `cloud:hls:*`）**

| Key | 内容 / TTL |
|---|---|
| `mind-base:cloud:upload:{upload_uuid}` | 上传会话元数据（TTL `upload.upload_meta_ttl`，heartbeat/resume 续期） |
| `mind-base:cloud:heartbeat:{session_uuid}` | 心跳（TTL `upload.heartbeat_ttl`）；值为 {upload_uuid,uid} |
| `mind-base:cloud:upload:mpu:{upload_uuid}` | 未完成 multipart 记录（7 天；供 sweeper abort） |
| `mind-base:cloud:upload:deadline:{0..63}` / `...:processing:{shard}` | 分片 ZSET deadline 队列 / visibility 占位 |
| `mind-base:cloud:pending:{uid}` | Hash：进行中上传的配额预约（file_size + init_at，按 session 窗口剪枝） |
| `cloud:hls:queue` / `processing` | HLS 就绪队列 / 处理中列表（BLMOVE） |
| `cloud:hls:retry`（ZSET）、`job:{uuid}`、`lease:{uuid}`、`attempts:{uuid}` | 重试退避、去重标记（24h）、单机租约、尝试次数 |
| `cloud:hls:status:{uuid}` | HLS 状态（**持久**，无 TTL；purge/replace 显式删） |
| `cloud:hls:token:{token}`、`tokset:{uuid}`、`gone:{uuid}`、`gc` | 播放 token、撤销集合、purge 墓碑（24h）、旧版本 GC 队列 |
| `mind-base:cloud:lock:{job}` | trash-sweeper / daily-reconciler 的 Redis 租约 |

### 2.4 后台任务

| 任务 | 触发/周期 | 行为 |
|---|---|---|
| 上传 deadline sweeper | 常驻；`upload.sweep_interval_seconds`（默认 5s），批量 `sweep_batch:200`，visibility 60s，recent-guard 300s | 64 分片 ZSET 领取到期上传 → 与 DB/MinIO 对账：已结算跳过；未完成但对象已落地且大小吻合可结算；否则删除/保留并 abort multipart；清理 A 类孤儿 |
| HLS workers | `hls.workers`（默认 5）常驻 | BLMOVE 取任务 → 租约 → ffprobe 计划 → ffmpeg 打包 → 上传新版本 → 原子发布状态；瞬时失败退避重试 |
| HLS retry promoter / janitor | 5s / 30s | 到期重试回队；回收死掉的 processing 任务（租约过期）；GC 旧版本（token TTL + 10min 后）；重算 derived usage |
| Trash sweeper | 每小时（`trash.sweep_interval_seconds:3600`），`joblock` 单赢家 | 物理清扫 `deleted_at + purge_after_days`（默认 30 天）之前的回收站文件（每批 500） |
| Daily reconciler | 启动补跑一次 + 每 24h | 最近 7 天活跃用户轮转对账（只报告）；孤儿扫描（`grace_hours:48`，最多 5000），`orphan.auto_delete` 为 true 时删除，否则只报告 |
| Vector worker pool | 常驻；`pipeline.workers`（默认 4）→ `max_workers`（16）自适应，`autoscale` | 从 `cloud_vector_tasks` 以 `FOR UPDATE SKIP LOCKED` 认领任务；按 `max_per_uid` / `max_queue_depth` 准入；失败重试/标失败 |
| AI cleanup outbox | 常驻 | 消费 `cloud_ai_cleanup`，调 app-ts `/internal/rag/delete`；失败重试，避免 app-ts 短暂不可用导致向量残留 |
| View 计数 flush | 每秒 / 满 256 条 | 聚合分享 `view_count` 增量，降低每请求 UPDATE |

---

## 3. 配置

### 3.1 加载顺序与规则

1. 二进制内嵌的 `default.yaml`（`//go:embed`）。
2. 进程环境变量：共享密钥变量（`REDIS__URL` / `MONGO__URI` / `MINIO__*` / `APISIX_CONSUMER_KEY` / `AI_GATEWAY__*`）先应用，再由 `APPCLOUD__` 前缀覆盖（最高优先级）。
3. 本地运行时会 best-effort 加载 `.env`：从 `app-go/app-cloud` 启动时依次找 `../../.env`、`../.env`（真实环境变量优先）；容器内由 compose `env_file` 注入。
4. 代码内默认/夹取：若干数值为 0 时回退（见 `config.Load` / `normalize*`）。
5. `config.Validate` 在启动前 fail-fast：`rdbms.url` 必填；`minio.enabled` 必须为 true 且 access/secret key 非空；chunk/max file 必须为正；attest secret 形状合法（64 hex 或 ≥32 字节原始串）；TLS 开启时 cert+key 必填；OCR 开启且配了 model 时各 limit 必须为正。

> **并非所有 YAML 字段都有环境变量覆盖**：`applyEnvOverrides` 只识别下表"环境变量"列写出的键。未列出的（如 `upload.chunk_size`、`upload.max_file_size`、`upload.heartbeat_ttl`、`upload.upload_meta_ttl`、`trash.*`、`hls.*`、`cors.*`、`ws_bridge.*`、`pipeline.max_doc_size`）要通过编辑/挂载 `default.yaml` 修改并重启。

### 3.2 核心配置（默认值来自随附 `default.yaml`）

| YAML 键 | 环境变量 | 默认 | 说明 |
|---|---|---|---|
| `server.host` / `server.port` | `APPCLOUD__SERVER__PORT`（仅 port） | `0.0.0.0` / `8007` | HTTP(S) 监听 |
| `server.tls.enabled` / `.cert` / `.key` | `APPCLOUD__SERVER__TLS__ENABLED` / `__CERT` / `__KEY` | false / `/app/certs/server.crt` / `...key` | compose 开启为 HTTPS（TLS 1.2+，证书只读挂载）；本地默认 HTTP |
| `timezone` | — | `Asia/Shanghai` | 业务时区；非法回退 UTC 并告警 |
| `rdbms.url` | `APPCLOUD__RDBMS__URL` | ""（必填） | 接受 SQLAlchemy 风格 DSN（`mysql+aiomysql://`） |
| `rdbms.max_open_conns` / `max_idle_conns` / `conn_max_lifetime` | — | 30 / 15 / 1800s | GORM 连接池 |
| `redis.url` | `REDIS__URL`（共享）或 `APPCLOUD__REDIS__URL` | ""（必填） | `redis://...`；启动时 Ping 失败拒绝启动 |
| `mongo.uri` / `mongo.database` | `MONGO__URI`（共享） / — | "" / `mind_base` | 可选；启动失败只告警 |
| `minio.endpoint` / `.secure` | `MINIO__ENDPOINT`、`MINIO__SECURE` 或 `APPCLOUD__MINIO__*` | `https://minio:9000` / true | SDK 地址与 TLS |
| `minio.region` / `.bucket` | — | `us-east-1` / `drive-videos` | 桶名与旧后端一致 |
| `minio.presign_expire` | — | 3600s | raw/下载预签名寿命；分享 access 取 `min(900, 此值)` |
| `minio.access_key` / `.secret_key` | `MINIO__ACCESS_KEY` / `MINIO__SECRET_KEY`（共享） | "" | 密钥只走 env |
| `minio.public_endpoint` / `.public_host` | `MINIO__PUBLIC_ENDPOINT`、`MINIO__PUBLIC_HOST` 或 `APPCLOUD__MINIO__*` | "" | 浏览器可达 MinIO 基址；解析顺序 `public_endpoint` → `{scheme}://{public_host}/minio-proxy` → 同源相对 `/minio-proxy`（compose 设 `https://localhost/mindbase/api/v1/media`；`default.yaml` 注释里的 `http://localhost/minio-proxy` 已过时） |
| `minio.event_token` | **`MINIO__EVENT_TOKEN`**（仅此共享名） | "" | MinIO webhook / orphan admin 的 Bearer token；空 = 相关端点 fail-closed 503 |
| `minio.webhook_arn` | **`MINIO__WEBHOOK_ARN`**（仅此共享名） | `arn:minio:sqs::clouddrive:webhook` | 启动时安装桶通知规则；空则跳过安装 |
| `attest.secret` | `APPCLOUD__ATTEST__SECRET` | ""（启动随机 key） | 分享 challenge/ticket HMAC 密钥；**多副本必须同值**；64 hex 或 ≥32 字节；否则单副本且重启失效 |
| `admin_review.token` | `APPCLOUD__ADMIN_REVIEW__TOKEN` | "" | app-admin 受控预览 Bearer；空 = 503 |
| `internal.api_key` | `APPCLOUD__INTERNAL__API_KEY` | "" | 14 条 M2M 端点的 `apikey`（也接受 `Authorization: Bearer`）；空 = 503 fail-closed；`reconcile` 不受此保护 |
| `joblock.lease_ttl_seconds` | `APPCLOUD__JOBLOCK__LEASE_TTL_SECS` | 900 | 后台任务租约 TTL（须大于 10 分钟 job context） |
| `orphan.auto_delete` / `.grace_hours` | `APPCLOUD__ORPHAN__AUTO_DELETE` / `__GRACE_HOURS` | **true** / 48 | 每日孤儿清扫是否自动删；**随附默认 true**，要"仅报告"请显式设 false |
| `folder.cache_ttl` / `.cache_max_entries` | `APPCLOUD__FOLDER__CACHE_TTL` / `__CACHE_MAX_ENTRIES` | 15s / 50000 | 文件夹树 L1 缓存（写路径失效） |
| `cors.allow_origins` | — | `http://localhost:3000` | 精确 origin 白名单；预检本地 204 |
| `log.level` / `.format` / `.output` / `.file.*` | `APPCLOUD__LOG__LEVEL` / `__OUTPUT` / `__FORMAT` / `__FILE__PATH` | info / json / stdout / `/app/logs/app-cloud.log` | compose `OUTPUT=both`；文件轮转（lumberjack） |

> 注：`default.yaml` 与 `config.go` 的字段注释里把 event token / webhook ARN 的环境变量写成了 `APPCLOUD__MINIO__EVENT_TOKEN` / `__WEBHOOK_ARN`，但 `applyEnvOverrides` **实际只读取不带前缀的 `MINIO__EVENT_TOKEN` / `MINIO__WEBHOOK_ARN`**（compose 也正是传 `MINIO__EVENT_TOKEN`）。配置环境变量时以代码为准。

### 3.3 上传 / 配额 / Pipeline

| YAML 键 | 环境变量 | 默认 | 说明 |
|---|---|---|---|
| `upload.chunk_size` / `max_file_size` | —（仅 YAML） | 10 MiB / 5 GiB | 分片大小与单文件上限（客户端依赖 10MB 分片） |
| `upload.heartbeat_ttl` / `upload_meta_ttl` | —（仅 YAML） | 300s / 3600s | 心跳 TTL / 上传会话窗口（自上次心跳起算） |
| `upload.max_concurrent_per_user` | `APPCLOUD__UPLOAD__MAX_CONCURRENT_PER_USER` | 5 | 每 uid 在途上传上限；0 关闭；超限 429 |
| `upload.sweep_interval_seconds` / `sweep_batch` / `sweep_visibility_seconds` / `sweep_recent_guard_seconds` | `APPCLOUD__UPLOAD__SWEEP_*` | 5 / 200 / 60 / 300 | deadline sweeper 参数 |
| `quota.free` / `vip` / `svip` / `promax` | `APPCLOUD__QUOTA__FREE` / `__VIP` / `__SVIP` / `__PROMAX` | 10 GiB / 100 GiB / 1 TiB / 2 TiB | 容量 bootstrap 回退（优先 app-pay `quota-catalog`） |
| `quota.membership_base_url` | `APPCLOUD__QUOTA__MEMBERSHIP_BASE_URL` | `https://apisix:9443/internal/pay` | 经 APISIX 的 app-pay internal 基址（compose 为 TLS；K8s 为 HTTP） |
| `quota.membership_api_key` | `APISIX_CONSUMER_KEY`（共享） | "" | app-pay key-auth 的 `apikey` |
| `quota.membership_cache_ttl` | — | 60s | 会员档位缓存 TTL（±15% 抖动、失败短缓存 10s、容量上限 10 万） |
| `app_ts.base_url` / `.api_key` / `.timeout_ms` / `.ingest_timeout_ms` | `APPCLOUD__APP_TS__BASE_URL` / `__API_KEY` / `__TIMEOUT_MS` / `__INGEST_TIMEOUT_MS` | `https://app-ts:8000` / 取 `APISIX_CONSUMER_KEY` / 15000 / 120000 | AI 核心连接；key 空则 pipeline/search 关闭 |
| `pipeline.enabled` | `APPCLOUD__PIPELINE__ENABLED` | true | 关闭则 `/process`、`/reprocess` 503，上传标 `not_supported` |
| `pipeline.max_doc_size` | —（仅 YAML） | 50 MiB | 单文档源对象大小上限（超限标记过大；解析正文另有 8MiB 上限） |
| `pipeline.workers` / `max_workers` / `autoscale` | `APPCLOUD__PIPELINE__WORKERS` / `__MAX_WORKERS` / `__AUTOSCALE` | 4 / 16 / true | worker 池（0/负数取默认 4，上限 32） |
| `pipeline.admission.max_per_uid` / `max_queue_depth` | `APPCLOUD__PIPELINE__ADMISSION__MAX_PER_UID` / `__MAX_QUEUE_DEPTH` | 3 / 50000 | 触发准入；0 关闭 |
| `pipeline.embedding.base_url` / `.api_key` | `AI_GATEWAY__BASE_URL` / `AI_GATEWAY__API_KEY`（共享） | `http://higress:8080/v1` / "" | L1 摘要 + OCR 使用同一个 OpenAI 兼容网关连接 |
| `pipeline.summary.*` | `APPCLOUD__PIPELINE__SUMMARY__ENABLED` / `__MODEL` / `__MAX_INPUT_CHARS` | true / `z-ai/glm-5.3-flash` / 60000 | L1 摘要（best-effort；空 model 跳过；max_output_tokens 无 env 覆盖） |
| `pipeline.ocr.*` | `APPCLOUD__PIPELINE__OCR__ENABLED` / `__MODEL` / `__MAX_IMAGE_BYTES` / `__MAX_PDF_PAGES` / `__MAX_IMAGES` / `__TIMEOUT_SECONDS` | true / `z-ai/glm-5.3-flash` / 10 MiB / 20 / 40 / 90 | 视觉 OCR；走同一 AI 网关 |
| `ws_bridge.enabled` / `channel` | — | true / `cloud:status` | 状态变化发布到 Redis Pub/Sub（旧的 WS 桥） |
| `trash.purge_after_days` / `sweep_interval_seconds` | — | 30 / 3600 | 回收站保留与清扫周期 |

### 3.4 HLS（**整块仅 YAML，无 `APPCLOUD__HLS__*` 覆盖**）

| 键 | 默认 | 说明 |
|---|---|---|
| `hls.enabled` | true | 需 Redis + MinIO + DB 才真正生效 |
| `hls.ffmpeg` / `.probe` | `ffmpeg` / `ffprobe` | 二进制名或路径；probe 缺失时退化为 copy-first 计划 |
| `hls.segment_seconds` / `workers` / `timeout_seconds` | 10 / 5 / 1800 | 分片长度 / 每副本并发 / 单任务预算（租约 = timeout + 6min） |
| `hls.token_ttl_seconds` | 3600 | 播放 token 与 cookie 寿命、旧版本 GC 等待基准 |
| `hls.prefix` | `hls` | MinIO 前缀与公开策略范围 |
| `hls.max_attempts` | 3 | 瞬时失败重试次数（退避 30s 起、翻倍、封顶 10min） |
| `hls.lazy_enqueue` | true | GET `/hls` 遇到无状态视频时懒入队（SETNX 去重） |
| `hls.eager` | false | 上传/ webhook 结算后立即转码（默认关闭，首次观看才转） |
| `hls.abr` / `hls.rendition_heights` | true / [360,720,1080] | 多码率；不超过源高度，包含源高度档；只出 1 档则单码率 |
| `hls.thumbnails` | true | 生成 `cover.jpg` 等封面/缩略图 |
| `hls.allowed_source_cidrs` | 私网 + 127.0.0.1/32 | HLS 前缀匿名读 bucket policy 的来源限制 |

### 3.5 密钥清单

| 密钥 | 用途 | 备注 |
|---|---|---|
| `RDBMS__URL` / `REDIS__URL` / `MONGO__URI` | 连接串（含密码） | 只进 env / .env；compose 注入 |
| `MINIO__ACCESS_KEY` / `MINIO__SECRET_KEY` | MinIO 凭证 | 不落 YAML |
| `APISIX_CONSUMER_KEY` | app-pay 与 app-ts 的共享 M2M key | 可被 `APPCLOUD__APP_TS__API_KEY` 覆盖 app-ts 部分 |
| `AI_GATEWAY__API_KEY` | Higress 网关 key | L1 摘要 + OCR |
| `APPCLOUD__ATTEST__SECRET`（compose: `APP_CLOUD_ATTEST_SECRET`） | 分享 challenge/ticket HMAC | 多副本必须同值；建议 `openssl rand -hex 32` |
| `APPCLOUD__ADMIN_REVIEW__TOKEN`（compose: `APP_CLOUD_ADMIN_REVIEW_TOKEN`） | app-admin 受控预览 | 独立随机 token |
| `APPCLOUD__INTERNAL__API_KEY`（compose 取 `APISIX_CONSUMER_KEY`） | 14 条 M2M 端点 | 空 = fail-closed |
| `MINIO__EVENT_TOKEN`（compose: `MINIO_EVENT_TOKEN`） | MinIO webhook + orphan admin | 空 = fail-closed；建议随机值 |
| `SECURITY__API_KEY_ENCRYPTION_KEY` 或 `..._FILE` | 提取码 AES-256-GCM 静态加密 | base64(32 字节)；与 app-user 共用部署级密钥；**未配置时新码退化为 PBKDF2 哈希、属主不可回显明文**（仅可校验/重设） |

---

## 4. 本地运行

### 4.1 直接运行（Go）

入口是**模块根 `main.go`**（没有 `cmd/` 子目录）。仓库根没有 `go.work`，所以必须进入模块目录运行；从仓库根 `go run ./app-go/app-cloud` 不可用。

```bash
cd app-go/app-cloud
go run .                              # 入口即模块根
# 或构建后运行：
go build -trimpath -o app-cloud . && ./app-cloud
```

最低本地依赖：MySQL（库 `mind_base`，启动时自动 `Migrate` 建表/补列/索引）、Redis、MinIO（启动时 EnsureBucket；可用 Docker 起）。Mongo 可选（不配则文档智能降级）；app-ts/app-pay 可选（不配则语义检索/摘要 503、会员 fail-closed 到 free）。HLS 还需 PATH 上有 `ffmpeg`/`ffprobe`（或者改 `hls.ffmpeg`/`hls.probe`）。

最小环境变量示例（`.env` 放仓库根会自动被加载，或直接 export）：

```bash
APPCLOUD__RDBMS__URL='mysql+aiomysql://root:pass@127.0.0.1:3306/mind_base'
REDIS__URL='redis://127.0.0.1:6379/0'
MINIO__ENDPOINT='http://127.0.0.1:9000'
MINIO__SECURE=false
MINIO__ACCESS_KEY='minioadmin'
MINIO__SECRET_KEY='minioadmin'
# 可选（按需）：
# APPCLOUD__ATTEST__SECRET=$(openssl rand -hex 32)   # 多副本/重启保留 ticket 必须
# APPCLOUD__INTERNAL__API_KEY=...                    # M2M 端点
# APPCLOUD__ADMIN_REVIEW__TOKEN=...                  # app-admin 受控预览
# MINIO__EVENT_TOKEN=...                             # MinIO webhook 结算
# APISIX_CONSUMER_KEY=...                            # app-pay / app-ts
# APPCLOUD__QUOTA__MEMBERSHIP_BASE_URL=http://127.0.0.1:9080/internal/pay
# APPCLOUD__APP_TS__BASE_URL=http://127.0.0.1:8000
# MONGO__URI=mongodb://...
```

启动后验证：

```bash
curl -s http://127.0.0.1:8007/health          # {"status":"ok","service":"app-cloud"}
curl -s http://127.0.0.1:8007/metrics | head
```

> 直连 8007 时用户态请求需要自设 `X-Uid`（仅本地/测试）；生产必须经 APISIX 注入。`/health` 只是存活探针，**不检查 MySQL/Redis/MinIO**。

### 4.2 Docker Compose（推荐）

`app-cloud` 在 [compose/apps.yml](../../compose/apps.yml) 中定义（profile：默认 / `cloud` / `full`），依赖 MySQL/MinIO/Redis healthy；容器内 **HTTPS 8007**，宿主仅回环映射 `127.0.0.1:8007-8009:8007`（多实例 `--scale`）。镜像 `atoncooper/mind-base-app-cloud:latest` 为 `pull_policy: never`，需先本地构建：

```bash
docker compose build app-cloud
docker compose up -d app-cloud
docker compose ps app-cloud
curl -k https://127.0.0.1:8007/health
```

compose 注入的要点：`APPCLOUD__SERVER__TLS__ENABLED=true` + `/app/certs` 只读挂载；`APPCLOUD__INTERNAL__API_KEY` / `APPCLOUD__APP_TS__API_KEY` 取 `APISIX_CONSUMER_KEY`；`MINIO__PUBLIC_ENDPOINT=https://localhost/mindbase/api/v1/media`；`SECURITY__API_KEY_ENCRYPTION_KEY_FILE=/run/secrets/api_key_encryption_key`；`APPCLOUD__LOG__OUTPUT=both`；`APPCLOUD__ATTEST__SECRET`、`APPCLOUD__ADMIN_REVIEW__TOKEN`、`MINIO__EVENT_TOKEN` 为空时相关功能 fail-closed（不阻止启动）。

K8s：2 副本 Deployment + PDB + HPA（2–6，CPU 60%），ClusterIP 8007，探针为 `/health`；详见 [docs/kubernetes/components/app-cloud.md](../../docs/kubernetes/components/app-cloud.md)。多副本前提：所有副本共享 Redis/MySQL/MinIO/Mongo；`ATTEST__SECRET`（与加密 key）同值；HLS 用 Redis 租约/队列、上传用 sharded deadline、后台任务用 joblock，天然允许多副本。

### 4.3 运行测试

```bash
cd app-go/app-cloud
go test ./... -count=1        # 218 个 Test*；无需外部服务；HLS 测试需 ffmpeg/ffprobe（缺失自动 Skip）
go vet ./...
```

详见 [tests/README.md](tests/README.md)。

---

## 5. API 参考（全部 74 条路由）

### 5.1 约定

- **错误统一为 `{"detail": "..."}`**；成功为 2xx + JSON（个别为二进制流）。常见状态：400 参数/业务非法、401 未认证、403 禁止/提取码错、404 不存在（或防枚举统一 404）、409 状态冲突、413 超配额/过大、422 请求体校验失败、429 并发/冷却/准入、503 capability 未装配或依赖不可用（fail-closed）。
- **鉴权来源**：
  - `X-Uid` — 仅由 APISIX forward-auth 或边缘 `auth_request` 注入；app-cloud `RequireUID` 校验为正整数，否则 401。缺失/非法（"垃圾"/0/负数/小数）统一 401。
  - `apikey`（或 `Authorization: Bearer`）— 14 条 `/internal/cloud/*` M2M 端点；`internal.api_key` 空 → 503；错 key → 401；随后必须带合法 `?uid=`，否则 422。
  - 专用 Bearer — MinIO webhook / orphan admin（`MINIO__EVENT_TOKEN`）、admin-review（`APPCLOUD__ADMIN_REVIEW__TOKEN`）。
  - 公开 — `/cloud/s/*` 无 X-Uid；由 token + 提取码 + attestation 保护。
  - `GET /health`、`GET /metrics`、`GET /internal/cloud/reconcile` 无鉴权（靠部署边界）。
- **能力门控 `RequireCapability`**：依赖未装配时 503（`处理管线未启用` / `摘要服务暂不可用` / `语义检索暂不可用`）；HLS 未装配时由 handler 返回 200 `{"ready":false,"status":"disabled"}`。
- **大小写**：`/cloud/*` 文件/文件夹/回收站为 snake_case（部分遗留 camelCase 字段）；上传、workspace、公开分享、refs 为 camelCase；错误恒为 `detail`。以各 DTO 为准。
- **测试列**：`contract`=[route_contract_test.go](tests/route_contract_test.go)；`upload/folders/files/trash/shares/refs/ws/internal/hls` 分别对应 `tests/happy_*_test.go`；`ai`=[router_ai_test.go](tests/router_ai_test.go)；`doc`=[document_text_test.go](tests/document_text_test.go)；`kg`=[kg_documents_test.go](tests/kg_documents_test.go)。**74/74 均有 2xx happy 断言**（边界见 [tests/README.md](tests/README.md) §5）。

### 5.2 探针 / 运维 / 审核 / 事件（7）

| 方法 & 路径 | 鉴权 / 门控 | 说明 | 测试 |
|---|---|---|---|
| `GET /health` | 无 | 存活探针：`200 {"status":"ok","service":"app-cloud"}`；不探测依赖 | contract |
| `GET /metrics` | 无（仅集群内） | Prometheus 文本：`appcloud_*` + Go/进程指标 | contract |
| `GET /internal/cloud/reconcile` | 无（仅回环/内网部署）；`?uid=` 必填 | 单用户 DB 账本 vs MinIO 前缀对账：`db_active_bytes/count`、`db_trash_bytes`、`minio_bytes/count`、`orphan_objects/sample`、`missing_objects`、`drift_bytes`；不删除对象，但会按 `active + trash + derived` 自愈 `cloud_quota` 计数器并重算 `cloud_derived_usage` | contract |
| `GET /internal/cloud/admin-review/shares/:share_id/files/:file_id/preview` | Bearer `APPCLOUD__ADMIN_REVIEW__TOKEN`；未配置 503 | app-admin 受控预览：在分享作用域内（文件分享目标 / 文件夹分享存活成员；含 revoked/banned/expired）；文本类服务端抽取（≤120k 字符，`truncated`）或媒体/PDF 短时内联 URL | shares |
| `POST /internal/cloud/minio/events` | Bearer `MINIO__EVENT_TOKEN`；未配置 503 | MinIO 桶通知 webhook：只处理 CompleteMultipartUpload；解析 `{uid}/{uuid}/...` 键，幂等结算（大小/类型校验同 complete）；返回 `{processed}`；瞬时失败 500 供 MinIO 重试；非 multipart 记录忽略 | upload, contract |
| `GET /internal/cloud/orphans` | 同上 Bearer token；无 reconciler 503 | 孤儿对象只读报告：`?older_hours`（默认 grace，允许 0）、`?limit`（1-1000，默认 200）、`?max_scan`（100-500000，默认 50000）；返回 orphans/count/older_hours/auto_delete/grace_hours/generated_at；90s 超时 | contract |
| `POST /internal/cloud/orphans/delete` | 同上 Bearer token | 显式删除：body `{keys:[],dry_run?}`（默认 **dry_run=true**，≤1000 keys）；逐 key 重新核验 key 形状 + 无 DB 行 + 对象存在（非孤儿不删）；返回 {dry_run,deleted,results}；审计日志 | contract |

### 5.3 公开分享（3）

| 方法 & 路径 | 鉴权 / 门控 | 说明 | 测试 |
|---|---|---|---|
| `GET /cloud/s/:token` | 公开；提取码走 `?code=` | 分享元数据 + `challenge`（10min，绑定 token）。无效/过期/撤销/封禁/下载耗尽 → 404（不枚举状态）。有提取码：未带码 200 锁定（`authorized:false`，不含目标元数据）；错码 403；对码解锁。解锁后：文件元数据或文件夹列表 `files[{fileId,name,size,mimeType,path}]`（相对路径，最新在前，最多 2000，`truncated`）；每次有效访问累计 view_count（异步） | shares |
| `POST /cloud/s/:token/attest` | 公开 | body `{fingerprint, challenge}`：fingerprint 16–128 位 url-safe；challenge 需为该 token 签发且未过期（10min）。成功 `{ticket, expiresIn:900}`；challenge 过期/伪造 412；参数 422 | shares |
| `POST /cloud/s/:token/access` | 公开；**必须** `X-Fp` + `X-Ticket`（缺失/伪造 412） | body `{code?, download?, fileId?}` → `{url,viewMode,mimeType,fileName,fileSize,expiresIn}`。先验 ticket 与指纹绑定；分享失效 404；提取码缺失 401 / 错误 403；folder share 必须给 subtree 内 fileId（否则 404）；`download:true` 才校验并递增下载次数（耗尽 404）；文件分享忽略 fileId。URL 默认 15 分钟（`min(900, minio.presign_expire)`） | shares |

### 5.4 上传（5）

| 方法 & 路径 | 鉴权 / 门控 | 说明 | 测试 |
|---|---|---|---|
| `POST /cloud/upload/init` | X-Uid | body `{filename,fileSize,mimeType,folderId?,lazyPresign?}`。校验 MIME 白名单、文件名 1–255 字符（`/`、`\` 替换为 `_`）、`fileSize>0 & ≤max_file_size`、目标文件夹归属。UUIDv7 生成 upload/session；**Redis Lua 原子预占配额 + 并发**：超配额 413、超过 `upload.max_concurrent_per_user` 429；创建 MinIO multipart；返回 `{uploadUuid,sessionUuid,minioUploadId,chunkCount,chunkSize,presignedUrls[]}`（`lazyPresign:true` 时 `presignedUrls:[]`）；初始化失败会释放预约/abort | upload |
| `POST /cloud/upload/:upload_uuid/presign` | X-Uid | body `{chunks:[0基索引]}`（1–64 个，去重；空/超 64 → 422；越界/非本人 400）→ `{uploadUuid,chunks:[{chunkIndex,chunkSize,url}]}`；每片预签名 PUT（`uploadId`、`partNumber=i+1`） | upload |
| `POST /cloud/upload/heartbeat` | X-Uid | body `{sessionUuid}` → 200 `{ack}`；未知/非本人/坏 body 一律 200 `ack:false`。成功续期 heartbeat(300s) 与 upload meta(3600s)、Touch pending 预约、续 MPU 记录与 deadline | upload |
| `POST /cloud/upload/:upload_uuid/resume` | X-Uid | 无 body；重新签发**全部**分片的预签名 URL（不查询已传 parts）→ `{uploadUuid,minioUploadId,pendingChunks:[{chunkIndex,chunkSize,url}]}`；续 deadline/MPU；会话过期/非本人 → 400 | upload |
| `POST /cloud/upload/:upload_uuid/complete` | X-Uid | body `{parts:[{PartNumber,ETag}]}` → `{uploadUuid,etag,status:"completed"}`。MinIO CompleteMultipartUpload → 校验落地对象字节数严格等于声明值 → 对 previewable 声明（video/audio/image/pdf）嗅探前 512 字节拒绝 HTML/XHTML 冒充 → 幂等结算（唯一 upload_uuid + 唯一写入才加配额）。与 webhook 可竞争：已结算则直接 200 completed；大小不符/类型伪造 400 并删对象、清会话/预约、不建行。成功不自动触发向量化 | upload |

补充：**结算双路径**——客户端 `complete` 与 MinIO bucket notification 都调用同一幂等结算原语（先插入 `cloud_files` 再在同事务加 `cloud_quota`）。对象元数据写入 Redis 会话（TTL）；未完成 multipart 记录保留 7 天供 sweeper abort；deadline ZSET 由 init/heartbeat/resume 续期、结算时取消，到期由 sweeper 对账（recent-guard 300s 内不删对象）。

### 5.5 文件夹（4）

| 方法 & 路径 | 鉴权 / 门控 | 说明 | 测试 |
|---|---|---|---|
| `GET /cloud/folders` | X-Uid | 完整树 `{folders:[{id,parent_id,name,video_count,children}]}`；O(n) 组装、深度上限 64；`video_count` 为该文件夹**直接**文件数（不含子目录）。L1 缓存 15s，写路径失效 | folders |
| `POST /cloud/folders` | X-Uid | body `{name,parentId?}` → 201 `{id,parent_id,name,video_count:0}`；父目录不存在/非本人 → 400 | folders |
| `PATCH /cloud/folders/:folder_id` | X-Uid | 按存在性更新 name / parentId；`parentId:null` 移到根；不能移到自己或自己的后代（400）；目标父目录需存在且属于本人；不存在 400 | folders |
| `DELETE /cloud/folders/:folder_id` | X-Uid | 非空（直接子目录或活跃文件）且无 `force=true` → 400；`force=true` 递归软删子树 + 子树内文件进回收站；撤销子树文件夹分享与文件分享、HLS token；返回 `{deleted:true,affectedFiles}`。**不存在/非本人 → 403 "文件夹不存在"**（历史现状）；**没有文件夹恢复 API**（文件从回收站恢复时若原目录已删则提升到根） | folders, shares, refs |

### 5.6 文件 / 搜索 / 文档智能（16）

| 方法 & 路径 | 鉴权 / 门控 | 说明 | 测试 |
|---|---|---|---|
| `GET /cloud/videos` | X-Uid | 根目录（缺省）或 `?folderId=` 活跃文件：`page`（≥1，默认1）、`pageSize`（1–200，默认50）、`sort`（白名单）、`order`；返回 `{videos,total,page,pageSize,hasMore}` | files |
| `GET /cloud/video/:upload_uuid` | X-Uid | 详情（`title/description/tags/original_name/mime_type/folder_id/folderName/vector_status/vector_chunk_count/...`）；非本人/不存在 404；读取时做 stale processing 校正 | files |
| `PATCH /cloud/video/:upload_uuid` | X-Uid | 按字段存在性更新 `title/description/tags/originalName/folderId`；`originalName` 去路径分隔符、1–255 字符（未同时传 title 时同步 title）；`tags` 必须是字符串数组，`[]` 清空（修复后落 JSON 数组）；`folderId:null` 移到根；仅 `gorm.ErrRecordNotFound` → 404，其它存储错误 500；空 `{}` 对不存在文件 → 404 | files |
| `DELETE /cloud/video/:upload_uuid` | X-Uid | 软删进回收站（对象/正文/向量保留至彻底删除或 30 天清扫）；撤销该文件全部分享 + HLS token；有向量时入 AI cleanup outbox；返回 `{deleted:true,uploadUuid}` | files, trash, shares |
| `POST /cloud/video/:upload_uuid/process` | X-Uid；`Process != nil` 否则 503 | 用户触发解析+入库：置 `vector_status=pending`、写 `cloud_vector_tasks` 出队任务（按档位优先级）；处理中/已完成 409；准入（每 uid 3）或全局队列（50000）超限 429；非本人/缺失 404 | files |
| `POST /cloud/video/:upload_uuid/reprocess` | 同上 | 重新入库（enqueue-only：置 pending + 写新任务；旧向量由 app-ts 的版本化 ingest 替换，请求内不调 AI 核心）；返回 `{uploadUuid,taskId}`；正在处理 409；距上次入库结束 <30s 冷却 429 | files |
| `GET /cloud/video/:upload_uuid/status` | X-Uid | `{asr_status,asrProgress,vector_status,vectorChunkCount}`；ASR 域已移除：`asr_status` 恒 `not_supported`、`asrProgress` 恒 0；stale processing 校正 | files |
| `GET /cloud/video/:upload_uuid/preview` | X-Uid | 纯文本预览分页：`offset`（默认0）、`limit`（1–20000，默认5000）→ `{upload_uuid,fileName,mime_type,vectorizable,preview,docMeta,offset,limit,totalChars,hasMore,nextOffset}`；优先读 Mongo 解析文档；无记录时按需从 MinIO 抽取（≤50MB、并发 2；任何失败保持空 200） | files |
| `GET /cloud/video/:upload_uuid/raw` | X-Uid | 预签名 GET：`{url,content,mimeType,fileName,fileSize,viewMode,expiresIn}`；`viewMode` ∈ video/audio/image/pdf/html/markdown/text/unsupported；text/markdown/html 且 ≤5MB 时附 `content`；仅 pdf/video/audio/image 传内联 `response-content-type`，其它类型只返回预签名 URL（**不**附加 disposition；强制附件策略在分享 access 路径） | files |
| `GET /cloud/video/:upload_uuid/hls` | X-Uid | HLS 描述符。未转码时按 `hls.lazy_enqueue` 懒入队（`queued`/去重，不下发 cookie）；ready → `{ready:true,status:"ready",playlistUrl:"/hls/{uid}/{uuid}/v.../index.m3u8",posterUrl?,expiresIn}` 并下发 `hls_token`+`hls_ctx`（HttpOnly, Path=/hls, SameSite=Lax, Secure 取决于 TLS/X-Forwarded-Proto）。非视频、缺失、非本人 → 200 `{ready:false,status:"unsupported"}`（不泄露存在性）；HLS 未装配 → 200 `status:"disabled"`；Redis 错误 → `unknown` | hls |
| `POST /cloud/video/:upload_uuid/hls/retry` | X-Uid | 手动强制重转码（清终态/次数并重新入队）→ 200 描述符（通常 `queued`，不签发 cookie）；非本人/缺失 404；非视频 200 `unsupported` | hls |
| `GET /cloud/quota` | X-Uid | `{used,quota,tier,pending,error?}`；used = `cloud_quota`（含回收站），pending = Redis 预约；tier 来自 app-pay（60s ±15% 抖动缓存；失败 fail-closed 到 `free` 并短缓存）；usage/quota 查询失败仍 200 并带 `error`，数值 fail-closed | upload, trash, contract |
| `GET /cloud/search` | X-Uid | 关键词/文件名搜索：`?q=` 必填否则 422；q 截断至 200 rune，长度 ≥2 先用 MySQL ngram FULLTEXT（`ft_cloud_files_name`，original_name+title），无命中回退 LIKE 子串；最多 50 条 → `{results,total}`；**不是语义检索** | files |
| `GET /cloud/search/semantic` | X-Uid；`Search != nil` 否则 503 | 语义检索：`?q=`（必填）、`?folderId=`（限定子树）、`?limit=`（1–20，默认10）→ `{mode:"semantic",results:[{upload_uuid,original_name,title,mime_type,file_size,score,snippets}],total}`；app-ts 不可用 503 | ai |
| `GET /cloud/video/:upload_uuid/summary` | X-Uid；`Summary != nil` 否则 503 | 摘要读模型：`{upload_uuid,original_name,title,available,stale,model,summary?}`；无摘要仍 200 `available:false`；Mongo 不可用时降级 | ai |
| `GET /cloud/video/:upload_uuid/similar` | X-Uid；`Search != nil` 否则 503 | 相似文件：`?limit=`（1–10，默认5）→ `{items}`；排除自身；以摘要 overview 或标题为查询；app-ts 不可用 503；文件不存在/非本人 404 | ai |

### 5.7 回收站与批量（7）

| 方法 & 路径 | 鉴权 / 门控 | 说明 | 测试 |
|---|---|---|---|
| `GET /cloud/trash` | X-Uid | 分页 `page`（默认1）、`pageSize`（1–200，默认100）→ `{items:[{upload_uuid,original_name,file_size,mime_type,deleted_at,purge_at}],total}`；`purge_at = deleted_at + trash.purge_after_days` | trash |
| `POST /cloud/trash/:upload_uuid/restore` | X-Uid | 恢复到原文件夹；原目录已删/不存在 → 提升到根；vector 状态复位（可向量化→pending，否则 not_supported，chunk=0）；不改变配额（回收站一直计入）；不在回收站/非本人 404 | trash |
| `DELETE /cloud/trash/:upload_uuid` | X-Uid | 立即物理删除：app-ts 向量 → Mongo 正文 → HLS 资产/状态/token → MinIO 对象 → DB 行并释放配额；任一清理失败保留软删行待重试；不在回收站 404 | trash |
| `DELETE /cloud/trash` | X-Uid | 清空本人回收站（逐条物理删除，200/批）→ `{purged}` | trash |
| `POST /cloud/videos/batch-delete` | X-Uid | body `{uuids:[]}`（去空白/去重后 1–200、单项 ≤64 字符；空/超限 422）→ `{succeeded,failed,results:[{upload_uuid,ok,detail?}]}`；逐项隔离失败；软删 + 撤分享/HLS token | trash |
| `POST /cloud/trash/batch-restore` | X-Uid | 同上请求/响应；逐项恢复 | trash |
| `POST /cloud/trash/batch-purge` | X-Uid | 同上；逐项物理删除 | trash |

### 5.8 分享管理（属主，6）

| 方法 & 路径 | 鉴权 / 门控 | 说明 | 测试 |
|---|---|---|---|
| `POST /cloud/video/:upload_uuid/share` | X-Uid | body `{code?,expiresInDays?(0–3650；0=永久),maxDownloads?(>0),legalAck:true,contentReviewAck:true}`；缺 `legalAck` → 422 "请先阅读并同意分享规范"；缺 `contentReviewAck` → 422；code 去空格/连字符后 3–16 位字母数字（统一大写）；目标被管理员封禁 → 403；201 返回属主视图（`share_token/share_url`、`extraction_code` 明文（若加密 key 可用）、counters、moderation 字段、policy version/ack 时间） | shares |
| `GET /cloud/video/:upload_uuid/shares` | X-Uid | 本人该文件的分享列表 `{shares,total}`（含 token、明文 code 可回显、计数、审核态）；非本人/缺失 404 | shares |
| `POST /cloud/folders/:folder_id/share` | X-Uid | 文件夹分享（body 同上）；`target_type:"folder"`、`folder_id`；文件夹须属本人（否则 404）；目录或其内容被封禁 → 403 | shares |
| `GET /cloud/folders/:folder_id/shares` | X-Uid | 文件夹分享列表；文件夹不存在/非本人 404 | shares |
| `PATCH /cloud/shares/:share_id/code` | X-Uid | body `{code}`（必填非空）重设/新增提取码；token/链接不变；非法码 400；非本人 400 | shares |
| `DELETE /cloud/shares/:share_id` | X-Uid | 撤销分享（`is_revoked=true`）；之后公开端点统一 404；非本人/不存在 404 | shares |

补充：同一目标可创建多个分享；公开视图不暴露审核字段；`moderation_status` 初始 `active`，`banned` 由 app-admin 写；`is_revoked`（属主撤销）与审核封禁语义独立。

### 5.9 引用 / "保存到我的云盘"（4）

| 方法 & 路径 | 鉴权 / 门控 | 说明 | 测试 |
|---|---|---|---|
| `POST /cloud/refs` | X-Uid | body `{token,code?,targetFolderId?}` → `{saved,rootFolderId?}`。不复制对象、不占配额。file share → 1 条 ref；folder share → 在目标目录下镜像目录树 + 每个成员一条 ref（超过 2000 → 422）；按 (uid, share_id, source_file) 幂等跳过；目标目录须存在且属于本人（400）；缺码 401 / 错码 403；失效分享 404；保存不需要 attest（已登录动作） | refs |
| `GET /cloud/refs` | X-Uid | `?folderId=`（缺省=根）→ `{refs:[{id,name,size,mimeType,folderId,status,shareId,sourceUploadUuid,sourceName,createdAt,isRef}],total}` | refs |
| `DELETE /cloud/refs/:ref_id` | X-Uid | 软删引用（不动源对象）；不存在/非本人 404 | refs |
| `GET /cloud/refs/:ref_id/raw` | X-Uid | 通过**原始对象**出预签名 URL（同分享预签名策略；`?download=1` 强制附件）；ref/source file/source share 任一失效 → 404 "引用已失效" 并置 `dead` | refs |

### 5.10 RAG 工作区（8）

| 方法 & 路径 | 鉴权 / 门控 | 说明 | 测试 |
|---|---|---|---|
| `GET /workspaces` | X-Uid | **裸 JSON 数组**（无信封）`[{id,name,description,icon,color,fileCount,chunkCount,bindings,createdAt,updatedAt}]`（camelCase）；createdAt/updatedAt 为 naive UTC ISO（无 Z） | ws |
| `POST /workspaces` | X-Uid | body `{name,description?,icon?,color?}`；name 必填、1–200；缺失/空白/超长/坏 JSON → 400 `name 必填` 等；→ 201 | ws |
| `GET /workspaces/:workspace_id` | X-Uid | 单个 workspace + bindings；非法 id 400；不存在/非本人 404 | ws |
| `PATCH /workspaces/:workspace_id` | X-Uid | 部分更新 name/description/icon/color；非法 id 400；不存在 404 | ws |
| `DELETE /workspaces/:workspace_id` | X-Uid | 软删 workspace 并删除 bindings；→ `{deleted:true}`；不存在 404 | ws |
| `POST /workspaces/:workspace_id/bindings` | X-Uid | body `{bindType:"folder" 或 "file", folderId? 或 uploadUuid?, includeSubfolders?}`；`includeSubfolders` 缺省 **true**；folderId/uploadUuid 必填；目标必须属于本人（否则 403）；新增后立即展开重算；返回更新后的 workspace（fileCount/chunkCount） | ws, ws-scope |
| `DELETE /workspaces/:workspace_id/bindings/:binding_id` | X-Uid | 移除绑定并重算；不存在 404 | ws |
| `GET /workspaces/:workspace_id/files` | X-Uid | 展开后的可向量化活跃文件**裸数组**：`{uploadUuid,originalName,mimeType,vectorizable,vectorStatus,vectorChunkCount}`；folder binding：false=仅该层直接文件，true=递归整棵子树；file binding=精确文件；按 upload_uuid 去重；workspace 不存在 404 | ws, ws-scope |

### 5.11 内部 M2M（14，`apikey`/Bearer + `?uid=`）

| 方法 & 路径 | 鉴权 / 门控 | 说明 | 测试 |
|---|---|---|---|
| `GET /internal/cloud/summary` | apikey + uid；`Summary != nil` 否则 503 | M2M 摘要：`?upload_uuid=` 必填（否则 422）；结构同 owner summary | ai |
| `GET /internal/cloud/similar` | apikey + uid；`Search != nil` 否则 503 | M2M 相似文件：`?upload_uuid=`、`?limit=` | ai |
| `GET /internal/cloud/document-text` | apikey + uid | app-ts ingest 拉取解析全文：`?upload_uuid=` → `{upload_uuid,uid,filename,title,mime_type,content_hash,text}`；Mongo 不可用 503；文件/正文缺失/空 404；正文 >8 MiB 413 | doc |
| `GET /internal/cloud/kg/documents` | apikey + uid | 已解析文档清单（无正文）：`?limit`(1–100，默认50)、`?cursor`；按 upload_uuid 升序；满页返回 `next_cursor`；Mongo 未启用时 200 空 | kg |
| `GET /internal/cloud/kg/document` | apikey + uid | 单个解析正文（最多 200,000 字符，按 rune 截断）+ `content_hash/size_chars`；缺失 404；缺 upload_uuid 422 | kg |
| `POST /internal/cloud/folders` | apikey + uid | M2M 创建文件夹（同用户语义）→ 201 | internal |
| `GET /internal/cloud/folders` | apikey + uid | 单层列文件夹：`?parent_id=`（缺省根）→ `{items:[{id,name,parent_id}]}`（name 排序）；DB 未装配 503 | internal |
| `POST /internal/cloud/files` | apikey + uid | 原始 body 流式上传（**≤256MB**；暂存临时文件 + sha256）；query `name/mime_type/folder_id` → 201 `{upload_uuid,id,name,size,mime_type,sha256,folder_id}`；配额预占后释放；行标记 `vectorizable=false/vector_status=not_supported/asr_status=not_supported`；空/超限/坏目录 400 | internal |
| `PUT /internal/cloud/files/:upload_uuid` | apikey + uid | 原地替换内容、保留 upload_uuid（office_export 修订同一文件）；query `name/mime_type`；仅增量大小预占配额；重算 vectorizable/vector_status；入 AI cleanup（异步）；旧/新为视频时删 HLS 资产；返回 `{...,revision:true}` | internal |
| `GET /internal/cloud/files` | apikey + uid | 活跃文件分页：`?folder_id=&offset=&limit=`（1–500，默认100）→ `{items,total,next_offset}` | internal |
| `GET /internal/cloud/files/:upload_uuid` | apikey + uid | 流式下载附件（≤256MB；Content-Disposition）；不存在 404；超限 413 | internal |
| `DELETE /internal/cloud/files/:upload_uuid` | apikey + uid | 软删（撤分享/HLS token）→ `{deleted:upload_uuid}`；不存在 404 | internal |
| `POST /internal/cloud/avatar` | apikey + uid | 原始图片 body；Content-Type 仅 image/png、image/jpeg、image/webp，≤2MB；存 `avatars/{uid}/{7位}.{ext}` → `{key,content_type,size}`；空/超限/不支持 400 | internal |
| `GET /internal/cloud/avatar` | apikey + uid | `?key=` 读取头像（key 必须以 `avatars/{uid}/` 开头，否则 404）；返回图片字节 + `Cache-Control: public, max-age=86400`；不存在 404 | internal |

> 14 条 `/internal/cloud/` 端点（不含上面"探针/运维"里的 5 条特殊端点）走 `RequireInternalKey + RequireInternalUID`；`apikey` 或 `Authorization: Bearer` 均可。`document-text`/`kg/*` 没有 capability gate（Mongo 不可用时由 handler 返回 503/空）。`avatar` 在 `/internal/cloud/` 组内所以也要求 `?uid=` 与 uid 前缀校验。

---

## 6. 关键流程

### 6.1 分片上传、断点续传与结算

```text
POST /cloud/upload/init {filename,fileSize,mimeType,folderId?,lazyPresign?}
   └─ 校验 MIME/文件名/size/folder → 配额+并发 Lua 预占（Redis pending）→ MinIO CreateMultipartUpload
      → 写 upload meta + heartbeat + mpu 记录 + deadline → 返回 uploadUuid/sessionUuid/minioUploadId/chunks/urls
客户端 PUT 每个分片到预签名 URL（浏览器 → OpenResty → MinIO；不经过 app-cloud）
POST /cloud/upload/heartbeat {sessionUuid}（可选保活：续 meta/pending/deadline）
POST /cloud/upload/:uuid/presign {chunks:[...]}（lazy 模式分批签）或 POST .../resume（重签全部）
POST /cloud/upload/:uuid/complete {parts:[{PartNumber,ETag}]}  ──┐
MinIO bucket notification → POST /internal/cloud/minio/events ──┤ 两条路径竞争，同一幂等结算
                                                               ▼
   CompleteMultipartUpload → 校验对象大小 == 声明 → 嗅探 previewable 内容 → CreateIfAbsentAndBump（事务）
   → 仅首次插入：新增 cloud_files（vector_status=pending/not_supported，asr=not_supported）+ used_bytes += size
   → 释放 Redis 会话/MPU 记录/pending 预约/deadline；可选 eager HLS 入队
```

- **允许的上传 MIME（`allowedMimePrefixes`）**：`video/*`、`text/plain`、`text/markdown`、`text/x-markdown`、`text/csv`、`text/html`、OOXML（`...wordprocessingml` / `...spreadsheetml` / `...presentationml`，即 docx/xlsx/pptx）、`application/pdf`、`application/zip`、`application/x-rar-compressed`、`application/x-7z-compressed`、`image/png|jpeg|gif|webp|bmp|tiff`；其余 400。文件名去首尾空白、1–255 字符（`..`/`.`/空拒绝），`/` 与 `\` 替换为 `_`；`chunkCount = ceil(fileSize / chunk_size)`（10MiB 分片，5GiB 上限）。
- **续期与超时**：`heartbeat`（默认 300s TTL）成功时续期 `upload meta`（默认 3600s，自上次心跳起算）、pending 预约时间戳、MPU 记录和 deadline；`resume` 续 deadline/MPU。心跳丢失 > 300s 后 ack:false；meta 过期后 `resume/presign/complete` 失败（但若 webhook 已结算且 DB 行存在，`complete` 返回 200 completed）。
- **deadline sweeper**：到期未结算的上传由 64 分片 ZSET 认领并对账——若 DB 行已存在（迟到的 complete/webhook）→ 只清会话；若 MinIO 有已完成对象但无 DB 行：`sweep_recent_guard_seconds`（300s）内改动的对象**不删**、重排 deadline 等待结算（close complete-vs-expiry race），超过 guard 的则删除孤儿对象；无完成对象时释放会话/预约并 abort multipart（未完成 multipart 记录保留 7 天供 abort）。sweeper **不会**替客户端补结算对象。
- **防绕过**：声明大小只在 init 用于配额预占；complete 以 MinIO 实际对象大小为准，不等即 400 并清理；previewable 声明（视频/音频/图片/PDF）若前 512 字节嗅探为 HTML/XHTML 即拒绝（`文件内容与声明的类型 ... 不一致`）。
- **幂等**：`cloud_files.upload_uuid` 唯一 + `CreateIfAbsentAndBump` 使 complete 与 webhook 重复投递最多只记一次配额。
- **配额账本**：`used_bytes`（`cloud_quota`，含回收站；彻底删除才回退；启动时回填一次，读取缺行时按 SUM 自举，reconciler 修正漂移）+ `pending`（Redis hash，按 uid 记录每个在途 upload 的声明大小，TTL 同 `upload_meta_ttl`，过期/陈旧自动剪枝）。`init` 先做 `used + pending + fileSize ≤ quota` 检查（Lua 原子，含 `max_concurrent_per_user`），再在 Redis 成功后做一次 `used` 重读复核（防 "complete 竞态" 超卖）；复核查询失败时选择可用性优先（保留预约）并计入 `appcloud_quota_recheck_skipped_total`。Redis 不可用时退化为非原子的 legacy 检查。`/cloud/quota` 的 `used` 来自 DB 账本、`pending` 来自 Redis。
- **成功后的初始状态**：`asr_status=not_supported`（ASR 域已移除）；`vector_status=pending`（可向量化类型）或 `not_supported`；**上传不自动入向量化队列**，需用户 `POST /process`。

### 6.2 文件夹、回收站与批量

- **文件夹树**：`GET /cloud/folders` 一次返回全部活跃文件夹（uid 范围），`buildFolderTree` O(n) 组装、深度上限 64；`video_count` 只统计直接文件（`FolderRepo.UpdateCounts` 按 folder_id 聚合）。L1 缓存 15s；文件夹/文件写路径统一失效；缓存陈旧最多 15s 收敛。
- **移动/循环**：PATCH 移动校验目标父目录归属；`isDescendantFolder` 沿 parent 链（深度上限 64）拒绝"移到自己的后代"；`parentId:null` 移到根。
- **删除 = 软删子树**：`DELETE /cloud/folders/:id` 不带 `force` 时若有任何直接子目录或活跃文件 → 400；`force=true` 递归：先快照受影响文件的 uuid/对象 → `SoftDeleteByFolderIDs`（文件进回收站，同时在同事务为已有向量入 AI cleanup）→ `SoftDeleteTree` → 撤销子树文件夹分享与文件分享、撤销文件 HLS token → 返回 `affectedFiles`。**没有文件夹回收站/恢复 API**；文件恢复时若原文件夹已软删则 `folder_id` 置空（回到根）。
- **单文件删除**：`DELETE /cloud/video/:uuid` 只软删（`deleted_at`）；撤销全部未完/有效分享与 HLS token；有向量的文件在软删事务里入 `cloud_ai_cleanup`；对象/正文/向量保留，回收站仍计入配额。
- **回收站列表**：`GET /cloud/trash` 分页、按删除时间；`purge_at = deleted_at + trash.purge_after_days`（30 天）。
- **恢复**：从回收站恢复（`POST /cloud/trash/:uuid/restore`）：清 `deleted_at`；向量状态复位（`vectorizable` → `pending`，chunk=0；否则 `not_supported`）；原目录不在 → 提升根；删除对应的 AI cleanup outbox 行（防止稍后误删刚恢复的向量）。**配额不变**（回收站一直占用）。
- **彻底删除**（`DELETE /cloud/trash/:uuid` / `DELETE /cloud/trash` / 到期 sweeper）：按序 ① app-ts `/internal/rag/delete` → ② Mongo 正文 → ③ HLS 资产/状态/token（含 derived usage 清零）→ ④ MinIO 源对象 → ⑤ `HardDelete`（DB 行 + 配额回退 + cleanup/task 行，事务）。任一步失败返回错误并保留软删行供重试（不先删账本）。
- **批量**：三个端点共享 `{uuids:[]}` 规范（去空白/去重后 1–200、单项 ≤64；空/超限/非法 → 422）；逐项隔离（单文件失败不影响其它），响应 `{succeeded,failed,results}` 与请求顺序对齐；语义完全复用单文件路径（软删同样撤分享/HLS token；恢复/彻底删除同上）。缺少存储依赖时批量端点返回 503。
- **PATCH 文件**：仅更新出现的字段；`originalName` 去路径分隔符并 1–255 字符；未显式给 title 时 title 同步为文件名；`tags` 以 JSON 数组存储（`[]` 清空）；只把 `gorm.ErrRecordNotFound` 映射 404，其它存储故障 500（修复回归）；空 `{}` PATCH 不存在的文件 → 404。
- **搜索**：`/cloud/search` 是关键词搜索——q 长度 ≥2 优先走 MySQL ngram FULLTEXT 索引（`ft_cloud_files_name`，匹配 original_name/title），无命中回落 LIKE 子串，最多 50 条；不是语义/向量检索，语义检索见 §6.6。

### 6.3 分享：提取码、attestation、ticket、访问与审核

**属主侧**

1. `POST /cloud/video/:uuid/share` 或 `POST /cloud/folders/:id/share`：必须 `legalAck:true` + `contentReviewAck:true`（后端强制，分别 422）；`expiresInDays` 0–3650（0=永久）；`maxDownloads` 可选 >0；`code` 去空格/连字符后 3–16 位字母数字，统一大写；生成随机 token（32 字节 URL-safe）并落 `cloud_shares`（`moderation_status=active`、`content_review_policy_version="2026-10-v1"`、ack 时间）。被封禁的目标禁止新建（403）。允许同一目标多个分享。
2. 提取码静态存储：配置了 `SECURITY__API_KEY_ENCRYPTION_KEY` → `enc:v1:` + AES-256-GCM（属主可回显明文；3 字符码 ~50 字符，16 字符最大码 66 字符）；否则 PBKDF2-HMAC-SHA256（120k 迭代 + 随机盐，前缀 `p1:`，固定 69 字符，不可回显）；旧 `SHA-256(pepper)` 64 字符仅兼容校验。校验成功有 5 分钟进程内缓存（key 含 share id + 存储值 + 输入，改码即失效）。
   > **已修复（bench journey 2026-12-21 发现）**：旧 `cloud_shares.extraction_code varchar(64)` 放不下 69 字符的 `p1:` 回退串（16 字符最大码的 `enc:v1:` 66 字符也会超），MySQL 报 `Error 1406 Data too long` → 带码创建分享 500。修复：DDL 加宽为 `varchar(255)` + 启动幂等迁移 `ensureShareExtractionCodeWidth`（information_schema 探测，窄于 255 才 `ALTER TABLE ... MODIFY`，不触碰其它列/索引；多副本收敛）；SQLite 不校验列宽，故此前 Go 套件未捕获，现由 DDL/宽度 guard + 长度/回退单测 + 可选真实 MySQL 迁移测试覆盖。
3. 属主列表/创建响应包含 token、`share_url`、明文提取码（可回显时）、计数、`is_revoked`、审核三元组（`moderation_status/reason/time/by`）、`legal_ack/content_review_ack` 与 policy version。公开响应从不含这些审核字段。
4. `PATCH /cloud/shares/:id/code` 只换码不换 token/链接（无需重建分享）；`DELETE /cloud/shares/:id` 置 `is_revoked`；文件软删/文件夹删除会自动撤销相关分享（且恢复后不会复活旧 token）。

**公开侧（无 X-Uid）**

```text
GET /cloud/s/{token}[?code=]                 # 元数据 + challenge（锁定/解锁；错码 403）
  └─ 页面用 challenge + 浏览器指纹 计算 proof → POST /cloud/s/{token}/attest {fingerprint, challenge}
       └─ 200 {ticket(15min, 绑定 token+fingerprint), expiresIn:900}
POST /cloud/s/{token}/access  (X-Fp, X-Ticket; body {code?, download?, fileId?})
  └─ 验 ticket（指纹键）→ ResolveShare（无效/过期/撤销/封禁/下载耗尽统一 404）
     → 验提取码（缺 401 / 错 403）→ 下载上限 → 选目标（folder share 按 fileId；文件分享忽略 fileId）
     → 预签名 GET（15 分钟；download=true 才计数并强制附件）→ 返回 url/viewMode/...
```

- **状态不枚举**：无效 token、已撤销、已过期、被审核封禁（banned）、下载次数耗尽、目标文件已删/文件夹已删，全部统一 `404 {"detail":"分享不存在或已失效"}`。
- **提取码与元数据**：有提取码时，`GET /cloud/s/{token}` 未带码返回 200 锁定壳（只有 targetType/requiresCode/authorized/timestamps/challenge，不含文件名/大小/MIME/文件夹列表）；错码 403；正确码（含大小写/分隔符归一化）解锁；不设码的分享直接解锁。
- **设备 attestation 的诚实定位**：challenge（HMAC 签名 + 分享 token 绑定 + 10 分钟）→ 指纹（16–128 位 url-safe，客户端计算，challenge-bound，非跨站追踪标识）→ ticket（HMAC，绑定 token + fingerprint 哈希 + 15 分钟）。`/access` 要求 `X-Fp` 与 `X-Ticket` 同时匹配。**它是提高脚本抓取成本的门槛层，不是安全边界**（指纹算法在前端 JS 里，刻意脚本可模拟/无头浏览器）；真正的负载保护靠边缘限流/连接限制。多副本必须同 `ATTEST__SECRET`（HMAC 无状态，任意副本可验）。
- **计数**：`view_count` 在 `GET /cloud/s/{token}` 通过有效性检查后异步累计（每秒 flush）；`download_count` 仅 `download:true` 时同步校验/递增；达到 `maxDownloads` 后 info 与 access 都变 404（下载中竞态再查一次）。
- **文件夹分享**：公开 info 解锁后列出整棵子树内的活跃文件（相对路径 `path`、最新在前、最多 2000 条、`truncated`）；access 必须指定该子树内 fileId（缺失/越界/他人文件统一 404）。
- **受控预览（app-admin）**：`GET /internal/cloud/admin-review/shares/{share_id}/files/{file_id}/preview` 用独立 Bearer token；**故意不受公开分享存活/披露状态限制**（已撤销/封禁/过期/未披露的历史分享也可审核），但仍只允许分享目标范围内（文件分享目标 / 文件夹分享存活成员）；app-admin 在签发前先落审计。文本/办公文档服务端抽取纯文本（输入上限 32MB、输出最多 120k 字符、`truncated`）；媒体/PDF 返回短时内联预签名 URL（不强制附件）；不支持/无可提取文本 422、过大 413、目标不在范围 404。app-admin 是唯一写 `moderation_*` 列的组件（app-cloud 只在创建时置 active）。

### 6.4 引用（保存到我的云盘）

- 引用是**账本行**：不复制 MinIO 对象；不占配额；对象由源拥有者的文件继续持有。`cloud_refs` 记录 `uid`（保存者）、`share_id`、源文件、源文件名、目标 folder、状态。
- `POST /cloud/refs`（需登录，无 attest）：`token` + 可选 `code` 以**公开分享语义**解析（无效/过期/撤销/封禁/下载耗尽 → 404；缺码 401 / 错码 403）；目标 `targetFolderId` 必须存在且归本人（400）。文件分享 → 在目标目录下建 1 条 ref；文件夹分享 → 在目标目录下**镜像目录树**（同名/已存在复用），为每个成员建 ref（成员数 > 2000 → 422；`truncated` 时拒绝）。幂等：同一 (uid, share_id, source file) 已有 alive ref 就跳过；重存仍返回真实 `rootFolderId`。返回 `{saved, rootFolderId?}`。
- `GET /cloud/refs?folderId=` 仅列本人该目录下的 ref；返回 camelCase 条目（`sourceUploadUuid`/`shareId`/`isRef` 等）。
- `GET /cloud/refs/:id/raw?download=1`：重新校验"ref 活着 → 源文件活着 → 源分享未撤销/未封禁/未过期"；任何一环断裂 → 404「引用已失效」并把 ref 标 `dead`；通过则按**源对象**预签名（同分享的 viewMode/内联/附件策略）。`DELETE /cloud/refs/:id` 仅软删引用行，不动源对象。

### 6.5 工作区与绑定展开

- `/workspaces` 是 camelCase wire 契约（Python 时代兼容）；响应裸数组；时间 naive UTC ISO；软删 workspace 会删 bindings。
- 绑定：
  - `bindType=folder`：`folderId` 必填且属于本人（否则 403）；`bindType=file`：`uploadUuid` 必填且是本人活跃文件（否则 403）。`bindType` 非 folder/file → 400。
  - `includeSubfolders` 缺省 **true**；值被持久化并原样回显。
- 展开（`ExpandAndRecalc`）：收集所有 folder binding 的 folder ids + file binding 的 uuid；**只有 `include_subfolders=true` 的 folder binding 才追加以该目录为根的整棵后代**（SQL 递归 CTE，`deleted_at IS NULL`；结果去重）；随后取这些目录中所有活跃且 `vectorizable` 的文件 + 精确 file binding 的文件，按 `upload_uuid` 去重；`fileCount` = 文件数，`chunkCount` = Σ`vector_chunk_count`；`GET /workspaces/:id/files` 返回同一集合（`vectorizable` 恒 true）。
- **修复后的语义**：`includeSubfolders=false` 只展开该层直接文件；混合绑定互不影响（true 递归、false 仅直接）；移除绑定立即重算；不同 workspace 无共享扩展状态。回归见 [tests/happy_workspace_scope_test.go](tests/happy_workspace_scope_test.go)。
- **已知缺口**：binding 的 `folderName`/`fileName` 当前未解析（恒 `null`）；展开只含 `vectorizable` 文件（非可向量化附件不在 workspace 文件列表内）。

### 6.6 文档解析、OCR 与 AI 读路径

- **触发**：只由用户 `POST /cloud/video/:uuid/process` 或 `/reprocess` 触发（上传完成不自动入队）。`process`：归属校验 → 置 `vector_status=pending`/可向量化 → 写 `cloud_vector_tasks`（存在则更新；processing 中 409）→ 按会员档位优先级（free→`pending_low`，付费→`pending`）；重复/已完成 409；准入超限 429（`max_per_uid`、`max_queue_depth`）。`reprocess`：enqueue-only 重建任务（`taskId` 形如 `{uuid}:{yyyyMMddHHmmss}`）；旧向量由 app-ts 版本化 ingest 替换（请求内不调 AI 核心）；处理中 409；距上次入库结束 <30s 冷却 429。
- **worker**：`pipeline.workers` 起（可自适应到 `max_workers`）；`FOR UPDATE SKIP LOCKED` 认领 outbox；状态 `pending* → processing → done/failed`；启动时 stale processing 校正；任务失败记录错误并按策略重试/终止。
- **单文档流程（`pipeline.Engine.Vectorize`）**：校验 app-ts 已配置 → 大文档并发槽（>10MiB，最多 2 个）→ 预检源对象大小 ≤ `pipeline.max_doc_size`（50MiB）→ 下载 → sha256 content hash → **幂等**（已 done 且 hash 相同直接复用 chunk 数）→ 抽取（PDF 文本 / DOCX/XLSX/PPTX OOXML / markdown / HTML 去脚本 / 纯文本/JSON/XML/YAML / 图片）；无文本的扫描 PDF 走页内图片提取 + OCR；图片走 OCR → 写 Mongo `cloud_drive_documents`（正文、hash、size_chars、标题；L1 摘要 best-effort）→ 调用 app-ts `POST /internal/rag/ingest {uid, uploadUuid, sourceType}` → 持久化 ingest 返回的 chunk 数到 `vector_chunk_count`、状态 done → 发布状态变更到 Redis（`ws_bridge`）。解析正文超过 **8 MiB** 是永久 skip（`not_supported`），不会截断后索引。
- **可向量化 MIME 白名单**（`pipeline.VectorizableMime`，按 MIME 或扩展名）：PDF、DOCX、XLSX、PPTX、markdown、HTML、任意 `text/*`、JSON/XML/YAML、任意 `image/*`（OCR 开启时）；**视频不向量化**（走 HLS）；其余 `not_supported`。OCR/摘要走同一个 Higress OpenAI 兼容网关（`AI_GATEWAY__*`）；OCR 客户端带熔断与重试。
- **AI cleanup outbox**：软删/删除/替换文件时若有向量，在事务内写 `cloud_ai_cleanup`；后台 worker 调 app-ts `/internal/rag/delete`，失败重试；恢复文件会删除对应 cleanup 行，避免刚恢复就被清向量。彻底删除则同步调 delete（失败保留软删行）。
- **读路径**：
  - `GET /cloud/search`：本地关键词搜索（FULLTEXT ngram 优先 + LIKE 回退，≤50），与向量无关。
  - `GET /cloud/search/semantic`：`SearchService` 调 app-ts `POST /internal/rag/search {uid, query, limit, uploadUuids?, excludeUploadUuid?}`；按 `upload_uuid` 聚合 chunks、合并/截取 snippets、映射当前文件元数据与标题；可选 folderId → 通过文件夹子树限制 `uploadUuids`（小集合直接传，大集合适度放大 over-fetch 后按文件白名单过滤；空目录短路）；`Search` 未装配或 app-ts 不可用 → 503。
  - `GET /cloud/video/:uuid/similar`：以摘要 `overview`（无则 title）调用 search，排除自身，映射为 `{items}`；limit 1–10。
  - `GET /cloud/video/:uuid/summary` 与 `GET /internal/cloud/summary`：读 Mongo 已存摘要；`available`、`stale`（content hash 与当前文件不一致）、`model` 等。
  - M2M `document-text`（ingest 拉全文）与 `kg/{documents,document}`（知识图谱/云盘知识点的文档枚举与正文，200k rune 截断）是分开的读端口：前者不截断正文（仅 8MiB 硬上限，超出 413），后者按 LLM 抽取预算截断。

### 6.7 HLS 异步打包与播放 token / cookie

```text
入队：GET /hls（懒，默认）| complete/webhook（eager=true）| POST .../hls/retry（强制）
      → SETNX cloud:hls:job:{uuid} 去重 → LPUSH cloud:hls:queue → status=queued
worker（hls.workers）: BLMOVE queue→processing → SETNX lease → 已是 ready 则跳过
      → 下载源视频（MinIO）→ ffprobe 计划（h264/无旋转/8bit 可 copy；AAC 可 copy audio；
        ABR 按 rendition_heights 降档生成多 rendition，封顶源高度；无视频流/图片/容器异常 → unsupported）
      → ffmpeg 输出到临时目录（index.m3u8 或 master.m3u8 + seg-*.ts [+ thumbnails]）
      → 上传到 hls/{uid}/{uuid}/v{12hex}/ → 全部成功后原子发布 status=ready + prefix/version/playlist/cover
      → 计算 cloud_derived_usage（HLS 派生字节计入配额）→ 旧版本 GC（等 token TTL 过期后）
失败：瞬时（下载/上传/MinIO）→ attempts+1，ZSET 退避（30s 起翻倍，封顶 10min），达到 max_attempts 终态 failed；
      确定性（ffprobe/ffmpeg/unsupported）→ 不自动重试；failed 可 retryable；
      懒入队对 failed+retryable 有 10 分钟冷却；retry 端点始终强制重跑
```

- **状态机**：`queued / processing / ready / failed / unsupported / not_started / disabled / unknown`；`progress` 为粗粒度阶段（0/10/18/25/80/100）；`retryable`、`attempts` 只在未 ready 的描述符中出现。`status` 在 Redis **持久保存**（无 TTL）；Redis 丢失/淘汰会退化为懒入队；Redis 读取错误 → `unknown`（不假装 processing）；lazy 关闭且无状态 → `not_started`。
- **版本化**：每次成功打包写新 `v{12hex}` 前缀并原子切状态；`ready` 后重复 GET 不重新转码；token 绑定到不可变版本路径，旧 token 继续指向旧对象（不中间态）；`retry` 或重新上传产生新版本，旧版本在 token TTL + 10min 后由 GC 清理（按对象 LastModified 再留 5min 时钟偏移保护）。
- **播放描述符**：`GET /cloud/video/:uuid/hls` 只对本人视频生效；`ready` 时返回 `playlistUrl`（`/hls/{uid}/{uuid}/v.../index.m3u8` 或 `master.m3u8`）、`posterUrl`（有封面时）、`expiresIn`；并下发两个 HttpOnly cookie：
  - `hls_token`：随机 64 hex 能力 token，Redis 存 payload（uid、uuid、bucket、prefix、**精确 /hls 路径**、`bind`、过期时间），TTL = `hls.token_ttl_seconds`（默认 3600s）；同时加入 `tokset:{uuid}` 集合用于撤销。
  - `hls_ctx`：每浏览器稳定 bind（复用已有 cookie 或新生成 64 hex）；token 的 payload 嵌入该 bind。
  - 属性：`Path=/hls`、`HttpOnly`、`SameSite=Lax`、`Max-Age=expiresIn`、`Secure`（请求 TLS 或 `X-Forwarded-Proto: https` 时）；只在 ready 时设置；非 ready 不泄漏 `playlistUrl`/cookie。
- **播放路径**：OpenResty `location ^~ /hls/` → `hls_token.lua` 读 `hls_token` cookie → Redis 查 token → 校验路径前缀（uid/uuid/version）、绑定 `hls_ctx`、过期；通过后代理到 MinIO 的 HLS 前缀并使用边缘缓存。app-cloud 不参与播放字节流。**播放的量是源视频 + 派生 HLS 字节均计入配额**。
- **撤销/清理**：`DELETE /cloud/video/:uuid` 软删时撤销该文件全部 token（`cloud:hls:token:*` + `tokset`），保留对象到回收站到期；之后 `GET /hls` 对已删视频返回 200 `unsupported`（不泄漏描述符），`retry` 404。彻底删除/替换视频时 `DeleteAssets` 删全部版本对象、状态、队列/重试/租约/attempts、token、derived usage，并留 24h `gone` 墓碑防止在途 worker 回写。`PUT /internal/cloud/files/:uuid` 替换视频也会删旧 HLS 资产。
- **失败观测**：[happy_hls_test.go](tests/happy_hls_test.go) 实测：损坏视频 `failed/retryable`、无输出；文本 `unsupported`；跨用户/缺失 GET → `unsupported`、retry → 404。

### 6.8 内部 M2M 接口

- 14 条端点（见 §5.11）用于：app-ts（document-text、kg、summary、similar、artifact 上传/替换/下载、文件夹创建/列举）、app-user（创建用户默认目录、头像上传/读取）、app-ts 研究 workspace 的产物与稿件落盘。
- 鉴权：`RequireInternalKey`（`apikey` 或 `Authorization: Bearer`，常量时间比较；未配置 key → 503 fail-closed）+ `RequireInternalUID`（`?uid=` 必须为正整数，否则 422）。`document-text` / `kg/*` 不做 capability 门控（Mongo 不可用由 handler 返 503/空）。
- `POST/PUT /internal/cloud/files`：流式写入临时文件 + 计算 sha256（≤256MB，不把整文件放内存）；写前预占配额；`UploadFile`；`PUT` 保持 upload_uuid 只做增量配额、重置向量状态并触发 AI cleanup/HLS 清理；`POST` 建行标记 `vectorizable=false`（artifact 不入 RAG）。
- `internal/cloud/avatar`：只接受 PNG/JPEG/WebP，≤2MB；GET 强制 key 前缀 `avatars/{uid}/`；返回带 `Cache-Control: public, max-age=86400` 的字节。
- 特殊内部端点（不在这 14 条里）：`reconcile`（无鉴权、仅部署层限制）、`minio/events`（事件 token）、`orphans`/`orphans/delete`（同一事件 token）、`admin-review/.../preview`（独立 review token）。

### 6.9 运维：对账、孤儿、指标与后台租约

- **`GET /internal/cloud/reconcile?uid=`**：读取该 uid 全部 `cloud_files`（含回收站）→ 以 `object_key` 为集合；列出 MinIO 前缀 `{uid}/`；分类 `orphan_objects`（对象存在但无 DB 行）、`missing_objects`（DB 行但对象缺失，仅看 `{uid}/` 源对象前缀）、`drift_bytes = minio_bytes - db_active_bytes - db_trash_bytes`；**不删除对象**，但会把 `cloud_quota.used_bytes` 自愈为 `db_active_bytes + db_trash_bytes + Σcloud_derived_usage`，并按 MinIO 的 `{hls.prefix}/{uid}/` 对象重算每个视频的 `cloud_derived_usage`（漂移只告警/修正，DB 为配额权威）。
- **孤儿清扫**：每日 reconciler 扫描 `orphan.grace_hours` 之前的孤儿（最多 5000）；`orphan.auto_delete=true`（随附默认）时删除；false 时只记录，管理员可用 `GET /internal/cloud/orphans` 审阅并用 `POST /internal/cloud/orphans/delete` 显式删（dry-run 默认 true；逐 key 复核；写审计日志）。orphan admin 与 MinIO webhook 共用 `MINIO__EVENT_TOKEN`；未配置 token → 503。
- **`GET /metrics`**：Prometheus（默认 registry + Go/进程指标），核心指标：
  - HTTP：`appcloud_http_requests_total{method,route,status}`、`appcloud_http_request_duration_seconds{method,route}`（route 用注册模板，避免 uuid 基数爆炸；未命中归 `UNMATCHED`）。
  - 上传/配额：`appcloud_upload_complete_total{result=ok|size_mismatch|stat_error|db_error|...}`、`appcloud_quota_reserve_total{result=ok|exceeded|concurrency_exceeded|recheck_rejected|...}`、`appcloud_quota_recheck_skipped_total`、`appcloud_upload_sweep_total`、`appcloud_upload_sweep_objects_deleted_total`、`appcloud_upload_deadline_due`。
  - 文档智能：`appcloud_vectorize_runs_total{result}`、`appcloud_ai_cleanup_total{result}`、`appcloud_summary_total`、`appcloud_ocr_total`、`appcloud_queue_depth{state}`、`appcloud_pipeline_claimed`、`appcloud_pipeline_requeued_total{reason}`。
  - 后台/HLS：`appcloud_joblock_acquire_total{job,result}`、`appcloud_hls_jobs_total{result=ready|failed|unsupported|retry|requeued}`、`appcloud_hls_processing_seconds`、`appcloud_hls_queue_depth`、`appcloud_hls_tokens_minted_total`。
- **后台租约**：trash sweeper 与 daily reconciler 每个 tick 用 Redis `SET NX PX` 抢 `mind-base:cloud:lock:{job}`，release 用 token 比较删除；TTL = `joblock.lease_ttl_seconds`（默认 900s，须 > 10 分钟 job 超时）；抢不到就跳过（多副本单赢家）。HLS 另有 per-upload 租约；上传 deadline 用 visibility timeout。
- **健康与告警**：`/health` 仅表示进程可服务；依赖健康需看业务探针（如 `/cloud/quota` 是否带 error）与指标（`size_mismatch` 持续增长 = 客户端/上传契约异常；`quota_reserve_total{result="exceeded"}`、`joblock_acquire_total{result="error"}`、`hls_jobs_total{result="failed"}` 等）。日志 JSON 到 stdout（compose `both` 同时写文件）。

---

## 7. 测试与覆盖摘要

- 全量：`cd app-go/app-cloud && go test ./... -count=1`（当前 **218 个 `Test*`**；其中 `tests` 包 168 个、internal 包 50 个）。本机（ffmpeg 7.1.1）`go test ./tests -v -count=1`：**168 PASS / 0 SKIP / 0 FAIL**；HLS 两个启用路径测试真实跑 ffmpeg 而非 skip。`go vet ./...` 退出码 0。
- **74 条路由**：清单/计数测试（74 = health 1 + metrics 1 + public share 3 + internal 19 + owner 50）；**每类鉴权/契约均覆盖**；**74/74 均有 HTTP 2xx happy 断言**（人工对表，见 §5 的测试列；自动化门禁目前是清单+契约，不强制"每条都有 happy test"，加路由请照 [tests/README.md](tests/README.md) §4.3 更新）。
- happy 覆盖的边界（务必看 [tests/README.md](tests/README.md) §5）：summary/similar/semantic/document-text/KG 用 in-memory 端口，process/reprocess 只验证出队，preview 验证 MinIO 按需抽取而非 Mongo 主路径，HLS 真实 ffmpeg 但不经过 OpenResty/Lua 播放，admin-review 不包含 admin 侧审计。
- **已修复缺陷回归**：① `PATCH /cloud/video/:uuid` tags 以 JSON 数组持久化（空 `[]` 清空）且存储故障 500 而非 404；② workspace `includeSubfolders=false` 只展开直接文件（混合绑定独立、去重）；③ `cloud_shares.extraction_code` 由 `varchar(64)` 加宽为 `varchar(255)` + 启动幂等迁移（旧列容纳不下 69 字符的 PBKDF2 `p1:` 回退串 / 66 字符的 16 位码 `enc:v1:` → MySQL 1406 / 带码创建分享 500；bench journey 于 2026-12-21 发现）。最终 green journey 在**无加密 key**（PBKDF2 69 字符 `p1:` 码）配置下 163/163 通过。旧 `*KnownDefect` 测试已移除。
- 详细运行方式、harness 组成（SQLite 兼容驱动、miniredis、fakeS3、fake app-pay、真实 router/service）、如何加路由、已知测试缺口见 **[tests/README.md](tests/README.md)**。
- **逐接口审计**（全部 74 条路由 × HTTP 测试精确函数与深度 × JMeter 场景/label/实测值 × 未压测原因 × 残留缺口）：[ROUTE_COVERAGE.md](ROUTE_COVERAGE.md)。其中 74/74 有 HTTP 测试（64 全链路 + 8 假端口功能 + 2 契约）；50/74 有 JMeter 实测，但只有 **9 条**有统计性负载（load/stress/concurrency），41 条仅单次功能延迟（不可当 p95/SLA），24 条未压测（internal 19、owner AI 3、hls/retry 1、metrics 1）。

---

## 8. 基准测试（bench/）

基准/压测资产在 [bench/](bench/)（JMeter 5.6.3，仅用标准组件；stdlib Python 分析器 + SLO 门禁），**不属于 `go test`**；详细场景、断言、参数、清理与结果解读以 **[bench/README.md](bench/README.md)** 为准。

### 8.1 场景一览

| 场景 | 文件 | 目的 / 形态（默认） | 覆盖重点 |
|---|---|---|---|
| `load` | `load.jmx` | 20 线程 / 10s ramp / 60s：加权读混合 + 约 5% 空文件夹 create→delete | `/health`、`/cloud/folders`、`/cloud/videos`、`/cloud/quota`、`/cloud/trash`、`/cloud/search`（关键词）、`POST/DELETE /cloud/folders`；状态 + JSON 体断言；quota 无 error 字段 |
| `stress` | `stress.jmx` | 只读；线性 ramp 到 200 线程 / 180s ramp / 300s 总长 | 同 load 的读动作（无写）；用 analyzer Timeline 找延迟拐点/错误起点 |
| `concurrency` | `concurrency.jmx` | 两个同步屏障线程组：30 线程 × 3 轮同 uid `GET /cloud/quota`；12 线程 × 1 轮同 uid `POST /cloud/upload/init` | quota 缓存击穿/stampede；上传 per-uid 并发上限（默认 5 → 期望 5×200 + 7×429）；analyzer 校验 accepted≤cap 且 rejected≥threads−cap |
| `media` | `media.jmx`（+ `assets/sample.mp4`、`assets/sample.txt`） | 两个串行线程组（`media-video` / `media-doc`，各 1 线程 × 1 loop，合计 2 线程）的真实媒体链路，专用 uid 10102：视频 `upload/init → 预签名 PUT(254,224B sample.mp4) → complete → 详情 → raw → 预签名下载并按字节比对 → preview → GET /hls 懒打包轮询（4 次，~2s ready）→ 经 MinIO 公有前缀取 playlist（172B）+ 首个 MPEG-TS 分片（266,396B，首字节 0x47）→ 软删 → 彻底删除`；文本 `sample.txt(186B) upload → preview 抽取 → raw 内联 content → 预签名下载 → 软删 → 彻底删除` | 真实 MinIO + 真实 ffmpeg HLS；23 samples / 20 个唯一 label（HLS poll ×4）/ 0 errors；43/43 analyzer 检查 PASS（`results/media-10102/`） |
| `journey` | `journey.jmx`（+ `assets/sample.mp4`、`assets/journey-note.md`） | 固定 1 线程 × 1 loop，专用 uid 10101 的广域用户面生命周期（80 个 label，含 JSR223 预签名 PUT/下载断言）：文件夹 create/PATCH/DELETE（根/子/空/引用目标目录）；上传 lazy init → presign → heartbeat → resume → complete（4 个文件：A/note/MP4 B/MP4 C）；video detail/status/PATCH/process/reprocess/delete；trash restore/purge/empty + 批量 batch-delete/batch-restore/batch-purge；file 分享 create/list/setCode/revoke + 公开 info（locked / wrong code / 正确 code）/attest/access + 预签名下载；folder 分享 create/list/revoke + 公开 info/attest/access；refs save/list/raw/delete；workspaces CRUD/bindings/files（folder includeSubfolders=false/true、file binding、移除 binding、软删） | 80 samples / 0 errors / 4.49s / 17.80 req/s；p95 69ms、p99 298ms；status 200×70, 201×7, 403×1, 404×2（403 错码、404 locked/gone 均为预期断言）；163/163 检查 PASS（`results/journey-10101/`，无加密 key 的 PBKDF2 路径） |

> media / journey 为 task-5 新增，最终文件名、参数、覆盖路由与结果以落盘后的 [bench/README.md](bench/README.md) 与 `bench.properties` 为准（本文档在交付前已按其最终内容核对）。

### 8.2 运行方式

前置：JMeter 5.6.3 + JDK 17+（已验证 Java 21）；Python 3.8+（仅标准库）；可直连的 **一次性** app-cloud（默认 `http://127.0.0.1:8007`）；MySQL 可执行 `bench/seed/seed-cloud-data.sql`；`/cloud/quota` 需可达的 app-pay（或本地 stub，quota 断言会因 `error` 字段失败）。**切勿对生产运行**（直连时 `X-Uid` 由 seed CSV 提供；直接端口信任 X-Uid）。

```bash
cd app-go/app-cloud/bench

# 种子（破坏性、可重跑：重置 10001..10100 的云盘行，并清空 journey=10101 / media=10102 的
# shares/refs/workspaces/quota/derived/cleanup 等；详见 seed 文件头部）
mysql -h 127.0.0.1 -P 3306 -u root -p mind_base < seed/seed-cloud-data.sql

./run.ps1 -Scenario load                              # PowerShell
./run.sh load                                          # Bash / Git Bash
./run.sh load   --port 18007
./run.sh stress --port 18007
./run.sh concurrency --port 18007                    # 可用 --upload-uid 换干净 uid
./run.sh media  --port 18007
./run.sh journey --port 18007

# 直接 JMeter + analyzer：
jmeter -n -t load.jmx -q bench.properties -l results/load.jtl -j results/load.log -e -o results/load-html \
  -Jhost=127.0.0.1 -Jport=8007 -Jprotocol=http -JuidsFile="$PWD/seed/uids.csv"
python analyze.py --jtl results/load.jtl --scenario load
```

- 运行产物：`results/<scenario>-<timestamp>/`（或 `-ResultDir`）下的 `results.jtl`、`jmeter.log`、`html/`、`summary.txt`；`analyze.py` 失败退出码 1（SLO 未过）、2（坏输入/参数）。
- 默认门禁（`bench.properties`，分析器可覆盖）：总错误率 ≤1%；**每个 label** 错误率 ≤1%；整体 p95 ≤2000ms；每 label p95 ≤3000ms；p99 ≤5000ms；`concurrency` 额外校验 upload-init 的 200/429 上限约束。
- 场景/形状/权重/目标/SLO 均在 `bench.properties`（`-J` 可覆盖）；常用 CLI：`--threads/--ramp/--duration`（load/stress）、`--result-dir`、`--no-analyze`、`--truststore`（HTTPS 自签）、`--p95-max-ms`/`--label-p95-max-ms`/`--p99-max-ms`/`--error-rate-max`；seed、清理、HTTPS/truststore、结果解读见 [bench/README.md](bench/README.md)。
- media / journey 专用选项（PowerShell / Bash）：`-MediaUid`/`--media-uid`（默认 10102，seed 中的专用空用户）、`-JourneyUid`/`--journey-uid`（默认 10101）、`-HlsBaseUrl`/`--hls-base-url`（默认 `http://127.0.0.1:19000/drive-videos`；需用 `127.0.0.1` 以匹配默认 bucket policy 的 SourceIp 允许网段）、`-HlsMaxPolls`/`--hls-max-polls`（默认 120 × 500ms = 60s 轮询预算）。资产默认 `assets/sample.mp4`、`assets/sample.txt`、`assets/journey-note.md`（可在 `bench.properties` 改 `mediaVideoAsset`/`mediaDocAsset`/`journeyNoteAsset`）。media/journey 是顺序生命周期（`Threads/-Ramp/-Duration` 不适用，会被忽略）。

### 8.3 已有结果摘要（`bench/results/`，开发环境实测，非容量承诺）

> `bench/results/` 被 `bench/.gitignore` 忽略，**不随仓库提交**；下列数字来自本次开发机 + 真实临时运行时（app-cloud `:18007` + MySQL + Redis + MinIO `:19000` + ffmpeg；media/journey 经 `./run.sh <scenario> --port 18007 --result-dir results/<scenario>-10xxx`，等价 PowerShell 命令见 [bench/README.md](bench/README.md)）的 `summary.txt`，仅作基线参考，不是通用容量承诺。`load` / `stress` / `concurrency` 为早先记录（本轮未重跑）；`media` / `journey` 为最终重跑结果。

| 结果目录 | 场景 | 关键数据 | 结论 |
|---|---|---|---|
| `load-20x60` | load | 21180 samples / 0 errors / 362.79 req/s；整体 p95 136ms、p99 1119ms；`GET /cloud/search` p95 1283ms（最慢 label） | 19 项 SLO 全 PASS |
| `stress-100x120` | stress（100 线程 / 120s ramp） | 72237 samples / 0 errors / 602.28 req/s；整体 p95 386ms、p99 3074ms；`GET /cloud/search` p95 3690ms、p99 5147ms | **1 项 SLO FAIL**（search 单 label p95 超 3000ms）；其余 PASS；说明高并发下关键词搜索是瓶颈，不是功能错误 |
| `concurrency-30x3-12x1` | concurrency | 102 samples / 0 errors；quota 90 次 × 200；upload-init 12 次 = **5×200 + 7×429**（cap 5）；整体 p95 164ms、p99 174ms | 10 项检查全 PASS（cap 账目 5/7/0 与 12 线程一致） |
| `media-10102` | media | 23 samples / 20 个唯一 label（HLS poll ×4）/ 0 errors；窗口 4.14s，p95 379ms / p99 380ms；status 200×23；视频 PUT 254,224B/379ms、文本 PUT 186B/380ms；两次预签名下载与 fixture 字节一致，doc preview 等于 `sample.txt`；HLS 4 次轮询 ~2s ready：`index.m3u8` 172B，首片 `seg-00000.ts` 266,396B @ video/mp2t，首字节 0x47；video purge 61ms、doc purge 57ms | 43/43 检查 PASS；跑后 uid 10102 root/trash 空、quota used/pending 0、无 active `cloud_files`、MinIO 下无 10102 对象 |
| `journey-10101` | journey | **最终 green run**（2026-12-21，重建二进制 + 无加密 key）：80 samples / 80 个 label 各 1 次 / 0 errors；窗口 4.49s / 17.80 req/s，整体 p95 69ms、p99 298ms；status 200×70, 201×7, 403×1（wrong code）, 404×2（deleted workspace / revoked share）；最慢 `PUT presigned chunk (journey A)` 298ms、`POST /cloud/folders (root)` 174ms、share 预签名下载 86ms、share create 48ms | 163/163 检查 PASS；PBKDF2 路径实际落库（`cloud_shares` 2 行：一条 69 字符 `p1:` 码、一条 NULL）；跑后 uid 10101 API trash 0 / folders [] / workspaces [] / refs 0 / quota 0 / active files 0，仅剩软删或撤销审计行（每次 green run：4 folders、1 workspace、2 shares、1 ref） |

> 结果与环境绑定（本机/临时栈、seed 数据、缓存预热、JDK/JMeter 版本等）；`stress` 的 FAIL 是容量信号：按 bench README 校准 `-P95MaxMs` / `-LabelP95MaxMs` 或将其作为"饱和已达"的证据。`media` / `journey` 的完整记录、逐 label 结果与清理核对见 [bench/README.md](bench/README.md) 的 “Real results and labels”（本表为其摘要，数字已按最终 bench README 核对）。
>
> 压测覆盖边界：`load`/`stress`/`concurrency` 只覆盖读混合、quota 与 upload-init 热路径；`media` 覆盖真实上传/下载/HLS；`journey` 覆盖广域用户面生命周期。**仍未被 bench 覆盖**的路由：`GET /metrics`、`GET /cloud/video/:uuid/summary`、`GET /cloud/video/:uuid/similar`、`GET /cloud/search/semantic`、`POST /cloud/video/:uuid/hls/retry`、14 条 `/internal/cloud/*` M2M、`/internal/cloud/reconcile`、`/internal/cloud/orphans*`、`/internal/cloud/minio/events`、`/internal/cloud/admin-review/.../preview`（逐路由矩阵见 [bench/README.md](bench/README.md)）；压测也不替代 `go test` 的 74/74 正确性/契约验证。

---

## 9. 安全与运维注意事项

**身份与信任边界**

- 用户身份只来自网关注入的 `X-Uid`；app-cloud 不验 session、不信任客户端同名头。边缘 / APISIX 必须在转发前剥离/覆盖 `X-Uid`；不得让外部直接访问 8007。
- 公开分享路径无身份，安全完全依赖 token 随机性（32 字节 URL-safe）、提取码（注意其短码可被在线暴力尝试；有 5 分钟校验成功缓存但没有独立限速——限速在边缘）、attestation（**摩擦层，不是边界**）与下载上限；不要在公开响应中加入额外元数据。
- 统一 404 防状态枚举：无效/撤销/过期/封禁/耗尽一律相同 detail；锁定分享不得泄漏文件名/大小/类型/目录列表。
- 内部端点：14 条 M2M 在 `internal.api_key` 为空时 503 fail-closed；`MINIO__EVENT_TOKEN`、`APPCLOUD__ADMIN_REVIEW__TOKEN` 为空时各自 503；`/internal/cloud/reconcile` **没有鉴权**（历史部署假设是回环/内网），必须靠网络策略禁止外网访问；`/metrics` 同样只应在集群内。`/internal/*` 在 OpenResty 一律 404。
- `X-Uid` 校验仅接受正整数；M2M 的 `?uid=` 同；CORS 只对 `cors.allow_origins` 精确匹配 origin 放行并允许凭据；安全响应头 `nosniff`、`X-Frame-Options: SAMEORIGIN`、`Cache-Control: no-store`。

**对象与内容安全**

- 上传：MIME 白名单；文件名清洗与长度限制；大小严格校验；previewable 声明嗅探拒绝 HTML 冒充。**分享 access 路径**对 `download=true` 或非 previewable 类型（text/html/markdown/svg 等）强制 `response-content-disposition=attachment; filename*=UTF-8''…`（避免经 `/minio-proxy` 同源渲染造成存储型 XSS），previewable 才给内联 content-type；属主 `raw` 端点仅对 image/video/audio/pdf 给内联 content-type，text/markdown/html 只附 ≤5MB 的 `content` 文本、不内联渲染 URL。受控预览对文本类只返回服务端抽取纯文本。
- 分享提取码静态加密（配置加密 key 时）；未配置时仅 PBKDF2 哈希（不可回显）且受 5 分钟校验缓存；密钥文件权限/轮换由部署负责。
- `ATTEST__SECRET` 轮换会让现存 challenge/ticket 失效（用户刷新页面即可）；多副本不同值会造成随机 412。
- Admin-review token 与 MinIO event token 必须独立随机；轮换时同步 app-admin / MinIO 配置；MinIO event token 同时保护 orphan 管理端点。
- 彻底删除的"清理失败即保留软删行"是刻意的数据安全语义（避免向量/正文失去重试句柄）。

**多副本与一致性**

- 共享状态全在 MySQL/Redis/MinIO/Mongo，无本地盘状态；L1 缓存为每副本内存（文件夹 15s、file list/search/detail 短 TTL + 写路径失效），跨副本最多 TTL 收敛；配额/上传/HLS 关键状态在 Redis/DB 中原子操作，不依赖进程内锁。
- 多副本必配：同值 `APPCLOUD__ATTEST__SECRET`、同 `SECURITY__API_KEY_ENCRYPTION_KEY`、共享 Redis/MySQL/MinIO/Mongo；否则分享 attestation 或提取码回显/解密会在副本间不一致。
- `joblock` 让 trash sweeper / daily reconciler 单赢家；HLS 用 per-upload 租约；上传 deadline 用 visibility timeout；AI cleanup / vector worker 用 DB 认领（SKIP LOCKED）。时钟以各主机为准，建议 NTP。
- 备份：MySQL（`cloud_* / workspaces`）是权威账本；MinIO 对象与 Mongo 正文可重建一致性由 reconcile/孤儿扫描与 reprocess 修复。

**容量/性能提示**

- 高并发下 `GET /cloud/search` 的关键词查询（FULLTEXT + LIKE 回退）是已知瓶颈（stress 结果）；热点用户可考虑限制搜索频率/索引优化（当前只读现有索引）。
- HLS 转码是 CPU/磁盘密集型；默认懒转码 + 5 worker；按节点核数/磁盘调整 `hls.workers`、`hls.timeout_seconds`，必要时关 `hls.abr`/`hls.thumbnails` 以降成本。
- 上传 deadline sweeper 是分片 ZSET + Lua 认领，避免 keyspace 通知；多副本下按 shard 分摊。
- 大文件预览按需抽取最多 50MB 且并发 2；向量化大文档（>10MiB）并发 2；避免大文件集中预览/入库拖垮进程。

---

## 10. 已知限制与未验证项

**产品/契约层（设计如此或已记录）**

- ASR 域已移除：所有上传 `asr_status=not_supported`、`asrProgress=0`；不存在替换实现的 ASR 流程。
- **没有文件夹回收站/恢复 API**：文件夹删除是软删子树，恢复只能逐个文件；已删文件夹中的文件恢复时提升到根。`video_count` 只数直接文件。
- Workspace binding 的 `folderName`/`fileName` 始终为 `null`（未解析）；workspace 只展开 `vectorizable` 活跃文件。
- 上传的"断点续传"是重新签发**全部**分片预签名 URL（不查询 MinIO 已传 parts）；大文件需客户端自行记录已传分片。单文件上限 5GiB、10MiB 分片、单次 presign 最多 64 片。
- 分享提取码为短码（3–16 位字母数字）且没有内建尝试限速（依赖边缘）；attestation 是摩擦层而非安全边界（服务注释已明示）；`view_count` 异步、短暂滞后。
- 未配置 `SECURITY__API_KEY_ENCRYPTION_KEY` 时，新提取码以 PBKDF2 哈希保存（固定 69 字符的 `p1:` 串），属主列表的 `extraction_code` 为空（不可回显；只能重设）；旧 legacy SHA-256 行同样不可回显。**从旧版本升级**：启动迁移会把 `cloud_shares.extraction_code` 从 `varchar(64)` 加宽到 `varchar(255)`（information_schema 探测，窄于 255 才 ALTER；需 DDL 权限、多副本幂等）；完成前带码创建分享在 MySQL 会 1406（bench journey 2026-12-21 复现，已修复并加 guard）。
- 分享创建要求两项 ack；`moderation_status` 由 app-admin 写；app-cloud 不实现审核流程本身。
- `GET /health` 只表示进程存活，不反映 MySQL/Redis/MinIO/Mongo 可用性；`/internal/cloud/reconcile` 无鉴权（依赖部署边界）。
- 孤儿自动删除随附默认 `orphan.auto_delete=true`（与代码注释"defaults to false"不一致，以 `default.yaml` 为准）。
- `default.yaml` 中 `minio.event_token`/`webhook_arn` 的"env"注释写 `APPCLOUD__MINIO__*`，但实现只认 `MINIO__EVENT_TOKEN` / `MINIO__WEBHOOK_ARN`（见 §3.2）。
- 仅 `APPCLOUD__` 显式列出的键支持环境变量覆盖；HLS、trash、CORS、ws_bridge、upload.chunk_size/max_file_size/TTL 等只能改/挂载 YAML。
- 入口是 `main.go` 于模块根，没有 `cmd/app-cloud`；仓库根无 `go.work`，不能在根目录直接 `go run ./app-go/app-cloud`（`main.go` 头部注释的该示例已过时）。
- 文档解析是类型白名单（PDF/OOXML/markdown/HTML/文本/JSON/XML/YAML/图片 OCR）；视频不向量化；扫描版 PDF 依赖 OCR 配置；解析正文 >8MiB 永久 skip（不截断）；非白名单文件 `not_supported`。L1 摘要 best-effort（失败不影响入库）。语义检索/相似依赖 app-ts 已建的向量；没有 app-ts 时 503。
- 删除/替换的向量清理异步（outbox）；在 app-ts 短暂不可用时向量残留会在重试后消除；彻底删除则要求 app-ts 可达，否则保留软删行。
- HLS：`hls.enabled=true` 且 ffmpeg/ffprobe 可用才真正转码；缺失 ffprobe 退化为 copy-first（可能对非 H.264 失败）；`hls.abr` 多码率/缩略图/旧版本 GC 未纳入 HTTP happy 测试；`GET /hls` 缺失/非本人返回 200 `unsupported` 属有意设计（不枚举）。
- `/cloud/search` 是关键词搜索（FULLTEXT ngram 优先 + LIKE 回退，最多 50），不是语义/向量检索。
- 列表/搜索缓存是进程内 L1，跨副本与写后最多 TTL 收敛；不是强一致读。
- 多副本下必须统一 attest 与提取码加密 key；否则跨副本分享/回显随机失败。

**验证缺口（已核对，未声称已验证）**

- 真实 MySQL 8 行为：HTTP 套件跑在 SQLite 兼容驱动上；SQLite 不校验列宽/行值等 MySQL 约束（`extraction_code` 1406 与 tags 行值缺陷均由此漏过），此类语义由 DDL/宽度 guard、可选 `TestMigrateIdempotentAgainstRealMySQL` / `TestMigrateWidensLegacyExtractionCodeAgainstRealMySQL`（默认 Skip，需 `APPCLOUD_TEST_MYSQL_DSN`；先用 `db/system.sql` 建基础库）或真实环境验证。`extraction_code` 宽度修复后的最终 green journey 在**无加密 key**（PBKDF2 `p1:` 69 字符）路径跑通 163/163；带 key 的 `enc:v1:`（最长 66 字符）只有长度/加解密单测，未再整套重跑 bench。
- 真实网关/边缘：APISIX forward-auth、OpenResty 上传直连与 `auth_request`、公开分享直连、HLS `hls_token.lua` 播放、MinIO bucket policy 实际生效、预签名 URL 真可达性、限流/TLS 均不在 `go test` 内。
- 真实 Mongo + app-ts + pgvector 的端到端：解析→Mongo→ingest→向量→semantic 检索；HTTP happy 中 summary/similar/semantic/document-text/KG 用 in-memory 端口。`process/reprocess` 只验证出队任务。
- 后台定时行为（上传 deadline、trash 到期清扫、每日 reconciler、孤儿 auto-delete、HLS janitor/GC/重试提升、AI cleanup 重试、vector worker 认领/重试）没有端到端时钟测试。
- HLS ABR 多码率/master、eager 入队、MinIO 事件触发 eager 转码、旧版本 GC、token 过期后的 Lua 行为未测。
- 并发竞争/多副本租约竞争/性能结论只来自 bench 场景，不是单元测试；`media` / `journey` 结果以 [bench/README.md](bench/README.md) 的最终记录为准。
- 2026-12-21 本次交付时：`go test ./... -count=1` 在本机通过（全量 218 个 `Test*`；tests 包 168 个测试 0 skip，其中 HLS 真实 ffmpeg 7.1.1 运行；internal 50 个）；`go vet ./...` 干净。未在本机以 `-race` 运行（Windows 需 CGO 工具链，未列为本仓库标准验证）。

---

## 11. 相关文档

| 文档 | 内容 |
|---|---|
| [tests/README.md](tests/README.md) | 测试运行、harness（SQLite 兼容驱动/miniredis/fakeS3/fake pay）、74 路由 manifest 与契约、如何加路由、覆盖哲学、测试局限 |
| [bench/README.md](bench/README.md) | JMeter 场景（load/stress/concurrency/media/journey）、参数、断言、SLO、seed、清理、结果 |
| [ROUTE_COVERAGE.md](ROUTE_COVERAGE.md) | 逐接口覆盖审计：74 条路由每行的 HTTP 测试函数/深度、JMeter 场景/label/实测值、未压测原因与残留缺口 |
| [docs/architecture/architecture.md](../../docs/architecture/architecture.md) | 全局服务/端口/数据归属 |
| [docs/architecture/configuration.md](../../docs/architecture/configuration.md) | 配置与环境变量总则（`default.yaml` + `APPCLOUD__`） |
| [docs/architecture/openresty-edge.md](../../docs/architecture/openresty-edge.md) | 边缘路由、上传/公开分享/HLS 例外、限流 |
| [docs/kubernetes/components/app-cloud.md](../../docs/kubernetes/components/app-cloud.md) | K8s 部署（2 副本 + HPA、探针、Secret、资源） |
| [docs/deploy/README.md](../../docs/deploy/README.md) · [docs/deploy/quick-start.md](../../docs/deploy/quick-start.md) | 部署与快速开始 |
| [docs/reference/api.md](../../docs/reference/api.md) | API 总览/网关路径 |
| [AGENTS.md](../../AGENTS.md) | 仓库开发规范（数据归属、分层、配置边界） |
