# MCP API Key 管理

MCP API Key 用于 app-content-mcp 的入站鉴权，与 app-content-mcp 访问 APISIX 的上游 key 相互独立。本文说明凭据模型、管理台操作、校验链路和迁移方式。

## 凭据模型

| 凭据 | 用途 | 配置 | 说明 |
| --- | --- | --- | --- |
| `APISIX_MCP_KEY` | app-content-mcp → APISIX `internal_mcp` 上游出站 | `CONTENTMCP__UPSTREAM__API_KEY` | 只授予上游内部路由权限；不得作为入站 key 发给客户端 |
| `CONTENT_MCP_SERVICE_KEY` | 旧静态服务模式入站 key（兼容期） | app-ts `CONTENT_MCP__API_KEY`；app-content-mcp `CONTENTMCP__SERVER__SERVICE_API_KEY` | 服务模式同时要求调用方是受信内部调用者并传 `X-Uid`；新部署应由管理台签发服务 Key 替代 |
| `CONTENT_MCP_AUTH_TOKEN` | 旧静态外部 Bearer token（兼容期） | app-content-mcp `CONTENTMCP__SERVER__AUTH_TOKEN` | 固定绑定 `CONTENTMCP__SERVER__UID`；新部署应由管理台签发外部 Key 替代 |
| 管理台签发的服务 Key | 受信内部调用方（如 app-ts） | 管理台 → MCP API Keys；调用方把 Key 放入 `CONTENT_MCP__API_KEY`，请求头使用 `apikey` | 绑定调用方身份与工具白名单；仍需 `X-Uid` 指定实际操作的用户 |
| 管理台签发的外部 Key | 外部 MCP 宿主/脚本 | 管理台 → MCP API Keys；调用方使用 `Authorization: Bearer <key>` | 固定绑定一个用户 UID（`boundUid`）和工具白名单；调用方自填的 `X-Uid` 不生效 |

管理台签发的 Key 格式为 `mcm_` 加 32 字节随机数（base64url）。明文只在创建或轮换响应中出现一次，之后只保留前缀用于识别。

## 存储与校验

- app-admin 拥有 `mcp_api_keys` 表（与 `admin_user`、`admin_session`、`admin_audit`、`admin_invite` 同为管理台自有表）。表中只保存 SHA-256 摘要、前缀、状态、有效期、工具白名单、调用方、绑定 UID、签发人和审计字段，不保存明文 Key。
- app-content-mcp 收到入站凭据后先计算 SHA-256 摘要，再调用 app-admin 的内部接口 `POST /internal/mcp-keys/verify`（请求体仅含摘要，`X-Internal-Key` 对应 `MCP_KEY_VERIFY_KEY`）。app-admin 校验状态和有效期，并更新 `last_used_at`。
- app-content-mcp 在进程内缓存校验结果，默认有效期 15 秒；无效结果最多缓存 5 秒。缓存过期后 app-admin 不可用、超时或返回非 200 时，请求按失败处理（fail closed），不会复用过期授权。
- 因此撤销/禁用/过期/权限变更的最长生效延迟约为缓存 TTL（默认 15 秒）；如需更快生效，可缩短 `CONTENTMCP__KEYSERVICE__CACHE_TTL_SECONDS`，代价是更频繁地调用校验接口。
- `X-Internal-Key` 必须与 app-content-mcp 的 `CONTENTMCP__KEYSERVICE__API_KEY` 相同。该接口不经过 APISIX 或 OpenResty 暴露，只在内部网络由 app-admin API 提供；app-admin API 自身仍只绑定回环/集群内 Service。该路由免 CSRF Origin 校验（服务端调用不带 Origin），但仍受 `security.ip_allowlist` 约束：若启用了管理台 IP 白名单，请把 app-content-mcp 所在容器/集群网段加入白名单，或改用仅内网可达的网络策略保护。

校验返回的授权会约束工具调用：只有 `allowedTools` 中的工具可以被调用；外部 Key 的 UID 来自 `boundUid`，请求中的 `X-Uid` 会被忽略。工具白名单为空或未包含目标工具时，工具调用返回拒绝信息。

## 管理台操作

入口：管理台左侧导航「MCP Key」（`/mcp-keys`）。

- 列表展示名称、Key 前缀、调用方类型与名称、绑定 UID、工具白名单、状态、有效期、最近使用时间和签发信息；支持按调用方类型、状态、工具和关键字筛选。
- 只读角色（`viewer`）只能查看脱敏信息和状态，不能创建、修改、禁用、启用、轮换或撤销。
- `admin` 可创建 Key：选择调用方类型（服务/外部）、填写名称、服务调用方名称或外部绑定 UID、勾选工具白名单、可选设置过期时间。创建成功后弹出一次性明文，请立即保存到调用方配置；关闭后无法再次查看。
- 修改策略：可修改名称、工具白名单和过期时间。
- 禁用/启用：禁用后立即（在缓存 TTL 内）失效，可重新启用；已撤销不可恢复。
- 轮换：为同一调用方策略创建新 Key，并让旧 Key 在宽限期内继续有效（默认 300 秒，可设为 0 立即过期）。新 Key 明文只展示一次；轮换后请更新调用方配置并在宽限期结束前确认。
- 撤销：不可逆；可填写原因。撤销后的 Key 不能启用或轮换。

所有创建、修改、禁用、启用、轮换、撤销操作写入 `admin_audit`，动作名为 `mcp_key_*`；审计详情不包含明文 Key 或完整摘要。

## 配置

密钥只写入 `.env` / Kubernetes Secret；URL、缓存 TTL 等普通配置写入服务配置或部署清单。

| 变量/配置 | 服务 | 说明 |
| --- | --- | --- |
| `MCP_KEY_VERIFY_KEY`（`.env`） | app-admin / app-content-mcp | 内部校验接口凭据；`scripts/init-env.sh` 生成独立随机值。留空时动态 Key 校验禁用，只接受旧静态 key |
| `APPADMIN__MCP__VERIFY_KEY` | app-admin | 映射自 `MCP_KEY_VERIFY_KEY`；未配置时 `/internal/mcp-keys/verify` 返回 503 |
| `CONTENTMCP__KEYSERVICE__API_KEY` | app-content-mcp | 映射自 `MCP_KEY_VERIFY_KEY` |
| `CONTENTMCP__KEYSERVICE__URL` | app-content-mcp | 默认 `https://app-admin-api:8016`（Compose）；K8s 为 `http://app-admin:8016`；`deploy/docker` 为 `http://app-admin-api:8016`。Compose 使用 TLS 时证书 SAN 需包含 `app-admin-api`（`scripts/gen-certs.sh` 已加入）；若沿用未含该 SAN 的旧证书或改用其他主机名，请更新证书或显式覆盖此 URL |
| `CONTENTMCP__KEYSERVICE__CACHE_TTL_SECONDS` | app-content-mcp | 校验结果缓存秒数，默认 15 |
| `CONTENTMCP__KEYSERVICE__TIMEOUT_MS` | app-content-mcp | 校验请求超时毫秒，默认 2000 |

Compose 与 K8s 默认保留旧静态 key（`CONTENT_MCP_SERVICE_KEY`、`CONTENT_MCP_AUTH_TOKEN`）以支持先双运行再迁移。动态校验未配置或 app-admin 不可用时，旧静态 key 不受影响；动态 Key 在缓存过期后会按 fail closed 拒绝。

## 迁移与双运行

1. 部署包含 `mcp_api_keys` 表的新版 app-admin，并配置相同的 `MCP_KEY_VERIFY_KEY` 给 app-admin 与 app-content-mcp（`scripts/init-env.sh` 会生成；旧 `.env` 需手工补充并重建 Secret）。
2. 用管理员登录管理台，先为 app-ts 创建一个服务 Key，工具白名单至少包含 12 个内容域工具，把明文写入 app-ts 的 `CONTENT_MCP__API_KEY` 并重启/滚动更新；其余服务 key 与外部 token 可继续使用旧值。
3. 为外部宿主创建外部 Key（绑定 UID + 工具白名单），把调用方从 `Authorization: Bearer $CONTENT_MCP_AUTH_TOKEN` 切换到新 Key；调用方无需再传 `X-Uid`（传了也会被忽略）。
4. 验证所有调用方都已切换后，可清除 app-content-mcp 的旧 `CONTENTMCP__SERVER__SERVICE_API_KEY` / `CONTENTMCP__SERVER__AUTH_TOKEN`，并撤销测试 Key；`APISIX_MCP_KEY` 与 `CONTENT_MCP_SERVICE_KEY` 的拆分保持独立。
5. 需要回滚时，保留旧静态 key 即可让旧调用方继续工作；动态 Key 的 `mcp_api_keys` 表为增量表，回滚应用版本不会影响其他表。

## 安全边界与已知限制

- 动态 Key 的校验依赖 app-admin；app-admin 不可用时缓存过期后的新请求会失败。若需要更高可用性，可调大缓存 TTL（延长撤销延迟）或后续引入校验服务的多副本/共享缓存。
- 服务 Key 代表受信内部调用方，仍由调用方通过 `X-Uid` 指定实际用户；不要把服务 Key 分发给外部客户端。外部调用方必须使用外部 Key（固定 UID）。
- 工具白名单只约束 MCP 工具调用；调用方仍需遵守最小权限原则。写操作不自动重试，网络失败时由调用方确认结果后再决定是否重试。
- 不把 Key 写入日志、审计详情、错误信息或前端状态；管理台只展示前缀。
