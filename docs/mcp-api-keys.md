# MCP API Key 管理

MCP API Key 用于 app-content-mcp 的入站鉴权，与 app-content-mcp 访问 APISIX 的上游 key 相互独立。本文说明凭据模型、调用方式、管理台操作、内部签发、校验（内省）链路和迁移方式。

> **OAuth 2.1 与 API Key 并存**：除本文的 API Key 外，app-content-mcp 还支持标准 MCP OAuth 2.1（app-user 作授权服务器，app-content-mcp 作资源服务器），供支持 OAuth 发现/授权的 MCP 客户端以用户身份或预注册机密客户端身份访问 `/mcp` 与 `/mcp/keys/verify`。两条鉴权链路相互独立：OAuth 未配置/不可用时 API Key 不受影响；OAuth token 只在 OAuth 已启用且为 `mbo_at_` 前缀时触发内省。OAuth 端点、scope、客户端与部署见 [MCP OAuth 2.1 授权](architecture/mcp-oauth.md)。

## 凭据模型

| 凭据 | 用途 | 配置 | 说明 |
| --- | --- | --- | --- |
| `APISIX_MCP_KEY` | app-content-mcp → APISIX `internal_mcp` 上游出站 | `CONTENTMCP__UPSTREAM__API_KEY` | 只授予上游内部路由权限；不得作为入站 key 发给客户端 |
| `CONTENT_MCP_SERVICE_KEY` | 旧静态服务模式入站 key（兼容期） | app-ts `CONTENT_MCP__API_KEY`；app-content-mcp `CONTENTMCP__SERVER__SERVICE_API_KEY` | 服务模式同时要求调用方是受信内部调用者并传 `X-Uid`；新部署应由管理台/内部签发 API 签发的服务 Key 替代 |
| `CONTENT_MCP_AUTH_TOKEN` | 旧静态外部 Bearer token（兼容期） | app-content-mcp `CONTENTMCP__SERVER__AUTH_TOKEN` | 固定绑定 `CONTENTMCP__UPSTREAM__UID`（compose 由 `CONTENT_MCP_UID` 注入）；新部署应由管理台/内部签发 API 签发的外部 Key 替代 |
| 服务 Key（`callerType=service`） | 受信内部调用方（如 app-ts） | 管理台“MCP Key”页或内部签发 API；请求头 `apikey: <key>` | 绑定调用方身份与工具白名单；仍需 `X-Uid` 指定实际操作的用户 |
| 外部 Key（`callerType=external`） | 外部 MCP 宿主/脚本（单用户） | 管理台“MCP Key”页或内部签发 API；请求头 `Authorization: Bearer <key>` | 固定绑定一个用户 UID（`boundUid`）和工具白名单；调用方自填的 `X-Uid` 不生效 |
| 第三方服务 Key（`callerType=third_party`） | 可信第三方服务（可代表多个用户） | 管理台“MCP Key”页或内部签发 API；请求头 `Authorization: Bearer <key>` 或 `apikey: <key>` | **不绑定 UID**；每次请求必须带有效 `X-Uid` 指定代表的用户；仍需工具白名单与过期时间（推荐） |
| OAuth access token（`mbo_at_` 前缀） | 经 OAuth 2.1 授权的 MCP 客户端（用户授权码或预注册机密 `client_credentials`） | app-user `POST /oauth/token` 签发（见 [MCP OAuth 2.1 授权](architecture/mcp-oauth.md)）；请求头 `Authorization: Bearer <access_token>` | 不透明 token，由 app-content-mcp 调 app-user `/oauth/introspect` 校验；工具白名单来自 token 的 `mcp:tool:*` scope；与 API Key 并存 |

管理台 / 内部签发 API 生成的 Key 格式为 `mcm_` 加 32 字节随机数（base64url）。明文只在创建或轮换响应中出现一次，之后只保留前缀用于识别。

## 调用方类型与请求方式

| callerType | 投递 Key 的请求头 | 身份（uid） | 典型调用方 |
| --- | --- | --- | --- |
| `service` | `apikey: <key>` | 必填 `X-Uid`，来自调用方 | 内部服务（app-ts 等） |
| `external` | `Authorization: Bearer <key>` | 固定 `boundUid`；请求里的 `X-Uid` 被忽略 | 外部单用户宿主 / CLI / 脚本 |
| `third_party` | `Authorization: Bearer <key>` **或** `apikey: <key>` | 必填 `X-Uid`，每次请求可不同 | 可信第三方服务（代用户调用） |
| `oauth` | `Authorization: Bearer <mbo_at_ access_token>` | `authorization_code` token（及带 `bound_uid` 的 `client_credentials` token）固定为 token 内 uid，请求 `X-Uid` 被忽略；无绑定 `client_credentials` token 必填 `X-Uid` | 支持 OAuth 2.1 的 MCP 客户端 / 预注册机密服务 |

- 三种动态 Key 都必须带非空 `allowedTools`（1..64 个工具名）；`tools/list` 只返回白名单内工具，`tools/call` 对白名单外工具返回拒绝信息，`board://` 资源读取同样受限。
- `apikey` 请求头存在时优先按服务模式鉴权，未通过不会回落到 `Authorization`：`service` / `third_party` Key 可用 `apikey`；`external` 只能走 Bearer。`third_party` 是唯一两种头都能使用的类型。
- Bearer 路径的凭据解析顺序：先比对旧静态 Bearer token；未命中且 OAuth 已启用且 token 以 `mbo_at_` 开头时走 OAuth 内省；其余仍走动态 API Key 校验（`mcm_`）。OAuth 启用时，Bearer 路径的 401 会带 `WWW-Authenticate: Bearer resource_metadata="<PRM URL>"`（无效 token 追加 `error="invalid_token"`）；OAuth 关闭时 401 与旧行为一致。
- `oauth` 凭据受 `mcp:tool:<toolName>` scope 约束（12 个工具一一对应），语义与动态 Key 的 `allowedTools` 相同；内部服务仍应使用 `service` Key（或旧静态服务 key），OAuth 的 `client_credentials` 只对预注册机密客户端开放。
- 旧静态凭据（`CONTENTMCP__SERVER__SERVICE_API_KEY` + `X-Uid`；`CONTENTMCP__SERVER__AUTH_TOKEN`）完全保留，行为不变；它们不受 `allowedTools` 限制。
- 浏览器/带 `Origin` 的调用需命中 `CONTENTMCP__SERVER__ALLOWED_ORIGINS`（默认空白名单会 403）；服务端到服务端调用通常不带 Origin。

调用示例（third_party，Bearer 形态）：

```bash
# 与普通 MCP 调用相同，只是在 /mcp 上多带 X-Uid
curl -sS http://app-content-mcp:8019/mcp \
  -H "Authorization: Bearer $MCP_API_KEY" \
  -H "X-Uid: 12345" \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

## 存储与校验

- app-admin 拥有 `mcp_api_keys` 表（与 `admin_user`、`admin_session`、`admin_audit`、`admin_invite` 同为管理台自有表）。表中只保存 SHA-256 摘要、前缀、状态、有效期、工具白名单、调用方类型/名称、绑定 UID、签发人和审计字段，不保存明文 Key。`third_party` 行的 `bound_uid` 为 NULL，`caller_type` 为 `third_party`（无需改表结构）。
- app-content-mcp 收到入站凭据后先计算 SHA-256 摘要，再调用 app-admin 的内部接口 `POST /internal/mcp-keys/verify`（请求体仅含摘要，`X-Internal-Key` 对应 `MCP_KEY_VERIFY_KEY`）。app-admin 校验状态和有效期，并更新 `last_used_at`。
- app-content-mcp 在进程内缓存校验结果，默认有效期 15 秒；无效结果最多缓存 5 秒。缓存过期后 app-admin 不可用、超时或返回非 200 时，请求按失败处理（fail closed），不会复用过期授权。
- 因此撤销/禁用/过期/权限变更的最长生效延迟约为缓存 TTL（默认 15 秒）；如需更快生效，可缩短 `CONTENTMCP__KEYSERVICE__CACHE_TTL_SECONDS`，代价是更频繁地调用校验接口。
- 两个内部接口使用**两把独立凭据**：`/internal/mcp-keys/verify` 的 `X-Internal-Key` 必须等于 `MCP_KEY_VERIFY_KEY`（= app-content-mcp 的 `CONTENTMCP__KEYSERVICE__API_KEY`）；`/internal/mcp-keys/issue` 的 `X-Internal-Key` 必须等于另一把 `MCP_KEY_ISSUE_KEY`（app-admin 侧 `APPADMIN__MCP__ISSUE_KEY`）。**校验凭据不能签发 Key**，两把密钥必须不同；任一未配置时对应接口返回 503（fail closed），互不影响。
- `/internal/mcp-keys/verify` 与 `/internal/mcp-keys/issue` 都不经过 APISIX 或 OpenResty 暴露，只在内部网络由 app-admin API 提供；app-admin API 自身仍只绑定回环/集群内 Service。这两个路由免 CSRF Origin 校验（服务端调用不带 Origin），但仍受 `security.ip_allowlist` 约束：若启用了管理台 IP 白名单，请把 app-content-mcp 所在容器/集群网段加入白名单，或改用仅内网可达的网络策略保护。

校验返回的授权会约束工具调用：只有 `allowedTools` 中的工具可以被调用。`service` 与 `third_party` 的 UID 来自每次请求的 `X-Uid`（`service` 由受信内部服务填；`third_party` 代表其用户）；`external` 的 UID 来自 `boundUid`，请求中的 `X-Uid` 会被忽略。工具白名单为空或未包含目标工具时，工具调用返回拒绝信息。

## 凭据自检 / 内省：`POST /mcp/keys/verify`

app-content-mcp 在同一个 MCP 监听端口上提供 `POST /mcp/keys/verify`，供内部服务与第三方服务在调用工具前确认“这个 Key 是否有效、代表谁、能调哪些工具、何时过期”。它不是 MCP 协议方法（不走 JSON-RPC），只是普通 JSON 接口；**鉴权链、限流、并发闸门与 `/mcp` 完全一致**，能通过本接口的凭据就是能调 `/mcp` 的凭据。

> 网络可达性：`POST /mcp/keys/verify` 与 `/mcp` 现在都有**公开网关路径**：OpenResty 的精确 location `/mindbase/api/v1/mcp/keys/verify`（与 `/mindbase/api/v1/mcp` 并列）→ APISIX `mcp_public` 路由（精确 `/mcp/keys/verify` 与 `/mcp`；无 forward-auth、无 proxy-rewrite，保留 `X-Uid`）→ app-content-mcp:8019。内部调用仍可经容器网络直连 `http://app-content-mcp:8019`（Compose 宿主只绑定 `127.0.0.1:8019`；K8s Service 为 ClusterIP）。公网路径同样受 OAuth 启用时的 `WWW-Authenticate: Bearer resource_metadata="..."` 挑战。

请求：

- 方法必须是 `POST`；请求体为空。
- 请求头与调用 MCP 时完全相同：`Authorization: Bearer <key>`、`Authorization: Bearer <mbo_at_ OAuth access_token>` 或 `apikey: <key>`；`service` / `third_party` 需另带 `X-Uid`；静态凭据亦可使用。OAuth token 仅在 OAuth 已启用且为 `mbo_at_` 前缀时走内省，其余 Bearer 仍按动态 Key 校验。
- 例：`curl -sS -X POST http://app-content-mcp:8019/mcp/keys/verify -H "Authorization: Bearer $MCP_API_KEY" -H "X-Uid: 12345"`；OAuth token 同法（`Authorization: Bearer $ACCESS_TOKEN`，token 带 uid 时无需 `X-Uid`）。

成功（HTTP 200）响应字段：

| 字段 | 说明 |
| --- | --- |
| `valid` | 成功时恒为 `true`（失败走 HTTP 401/403/503，不回 `valid:false`） |
| `authMode` | `service`（经 `apikey` 头或静态服务 Key）或 `bearer`（经 `Authorization`，含 OAuth） |
| `callerType` | `static-service` / `static-bearer` / `service` / `external` / `third_party` / `oauth` |
| `callerName` | 动态 Key 的调用方名称；OAuth 为 token 内省的 `client_name`（空则 `client_id`）；静态凭据省略 |
| `keyId` | 动态 Key 的公开 ID（`mcpk_...`）；OAuth 为 token 的 `jti`（`mbo_tok_...`，非 access token 原文）；静态凭据省略 |
| `uid` | 生效的 uid：`service`/`third_party` 为请求 `X-Uid`；`external` 为 `boundUid`；静态 Bearer 为配置的 `CONTENTMCP__UPSTREAM__UID`；**OAuth** 为 token 带的内省 `uid`，无绑定 `client_credentials` token 则为请求 `X-Uid`；0/未配置时省略 |
| `restricted` | 是否受 `allowedTools` 约束（静态凭据为 `false`；OAuth 恒为 `true`） |
| `allowedTools` | `restricted=true` 时的工具白名单数组（`[]` 表示拒绝全部工具）；静态凭据为 `null`；OAuth 由 token 的 `mcp:tool:*` scope 映射（每个 scope 对应同名工具） |
| `expiresAt` | 动态 Key 的过期时间（RFC3339）；OAuth 为 access token 的 `exp`（RFC3339）；静态凭据或未设过期时省略 |

失败状态与 `/mcp` 一致（鉴权先于方法判断：未通过鉴权时任何方法都是 401）：`401` 凭据缺失/无效/类型不匹配/`third_party` 或无绑定 OAuth token 缺少有效 `X-Uid`；`403` Origin 不在白名单；`429` 全局或按 uid 令牌桶限流；`405` 已鉴权但非 POST（带 `Allow: POST`）；`503` Key 校验或 OAuth 内省依赖不可用、或并发闸门拒绝。响应不包含原始 Key、OAuth token 或其摘要；内省走同一校验（并可能按节流刷新 `last_used_at`）。

## 内部编程签发：`POST /internal/mcp-keys/issue`

除管理台页面外，内部自动化（运维脚本、受信内部服务）可通过 app-admin 的内部签发 API 生成 API Key：

- 路径：`POST /internal/mcp-keys/issue`（app-admin API，集群内 / 回环 HTTP(S)，不经 APISIX）
- 鉴权：`X-Internal-Key: $MCP_KEY_ISSUE_KEY`（app-admin 侧 `APPADMIN__MCP__ISSUE_KEY`）——**独立于 verify key**，校验凭据不能签发 Key；无需管理员会话、无需 Origin。
- 请求体与 `POST /api/mcp-keys` 完全相同：

```json
{
  "name": "Partner Acme Service",
  "callerType": "third_party",
  "callerName": "partner-acme",
  "allowedTools": ["list_notes", "get_note"],
  "expiresAt": "2027-01-31T00:00:00Z"
}
```

  - `service` / `third_party`：`callerName` 必填（小写字母 / 数字及 `. _ -`，以字母或数字开头，1..64 字符）；`third_party` 不允许 `boundUid`。
  - `external`：`boundUid` 必填（正整数，可传字符串避免大整数精度问题）；`callerName` 省略时默认 `external`。
  - `allowedTools` 必填且非空；`expiresAt` 可选（RFC3339 或本地时间 `YYYY-MM-DDTHH:MM:SS`，必须晚于当前时间）。
- 可选 `X-Operator: <label>`：写入 `mcp_api_keys.created_by` 与 `admin_audit.admin_name` 的归属标签，实际值为 `internal:<label>`（无标签时为 `internal-api`）；超过 64 字符会截断。
- 成功：`201 {"key": <McpKeyView>, "secret": "mcm_..."}`，明文只返回这一次；同时写入一条 `mcp_key_create` 审计。
- 失败：`401 {"detail":"invalid internal key"}`（缺失/错误 `X-Internal-Key`，包括拿 verify key 来 issue，均在解析请求体之前判定）；`400` 参数校验失败（与 `POST /api/mcp-keys` 同一套校验）；`503 {"detail":"MCP key issuance not configured"}`（`APPADMIN__MCP__ISSUE_KEY` 未配置，fail closed；不影响 verify 与旧静态 key）。
- 该凭据具备**签发能力**，属于高权限密钥：仅发给受信内部调用方 / 运维自动化，纳入 `security.ip_allowlist` 与网络策略，不要交给第三方；与 `MCP_KEY_VERIFY_KEY` 分开保管/轮换；如怀疑泄露，轮换 `MCP_KEY_ISSUE_KEY` 并审计 `mcp_key_create`。

## 管理台操作

入口：管理台左侧导航「MCP Key」（`/mcp-keys`）。

- 列表展示名称、Key 前缀、调用方类型与名称、绑定 UID、工具白名单、状态、有效期、最近使用时间和签发信息；支持按调用方类型、状态、工具和关键字筛选。
- 只读角色（`viewer`）只能查看脱敏信息和状态，不能创建、修改、禁用、启用、轮换或撤销。
- `admin` 可创建 Key：选择调用方类型（服务 / 外部 / 第三方服务）、填写名称、服务调用方名称或外部绑定 UID、勾选工具白名单、可选设置过期时间。第三方服务 Key 不填绑定 UID，调用时由每次请求的 `X-Uid` 指定用户。创建成功后弹出一次性明文，请立即保存到调用方配置；关闭后无法再次查看。
- 修改策略：可修改名称、工具白名单和过期时间（调用方类型 / 调用方名称 / 绑定 UID 不可改）。
- 禁用/启用：禁用后立即（在缓存 TTL 内）失效，可重新启用；已撤销不可恢复。
- 轮换：为同一调用方策略创建新 Key，并让旧 Key 在宽限期内继续有效（默认 300 秒，可设为 0 立即过期）；新 Key 继承 `callerType` / `callerName` / 绑定 UID 等策略。新 Key 明文只展示一次；轮换后请更新调用方配置并在宽限期结束前确认。
- 撤销：不可逆；可填写原因。撤销后的 Key 不能启用或轮换。

所有创建、修改、禁用、启用、轮换、撤销操作写入 `admin_audit`，动作名为 `mcp_key_*`；审计详情不包含明文 Key 或完整摘要。

## 配置

密钥只写入 `.env` / Kubernetes Secret；URL、缓存 TTL 等普通配置写入服务配置或部署清单。

| 变量/配置 | 服务 | 说明 |
| --- | --- | --- |
| `MCP_KEY_VERIFY_KEY`（`.env`） | app-admin / app-content-mcp | `/internal/mcp-keys/verify` 的 `X-Internal-Key` 凭据（app-content-mcp 动态 Key 校验）；`scripts/init-env.sh` 生成独立随机值。留空时动态 Key 校验禁用（issue 可独立配置），仍接受旧静态 key |
| `APPADMIN__MCP__VERIFY_KEY` | app-admin | 映射自 `MCP_KEY_VERIFY_KEY`；未配置时 `/internal/mcp-keys/verify` 返回 503 |
| `MCP_KEY_ISSUE_KEY`（`.env`） | app-admin（签发调用方自行持有） | `/internal/mcp-keys/issue` 的 `X-Internal-Key` 凭据；**必须与 `MCP_KEY_VERIFY_KEY` 不同**；`scripts/init-env.sh` 生成独立随机值。留空时内部签发禁用（503），不影响校验 |
| `APPADMIN__MCP__ISSUE_KEY` | app-admin | 映射自 `MCP_KEY_ISSUE_KEY`；未配置时 `/internal/mcp-keys/issue` 返回 503 |
| `CONTENTMCP__KEYSERVICE__API_KEY` | app-content-mcp | 映射自 `MCP_KEY_VERIFY_KEY` |
| `CONTENTMCP__KEYSERVICE__URL` | app-content-mcp | 默认 `https://app-admin-api:8016`（Compose）；K8s 为 `http://app-admin:8016`；`deploy/docker` 为 `http://app-admin-api:8016`。Compose 使用 TLS 时证书 SAN 需包含 `app-admin-api`（`scripts/gen-certs.sh` 已加入）；若沿用未含该 SAN 的旧证书或改用其他主机名，请更新证书或显式覆盖此 URL |
| `CONTENTMCP__KEYSERVICE__CACHE_TTL_SECONDS` | app-content-mcp | 校验结果缓存秒数，默认 15 |
| `CONTENTMCP__KEYSERVICE__TIMEOUT_MS` | app-content-mcp | 校验请求超时毫秒，默认 2000 |
| `MCP_OAUTH_RESOURCE_SERVER_SECRET`（`.env`） | app-user / app-content-mcp | OAuth 2.1 内省客户端共用 secret：映射为 app-user `APPAUTH__MCP_OAUTH__RESOURCE_SERVER_CLIENT_SECRET` 与 app-content-mcp `CONTENTMCP__OAUTH__CLIENT_SECRET`；须 ≥16 字符、独立于其他 secret；任一侧为空会关闭 OAuth 或导致内省失败（API Key 不受影响）；详见 [MCP OAuth 2.1 授权](architecture/mcp-oauth.md) |
| `MCP_OAUTH_ISSUER` / `MCP_OAUTH_RESOURCE_URL` / `MCP_OAUTH_API_BASE_URL` / `MCP_OAUTH_AUTHORIZATION_PAGE_URL` / `MCP_OAUTH_RESOURCE_METADATA_URL` | app-user / app-content-mcp（Compose、deploy/docker、K8s） | 公开 origin 覆盖项（默认 `https://localhost` 系；`.env.example` 有注释示例）。**K8s 已可选映射** 5 项（optional `secretKeyRef` → `mindbase-env`：app-user 4 项、app-content-mcp 3 项），缺失/为空时不注入；对外域名部署须在 `.env`/`.env.k8s` 同时设置完整 5 项并重建 Secret/Pod；详见 [MCP OAuth 2.1 授权](architecture/mcp-oauth.md) |

Compose 与 K8s 默认保留旧静态 key（`CONTENT_MCP_SERVICE_KEY`、`CONTENT_MCP_AUTH_TOKEN`）以支持先双运行再迁移。动态校验未配置或 app-admin 不可用时，旧静态 key 不受影响；动态 Key 在缓存过期后会按 fail closed 拒绝。

## 迁移与双运行

1. 部署包含 `mcp_api_keys` 表的新版 app-admin，并配置相同的 `MCP_KEY_VERIFY_KEY` 给 app-admin 与 app-content-mcp（`scripts/init-env.sh` 会生成；旧 `.env` 需手工补充并重建 Secret）。若要使用内部编程签发，再配置独立的 `MCP_KEY_ISSUE_KEY` → app-admin `APPADMIN__MCP__ISSUE_KEY`（`init-env.sh` 同样生成；不要与 `MCP_KEY_VERIFY_KEY` 相同）；仅用管理台签发可不配。
2. 用管理员登录管理台，先为 app-ts 创建一个服务 Key，工具白名单至少包含 12 个内容域工具，把明文写入 app-ts 的 `CONTENT_MCP__API_KEY` 并重启/滚动更新；也可用 `POST /internal/mcp-keys/issue` 由内部自动化签发。其余服务 key 与外部 token 可继续使用旧值。
3. 为外部宿主创建外部 Key（绑定 UID + 工具白名单），把调用方从 `Authorization: Bearer $CONTENT_MCP_AUTH_TOKEN` 切换到新 Key；调用方无需再传 `X-Uid`（传了也会被忽略）。
4. 为需要代用户调用的可信第三方服务创建第三方服务 Key（`callerType=third_party`，不绑 UID，工具白名单 + 建议过期时间）；第三方每次请求传 `X-Uid`，并可在调用前用 `POST /mcp/keys/verify` 自检 Key/权限。
5. 验证所有调用方都已切换后，可清除 app-content-mcp 的旧 `CONTENTMCP__SERVER__SERVICE_API_KEY` / `CONTENTMCP__SERVER__AUTH_TOKEN`，并撤销测试 Key；`APISIX_MCP_KEY` 与 `CONTENT_MCP_SERVICE_KEY` 的拆分保持独立。
6. 需要回滚时，保留旧静态 key 即可让旧调用方继续工作；动态 Key 的 `mcp_api_keys` 表为增量表，回滚应用版本不会影响其他表。

OAuth 2.1 与上述迁移互不依赖：不配置 `MCP_OAUTH_RESOURCE_SERVER_SECRET`（两边同空）时 OAuth 校验关闭，API Key 路径照常工作；配置后 API Key 仍全部可用，仅多出 `mbo_at_` Bearer 的 OAuth 校验分支。面向支持标准 MCP 授权的第三方客户端时，优先引导其走 OAuth（DCR + 用户同意），而非为其签发可代表多用户的 `third_party` Key。

## 安全边界与已知限制

- 动态 Key 的校验依赖 app-admin；app-admin 不可用时缓存过期后的新请求会失败。若需要更高可用性，可调大缓存 TTL（延长撤销延迟）或后续引入校验服务的多副本/共享缓存。
- 服务 Key 代表受信内部调用方，由调用方通过 `X-Uid` 指定实际用户；不要把服务 Key 分发给外部客户端。外部单用户调用方使用外部 Key（固定 UID）。
- **第三方服务 Key（`third_party`）可代表任意有效 `X-Uid` 调用**，信任等级等同于服务 Key：只签发给可信第三方服务，务必限制 `allowedTools`、设置过期时间，并在合作终止/泄露时立即禁用或吊销。只需要代表单一用户的第三方，优先用 `external`（`boundUid`）Key。
- `/internal/mcp-keys/issue` 可生成 Key，使用独立的 `MCP_KEY_ISSUE_KEY`（校验凭据 `MCP_KEY_VERIFY_KEY` 不能签发），属于高权限内部能力，不得暴露给第三方；如需更小爆炸半径，可按操作者拆分多把签发凭据或改为人工经管理台签发后停用该接口。`/mcp/keys/verify` 仅对已持有有效凭据的调用方返回其自身授权范围，不提供匿名探测其他 Key 的能力。
- 工具白名单只约束 MCP 工具调用；调用方仍需遵守最小权限原则。写操作不自动重试，网络失败时由调用方确认结果后再决定是否重试。
- 不把 Key 写入日志、审计详情、错误信息或前端状态；管理台只展示前缀。
- **OAuth 2.1**（`mbo_at_` Bearer）与 API Key 是不同的信任链路：OAuth token 由 app-user 签发并经 RS 内省校验，权限来自 `mcp:tool:*` scope，身份来自 token uid（或未绑定 `client_credentials` 的 `X-Uid`）；OAuth 校验依赖 app-user 可用性，内省故障时 OAuth token 请求 503 fail closed，但不影响 API Key/旧静态凭据。OAuth 的安全边界（DCR 只发公开客户端、`client_credentials` 仅预注册机密、缓存撤销延迟、无审计表等）见 [MCP OAuth 2.1 授权](architecture/mcp-oauth.md)。
