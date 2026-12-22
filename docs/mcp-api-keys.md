# MCP API Key 管理

MCP API Key 用于 app-content-mcp 的入站鉴权，与 app-content-mcp 访问 APISIX 的上游 key 相互独立。**MCP API Key 按来源与信任模型分为两类**：

- **A. 用户自助个人 Key**：登录用户在用户端 `/mcp/keys`（API 为 `/settings/mcp/api-keys`）自行创建，固定代表创建者本人（`callerType=external`、`callerName=personal`、`boundUid=ownerUid=本人 uid`）。用于把 Key 提供给第三方 MCP 客户端、CLI 或脚本，代表本人调用内容域 MCP；请求里的 `X-Uid` 被忽略。
- **B. 内部服务 Key** 由管理台或内部签发 API 创建，只允许 service，供 app-ts 等内网服务调用。

两类 Key 存于同一张 app-admin 自有表 `mcp_api_keys`、共用同一条校验（verify）链路与缓存，但**创建入口、身份绑定与可管理范围**不同：用户只能管理 `owner_uid` 为自己的 Key；管理台 `admin` 仍可查看和管理全部 Key（包括用户个人 Key；API 响应带 `ownerUid`）。本文说明凭据模型、调用方式、用户自助、管理台/内部签发、校验（内省）链路、配置和迁移方式。

> **OAuth 2.1 与 API Key 并存**：除本文的 API Key 外，app-content-mcp 还支持标准 MCP OAuth 2.1（app-user 作授权服务器，app-content-mcp 作资源服务器），供支持 OAuth 发现/授权的 MCP 客户端以用户身份或预注册机密客户端身份访问 `/mcp` 与 `/mcp/keys/verify`。两条鉴权链路相互独立：OAuth 未配置/不可用时 API Key 不受影响；OAuth token 只在 OAuth 已启用且为 `mbo_at_` 前缀时触发内省。个人 API Key 与 OAuth 并存：用户可自行选择在 `/mcp/keys` 生成个人 Key 交给不支持 OAuth 的客户端，或走 `/oauth/authorize` 授权。OAuth 端点、scope、客户端与部署见 [MCP OAuth 2.1 授权](architecture/mcp-oauth.md)。

## 两类来源与信任模型

| 维度 | A. 用户自助个人 Key | B. 管理台 / 内部签发 Key |
| --- | --- | --- |
| 谁创建 | 登录用户本人在 `/mcp/keys` 创建（`POST /settings/mcp/api-keys`） | 管理台「MCP Key」页由 `admin` 创建；或内部调用方持 `MCP_KEY_ISSUE_KEY` 调 `POST /internal/mcp-keys/issue` |
| 代表谁 | 只代表创建者本人 | 受信内部服务 |
| 关键字段 | external、personal、boundUid=ownerUid=本人 uid | service、服务名、ownerUid 和 boundUid 均为空 |
| 调用时身份 | 固定 boundUid，忽略 X-Uid | 内网请求必须提供正整数 X-Uid |
| 可管理范围 | 列表只返回 `owner_uid=自己` 的 Key；PATCH/rotate/revoke 对其他用户的 Key 及管理台/内部签发的 Key（`owner_uid` 为空）统一 404 | 管理台 `admin` 可查看/管理**全部** Key（含个人 Key）；`viewer` 只读；内部签发 API 只负责创建 |
| 用户面能力 | 列表、创建、改名称/工具/过期时间、轮换、撤销（不含禁用/启用） | 管理台：创建、修改、禁用/启用、轮换、撤销；内部 API：签发 |
| 典型用途 | 第三方 MCP 客户端、脚本 | app-ts 等内部服务 |
| 入口 | 用户端页面 `/mcp/keys`（`/mcp` 页「我的访问密钥」） | 管理台 `/mcp-keys`；内部 `POST /internal/mcp-keys/issue` |

> 个人 Key 虽然由用户自助创建，但仍是 `callerType=external` 的动态 Key：固定 `boundUid`、受 `allowedTools` 与 `expiresAt` 约束，走与所有动态 Key 相同的 `/internal/mcp-keys/verify` 校验链路（`ownerUid` 不进入校验返回体，见下）。

## 凭据模型

| 凭据 | 用途 | 配置 / 创建入口 | 说明 |
| --- | --- | --- | --- |
| `APISIX_MCP_KEY` | app-content-mcp → APISIX `internal_mcp` 上游出站 | `CONTENTMCP__UPSTREAM__API_KEY` | 只授予上游内部路由权限；不得作为入站 key 发给客户端 |
| `CONTENT_MCP_SERVICE_KEY` | 旧静态服务模式入站 key（兼容期） | app-ts `CONTENT_MCP__API_KEY`；app-content-mcp `CONTENTMCP__SERVER__SERVICE_API_KEY` | 服务模式同时要求调用方是受信内部调用者并传 `X-Uid`；新部署应由管理台/内部签发 API 签发的服务 Key 替代 |
| `CONTENT_MCP_AUTH_TOKEN` | 旧静态外部 Bearer token（兼容期） | app-content-mcp `CONTENTMCP__SERVER__AUTH_TOKEN` | 固定绑定 `CONTENTMCP__UPSTREAM__UID`（compose 由 `CONTENT_MCP_UID` 注入）；新部署应由管理台/内部签发 API 签发的外部 Key 替代 |
| **个人 Key**（`callerType=external`，`ownerUid` 有值） | 登录用户提供给第三方 MCP 客户端/脚本，代表本人 | 用户端 `/mcp/keys` → `/settings/mcp/api-keys`（自助创建/轮换/撤销）；请求头 `Authorization: Bearer <key>` | `callerName=personal`，`boundUid=ownerUid=本人 uid`，`createdBy=user:<uid>`；请求里的 `X-Uid` 不生效；管理台仍可见并可管理 |
| 服务 Key（`callerType=service`） | 受信内部调用方（如 app-ts） | 管理台「MCP Key」页或内部签发 API；请求头 `apikey: <key>` | 绑定调用方身份与工具白名单；仍需 `X-Uid` 指定实际操作的用户 |
| OAuth access token（`mbo_at_` 前缀） | 经 OAuth 2.1 授权的 MCP 客户端（用户授权码或预注册机密 `client_credentials`） | app-user `POST /oauth/token` 签发（见 [MCP OAuth 2.1 授权](architecture/mcp-oauth.md)）；请求头 `Authorization: Bearer <access_token>` | 不透明 token，由 app-content-mcp 调 app-user `/oauth/introspect` 校验；工具白名单来自 token 的 `mcp:tool:*` scope；与 API Key 并存 |

所有动态 Key（含个人 Key 与管理台/内部签发 Key）格式均为 `mcm_` 加 32 字节随机数（base64url）。明文只在创建或轮换响应中出现一次，之后数据库只保留公钥 ID（`mcpk_` + 16 位十六进制）、12 位展示前缀和 SHA-256 摘要。

## 用户自助个人 Key（`/mcp/keys`）

用户端页面 `/mcp/keys`（入口：`/mcp` 页右上「我的访问密钥」）列出并管理当前登录用户自己的个人 Key：可创建（名称、工具权限、可选过期时间）、编辑名称/工具/过期时间、轮换、撤销。创建或轮换成功后弹出**一次性明文**（`mcm_...`），关闭后无法再次查看；页面与 API 均说明该 Key 只代表本人，管理员/内部服务 Key 不在此页展示。功能被禁用或依赖不可用时页面显示「个人访问密钥功能暂未启用」（HTTP 503）。

### 用户面 API（会话鉴权）

公开路径前缀为 `https://<origin>/mindbase/api/v1`（OpenResty 去前缀后转 APISIX）；下表路径为 APISIX / app-user 侧的 `/settings/...` 路径。用户面 API **复用现有 APISIX `mcp_connections_user` 路由**（`/settings/mcp`、`/settings/mcp/*`：forward-auth → app-user `/internal/auth/verify` 注入 `X-Uid`），未新增网关路由。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/settings/mcp/api-keys` | 列出本人个人 Key 的 **live 状态（active/disabled）**（`created_at desc, id desc`；已撤销不返回给用户，管理台仍可见）→ `200 {"items":[McpKeyView...]}` |
| POST | `/settings/mcp/api-keys` | 创建个人 Key；body：`name` / `allowedTools` / 可选 `expiresAt` → `201 {"key":McpKeyView,"secret":"mcm_..."}`（`Cache-Control: no-store`） |
| PATCH | `/settings/mcp/api-keys/:keyId` | 修改 `name` / `allowedTools` / `expiresAt`（省略 = 保持；`null` 或 `""` = 清除过期时间）；`active`/`disabled` 可改，`revoked` 409 → `200 {"key":McpKeyView}` |
| POST | `/settings/mcp/api-keys/:keyId/rotate` | 仅 `active` 可轮换；body 可选 `{"graceSeconds": n}`（默认 300，钳制到 0..86400）；返回 `{"key":新View,"secret":新明文,"oldKey":旧View}` |
| POST | `/settings/mcp/api-keys/:keyId/revoke` | 不可逆撤销；body 可选 `{"reason":"..."}` → `200 {"key":McpKeyView}`；重复撤销 409 |

- **身份只来自网关**：app-user 只读取 forward-auth 注入的 `X-Uid`（正整数 int64）。缺失/非法 `X-Uid` 返回 `401`（属于用户会话问题，不触达 app-admin）；query 或 body 里的 `uid` / `ownerUid` / `boundUid` 一律忽略。
- **body 白名单**：app-user 只转发 `name`、`allowedTools`、`expiresAt`（创建与 PATCH）、`graceSeconds`（轮换）、`reason`（撤销）；`callerType` / `callerName` / `boundUid` / `ownerUid` / `uid` / `status` / `createdBy` / `keyId` / `secret` 等字段即使出现也会被丢弃，不会到达 app-admin。非法 JSON / 非对象 body 在 app-user 本地返回 400。app-admin 个人接口的 create DTO 本身也仅声明 `name` / `allowedTools` / `expiresAt`，身份字段由服务端强制。
- **keyId 校验**：路径参数只允许 `[A-Za-z0-9_.-]` 且长度 1..128（拒绝 `.`、`..`），否则 app-user 本地 400，不访问上游。
- **响应透传**：app-admin 的视图（含 `ownerUid`）原样返回；成功与错误响应均带 `Cache-Control: no-store`。一次性 `secret` 只在创建/轮换响应出现，不写日志、不落缓存。

### 个人 Key 的生命周期语义

- **创建**：`name` 1..64 字符（去首尾空白）；`allowedTools` 1..64 个合法工具名（`[a-z][a-z0-9_]{0,63}`，去重）；`expiresAt` 可选（RFC3339 或本地 `YYYY-MM-DDTHH:MM:SS`，必须晚于当前时间）。服务端强制写入 `callerType=external`、`callerName=personal`、`boundUid=uid`、`ownerUid=uid`、`createdBy=user:<uid>`、`status=active`。
- **列表**：按 `owner_uid = 当前 uid` 过滤（**不是**按 `boundUid`），返回全部状态；管理台签发给同一 uid 的 external Key（`owner_uid` 为空）与其他用户的 Key 都不出现。
- **修改**：只改 `name` / `allowedTools` / `expiresAt`，调用方类型/名称/绑定 UID/`ownerUid`/`createdBy` 保持不变；空操作（`{}`）不写审计。已撤销 Key 不可修改（409）。
- **轮换**：新 Key 继承 `name` / `callerType` / `callerName` / `allowedTools` / `boundUid` / `ownerUid` / `createdBy`，记录 `rotatedFrom=旧 keyId`；旧 Key 的 `expiresAt` 被设为 `now+graceSeconds`（若原过期时间更早则保留更早者），宽限期内旧 Key 仍 `active` 可用、可撤销；新 Key 过期时间沿用旧 Key 晚于宽限期的部分，否则为空。只有 `active` 可轮换，`disabled`/`revoked` 返回 409。
- **撤销**：不可逆；`reason` 可选（用于记录，写入审计明细）；撤销后校验返回 `reason=revoked`（受缓存 TTL 影响）。已撤销 Key 不能再启用/轮换/修改。
- **禁用/启用**：用户面**不提供** disable/enable。管理台 `admin` 可禁用/启用个人 Key；被管理台禁用的 Key 仍会出现在用户的列表中（状态 `disabled`），用户可编辑其名称/工具/过期时间，但不能轮换（需等管理员重新启用）。
- **数量上限**：每个用户最多 **50** 把 active/disabled 个人 Key（`CreatePersonal` 按 `owner_uid` 统计 live 行）；超限 `409 {"detail":"personal MCP API key limit reached (max 50 active/disabled); revoke unused keys first"}`。撤销一把 live Key 后释放一个名额。已撤销行保留在库中供审计，但不出现在用户列表；管理台仍可查看，因此用户面列表保持在有界大小（避免列表超出代理 1 MiB 响应上限而自锁）。
- **归属隔离**：未知 keyId、管理台/内部签发的 Key（`owner_uid` 为空）、其他用户的 Key，在 PATCH/rotate/revoke 上统一返回 `404 {"detail":"MCP API key not found"}`，不泄露 Key 是否存在；列表中也不可见。

### 用户面错误语义（app-user 代理）

| 情形 | 用户面 HTTP | 说明 |
| --- | --- | --- |
| 成功 | 200 / 201 | 透传 app-admin 视图；创建/轮换含一次性 secret，`Cache-Control: no-store` |
| app-admin 400 / 403 / 404 / 409 / 429 等 4xx | 同状态码透传 | `detail` 原样透传（上游无 `detail` 时回退中文提示） |
| app-admin 返回 401（内部凭据错误） | **503** | 这是 app-user↔app-admin 的管理凭据失败，**不是**用户会话失效；不得转成 401，否则前端会把用户登出。detail：「MCP 个人访问密钥服务认证失败，请检查服务端配置」 |
| app-admin 返回其他 5xx（非 503） | 503 | detail：`MCP 个人访问密钥服务暂时不可用，请稍后重试`（不暴露上游错误体） |
| app-admin 503 / 网络失败 / 超时 / 非法 JSON 响应 | 503 | 同上；app-admin 503 的 `detail` 可透传 |
| `settings.user_mcp_keys` 未配置（`admin_base_url` 或 `admin_key` 为空） | 503 | detail：「MCP 个人访问密钥功能未启用」；不访问 app-admin |
| 缺失/非法 `X-Uid` | 401 | app-user 会话身份缺失（forward-auth 未注入）；`detail` 为登录态提示 |
| 非法 JSON body、非法 keyId | 400 | app-user 本地校验，不访问 app-admin |

## 调用方类型与请求方式

| callerType | 投递 Key 的请求头 | 身份（uid） | 典型调用方 |
| --- | --- | --- | --- |
| `service` | `apikey: <key>` | 必填 `X-Uid`，来自调用方 | 内部服务（app-ts 等） |
| external | `Authorization: Bearer <key>` | 固定本人 UID | 用户个人 Key |
| `oauth` | `Authorization: Bearer <mbo_at_ access_token>` | `authorization_code` token（及带 `bound_uid` 的 `client_credentials` token）固定为 token 内 uid，请求 `X-Uid` 被忽略；无绑定 `client_credentials` token 必填 `X-Uid` | 支持 OAuth 2.1 的 MCP 客户端 / 预注册机密服务 |

- 三种动态 Key 都必须带非空 `allowedTools`（1..64 个工具名）；`tools/list` 只返回白名单内工具，`tools/call` 对白名单外工具返回拒绝信息，`board://` 资源读取同样受限。个人 Key 同样受 `allowedTools` 与过期时间约束。
- APISIX 在公开 /mcp 和 /mcp/keys/verify 上覆盖 X-MCP-Public 为 1。MCP 拒绝公开请求中的 apikey（含旧静态服务密钥），内网直连才接受该头。
- Bearer 路径的凭据解析顺序：先比对旧静态 Bearer token；未命中且 OAuth 已启用且 token 以 `mbo_at_` 开头时走 OAuth 内省；其余仍走动态 API Key 校验（`mcm_`）。OAuth 启用时，Bearer 路径的 401 会带 `WWW-Authenticate: Bearer resource_metadata="<PRM URL>"`（无效 token 追加 `error="invalid_token"`）；OAuth 关闭时 401 与旧行为一致。
- `oauth` 凭据受 `mcp:tool:<toolName>` scope 约束（12 个工具一一对应），语义与动态 Key 的 `allowedTools` 相同；内部服务仍应使用 `service` Key（或旧静态服务 key），OAuth 的 `client_credentials` 只对预注册机密客户端开放。
- 旧静态凭据（`CONTENTMCP__SERVER__SERVICE_API_KEY` + `X-Uid`；`CONTENTMCP__SERVER__AUTH_TOKEN`）完全保留，行为不变；它们不受 `allowedTools` 限制。
- 浏览器/带 `Origin` 的调用需命中 `CONTENTMCP__SERVER__ALLOWED_ORIGINS`（默认空白名单会 403）；服务端到服务端调用通常不带 Origin。

个人 Key 调用示例（代表本人；**不需要**也不应依赖 `X-Uid`，传了也会被忽略）：

```bash
curl -sS https://<origin>/mindbase/api/v1/mcp \
  -H "Authorization: Bearer mcm_<你的个人 Key>" \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

## 存储与校验

- app-admin 拥有 `mcp_api_keys` 表（与 `admin_user`、`admin_session`、`admin_audit`、`admin_invite` 同为管理台自有表；`mysql.Migrate` 的 `CREATE TABLE IF NOT EXISTS` + 对 `model.McpAPIKey` 的增量 `AutoMigrate` 创建/补齐列）。表中只保存 SHA-256 摘要、前缀、状态、有效期、工具白名单、调用方类型/名称、绑定 UID、**所有者 UID `owner_uid`**、签发人和审计字段，不保存明文 Key。
- **`owner_uid`**（bigint NULL，索引 `ix_mcp_api_keys_owner`）：仅用户自助个人 Key 有值（= 创建者 uid）；管理台/内部签发的 Key 为 NULL。用户面所有查询/操作都按 `owner_uid` 隔离；管理台列表与视图会返回 `ownerUid`（个人 Key 有值、其他 Key **省略**该字段，保持既有响应形状）；内部签发与校验返回体不变（verify 不返回 `ownerUid`）。
- app-content-mcp 收到入站凭据后先计算 SHA-256 摘要，再调用 app-admin 的内部接口 `POST /internal/mcp-keys/verify`（请求体仅含摘要，`X-Internal-Key` 对应 `MCP_KEY_VERIFY_KEY`）。app-admin 校验状态和有效期，并更新 `last_used_at`。
- app-content-mcp 在进程内缓存校验结果，默认有效期 15 秒；无效结果最多缓存 5 秒。缓存过期后 app-admin 不可用、超时或返回非 200 时，请求按失败处理（fail closed），不会复用过期授权。
- 因此撤销/禁用/过期/权限变更的最长生效延迟约为缓存 TTL（默认 15 秒）；如需更快生效，可缩短 `CONTENTMCP__KEYSERVICE__CACHE_TTL_SECONDS`，代价是更频繁地调用校验接口。
- 内部接口分用**三把独立凭据**：`/internal/mcp-keys/verify` 的 `X-Internal-Key` 必须等于 `MCP_KEY_VERIFY_KEY`（= app-content-mcp 的 `CONTENTMCP__KEYSERVICE__API_KEY`）；`/internal/mcp-keys/issue` 的 `X-Internal-Key` 必须等于另一把 `MCP_KEY_ISSUE_KEY`（app-admin 侧 `APPADMIN__MCP__ISSUE_KEY`）；个人 Key 管理接口 `/internal/mcp-keys/user/:uid/*` 的 `X-Internal-Key` 必须等于第三把 `MCP_KEY_USER_MANAGE_KEY`（app-admin 侧 `APPADMIN__MCP__USER_MANAGE_KEY`，app-user 侧 `APPSETTINGS__USER_MCP_KEYS__ADMIN_KEY`）。**三把凭据互不通用**：校验凭据不能签发或管理个人 Key，签发凭据不能校验或管理个人 Key，个人管理凭据也不能 verify/issue。三者必须互不相同，且不得与其它 secret 复用（`scripts/check_compose_effective_env.py` 校验）。任一未配置时对应接口返回 503（fail closed），互不影响。
- `/internal/mcp-keys/verify`、`/internal/mcp-keys/issue` 与 `/internal/mcp-keys/user/:uid/*` 都不经过 APISIX 或 OpenResty 暴露，只在内部网络由 app-admin API 提供；app-admin API 自身仍只绑定回环/集群内 Service。这些路由免 CSRF Origin 校验（服务端调用不带 Origin），但仍受 `security.ip_allowlist` 约束：若启用了管理台 IP 白名单，请把 app-content-mcp、app-user 所在容器/集群网段加入白名单，或改用仅内网可达的网络策略保护。

工具白名单限制工具调用。个人 Key 使用绑定 UID，服务 Key 由内部服务指定 X-Uid。

## 凭据自检 / 内省：`POST /mcp/keys/verify`

app-content-mcp 在同一个 MCP 监听端口上提供 `POST /mcp/keys/verify`，供内部服务与第三方服务在调用工具前确认“这个 Key 是否有效、代表谁、能调哪些工具、何时过期”。它不是 MCP 协议方法（不走 JSON-RPC），只是普通 JSON 接口；**鉴权链、限流、并发闸门与 `/mcp` 完全一致**，能通过本接口的凭据就是能调 `/mcp` 的凭据。个人 Key 同样可用本接口自检（返回 `callerType=external`、`callerName=personal`、`uid=boundUid`、`keyId`、`allowedTools`、`expiresAt`）。

> 网络可达性：`POST /mcp/keys/verify` 与 `/mcp` 现在都有**公开网关路径**：OpenResty 的精确 location `/mindbase/api/v1/mcp/keys/verify`（与 `/mindbase/api/v1/mcp` 并列）→ APISIX `mcp_public` 路由（精确 `/mcp/keys/verify` 与 `/mcp`；无 forward-auth、proxy-rewrite 覆盖 `X-MCP-Public: 1`，保留 `X-Uid`）→ app-content-mcp:8019。内部调用仍可经容器网络直连 `http://app-content-mcp:8019`（Compose 宿主只绑定 `127.0.0.1:8019`；K8s Service 为 ClusterIP）。公网路径同样受 OAuth 启用时的 `WWW-Authenticate: Bearer resource_metadata="..."` 挑战。

请求：

- 方法必须是 `POST`；请求体为空。
- 请求头与调用 MCP 时完全相同：`Authorization: Bearer <key>`、`Authorization: Bearer <mbo_at_ OAuth access_token>` 或 `apikey: <key>`；`service` 需另带 `X-Uid`；静态凭据亦可使用。OAuth token 仅在 OAuth 已启用且为 `mbo_at_` 前缀时走内省，其余 Bearer 仍按动态 Key 校验。
- 例：`curl -sS -X POST http://app-content-mcp:8019/mcp/keys/verify -H "Authorization: Bearer $MCP_API_KEY" -H "X-Uid: 12345"`；OAuth token 同法（`Authorization: Bearer $ACCESS_TOKEN`，token 带 uid 时无需 `X-Uid`）。

成功（HTTP 200）响应字段：

| 字段 | 说明 |
| --- | --- |
| `valid` | 成功时恒为 `true`（失败走 HTTP 401/403/503，不回 `valid:false`） |
| `authMode` | `service`（经 `apikey` 头或静态服务 Key）或 `bearer`（经 `Authorization`，含 OAuth） |
| `callerType` | `static-service` / `static-bearer` / `service` / `external` / `oauth` |
| `callerName` | 动态 Key 的调用方名称（个人 Key 恒为 `personal`）；OAuth 为 token 内省的 `client_name`（空则 `client_id`）；静态凭据省略 |
| `keyId` | 动态 Key 的公开 ID（`mcpk_...`）；OAuth 为 token 的 `jti`（`mbo_tok_...`，非 access token 原文）；静态凭据省略 |
| `uid` | 生效的 uid：`service` 为请求 `X-Uid`；`external`（含个人 Key）为 `boundUid`；静态 Bearer 为配置的 `CONTENTMCP__UPSTREAM__UID`；**OAuth** 为 token 带的内省 `uid`，无绑定 `client_credentials` token 则为请求 `X-Uid`；0/未配置时省略 |
| `restricted` | 是否受 `allowedTools` 约束（静态凭据为 `false`；OAuth 恒为 `true`） |
| `allowedTools` | `restricted=true` 时的工具白名单数组（`[]` 表示拒绝全部工具）；静态凭据为 `null`；OAuth 由 token 的 `mcp:tool:*` scope 映射（每个 scope 对应同名工具） |
| `expiresAt` | 动态 Key 的过期时间（RFC3339）；OAuth 为 access token 的 `exp`（RFC3339）；静态凭据或未设过期时省略 |

失败状态与 `/mcp` 一致（鉴权先于方法判断：未通过鉴权时任何方法都是 401）：`401` 凭据缺失/无效/类型不匹配/服务 Key 或无绑定 OAuth token 缺少有效 `X-Uid`；`403` Origin 不在白名单；`429` 全局或按 uid 令牌桶限流；`405` 已鉴权但非 POST（带 `Allow: POST`）；`503` Key 校验或 OAuth 内省依赖不可用、或并发闸门拒绝。响应不包含原始 Key、OAuth token 或其摘要；内省走同一校验（并可能按节流刷新 `last_used_at`）。

## 内部编程签发：`POST /internal/mcp-keys/issue`

除管理台页面外，内部自动化（运维脚本、受信内部服务）可通过 app-admin 的内部签发 API 生成 API Key（均为**管理台/内部签发 Key**，`ownerUid` 为空；用户个人 Key 不经此接口）：

- 路径：`POST /internal/mcp-keys/issue`（app-admin API，集群内 / 回环 HTTP(S)，不经 APISIX）
- 鉴权：`X-Internal-Key: $MCP_KEY_ISSUE_KEY`（app-admin 侧 `APPADMIN__MCP__ISSUE_KEY`）——**独立于 verify key 与 user_manage_key**，校验凭据与个人管理凭据都不能签发 Key；无需管理员会话、无需 Origin。
- 请求体与 `POST /api/mcp-keys` 完全相同：

```json
{
  "name": "Internal Notes",
  "callerType": "service",
  "callerName": "notes-agent",
  "allowedTools": ["list_notes", "get_note"],
  "expiresAt": "2027-01-31T00:00:00Z"
}
```

  - 只允许 service，callerName 必填（小写字母、数字及 . _ -，以字母或数字开头，1..64 字符），禁止指定 boundUid。
  - `allowedTools` 必填且非空；`expiresAt` 可选（RFC3339 或本地时间 `YYYY-MM-DDTHH:MM:SS`，必须晚于当前时间）。
- 可选 `X-Operator: <label>`：写入 `mcp_api_keys.created_by` 与 `admin_audit.admin_name` 的归属标签，实际值为 `internal:<label>`（无标签时为 `internal-api`）；超过 64 字符会截断。
- 成功：`201 {"key": <McpKeyView>, "secret": "mcm_..."}`，明文只返回这一次；同时写入一条 `mcp_key_create` 审计。
- 失败：`401 {"detail":"invalid internal key"}`（缺失/错误 `X-Internal-Key`，包括拿 verify key 或 user_manage_key 来 issue，均在解析请求体之前判定）；`400` 参数校验失败（与 `POST /api/mcp-keys` 同一套校验）；`503 {"detail":"MCP key issuance not configured"}`（`APPADMIN__MCP__ISSUE_KEY` 未配置，fail closed；不影响 verify、个人 Key 与旧静态 key）。
- 该凭据具备**签发能力**，属于高权限密钥：仅发给受信内部调用方 / 运维自动化，纳入 `security.ip_allowlist` 与网络策略，不要交给第三方；与 `MCP_KEY_VERIFY_KEY`、`MCP_KEY_USER_MANAGE_KEY` 分开保管/轮换；如怀疑泄露，轮换 `MCP_KEY_ISSUE_KEY` 并审计 `mcp_key_create`。

## 内部个人 Key 管理接口（app-user → app-admin）

用户端 `/settings/mcp/api-keys` 不直接读写数据库，而是由 app-user settings 域以服务凭据调用 app-admin 的**按用户**内部接口。这些接口位于 `/api` 会话门禁之外、免 Admin 会话与 Origin，使用独立的 `X-Internal-Key`（`MCP_KEY_USER_MANAGE_KEY` = app-admin `APPADMIN__MCP__USER_MANAGE_KEY`；app-user `APPSETTINGS__USER_MCP_KEYS__ADMIN_KEY`）：

| 方法 | 路径（app-admin） | 成功响应 | 说明 |
| --- | --- | --- | --- |
| GET | `/internal/mcp-keys/user/:uid` | `200 {"items":[McpKeyView...]}` | 该用户自己的 live Key（`owner_uid=uid`，仅 active/disabled；已撤销行仍留审计，管理台 `GET /api/mcp-keys` 可看；newest first） |
| POST | `/internal/mcp-keys/user/:uid` | `201 {"key":View,"secret":"mcm_..."}` | 请求体仅 `name` / `allowedTools` / `expiresAt`；身份由服务端强制；`Cache-Control: no-store` |
| PATCH | `/internal/mcp-keys/user/:uid/:keyId` | `200 {"key":View}` | body 为 `McpKeyUpdateRequest`（name/allowedTools/expiresAt） |
| POST | `/internal/mcp-keys/user/:uid/:keyId/rotate` | `200 {"key":新View,"secret":新明文,"oldKey":旧View}` | 可选 `{"graceSeconds": n}`；`Cache-Control: no-store` |
| POST | `/internal/mcp-keys/user/:uid/:keyId/revoke` | `200 {"key":View}` | 可选 `{"reason":"..."}` |

- **鉴权与顺序**：先常量时间比较 `X-Internal-Key`；未配置 `user_manage_key` → `503 {"detail":"MCP personal key management not configured"}`（fail closed，不影响 verify/issue/管理台）；缺失或错误（包括拿 verify/issue 凭据来调）→ `401 {"detail":"invalid internal key"}`，在解析 `:uid` 与 body 之前判定。`:uid` 不是正整数 int64 → `400`。
- **uid 信任来源**：`uid` 来自路径，只有持有 `MCP_KEY_USER_MANAGE_KEY` 的 app-user 才能调用；app-user 侧只从 forward-auth 的 `X-Uid` 导出该 uid（用户不能自选）。该内部面不在 APISIX/OpenResty 暴露，仍受 app-admin `security.ip_allowlist` 约束。
- **视图**：与 `GET /api/mcp-keys` 的 `McpKeyView` 相同，另含 `ownerUid`（个人 Key 有值）。个人 Key 固定 `callerType=external`、`callerName=personal`、`boundUid=uid`、`createdBy=user:<uid>`。
- **归属隔离**：`owner_uid != uid` 的 Key（其他用户、以及管理台/内部签发且 `owner_uid` 为空的 Key）在 PATCH/rotate/revoke 上统一 `404 {"detail":"MCP API key not found"}`。
- **状态语义**：与用户面一致（revoked 不可改、重复撤销 409、仅 active 可轮换、disabled 可改不可轮换）。
- **审计**：这些操作写 `admin_audit`，动作名仍为 `mcp_key_create` / `mcp_key_update` / `mcp_key_rotate` / `mcp_key_revoke`；`admin_name=user:<uid>`；明细前缀 `ownerUid=<uid> user=<uid>`（管理台操作个人 Key 时 `admin_name` 为管理员账号，明细同样带 owner 标签）。不写入明文 Key 或完整摘要。
- **实现与测试**：`app-go/app-admin/internal/{service/mcp_key.go,router/mcp_keys.go,dto/mcp_key.go,repo/mcp_key.go}`、`tests/mcp_personal_keys_test.go`；app-user 代理见 `internal/router/settings/mcp_api_keys.go`、`internal/service/settings/mcp_user_keys.go`、`tests/mcp_user_keys_test.go`。

## 管理台操作

入口：管理台左侧导航「MCP Key」（`/mcp-keys`）。管理台显示**全部** Key，包括用户自助创建的个人 Key：

- 列表展示名称、Key 前缀、调用方类型与名称、绑定 UID、工具白名单、状态、有效期、最近使用时间和签发信息；支持按调用方类型、状态、工具和关键字筛选。个人 Key 在列表中表现为 `callerType=external`、`callerName=personal`、`boundUid=uid`、`createdBy=user:<uid>`（管理台列表 API 另返回 `ownerUid`；当前管理台页面未单独渲染 `ownerUid` 列，通过调用方/绑定用户/创建人识别）。
- 只读角色（`viewer`）只能查看脱敏信息和状态，不能创建、修改、禁用、启用、轮换或撤销。
- 管理员只能创建内部服务 Key，需填写名称、服务名、工具白名单，可设置过期时间。
- 修改策略：可修改名称、工具白名单和过期时间（调用方类型 / 调用方名称 / 绑定 UID 不可改）。
- 管理员仍可编辑、禁用、启用或撤销个人 Key。仅用户本人能轮换个人 Key。
- 轮换：为同一调用方策略创建新 Key，并让旧 Key 在宽限期内继续有效（默认 300 秒，可设为 0 立即过期；超出 0..86400 会被钳制）；新 Key 继承 `callerType` / `callerName` / 绑定 UID / `ownerUid` 等策略。新 Key 明文只展示一次；轮换后请更新调用方配置并在宽限期结束前确认。
- 撤销：不可逆；可填写原因。撤销后的 Key 不能启用或轮换。

所有创建、修改、禁用、启用、轮换、撤销操作写入 `admin_audit`，动作名为 `mcp_key_*`；审计详情不包含明文 Key 或完整摘要。由用户自助操作产生的审计 `admin_name` 为 `user:<uid>`（详见上节）。

## 配置

密钥只写入 `.env` / Kubernetes Secret；URL、缓存 TTL 等普通配置写入服务配置或部署清单。

| 变量/配置 | 服务 | 说明 |
| --- | --- | --- |
| `MCP_KEY_VERIFY_KEY`（`.env`） | app-admin / app-content-mcp | `/internal/mcp-keys/verify` 的 `X-Internal-Key` 凭据（app-content-mcp 动态 Key 校验）；`scripts/init-env.sh` 生成独立随机值。留空时动态 Key 校验禁用（issue 可独立配置），仍接受旧静态 key |
| `APPADMIN__MCP__VERIFY_KEY` | app-admin | 映射自 `MCP_KEY_VERIFY_KEY`；未配置时 `/internal/mcp-keys/verify` 返回 503 |
| `MCP_KEY_ISSUE_KEY`（`.env`） | app-admin（签发调用方自行持有） | `/internal/mcp-keys/issue` 的 `X-Internal-Key` 凭据；**必须与 `MCP_KEY_VERIFY_KEY` 不同**；`scripts/init-env.sh` 生成独立随机值。留空时内部签发禁用（503），不影响校验 |
| `APPADMIN__MCP__ISSUE_KEY` | app-admin | 映射自 `MCP_KEY_ISSUE_KEY`；未配置时 `/internal/mcp-keys/issue` 返回 503 |
| `MCP_KEY_USER_MANAGE_KEY`（`.env`） | app-user ↔ app-admin | 个人 MCP API Key 自助管理的 `X-Internal-Key` 凭据；app-admin 侧 `APPADMIN__MCP__USER_MANAGE_KEY`，app-user 侧 `APPSETTINGS__USER_MCP_KEYS__ADMIN_KEY`，两端**必须同值**。`scripts/init-env.sh` 生成独立随机值（不得与 `MCP_KEY_VERIFY_KEY`/`MCP_KEY_ISSUE_KEY`/OAuth secret/PAY_* 等复用；`scripts/check_compose_effective_env.py` 断言两端同值或同空且独立）。留空 = 用户个人 Key 功能禁用（`/settings/mcp/api-keys` 返回 503），admin API Key / 内部签发 / OAuth 仍可用 |
| `APPADMIN__MCP__USER_MANAGE_KEY` | app-admin | 映射自 `MCP_KEY_USER_MANAGE_KEY`；未配置时 `/internal/mcp-keys/user/:uid/*` 返回 503（fail closed） |
| `APPSETTINGS__USER_MCP_KEYS__ADMIN_KEY` | app-user | 映射自 `MCP_KEY_USER_MANAGE_KEY`；为空时 app-user 直接返回 503「MCP 个人访问密钥功能未启用」，不访问 app-admin |
| `APPSETTINGS__USER_MCP_KEYS__ADMIN_BASE_URL` / `settings.user_mcp_keys.admin_base_url` | app-user | app-admin 内部接口基址，按部署形态区分协议：`default.yaml` 默认 **`https://app-admin-api:8016`**；Compose 根栈 `app-user` 注入 **`https://app-admin-api:8016`**（Compose 的 `app-admin-api` 启用 TLS，证书 SAN 含 `app-admin-api`，app-user 容器挂载 `ca-bundle.crt`）；`deploy/docker` 显式 `http://app-admin-api:8016`；K8s 清单显式 `http://app-admin:8016`（K8s / deploy docker 的 app-admin 为明文 HTTP） |
| `APPSETTINGS__USER_MCP_KEYS__TIMEOUT_MS` / `settings.user_mcp_keys.timeout_ms` | app-user | 调 app-admin 的超时毫秒，默认 `5000`（`<=0` 回落默认值）；传输失败/超时统一映射 503 |
| `settings.user_mcp_keys` | app-user | 配置段 `admin_base_url` / `admin_key` / `timeout_ms`；`admin_base_url` 或 `admin_key` 为空即功能禁用（503）。`admin_key` 只写 `X-Internal-Key` 请求头，不落日志；代理客户端禁用环境 HTTP 代理 |
| `CONTENTMCP__KEYSERVICE__API_KEY` | app-content-mcp | 映射自 `MCP_KEY_VERIFY_KEY` |
| `CONTENTMCP__KEYSERVICE__URL` | app-content-mcp | 默认 `https://app-admin-api:8016`（Compose）；K8s 为 `http://app-admin:8016`；`deploy/docker` 为 `http://app-admin-api:8016`。Compose 使用 TLS 时证书 SAN 需包含 `app-admin-api`（`scripts/gen-certs.sh` 已加入）；若沿用未含该 SAN 的旧证书或改用其他主机名，请更新证书或显式覆盖此 URL |
| `CONTENTMCP__KEYSERVICE__CACHE_TTL_SECONDS` | app-content-mcp | 校验结果缓存秒数，默认 15 |
| `CONTENTMCP__KEYSERVICE__TIMEOUT_MS` | app-content-mcp | 校验请求超时毫秒，默认 2000 |
| `MCP_OAUTH_RESOURCE_SERVER_SECRET`（`.env`） | app-user / app-content-mcp | OAuth 2.1 内省客户端共用 secret：映射为 app-user `APPAUTH__MCP_OAUTH__RESOURCE_SERVER_CLIENT_SECRET` 与 app-content-mcp `CONTENTMCP__OAUTH__CLIENT_SECRET`；须 ≥16 字符、独立于其他 secret；任一侧为空会关闭 OAuth 或导致内省失败（API Key 不受影响）；详见 [MCP OAuth 2.1 授权](architecture/mcp-oauth.md) |
| `MCP_OAUTH_ISSUER` / `MCP_OAUTH_RESOURCE_URL` / `MCP_OAUTH_API_BASE_URL` / `MCP_OAUTH_AUTHORIZATION_PAGE_URL` / `MCP_OAUTH_RESOURCE_METADATA_URL` | app-user / app-content-mcp（Compose、deploy/docker、K8s） | 公开 origin 覆盖项（默认 `https://localhost` 系；`.env.example` 有注释示例）。**K8s 已可选映射** 5 项（optional `secretKeyRef` → `mindbase-env`：app-user 4 项、app-content-mcp 3 项），缺失/为空时不注入；对外域名部署须在 `.env`/`.env.k8s` 同时设置完整 5 项并重建 Secret/Pod；详见 [MCP OAuth 2.1 授权](architecture/mcp-oauth.md) |

Compose 与 K8s 默认保留旧静态 key（`CONTENT_MCP_SERVICE_KEY`、`CONTENT_MCP_AUTH_TOKEN`）以支持先双运行再迁移。动态校验未配置或 app-admin 不可用时，旧静态 key 不受影响；动态 Key 在缓存过期后会按 fail closed 拒绝。

## 迁移与双运行

1. 部署包含 `mcp_api_keys` 表（含 `owner_uid` 列；`AutoMigrate` 为已有表增量补列）的新版 app-admin，并配置相同的 `MCP_KEY_VERIFY_KEY` 给 app-admin 与 app-content-mcp（`scripts/init-env.sh` 会生成；旧 `.env` 需手工补充并重建 Secret）。若要使用内部编程签发，再配置独立的 `MCP_KEY_ISSUE_KEY` → app-admin `APPADMIN__MCP__ISSUE_KEY`（`init-env.sh` 同样生成；不要与 `MCP_KEY_VERIFY_KEY` 相同）；仅用管理台签发可不配。
2. **用户个人 Key（可选）**：配置独立的 `MCP_KEY_USER_MANAGE_KEY`（`init-env.sh` 生成；旧 `.env` 手工补随机值并重建 Secret/Secret 键），同时映射到 app-admin `APPADMIN__MCP__USER_MANAGE_KEY` 与 app-user `APPSETTINGS__USER_MCP_KEYS__ADMIN_KEY`，确认 app-user 能访问 `APPSETTINGS__USER_MCP_KEYS__ADMIN_BASE_URL`（K8s `http://app-admin:8016`）。留空时 `/mcp/keys` 返回 503「功能未启用」，不影响既有 Key/OAuth。启用后用户即可在 `/mcp/keys` 自助创建代表本人的 `external` Key（`ownerUid=uid`）。
3. 用管理员登录管理台，先为 app-ts 创建一个服务 Key，工具白名单至少包含 12 个内容域工具，Compose 将明文填入 .env 的 `CONTENT_MCP_APP_TS_KEY`（仅注入 app-ts 的 `CONTENT_MCP__API_KEY`），确认 `MCP_KEY_VERIFY_KEY` 已启用，再执行 `docker compose up -d --no-deps app-ts`；也可用 `POST /internal/mcp-keys/issue` 由内部自动化签发。其余服务 key 与外部 token 可继续使用旧值。
4. 升级前排查旧 third_party、无 owner_uid 的 external 和有 bound_uid 的 service。旧记录保留供审计，校验缓存到期后将拒绝鉴权，不能轮换。请提前让第三方使用用户自助个人 Key 或 OAuth，并为内部服务重新签发无绑定的 service Key。
5. 同步部署 APISIX 模板、app-content-mcp 和 app-admin，确保 8019 仅内网可达，外部流量必须经过 mcp_public。
6. 验证所有调用方都已切换后，可在 .env 清空 `CONTENT_MCP_SERVICE_KEY` 并重建 app-content-mcp，关闭旧静态服务鉴权。按需清除旧 `CONTENTMCP__SERVER__SERVICE_API_KEY` / `CONTENTMCP__SERVER__AUTH_TOKEN`，并撤销测试 Key；`APISIX_MCP_KEY` 与 `CONTENT_MCP_SERVICE_KEY` 的拆分保持独立。
7. 需要回滚时，保留旧静态 key 即可让旧调用方继续工作；动态 Key 的 `mcp_api_keys` 表为增量表，回滚应用版本不会影响其他表（`owner_uid` 为可空列，旧应用忽略即可）。

OAuth 2.1 的配置与调用方式保持不变。

## 安全边界与已知限制

- 动态 Key 的校验依赖 app-admin；app-admin 不可用时缓存过期后的新请求会失败。若需要更高可用性，可调大缓存 TTL（延长撤销延迟）或后续引入校验服务的多副本/共享缓存。
- **个人 Key 的安全边界**：只代表创建者本人（`boundUid=ownerUid=uid`，`X-Uid` 被忽略），不能代表他人；用户面不能修改 `callerType`/`boundUid`/`ownerUid`/`uid`（body 白名单），只能管理自己的 `owner_uid` Key；管理台签发给同一用户的 external Key 不属于该用户，用户面不可见/不可改。`owner_uid` 为空的 Key 不可经用户面管理（404）。个人 Key 同样受 `allowedTools`、`expiresAt` 与缓存撤销延迟约束。
- 服务 Key 代表受信内部调用方，由调用方通过 `X-Uid` 指定实际用户；不要把服务 Key 分发给外部客户端。外部单用户调用方使用外部 Key（固定 UID）或用户个人 Key。
- `/internal/mcp-keys/issue` 可生成 Key，使用独立的 `MCP_KEY_ISSUE_KEY`（校验凭据 `MCP_KEY_VERIFY_KEY` 不能签发），属于高权限内部能力，不得暴露给第三方；如需更小爆炸半径，可按操作者拆分多把签发凭据或改为人工经管理台签发后停用该接口。`/mcp/keys/verify` 仅对已持有有效凭据的调用方返回其自身授权范围，不提供匿名探测其他 Key 的能力。
- **个人 Key 管理凭据**（`MCP_KEY_USER_MANAGE_KEY`）可代表任意 uid 管理个人 Key（按路径 uid），属于高权限内部凭据，只配置在 app-user 与 app-admin，不经 APISIX/OpenResty 暴露；不得复用其他 secret，泄露时同时轮换两端并审计 `mcp_key_*`（`admin_name` 可筛 `user:` 前缀）。
- 工具白名单只约束 MCP 工具调用；调用方仍需遵守最小权限原则。写操作不自动重试，网络失败时由调用方确认结果后再决定是否重试。
- 不把 Key 写入日志、审计详情、错误信息或前端状态；管理台只展示前缀，用户端也只展示前缀（明文只在创建/轮换弹窗一次）。
- **OAuth 2.1**（`mbo_at_` Bearer）与 API Key 是不同的信任链路：OAuth token 由 app-user 签发并经 RS 内省校验，权限来自 `mcp:tool:*` scope，身份来自 token uid（或未绑定 `client_credentials` 的 `X-Uid`）；OAuth 校验依赖 app-user 可用性，内省故障时 OAuth token 请求 503 fail closed，但不影响 API Key/旧静态凭据。OAuth 的安全边界（DCR 只发公开客户端、`client_credentials` 仅预注册机密、缓存撤销延迟、无审计表等）见 [MCP OAuth 2.1 授权](architecture/mcp-oauth.md)。
