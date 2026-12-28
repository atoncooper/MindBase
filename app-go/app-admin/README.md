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
- MCP 动态 Key 校验需 `APPADMIN__MCP__VERIFY_KEY`（与 app-content-mcp 的 `MCP_KEY_VERIFY_KEY` 相同）；内部编程签发需独立的 `APPADMIN__MCP__ISSUE_KEY`（与 `MCP_KEY_ISSUE_KEY` 相同，**必须与 VERIFY_KEY 不同**）；用户个人 MCP API Key 自助管理需第三把独立的 `APPADMIN__MCP__USER_MANAGE_KEY`（与 app-user 的 `APPSETTINGS__USER_MCP_KEYS__ADMIN_KEY` 同值，来自 `.env` 的 `MCP_KEY_USER_MANAGE_KEY`，**必须与 VERIFY_KEY / ISSUE_KEY 不同**）。三把凭据互不通用，对应 key 留空时仅该组内部接口返回 503，控制台其余功能不受影响。

## 控制台角色与权限

所有登录控制台的角色都可以只读浏览后台（列表 / 详情 / 审计）并修改自己的密码；写权限按业务域拆分，由 `requireAnyRole` 路由中间件在执行前强制校验：

| 角色 | 允许的写操作 |
|------|--------------|
| `admin` 超级管理员 | 全部写操作 + 控制台账户 / 角色管理 + MCP Key 生命周期 |
| `moderator` 内容审核员 | 分享审核（封杀 / 解封 / 放行）、受控内容预览 |
| `pay_operator` 支付运营 | SKU 目录、会员额度（AI 方案 / 策略 / 分档资源，含恢复默认）、补偿开通、退款复核 |
| `sandbox_operator` 沙箱运维 | 取消执行、强制回收租约、运维终端、依赖解析 / 安装 / 回滚、工作区与产物清理 |
| `mcp_operator` MCP Key 管理 | MCP Key 创建 / 编辑 / 启用 / 禁用 / 轮换 / 吊销 |
| `viewer` 只读观察员 | 无（只读） |

控制台账户管理（`/api/console/users/**`）与角色变更只允许 `admin`。服务端拒绝无权限写操作时仍返回 `403 {"detail":"admin role required"}`（保持历史接口契约）。前端角色目录位于 `frontend-admin/src/roles.ts`，与 `internal/repo/admin_user.go` 的角色常量保持一致。

所有已登录角色可以通过右上角「个人资料」进入独立个人中心，修改自己的昵称、邮箱、头像、手机号、地区、部门、职位和个人简介（`GET/PATCH /api/me/profile`），账户身份由会话确定，角色和其他账户资料不能通过该接口修改。超级管理员可以通过账户管理的 `GET/PATCH /api/console/users/:id/profile` 管理其他账户资料。头像在浏览器裁剪压缩后保存在管理台自有账户表；接口仅接受不超过 64 KiB、尺寸不超过 1024 × 1024 的 PNG/JPEG。资料更改和 `profile_update` 审计在同一事务中提交，审计不保存资料内容。

超级管理员 `admin` 有且仅有一个，由首次启动时的种子账户建立；接口禁止新建或提升第二个超级管理员，数据库唯一索引也会阻止并发写入。更改种子用户名不会创建第二个超级管理员。普通管理员使用只读 `viewer` 角色，需要业务写权限时由超级管理员分配对应模块角色。升级前若已有多个 `admin`，迁移会报错并保留原账户，须先确定唯一超级管理员并处理其余账户；当前没有超级管理员转交功能。

审计记录的 `clientIp` 来自 HTTP 中间件解析后的请求上下文；只信任配置的反向代理所提供的转发头，管理台 Nginx 会覆盖客户端伪造的转发头。历史记录没有独立 IP 时显示「未记录」，不会猜测或伪造；内部服务请求记录连接服务的来源 IP，不代表最终用户的真实地址。自助改密使用统一密码策略，并在密码变更、撤销其他登录会话与写审计的同一事务中提交，当前会话保留。

### 会员额度恢复默认

「会员额度」页面每个标签页都有「恢复默认」（仅 `admin` / `pay_operator`）：

- `POST /api/pay/ai-quota-plans/reset`：恢复 V13 四档 Credits、Coding Plan 每日轮次与参考价（¥10 / 百万 Credits）。
- `POST /api/pay/ai-quota-policy/reset`：恢复 V14 AI 策略 JSON（门禁、窗口、降级 / 成本阈值、模型单价 / 权重、按次扣费、Coding Plan 模型清单）。
- `POST /api/pay/tier-resource-quotas/reset`：恢复 V14 云盘与沙箱分档额度。

重置是显式写操作：写入 `admin_audit`（`pay_ai_quota_reset` / `pay_ai_quota_policy_reset` / `pay_tier_resource_quota_reset`）与 `pay-audit.jsonl`（`AI_QUOTA_RESET` / `AI_QUOTA_POLICY_RESET` / `TIER_RESOURCE_QUOTA_RESET`），并把 `updated_at` 刷为当前时间。重置不会清理用户已消耗的 Redis 计数。

## MCP API Key 管理

入站 MCP API Key 分两类来源，数据存于 app-admin 自有表 `mcp_api_keys`（随 `mysql.Migrate` 的 `CREATE TABLE IF NOT EXISTS` + 增量 `AutoMigrate` 创建/补列）：**用户自助个人 Key**（用户经 app-user `/settings/mcp/api-keys` 代理创建，`owner_uid=uid`、`boundUid=uid`、`callerType=external`、`callerName=personal`、`createdBy=user:<uid>`，只代表本人）与**管理台 / 内部签发 Key**（管理台「MCP Key」页或 `POST /internal/mcp-keys/issue` 创建，`owner_uid` 为 NULL；`service` 内部服务 `apikey` + X-Uid）。管理台可查看和管理个人 Key，但仅所有者能轮换个人 Key。明文仅在创建或轮换时返回一次，库内只存摘要和元数据。

- 管理接口（`/api/mcp-keys`，会话鉴权；GET 对所有已登录角色开放，其余写操作需要 `admin` 或 `mcp_operator`）：
  - `GET /api/mcp-keys?callerType=&status=&tool=&q=`：列表（`created_at desc, id desc`，包含用户个人 Key 与管理台/内部签发 Key）。`tool` 精确匹配 `allowedTools`；`q` 对 `name`/`callerName`/`keyId`/`keyPrefix` 做大小写不敏感子串匹配。视图新增 `ownerUid`：个人 Key 有值；管理台/内部签发 Key **省略该字段**（不是 `null`，保持既有响应形状）。管理台页面目前通过调用方 `external`/`personal`、绑定用户 uid、创建人 `user:<uid>` 识别个人 Key。
  - `POST /api/mcp-keys` 只签发 service，必填 callerName，禁止指定 boundUid。
  - `PATCH /api/mcp-keys/:keyId`：修改 `name` / `allowedTools` / `expiresAt`（`""` 或 `null` 清空过期时间，省略则保持），返回 `{"key": View}`；已吊销 Key 不可修改（409）。
  - `POST /api/mcp-keys/:keyId/disable`、`/enable`、`/revoke`：状态流转，返回 `{"key": View}`；重复 disable/enable 幂等且不重复审计，revoke 不可逆、重复 revoke 返回 409。
  - `POST /api/mcp-keys/:keyId/rotate`：仅 active 内部服务 Key 可轮换；`graceSeconds` 默认 300、限制在 0..86400。返回 `{"key": 新 View, "secret": 新明文, "oldKey": 旧 View}`；旧 Key 在宽限期内保持 active 且可撤销，新 Key 继承元数据并记录 rotatedFrom。
- 内部接口（不在 `/api` 会话门禁内，`X-Internal-Key` 常量时间比较；免 CSRF Origin 校验，仍受 `security.ip_allowlist` 约束）：
  - `POST /internal/mcp-keys/verify`：`X-Internal-Key` = `APPADMIN__MCP__VERIFY_KEY`；请求体 `{"digest": "<64 位小写 SHA-256 hex>"}`。
  - 有效时返回 `{"valid": true, "keyId", "callerType", "callerName", "allowedTools", "boundUid", "expiresAt", "lastUsedAt"}`；无效时返回 `{"valid": false, "reason": "not_found|disabled|revoked|expired"}`。`lastUsedAt` 最多每 60 秒写回一次。
  - `POST /internal/mcp-keys/issue`：**内部编程签发**（`X-Internal-Key` = **`APPADMIN__MCP__ISSUE_KEY`**，与 verify 凭据分离；verify key 不能签发）。请求体与 `POST /api/mcp-keys` 相同，可选 `X-Operator` 归属标签（写入 `created_by` / 审计为 `internal:<label>`，默认 `internal-api`）；成功 `201 {"key": View, "secret": "mcm_..."}`（明文仅返回一次、`Cache-Control: no-store`），写 `mcp_key_create` 审计；参数错误 400；鉴权失败 401；未配置签发凭据 503 `{"detail":"MCP key issuance not configured"}`。
  - **个人 Key 管理内部面**（供 app-user 的会话代理 `/settings/mcp/api-keys` 调用；`X-Internal-Key` = **`APPADMIN__MCP__USER_MANAGE_KEY`**，第三把独立凭据，verify/issue 凭据不能调用；无 Admin 会话、免 Origin）：
    - `GET /internal/mcp-keys/user/:uid`：列出 `owner_uid=uid` 的 live Key（仅 active/disabled；已撤销留审计但不返回用户列表，管理台仍可见；newest first）→ `200 {"items":[View...]}`。
    - 每用户最多 50 把 active/disabled 个人 Key；超限 `409`（`personal MCP API key limit reached (max 50 active/disabled); revoke unused keys first`）；撤销后释放名额。
    - `POST /internal/mcp-keys/user/:uid`：创建个人 Key（body 仅 `name`/`allowedTools`/`expiresAt`；服务端强制 `callerType=external`、`callerName=personal`、`boundUid=ownerUid=uid`、`createdBy=user:<uid>`）→ `201 {"key": View, "secret": "mcm_..."}`（`Cache-Control: no-store`）。
    - `PATCH /internal/mcp-keys/user/:uid/:keyId`：改 `name`/`allowedTools`/`expiresAt`；`POST .../:keyId/rotate`（可选 `graceSeconds`）；`POST .../:keyId/revoke`（可选 `reason`）。
    - 按 `owner_uid` 隔离：未知 keyId、管理台/内部签发 Key（`owner_uid` 为 NULL）、其他用户的 Key 一律 `404 {"detail":"MCP API key not found"}`；`:uid` 非正整数 400；未配置该凭据 503 `{"detail":"MCP personal key management not configured"}`；凭据错误/缺失 401（在解析 uid/body 之前）。
  - 三把内部凭据（VERIFY_KEY / ISSUE_KEY / USER_MANAGE_KEY）未配置时各自接口 fail closed 返回 503（不阻塞启动）；请求头缺失或错误返回 401；verify 的 digest 格式错误返回 400；三把凭据须两两不同且不得与其它 secret 复用（`scripts/check_compose_effective_env.py` 断言）。
  - 审计动作：`mcp_key_create` / `mcp_key_update` / `mcp_key_disable` / `mcp_key_enable` / `mcp_key_revoke` / `mcp_key_rotate`；`targetType` 为 `mcp_key`，`targetID` 为 Key ID（rotate 记录新 Key ID，明细同时包含旧/新 Key ID），明细不含明文 Key 或摘要。用户自助操作（经 `/internal/mcp-keys/user/:uid/*`）的 `admin_name=user:<uid>`，明细前缀 `ownerUid=<uid> user=<uid>`；管理台操作个人 Key 时 `admin_name` 为管理员账号，明细同样带 owner 标签。完整凭据模型、校验链路与迁移步骤见 [MCP API Key 管理](../../docs/mcp-api-keys.md)。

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
