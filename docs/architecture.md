# 系统架构总览

> 本文是全系统的架构地图：服务清单、端口、请求路由、数据归属。改动了 compose / APISIX / OpenResty 后请同步更新本文。

MindBase 是多服务系统：**app-ts**（Node 22/Fastify，AI 域：chat/agent/云盘 RAG/quiz AI/skills/学术 agent 与科研 REST）、一组 **app-go** Go 微服务（**app-user**〔auth/settings 合并〕、**app-content**〔note/quiz/board 三域合并〕、app-cloud、app-admin、app-sandbox 各域权威）、**app-pay**（Java Spring Boot 交易/会员）、一个 Next.js 前端（`frontendv2/`）、分享审核与沙箱运维入口 **app-admin**（Nginx UI，:3001 回环）+ **app-admin-api**（Go API，:8016 回环）、沙箱执行链 **app-sandbox**（Go 控制层，:8017）+ **opensandbox-server**（OpenSandbox lifecycle），以及一组基础设施容器。

> **2026-12 能力边界（B 站域移除）**：系统收敛为 **笔记 / 云盘 / 科研 / 聊天（仅云盘与会话文档检索）/ quiz / 技能 / 管理台 / 支付**。
> 收藏夹、视频 ASR、视频向量化、知识图谱（图数据库 + 图谱存储服务）、知识盲区、收藏夹出题、定时出题执行器及其数据已直接删除；
> 向量库为 **PostgreSQL 17 + pgvector**（库 `mind_base_ts`，表 `cloud_drive_chunks`；Milvus 已于 2026-12 退役）。详见 [plan/1.0.23-DropBilibili](../plan/1.0.23-DropBilibili/README.md)。

> ⚠️ **Python backend（`app/`）已于 2026-10-06 彻底退役**：compose 无 backend 服务、APISIX 无 backend upstream 与 catch_all 兜底（未列举路径一律 404，新端点必须显式加路由）。退役过程见 [python-decommission.md](archive/python-decommission.md)。

```
浏览器 / 移动端
  │  只调用统一命名空间 /mindbase/api/v1/*（frontendv2/lib/api/prefix.ts）
  ▼
OpenResty :80 / :443（TLS 终止 + 负载均衡 + 页面/媒体缓存）
  │  location ^~ /mindbase/api/v1/ → 剥离前缀 → https://apisix:9443
  ├── /mindbase/api/v1/media/、/minio-proxy/、/hls/、/cloud-stream/ ──► MinIO :9000（预签名 + 缓存；hls_token.lua / upload_guard.lua）
  ├── /mindbase/api/v1/cloud/upload/* ─ auth_request ──► app-cloud :8007（仅上传会话元数据；字节走预签名直传 MinIO）
  ├── /mindbase/s/{cloud,notes,quiz}/…、/cloud/s/、/notes/shared/、/quiz/shared/ ──► frontend（公开分享页 SSR）
  └── 其余页面 / 静态资源 ──► frontend
  ▼
APISIX :9080 / :9443（鉴权 + 路由 + 限流；standalone，运行时真值 = 启动时渲染的 conf/apisix.yaml）
  │ forward-auth: 调 app-user（auth 路由）/internal/auth/verify，注入 X-Uid / X-Roles
  │ key-auth:     服务间端点（/internal/note|board|quiz|settings|sandbox/* 等）
  │
  ├──► app-ts :8000        AI 域（chat/agent/云盘 RAG/quiz AI/skills/科研）
  ├──► app-user :8006  auth + settings（认证权威 + 用户偏好/头像）
  ├──► app-cloud :8007     云盘权威（配额/分享/回收站/workspaces/文档解析/向量化状态机）
  ├──► app-content :8004（单端口 HTTPS）  note/quiz/board 三域合一
  ├──► app-pay :8002       Java 交易/会员（HTTPS-only，回环暴露）
  └──► app-sandbox :8017   沙箱控制层（租约/配额/审计/产物；内部面 key-auth）
```

服务间协作（不经 APISIX）：app-ts → app-content-mcp 走 MCP、→ app-sandbox 走 APISIX key-auth；**app-cloud → app-ts 直连内部 API（`/internal/cloud/document-text` 与 `/internal/rag/{ingest,delete,search}`，apikey 共享）**：云盘解析后的切块/embedding/向量写入/语义检索全部由 app-ts 提供；app-ts/app-go 各服务经内网直连 MySQL/Mongo/Redis/PostgreSQL(pgvector)/MinIO/Higress。

**管理台（不经主站 OpenResty/APISIX）**：UI `app-admin :3001` 与 API `app-admin-api :8016` 都仅回环；浏览器访问 UI，UI Nginx 同源代理 `/api`。API 直连共享 MySQL 读用户/分享元数据、只写 `cloud_shares` 审核 4 列；受控内容预览（Issue #154）经 app-cloud `GET /internal/cloud/admin-review/*`（Bearer 共享令牌）换取短时效内联授权，每次查看落 `admin_audit`。`app-cloud` 同时负责审核列 schema migration，但不代理 admin 查询。

开发模式（不跑 compose）下没有 OpenResty/APISIX：前端 dev server :3000 经 `next.config.ts` 的 rewrites 把 API 转发到 APISIX :9080（dev 网关），见 [getting-started.md](getting-started.md)。

---

## 服务清单（docker-compose.yml）

默认 profile（裸 `docker compose up -d`）即启动**全栈**；其余 profile 是在全栈之上追加或单独启用。

| 服务 | 实现 | 容器端口 | 宿主端口（回环调试口） | Profile | 说明 |
|------|------|---------|---------|---------|------|
| app-ts | Node 22 + Fastify（`app-ts/`） | 8000 | 127.0.0.1:8000 | 默认（ts） | AI 域唯一实现：chat/agent/云盘文档 RAG/quiz AI/学术 agent 与科研 REST（沿用退役 Python backend 的端口） |
| app-user | Go + Gin（`app-go/app-user/`；原 auth/settings 合并） | 8006（auth/settings 单 listener） | 127.0.0.1:8006 | 默认（user） | 认证权威（APISIX forward-auth 后端）+ 用户偏好/头像（BYOK 已于 2026-10-07 退役） |
| app-cloud | Go + Gin（`app-go/app-cloud/`） | 8007 | 127.0.0.1:8007 | 默认（cloud） | 云盘权威 + workspaces；解析/OCR/`cloud_vector_tasks` 状态机在 Go，**切块/embedding/向量写入/语义检索调用 app-ts（AI 核心）** |
| app-content | Go + Gin（`app-go/app-content/`；原 note/quiz/board 三服务合并） | 8004（单端口 HTTPS，三面共用） | 127.0.0.1:${APP_CONTENT_PORT:-8004} | 默认（content；兼容 note/quiz/board） | 三域合一：笔记权威 + quiz 存储权威 + 板存储（HTTPS-only）；MCP 已合并为 app-content-mcp |
| app-content-mcp | Go + mcp-go（`app-go/app-content-mcp/`；原 board/note/quiz 三个 MCP server 合并） | 8019 | 127.0.0.1:${APP_CONTENT_MCP_PORT:-8019} | 默认（content-mcp/full） | 内容域 MCP server：board 6 + note 4 + quiz 2 共 12 工具 + board resources/prompts（agent 用） |
| app-pay | Java 21 / Spring Boot 3（`app-pay/`） | 8002 | 127.0.0.1:8002 | pay | 交易/会员（HTTPS-only） |
| app-pay-test | 同 app-pay 镜像 | 8002 | 127.0.0.1:18002 | pay-test | 测试实例（强制 MOCK 渠道，整库隔离） |
| app-admin | Nginx 静态 SPA（配置 `frontend-admin/app-admin.conf`） | 80 | 127.0.0.1:3001 | 默认 / admin | 分享审核 UI；同源 `/api` 代理至 app-admin-api |
| app-admin-api | Go + Gin（`app-go/app-admin/`） | 8016 | 127.0.0.1:8016 | 默认 / admin | 直连共享 MySQL（只读用户/分享元数据 + 审核 4 列）+ 第二连接 app_pay（支付运营只读 + 补偿开通/退款复核）；代理沙箱管理面；不经 APISIX（详见 [app-admin.md](app-admin.md)） |
| app-sandbox | Go + Gin（`app-go/app-sandbox/`） | 8017 | 127.0.0.1:${APP_SANDBOX_PORT:-8017} | sandbox / full | 沙箱控制层：租约复用、档位配额、审计、产物、准入与 sweeper；app-ts 经 APISIX `sandbox_internal` 调用，管理面仅 app-admin 可调 |
| opensandbox-server | OpenSandbox lifecycle server（Docker runtime） | 8080 | 127.0.0.1:${OPEN_SANDBOX_PORT:-8080} | sandbox / full | 负责沙箱创建/执行/删除，挂载 Docker socket（单机可信环境）；生产 K8s 见 [deploy/k8s/40-sandbox](../deploy/k8s/40-sandbox/README.md) |
| higress | Higress all-in-one | 8080 gw / 18081 console | 127.0.0.1:18080 / :18081 | ai | AI 网关：平台 LLM/embedding/rerank 出网统一入口 + 计量 |
| frontend | Next.js 16（`frontendv2/`） | 3000 | `3000`（compose 字面量） | 默认（standalone） | 用户端 SPA（standalone 构建） |
| openresty | openresty/openresty:1.27.1.2-alpine | 80 / 443 | 80 / 443 | 默认（standalone） | 统一入口：TLS、负载均衡（APISIX upstream）、页面/接口分发、多级缓存 + 软 purge；业务 API → APISIX |
| apisix | atoncooper/mind-base-apisix（stock 3.20） | 9080 / 9443 | 无宿主端口（仅容器网络；调试 `docker compose exec apisix`） | 默认（standalone yaml） | API 网关：forward-auth / key-auth / 路由 / 限流；运行时配置 = 启动时渲染的 `conf/apisix.yaml`（模板在 git 内），无 etcd/Admin API/Dashboard，改配置=改模板+重建容器 |
| mysql | mysql:8.4 | 3306 | 127.0.0.1:3306 | 始终 | 主库 `mind_base`（`db/system.sql` 初始化） |
| mongo | mongo:7 | 27017 | 127.0.0.1:27017 | 始终 | 库 `mind_base`（Go 服务 + 共享集合）与 `mind_base_ts`（app-ts 自有） |
| redis | redis:7 | 6379 | 127.0.0.1:6379 | 始终 | 限流/验证码/quota/分享缓存/云盘事件通知 |
| postgres | pgvector/pgvector:pg17 | 5432 | 127.0.0.1:5432 | 默认（`""` / storage / full） | 向量库：PostgreSQL 17 + pgvector，库 `mind_base_ts`、表 `cloud_drive_chunks`；仅 `hostssl`（dev CA，SAN=postgres） |
| minio | MinIO | 9000 / 控制台 9001 | 127.0.0.1:9001 | 默认（standalone） | 云盘对象 `drive-videos` / 技能 zip / 壁纸 |
| app-pay-mysql | mysql:8.4 | 3306 | 127.0.0.1:3307 | 默认（pay） | 交易库 `app_pay` |
| app-pay-test-mysql | mysql:8.4 | 3306 | 127.0.0.1:18306 | pay-test | 测试库 `app_pay_test` |
| redis-commander / mongo-express | — | 8081 | 127.0.0.1:8081 / 127.0.0.1:8082（BasicAuth） | tools | 仅本机调试 |

profile 汇总：

| 命令 | 启动范围 |
|------|---------|
| `docker compose up -d` | 全栈（frontend/openresty/apisix/全部存储/app-ts/app-user/app-cloud/app-content/app-admin(+api)/app-content-mcp/app-pay(+独立 MySQL)） |
| `--profile ai` | + higress（AI 出网网关；平台 AI 流量强依赖，生产必开） |
| `--profile pay` | + app-pay |
| `--profile pay-test` | + app-pay-test（测试实例） |
| `--profile admin` | + app-admin（默认 profile 已含） |
| `--profile full` | 全部以上（含 tools 管理界面） |
| `--profile tools` | redis-commander / mongo-express |

（`standalone`/`storage`/`ts`/`user`/`content`/`cloud`/`note`/`quiz`/`board` 等单域 profile 用于在最小集合上单独操作某个服务；`--profile note|quiz|board` 保留以联动对应 `*-mcp`，`--profile content` 为内容域单域；裸 `up` 已含全部默认服务。）

另有一个历史 compose：`docker-compose.daytona.yml`（旧 Daytona 代码沙箱方案，已由 `app-sandbox` + OpenSandbox 取代，仅作存档；当前沙箱已纳入默认 compose：`app-sandbox` + `sandbox-tls` + `opensandbox-server`）。

---

## 请求路由（OpenResty → APISIX → 服务）

### OpenResty 边缘（`openresty/nginx.conf` + `locations.conf`；详见 [openresty-edge.md](openresty-edge.md)）

- 80 / 443 两个 server 共用 `locations.conf`；443 用 `secrets/certs/openresty/` 自签开发证书（`scripts/gen-certs.sh` 的 `edge` 模式生成，仓库根 `secrets/` 整体 gitignore）；对 APISIX `https://apisix:9443` 校验其叶子（`proxy_ssl_verify on` + dev-CA）。
- **唯一 API 命名空间**：浏览器/SSR 只调用 `/mindbase/api/v1/*`（`frontendv2/lib/api/prefix.ts`）；`location ^~ /mindbase/api/v1/` 剥离前缀后转发 APISIX。`/mindbase/api/v1/internal/*` 在边缘直接 404（服务间端点只能经内网 APISIX 访问）。
- **页面路由（→ frontend）**：`/`、`/mindbase/`、`/mindbase/s/{cloud,notes,quiz}/…`、`/cloud/s/`、`/notes/shared/`、`/quiz/shared/` 等页面/公开分享页返回 SPA；匿名页面按 `public-page-cache.conf` 短缓存。
- **媒体/对象（→ MinIO）**：`/mindbase/api/v1/media/`（预签名 URL；写方法经 `upload_guard.lua` 校验会话与大小）、`/minio-proxy/`（legacy 预签名）、`/hls/`（`hls_token.lua` 查 Redis）、`/cloud-stream/`（X-Accel-Redirect 内部转发）。
- **直连（绕 APISIX，仅上传元数据）**：`/mindbase/api/v1/cloud/upload/*` 通过 `auth_request` 子请求向 app-user `/internal/auth/verify` 校验并注入 `X-Uid`/`X-Roles` 后直连 app-cloud:8007；上传字节走预签名直传 MinIO，不经过网关。**其余 `/cloud/*`（含旧 `/cloud/` 裸前缀）一律经 APISIX forward-auth。**
- **legacy 双用途（仅兼容旧客户端）**：`/notes`、`/quiz`、`/settings`、`/skills`、`/chat` 等旧前缀仍靠 `X-Requested-With: XMLHttpRequest` 区分页面/API；新代码不得依赖该头，统一走 `/mindbase/api/v1`。

### APISIX（standalone yaml：`apisix/apisix.yaml.template` 是唯一配置来源，启动时渲染为运行时 `conf/apisix.yaml`（必须以 `#END` 结尾）；无 etcd / Admin API / Dashboard；模板含 35 条路由、无 catch_all，未列举路径一律 404）

> 下表是 OpenResty 剥离 `/mindbase/api/v1` 前缀后、APISIX 内部匹配的裸路径；客户端实际请求为 `/mindbase/api/v1/<path>`。legacy 裸前缀仍可直接访问（兼容面，新代码不要用）。

| 路由（前缀，APISIX 内部） | 上游 | 鉴权 |
|--------------|------|------|
| `/auth` `/auth/*` | app-user:8006（auth 路由） | 自校验 Bearer + 限流 |
| `/chat/ask/agent/stream` `/chat/ask/stream` `/chat/sessions*` `/chat/history*` `/chat/board/complete` `/chat/documents` | app-ts | forward-auth → `X-Uid`/`X-Roles` |
| `/chat/search` | app-ts（`chat_search_ts`，priority 55） | forward-auth（云盘/会话文档检索） |
| `/skills` `/skills/*` | app-ts（`skills_ts`，priority 55） | forward-auth |
| `/notes*` | app-content:8004（note 面） | forward-auth（`/notes/shared/{token}` 宽验证免登录） |
| `/quiz/*`（history/错题/导出/分享/详情） | app-content:8004（quiz 面，priority 50） | forward-auth |
| `/quiz/generate` `/quiz/generate-from-summary` `/quiz/submit` | app-ts（priority 100/110 压过 quiz_user） | forward-auth |
| `/cloud` `/cloud/*` | app-cloud（edge 例外：`/cloud/upload/*` 由 OpenResty auth_request 直连） | forward-auth |
| `/workspaces*` | app-cloud（`workspaces_user`） | forward-auth |
| `/notes*` 之外的 `/internal/note/*` `/internal/board/*` `/internal/quiz/*` | app-content（note/board/quiz 三面） | key-auth（MCP/服务间） |
| `/preferences*` `/avatar/*` | app-user:8006（settings 路由；`prefs_avatar_user`） | forward-auth |
| `/pay/*` | app-pay（https） | forward-auth（`/pay/callback/*` 免登录渠道验签） |
| `/internal/pay/*` | app-pay（https） | key-auth |
| `/board/*` | app-content:8004（board 面，https） | forward-auth（OPTIONS 预检免鉴权） |
| `/academic` `/academic/*` | app-ts（`academic_ts`，priority 55） | forward-auth（科研工作台 REST；uid 由网关注入） |
| `/internal/sandbox/*` | app-sandbox | key-auth（app-ts 执行面；管理面 `/internal/admin/*` 不经网关） |

forward-auth 统一调 app-user 的 `POST /internal/auth/verify` 宽验证 `Authorization: Bearer <session_token>`：无凭证放行（公有端点）、无效 401、有效则经 proxy-rewrite **剥离客户端伪造的 X-Uid/X-Roles** 后注入真实身份。**下游服务信任网关注入的头、不自验会话。** edge 侧唯一例外是 `/cloud/upload/*`（上传会话元数据，见上）；其余用户 API 全部经 APISIX。

---

## 数据归属（单一数据源）

| 数据 | 存储 | 所有者 / 说明 |
|------|------|------|
| 认证 9 表（users/user_tokens/user_oauth/user_profile/user_device/verification_codes/login_attempts/rbac_*） | MySQL `mind_base` | app-user（auth 域；schema 权威，CREATE-only） |
| 笔记 3 表（notes/note_anchors/note_shares） | MySQL `mind_base` | app-content（note 域） |
| quiz 6 表（quiz_sets/quiz_submissions/quiz_answers/quiz_questions/quiz_task/quiz_task_answer） | MySQL `mind_base` | app-content（quiz 域） |
| 云盘 3 表（cloud_files/cloud_folders/cloud_shares）+ cloud_refs + workspaces/workspace_bindings | MySQL `mind_base` | app-cloud；`cloud_shares` 的 moderation 4 列由 app-admin 写（同库，审核即时生效） |
| 管理台 3 表（admin_user/admin_session/admin_audit） | MySQL `mind_base` | app-admin 自有（仅 CREATE IF NOT EXISTS） |
| 沙箱控制层 5 表（sandbox_lease/sandbox_execution/sandbox_artifact/sandbox_usage_daily/sandbox_audit） | MySQL `mind_base`（随共享 `RDBMS__URL`，可用 `SANDBOX__DATABASE__DSN` 覆盖） | app-sandbox（AutoMigrate，schema 权威）；产物对象在 MinIO |
| 用户偏好（user_preferences） | MySQL `mind_base` | app-user（settings 域；BYOK 三表已于 2026-10-07 退役删除） |
| 板元数据（board 表，AutoMigrate） | MySQL `mind_base` | app-content（board 域） |
| quiz 题目正文 / 板正文 | Mongo `mind_base`（`quiz_questions`/`board_documents`） | app-content（quiz/board 域）写 |
| 聊天会话/消息、会话总结、云盘向量账本、技能元数据、会话文档 | Mongo `mind_base_ts` | app-ts 自有库（旧 Python 聊天历史不迁移） |
| 向量 | PostgreSQL 17 + pgvector（库 `mind_base_ts`：表 `cloud_drive_chunks`，1024 维，默认精确检索/可选 HNSW） | app-ts（唯一写/查方，仅云盘文档；app-cloud 经 M2M 触发入库与检索） |
| 文件（云盘/技能 zip/壁纸） | MinIO | 预签名 URL 经 `/minio-proxy/` 同源访问 |
| 限流/验证码/quiz quota/分享缓存/云盘事件通知 | Redis | app-user（auth 域）/ app-content（quiz 域）/ app-ts；app-content board 面缓存用 db 2 |
| 订单/会员/支付事件/回调流水/SKU/job lock | MySQL `app_pay`（Flyway 迁移） | app-pay 独有；app-admin 经第二连接只读共享 + 补偿开通（唯一资金写），退款复核经 app-pay internal 端点 |
| 桌面端全部数据 | 本机 SQLite | 独立仓库 [mind-base-desktop](https://github.com/atoncooper/mind-base-desktop) 完全本地，不经网络后端 |

## 配置体系

没有中心配置；各服务独立配置。多数服务读项目根 `.env`（密钥/连接串，见 [.env.example](../.env.example)），**app-ts 本地默认读 `app-ts/.env`**（容器仍由 compose `env_file` 注入根 `.env`）；普通配置在各自 YAML：

| 服务 | 配置入口 | 环境前缀 | 文档 |
|------|---------|---------|------|
| app-ts | `app-ts/src/config/`（`default.yaml` + 环境变量；`postgres:` + `vector:` 段落） | 无前缀 env + 共享 `MONGO__URI`/`REDIS__URL`/`POSTGRES__PASSWORD`/`AI_GATEWAY__*` | [app-ts/AGENTS.md](../app-ts/AGENTS.md) |
| app-user | `app-go/app-user/default.yaml`（服务根目录，embed） | `APPAUTH__` / `APPSETTINGS__` | AGENTS.md §2.13 |
| app-content | `app-go/app-content/default.yaml`（服务根目录，embed；进程级 + 唯一 database 段 + quiz 参数） | `CONTENT__*`（数据源 `CONTENT__DATABASE__*`；旧 `APPBOARD__`/`APPNOTE__`/`APPQUIZ__` 兼容） | AGENTS.md §2.15 |
| 其余 app-go 服务 | `internal/config/default.yaml`（embed）← env 覆盖 | `APPCLOUD__`/`APPADMIN__`/`SANDBOX__` | AGENTS.md §2.14-2.21 |
| app-pay | `application.yaml` + docker/test profile（Flyway 管 schema） | `PAY_*` / `ALIPAY_*` | [app-pay.md](app-pay.md) |
| app-admin | `default.yaml`（嵌入）+ config 覆盖层 | `APPADMIN__`（含 `APPADMIN__PAY_*` / `APPADMIN__PAY__*`） | [app-admin.md](app-admin.md) |
| app-sandbox | `default.yaml`（嵌入）+ config 覆盖层 | `SANDBOX__`（DB 走共享 `RDBMS__URL` 或 `SANDBOX__DATABASE__DSN`） | [features.md](features.md) §5 / [academic-agent.md](academic-agent.md) §沙箱 |
| app-content-mcp（内容域 MCP） | 代码内默认值（无 embed YAML，少量 env） | `CONTENTMCP__`（三域共用一份配置） | [app-content-mcp.md](app-content-mcp.md) |

AI 出网统一走 Higress 网关（`AI_GATEWAY__*`，见 AGENTS.md §2.10）；供应商 key 只在网关与 `.env`，不进代码与日志。

## app-ts 内部架构

```
src/
  index.ts             薄启动器（进程启动）
  bootstrap/           组合根：全部 DI 装配（数据端口→RAG→tools→agents→harness→HTTP）
  transport/           网络边界：http/server+routes、sse.ts 帧协议、grpc.ts、internal-client
  services/            业务编排（chat/quiz/云盘 RAG/session-summary/skills/office…）
  {agent,tools,harness}/  agent 编排（main + note/code/quiz/board 子 agent）+ 工具层 + 门面
  rag/                 RAG 包（chunk/embed/rerank/rrf/pgvector 适配，仅云盘文档）
  repository/          契约在根目录，实现按 memory/ mongo/ grpc/ 归位
  config/              配置加载；prompts/*.md = agent 提示词；test/ = vitest 离线单测
```

请求链路（问答）：`POST /chat/ask/agent/stream` → admission（会员加权排队）→ ChatService → AgentHarness → ReAct loop（工具并发执行）→ SSE（route/chunk/reasoning/step/sources/done/error）。

## CI/CD（.github/workflows）

| Workflow | 范围 | 内容 |
|----------|------|------|
| ci-frontend | `frontendv2/**` | tsc --noEmit + ESLint + next build |
| ci-app-ts | `app-ts/**` | typecheck + vitest |
| ci-app-user / ci-app-content | 对应 Go 服务 | gofmt / vet / test / build（app-user 合并原 auth/settings、app-content 合并原 note/quiz/board 测试面；app-cloud 与 app-sandbox 目前无独立 workflow，依赖本地构建与 compose 验证） |
| ci-app-pay | `app-pay/**` | mvn test（纯 JUnit，无外部 DB） |
| ci-app-admin | app-go/app-admin | gofmt / vet / test / build |
| ci-frontend-admin | frontend-admin | tsc --noEmit + vite build |
| docker-build | push main / tag | 构建并发布镜像到 Docker Hub（`atoncooper/mind-base-*`：frontend/app-user/app-content/app-cloud/app-ts/app-content-mcp/certgen/minio/app-admin/app-admin-ui/app-pay；需仓库 secrets `DOCKERHUB_USERNAME`/`DOCKERHUB_TOKEN`；app-sandbox 尚未纳入） |
