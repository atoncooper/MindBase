# app-admin — 统一管理后台（Go + Gin）

MindBase 的统一管理后台 API：分享审核、支付运营（订单/会员/SKU/补偿开通/退款复核）、沙箱控制台代理、控制台账户、MCP API Key 管理与审计。配套前端为 `frontend-admin/`。

## 端口与入口

- `app-admin-api`（本服务）：`8016`，HTTPS、仅回环，不经主站 APISIX/OpenResty。
- `app-admin`（管理台 UI）：`http://127.0.0.1:3001`，同源代理 `/api` 到本服务；Compose 默认只绑回环。
- 健康检查：`curl -sk https://127.0.0.1:8016/health`。

## 部署

- Compose：`docker compose up -d --build app-admin`（会启动 API 与所需 MySQL 依赖；完整主栈见 [quick-start](../../docs/deploy/quick-start.md)）。
- K8s：清单只部署 API（`app-admin`）；管理台 UI 不在 K8s 清单内，本地 `cd frontend-admin && pnpm dev` 或另行部署，详见 [app-admin 部署](../../docs/kubernetes/components/app-admin.md)。
- 种子账户：`admin`，初始密码为 `.env` 的 `APPADMIN__SEED__PASSWORD`。**无默认口令**：缺失、为空、仅空白或等于已知弱口令 `app-admin` 时启动自检失败（fail-closed）；请显式设为随机强口令。首次登录强制改密。
- 支付运营需要 `PAY_ADMIN_RDBMS_URL`（未配时由 `PAY_MYSQL_*` 推导）；退款复核需 `PAY_OPS_KEY`；沙箱面板需 `SANDBOX_ADMIN_TOKEN`。
- MCP 动态 Key 校验需 `APPADMIN__MCP__VERIFY_KEY`（与 app-content-mcp 的 `MCP_KEY_VERIFY_KEY` 相同）；内部编程签发需独立的 `APPADMIN__MCP__ISSUE_KEY`（与 `MCP_KEY_ISSUE_KEY` 相同，**必须与 VERIFY_KEY 不同**）。对应 key 留空时仅该内部接口返回 503，控制台其余功能不受影响。

## MCP API Key 管理

管理台（以及内部签发 API）为调用 app-content-mcp 的客户端签发入站 MCP API Key，数据存于 app-admin 自有表 `mcp_api_keys`（随 `mysql.Migrate` 创建）。调用方类型：`service`（内部服务，`apikey` + X-Uid）、`external`（外部单用户，Bearer + boundUid）、`third_party`（可信第三方服务，Bearer 或 apikey + 每请求 X-Uid，不绑 UID）。Key 明文仅在创建/轮换响应中返回一次；数据库只保存公钥 ID（`mcpk_` + 16 位十六进制）、12 位展示前缀和原始 Key 的 SHA-256 十六进制摘要，不保存明文，也不写入日志或审计明细。

- 管理接口（`/api/mcp-keys`，会话鉴权；GET 为 viewer+，其余仅 admin）：
  - `GET /api/mcp-keys?callerType=&status=&tool=&q=`：列表（`created_at desc, id desc`）。`tool` 精确匹配 `allowedTools`；`q` 对 `name`/`callerName`/`keyId`/`keyPrefix` 做大小写不敏感子串匹配。
  - `POST /api/mcp-keys`：创建（`callerType` 可为 service / external / third_party），返回 `201 {"key": View, "secret": "mcm_..."}`。third_party 必填 `callerName` 且不允许 `boundUid`；external 必填 `boundUid`。
  - `PATCH /api/mcp-keys/:keyId`：修改 `name` / `allowedTools` / `expiresAt`（`""` 或 `null` 清空过期时间，省略则保持），返回 `{"key": View}`；已吊销 Key 不可修改（409）。
  - `POST /api/mcp-keys/:keyId/disable`、`/enable`、`/revoke`：状态流转，返回 `{"key": View}`；重复 disable/enable 幂等且不重复审计，revoke 不可逆、重复 revoke 返回 409。
  - `POST /api/mcp-keys/:keyId/rotate`：仅 active Key 可轮换；`graceSeconds` 默认 300、限制在 0..86400。返回 `{"key": 新 View, "secret": 新明文, "oldKey": 旧 View}`；旧 Key 在宽限期内保持 active 且可撤销，新 Key 继承元数据并记录 `rotatedFrom`。
- 内部接口（不在 `/api` 会话门禁内，`X-Internal-Key` 常量时间比较；免 CSRF Origin 校验，仍受 `security.ip_allowlist` 约束）：
  - `POST /internal/mcp-keys/verify`：`X-Internal-Key` = `APPADMIN__MCP__VERIFY_KEY`；请求体 `{"digest": "<64 位小写 SHA-256 hex>"}`。
  - 有效时返回 `{"valid": true, "keyId", "callerType", "callerName", "allowedTools", "boundUid", "expiresAt", "lastUsedAt"}`；无效时返回 `{"valid": false, "reason": "not_found|disabled|revoked|expired"}`。`lastUsedAt` 最多每 60 秒写回一次。
  - `POST /internal/mcp-keys/issue`：**内部编程签发**（`X-Internal-Key` = **`APPADMIN__MCP__ISSUE_KEY`**，与 verify 凭据分离；verify key 不能签发）。请求体与 `POST /api/mcp-keys` 相同，可选 `X-Operator` 归属标签（写入 `created_by` / 审计为 `internal:<label>`，默认 `internal-api`）；成功 `201 {"key": View, "secret": "mcm_..."}`（明文仅返回一次、`Cache-Control: no-store`），写 `mcp_key_create` 审计；参数错误 400；鉴权失败 401；未配置签发凭据 503 `{"detail":"MCP key issuance not configured"}`。
  - 各自凭据未配置时对应接口 fail closed 返回 503（不阻塞启动）；请求头缺失或错误返回 401；verify 的 digest 格式错误返回 400；两把凭据相同时部署校验会报错（`scripts/check_compose_effective_env.py`）。
- 审计动作：`mcp_key_create` / `mcp_key_update` / `mcp_key_disable` / `mcp_key_enable` / `mcp_key_revoke` / `mcp_key_rotate`；`targetType` 为 `mcp_key`，`targetID` 为 Key ID（rotate 记录新 Key ID，明细同时包含旧/新 Key ID），明细不含明文 Key 或摘要。完整凭据模型、校验链路与迁移步骤见 [MCP API Key 管理](../../docs/mcp-api-keys.md)。

## 本地运行与测试

```bash
cd app-go/app-admin
APPADMIN__RDBMS__URL='mysql+aiomysql://mind_base:<pass>@127.0.0.1:3306/mind_base' \
APPADMIN__SEED__PASSWORD='<随机强口令>' go run .
go test ./...
```

## 文档

- 前端与管理台：[frontend-admin/README.md](../../frontend-admin/README.md)；接口/鉴权/测试见本目录 `internal/` 与 `tests/`；架构见 [docs/architecture/architecture.md](../../docs/architecture/architecture.md)
- 部署：[deploy/README](../../docs/deploy/README.md)、[TLS](../../docs/architecture/tls.md)、[配置](../../docs/architecture/configuration.md)
