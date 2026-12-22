# app-user — 认证与用户设置服务（Go）

MindBase 的用户域服务：邮箱密码/验证码/Google OAuth 登录、会话 token、账户安全、用户偏好与头像、Coding Plan / 用户 MCP 设置、个人 MCP API Key 代理等。它是网关 forward-auth 的认证权威，并通过 `/internal/auth/verify` 向 APISIX 提供身份校验。

## 端口与入口

- 容器内端口：`8006`（auth 与 settings 共用单 listener）；`/health` 为健康探针。
- 对外不直接暴露；Compose 仅映射 `127.0.0.1:8006` 供本机调试，生产经 OpenResty/APISIX 访问。

## 部署

- Compose：根目录 `docker compose up -d app-user`（默认主栈已包含）；健康检查 `curl -sk https://127.0.0.1:8006/health`。
- K8s：由 `deploy/k8s/30-apps/app-user.yaml` 部署；Secret/ConfigMap 与前置见 [app-user 部署](../../docs/kubernetes/components/app-user.md)。
- 关键配置：数据库 DSN（`RDBMS__URL`，清单会派生 `APPAUTH__RDBMS__URL`/`APPSETTINGS__RDBMS__URL`）、`APISIX_CONSUMER_KEY`、`REDIS__URL`、`MONGO__URI`、`SECURITY__API_KEY_ENCRYPTION_KEY_FILE`、`AI_GATEWAY__API_KEY`。
- 用户端登录：`.env` 填 `EMAIL__API_KEY`，或在 `default.yaml` 启用 Google 并填 `GOOGLE__CLIENT_ID`/`GOOGLE__CLIENT_SECRET`；发件人/Google 启用与回调在 `default.yaml` 配置；详见 [quick-start](../../docs/deploy/quick-start.md) 与 [configuration](../../docs/architecture/configuration.md)。

## OAuth 2.1 授权服务器（MCP OAuth AS）

app-user 内置给公开 MCP 端点（app-content-mcp，resource = `https://<origin>/mindbase/api/v1/mcp`）使用的 **OAuth 2.1 授权服务器**（`auth.mcp_oauth`）。它只负责签发/内省/撤销不透明 access token；MCP 请求由 app-content-mcp 作为 Resource Server 通过 RFC 7662 内省校验（API Key 鉴权继续并存）。注意：这是**入站** OAuth AS，与 `settings.mcp.oauth`（平台出站连接第三方 MCP 的客户端）无关。完整协议与部署说明见 [docs/architecture/mcp-oauth.md](../../docs/architecture/mcp-oauth.md)。

### 端点

公开 origin 默认 `https://localhost`；API base 默认 `https://localhost/mindbase/api/v1`。metadata 在根 domain，其余在 API base 下（经 OpenResty/APISIX 的 `/mindbase/api/v1/*`）：

| 方法 | 路径 | 鉴权 | 说明 |
|------|------|------|------|
| GET | `/.well-known/oauth-authorization-server`（根 domain） | 无 | RFC 8414 元数据（issuer、各端点、12 个 scope、grant 等）；`Cache-Control: no-store` |
| GET | `/.well-known/openid-configuration`（根 domain） | 无 | 同一元数据的别名 |
| POST | `/oauth/register`（API base 下，下同） | 无 | RFC 7591 DCR：只注册公开 PKCE 客户端（`token_endpoint_auth_method=none`、无 secret）；默认 `authorization_code`，可加 `refresh_token`；拒绝 `client_credentials` 与机密客户端 |
| GET | `/oauth/authorize` | **MindBase 会话 Bearer** | 同意页调用的 JSON 检查接口：校验并返回 client_name / scopes / redirect_uri / state / resource |
| POST | `/oauth/authorize` | **MindBase 会话 Bearer** | 同意页决定接口：body 为授权参数 + `decision=approve\|deny`，返回 `{"redirect_uri":"..."}`（带 code 或 error=access_denied + state） |
| POST | `/oauth/token` | OAuth 客户端认证 | `authorization_code`（必带 PKCE `code_verifier`）/ `refresh_token` / `client_credentials` |
| POST | `/oauth/introspect` | OAuth 客户端认证（仅 `can_introspect=true`） | RFC 7662 内省；资源服务器客户端自动具备权限；未知/过期/撤销/refresh token 返回 `{"active":false}` |
| POST | `/oauth/revoke` | OAuth 客户端认证 | RFC 7009 撤销（仅撤销属于该客户端的 access 或 refresh token；未知/他人 token 静默 200） |

授权同意页本身是 frontendv2 的页面 `GET https://<origin>/oauth/authorize`（根路径，不是 app-user 路由，也不是 API base 下的 `/oauth/authorize`）：`route-guard` 已将其设为公开路由；未登录时页内弹出登录框并保留授权 query；登录后经 `GET {API base}/oauth/authorize` 加载信息，用户点「允许授权」/「拒绝」后经 `POST {API base}/oauth/authorize` 拿到回调 URL 并跳转。

### 流程与客户端

- **授权码 + PKCE（S256 必填）**：`response_type=code`、`redirect_uri` 精确匹配（客户端只注册 1 个回调时可省略）、`state`（≤512）、`code_challenge`（32 字节摘要的 43 字符 base64url）、`resource`（可选，若提供须等于配置的 MCP resource）；授权码 `mbo_ac_` 一次性、默认 10 分钟，DB 只存 SHA-256 摘要。换 token 时校验 code 归属/未用/未过期、redirect_uri、PKCE `code_verifier`（43–128 字符）、可选收窄 scope/resource；PKCE 错误不会消耗 code。成功返回 `{access_token:"mbo_at_...", token_type:"Bearer", expires_in:3600, refresh_token:"mbo_rt_...", scope}`（`refresh_token` 仅在客户端 `grant_types` 含 `refresh_token` 时返回；DCR 须显式申请）；换 token 时还校验授权用户仍为 active。
- **refresh_token**：仅 `authorization_code` grant 且客户端 `grant_types` 含 `refresh_token` 时签发；`refresh_token` 单次使用并轮换——旧 token 行原子置 `revoked_at`（旧 access+旧 refresh 立即失效），签发新 access+新 refresh；重放旧 refresh → `invalid_grant`；可传原 scope 子集与匹配的 resource；要求授权用户仍为 active。默认 refresh 30 天、access 1 小时（可配置，refresh TTL 须 ≥ access TTL）。
- **client_credentials**：仅**预注册机密客户端**（`client_secret_basic`/`client_secret_post`，DCR 无法获得）；无 refresh token；`scope` 省略 = 客户端全部允许 scope；`resource` 省略 = 默认 MCP resource；`bound_uid` 设置时 acting uid 固定为该 uid，否则 token 无 uid、调用方每次调 MCP 必须带正整数 `X-Uid`。
- **DCR**：匿名开放（受网关限流）；`redirect_uris` 1..10（https 或 loopback http）、`grant_types` 仅授权码/刷新、`response_types` 仅 `code`、`token_endpoint_auth_method` 仅 `none`；`scope` 缺省 = 全部 12 个工具 scope；响应 201 含 `client_id`（`mbo_cli_` + 24 hex），不含 secret / registration_access_token，不支持更新/删除。设 `APPAUTH__MCP_OAUTH__DCR_ENABLED=false` 可关闭（metadata 不再含 `registration_endpoint`）。
- **内省**：HTTP Basic 或 form 认证；只允许 `can_introspect=true` 的机密客户端（否则 403 `unauthorized_client`）。有效 token 返回 `active:true` + `scope/client_id/client_name/sub/uid(可选)/aud/iss/exp/iat/nbf/jti/token_type/grant_type`；**非 JWT/JWKS**，为不透明 token + 内省。
- **scope**：`mcp:tool:<toolName>` 共 12 个（board 6 / note 4 / quiz 2），对应 MCP 工具；RS 映射为 `allowedTools`。详见 [mcp-oauth.md](../../docs/architecture/mcp-oauth.md)。
- **客户端预注册**：`auth.mcp_oauth.clients` 列表，或 `APPAUTH__MCP_OAUTH__CLIENTS_JSON`（JSON 数组**整体覆盖** YAML）。字段：`client_id`、`client_secret`、`client_name`、`redirect_uris`、`grant_types`、`scopes`、`bound_uid`、`can_introspect`、`token_endpoint_auth_method`；`client_id` 须匹配 `[A-Za-z0-9][A-Za-z0-9._-]{0,63}` 且全局唯一；机密客户端 secret ≥16 字符；`none` 客户端不得有 secret 且不得含 `client_credentials`；`bound_uid` 仅允许配在含 `client_credentials` 的客户端上。示例见 [mcp-oauth.md](../../docs/architecture/mcp-oauth.md)。

### 关键配置（`auth.mcp_oauth`）

| 配置 / env | 默认 | 说明 |
|------|------|------|
| `enabled` / `APPAUTH__MCP_OAUTH__ENABLED` | `true` | 关闭后 metadata 404、其余 OAuth 端点 503；API Key 不受影响 |
| `issuer` / `APPAUTH__MCP_OAUTH__ISSUER` | `https://localhost` | 公开 origin（不带路径）；用 env 只覆盖 issuer 且未设置同意页 env 时，同意页派生为 `<issuer>/oauth/authorize` |
| `api_base_url` / `APPAUTH__MCP_OAUTH__API_BASE_URL` | `https://localhost/mindbase/api/v1` | 公开 API 前缀（不从 issuer 派生） |
| `authorization_page_url` / `APPAUTH__MCP_OAUTH__AUTHORIZATION_PAGE_URL` | `https://localhost/oauth/authorize` | 同意页 URL |
| `resource` / `APPAUTH__MCP_OAUTH__RESOURCE` | `https://localhost/mindbase/api/v1/mcp` | 唯一允许的 resource / token `aud`（不从 issuer 派生） |
| `access_token_ttl_seconds` / `refresh_token_ttl_seconds` / `authorization_code_ttl_seconds` | 3600 / 2592000 / 600 | TTL（`APPAUTH__MCP_OAUTH__*_TTL_SECONDS`）；refresh ≥ access |
| `dcr_enabled` / `APPAUTH__MCP_OAUTH__DCR_ENABLED` | `true` | 是否开放 DCR |
| `resource_server_client_id` / `APPAUTH__MCP_OAUTH__RESOURCE_SERVER_CLIENT_ID` | `mcp-resource-server` | 资源服务器内省客户端 ID |
| `resource_server_client_secret` / `APPAUTH__MCP_OAUTH__RESOURCE_SERVER_CLIENT_SECRET` | 空（`.env` `MCP_OAUTH_RESOURCE_SERVER_SECRET`，也兜底读同名裸 env） | 与 app-content-mcp `CONTENTMCP__OAUTH__CLIENT_SECRET` 同值；≥16 字符；为空则不注册资源服务器客户端（启动告警、内省返回 401） |
| `clients` / `APPAUTH__MCP_OAUTH__CLIENTS_JSON` | `[]` | 预注册客户端 |

部署到非 `https://localhost` 时须同时覆盖 issuer / API base / 同意页 / resource（`.env.example` 有注释示例；Compose、deploy/docker 用 `MCP_OAUTH_ISSUER`、`MCP_OAUTH_API_BASE_URL`、`MCP_OAUTH_AUTHORIZATION_PAGE_URL`、`MCP_OAUTH_RESOURCE_URL`、`MCP_OAUTH_RESOURCE_METADATA_URL` 注入）。**K8s 清单已可选映射**：`MCP_OAUTH_ISSUER`→`APPAUTH__MCP_OAUTH__ISSUER`、`MCP_OAUTH_API_BASE_URL`→`APPAUTH__MCP_OAUTH__API_BASE_URL`、`MCP_OAUTH_AUTHORIZATION_PAGE_URL`→`APPAUTH__MCP_OAUTH__AUTHORIZATION_PAGE_URL`、`MCP_OAUTH_RESOURCE_URL`→`APPAUTH__MCP_OAUTH__RESOURCE`（optional `secretKeyRef` 读 `mindbase-env`，来源 `.env`/`.env.k8s`；app-content-mcp 另映射 3 项，`MCP_OAUTH_RESOURCE_METADATA_URL` 需一并设置）。缺失/为空时不注入 → 默认 `https://localhost` 系；对外域名部署须在 `.env`/`.env.k8s` 同时设置完整 5 项并重建 Secret/Pod。配置 URL 非法/TTL 非法/预注册客户端或资源服务器客户端校验失败 → **启动失败**。

**启动警告**：启用 OAuth 且资源服务器 secret 为空时打印 `[MCP_OAUTH] resource-server client secret missing; /oauth/introspect will reject app-content-mcp (set MCP_OAUTH_RESOURCE_SERVER_SECRET)`；其它情况不告警。

### 表结构（app-user 自有，CREATE-ONLY）

- `oauth_clients`：仅 DCR 动态注册的公开客户端（`client_id` PK、`client_name`、`token_endpoint_auth_method`、`secret_hash` 可空、`redirect_uris`/`scopes`/`grant_types` JSON、时间戳）。预注册客户端只在配置中，不落库。
- `oauth_codes`：`code_hash` PK（SHA-256）、`client_id`、`uid`、`redirect_uri`、`scope`、`resource`、`code_challenge`、`code_challenge_method`、`expires_at`、`used_at`、`created_at`；一次性。
- `oauth_tokens`：`id` PK、`token_id`（jti，唯一）、`client_id`、`uid` 可空、`grant_type`、`scope`、`resource`、`access_hash` 唯一、`refresh_hash` 唯一可空、`expires_at`、`refresh_expires_at`、`revoked_at`、`created_at`；不存明文。
- 每日清理（`cmd/app-user/cleanup.go`）：删除过期 >1 天的 code、过期 >30 天且 refresh 也过期的 token；撤销只置 `revoked_at`。

### 审计 / 安全限制

- 当前**没有**写入 `user_security_events` 或专门的 OAuth 审计事件；仅 app-user AccessLog（敏感 query 键脱敏）与 metrics，以及 app-content-mcp 的 OAuth 认证/拒绝日志（caller、jti、uid、reason；不含 token/secret）。需要合规审计时请外接日志或补实现。
- **账号安全事件联动**：`uid` 非空的 token（授权码、带 `bound_uid` 的 `client_credentials`）在内省以及授权码换 token、refresh 刷新、bound CC 签发时都会核对 `users.status`/软删除（与 session `authGuard` 同语义）；被禁用/删除的账号立即 `active:false` / `invalid_grant`。`DELETE /auth/tokens`（退出所有设备）与 `POST /auth/password/reset` 在撤销 session 的同时调用 `OAuthProvider.RevokeAllForUser`，把该 uid 的 `oauth_tokens.revoked_at` 与未用 `oauth_codes.used_at` 置位，access/refresh/未用 code 立即失效；仅退出当前设备（单个 session）不撤销 OAuth 授权，需用 `/oauth/revoke`。
- token 为不透明随机值；DB 只存 code/access/refresh 的 SHA-256 摘要，secret 仅内存中 SHA-256 比对；`authorization_code` 与 refresh 单次使用并轮换；无 OIDC id_token / JWT / JWKS、无同意持久化（每次重新同意）、无 refresh 家族重用检测（仅旧 refresh 失效）、无 DCR 管理端点；`can_introspect=true` 的客户端可读取任意 token 的非秘密元数据（只授予资源服务器/受信方）；DCR 匿名开放，仅靠网关限流（可关闭）。

## 个人 MCP API Key 代理（settings 域）

> 与上面的 **MCP OAuth 2.1 AS** 是两条独立链路：AS 签发不透明 access token（`mbo_at_`）供支持 OAuth 的 MCP 客户端经用户授权访问；个人 MCP API Key 是用户在用户端 `/mcp/keys` 自助创建的 `mcm_` API Key（`callerType=external`、`callerName=personal`、`boundUid=ownerUid=本人 uid`），供不支持 OAuth 的第三方 MCP 客户端/CLI/脚本**代表本人**调用。个人 Key 的权威存储、校验（`/internal/mcp-keys/verify`）与生命周期都在 app-admin；app-user 只提供会话鉴权的管理入口并代理到 app-admin 的按用户内部接口，**不建表、不写库**。

### 路由（`/settings/mcp/api-keys`）

用户端页面 `frontendv2/app/mcp/keys`（入口在 `/mcp` 页「我的访问密钥」）经本服务管理当前登录用户自己的个人 Key。公开路径为 `https://<origin>/mindbase/api/v1/settings/mcp/api-keys`（OpenResty 去前缀后到达 APISIX）；**复用现有 APISIX `mcp_connections_user` 路由**（`/settings/mcp`、`/settings/mcp/*`：forward-auth → app-user `/internal/auth/verify` 注入 `X-Uid`），没有新增网关路由；再转发到 app-user settings 域（与 auth 共用 8006 单监听）。

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/settings/mcp/api-keys` | 列出本人个人 Key 的 live 状态（active/disabled；已撤销不返回用户列表、管理台仍可见；newest first）→ `200 {"items":[McpKeyView...]}` |
| POST | `/settings/mcp/api-keys` | 创建（body：`name` / `allowedTools` / 可选 `expiresAt`）→ `201 {"key":McpKeyView,"secret":"mcm_..."}`（一次性明文，`Cache-Control: no-store`） |
| PATCH | `/settings/mcp/api-keys/:keyId` | 修改 `name` / `allowedTools` / `expiresAt`（省略 = 保持；`null`/`""` = 清除过期时间）→ `200 {"key":McpKeyView}` |
| POST | `/settings/mcp/api-keys/:keyId/rotate` | 轮换（body 可选 `{"graceSeconds":n}`，默认 300）→ `200 {"key":新View,"secret":新明文,"oldKey":旧View}` |
| POST | `/settings/mcp/api-keys/:keyId/revoke` | 撤销（body 可选 `{"reason":"..."}`）→ `200 {"key":McpKeyView}`；不可逆 |

用户面**不提供** disable/enable（管理台可禁用/启用个人 Key，禁用后仍出现在用户列表、可编辑但不可轮换）。每用户最多 50 把 active/disabled 个人 Key，超限 409（撤销后释放名额）；已撤销不返回用户列表。所有路由均需登录会话；缺失/非法 `X-Uid` 返回 401。

### 安全不变量

- **uid 只来自网关**：`currentUID` 只读 forward-auth 注入的 `X-Uid`（正整数 int64）；query/body/path 中的 `uid` / `ownerUid` / `boundUid` 一律忽略；缺失或非法 `X-Uid` 本地 401，不访问 app-admin。
- **body 白名单**：创建/PATCH 仅转发 `name`、`allowedTools`、`expiresAt`；轮换仅 `graceSeconds`；撤销仅 `reason`。`callerType` / `callerName` / `boundUid` / `ownerUid` / `uid` / `status` / `createdBy` / `keyId` / `secret` 等字段即使出现也会被丢弃（白名单过滤后重新编码）。非法 JSON/非对象 body 本地 400。
- **keyId 校验**：路径参数仅允许 `[A-Za-z0-9_.-]`、长度 1..128，拒绝 `.` / `..`，否则本地 400、不访问上游。
- **一次性明文**：创建/轮换响应原样透传 `secret`，带 `Cache-Control: no-store`，不经日志；app-user 不持久化 Key。
- **归属隔离在 app-admin**：只按 `owner_uid=uid` 定位 Key；其他用户的 Key 与管理台/内部签发的 Key（`owner_uid` 为空）统一 404，用户面不可见/不可改。

### 上游契约（app-user → app-admin）

代理服务 `internal/service/settings/mcp_user_keys.go` 调 app-admin 的按用户内部接口（`X-Internal-Key` = `settings.user_mcp_keys.admin_key`；与 app-admin `APPADMIN__MCP__USER_MANAGE_KEY` 同值，来自 `.env` 的 `MCP_KEY_USER_MANAGE_KEY`）：

| app-user 路由 | app-admin 内部接口 |
|------|------|
| `GET /settings/mcp/api-keys` | `GET /internal/mcp-keys/user/{uid}` |
| `POST /settings/mcp/api-keys` | `POST /internal/mcp-keys/user/{uid}` |
| `PATCH /settings/mcp/api-keys/:keyId` | `PATCH /internal/mcp-keys/user/{uid}/{keyId}` |
| `POST /settings/mcp/api-keys/:keyId/rotate` | `POST /internal/mcp-keys/user/{uid}/{keyId}/rotate` |
| `POST /settings/mcp/api-keys/:keyId/revoke` | `POST /internal/mcp-keys/user/{uid}/{keyId}/revoke` |

- 转发时设置 `X-Internal-Key: <admin_key>`、`Content-Type: application/json`（有 body 时）、`Accept: application/json`；不转发用户会话头/Origin；不转发 query。
- `admin_base_url` 或 `admin_key` 为空 = 功能禁用（`Enabled()==false`，启动日志 warn `[MCP_USER_KEYS] personal MCP API key client disabled ...`）；代理 HTTP 客户端禁用环境 HTTP 代理，超时 `timeout_ms`（默认 5000，`<=0` 回落默认值），响应体上限 1 MiB。
- 成功：app-admin 的 2xx JSON 对象原样透传（视图含 `ownerUid`；创建/轮换含一次性 `secret`）。
- 失败：app-admin 的 4xx 与 503 透传状态码与 `detail`（上游无 `detail` 时按状态给中文回退）；**app-admin 401 映射为 503**（内部管理凭据失败，不是用户会话失效，避免前端误判登出）；其他 5xx、非 JSON、超时/网络失败统一 503；未知错误 500。
- 调用方/实现：`internal/router/settings/mcp_api_keys.go` + `internal/service/settings/mcp_user_keys.go`；路由注册在 `internal/router/settings/router.go`；测试 `tests/mcp_user_keys_test.go`。上游接口与字段语义详见 [MCP API Key 管理](../../docs/mcp-api-keys.md)。

### 配置（`settings.user_mcp_keys`）

| 配置 / env | 默认 | 说明 |
|------|------|------|
| `admin_base_url` / `APPSETTINGS__USER_MCP_KEYS__ADMIN_BASE_URL` | `https://app-admin-api:8016` | app-admin 内部接口基址。Compose 根栈为 `https://app-admin-api:8016`（app-admin-api 启用 TLS，证书 SAN 含 `app-admin-api`，容器信任 dev CA bundle）；`deploy/docker` 显式 `http://app-admin-api:8016`；K8s 显式 `http://app-admin:8016`（后两者 app-admin 为明文 HTTP） |
| `admin_key` / `APPSETTINGS__USER_MCP_KEYS__ADMIN_KEY` | 空 | 与 app-admin `APPADMIN__MCP__USER_MANAGE_KEY` 同值（`.env` `MCP_KEY_USER_MANAGE_KEY`，`scripts/init-env.sh` 生成独立随机值）；只写入 `X-Internal-Key` 头、不落日志；为空 = 功能禁用（503） |
| `timeout_ms` / `APPSETTINGS__USER_MCP_KEYS__TIMEOUT_MS` | `5000` | 调 app-admin 的单次超时毫秒；`<=0` 回落默认 5000 |

### 禁用 / 错误行为（用户面 HTTP）

| 情形 | 状态码 | `detail` / 说明 |
|------|------|------|
| 未配置 `admin_base_url` 或 `admin_key`（或服务未注入） | 503 | `MCP 个人访问密钥功能未启用`；不访问 app-admin |
| app-admin 401（内部凭据错误） | **503** | `MCP 个人访问密钥服务认证失败，请检查服务端配置`；日志 error `[MCP_USER_KEYS] app-admin rejected the internal management key`；**不得**透传 401 |
| app-admin 其他 4xx（400/403/404/409/429…） | 同状态码 | `detail` 透传（缺失时中文回退，如 404 `MCP 个人访问密钥不存在`） |
| app-admin 503 | 503 | `detail` 透传（缺失时 `MCP 个人访问密钥服务暂时不可用，请稍后重试`） |
| app-admin 其他 5xx / 非 JSON 错误 / 非对象或非 JSON 成功体 / 超时 / 网络失败 | 503 | `MCP 个人访问密钥服务暂时不可用，请稍后重试`；不暴露上游内部错误体 |
| 缺失/非法 `X-Uid` | 401 | 用户会话身份缺失（登录态问题） |
| 非法 JSON body / 非法 keyId | 400 | app-user 本地校验，不访问 app-admin |

审计由 app-admin 写入 `admin_audit`（`mcp_key_*`，`admin_name=user:<uid>`，明细带 `ownerUid=<uid> user=<uid>`）；app-user 不另写业务审计表。

## 本地运行与测试

```bash
cd app-go/app-user && go run ./cmd/app-user   # 需先准备 MySQL/Redis 等依赖，见 docs/development/getting-started.md
go test ./...
```

## 文档

- 架构与认证：[architecture](../../docs/architecture/architecture.md)、[Google OAuth](../../docs/architecture/auth-google-oauth.md)、[服务间 API Key](../../docs/architecture/service-key-auth.md)
- 部署：[deploy/README](../../docs/deploy/README.md)；配置：[configuration](../../docs/architecture/configuration.md)
