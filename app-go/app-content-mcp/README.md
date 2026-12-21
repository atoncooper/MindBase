# app-content-mcp — 内容域 MCP Server（Go）

内容域 MCP 工具面：把 app-content 的 board/note/quiz 能力以 12 个 MCP 工具暴露给 app-ts agent 等宿主；单进程、单端口、单 `/mcp` 端点（另有同端口的凭据自检 `POST /mcp/keys/verify`）。

## 端口与传输

- 容器端口：`8019`；`/mcp`（streamable-http，可启用 HTTPS）；`POST /mcp/keys/verify`（凭据内省，普通 JSON，同 `/mcp` 鉴权链）；`/health` 与 `/metrics` 为容器内网/回环探针。
- app-ts 经容器网络直连；APISIX 内部路由用于服务侧调用。`/health`、`/metrics` 不经 APISIX 暴露。

## 部署

- Compose：`docker compose up -d app-content-mcp`（默认主栈已包含）；依赖 `app-content` 与 APISIX 内部 consumer key（`APISIX_MCP_KEY`，旧 .env 留空时回落 `APISIX_CONSUMER_KEY`；K8s 必须显式提供）。
- K8s：`deploy/k8s/30-apps/app-content-mcp.yaml`；TLS 证书为可选 Secret `app-content-mcp-certs`。
- 主要 env：`CONTENTMCP__UPSTREAM__BASE_URL` / `UPSTREAM__API_KEY`、`CONTENTMCP__SERVER__AUTH_TOKEN` / `SERVICE_API_KEY`、`TLS__*`；详见 [configuration](../../docs/architecture/configuration.md)。
- 动态 Key 校验 env：`CONTENTMCP__KEYSERVICE__URL`（默认 `https://app-admin-api:8016`）、`CONTENTMCP__KEYSERVICE__API_KEY`（映射 `MCP_KEY_VERIFY_KEY`）、`CACHE_TTL_SECONDS`（默认 15）、`NEGATIVE_CACHE_TTL_SECONDS`（默认 5）、`TIMEOUT_MS`（默认 2000）；详见 [MCP API Key 管理](../../docs/mcp-api-keys.md)。

## 密钥分离

- 入站服务凭据 `CONTENTMCP__SERVER__SERVICE_API_KEY`（compose 新变量 `CONTENT_MCP_SERVICE_KEY`）用于校验调用方（app-ts 等）的 `apikey`；出站上游凭据 `CONTENTMCP__UPSTREAM__API_KEY`（`APISIX_MCP_KEY`）用于访问 APISIX `/internal/{board,note,quiz}/*` 路由，两者属于不同信任边界，应使用不同密钥。
- 兼容：旧单 key 配置（未设置 `CONTENT_MCP_SERVICE_KEY`，回落使用共享 consumer key）仍可启动；当 `SERVICE_API_KEY` 与 `UPSTREAM__API_KEY` 相同且均非空时，启动日志输出警告（不打印任何密钥值）。

## 动态 MCP API Key 校验

管理台或内部签发 API 生成的服务 / 外部 / 第三方服务 Key 由 app-content-mcp 通过 app-admin 的内部接口校验，与旧静态 key 双运行：

- 入站凭据为 `apikey`（服务模式，需 `X-Uid`）或 `Authorization: Bearer`（外部模式）。先比对旧静态 key；未命中且 `CONTENTMCP__KEYSERVICE__API_KEY` 已配置时，把原始 Key 的 SHA-256 摘要发往 `POST {CONTENTMCP__KEYSERVICE__URL}/internal/mcp-keys/verify`（`X-Internal-Key`），原始 Key 不离开本进程。
- 动态 Key 的三种 `callerType`：`service`（`apikey` + `X-Uid`，供 app-ts 等内部服务）；`external`（`Bearer`，固定 `boundUid`，请求里的 `X-Uid` 被忽略）；`third_party`（`Bearer` 或 `apikey` + **必填** `X-Uid`，不绑 UID，供可信第三方服务代用户调用）。`apikey` 头存在时按服务路径鉴权、不回落到 `Authorization`；`external` 只能走 Bearer。旧静态服务 key / 静态 Bearer 行为不变。
- 校验成功后在进程内缓存（默认 15s；无效结果 5s）。撤销/禁用/过期/工具权限变更最长约在缓存 TTL 后生效；缓存过期后 app-admin 不可用或超时返回 503（fail closed），不会复用过期授权。旧静态 key 不依赖该校验，仍可用。
- 授权结果：动态 `service` / `third_party` Key 需调用方传有效 `X-Uid`（`service` 为受信内部服务，`third_party` 为可信第三方服务，可逐请求代表不同用户）；动态 `external` Key 固定使用 `boundUid`；`allowedTools` 约束 `tools/list`、`tools/call` 及白板资源读取，空列表拒绝全部工具。拒绝日志包含 `caller`/`key_id`，不含原始 Key 或摘要。`third_party` Key 信任等级等同服务 Key——只签发给可信服务，限制 `allowedTools` 并设过期时间。
- 旧静态 Bearer 的 `CONTENTMCP__SERVER__BEARER_ALLOWED_TOOLS` 目前只约束 tools（`tools/list` / `tools/call`），**不约束** `resources/read` / `resources/list`（已知限制，待修）；管理台动态 Key 的 `allowedTools` 已覆盖白板资源读取。
- 本地开发或未配置 `CONTENTMCP__KEYSERVICE__API_KEY`（或 `CONTENTMCP__KEYSERVICE__URL`）时，仅接受旧静态 key，启动日志会说明动态校验已禁用。

## 凭据自检：`POST /mcp/keys/verify`

- 内部服务与第三方服务可用它确认凭据是否有效、代表哪个 uid、能调哪些工具、何时过期。**不是 MCP 协议方法**（普通 JSON/HTTP，不走 JSON-RPC）；与 `/mcp` 共用同一套鉴权、限流、并发闸门与请求超时。
- 请求：`POST`，无请求体；请求头与调用 MCP 完全一致（`Authorization: Bearer <key>` 或 `apikey: <key>`；`service` / `third_party` 仍需 `X-Uid`）。成功 200 返回：`valid:true`、`authMode`（`service`/`bearer`）、`callerType`（`static-service`/`static-bearer`/`service`/`external`/`third_party`）、`callerName`、`keyId`、`uid`、`restricted`、`allowedTools`（静态凭据为 `null`，受限 Key 为空数组表示拒绝全部）、`expiresAt`。
- 失败与 `/mcp` 同构：401 凭据无效/缺 `X-Uid`、403 Origin 被拒、429 全局/按 uid 限流、405 已鉴权但非 POST（`Allow: POST`；鉴权先于方法判断，未鉴权时一律 401）、503 校验依赖不可用或并发闸门拒绝；不返回原始 Key/摘要。
- 第三方服务需具备到本服务监听端口（默认 8019）的网络路径（与现有外部 MCP 宿主一致；仓库不为本接口新增 APISIX/OpenResty 公网路由）。内部编程签发由 app-admin 的 `POST /internal/mcp-keys/issue` 提供，使用独立的 `MCP_KEY_ISSUE_KEY`（`APPADMIN__MCP__ISSUE_KEY`），与动态校验凭据分开。详见 [MCP API Key 管理](../../docs/mcp-api-keys.md)。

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

- 每次工具调用输出一行结构化日志，包含 `module=tool`、`tool`、`auth_mode`（`service`/`bearer`/`stdio`）、`uid`、`elapsed`、`request_id` 及安全的参数摘要（ID、标志、长度/字节数；board `search` 关键词截断 100 字符）；动态 Key 还带 `caller` 与公开的 `key_id`。不记录密钥、摘要、Markdown/文档正文或工具参数原文。
- panic 恢复日志同样携带 `tool`、`auth_mode`、`uid` 与堆栈；拒绝与失败按级别区分，便于按 `request_id` 关联访问日志与上游日志。

## 本地运行与测试

```bash
cd app-go/app-content-mcp && go run .
go test ./...   # tests/ 为黑盒 MCP/HTTP 测试
```

## 文档

- 实现：本目录 `internal/mcp/`（12 工具契约）、`internal/serve/`（鉴权、限流/并发、超时、指标与路由组装）、`internal/metrics/`；架构：[docs/architecture/architecture.md](../../docs/architecture/architecture.md)
- 部署：[deploy/README](../../docs/deploy/README.md)；K8s：[app-content-mcp 部署](../../docs/kubernetes/components/app-content-mcp.md)
