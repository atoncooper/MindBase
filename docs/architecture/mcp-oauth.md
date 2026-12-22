# MCP OAuth 2.1 授权（标准 OAuth 链）

app-content-mcp 支持标准 MCP Authorization 流程：**OAuth 2.1（OAuth 2.0 + PKCE 必填）**。app-user 作为内置授权服务器（Authorization Server，AS），app-content-mcp 作为资源服务器（Resource Server，RS）。API Key 继续并存：静态 key、管理台/内部签发动态 Key（`mcp_api_keys`、`POST /internal/mcp-keys/issue`），以及**用户自助个人 Key**（用户端 `/mcp/keys` → `/settings/mcp/api-keys`；`callerType=external`、`callerName=personal`、`boundUid=ownerUid=本人 uid`，只代表本人，用于不支持 OAuth 的客户端）。本页只描述 OAuth 链路；API Key 与 OAuth 在 `/mcp` 与 `/mcp/keys/verify` 上的并存、优先级与个人 Key 的信任模型见 [MCP API Key 管理](../mcp-api-keys.md)。

相关实现/文档：

- app-user OAuth AS：`internal/service/auth/oauth_provider.go`（核心逻辑与校验）、`internal/router/auth/oauth.go`（路由与错误响应）、`internal/config/auth.go`（`MCPOAuthProviderConfig` 与 env）、`internal/model/auth/oauth.go` / `internal/repo/auth/oauth_server.go`（模型/持久化）、`internal/infra/db/auth/db.go`（`oauth_*` 表 DDL）、`cmd/app-user/cleanup.go`（过期清理）、`tests/oauth_flow_test.go`
- app-content-mcp Resource Server：`internal/oauthverify/oauthverify.go`（内省与缓存）、`internal/serve/oauth_resource.go`（PRM 与 `WWW-Authenticate`）、`internal/serve/auth_keys.go`（凭据解析顺序）、`internal/serve/introspect.go`（`/mcp/keys/verify`）、`internal/config/oauth.go`
- 前端授权同意页：`frontendv2/app/oauth/authorize/page.tsx`、`frontendv2/components/oauth/authorize-*.ts(x)`、`frontendv2/lib/api/oauth.ts`；`frontendv2/components/route-guard.tsx` 已将 `/oauth/authorize` 设为公开路由（未登录弹出 LoginModal，保留完整授权 query）
- 网关/部署：`apisix/apisix.yaml.template`（`mcp_public` / `oauth_as_public` / `oauth_as_metadata` / `oauth_protected_resource_metadata` 与 `upstream-app-content-mcp`）、`apisix/render-config.sh`（K8s 拓扑改写）、`openresty/locations.conf`、`compose/apps.yml`、`deploy/docker`、`deploy/k8s`、`.env.example`、`scripts/init-env.sh`、`scripts/check_compose_effective_env.py`
- API Key：[MCP API Key 管理](../mcp-api-keys.md)

## 角色与默认公共 URL

| 配置 | 默认值 | 说明 |
| --- | --- | --- |
| issuer（AS 身份） | `https://localhost` | 部署时改为实际公开 origin（不带路径、无 query/fragment） |
| API base（OAuth 端点前缀） | `https://localhost/mindbase/api/v1` | 经 OpenResty/APISIX 的公开 API 前缀 |
| authorization page | `https://localhost/oauth/authorize` | 浏览器打开的同意页（Next.js 页面，即 AS metadata 的 `authorization_endpoint`） |
| MCP resource | `https://localhost/mindbase/api/v1/mcp` | 公共 MCP 端点（同时是 access token 的 `aud` / `resource`） |
| PRM URL | `https://localhost/.well-known/oauth-protected-resource` | RFC 9728 文档；另支持 path 形式（`.../oauth-protected-resource/<resource-path>`，见下） |
| AS metadata | `https://localhost/.well-known/oauth-authorization-server` | RFC 8414 文档；另提供 `/.well-known/openid-configuration` 别名 |

默认值面向本地 Compose（`https://localhost`）。部署到其他 origin 时，**issuer / API base / 同意页 / resource 必须一起改成同一个公开 origin**：app-user 只根据 `issuer` 派生未显式设置的同意页 URL，**不会**从 `issuer` 派生 `api_base_url` 与 `resource`（二者仍是各自的默认值）。

### 端点

除两个根 domain 的 metadata 外，下列路径均在公开 API base 下（如 `https://localhost/mindbase/api/v1/oauth/token`）；APISIX 观测到的是剥离 `/mindbase/api/v1` 后的裸路径：

| 方法 | 路径（API base 下） | 鉴权 | 说明 |
| --- | --- | --- | --- |
| GET | `/.well-known/oauth-authorization-server`（根 domain） | 无 | RFC 8414 元数据；`Cache-Control: no-store` |
| GET | `/.well-known/openid-configuration`（根 domain） | 无 | 同一元数据的别名 |
| POST | `/oauth/register` | 无（DCR 公开端点） | RFC 7591 动态客户端注册；仅公开 PKCE 客户端 |
| GET | `/oauth/authorize` | **MindBase 会话 Bearer**（`Authorization: Bearer <session_token>`） | 同意页调用的 JSON 检查接口 |
| POST | `/oauth/authorize` | **MindBase 会话 Bearer** | 同意页调用的决定接口，JSON body 带 `decision=approve\|deny` |
| POST | `/oauth/token` | OAuth 客户端认证（公开客户端仅 `client_id`；机密客户端 Basic 或 `client_secret_post`） | `authorization_code` / `refresh_token` / `client_credentials` |
| POST | `/oauth/introspect` | OAuth 客户端认证（仅 `can_introspect=true` 的机密客户端） | RFC 7662 内省；RS 与受信校验方调用 |
| POST | `/oauth/revoke` | OAuth 客户端认证 | RFC 7009 撤销 |

- 同意页本身是 **frontendv2 的页面** `GET https://<公开 origin>/oauth/authorize`（根路径，Next.js `app/oauth/authorize/page.tsx`，由 OpenResty `location /` 交给 frontend），与 API base 下的 `GET/POST .../oauth/authorize`（app-user 的 JSON 接口）**不是同一个 URL**。授权页不会直接请求 app-user 的内部路径，而是经 `lib/api/oauth.ts` 走公开 API base。
- OAuth 错误统一为 JSON `{"error":"...","error_description":"...","detail":"..."}`（`detail` 与 `error_description` 相同，便于前端直接展示）；使用 HTTP 400/401/403/500 等标准状态。`invalid_client` 且请求使用了 HTTP Basic 时响应带 `WWW-Authenticate: Basic realm="oauth"`。metadata/register/token/introspect/authorize 的成功与错误响应、OAuth 未启用 503、`/oauth/revoke` 成功（200 空 body）均带 `Cache-Control: no-store`（token 另带 `Pragma: no-cache`）；仅 `authGuard` 的普通 401 与未启用 metadata 404 由 handler 写 `no-store`（见代码）。
- OAuth 关闭（`auth.mcp_oauth.enabled=false` 或 `APPAUTH__MCP_OAUTH__ENABLED=false`）时：两个 metadata 返回 `404`；其余 OAuth 端点返回 `503`，body `{"error":"temporarily_unavailable","error_description":"OAuth is not enabled","detail":"OAuth is not enabled"}`（`/oauth/authorize` 仍先经过会话鉴权中间件）。API Key 不受影响。
- `token_type_hint` 可随 `/oauth/introspect` 表单提交，但当前实现不依据它分流：内省始终按 access token 摘要查询，refresh token 一律返回 `active:false`。

**标准发现流程**：MCP 客户端请求 `/mcp` 未带凭据 → RS 返回 401 `WWW-Authenticate: Bearer resource_metadata="https://localhost/.well-known/oauth-protected-resource"`（OAuth 启用时）→ 取 PRM → 取 AS metadata（issuer 的 `/.well-known/oauth-authorization-server` 或 `/.well-known/openid-configuration`）→ 可选 DCR → 浏览器打开 `authorization_endpoint` → 用户登录并同意 → 回调 `redirect_uri?code=...&state=...` → `POST /oauth/token` 用 code + PKCE verifier（公开客户端）或 code + 客户端凭据（机密客户端）换 token → 带 `Authorization: Bearer <access_token>` 调 `/mcp`。

## Scopes（工具权限）

OAuth 用**按工具粒度的 scope**；每个 scope 对应一个 MCP 工具：`mcp:tool:<toolName>`，共 12 个（app-user 的 `SupportedOAuthScopes` 与 app-content-mcp 的 `oauthScopesSupported` 一致）：

| Scope | 工具 |
| --- | --- |
| `mcp:tool:list_boards` | 列出/搜索白板 |
| `mcp:tool:get_board` | 读取白板 |
| `mcp:tool:create_board` | 创建白板 |
| `mcp:tool:update_board` | 更新白板 |
| `mcp:tool:delete_board` | 删除白板 |
| `mcp:tool:pin_board` | 置顶白板 |
| `mcp:tool:save_note` | 创建/保存笔记 |
| `mcp:tool:list_notes` | 列出笔记 |
| `mcp:tool:get_note` | 读取笔记 |
| `mcp:tool:update_note` | 更新笔记 |
| `mcp:tool:save_quiz` | 保存测验 |
| `mcp:tool:save_grading` | 保存批改 |

- 请求 `scope` 省略时：`client_credentials` 与 `authorization_code` 都使用该客户端允许的全部 scope（不省略时逐项展示/校验）；DCR 未传 `scope` 时默认授予全部 12 个工具 scope。请求了未知或该客户端未允许的 scope → `invalid_scope`（400）。
- `authorization_code` 换 token 与 `refresh_token` 刷新时都可用 `scope` 进一步收窄（必须是原 grant 的子集），token 响应里的 `scope` 是最终生效值。
- access token 只允许 scope 对应工具：`tools/list` 过滤，`tools/call` 越权返回拒绝（tool error），日志/计数的拒绝原因记为 `denied`；白板资源读取要求 `mcp:tool:get_board`，`resources/list` 要求 `mcp:tool:list_boards` 或 `mcp:tool:get_board`。动态 API Key 的 `allowedTools` 语义与此一致。
- 当前 AS 对带 grant 的客户端要求至少 1 个 scope，且只接受上述 12 个 `mcp:tool:*` scope，因此正常签发的 token 至少包含一个工具 scope。RS 端对缺少工具 scope 的内省结果仍较宽容：`allowedTools=[]` 的 token 可完成 MCP 握手，但 `tools/list` 为空、工具调用被拒。

## 客户端模型

### 1. 预注册客户端（推荐给服务端第三方 / 内部服务；机密，也允许显式公开客户端）

配置在 app-user 的 `default.yaml` `auth.mcp_oauth.clients`，或用环境变量 `APPAUTH__MCP_OAUTH__CLIENTS_JSON` 传 JSON 数组（**整体覆盖** YAML 列表；JSON 解析失败会启动报错）。字段：

```json
[
  {
    "client_id": "partner-acme",
    "client_secret": "<随机 32+ 字节>",
    "client_name": "Partner Acme",
    "redirect_uris": ["https://partner.example/oauth/callback"],
    "grant_types": ["authorization_code", "refresh_token", "client_credentials"],
    "scopes": ["mcp:tool:list_notes", "mcp:tool:get_note"],
    "bound_uid": null,
    "can_introspect": false,
    "token_endpoint_auth_method": "client_secret_basic"
  }
]
```

启动时（`NewOAuthProvider`）逐项校验，失败即**启动失败**：

- `client_id`：匹配 `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`，与所有预注册客户端及资源服务器客户端全局唯一；重复或非法 → 启动失败。
- `client_name`：清理控制字符后最多 100 个 rune；省略时取 `client_id`。
- `token_endpoint_auth_method`：`client_secret_basic` / `client_secret_post` / `none`。省略时：有 `client_secret` 取 `client_secret_basic`，否则 `none`。`none` 时不得提供 secret；机密客户端 secret 至少 16 字符（只比较 SHA-256 摘要）。
- `grant_types`：`authorization_code` / `refresh_token` / `client_credentials` 的子集；`refresh_token` 必须同时包含 `authorization_code`；`none`（公开）客户端不得含 `client_credentials`。
- `redirect_uris`：最多 10 个；授权码流程至少 1 个；必须为 `https://`，或 loopback `http://localhost` / `http://127.0.0.1` / `http://[::1]`；禁止 fragment/userinfo；长度 ≤500。
- `scopes`：`mcp:tool:*` 子集；当 `grant_types` 非空时必须至少 1 个；仅做内省/无 grant 的客户端可为空。
- `bound_uid`：正整数；**只对 `client_credentials` 有意义**，配置了它却没有 `client_credentials` grant 会被拒绝。
- `can_introspect`：是否允许调用 `/oauth/introspect`。默认 false；资源服务器客户端自动为 true。

`bound_uid` 规则：`client_credentials` 若设置了 `bound_uid`，token 的 acting uid 固定为该 uid，请求里的 `X-Uid` 被忽略；若为空，**每次调 MCP 必须带正整数 `X-Uid`**（服务自身作为受信调用方，代表的 uid 由调用方给出）。`authorization_code` token 的 uid 永远是授权用户，`X-Uid` 被忽略。

### 2. 资源服务器客户端（自动预注册）

- `client_id` = `auth.mcp_oauth.resource_server_client_id`（默认 `mcp-resource-server`）；secret = `auth.mcp_oauth.resource_server_client_secret`（环境 `APPAUTH__MCP_OAUTH__RESOURCE_SERVER_CLIENT_SECRET`，兜底读取裸变量 `MCP_OAUTH_RESOURCE_SERVER_SECRET`；compose 映射为 `MCP_OAUTH_RESOURCE_SERVER_SECRET` 注入）。
- 自动注册的客户端名为 `MCP Resource Server`，仅 `client_secret_basic`（HTTP Basic）、`can_introspect=true`，**没有任何 grant / scope**，不能换 token；secret ≥16 字符。它占用该 `client_id`，与预注册客户端重名会启动失败。
- secret 为空时不注册该客户端（app-user 启动继续，日志告警 `[MCP_OAUTH] resource-server client secret missing; /oauth/introspect will reject app-content-mcp ...`），此后 app-content-mcp 的内省会得到 401 `invalid_client`。
- app-content-mcp 侧 `CONTENTMCP__OAUTH__CLIENT_SECRET` 为空时 OAuth 校验整体关闭，**不会**发内省请求；API Key 正常。两边 secret 必须一致：只配一边会出现「RS 发内省 → 401 → 503 fail closed」或「RS 不接受 OAuth token、AS 却有客户端」的不对称状态；`scripts/check_compose_effective_env.py` 会断言 Compose 两侧同值或同空、且不等于其他既有密钥。

### 3. 动态客户端注册（DCR，RFC 7591）

`POST /oauth/register`，`Content-Type: application/json`，无需认证。**只创建公开客户端**（`token_endpoint_auth_method=none`、无 secret、响应不含 `client_secret`），`grant_types` 只能是 `authorization_code` 与可选的 `refresh_token`；`client_credentials` 被拒绝（避免匿名注册后冒充任意 `X-Uid`）。预注册的机密客户端能力不受 DCR 影响。`dcr_enabled=false` 时返回 403 `invalid_request`，AS metadata 不包含 `registration_endpoint`。

请求字段（与 RFC 7591 对应）：

- `client_name`：默认 `MCP Client`，最多 100 rune。
- `redirect_uris`：必填 1..10 个；规则同预注册（https 或 loopback http；非法 → `invalid_redirect_uri`）。
- `grant_types`：缺省 `["authorization_code"]`；可加 `refresh_token`；必须包含 `authorization_code`；其它值 → `invalid_client_metadata`。
- `response_types`：缺省 `["code"]`；只允许 `code`。
- `token_endpoint_auth_method`：缺省 `none`；任何其它值 → `invalid_client_metadata`。
- `scope`：可选、空格分隔；缺省 = 全部 12 个工具 scope；未知/不支持 → `invalid_scope`（400）。

响应 `201`：`client_id`（`mbo_cli_` + 24 位 hex）、`client_id_issued_at`（Unix 秒）、`client_name`、`redirect_uris`、`grant_types`、`response_types`、`token_endpoint_auth_method`、`scope`。不支持客户端管理/更新/删除，不返回 `registration_access_token`。

## 授权码 + PKCE 流程

1. **打开同意页**：`GET https://localhost/oauth/authorize?response_type=code&client_id=...&redirect_uri=...&scope=...&state=...&code_challenge=...&code_challenge_method=S256&resource=...`。这是 Next.js 页面；若未登录会内联弹出 MindBase 登录框（与首页相同），登录成功后页面自动继续。页面在 `route-guard` 中属于公开路由，完整授权 query 保留；会话过期导致的 401 由 `lib/api/oauth.ts` 保留，不会跳回首页丢失授权请求。前端先做基本 query 校验，再调用 app-user 的 `GET {API base}/oauth/authorize`（`Authorization: Bearer <MindBase 会话 token>`）。
2. **`GET /oauth/authorize`（JSON 检查接口）**：校验 `client_id`、客户端允许 `authorization_code`、`response_type=code`、`redirect_uri` 与注册值**精确匹配**（若请求省略 `redirect_uri` 且客户端只注册了 1 个，则取该唯一值）、`state` 长度 ≤512、`code_challenge`（必填，base64url 无填充 43 字符，解码后 32 字节）与 `code_challenge_method=S256`（必填；`plain` 等一律拒绝）、`scope`（子集）、`resource`（若提供必须等于配置的 MCP resource，否则缺省为该 resource；不等 → `invalid_target`）。返回：

```json
{"client_id":"partner-acme","client_name":"Partner Acme","redirect_uri":"https://partner.example/oauth/callback","state":"...","resource":"https://localhost/mindbase/api/v1/mcp","scopes":["mcp:tool:list_notes","mcp:tool:get_note"]}
```

   无效客户端/回调/参数 → 400 `{"error":"invalid_request","detail":"...","error_description":"..."}`（**不重定向**、不展示授权按钮）；未知 client_id 同样是 400 `invalid_request`。未登录/会话无效 → **401 `{"detail":"..."}`**（由 MindBase `authGuard` 返回的普通会话错误，不是 OAuth error 信封；同意页保留 query 并弹出登录框）；OAuth 未启用先返回 503。
3. **用户同意/拒绝**：页面 `POST {API base}/oauth/authorize`（会话 Bearer）body 为上述参数 + `decision`（`approve`/`deny`）。后端**重新完整校验**所有参数并再次确认会话 uid。同意 → 生成 `mbo_ac_` 前缀的一次性授权码（默认 10 分钟有效，DB 只存 SHA-256 摘要），返回 `{"redirect_uri":"<redirect_uri>?code=...&state=..."}`，页面跳转；拒绝 → 返回 `{"redirect_uri":"<redirect_uri>?error=access_denied&state=..."}`。`state` 原样回传（为空则不带）。未知 decision → 400 `invalid_request`。
4. **换取 token**：`POST /oauth/token`，`Content-Type: application/x-www-form-urlencoded`：`grant_type=authorization_code&code=...&redirect_uri=...&code_verifier=...` + 客户端认证（公开客户端只需 `client_id`；机密客户端 Basic 或 `client_secret_post`，与客户端注册的认证方式不一致会 401 `invalid_client`）。校验：code 存在、属于该客户端、未用过且未过期、授权用户仍为 active；`redirect_uri` 必须与授权请求解析出的值一致（授权请求省略且客户端只有 1 个注册回调时，token 请求也可省略）；`code_verifier` 匹配 `^[A-Za-z0-9._~-]{43,128}$` 且 `S256(code_verifier)==code_challenge`（PKCE 失败不会消耗 code，可修正后重试）；`scope` 可选、须为授权码 scope 子集；`resource` 若提供须等于授权码 resource。之后原子标记 code 已用（重放 → `invalid_grant`）。成功返回（`refresh_token` 仅在客户端 `grant_types` 含 `refresh_token` 时返回；DCR 客户端需在注册时显式申请）：

```json
{"access_token":"mbo_at_...","token_type":"Bearer","expires_in":3600,"refresh_token":"mbo_rt_...","scope":"mcp:tool:list_notes mcp:tool:get_note"}
```

5. **刷新**：`grant_type=refresh_token&refresh_token=...` + 客户端认证。要求客户端允许 `refresh_token`、token 存在且属于该客户端、未撤销、refresh 未过期、原 grant 为 `authorization_code`（`client_credentials` 没有 refresh）且授权用户仍为 active。可传更窄的 `scope`（原 scope 子集）和匹配的 `resource`。刷新是**单次使用并轮换**：先原子撤销旧 token 行（旧 access + 旧 refresh 立即失效），再签发新 access + 新 refresh（新 jti）；重放已轮换的旧 refresh → `invalid_grant`。access token 默认 3600s、refresh 默认 30 天（可配置；refresh TTL 必须 ≥ access TTL）。

## Client Credentials 流程

`POST /oauth/token`，`grant_type=client_credentials&scope=...&resource=...` + 机密客户端认证（Basic 或 post，按注册方式）。仅预注册且 `grant_types` 含 `client_credentials` 的客户端可用（DCR 注册时即拒绝 `client_credentials`；DCR 客户端请求该 grant 会得到 `unauthorized_client` 400）。返回 access token（无 `refresh_token`）。

- `scope` 省略 = 客户端全部允许 scope；否则必须是子集，否则 `invalid_scope`。
- `resource` 省略 = 配置的 MCP resource；否则必须精确相等（`invalid_target`）。
- token 的 acting uid：客户端有 `bound_uid` → 该 uid（忽略请求 `X-Uid`）；否则 token 不携带 uid，**调用 MCP 时必须带正整数 `X-Uid`**。

## Token 内省（RFC 7662）`POST /oauth/introspect`

- 认证：HTTP Basic 或 `client_id`/`client_secret` form，按客户端注册的 `token_endpoint_auth_method`；只有 `can_introspect=true` 的客户端可用（否则 403 `unauthorized_client`；认证失败 401 `invalid_client`）。资源服务器客户端自动具备该权限；预注册业务客户端默认 false，需显式 `can_introspect:true`。
- 请求：`token=<access_token>&token_type_hint=access_token`。`token` 为空 → 400 `invalid_request`。返回 `200`；未知/过期/已撤销/refresh token、**绑定用户被禁用/删除/不存在（`uid` 行）** → `{"active":false}`（不返回其它字段，也不区分未知与过期）。有效 access token：

```json
{
  "active": true,
  "scope": "mcp:tool:list_notes mcp:tool:get_note",
  "client_id": "partner-acme",
  "client_name": "Partner Acme",
  "sub": "42",
  "uid": 42,
  "aud": "https://localhost/mindbase/api/v1/mcp",
  "iss": "https://localhost",
  "exp": 1760000000,
  "iat": 1759996400,
  "nbf": 1759996400,
  "jti": "mbo_tok_...",
  "token_type": "Bearer",
  "grant_type": "authorization_code"
}
```

- `sub`：有 acting uid 时为该 uid 的十进制字符串；`client_credentials` 无 `bound_uid` 时为 `client_id`。`uid` 字段**仅在存在 acting uid 时出现**（RS 据此决定是否需要 `X-Uid`）。
- `client_name` 取客户端当前名称，找不到客户端时回落 `client_id`；`jti` = `mbo_tok_` + 24 位 hex（token 行 `token_id`，非 token 原文）；`iat`=`nbf`=`created_at`；`aud` 是 token 的资源（MCP 公共 URL），`iss` 等于配置的 issuer。
- RS 必须自行校验 `iss` / `aud` / `exp` / `nbf`（见下）；`scope` 的 `mcp:tool:<name>` 生成 `allowedTools`；`client_name` 用于日志/审计的 caller 标识。

## Token 撤销（RFC 7009）`POST /oauth/revoke`

- 请求：`token=<access_token 或 refresh_token>`（可带 `token_type_hint`，当前不依据它分流）；客户端认证。只撤销**属于该认证客户端**的 token（按 access/refresh 摘要匹配同一行，整行置 `revoked_at`；因此撤销 refresh 会同时使配对的 access 失效）。
- 未知 / 属于其他客户端 / 已撤销的 token 一律静默忽略并返回 `200`（空 body），不泄露存在性；`token` 为空返回 400 `invalid_request`。认证失败 401。
- RS 的缓存意味着撤销后最长约 15 秒（默认正缓存 TTL）内仍可能被接受，之后的下一次内省返回 `active:false`。

## Resource Server 行为（app-content-mcp）

**凭据解析顺序**（`AuthWithOAuth`）：

1. `apikey` 请求头存在 → 公网拒绝，内网只走服务模式（静态或动态 service Key），未通过不回落到 `Authorization`。
2. 否则看 `Authorization`：
   - 缺失 → 401；OAuth 启用时带 `WWW-Authenticate: Bearer resource_metadata="<PRM URL>"`（无 `error`），禁用时保留旧 `Bearer realm="app-content-mcp"`。
   - 精确等于旧静态 Bearer token（常量时间比较）→ 直接放行（`static-bearer`，行为不变）。
   - 否则取 Bearer 值；**仅当 OAuth 启用且 token 以 `mbo_at_` 开头**时走 RFC 7662 内省；其余 Bearer 仍走既有动态 API Key 校验（`mcm_`）。
3. OAuth token 校验结果：
   - 内省返回无效（`Valid=false`）→ 401 `invalid bearer token`，带 `WWW-Authenticate: Bearer resource_metadata="...", error="invalid_token"`。
   - 内省依赖失败（网络错误、超时、非 200、响应体无法解析、字段类型非法）→ **503** `mcp credential verification unavailable`（fail closed），不缓存失败。
   - 有效 → 身份 uid 取 token 的 `uid`（`authorization_code` 与带 `bound_uid` 的 `client_credentials`）；token 无 `uid`（无绑定 `client_credentials`）时必须带正整数 `X-Uid`，否则 401（`oauth access token requires a valid X-Uid header`，挑战不带 `error`）。请求里多余的 `X-Uid` 在 token 带 uid 时被忽略。
   - 写入身份：`authMode=bearer`、`callerType=oauth`、`callerName=client_name`（空则 client_id）、`keyId=jti`、`restricted=true`、`allowedTools` 来自 scope、`expiresAt=exp`。成功日志：`[CONTENTMCP] oauth bearer authenticated`（含 `caller`、`key_id`、`uid`，不含 token）；拒绝日志只记 `reason`（如 `issuer_mismatch`/`audience_mismatch`/`token_expired`/`inactive`），不含 token。
4. OAuth 未启用（缺 secret 或必要 URL）时：所有原 API Key/静态 Bearer 行为逐字节不变；`mbo_at_` 前缀会被当成普通动态 Key 校验（通常无效），不会触发内省。

**内省结果校验与缓存**（`oauthverify.HTTPVerifier`）：

- 直接向 `CONTENTMCP__OAUTH__INTROSPECTION_URL` POST `application/x-www-form-urlencoded`（`token` + `token_type_hint=access_token`），HTTP Basic 的 id/secret 做 RFC 6749 form-urlencode；请求不经过环境 HTTP 代理（`transport.Proxy=nil`）；超时默认 2s。
- 期望 `active=true` 且 `iss == CONTENTMCP__OAUTH__ISSUER`、`aud`（字符串或数组）包含 `CONTENTMCP__OAUTH__RESOURCE_URL`、`exp` 存在且 `now < exp`、`nbf` 若存在允许 5 秒时钟偏差；`active=false`、`iss`/`aud` 不符、缺少/过期 `exp`、`nbf` 未到（> now+5s）→ 无效（401）。JSON 非法或字段类型非法（如 `uid` 非数字、`exp` 非时间、`aud` 非字符串/数组）→ 视为依赖失败（503），不当作无效 token；`uid`/`sub`/`scope`/`aud` 缺失或 null 按空值处理（多数会导致无效，而非 503）。
- 正缓存：默认 15s，且**不会超过 token 自己的 exp**；负缓存（inactive/iss 或 aud 不符/过期等）默认 5s，且不超过正缓存 TTL；缓存键是 token 的 SHA-256 摘要，原始 token 不进缓存/日志。内存缓存上限 1024 条（溢出先清过期再逐出），进程级、多副本不共享。
- PRM 与 401 挑战：`GET /.well-known/oauth-protected-resource` 与 `/.well-known/oauth-protected-resource/<任意子路径>` 由 app-content-mcp 自身提供，**不套用**鉴权/Origin/限流链（只在外层统一 RequestID/AccessLog/Metrics 内）；两种路径返回同一文档；仅 `GET`（其余 405 `Allow: GET`）；OAuth 禁用时 404。文档字段固定为 `resource` / `authorization_servers`（单元素 issuer）/ `scopes_supported`（12 个）/ `bearer_methods_supported:["header"]`。401 的 `resource_metadata` 取 `CONTENTMCP__OAUTH__RESOURCE_METADATA_URL`（空则回落默认值），并做 CR/LF/引号清洗。

```json
{
  "resource": "https://localhost/mindbase/api/v1/mcp",
  "authorization_servers": ["https://localhost"],
  "scopes_supported": ["mcp:tool:list_boards", "mcp:tool:get_board", "mcp:tool:create_board", "mcp:tool:update_board", "mcp:tool:delete_board", "mcp:tool:pin_board", "mcp:tool:save_note", "mcp:tool:list_notes", "mcp:tool:get_note", "mcp:tool:update_note", "mcp:tool:save_quiz", "mcp:tool:save_grading"],
  "bearer_methods_supported": ["header"]
}
```

- `POST /mcp/keys/verify` 的凭据自检同样接受 OAuth token，返回 `valid:true`、`authMode=bearer`、`callerType=oauth`、`callerName`、`keyId=jti`、`uid`（token uid 或请求 `X-Uid`）、`restricted=true`、`allowedTools`（来自 `mcp:tool:*` scope，空数组表示拒绝全部）、`expiresAt`（RFC3339）。失败状态与 `/mcp` 相同（401/403/429/405/503）。

## AS 元数据（RFC 8414，实际实现）

`GET /.well-known/oauth-authorization-server` 与 `GET /.well-known/openid-configuration` 返回同一文档：

```json
{
  "issuer": "https://localhost",
  "authorization_endpoint": "https://localhost/oauth/authorize",
  "token_endpoint": "https://localhost/mindbase/api/v1/oauth/token",
  "introspection_endpoint": "https://localhost/mindbase/api/v1/oauth/introspect",
  "revocation_endpoint": "https://localhost/mindbase/api/v1/oauth/revoke",
  "registration_endpoint": "https://localhost/mindbase/api/v1/oauth/register",
  "scopes_supported": ["mcp:tool:list_boards", "..."],
  "response_types_supported": ["code"],
  "response_modes_supported": ["query"],
  "grant_types_supported": ["authorization_code", "refresh_token", "client_credentials"],
  "token_endpoint_auth_methods_supported": ["none", "client_secret_basic", "client_secret_post"],
  "introspection_endpoint_auth_methods_supported": ["client_secret_basic", "client_secret_post"],
  "revocation_endpoint_auth_methods_supported": ["none", "client_secret_basic", "client_secret_post"],
  "code_challenge_methods_supported": ["S256"]
}
```

`registration_endpoint` 仅在 `dcr_enabled=true` 时出现。没有 `jwks_uri` / `id_token_signing_alg_values_supported`（非 JWT）。元数据响应 `Cache-Control: no-store`。

## 配置

### app-user（授权服务器）

`default.yaml` 的 `auth.mcp_oauth`（默认值；部署到非 `https://localhost` 时必须覆盖 issuer / API base / 同意页 / resource）：

| 配置 / env | 默认 | 说明 |
| --- | --- | --- |
| `enabled` / `APPAUTH__MCP_OAUTH__ENABLED` | `true`（default.yaml） | 关闭后 metadata 404、其它 OAuth 端点 503；API Key 不受影响 |
| `issuer` / `APPAUTH__MCP_OAUTH__ISSUER` | `https://localhost` | AS issuer（必须与 metadata 中一致）；用 `APPAUTH__MCP_OAUTH__ISSUER` env 只覆盖 issuer 且未设置同意页 env 时，同意页自动派生为 `<issuer>/oauth/authorize`（YAML 中显式写了 issuer 则同意页仍取 YAML 值） |
| `api_base_url` / `APPAUTH__MCP_OAUTH__API_BASE_URL` | `https://localhost/mindbase/api/v1` | 公开 API 前缀（构造 token/introspect/revoke/register endpoint）；**不会**从 issuer 派生 |
| `authorization_page_url` / `APPAUTH__MCP_OAUTH__AUTHORIZATION_PAGE_URL` | `https://localhost/oauth/authorize` | 同意页 URL（metadata 的 `authorization_endpoint`）；留空时取 `issuer + "/oauth/authorize"` |
| `resource` / `APPAUTH__MCP_OAUTH__RESOURCE` | `https://localhost/mindbase/api/v1/mcp` | 唯一允许的 resource / `aud`；**不会**从 issuer 派生 |
| `access_token_ttl_seconds` / `APPAUTH__MCP_OAUTH__ACCESS_TOKEN_TTL_SECONDS` | `3600` | access token 有效期 |
| `refresh_token_ttl_seconds` / `APPAUTH__MCP_OAUTH__REFRESH_TOKEN_TTL_SECONDS` | `2592000` | refresh token 有效期（30 天）；必须 ≥ access TTL |
| `authorization_code_ttl_seconds` / `APPAUTH__MCP_OAUTH__AUTHORIZATION_CODE_TTL_SECONDS` | `600` | 授权码有效期 |
| `dcr_enabled` / `APPAUTH__MCP_OAUTH__DCR_ENABLED` | `true` | 是否开放 RFC 7591 DCR（关闭时 metadata 不含 registration_endpoint） |
| `resource_server_client_id` / `APPAUTH__MCP_OAUTH__RESOURCE_SERVER_CLIENT_ID` | `mcp-resource-server` | 内省客户端 ID（app-content-mcp 的 `CONTENTMCP__OAUTH__CLIENT_ID` 须一致） |
| `resource_server_client_secret` / `APPAUTH__MCP_OAUTH__RESOURCE_SERVER_CLIENT_SECRET`（兜底裸 env `MCP_OAUTH_RESOURCE_SERVER_SECRET`） | 空（`.env` `MCP_OAUTH_RESOURCE_SERVER_SECRET` 注入） | 与 app-content-mcp 的 `CONTENTMCP__OAUTH__CLIENT_SECRET` 同值；为空时不注册内省客户端（启动告警）；≥16 字符 |
| `clients` / `APPAUTH__MCP_OAUTH__CLIENTS_JSON` | `[]` | 预注册客户端列表；JSON 数组整体覆盖 YAML |

- issuer / api_base_url / authorization_page_url / resource 必须是绝对 http(s) URL、带 host、不得含 query/fragment；TTL 必须为正、refresh TTL ≥ access TTL。配置结构不合法 → 启动失败；预注册客户端/资源服务器客户端校验失败 → 启动失败（`fatal("init mcp oauth provider", err)`）。
- 仅当启用且资源服务器客户端 secret 缺失时打印启动告警（`[MCP_OAUTH] resource-server client secret missing; /oauth/introspect will reject app-content-mcp (set MCP_OAUTH_RESOURCE_SERVER_SECRET)`）；没有对 secret 的 `_FILE` 约定。
- 注意区分：这是**入站** OAuth AS（`auth.mcp_oauth`）；`settings.mcp.oauth` 是平台**出站**连接第三方 MCP 的客户端，两者无关。

### app-content-mcp（资源服务器）

| 配置 / env | 默认 | 说明 |
| --- | --- | --- |
| `CONTENTMCP__OAUTH__ISSUER` | `https://localhost` | 期望的 `iss`，同时是 PRM 的 `authorization_servers[0]` |
| `CONTENTMCP__OAUTH__RESOURCE_URL` | `https://localhost/mindbase/api/v1/mcp` | 期望的 `aud` / PRM `resource` |
| `CONTENTMCP__OAUTH__RESOURCE_METADATA_URL` | `https://localhost/.well-known/oauth-protected-resource` | 401 `WWW-Authenticate` 的 `resource_metadata`（也是 PRM 公开地址） |
| `CONTENTMCP__OAUTH__INTROSPECTION_URL` | `https://app-user:8006/oauth/introspect` | 内省端点；Compose 用 https；`deploy/docker` 与 K8s 用 `http://app-user:8006/oauth/introspect`（见部署差异） |
| `CONTENTMCP__OAUTH__CLIENT_ID` | `mcp-resource-server` | 内省客户端 ID，须与 app-user 一致 |
| `CONTENTMCP__OAUTH__CLIENT_SECRET` | 空（compose 来自 `MCP_OAUTH_RESOURCE_SERVER_SECRET`） | 与 app-user 的资源服务器 secret 相同；为空 = OAuth 校验关闭（API Key 仍可用） |
| `CONTENTMCP__OAUTH__CACHE_TTL_SECONDS` | `15` | 有效内省结果正缓存（且不超过 token exp） |
| `CONTENTMCP__OAUTH__NEGATIVE_CACHE_TTL_SECONDS` | `5` | 无效结果缓存（≤ 正缓存 TTL） |
| `CONTENTMCP__OAUTH__TIMEOUT_MS` | `2000` | 单次内省超时；超时/依赖失败 → 503 fail closed |

`CONTENTMCP__OAUTH__CLIENT_SECRET` 为空即 OAuth 禁用（即便其它 URL 都有默认值）；issuer/resource/introspection/metadata 四个 URL 始终校验格式（即使 OAuth 关闭，写错的 URL 会启动失败）。所有配置均无 `_FILE` 约定。

### 部署环境变量（Compose / deploy docker / K8s）

| 宿主 env | 作用 |
| --- | --- |
| `MCP_OAUTH_RESOURCE_SERVER_SECRET` | 唯一必需的密钥：app-user `APPAUTH__MCP_OAUTH__RESOURCE_SERVER_CLIENT_SECRET` 与 app-content-mcp `CONTENTMCP__OAUTH__CLIENT_SECRET` 同值；`scripts/init-env.sh` 生成随机值，`.env.example` 有说明；必须独立于其他 secret（`check_compose_effective_env.py` 校验）；轮换需两边同时更新并重启；K8s 由 `mindbase-env` 的该键 optional `secretKeyRef` 注入两服务 |
| `MCP_OAUTH_ISSUER` | 同时映射 app-user `APPAUTH__MCP_OAUTH__ISSUER` 与 app-content-mcp `CONTENTMCP__OAUTH__ISSUER`（compose/apps.yml、deploy/docker；K8s 两服务均以 optional `secretKeyRef` 读取该键） |
| `MCP_OAUTH_API_BASE_URL` | 仅 app-user `APPAUTH__MCP_OAUTH__API_BASE_URL`（K8s app-user 已 optional `secretKeyRef` 映射） |
| `MCP_OAUTH_AUTHORIZATION_PAGE_URL` | 仅 app-user `APPAUTH__MCP_OAUTH__AUTHORIZATION_PAGE_URL`（K8s app-user 已 optional `secretKeyRef` 映射） |
| `MCP_OAUTH_RESOURCE_URL` | 同时映射 app-user `APPAUTH__MCP_OAUTH__RESOURCE` 与 app-content-mcp `CONTENTMCP__OAUTH__RESOURCE_URL`（K8s 两服务均以 optional `secretKeyRef` 读取该键） |
| `MCP_OAUTH_RESOURCE_METADATA_URL` | 仅 app-content-mcp `CONTENTMCP__OAUTH__RESOURCE_METADATA_URL`（K8s app-content-mcp 已 optional `secretKeyRef` 映射） |

这些是可选的**部署差异覆盖**（非密钥；`.env.example` 现以**注释示例**列出完整 5 项，缺省仍为 `https://localhost` 系）。Compose 根栈与 deploy/docker 通过 compose 环境插值映射全部六项（含 secret）；**K8s 清单已以 `optional: true` 的 `secretKeyRef` 映射** 5 个 URL 键 + 内省 secret 到 `mindbase-env`（来源 `.env` / `.env.k8s`），**缺失/为空时不注入**，服务回落 `default.yaml` 的 `https://localhost` 默认值。对外域名部署时，**5 个 URL 必须一起设置**（`MCP_OAUTH_ISSUER`、`MCP_OAUTH_API_BASE_URL`、`MCP_OAUTH_AUTHORIZATION_PAGE_URL`、`MCP_OAUTH_RESOURCE_URL`、`MCP_OAUTH_RESOURCE_METADATA_URL`）：写入 `.env`（K8s 为 `.env.k8s` → `mindbase-env`）后重建 Secret 并重启 app-user / app-content-mcp。

### 部署差异（必须对齐）

| 部署 | 内省 URL（RS→AS） | TLS / APISIX 上游 | 外部 origin 覆盖 |
| --- | --- | --- | --- |
| 根 `docker-compose.yml` / `compose/apps.yml` | `https://app-user:8006/oauth/introspect`（app-user 8006 HTTPS） | app-content-mcp 8019 HTTPS；APISIX `upstream-app-content-mcp` 为 https | 已映射 `MCP_OAUTH_*`，默认 localhost |
| `deploy/docker` | `http://app-user:8006/oauth/introspect`（app-user 在该栈监听明文 HTTP 8006） | app-content-mcp TLS 默认关（`CONTENT_MCP_TLS_ENABLED=false`）；APISIX 清单设 `APISIX_TOPOLOGY=k8s`（拓扑与 K8s 类似），`render-config.sh` 同样把 `upstream-app-content-mcp` 改写为 http | 已映射 `MCP_OAUTH_*`，默认 localhost |
| `deploy/k8s` | `http://app-user:8006/oauth/introspect`（app-user 明文 HTTP） | app-content-mcp TLS 默认关；APISIX 设 `APISIX_TOPOLOGY=k8s`，`render-config.sh` 会把 `upstream-app-content-mcp` 的 scheme 与主动/被动健康检查类型改为 http（同时改写 app-ts/app-user/app-cloud 与 forward-auth 地址） | **已可选映射（optional secretKeyRef → `mindbase-env`）**：app-user 映射 `MCP_OAUTH_ISSUER`→`APPAUTH__MCP_OAUTH__ISSUER`、`MCP_OAUTH_API_BASE_URL`→`APPAUTH__MCP_OAUTH__API_BASE_URL`、`MCP_OAUTH_AUTHORIZATION_PAGE_URL`→`APPAUTH__MCP_OAUTH__AUTHORIZATION_PAGE_URL`、`MCP_OAUTH_RESOURCE_URL`→`APPAUTH__MCP_OAUTH__RESOURCE`；app-content-mcp 映射 `MCP_OAUTH_ISSUER`→`CONTENTMCP__OAUTH__ISSUER`、`MCP_OAUTH_RESOURCE_URL`→`CONTENTMCP__OAUTH__RESOURCE_URL`、`MCP_OAUTH_RESOURCE_METADATA_URL`→`CONTENTMCP__OAUTH__RESOURCE_METADATA_URL`。缺失/为空时不注入 → 默认 `https://localhost`；对外域名部署须在 `.env`/`.env.k8s` **同时设置完整 5 项**并重建 Secret/Pod，且保证 issuer/resource/PRM 一致（仅改一边会被 iss/aud 校验拒绝） |

## 数据表（app-user 自有，CREATE-ONLY）

DDL 在 `internal/infra/db/auth/db.go`，均在 `ownedTables` 内；迁移策略仍是 CREATE-ONLY（无 ALTER）。预注册客户端在配置中，**不落库**。

- `oauth_clients`：仅存 DCR 动态注册的公开客户端。`client_id` varchar(64) PK、`client_name`、`token_endpoint_auth_method`（默认 `none`）、`secret_hash` char(64) 可空（DCR 恒为空）、`redirect_uris` text（JSON）、`scopes` text（JSON）、`grant_types` varchar(128)（JSON）、`created_at`、`updated_at`。
- `oauth_codes`：`code_hash` char(64) PK（授权码 SHA-256 摘要）、`client_id`、`uid`、`redirect_uri`、`scope`、`resource`、`code_challenge`、`code_challenge_method`（默认 S256）、`expires_at`、`used_at` 可空、`created_at`；一次性（换 token 时条件更新 `used_at`）。索引 `expires_at`、`client_id`。
- `oauth_tokens`：`id` 自增 PK、`token_id`（jti，唯一；`mbo_tok_` + 24 hex）、`client_id`、`uid` 可空、`grant_type`、`scope`、`resource`、`access_hash` char(64) 唯一、`refresh_hash` char(64) 唯一可空、`expires_at`、`refresh_expires_at` 可空、`revoked_at` 可空、`created_at`；不存明文 token。索引 `client_id`、`expires_at`。refresh 轮换与撤销都是给该行写 `revoked_at`，同一行的旧 access 随之失效。
- 清理任务（`cmd/app-user/cleanup.go`，启动后不久执行一次、之后每日）：删除 `oauth_codes` 中 `expires_at < now - 1 天` 的行；删除 `oauth_tokens` 中 `expires_at < now - 30 天` 且（`refresh_expires_at` 为空或 `< now - 30 天`）的行。撤销不删除行，只置 `revoked_at`。
- 表内无外键约束（与 DDL 一致）；不做跨服务直读，仅 app-user 访问。

## 网关 / 部署

- **APISIX**（`apisix/apisix.yaml.template`）：
  - `upstream-app-content-mcp`：`https://app-content-mcp:8019`（Compose 默认；K8s 由 `APISIX_TOPOLOGY=k8s` 改写为 http）、读超时 3600s（Streamable HTTP 的 GET SSE 长连接）、主动健康检查 `/health`。
  - `mcp_public`（priority 60）：**精确** `/mcp` 与 `/mcp/keys/verify`（不能扩成 `/mcp/*`：`/mcp/servers/*` 属 app-ts 的 `chat_ts` 用户 MCP 设置路由）；无 forward-auth、proxy-rewrite 覆盖 `X-MCP-Public: 1`（保留客户端 `X-Uid`）；RS 自验 Bearer/API Key。挂 `request-id` 与按 `remote_addr` 的 `limit-req`（30 rps / burst 20）；timeout connect 5s / send 30s / read 3600s。
  - `oauth_as_public`（priority 60）：`/oauth`、`/oauth/*` → `upstream-app-user-auth`；无 forward-auth；`proxy-rewrite` 剥离客户端伪造的 `X-Uid`/`X-Roles`；`limit-req` 20 rps / burst 20。app-user 自己验证会话 Bearer（同意 API）或 OAuth 客户端凭据。
  - `oauth_as_metadata`：仅 GET `/.well-known/oauth-authorization-server`、`/.well-known/openid-configuration` → app-user；`limit-req` 20/20。
  - `oauth_protected_resource_metadata`：仅 GET `/.well-known/oauth-protected-resource`、`/.well-known/oauth-protected-resource/*` → app-content-mcp；`limit-req` 20/20。
- **OpenResty**（`openresty/locations.conf`）：
  - 根 domain：精确 `/.well-known/oauth-authorization-server`、`/.well-known/openid-configuration`，前缀 `^~ /.well-known/oauth-protected-resource`（覆盖 path 形式）→ APISIX，`proxy_cache off`。
  - `location = /mindbase/api/v1/mcp`：精确匹配，`proxy_buffering off`、`proxy_cache off`、`proxy_read_timeout 3600s`、`limit_conn 20`、`limit_req burst=30`（支持 Streamable HTTP SSE）。
  - `location = /mindbase/api/v1/mcp/keys/verify`：精确匹配，不缓存不缓冲，`proxy_read_timeout 300s`。
  - `location ^~ /mindbase/api/v1/oauth/`：前缀匹配，`proxy_buffering off`、`proxy_cache off`、`limit_req burst=60`（浏览器同意页与第三方客户端可能共用出口 IP），rewrite 剥前缀后转发 APISIX。
  - `/mindbase/api/v1/mcp/servers/*` 等仍走 `location ^~ /mindbase/api/v1/`（app-ts 用户 MCP 设置）；同意页 `/oauth/authorize`（根路径）由 `location /` 交给 frontend（Next.js 页面），不经 APISIX。
  - `/mindbase/api/v1/internal/*` 在边缘直接 404（内部端点不可从公网到达）。
- **X-Uid**：`/mcp` 经网关后仍保留客户端自带的 `X-Uid`（仅无 `bound_uid` 的 `client_credentials` 需要它）；网关不得 remove `X-Uid`。OAuth 授权码 token（及带 `bound_uid` 的 `client_credentials` token）忽略 `X-Uid`（身份来自 token 的 uid）。
- **第三方网络可达性**：外部 MCP 客户端只需访问公开入口的 `/mcp`、`/mcp/keys/verify`、`/oauth/*`（API base 下）、`/.well-known/*` 与同意页 `/oauth/authorize`；不需要访问容器端口 8019。Compose 仍只把 app-content-mcp 绑定到回环（8019 调试口），公网/跨机接入走既有 edge/网关/隧道；K8s 的 `app-content-mcp` Service 仍是 ClusterIP（经 APISIX 而非 Service 暴露）。`/health` 与 `/metrics` 仍只供容器内网/回环，不新增 APISIX 路由。
- **部署契约自检**：`scripts/check_compose_effective_env.py` 断言 Compose 生效配置中 app-user 与 app-content-mcp 的 OAuth secret 同值或同空，且与 `APISIX_CONSUMER_KEY`/`APISIX_MCP_KEY`/`APISIX_SANDBOX_KEY`/`CONTENT_MCP_SERVICE_KEY`/`MCP_KEY_VERIFY_KEY`/`MCP_KEY_ISSUE_KEY`/`MCP_KEY_USER_MANAGE_KEY`/`PAY_OPS_KEY` 不同。

## 安全边界与已知限制

- OAuth token 是**不透明随机 token + RFC 7662 内省**（非 JWT/JWKS）；RS 依赖 app-user 可用性：缓存过期后内省故障/超时/非 200/响应非法 → 503 fail closed，绝不复用过期授权。正缓存 15s 意味着撤销/过期最多延迟约 15s（且不超过 token 自身 exp）。
- **账号安全事件联动**：`uid` 非空的 token 在内省、`authorization_code` 换 token、`refresh_token` 刷新、带 `bound_uid` 的 `client_credentials` 签发时都会核对 `users.status`/软删除（与 session `authGuard` 同一 active 语义）；被禁用/删除的账号立即得到 `active:false`/`invalid_grant`。`DELETE /auth/tokens`（退出所有设备）与 `POST /auth/password/reset` 在撤销 MindBase session 的同时，会把该 uid 的 `oauth_tokens.revoked_at` 与未用 `oauth_codes.used_at` 置位（`OAuthProvider.RevokeAllForUser`），撤销后 access/refresh/未用授权码均立即失效；仅退出当前设备（单 session）不撤销 OAuth 授权，需通过 `/oauth/revoke` 单独撤销。
- DCR 只允许公开客户端（无 secret、仅授权码+PKCE），`client_credentials` 只对预注册机密客户端开放。DCR 匿名开放，限流只在网关（APISIX/OpenResty 按 IP）；app-user 自身**没有**额外的 DCR 客户端数量上限或验证码/人机校验，公网部署时依赖网关限流与监控，或设 `APPAUTH__MCP_OAUTH__DCR_ENABLED=false` 关闭动态注册。动态注册的客户端名/回调会展示在同意页，用户应确认回调域名。
- 授权码流程强制 PKCE S256（`code_challenge` 必须是 32 字节摘要的 base64url、43 字符）；公开客户端必须提供 `code_verifier`（43–128 字符）。`redirect_uri` 精确匹配（单回调客户端可省略）；授权码/refresh token 单次使用并轮换；不校验授权码与客户端绑定以外的 user-agent 等。
- **未实现**：OIDC `id_token`、JWT 签名/JWKS、用户同意持久化（每次授权重新确认）、refresh token 家族级重用检测（仅旧 refresh 失效并返回 `invalid_grant`）、DCR 客户端管理/更新/删除端点、`/oauth/token` 的客户端认证失败限速/锁定。
- `can_introspect=true` 的客户端可查看任意 token 的非秘密元数据（含 uid、scope、jti 等，不含 token 原文）；只授予资源服务器/受信校验方。introspection 端点通过 HTTP Basic/post 认证，不能在公网匿名调用；`/oauth/*` 仍经网关公网可达，请使用强 secret。
- 预注册客户端 secret 与资源服务器 secret 在进程内只存/比较 SHA-256 摘要（配置明文仅在内存/启动配置中；DCR 公开客户端无 secret）；DB 只存 code/token 摘要。不要提交真实值到仓库；轮换 `MCP_OAUTH_RESOURCE_SERVER_SECRET` 需同时更新 app-user 与 app-content-mcp（并重建 Secret / 重启），且需≥16 字符。
- **审计现状**：OAuth AS 目前没有写入 `user_security_events` 或专门的 OAuth 审计表/结构化事件日志；可观测性依赖 app-user 的 AccessLog（query 中 `code`/`token` 等敏感键脱敏）和 metrics，以及 app-content-mcp 的 `oauth bearer authenticated`/拒绝日志（caller、key_id=jti、uid、reason；不含 token/secret）。授权同意、token 签发、撤销、内省调用没有独立审计记录；需要合规审计的部署应外接访问日志或补实现。
- 其他限制：无 token 主动 revoke 触发的 RS 缓存失效推送（依赖 TTL）；无 CORS 专门配置（OAuth 端点面向服务端/浏览器页面同源场景，由 app-user 全局 CORS 配置约束）；introspection 未做结果级别的 per-token 限流（网关按 IP 限流）；`_FILE` secret 约定未覆盖 OAuth secret；K8s 的 5 个公开 URL 为 optional 映射，缺失/为空时仍为 `https://localhost` 默认值，对外域名部署须在 `.env`/`.env.k8s` 同时设置完整 5 项并重建 Secret/Pod（见部署差异）；`deploy/k8s/30-apps/apisix.yaml` 注释已把 app-ts/app-user/app-cloud/app-content-mcp 列为明文 HTTP 上游。
