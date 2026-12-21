# app-content-mcp — 内容域 MCP Server（Go）

内容域 MCP 工具面：把 app-content 的 board/note/quiz 能力以 12 个 MCP 工具暴露给 app-ts agent 等宿主；单进程、单端口、单 `/mcp` 端点（另有同端口的凭据自检 `POST /mcp/keys/verify`）。入站鉴权支持 API Key（旧静态 key / 管理台动态 Key）与标准 **MCP OAuth 2.1 Resource Server** 两种方式并存，详见下文与 [MCP OAuth 2.1 授权](../../docs/architecture/mcp-oauth.md)。

## 端口与传输

- 容器端口：`8019`；`/mcp`（streamable-http，可启用 HTTPS）；`POST /mcp/keys/verify`（凭据内省，普通 JSON，同 `/mcp` 鉴权链）；`/health` 与 `/metrics` 为容器内网/回环探针。
- **公开网关路径（与直连并存）**：`/mcp` 与 `/mcp/keys/verify` 还经 OpenResty 精确 location `/mindbase/api/v1/mcp`、`/mindbase/api/v1/mcp/keys/verify` → APISIX `mcp_public` 路由（精确 `/mcp`、`/mcp/keys/verify`；不做 forward-auth、不重写 `X-Uid`）公开暴露，由本服务自验 API Key / OAuth Bearer。OAuth 相关的 `/.well-known/oauth-protected-resource*`（本服务）、`/.well-known/oauth-authorization-server` / `/.well-known/openid-configuration`（app-user）与 `/mindbase/api/v1/oauth/*`（app-user）也经 APISIX/OpenResty；同意页 `/oauth/authorize` 由 frontend 提供。完整路由见 [MCP OAuth 2.1 授权](../../docs/architecture/mcp-oauth.md) 与 [openresty-edge](../../docs/architecture/openresty-edge.md)。
- **app-ts 直连仍然存在**：app-ts 经容器网络直连 `http://app-content-mcp:8019/mcp`（内部服务模式 `apikey` + `X-Uid`），与公开网关路径并存；本服务经 APISIX 内部路由调用 app-content（`/internal/{board,note,quiz}/*`）。**`/health`、`/metrics` 不经 APISIX/OpenResty 暴露**（未加网关路由）。

## 部署

- Compose：`docker compose up -d app-content-mcp`（默认主栈已包含）；依赖 `app-content` 与 APISIX 内部 consumer key（`APISIX_MCP_KEY`，旧 .env 留空时回落 `APISIX_CONSUMER_KEY`；K8s 必须显式提供）。
- K8s：`deploy/k8s/30-apps/app-content-mcp.yaml`；TLS 证书为可选 Secret `app-content-mcp-certs`。
- 主要 env：`CONTENTMCP__UPSTREAM__BASE_URL` / `UPSTREAM__API_KEY`、`CONTENTMCP__SERVER__AUTH_TOKEN` / `SERVICE_API_KEY`、`CONTENTMCP__OAUTH__*`（OAuth Resource Server，见下）、`TLS__*`；详见 [configuration](../../docs/architecture/configuration.md)。
- 动态 Key 校验 env：`CONTENTMCP__KEYSERVICE__URL`（默认 `https://app-admin-api:8016`）、`CONTENTMCP__KEYSERVICE__API_KEY`（映射 `MCP_KEY_VERIFY_KEY`）、`CACHE_TTL_SECONDS`（默认 15）、`NEGATIVE_CACHE_TTL_SECONDS`（默认 5）、`TIMEOUT_MS`（默认 2000）；详见 [MCP API Key 管理](../../docs/mcp-api-keys.md)。
- OAuth env：`CONTENTMCP__OAUTH__CLIENT_SECRET`（映射 `MCP_OAUTH_RESOURCE_SERVER_SECRET`）、`CONTENTMCP__OAUTH__ISSUER` / `RESOURCE_URL` / `RESOURCE_METADATA_URL`（来自 `MCP_OAUTH_ISSUER` / `MCP_OAUTH_RESOURCE_URL` / `MCP_OAUTH_RESOURCE_METADATA_URL` 可选覆盖，默认 `https://localhost` 系）、`INTROSPECTION_URL`（Compose 为 `https://app-user:8006/oauth/introspect`；`deploy/docker` 与 K8s 为 `http://...`）、`CLIENT_ID`（默认 `mcp-resource-server`）。**K8s 清单已可选映射**上述 3 项（optional `secretKeyRef` 读 `mindbase-env`），缺失/为空时不注入 → 默认 `https://localhost`；对外域名部署须在 `.env`/`.env.k8s` **同时设置完整 5 项**（含 app-user 的 `MCP_OAUTH_API_BASE_URL` / `MCP_OAUTH_AUTHORIZATION_PAGE_URL`）并重建 Secret/Pod；详见下节与 [MCP OAuth 2.1 授权](../../docs/architecture/mcp-oauth.md)。

## 密钥分离

- 入站服务凭据 `CONTENTMCP__SERVER__SERVICE_API_KEY`（compose 新变量 `CONTENT_MCP_SERVICE_KEY`）用于校验调用方（app-ts 等）的 `apikey`；出站上游凭据 `CONTENTMCP__UPSTREAM__API_KEY`（`APISIX_MCP_KEY`）用于访问 APISIX `/internal/{board,note,quiz}/*` 路由，两者属于不同信任边界，应使用不同密钥。
- 兼容：旧单 key 配置（未设置 `CONTENT_MCP_SERVICE_KEY`，回落使用共享 consumer key）仍可启动；当 `SERVICE_API_KEY` 与 `UPSTREAM__API_KEY` 相同且均非空时，启动日志输出警告（不打印任何密钥值）。

## 动态 MCP API Key 校验

管理台或内部签发 API 生成的服务 / 外部 / 第三方服务 Key 由 app-content-mcp 通过 app-admin 的内部接口校验，与旧静态 key 双运行：

- 入站凭据为 `apikey`（服务模式，需 `X-Uid`）或 `Authorization: Bearer`（外部模式）。先比对旧静态 key；未命中且 `CONTENTMCP__KEYSERVICE__API_KEY` 已配置时，把原始 Key 的 SHA-256 摘要发往 `POST {CONTENTMCP__KEYSERVICE__URL}/internal/mcp-keys/verify`（`X-Internal-Key`），原始 Key 不离开本进程。Bearer 路径上的 OAuth token（`mbo_at_`）走独立的内省分支，见下节。
- 动态 Key 的三种 `callerType`：`service`（`apikey` + `X-Uid`，供 app-ts 等内部服务）；`external`（`Bearer`，固定 `boundUid`，请求里的 `X-Uid` 被忽略）；`third_party`（`Bearer` 或 `apikey` + **必填** `X-Uid`，不绑 UID，供可信第三方服务代用户调用）。`apikey` 头存在时按服务路径鉴权、不回落到 `Authorization`；`external` 只能走 Bearer。旧静态服务 key / 静态 Bearer 行为不变。
- 校验成功后在进程内缓存（默认 15s；无效结果 5s）。撤销/禁用/过期/工具权限变更最长约在缓存 TTL 后生效；缓存过期后 app-admin 不可用或超时返回 503（fail closed），不会复用过期授权。旧静态 key 不依赖该校验，仍可用。
- 授权结果：动态 `service` / `third_party` Key 需调用方传有效 `X-Uid`（`service` 为受信内部服务，`third_party` 为可信第三方服务，可逐请求代表不同用户）；动态 `external` Key 固定使用 `boundUid`；`allowedTools` 约束 `tools/list`、`tools/call` 及白板资源读取，空列表拒绝全部工具。拒绝日志包含 `caller`/`key_id`，不含原始 Key 或摘要。`third_party` Key 信任等级等同服务 Key——只签发给可信服务，限制 `allowedTools` 并设过期时间。
- 旧静态 Bearer 的 `CONTENTMCP__SERVER__BEARER_ALLOWED_TOOLS` 目前只约束 tools（`tools/list` / `tools/call`），**不约束** `resources/read` / `resources/list`（已知限制，待修）；管理台动态 Key 的 `allowedTools` 已覆盖白板资源读取。
- 本地开发或未配置 `CONTENTMCP__KEYSERVICE__API_KEY`（或 `CONTENTMCP__KEYSERVICE__URL`）时，动态 Key 校验禁用：仅接受旧静态 key，以及已启用的 OAuth token（见下节）；启动日志会说明动态校验已禁用。

## OAuth 2.1 Resource Server

app-content-mcp 同时是 OAuth 2.1 Resource Server（RS）：app-user 作为内置授权服务器（AS）签发不透明 access token（`mbo_at_` 前缀），本服务经 RFC 7662 内省校验。完整端点、scope、客户端、同意页与部署见 [MCP OAuth 2.1 授权](../../docs/architecture/mcp-oauth.md)。

- **开启条件**：`CONTENTMCP__OAUTH__ISSUER`、`RESOURCE_URL`、`INTROSPECTION_URL`、`CLIENT_ID`、`CLIENT_SECRET` 全部非空（`OAuthConfig.Enabled()`）；`CLIENT_SECRET` 为空即关闭（发布默认）。HTTP 传输下 OAuth 也算一种已配置的入站鉴权方式（全部鉴权方式都未配置才会拒绝启动）。
- **PRM**：`GET /.well-known/oauth-protected-resource` 与 `/.well-known/oauth-protected-resource/<任意子路径>` 公开返回同一 RFC 9728 文档 `{resource, authorization_servers:[issuer], scopes_supported:[12 个 mcp:tool:*], bearer_methods_supported:["header"]}`；不套鉴权/Origin/限流链；非 GET 405 `Allow: GET`；OAuth 关闭时 404。
- **401 挑战**：OAuth 启用时，Bearer 路径缺凭据 → `WWW-Authenticate: Bearer resource_metadata="<CONTENTMCP__OAUTH__RESOURCE_METADATA_URL>"`；无效 token → 追加 `error="invalid_token"`；OAuth token 但缺 `X-Uid` → 不带 `error`。401 body 仍是 `{"detail":"..."}`。OAuth 关闭时保持旧 `Bearer realm="app-content-mcp"` 与全部旧响应。
- **仅 `mbo_at_` + OAuth 启用才走内省**：凭据解析顺序为 `apikey` 头（服务模式，优先且不回落）→ 旧静态 Bearer（常量时间比较）→ 若 OAuth 启用且 Bearer 值以 `mbo_at_` 开头则调 app-user 内省 → 其余仍走既有动态 Key 校验（`POST /internal/mcp-keys/verify`）。OAuth 启用时 `mbo_at_` 内省拒绝不会回落为动态 Key；OAuth 关闭时不发内省，该值按普通 Bearer 走既有动态 Key 校验（通常 401）。OAuth 启用不影响 API Key / 静态凭据。
- **内省校验与身份**：要求 `active=true`、`iss` 等于 `CONTENTMCP__OAUTH__ISSUER`、`aud`（字符串或数组）包含 `RESOURCE_URL`、`exp` 存在且未过期（`nbf` 允许 5 秒偏差）。token 带 `uid`（授权码或带 `bound_uid` 的 `client_credentials`）时以它为准并忽略请求 `X-Uid`；无 `uid` 的 `client_credentials` token 必须带正整数 `X-Uid`。`scope` 里的 `mcp:tool:<name>` 映射为 `allowedTools`（`restricted=true`）。身份记为 `callerType=oauth`、`authMode=bearer`、`keyId=jti`、`callerName=client_name||client_id`、`expiresAt=exp`；成功日志 `[CONTENTMCP] oauth bearer authenticated`（caller/key_id/uid），拒绝日志带 `reason`，均不含 token 原文。
- **缓存 / fail closed**：有效结果正缓存默认 15s 且不超过 token 自身 `exp`；无效结果负缓存默认 5s；缓存键是 token 的 SHA-256 摘要（原始 token 不进缓存/日志）；进程内最多 1024 条、多副本不共享。内省超时默认 2s；网络错误、超时、非 200、响应 JSON/字段非法 → **503 fail closed**（不缓存）；无效/过期/iss 或 aud 不符 → 401。撤销/过期最长约正缓存 TTL 后生效。
- **自检**：`POST /mcp/keys/verify` 同样接受 OAuth token，返回 `callerType=oauth`、`authMode=bearer`、`keyId=jti`、`restricted=true`、`allowedTools`、`expiresAt`、`uid`、`callerName`；失败状态与 `/mcp` 相同。
- **启动日志**：启用时 info `MCP OAuth 2.1 token introspection enabled`（issuer/resource/introspection_url/cache_ttl，不含 secret）；secret 非空但其它必填项缺失 → warn 列出缺失 env 名并保持禁用；secret 为空 → info `MCP OAuth token introspection disabled ... API keys still work`。

### OAuth 配置表（`CONTENTMCP__OAUTH__*`）

| 变量 | 默认 | 说明 |
|------|------|------|
| `CONTENTMCP__OAUTH__ISSUER` | `https://localhost` | 期望的 `iss`，同时是 PRM 的 `authorization_servers[0]`；须与 app-user `APPAUTH__MCP_OAUTH__ISSUER` 一致 |
| `CONTENTMCP__OAUTH__RESOURCE_URL` | `https://localhost/mindbase/api/v1/mcp` | 期望的 `aud` / PRM `resource`；对应 `MCP_OAUTH_RESOURCE_URL` |
| `CONTENTMCP__OAUTH__RESOURCE_METADATA_URL` | `https://localhost/.well-known/oauth-protected-resource` | 401 `resource_metadata`；对应 `MCP_OAUTH_RESOURCE_METADATA_URL` |
| `CONTENTMCP__OAUTH__INTROSPECTION_URL` | `https://app-user:8006/oauth/introspect` | 内省端点。Compose 根栈 app-user 为 HTTPS，用默认值；`deploy/docker` 与 K8s 的 app-user 为明文 HTTP，清单显式覆盖为 `http://app-user:8006/oauth/introspect` |
| `CONTENTMCP__OAUTH__CLIENT_ID` | `mcp-resource-server` | 内省客户端 ID（与 app-user 的 `resource_server_client_id` 一致） |
| `CONTENTMCP__OAUTH__CLIENT_SECRET` | 空（Compose 来自 `MCP_OAUTH_RESOURCE_SERVER_SECRET`） | 与 app-user 的 `APPAUTH__MCP_OAUTH__RESOURCE_SERVER_CLIENT_SECRET` 同值；为空 = OAuth 关闭（API Key 仍可用） |
| `CONTENTMCP__OAUTH__CACHE_TTL_SECONDS` | `15` | 有效内省结果缓存（且不超过 token `exp`） |
| `CONTENTMCP__OAUTH__NEGATIVE_CACHE_TTL_SECONDS` | `5` | 无效结果缓存（自动钳制到 ≤ 正缓存 TTL） |
| `CONTENTMCP__OAUTH__TIMEOUT_MS` | `2000` | 单次内省超时；超时按依赖失败 503 |

- URL 类配置始终做格式校验（即使 OAuth 关闭，写错的 URL 会在启动时报错）。没有 `_FILE` secret 约定。
- **SSL 端点**：Compose 根栈内省直连 `https://app-user:8006/oauth/introspect`（dev CA；`scripts/gen-certs.sh` 的 app-user 叶子 SAN 含 `app-user`）；`deploy/docker` 与 K8s 的 app-user 为明文 HTTP 8006，必须用 `http://app-user:8006/oauth/introspect`。本服务对外始终是公网 `https://<origin>/mindbase/api/v1/mcp`（Edge 终止 TLS），内网 8019 是否 TLS 由 `CONTENTMCP__SERVER__TLS__*` 决定（K8s 默认关）。
- 部署提示：OAuth 与 API Key 的 env 走同一进程；若 `CONTENTMCP__OAUTH__CLIENT_SECRET` 与 app-user 侧 secret 不一致/缺失，OAuth 请求会在内省阶段 401 → 本服务 503（API Key 仍正常）。K8s 公开 origin 已可选映射（optional `secretKeyRef`），对外域名部署须在 `.env`/`.env.k8s` 设全 5 项 `MCP_OAUTH_*` 并重建 `mindbase-env`/Pod；缺失/为空时仍用 `https://localhost` 默认。

## 凭据自检：`POST /mcp/keys/verify`

- 内部服务与第三方服务可用它确认凭据是否有效、代表哪个 uid、能调哪些工具、何时过期。**不是 MCP 协议方法**（普通 JSON/HTTP，不走 JSON-RPC）；与 `/mcp` 共用同一套鉴权、限流、并发闸门与请求超时。
- 请求：`POST`，无请求体；请求头与调用 MCP 完全一致（`Authorization: Bearer <key>`、`Authorization: Bearer <mbo_at_ OAuth token>` 或 `apikey: <key>`；`service` / `third_party` 与无绑定 OAuth token 仍需 `X-Uid`）。成功 200 返回：`valid:true`、`authMode`（`service`/`bearer`）、`callerType`（`static-service`/`static-bearer`/`service`/`external`/`third_party`/`oauth`）、`callerName`、`keyId`（OAuth 为 `jti`）、`uid`、`restricted`（OAuth 恒为 `true`）、`allowedTools`（静态凭据为 `null`；受限 Key / OAuth 为空数组表示拒绝全部）、`expiresAt`（OAuth 为 token `exp`）。
- 失败与 `/mcp` 同构：401 凭据无效/缺 `X-Uid`、403 Origin 被拒、429 全局/按 uid 限流、405 已鉴权但非 POST（`Allow: POST`；鉴权先于方法判断，未鉴权时一律 401）、503 校验依赖不可用或并发闸门拒绝；不返回原始 Key/OAuth token/摘要。
- 网络可达性：除容器内网直连 `http://app-content-mcp:8019/mcp/keys/verify` 外，本接口与 `/mcp` 一样经公开网关路径 `https://<origin>/mindbase/api/v1/mcp/keys/verify`（OpenResty 精确 location → APISIX `mcp_public`）可达；两者鉴权链一致，均可接受 API Key 与 OAuth token。内部编程签发由 app-admin 的 `POST /internal/mcp-keys/issue` 提供，使用独立的 `MCP_KEY_ISSUE_KEY`（`APPADMIN__MCP__ISSUE_KEY`），与动态校验凭据分开。详见 [MCP API Key 管理](../../docs/mcp-api-keys.md)。

## 请求超时与并发控制

### 连接与请求体超时（`CONTENTMCP__SERVER__*_SECONDS`，正整数秒）

| 变量 | 默认 | 说明 |
|------|------|------|
| `READ_HEADER_TIMEOUT_SECONDS` | `10` | 读取请求头上限（`http.Server.ReadHeaderTimeout`）。 |
| `READ_TIMEOUT_SECONDS` | `30` | 读取整个请求（含请求体）上限（`http.Server.ReadTimeout`）；同时 `serve.BodyReadDeadline` 在处理器入口为 POST/PUT/PATCH 显式设置读截止时间，慢上传不会长期占用并发名额；超时读错误计入 `contentmcp_timeouts_total{kind="body_read"}`，mcp-go 仍返回既有 JSON-RPC parse error（HTTP 400）。 |
| `IDLE_TIMEOUT_SECONDS` | `120` | keep-alive 空闲连接上限。 |

- `http.Server.WriteTimeout` 固定为 `0`：`GET /mcp` 是长生命周期 SSE 流，服务器级写超时会中断在线流。请求体读截止时间只在读取阶段生效——body 到达 EOF 后 net/http 会清除读截止时间，处理器随后的慢操作或长 SSE 输出不会被误杀；优雅关闭另由 `http.Server.Shutdown` 限时 10 秒。
- 非正整数/非法秒值回落默认值，超时不会被静默关闭；8MB 板子文档在默认 30 秒内可正常上传。

### 并发名额（鉴权之后，按请求形态分离）

| 变量 | 默认 | 说明 |
|------|------|------|
| `MAX_INFLIGHT` | `8` | 短请求（非 GET：工具调用 POST、`POST /mcp/keys/verify`、DELETE 等）全局并发上限。 |
| `MAX_INFLIGHT_PER_UID` | `4` | 短请求单 uid 并发上限；超过全局值时自动钳制到 `MAX_INFLIGHT`。 |
| `MAX_STREAM_INFLIGHT` | `4` | 长连接流（`GET /mcp` SSE 监听）全局并发上限。 |
| `MAX_STREAM_INFLIGHT_PER_UID` | `2` | 长连接流单 uid 并发上限；自动钳制到 `MAX_STREAM_INFLIGHT`。 |

- 分类规则：`GET /mcp` 计入 stream 名额；其他方法（工具调用 `POST /mcp`、`POST /mcp/keys/verify`、`DELETE` 等）计入 tool 名额。两类名额相互独立，长连接流不会耗尽工具调用并发，单 uid 的慢调用也最多占用自己的 per-uid 份额。
- 超限非阻塞拒绝：HTTP `503` + `Retry-After: 1`；detail 区分 `server busy, retry later`（全局满）与 `too many concurrent requests for this user, retry later`（单 uid 满）。
- 分桶键：服务模式按已鉴权的请求 `X-Uid`；静态 bearer 共用 `CONTENTMCP__UPSTREAM__UID`；管理台签发的外部 Key 按 `boundUid`。per-uid 在飞计数在归零时删除对应 map 条目，内存占用仅与当前活跃 uid 数相关。
- 限流保持不变：全局令牌桶（`RATE_LIMIT_RPS` / `RATE_LIMIT_BURST`，429）+ 鉴权后按 uid 令牌桶（`RATE_LIMIT_PER_UID_RPS` / `RATE_LIMIT_PER_UID_BURST`，0 表示关闭）。

## 工具发现上限

- `CONTENTMCP__SERVER__MAX_TOOLS_PER_PAGE`（默认 `50`）：通过 mcp-go `WithPaginationLimit` 为 `tools/list` 等列表方法启用游标分页；每页返回数量有上限，超出时带 `nextCursor`。
- 当前注册面固定为 12 工具 + 3 提示词 + 1 资源模板，默认 50/页时仍一次性返回（`nextCursor` 为空），现有 app-ts 与外部宿主行为不变；若未来工具数超过页上限，客户端按 `nextCursor` 取全量。
- `resources/list` 由请求时钩子注入（上限 1000 条），行为保持不变。

## 指标 `/metrics`

- `GET /metrics`（亦支持 `HEAD`；其他方法 405）为未鉴权探针，和 `/health` 同属容器内部端点，不添加 APISIX 路由。
- 格式：Prometheus text exposition `0.0.4`，`Content-Type: text/plain; version=0.0.4; charset=utf-8`，`Cache-Control: no-store`。
- 只含聚合计数，无 uid、密钥、工具参数或用户内容标签；工具名来自固定 12 个注册工具，并设 64 个序列上限（溢出归入 `tool="other"`）。

| 指标 | 类型 | 说明 |
|------|------|------|
| `contentmcp_active_requests{kind="global"\|"tool"\|"stream"}` | gauge | 已准入且在飞的受保护请求数（`/mcp` 与 `/mcp/keys/verify`；global = tool + stream）。 |
| `contentmcp_requests_total{status_class="2xx"\|"3xx"\|"4xx"\|"5xx"\|"other"}` | counter | 全部 HTTP 请求按状态类计数（含 `/health`、`/metrics`）。 |
| `contentmcp_responses_total{code="429"\|"503"}` | counter | 限流 429 与并发/忙碌 503 计数。 |
| `contentmcp_inflight_rejections_total{kind="tool"\|"stream",scope="global"\|"uid"}` | counter | 并发闸门拒绝计数（全局满 / 单 uid 满）。 |
| `contentmcp_timeouts_total{kind="body_read"}` | counter | 请求体读取超时次数。 |
| `contentmcp_response_bytes_total` | counter | 响应字节总数（含 SSE 帧）。 |
| `contentmcp_request_duration_seconds` | histogram | HTTP 请求耗时（固定桶 5ms–30s；SSE 请求在流结束时记一次，耗时覆盖整个流生命周期）。 |
| `contentmcp_tool_calls_total{tool,outcome}` | counter | 工具调用次数；`outcome` 为 `ok` / `tool_error`（isError 结果）/ `failed`（处理器错误或 panic）/ `denied`（Bearer 白名单或动态 Key 工具白名单拒绝）。 |
| `contentmcp_tool_call_duration_seconds_sum/_count{tool}` | summary | 工具处理器耗时合计与次数（工具首次调用后出现）。 |

## 审计日志

- 每次工具调用输出一行结构化日志，包含 `module=tool`、`tool`、`auth_mode`（`service`/`bearer`/`stdio`）、`uid`、`elapsed`、`request_id` 及安全的参数摘要（ID、标志、长度/字节数；board `search` 关键词截断 100 字符）；动态 Key 与 OAuth token 还带 `caller` 与公开的 `key_id`（OAuth 为 `jti`）。OAuth 认证成功/拒绝各有独立日志（`oauth bearer authenticated` / `oauth access token rejected`，含 caller/key_id/uid/reason），均不记录 token、secret、摘要、Markdown/文档正文或工具参数原文。
- panic 恢复日志同样携带 `tool`、`auth_mode`、`uid` 与堆栈；拒绝与失败按级别区分，便于按 `request_id` 关联访问日志与上游日志。

## 本地运行与测试

```bash
cd app-go/app-content-mcp && go run .
go test ./...   # tests/ 为黑盒 MCP/HTTP 测试
```

## 文档

- 实现：本目录 `internal/mcp/`（12 工具契约）、`internal/serve/`（鉴权、限流/并发、超时、指标与路由组装）、`internal/metrics/`；架构：[docs/architecture/architecture.md](../../docs/architecture/architecture.md)
- 部署：[deploy/README](../../docs/deploy/README.md)；K8s：[app-content-mcp 部署](../../docs/kubernetes/components/app-content-mcp.md)
