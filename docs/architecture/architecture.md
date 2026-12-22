# 系统架构总览

用户端通过 OpenResty 和 APISIX 访问业务服务。app-user 验证身份，app-cloud 管理云盘文件，app-content 保存笔记、测验与白板，app-pay 处理订单和会员。管理台有独立的界面、API 和会话。

上传文档后，app-cloud 解析文件并跟踪处理进度，app-ts 将文本切块并写入 PostgreSQL 17 的 `mind_base_ts.cloud_drive_chunks`。问答时 app-ts 按用户权限和文件范围检索这些切块，再通过模型网关生成流式回答。笔记正文不会自动写入该索引。

## 请求路径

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
  ├──► app-user :8006  auth + settings（认证权威 + 用户偏好/头像；内置 MCP OAuth 2.1 AS：/oauth/* 与 /.well-known/*）
  ├──► app-cloud :8007     云盘权威（配额/分享/回收站/workspaces/文档解析/向量化状态机）
  ├──► app-content :8004（单端口 HTTPS）  note/quiz/board 三域合一
  ├──► app-pay :8002       Java 交易/会员（HTTPS-only，回环暴露）
  ├──► app-sandbox :8017   沙箱控制层（租约/配额/审计/产物；内部面 key-auth）
  └──► app-content-mcp :8019  内容域 MCP server（公开 /mcp、/mcp/keys/verify；API Key 与 OAuth 2.1 RS 并存）
```

服务间协作（多数不经 APISIX）：app-ts → app-content-mcp 仍可经容器网络直连 `http://app-content-mcp:8019/mcp` 走 MCP（服务模式 `apikey` + `X-Uid`，入站静态 key 或动态 Key；动态 Key 分两类来源：管理台/内部签发 API 签发的服务 Key（`callerType` 仅支持 service，`owner_uid` 为空）与用户在用户端 `/mcp/keys` 自助创建的个人 Key（`callerType=external`、`callerName=personal`、`boundUid=ownerUid=本人 uid`；app-user settings 经 `/settings/mcp/api-keys` 代理到 app-admin `/internal/mcp-keys/user/{uid}/*`，凭据 `MCP_KEY_USER_MANAGE_KEY`）。两类动态 Key 都由 app-content-mcp 以短缓存查询 app-admin `POST /internal/mcp-keys/verify`；同时 `/mcp` 与同端口 `POST /mcp/keys/verify` 已通过公开网关路径暴露（OpenResty 精确 location → APISIX `mcp_public`，无 forward-auth），凭据自检供内部与第三方使用，**OAuth 2.1**（app-user 作 AS、app-content-mcp 作 RS；`mbo_at_` Bearer 经 `/oauth/introspect` 校验，`mcp:tool:*` scope）与 API Key 并存，见 [MCP OAuth 2.1 授权](./mcp-oauth.md) 与 [MCP API Key 管理](../mcp-api-keys.md)。app-ts → app-sandbox 走 APISIX key-auth；**app-cloud → app-ts 直连内部 API（`/internal/cloud/document-text` 与 `/internal/rag/{ingest,delete,search}`，apikey 共享）**：云盘解析后的切块/embedding/向量写入/语义检索全部由 app-ts 提供；app-ts/app-go 各服务经内网直连 MySQL/Mongo/Redis/PostgreSQL(pgvector)/MinIO/Higress。

**管理台（不经主站 OpenResty/APISIX）**：UI `app-admin :3001` 与 API `app-admin-api :8016` 都仅回环；浏览器访问 UI，UI Nginx 同源代理 `/api`。API 直连共享 MySQL 读用户/分享元数据、只写 `cloud_shares` 审核 4 列，并拥有 `mcp_api_keys` 表（管理台/内部签发的 MCP API Key、用户自助个人 Key（`owner_uid` 标记）与内部摘要校验；app-user 经 `/settings/mcp/api-keys` 代理到其 `/internal/mcp-keys/user/:uid/*`，不直读写该表）；受控内容预览（Issue #154）经 app-cloud `GET /internal/cloud/admin-review/*`（Bearer 共享令牌）换取短时效内联授权，每次查看落 `admin_audit`。`app-cloud` 同时负责审核列 schema migration，但不代理 admin 查询。

开发模式（不跑 compose）下没有 OpenResty/APISIX：前端 dev server :3000 经 `next.config.ts` 的 rewrites 把 API 转发到 APISIX :9080（dev 网关），见 [getting-started.md](../development/getting-started.md)。

---

## 服务清单（docker-compose.yml）

下表区分容器端口与宿主机映射。默认主栈包含支付、管理台和沙箱，AI 网关与 Office 渲染需要单独启用。

| 服务 | 实现 | 容器端口 | 宿主端口（回环调试口） | Profile | 说明 |
|------|------|---------|---------|---------|------|
| app-ts | Node 22 + Fastify（`app-ts/`） | 8000 | 127.0.0.1:8000 | 默认（ts） | AI 域唯一实现：chat/agent/云盘文档 RAG/quiz AI/学术 agent 与科研 REST（沿用退役 Python backend 的端口） |
| app-user | Go + Gin（`app-go/app-user/`；原 auth/settings 合并） | 8006（auth/settings 单 listener） | 127.0.0.1:8006 | 默认（user） | 认证权威（APISIX forward-auth 后端）+ 用户偏好/头像（BYOK 已于 2026-10-07 退役）+ 内置 MCP OAuth 2.1 授权服务器（`/oauth/*`、AS metadata）+ 个人 MCP API Key 设置代理（`/settings/mcp/api-keys` → app-admin `/internal/mcp-keys/user/{uid}`） |
| app-cloud | Go + Gin（`app-go/app-cloud/`） | 8007 | 127.0.0.1:8007–8009 | 默认（cloud） | 云盘权威 + workspaces；解析/OCR/`cloud_vector_tasks` 状态机在 Go，**切块/embedding/向量写入/语义检索调用 app-ts（AI 核心）** |
| app-content | Go + Gin（`app-go/app-content/`；原 note/quiz/board 三服务合并） | 8004（单端口 HTTPS，三面共用） | 127.0.0.1:8004 | 默认（content；兼容 note/quiz/board） | 三域合一：笔记权威 + quiz 存储权威 + 板存储（HTTPS-only）；MCP 已合并为 app-content-mcp |
| app-content-mcp | Go + mcp-go（`app-go/app-content-mcp/`；原 board/note/quiz 三个 MCP server 合并） | 8019 | 127.0.0.1:8019 | 默认（content-mcp/full） | 内容域 MCP server：board 6 + note 4 + quiz 2 共 12 工具 + board resources/prompts（agent 用）；API Key 与 OAuth 2.1 Resource Server 并存（PRM、401 挑战、内省） |
| app-pay | Java 21 / Spring Boot 3（`app-pay/`） | 8002 | 127.0.0.1:8002 | pay | 交易/会员（HTTPS-only） |
| app-pay-test | 同 app-pay 镜像 | 8002 | 127.0.0.1:18002 | pay-test | 测试实例（强制 MOCK 渠道，整库隔离） |
| app-admin | Nginx 静态 SPA（配置 `frontend-admin/app-admin.conf`） | 80 | 127.0.0.1:3001 | 默认 / admin | 分享审核 UI；同源 `/api` 代理至 app-admin-api |
| app-admin-api | Go + Gin（`app-go/app-admin/`） | 8016 | 127.0.0.1:8016 | 默认 / admin | 直连共享 MySQL（只读用户/分享元数据 + 审核 4 列）+ 第二连接 app_pay（支付运营只读 + 补偿开通/退款复核）；代理沙箱管理面；不经 APISIX（详见 [app-admin/README.md](../../app-go/app-admin/README.md)） |
| app-sandbox | Go + Gin（`app-go/app-sandbox/`） | 8017 | 127.0.0.1:8017 | 默认 / sandbox / full | 沙箱控制层：租约复用、档位配额、审计、产物、准入与 sweeper；app-ts 经 APISIX `sandbox_internal` 调用，管理面仅 app-admin 可调 |
| opensandbox-server | OpenSandbox lifecycle server（Docker runtime） | 8080 | 127.0.0.1:8080 | 默认 / sandbox / full | 负责沙箱创建/执行/删除，挂载 Docker socket（单机可信环境）；生产 K8s 见 [deploy/k8s/40-sandbox](../../deploy/k8s/40-sandbox/README.md) |
| higress | Higress all-in-one | 8080 gw / 8001 console | 127.0.0.1:18080 / :18081 | ai | AI 网关：平台 LLM/embedding/rerank 出网统一入口 + 计量 |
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

使用 `docker compose config --services` 查看默认服务。指定 profile 后，Compose 会按该范围重新选择服务。启动顺序和可选能力见[部署指南](../deploy/README.md)。

## 请求路由（OpenResty → APISIX → 服务）

### OpenResty 边缘（`openresty/nginx.conf` + `locations.conf`；详见 [openresty-edge.md](./openresty-edge.md)）

- 80 / 443 两个 server 共用 `locations.conf`；443 用 `secrets/certs/openresty/` 自签开发证书（`scripts/gen-certs.sh` 的 `edge` 模式生成，仓库根 `secrets/` 整体 gitignore）；对 APISIX `https://apisix:9443` 校验其叶子（`proxy_ssl_verify on` + dev-CA）。
- **唯一 API 命名空间**：浏览器/SSR 只调用 `/mindbase/api/v1/*`（`frontendv2/lib/api/prefix.ts`）；`location ^~ /mindbase/api/v1/` 剥离前缀后转发 APISIX。`/mindbase/api/v1/internal/*` 在边缘直接 404（服务间端点只能经内网 APISIX 访问）。
- **OAuth 2.1 / MCP 公开面**：根 domain 的 `/.well-known/oauth-authorization-server`、`/.well-known/openid-configuration`（→ app-user）与 `/.well-known/oauth-protected-resource*`（→ app-content-mcp）直通 APISIX 且 `proxy_cache off`；`/mindbase/api/v1/mcp` 与 `/mindbase/api/v1/mcp/keys/verify` 用**精确** location（`proxy_buffering off`/`proxy_cache off`，MCP 读超时 3600s），`/mindbase/api/v1/oauth/` 前缀整体不缓存（令牌/客户端响应绝不缓存，burst 60）；同意页 `/oauth/authorize` 是 Next.js 页面（`location /` → frontend），属公开路由。详见 [openresty-edge.md](./openresty-edge.md) 与 [mcp-oauth.md](./mcp-oauth.md)。
- **页面路由（→ frontend）**：`/`、`/mindbase/`、`/mindbase/s/{cloud,notes,quiz}/…`、`/cloud/s/`、`/notes/shared/`、`/quiz/shared/` 等页面/公开分享页返回 SPA；匿名页面按 `public-page-cache.conf` 短缓存。
- **媒体/对象（→ MinIO）**：`/mindbase/api/v1/media/`（预签名 URL；写方法经 `upload_guard.lua` 校验会话与大小）、`/minio-proxy/`（legacy 预签名）、`/hls/`（`hls_token.lua` 查 Redis）、`/cloud-stream/`（X-Accel-Redirect 内部转发）。
- **直连（绕 APISIX，仅上传元数据）**：`/mindbase/api/v1/cloud/upload/*` 通过 `auth_request` 子请求向 app-user `/internal/auth/verify` 校验并注入 `X-Uid`/`X-Roles` 后直连 app-cloud:8007；上传字节走预签名直传 MinIO，不经过网关。**其余 `/cloud/*`（含旧 `/cloud/` 裸前缀）一律经 APISIX forward-auth。**
- **legacy 双用途（仅兼容旧客户端）**：`/notes`、`/quiz`、`/settings`、`/skills`、`/chat` 等旧前缀仍靠 `X-Requested-With: XMLHttpRequest` 区分页面/API；新代码不得依赖该头，统一走 `/mindbase/api/v1`。

### APISIX（standalone yaml：`apisix/apisix.yaml.template` 是唯一配置来源，启动时渲染为运行时 `conf/apisix.yaml`（必须以 `#END` 结尾）；无 etcd / Admin API / Dashboard；无 catch_all，未列举路径一律 404）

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
| `/mcp`、`/mcp/keys/verify`（**精确**，`mcp_public`，priority 60） | app-content-mcp:8019 | 无 forward-auth；RS 自验 API Key / OAuth 2.1 Bearer（保留 `X-Uid`，覆盖 `X-MCP-Public: 1` 并拒绝服务密钥） |
| `/oauth`、`/oauth/*`（`oauth_as_public`，priority 60） | app-user:8006（OAuth AS） | 无 forward-auth；app-user 自验会话 Bearer（同意页 JSON API）或 OAuth 客户端凭据；剥离客户端 `X-Uid`/`X-Roles` |
| `/.well-known/oauth-authorization-server`、`/.well-known/openid-configuration`（GET，`oauth_as_metadata`） | app-user:8006 | 公开 AS metadata（RFC 8414 及别名） |
| `/.well-known/oauth-protected-resource`、`/.well-known/oauth-protected-resource/*`（GET，`oauth_protected_resource_metadata`） | app-content-mcp:8019 | 公开 PRM（RFC 9728，根与 path 形式） |

forward-auth 统一调 app-user 的 `POST /internal/auth/verify` 宽验证 `Authorization: Bearer <session_token>`：无凭证放行（公有端点）、无效 401、有效则经 proxy-rewrite **剥离客户端伪造的 X-Uid/X-Roles** 后注入真实身份。**下游服务信任网关注入的头、不自验会话。** edge 侧唯一例外是 `/cloud/upload/*`（上传会话元数据，见上）；其余用户 API 全部经 APISIX。`/mcp`、`/mcp/keys/verify`、`/oauth/*` 与 metadata 是**无 forward-auth 的公开路由**：由 app-content-mcp 自验 MCP 凭据、app-user 自验会话/客户端凭据；其中 `/oauth/authorize` 的 GET/POST JSON API 使用 MindBase 会话 Bearer（不是 OAuth access token），同意页页面本身由 frontend 渲染。

---

## 数据归属（单一数据源）

| 数据 | 存储 | 所有者 / 说明 |
|------|------|------|
| 认证 9 表（users/user_tokens/user_oauth/user_profile/user_device/verification_codes/login_attempts/rbac_*） | MySQL `mind_base` | app-user（auth 域；schema 权威，CREATE-only） |
| MCP OAuth 3 表（oauth_clients/oauth_codes/oauth_tokens） | MySQL `mind_base` | app-user（auth 域，CREATE-only）；`oauth_clients` 只存 DCR 公开客户端，预注册客户端在配置；code/token 只存 SHA-256 摘要 |
| 笔记 3 表（notes/note_anchors/note_shares） | MySQL `mind_base` | app-content（note 域） |
| quiz 6 表（quiz_sets/quiz_submissions/quiz_answers/quiz_questions/quiz_task/quiz_task_answer） | MySQL `mind_base` | app-content（quiz 域） |
| 云盘 3 表（cloud_files/cloud_folders/cloud_shares）+ cloud_refs + workspaces/workspace_bindings | MySQL `mind_base` | app-cloud；`cloud_shares` 的 moderation 4 列由 app-admin 写（同库，审核即时生效） |
| 管理台 5 表（admin_user/admin_session/admin_audit/admin_invite/mcp_api_keys） | MySQL `mind_base` | app-admin 自有（仅 CREATE IF NOT EXISTS + 增量 AutoMigrate）；`mcp_api_keys.owner_uid` 标记用户自助个人 Key（NULL = 管理台/内部签发 Key）；app-user 只经内部接口代理管理，不直读写该表 |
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

没有中心配置；各服务独立配置。多数服务读项目根 `.env`（密钥/连接串，见 [.env.example](../../.env.example)），**app-ts 本地默认读 `app-ts/.env`**（容器仍由 compose `env_file` 注入根 `.env`）；普通配置在各自 YAML：

| 服务 | 配置入口 | 环境前缀 | 文档 |
|------|---------|---------|------|
| app-ts | `app-ts/src/config/`（`default.yaml` + 环境变量；`postgres:` + `vector:` 段落） | 无前缀 env + 共享 `MONGO__URI`/`REDIS__URL`/`POSTGRES__PASSWORD`/`AI_GATEWAY__*` | [app-ts 服务说明](../../app-ts/README.md) |
| app-user | `app-go/app-user/default.yaml`（服务根目录，embed；含 `auth.mcp_oauth`） | `APPAUTH__` / `APPSETTINGS__` | AGENTS.md §2.13；MCP OAuth 见 [mcp-oauth.md](./mcp-oauth.md) |
| app-content | `app-go/app-content/default.yaml`（服务根目录，embed；进程级 + 唯一 database 段 + quiz 参数） | `CONTENT__*`（数据源 `CONTENT__DATABASE__*`；旧 `APPBOARD__`/`APPNOTE__`/`APPQUIZ__` 兼容） | AGENTS.md §2.15 |
| 其余 app-go 服务 | `internal/config/default.yaml`（embed）← env 覆盖 | `APPCLOUD__`/`APPADMIN__`/`SANDBOX__` | AGENTS.md §2.14-2.21 |
| app-pay | `application.yaml` + docker/test profile（Flyway 管 schema） | `PAY_*` / `ALIPAY_*` | [app-pay/README.md](../../app-pay/README.md) |
| app-admin | `default.yaml`（嵌入）+ config 覆盖层 | `APPADMIN__`（含 `APPADMIN__PAY_*` / `APPADMIN__PAY__*`） | [app-admin/README.md](../../app-go/app-admin/README.md) |
| app-sandbox | `default.yaml`（嵌入）+ config 覆盖层 | `SANDBOX__`（DB 走共享 `RDBMS__URL` 或 `SANDBOX__DATABASE__DSN`） | [app-sandbox/README.md](../../app-go/app-sandbox/README.md) |
| app-content-mcp（内容域 MCP） | 代码内默认值（无 embed YAML，少量 env） | `CONTENTMCP__`（三域共用一份配置；OAuth 为 `CONTENTMCP__OAUTH__*`） | [app-content-mcp/README.md](../../app-go/app-content-mcp/README.md) |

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
