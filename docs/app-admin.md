# app-admin — 统一管理后台（分享审核 + 支付运营 + 沙箱 + 账户 + 审计）

> 管理后台由 `app-admin`（Nginx 静态 UI，`:3001`，仅回环）+ `app-admin-api`（Go + Gin，`:8016`，仅回环）组成；UI 经同源 `/api` 代理到 API，不经过主站公网 Nginx/APISIX。
> **2026-11-03 起支付域合并**：原独立服务 `app-pay-admin`（Go + SSR WebUI，:8003，profile `pay-admin`）已退役，支付运营能力（订单/会员/权益事件/SKU 管理、会员补偿开通、退款复核）并入本服务；统一账户（`admin_user`）、统一会话（`admin_session`）、统一角色（`admin`/`viewer`）、统一审计（`admin_audit` + 资金 JSONL）。
> 业务域 = 云盘分享**先分享后审核**（plan/1.0.16）+ 支付域**只读运营查询 + 两类资金写 + SKU 目录 CRUD**（会员补偿开通、退款复核审批、商品目录为权威表可直接增删改）+ 沙箱控制层管理面（含**依赖供应链**与**存储/产物治理**）+ 控制台账户管理。
> 内容能力 = **受控预览**（Issue #154）：admin 角色可依法预览分享内文件（用户创建分享时已单独确认告知）；**无下载、绝不直连 MinIO**。

## 定位与红线

- **数据访问（主库）**：直连共享 bilirag MySQL（`RDBMS__URL` 同 app-user/app-cloud）。读 `users` / `user_profile` / `rbac_user_role` / `rbac_role` / `cloud_shares` / `cloud_files` / `cloud_folders`；**写** = `cloud_shares` 的 `moderation_status/moderation_reason/moderation_time/moderation_by`（与 `admin_audit` 同事务）。
- **数据访问（支付库）**：第二 GORM 连接直连 `app_pay`（`app-pay-mysql` 实例）。只读 `pay_order` / `pay_membership` / `pay_membership_event` / `pay_callback_log` / `pay_refund_approval`；**唯一资金写** = 会员补偿开通（直写 `pay_membership` + `pay_membership_event`，同事务）；退款复核**不直写**，经 app-pay internal 端点执行。**`pay_product` 为权威 SKU 目录，本服务是唯一写入口**（admin CRUD，见「SKU 商品目录」）；`pay_*` schema 仍归 Java（app-pay/Flyway）所有，**本服务绝不 AutoMigrate 这些表**（守护测试锁定：只建四张自有表，DDL 禁列包含 `pay_*`）。
- **支付模块关闭条件**（任一）：未配置 `pay_rdbms.url`，或 PayDB 初始化失败 → 所有 `/api/pay/**` 返回 503 `{"detail":"支付管理未配置"}`；分享审核/用户/沙箱/账户/审计不受影响。
- **受控内容预览（Issue #154，审核员可查看）**：仅 admin 角色；app-admin 校验分享存在 + 文件在分享范围（文件分享 = 目标文件；文件夹分享 = 子树存活成员）并落 `admin_audit`（action=`preview_content`），再调 app-cloud `GET /internal/cloud/admin-review/shares/{id}/files/{fid}/preview`（Bearer 共享令牌 `APP_CLOUD_ADMIN_REVIEW_TOKEN`，两边同值）。**审核员可查看任意已存在的分享**（含 banned / 已撤销 / 已过期 / 历史未确认告知的分享）；app-cloud 只校验分享存在与文件归属范围，不校验公开可访问性。预览返回：pdf / 图片 / 音视频 → 短时效内联 URL（`/minio-proxy/...`，admin UI 内置 Nginx 同源代理到 MinIO，PDF 以 `X-Frame-Options: SAMEORIGIN` 允许同源 iframe 展示）；docx / xlsx / pptx / html / markdown / txt 等 → 后端提取的纯文本（`viewMode:"text"`，不生成对象 URL、不渲染 HTML，防存储型 XSS）；暂不支持类型 / 无文本 / 过大文件返回 422/413 并带原因。viewer 角色一律 403。
- **app-cloud 关系**：admin API **直接查/写 MySQL**，请求不转发给 app-cloud。Compose 启动 app-cloud 是为了让其 schema owner migration 创建/补齐 `cloud_shares` 审核列；这些列已迁移后，admin 的日常查询不依赖 app-cloud 业务 API。全新库首次启动时仍需 app-cloud 完成迁移。
- **自有表**（本服务 `Migrate` 只 `CREATE TABLE IF NOT EXISTS` 这四张，守护测试锁定）：`admin_user`（控制台账户，含企业生命周期字段）/ `admin_session`（DB 会话）/ `admin_audit`（操作审计）/ `admin_invite`（一次性激活邀请，存 SHA-256 摘要）。落地顺序 = 4 条 `CREATE TABLE IF NOT EXISTS` → 对 `AdminUser` / `AdminInvite` 的 **additive AutoMigrate**（只给既有表补新列/索引，不动共享表）→ `admin_session.device_hash` 就地升级。
- **绝不** `AutoMigrate`/ALTER 共享表与 `pay_*` 表；**绝不** 触碰 `is_revoked`（属主撤销语义独立，admin 只改审核列）。
- **对象存储边界**：GORM 模型连 `bucket`/`object_key` 都不映射，app-admin 不持有任何 MinIO 凭证；列表/详情只出 name/size/mimeType/path 元数据（受控预览除外）。
- **端口/暴露**：UI `3001`、API 调试口 `8016` 都只绑定 `127.0.0.1`；用户浏览器访问 UI，由同源 Nginx 代理 `/api`。后台不经主站 APISIX/nginx。
- **包结构**：`router`（参数解析/鉴权/错误体）→ `service`（业务规则 + DTO 组装）→ `repo`（SQL）→ `infra/<middleware>`（连接与迁移）；响应 DTO 独立在 `internal/dto`（纯 JSON 契约、无依赖，service 与 router 共用），不放在 service 包里。第三方客户端统一在 `internal/integration/{cloud,sandbox}`（app-cloud 受控预览 / app-sandbox 管理面代理），router / service 只依赖其导出的 `Client`，无跨层反向依赖。
- **基础设施分层**：所有中间件客户端位于 `internal/infra/<middleware>`——当前只有 MySQL（`internal/infra/mysql`：`DB` / `PayDB` / `Init` / `PayInit` / `Migrate` / `Ping` / `PayAvailable` / `SchemaDDL` 等 seam）；未来若接入 Redis / RabbitMQ，应放 `internal/infra/redis` / `internal/infra/rabbitmq`，**不要**新开 `internal/db`、`internal/redis` 等平行目录。`internal/infra/**` 只依赖叶子包（`model` / `logger`），**禁止 import `internal/service` 或 `internal/router`**（依赖方向固定为 router → service → repo → infra）。logger / config 仍留在 `internal/logger` / `internal/config`，不属于 infra middleware。
- **测试组织**：`internal/**` 不再放 `_test.go`；全部测试集中在 `tests/`（`package tests`）黑盒验证。

## 页面（frontend-admin）

| 路由 | 说明 |
|------|------|
| `/login` | 登录；`mustChangePassword=true` 时**强制先改密**（POST `/api/me/password`）再进后台 |
| `/shares` | 分享审核：筛选（审核状态 / 属主 uid / 关键词 / 是否已撤销 / **内容状态**）+ 元数据表格 + **每行「查看」详情抽屉**（元数据 + 分享内文件列表 + 受控预览入口）+ **放行 / 封杀 / 解封**（reason 弹窗，封杀必填）。**默认只看「目标内容存在」的可审核分享**，目标已删除的存量记录需切到「内容：全部/目标已删除」查看（仅审计，无可审核内容）；预览与审核操作仅 admin |
| `/users` | 用户只读：uid / email / phone / nickname / status / 角色 Tag；行点击抽屉看角色明细。查询框**自动识别** UID（数字）/ 11 位手机号（1[3-9] 开头）/ 邮箱（含 @），前端正则校验 + 后端二次校验，非法输入不发起请求 |
| `/sandbox` | 沙箱控制层面板：概览 / 执行 / 租约 / **运维终端**（ADMIN ONLY：连接活跃租约执行 shell 命令）/ 配额 / 审计 + **依赖管理**（包层、缺失依赖榜单、解析/安装/回滚）+ **存储管理**（工作区与产物用量/清理）（详见下文「沙箱管理」） |
| `/pay/orders`、`/pay/orders/:orderNo` | 支付订单列表（订单号/UID/交易号/状态/渠道/创建时间范围）与详情（Descriptions + 回调流水 Table） |
| `/pay/memberships`、`/pay/memberships/:uid/events` | 会员（UID 查询 + 全量分页；行操作「权益流水」→ 单人事件流） |
| `/pay/events` | 全局权益事件流（uid/type 筛选，ADMIN_GRANT 审计用） |
| `/pay/products` | SKU 商品目录（权威表）：列表 + admin 新建/编辑/上下架/删除（有订单引用自动转为下架）；viewer 只读；状态 Tag 对齐真实 `ACTIVE`/`DISABLED`，含档位列；列表展示角标 + 截断介绍，表单可编辑**商品介绍 / 亮点 / 角标**（DB 权威，会员页渲染） |
| `/pay/grants` | 补偿开通（admin）：表单 + 结果 Alert + 最近 ADMIN_GRANT 列表 |
| `/pay/refunds` | 退款复核（admin）：status 筛选 + approve/reject 弹窗；未配置时显示「未配置」提示 |
| `/accounts` | 控制台账户（admin）：列表 / 新建 / 重置密码 / 删除；非 admin 显示 403 Alert 且不发请求 |
| `/audit` | 审计日志倒序；操作下拉筛选 + 管理员精确筛选；操作中文标签/颜色，详情按动作格式化（封杀/解封/放行原因、预览文件与模式、登录 IP/客户端、自助改密、支付/账户动作）；「分享 #ID」可跳转并自动打开分享详情抽屉 |

前端请求层 `src/api/client.ts` 统一：带 cookie、`{detail}` 错误透传、401 清态踢回登录；uid 为 bigint（可 > 2^53），解析时保留为字符串防精度丢失（**支付域 uid 一律 string**，金额 `amountCents/priceCents` 为整数分）。

**查看分享内容**：列表行「查看」→ 详情抽屉；文件行「预览」→ 受控预览（admin）。**审核员可查看任意分享的内容**（包括已撤销、已过期、封杀中、以及创建时用户未确认《管理员内容审核告知》的历史分享），用户告知状态仅作展示、不阻断预览。每次预览后端写 `preview_content` 审计；除受控预览外不提供下载/导出/URL 复制。

## 鉴权（统一账户体系）

| 机制 | 说明 |
|------|------|
| 账户 | `admin_user` + bcrypt；种子账户 **`admin` / `app-admin`**（`APPADMIN__SEED__USERNAME` / `APPADMIN__SEED__PASSWORD` 可覆盖，**只插缺失不覆盖**），首登强制改密（`must_change_password=1`） |
| 会话 | DB 会话 `admin_session` + **HttpOnly cookie `admin_session`**（SameSite=Lax；TLS 下自动 Secure）；**滑动 12h**（每个认证请求续期），登出只删当前会话 |
| 角色 | `admin`（全部写：审核 / 补偿开通 / 退款复核 / 账户管理 / 沙箱写）/ `viewer`（只读）；改密对所有登录账户开放 |
| 设备指纹 | 所有 `/api/*` 请求必须带 `X-Device-Id`（16–128 位 `[A-Za-z0-9_-]`，浏览器在 localStorage 生成并持久化）。登录会话绑定 `SHA256(v1|deviceId|UA|首选语言)`；`APPADMIN__SESSION__DEVICE_BINDING=strict|id|off`（默认 strict）。设备不一致/缺失 → 删除会话 + 审计 `session_device_mismatch` + 401 |
| IP 绑定 | 会话记录登录 IP，并按 `APPADMIN__SESSION__IP_BINDING=subnet|exact|off`（默认 subnet；IPv4 /24、IPv6 /64，前缀可配）校验；不一致 → 删除会话 + 审计 `session_ip_mismatch` + 401 |
| 可信代理 | `APPADMIN__SECURITY__TRUSTED_PROXIES`（IP/CIDR 列表）内的 TCP peer 才采信 `X-Forwarded-For/X-Forwarded-Proto`；真实客户端 IP 用于限流、审计与会话绑定。空 = 永不信任转发头 |
| 登录限流 | IP 级 10 次失败/分钟 + 账户级 10 次失败/15 分钟（均可配），超限 429 + `Retry-After`；失败写 `login_failed` 审计，新设备/新 IP 写 `login_new_device`/`login_new_ip` |
| IP 访问控制 | 可选精确 IP/CIDR 白名单（`APPADMIN__SECURITY__IP_ALLOWLIST`，**按 TCP peer 判断**，不采信 XFF）；空列表时仍依赖 loopback / 防火墙 / VPN / ClusterIP；`/health` 为探针豁免 |
| 浏览器来源 | CORS 仅允许同源或显式配置的精确 Origin；不允许 `*` / `null`；预检只接受 GET/POST/PUT/DELETE 与 Content-Type / Authorization / X-Request-Id / **X-Device-Id**；浏览器非安全方法必须带允许的 Origin（CSRF 防护） |
| 加固 | nosniff / `X-Frame-Options: DENY` / CSP `frame-ancestors 'none'` / CORP `same-origin` / COOP `same-origin` / `/api/*` no-store |

IP 白名单检查应用实际看到的 TCP 对端地址，**不读取 `X-Forwarded-For`**；登录限流、会话 IP 绑定和审计则使用可信代理链路解析出的真实客户端 IP。Compose 默认把 UI 容器所在 Docker 网段（`172.16.0.0/12`）设为可信代理；两机/swarm/k8s 分别使用 overlay/pod 网段。**若改成直连 API（不经 UI Nginx）或代理网段不同，必须同步调整 `APPADMIN__SECURITY__TRUSTED_PROXIES`**，否则 API 只能看到代理地址、IP 绑定退化为代理地址。不要把管理员电脑 IP 写成 API allowlist（应用看到的是代理/隧道地址）。

**统一账户管理**（`/api/console/users`，admin）：企业级账户生命周期——邀请/密码两种创建模式、资料 PATCH、启用/停用、解锁、邀请轮换、踢出全部会话、重置密码、删除；含展示名/邮箱/手机/部门/职位/状态/失败次数/锁定时间/创建人/最后登录 IP/备注等字段。规则：不能删/停用/改自己的角色、不能移除最后一个 active admin、邮箱唯一（可空）、邀请 72h 一次性、停用即删会话。原 `app-pay-admin` 的 `payadmin_user` 账户**不迁移**，运维在本页重建。详见「企业账户生命周期与激活」。

## API 速览

错误体统一 `{"detail": ...}`；分页 `page` 从 1 起、`pageSize` ≤100、缺省 20；时间输出 RFC3339。

### 分享审核 / 用户 / 审计

| 方法 | 路径 | 角色 | 说明 |
|------|------|------|------|
| GET | `/health` | — | 探活（主库不可用 503；配置了支付库但 PayDB 不可用 → 503 `pay database unavailable`；否则 `{"status":"healthy","service":"app-admin","pay":"ok"\|"disabled"}`） |
| POST | `/api/login` | — | 登录（session 闸门外）；**必须带 `X-Device-Id`**，服务端校验设备指纹并绑定会话 |
| GET | `/api/me`；POST `/api/me/password` | 登录 | 会话回显（含 `mustChangePassword`）/ 自助改密（旧密校验 + 新密 ≥8 位） |
| GET | `/api/users?q=&mode=uid\|phone\|email&page=&pageSize=` | viewer+ | 用户列表：q **精确匹配** UID / 11 位手机号 / 邮箱；`mode` 前后端双重校验；响应 `queryMode` 回显 |
| GET | `/api/users/:uid` | viewer+ | 详情 + 角色明细，**不含任何文件/存储信息** |
| GET | `/api/shares?status=active\|approved\|banned&uid=&revoked=0\|1&available=0\|1&q=&page=&pageSize=` | viewer+ | 分享列表：文件/文件夹；文件夹用一条递归 CTE 聚合 fileCount/totalSize；`contentAvailable` 标记目标是否仍存在 |
| GET | `/api/shares/:id` | viewer+ | 详情 + `files: [{name,size,mimeType,path}]`（上限 2000，`truncated`） |
| POST | `/api/shares/:id/ban` | admin | `reason` 必填 → `banned` + audit；**不触碰 is_revoked** |
| POST | `/api/shares/:id/unban` | admin | → `active`（清 reason/time/by）+ audit |
| POST | `/api/shares/:id/approve` | admin | → `approved` + audit |
| GET | `/api/shares/:id/files/:file_id/preview` | admin | 受控内容预览（短时效内联授权；非分享范围/已删除 404；未配置 500；每次审计 `preview_content`） |
| POST | `/api/logout` | 登录 | 登出当前会话 |
| GET | `/api/audit?action=&admin=&page=&pageSize=` | viewer+ | 审计倒序（含登录失败/新设备/新 IP/会话不匹配、`pay_grant` / `pay_refund_approve` / `pay_refund_reject` / `pay_product_*` / `account_*` / 沙箱写动作：执行取消、租约回收、`console.exec` 运维终端命令、`package.*` 安装/回滚、`storage.*` 清理） |

### 支付运营（`/api/pay/**`；支付模块关闭时整组 503）

| 方法 | 路径 | 角色 | 说明 |
|------|------|------|------|
| GET | `/api/pay/orders?uid=&status=&channel=&sku=&orderNo=&tradeNo=&createdFrom=&createdTo=&page=&pageSize=` | viewer+ | 订单列表（`ORDER BY id DESC` 主键序）；uid 输出 string；金额为整数分 |
| GET | `/api/pay/orders/:orderNo?tradeNo=` | viewer+ | 订单详情；orderNo 查不到时 tradeNo 兜底；找不到 404 `order not found` |
| GET | `/api/pay/orders/:orderNo/callbacks?page=&pageSize=` | viewer+ | 回调流水（脱敏报文 + 验签/处理结论） |
| GET | `/api/pay/memberships?uid=` / `?page=&pageSize=` | viewer+ | 带 uid → 单个会员（无记录 `null`）；不带 uid → 分页列表（`active` 懒过期 = expireAt>now） |
| GET | `/api/pay/memberships/:uid/events?page=&pageSize=` | viewer+ | 单人权益事件流 |
| GET | `/api/pay/events?uid=&type=&page=&pageSize=` | viewer+ | 全局权益事件流（ADMIN_GRANT 审计用） |
| GET | `/api/pay/products` | viewer+ | SKU 目录（sort ASC,id ASC；含 `id`/`tier`/`status`） |
| POST | `/api/pay/products` | admin | 新建 SKU（编码唯一 → 409；校验见「SKU 商品目录」） |
| PUT | `/api/pay/products/:id` | admin | 全量更新 SKU（`code` 不可改；最后一个在售商品不可下架 → 409） |
| DELETE | `/api/pay/products/:id` | admin | 无 `pay_order` 引用才物理删除，否则自动转为 `DISABLED`（`{"result":"deleted"|"disabled"}`）；最后一个在售商品 → 409 |
| POST | `/api/pay/grants` | admin | 会员补偿开通（见下节「资金写红线」） |
| GET | `/api/pay/refunds?status=PENDING\|APPROVED\|REJECTED\|ALL&page=&pageSize=` | admin | 退款复核列表（直读 `pay_refund_approval`，id DESC）；未配置整组 404 `refund review not configured` |
| POST | `/api/pay/refunds/:orderNo/approve` | admin | 经 app-pay internal 端点执行退款（`confirm=true`，operator=登录用户名）；上游失败 502 |
| POST | `/api/pay/refunds/:orderNo/reject` | admin | 驳回（同上通路） |

### 控制台账户（`/api/console/users`，admin；不依赖支付库）

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/api/console/users` | 账户列表（username ASC）；每项含 `id/username/displayName/email/phone/department/title/role/status/mustChangePassword/failedLogins/lockedUntil/lastLoginAt/lastLoginIp/createdAt/createdBy/remark`，存在未过期邀请时附 `invitePending/inviteExpiresAt` |
| POST | `/api/console/users` | 新建账户（见下）；用户名 `2..64` 且唯一；邮箱可空且唯一（409 `用户名已存在` / `邮箱已被使用`） |
| PATCH | `/api/console/users/:id` | 资料更新 `displayName/email/phone/department/title/role/remark`；不能改自己的角色，不能把最后一个 active admin 降级（400） |
| POST | `/api/console/users/:id/status` | `{"status":"active"\|"disabled","reason"?}`；停用即删该账户全部会话；不能停用自己 / 最后一个 active admin |
| POST | `/api/console/users/:id/unlock` | 清除 `failed_logins` / `locked_until`（锁定 15 分钟后的管理员解锁） |
| POST | `/api/console/users/:id/invite` | 轮换激活链接（旧未用链接立即失效），返回新 `activationPath` + `expiresAt`；disabled 账户拒绝 |
| POST | `/api/console/users/:id/sessions` | 撤销该账户全部会话（logout everywhere） |
| POST | `/api/console/users/:id/password` | 重置密码（强密码策略；强制改密 + 清锁 + 删会话；404 不存在） |
| DELETE | `/api/console/users/:id` | 删除（不能删自己 / 最后一个 active admin；级联删会话与未用邀请） |

> 既有 `GET /api/users`（业务用户只读）保持不变；账户管理路径固定为 `/api/console/users`，避免冲突。所有写操作落 `admin_audit`：`account_create/update/disable/enable/unlock/invite/logout_all/password_reset/activate/delete`（`targetType=admin_user`，操作人为登录管理员）。

### 企业账户生命周期与激活

**创建模式**（`POST /api/console/users`，admin）：

```json
{ "username": "alice", "displayName": "Alice", "email": "alice@example.com",
  "phone": "13800000000", "department": "平台", "title": "运营",
  "role": "viewer", "mode": "invite", "password": "（mode=password 时必填）", "remark": "首批" }
```

| mode | 行为 | 响应 |
|------|------|------|
| `invite`（默认） | `status=invited`、随机 bcrypt 占位密码（不可用）、`must_change_password=true`；创建 `admin_invite`（32 字节随机 token，**仅存 sha256 hex**，72h 有效） | `{id,username,role,status:"invited",activationPath:"/activate?token=<token>",expiresAt}` —— **token 只返回一次** |
| `password` | 强密码策略校验；`status=active`、`must_change_password=true`（首登强制改密） | `{id,username,role,status:"active"}` |

**公开激活 API**（registered OUTSIDE sessionGate，无 cookie / 无登录；token 即凭证，故不要求 Origin）:

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/api/activate?token=...` | 200 `{username,displayName,email,role,expiresAt}`；无效 400、过期/已用 410 |
| POST | `/api/activate` | `{"token":...,"password":...}`：校验强密码 → 激活（`status=active`、`must_change_password=false`、`password_updated_at=now`、清空失败/锁定）→ 消费 invite（`used_at`）→ 删除旧会话；200 `{"ok":true}`；密码不合规 400，token 失效 400/410 |

**登录拒绝与锁定**（`service.AuthService.Login`）：

| 场景 | HTTP | detail |
|------|------|--------|
| `status=disabled` | 403 | `账户已停用` |
| `status=invited`（未激活） | 403 | `账户未激活，请使用激活链接` |
| `locked_until > now` | 423 | `账户已锁定，请稍后重试或联系管理员` |
| 密码错误 | 401 | `invalid credentials`（同时 `failed_logins+1`，连续 5 次锁定 15 分钟并审计 `account_lock`） |
| 成功 | 200 | 清空 `failed_logins/locked_until`，写 `last_login_at` + `last_login_ip` |

原有 IP 级 + 账户级滑动失败预算、新设备/新 IP 审计、设备/IP 会话绑定全部保留；锁定只影响密码校验，管理员可在 `/accounts` 页「解锁」（`POST /api/console/users/:id/unlock`）。

> 集成注意：`/api/activate` 在 session gate 之外，但 app-admin 仅回环监听——浏览器需经 frontend-admin 同源 `/api` 代理访问；若配置了 `security.ip_allowlist`，该公开端点同样受 IP 白名单约束。

**密码策略**（创建 `mode=password` / 激活 / 管理员重置密码，服务端权威）：**10..72 字节**，至少包含小写字母 / 大写字母 / 数字 / 特殊字符中的 **3 类**，且不得与用户名相同（忽略大小写）。失败返回可读中文 `{"detail": "密码需至少包含大写字母、小写字母、数字、特殊字符中的三类"}` 等。自助改密（`POST /api/me/password`）沿用历史 `≥8` 规则，避免存量账户中途被锁。


## 支付运营：资金写红线

### 会员补偿开通（grant）

`POST /api/pay/grants`（admin）：`{"uid": <number|string>, "durationDays": 1..3650, "reason": 必填, "tier"?: "VIP"|"SVIP"}`。校验：uid>0；reason trim 非空；`"[操作人] reason"` 总长 ≤ 200 rune（列宽）。

Go 侧**复刻** app-pay `MembershipService.extend` 语义：事务内 `SELECT ... FOR UPDATE` 会员行（sqlite 测试跳过）→ 无记录则新建（默认 tier=VIP）→ 未到期从 `expire_at` 顺延、已过期从 now 起算 → 同事务写 `pay_membership` + `pay_membership_event(type=ADMIN_GRANT)`；`last_order_no` 保留不清。

**审计三留痕**：

1. `pay_membership_event.reason` 以 `[操作人]` 前缀记录（Java 表无 operator 列，schema 不漂移）；
2. 资金审计 JSONL `logs/pay-audit.jsonl`（事件 `MEMBERSHIP_EXTENDED`，哈希链，365 天，lumberjack 轮转）；
3. `admin_audit` action=`pay_grant` targetType=`membership`（跨库无法同事务，失败仅告警日志，不返回失败——资金已落库）。

**日额度熔断**（对齐 app-pay）：`pay.grant.daily_max_count` / `daily_max_days`（按 `type=ADMIN_GRANT AND created_at>=本地当天0点` 的 COUNT/SUM 判定；0=不限）；超限 429 并写 JSONL `GRANT_DAILY_COUNT_EXCEEDED` / `GRANT_DAILY_DAYS_EXCEEDED`；统计失败 fail-open + 告警。

### 退款复核（未配置 → 整组 404 隐身）

配置 `pay.ops.base_url` + `pay.ops.key` 且 `pay.ops.refund_review_enabled=true` 才启用。approve/reject 经 APISIX pay-ops consumer（`PAY_OPS_KEY`）调 app-pay internal 端点执行：

- `POST {base}/internal/pay/orders/{orderNo}/refund` `{"reason":..., "operator": 登录用户名, "confirm":true}`
- `POST {base}/internal/pay/orders/{orderNo}/refund/reject` `{"operator":...}`

**operator 由服务端注入**（替代 curl 自报身份），maker != checker 由 app-pay 强制。成功后写 `admin_audit`（`pay_refund_approve` / `pay_refund_reject`）+ JSONL（`REFUND_CONFIRMED` / `REFUND_REJECTED`）；上游失败 502。timeout 默认 5s。

**禁止**在本服务实现退款/关单等其余资金写操作（需先在 app-pay 侧建端点保证审计一致）；**禁止**绕过本服务直写 `pay_product`（SKU 目录统一走下方「SKU 商品目录」的 admin CRUD，价格变更同样落审计）。

### SKU 商品目录（权威表 + 控制台 CRUD）

`pay_product` 是会员 SKU 的**唯一权威表**：app-pay 只查询/下发（Flyway `V11__seed_product_catalog.sql` 幂等播种，见 docs/app-pay.md），运营改价/上下架不再改代码、不再手工改库，统一在 `/pay/products` 页操作。

| 操作 | 端点 | 角色 | 说明 |
|------|------|------|------|
| 列表 | `GET /api/pay/products` | viewer+ | sort ASC,id ASC；返回 `id` / `tier` / `status`（真实 `ACTIVE`/`DISABLED`）+ 商品介绍（`description` / 已解析的 `highlights` 数组 / `badge`） |
| 新建 | `POST /api/pay/products` | admin | 编码重复 → 409「商品编码已存在」 |
| 编辑 | `PUT /api/pay/products/:id` | admin | 全量更新；`code` 创建后不可改（订单历史按编码快照）；`status` 缺省保留原值 |
| 删除 | `DELETE /api/pay/products/:id` | admin | 无订单引用 → 物理删除（`result:"deleted"`）；有引用 → 自动下架（`result:"disabled"`） |

**校验**（服务端权威，前端表单同规则）：`code` 大写字母/数字/下划线且 ≤50 且唯一；`title` trim 非空 ≤100 字；`durationDays` 1..3650；`priceCents` 整数分 > 0；`tier` ∈ {VIP,SVIP,PROMAX}；`status` ∈ {ACTIVE,DISABLED}；`sort` ≥ 0；商品介绍字段：`description` trim ≤500 字、`badge` trim ≤32 字、`highlights` ≤6 条且每条 trim 后 1..120 字（空条目拒绝），空数组/缺省存为 `[]`。PUT 是全量替换，**空值即清空**（清空必须生效）。错误体仍为 `{"detail": 中文消息}`（400 校验 / 404 不存在 / 409 冲突或在用）。

**商品介绍（DB 权威）**：`pay_product.description / highlights / badge` 是会员商品的介绍文案（介绍、亮点/卖点、角标），由本页「新建/编辑商品」维护，**直接写权威表**；用户端会员页套餐卡渲染角标（标题旁）、1–2 行介绍与最多 3 条亮点。app-pay `GET /pay/products` 经 5s TTL 缓存下发（`highlights` 由 JSON 文本防御式解析成数组，坏数据降级为 `[]`），故控制台编辑 ≤5s 内对用户端生效。它们**只是会员商品介绍**（与首页/落地页等其它文案无关），渲染以 `pay_product` 为唯一权威。

**安全语义**：目录必须至少保留一个 `ACTIVE` SKU（下架/删除最后一个 → 409「不能移除最后一个在售商品」）；有 `pay_order.sku_code` 引用的编码永不物理删除，只置 `DISABLED`，保证历史订单可回溯。

**审计**：每次写操作 = `admin_audit`（`pay_product_create` / `pay_product_update` / `pay_product_disable` / `pay_product_delete`，targetType=`pay_product`，detail 含 before/after 摘要 + 操作人）+ 资金 JSONL 一行（`PRODUCT_CREATED` / `PRODUCT_UPDATED` / `PRODUCT_DISABLED` / `PRODUCT_DELETED`，哈希链同 grant/refund）。`admin_audit` 与 `pay_product` 跨库，无法同事务：写库已提交，审计失败仅告警不返回失败。

**生效时延**：app-pay `ProductService` 对在售目录使用 5s TTL 两级缓存（L1 + 可选 Redis L2），控制台改价/上下架在 TTL 内对商品页/下单生效；未命中缓存的新编码 `requireActive` 会回查 DB，立即可下单。**无需 app-pay 端点**。

## 登录安全（设备指纹 / IP / 跨域）

- **设备指纹**：浏览器首次访问生成随机 `deviceId` 存 localStorage，并在所有请求带 `X-Device-Id`；服务端不落原始值，只存 `SHA256(v1|deviceId|UA|首选语言)` 到 `admin_session.device_hash`。换浏览器/清存储/UA 变化（strict 模式）会要求重新登录；会话被复制到其他设备时因指纹不符立即失效。
- **IP 绑定**：登录时记录真实客户端 IP，后续请求按 `subnet`（IPv4 /24、IPv6 /64）或 `exact` 校验；跨网段/换 IP 会失效并写 `session_ip_mismatch`。
- **可信代理**：只有 `APPADMIN__SECURITY__TRUSTED_PROXIES` 内的 peer 才能通过 `X-Forwarded-For/X-Forwarded-Proto` 提供真实 IP；直连 API 的 `X-Forwarded-For` 一律忽略。Compose 默认信任 UI 容器网段，其他部署按实际网段配置。
- **限流与审计**：IP 级 + 账户级双预算（默认 10 次/分钟/IP、10 次/15 分钟/账户）；失败写 `login_failed`，首次出现的新设备/新 IP 写 `login_new_device` / `login_new_ip`；会话设备/IP 校验失败写 `session_device_mismatch` / `session_ip_mismatch` 并删除会话。
- **跨域**：CORS 只接受同源或 `APPADMIN__SECURITY__CORS__ALLOW_ORIGINS` 的精确 Origin（不允许 `*` / `null`）；预检仅放行 GET/POST/PUT/DELETE 与白名单请求头（含 `X-Device-Id`）；非安全方法必须带允许的 Origin（CSRF 纵深防御）。生产建议 UI 与 API 同源（Compose 已通过 UI Nginx 反代实现）。
- **脚本/API 调用**：先 `POST /api/login`（带 `X-Device-Id`）拿 `admin_session` cookie，之后每次请求同时带 cookie 与相同 `X-Device-Id`；换机器/脚本需使用新的设备 ID 并重新登录。

```bash
DEVICE_ID="$(openssl rand -hex 24)"
# 非安全方法必须带同源 Origin（CSRF 防线）；X-Device-Id 必填。
curl -c cookies.txt -H "Origin: http://127.0.0.1:8016" -H "X-Device-Id: $DEVICE_ID" \
  -H 'Content-Type: application/json' \
  -d '{"username":"admin","password":"..."}' http://127.0.0.1:8016/api/login
curl -b cookies.txt -H "X-Device-Id: $DEVICE_ID" http://127.0.0.1:8016/api/me
```

```text
设备/IP 不匹配统一返回 401 {"detail":"login required"}（不区分原因，避免探测）；具体原因只落审计。
```

## 审核如何生效

- 公开访问 `GET /cloud/s/{token}` 由 app-cloud `ResolveShare` 判定：`moderation_status=banned` 与 `is_revoked` **同等统一 404** → admin 写共享库后**即时生效**（无需回调/重载）。
- 引用面（`cloud_refs` 解析）同时校验来源分享未 banned/revoked/过期 → 封杀后已保存引用也立即失效。
- 属主列表返回审核三元组（status/reason/time），属主可见审核结果。

## 配置

三层合并（后者覆盖前者）：`default.yaml`（go:embed 嵌入）← `-config` 覆盖层 ← `APPADMIN__` 环境变量（最高）；另经 godotenv 读项目根 `.env`。时区固定 Asia/Shanghai（DSN `loc=Local`）。

```bash
APPADMIN__RDBMS__URL=mysql+aiomysql://mind_base:mind-base@mysql:3306/mind_base
APPADMIN__SEED__USERNAME=admin          # 种子账户（只插缺失）
APPADMIN__SEED__PASSWORD=app-admin      # 生产务必覆盖
APPADMIN__SESSION__TTL_MINUTES=720      # 会话滑动 TTL（默认 12h）
APPADMIN__SESSION__DEVICE_BINDING=strict # strict | id | off（默认 strict，设备指纹绑定）
APPADMIN__SESSION__IP_BINDING=subnet     # exact | subnet | off（默认 subnet）
APPADMIN__SESSION__IPV4_PREFIX=24       # subnet 模式 IPv4 前缀
APPADMIN__SESSION__IPV6_PREFIX=64       # subnet 模式 IPv6 前缀
APPADMIN__SECURITY__TRUSTED_PROXIES=172.16.0.0/12 # 可信代理 CIDR（采信 X-Forwarded-*）
APPADMIN__SECURITY__LOGIN__MAX_FAILS_PER_IP=10
APPADMIN__SECURITY__LOGIN__IP_WINDOW_SECONDS=60
APPADMIN__SECURITY__LOGIN__MAX_FAILS_PER_ACCOUNT=10
APPADMIN__SECURITY__LOGIN__ACCOUNT_WINDOW_SECONDS=900
APPADMIN__SECURITY__IP_ALLOWLIST=        # 可选，逗号分隔 IP/CIDR
APPADMIN__SECURITY__CORS__ALLOW_ORIGINS= # 可选，逗号分隔精确 Origin
# 内容审核预览（与 app-cloud 共享令牌，两边同值 = 预览开启）
# APPADMIN__CLOUD_REVIEW__BASE_URL=http://app-cloud:8007
# APPADMIN__CLOUD_REVIEW__TOKEN=<openssl rand -hex 32>
# 沙箱管理面（与 app-sandbox SANDBOX__ADMIN__TOKEN 同值）
APPADMIN__SANDBOX_ADMIN__BASE_URL=http://app-sandbox:8017
APPADMIN__SANDBOX_ADMIN__TOKEN=<与 SANDBOX__ADMIN__TOKEN 相同>
# 支付运营（原 app-pay-admin）：第二 GORM 连接直连 app_pay 库
APPADMIN__PAY_RDBMS__URL=mysql+aiomysql://app_pay:app-pay@app-pay-mysql:3306/app_pay
# 退款复核：经 APISIX pay-ops consumer 调 app-pay internal 端点
APPADMIN__PAY__OPS__BASE_URL=http://apisix:9080
APPADMIN__PAY__OPS__KEY=<与 PAY_OPS_KEY 同值；留空 = 退款复核 404 隐藏>
# 资金审计 JSONL（补偿开通/退款确认哈希链，365 天）
APPADMIN__PAY__AUDIT_FILE=/app/logs/pay-audit.jsonl
APPADMIN__LOG__LEVEL=info               # debug|info|warn|error；format: text|json
APPADMIN__LOG__OUTPUT=both              # stdout|file|both（compose 置 both，落 /app/logs）
APP_ADMIN_WEB_PORT=3001                 # compose 宿主机 UI 端口（默认 3001，仅回环）
APP_ADMIN_PORT=8016                     # API 调试映射端口（默认 8016，仅回环）
```

普通配置（端口/时区/连接池/日志轮转/日额度阈值）在 `app-go/app-admin/default.yaml`；`pay.ops.refund_review_enabled`、`pay.grant.daily_max_count` / `daily_max_days` 亦可在 YAML 调整。

## 启动

```bash
# 一条命令启动完整管理后台入口及依赖：UI + API + MySQL + auth/cloud schema owner
docker compose up -d --build app-admin
# 浏览器打开 http://127.0.0.1:3001；默认种子账户 admin / app-admin，首登强制改密
# app-admin UI 同源代理 /api -> app-admin-api:8016；API 调试口仅回环 127.0.0.1:8016

# 仅启动 API（不启动后台 UI）
docker compose up -d --build app-admin-api

# 本地（Go 模块模式；连宿主 MySQL + 宿主 app-pay MySQL）
cd app-go/app-admin
APPADMIN__RDBMS__URL='mysql+aiomysql://mind_base:mind-base@127.0.0.1:3306/mind_base' \
APPADMIN__PAY_RDBMS__URL='mysql+aiomysql://app_pay:app-pay@127.0.0.1:3307/app_pay' go run .

# 前端 dev（另一个终端）
cd frontend-admin && pnpm i && pnpm dev   # http://localhost:3001，/api 代理并改写为上游同源 Origin
```

> `app-admin` 是组合入口服务，会依赖启动 `app-admin-api`；API 依赖 MySQL、app-user（用户/RBAC 表，auth 域）、app-cloud（审核列 migration）与（可选）app-pay-mysql。支付库/ops key 未配置时支付页显示未配置/503，其余功能正常。首次启动等待 migration 完成后再登录。

## 部署（deploy/docker、k8s、swarm）

- 两机 compose：`deploy/docker/96-app-admin.yml`（启动 UI + API；共享数据库与 app-user/app-cloud 仍由主栈提供）；浏览器经 SSH 隧道 `ssh -L 3001:127.0.0.1:3001 <server2>`。支付运营读 `25-app-pay-mysql.yml` 起的库，退款复核需 `.env` 的 `PAY_OPS_KEY`。原 `95-app-pay-admin.yml` 已删除。
- k8s：`deploy/k8s/30-apps/app-admin.yaml`（ClusterIP，无 Ingress；`kubectl -n mind-base port-forward svc/app-admin 8016:8016`）；支付库地址由 `mindbase-defaults` 的 `APPADMIN__PAY_RDBMS__URL` 注入，ops key 取 `mindbase-env` 的 `PAY_OPS_KEY`（可选）。原 `app-pay-admin.yaml` 已删除。
- swarm：`deploy/swarm/docker-stack.yml` 的 `app-admin-api` + `app-admin`（UI 发布 3001，需防火墙限源或改 SSH 隧道）；原 `app-pay-admin` 服务已移除。
- 镜像 `atoncooper/mind-base-app-admin` / `atoncooper/mind-base-app-admin-ui`；CI `.github/workflows/ci-app-admin.yml`（gofmt/vet/test/build）+ docker-build 矩阵。原 `ci-pay-admin.yml` 已删除。

## 从 app-pay-admin 迁移（2026-11-03）

| 旧（app-pay-admin） | 新（app-admin） |
|---|---|
| 独立进程 :8003 + profile `pay-admin` + SSR WebUI + 可选 TLS/自签证书 | 并入 :8016 API + :3001 SPA（回环，前置入口负责 TLS）；8003 / profile / TLS / certgen 全部退役 |
| `payadmin_user` / `payadmin_session` | 统一 `admin_user` / `admin_session`（**不迁移旧账户**，在「账户」页重建） |
| `PAYADMIN__*` 环境变量 | `APPADMIN__PAY_*` / `APPADMIN__PAY__*`（见「配置」） |
| 可选 master API token（`PAYADMIN__WEBUI__TOKEN`，X-WebUI-Token/Bearer） | 退役：统一走 `admin_session` 登录会话（脚本先 `POST /api/login` 再用返回的 cookie） |
| `logs/pay-admin-audit.jsonl` | `logs/pay-audit.jsonl`（与 app-pay 资金审计同名，哈希链） |
| SSR 页面 `/orders` `/memberships` `/grants` `/users` | SPA `/pay/orders` `/pay/memberships` `/pay/grants` `/accounts` |
| `/api/orders` `/api/grants` `/api/users`（payadmin） | `/api/pay/orders` `/api/pay/grants` `/api/console/users` |
| grant 日额度 `PAYADMIN__GRANT__DAILY_MAX_*` | `pay.grant.daily_max_count` / `daily_max_days`（同名语义） |

## 沙箱管理

> app-admin 兼作**沙箱控制层（app-sandbox）的管理面板**。app-admin 不直连 sandbox_* 表：所有数据经 app-sandbox 的 `/internal/admin/*` 内部 API 获取，沙箱状态以控制层为唯一真相。

**角色**：`viewer` 只读（页面按钮禁用）；`admin` 可执行「取消执行」「强制回收租约」，以及新增的依赖安装/回滚与存储清理。真正的门禁在 app-admin `requireAdmin()`（403 兜底）。

**代理端点**（app-admin `/api/sandbox/*`，session 登录后）：

| 方法 | 路径 | 角色 | 上游 app-sandbox |
|---|---|---|---|
| GET | `/api/sandbox/overview` | viewer+ | `GET /internal/admin/overview` |
| GET | `/api/sandbox/executions` | viewer+ | `GET /internal/admin/executions` |
| GET | `/api/sandbox/executions/:id` | viewer+ | `GET /internal/admin/executions/:id` |
| POST | `/api/sandbox/executions/:id/cancel` | admin | `POST /internal/admin/executions/:id/cancel` |
| GET | `/api/sandbox/leases` | viewer+ | `GET /internal/admin/leases` |
| POST | `/api/sandbox/leases/:id/release` | admin | `DELETE /internal/admin/leases/:id` |
| GET | `/api/sandbox/quota` | viewer+ | `GET /internal/admin/quota` |
| GET | `/api/sandbox/audit` | viewer+ | `GET /internal/admin/audit` |
| GET | `/api/sandbox/config` | viewer+ | `GET /internal/admin/config` |
| GET | `/api/sandbox/console/targets` | **admin** | `GET /internal/admin/console/targets`（活跃且已有 runtime_id 的租约） |
| POST | `/api/sandbox/console/exec` | **admin** | `POST /internal/admin/console/exec`（body {lease_id, command, timeout_seconds?}） |

### 运维终端（新增，ADMIN ONLY，`/api/sandbox/console*`）

> 控制台可连接一个活跃租约并在其沙箱内执行 shell 命令（**无 PTY**：一次请求一条命令，返回捕获的
> stdout/stderr/exit/timed_out/duration/truncated 渲染为终端历史）。命令以管理员身份在**用户真实沙箱**
> 内运行，属高敏操作，故目标列表与命令执行都放在 admin-only 写组：viewer 得到 403 且**不打上游**；
> 未连接时目标列表每 15s 自动刷新。
>
> - 目标：仅 ready/idle/busy 且 `runtime_id` 非空的租约（creating/releasing/terminated/failed 不可连接）。
> - 校验：`lease_id` 必填 ≤64；`command` 去空白 1..8192 bytes（允许管道/换行等 shell 元字符，不做包名式控制字符拦截）；
>   `timeout_seconds` 0/缺省 = 控制层默认 15s，显式窗口 1..30s。
> - 上游错误原样回显：404 租约不存在 / 409 租约不可连接 / 400 校验失败 / 502 运行时失败；QPS 与输出上限由 app-sandbox 控制（每条流 64 KiB）。
> - 审计：每次执行 app-admin 落 `admin_audit` action=`sandbox.console.exec`（target=`sandbox_lease`、target_id=lease_id、detail 含 timeout 与命令前 300 字符）；app-sandbox 同步落 `sandbox_audit` action=`console.exec`（含 exit code），双留痕。
> - 仅租约有效期内可用（沙箱随 TTL 回收）；代理对命令使用独立 45s 传输预算（覆盖 30s 命令上限，避免误报 502）。

### 依赖管理（新增，`/api/sandbox/packages*`）

> 沙箱**禁运行期安装**，依赖只能由管理员预置。页面不手敲安装命令；安装输入仅包名/版本约束（spec 字符串），依赖解析、体积/冲突检查与构建全部由 app-sandbox 后端完成（契约见 [smart-sandbox.md](smart-sandbox.md) §4/§6）。agent 被拦截的安装尝试与 stderr 的 `ModuleNotFoundError` 会归并进「缺失依赖」榜单，作为安装依据。
>
> **联调状态**：上游 app-sandbox 的 `packages` 路由由 follow-up task-9 交付，当前尚未实现；联调完成前依赖管理 Tab 会返回上游 4xx/5xx 空态（app-admin 代理与页面已就绪），存储管理 Tab 不受影响。见 [code-execution.md](code-execution.md) §八。

| 方法 | 路径 | 角色 | 上游 app-sandbox（`/internal/admin/*`） | 说明 |
|---|---|---|---|---|
| GET | `/api/sandbox/packages` | viewer+ | `GET /internal/admin/packages` | active build + 已安装包列表 + 包层状态 |
| GET | `/api/sandbox/packages/events?limit=&source=` | viewer+ | `GET /internal/admin/packages/events` | 缺失依赖统计（`blocked_install` / `import_error`），按次数倒序 |
| POST | `/api/sandbox/packages/resolve` | admin | `POST /internal/admin/packages/resolve` | dry-run 依赖解析（依赖树/体积/冲突），返回 jobId |
| POST | `/api/sandbox/packages/install` | admin | `POST /internal/admin/packages/install` | 构建新包层并激活 |
| GET | `/api/sandbox/packages/jobs/{id}`、`/api/sandbox/packages/jobs?limit=` | viewer+ | `GET /internal/admin/packages/jobs*` | 任务状态/阶段/日志/解析结果、最近任务 |
| GET | `/api/sandbox/packages/search?q=&limit=` | viewer+ | `GET /internal/admin/packages/search` | PyPI 包名搜索（安装弹窗；前缀优先、再子串，大小写不敏感，q 2..64 字符，limit 1..20）→ `{items:[{name}], query, total, index_ready}` |
| GET | `/api/sandbox/packages/versions?name=` | viewer+ | `GET /internal/admin/packages/versions` | 可安装版本列表（版本倒序、非预发布优先、最多 100 条；返回 `{name, latest_version, summary, versions}`） |
| POST | `/api/sandbox/packages/rollback` | admin | `POST /internal/admin/packages/rollback` | 回滚到历史 build |

- **搜索与版本（安装弹窗）**：`search` / `versions` 只读代理，proxy 不重复校验 q/limit/name（app-sandbox 的 400 `{detail}` 原样回显）。包名索引由 app-sandbox 从 PEP 691 JSON simple 索引拉取，内存 + `packages.searchCachePath`（一行一个包名，mtime 为 TTL 锚点）双层缓存；索引不可用时返回 503 与可操作中文提示。版本 API 地址从 `packages.searchIndexUrl` 推导；出口可经 `packages.searchProxy`（语义同 `builderProxy`，空=直连）。详见 [smart-sandbox.md](smart-sandbox.md) §11。
- **生效方式**：安装成功后**新 lease** 挂载新只读包层立即生效；旧 lease 不变（管理台可另行回收旧 lease）。
- **审计**：解析/安装/回滚均落 app-sandbox `sandbox_audit`（`package.*`）与 app-admin `admin_audit`；actor = 登录管理员。
- **角色**：viewer 只读（列表/日志/统计），安装/回滚/resolve 仅 admin；写操作 403 由 `requireAdmin()` 兜底。
- **安全**：页面不展示包源凭证；安装只接受 spec 字符串，不允许任意 shell 命令。

### 存储管理（新增，`/api/sandbox/storage*`）

> 每 uid 的 `/workspace` 是持久命名卷（跨运行保留，空闲 TTL 默认 30 天 + 档位容量配额按 LRU 回收）；执行产物导出到 MinIO，按档位 TTL（free 7 天 / vip 30 天 / svip 90 天）+ 每 uid 配额 LRU + 孤儿对账 + MinIO lifecycle 兜底回收。管理台只做**查看与清理**，不提供产物内容下载。

| 方法 | 路径 | 角色 | 上游 app-sandbox（`/internal/admin/*`） | 说明 |
|---|---|---|---|---|
| GET | `/api/sandbox/storage/overview` | viewer+ | `GET /internal/admin/storage/overview` | 工作区 + 产物汇总（总量/配额/临期/驱逐） |
| GET | `/api/sandbox/storage/workspaces?limit=&sort=` | viewer+ | `GET /internal/admin/storage/workspaces` | 每 uid 工作区用量/最后访问/过期时间 |
| POST | `/api/sandbox/storage/workspaces/{uid}/purge` | admin | `POST /internal/admin/storage/workspaces/{uid}/purge` | 清空该 uid 工作区文件 |
| GET | `/api/sandbox/storage/artifacts?uid=&limit=` | viewer+ | `GET /internal/admin/storage/artifacts` | 产物统计/明细（元数据） |
| POST | `/api/sandbox/storage/artifacts/purge` | admin | `POST /internal/admin/storage/artifacts/purge` | 按条件（`uid` / `before`）清理产物 |

- **不可逆**：工作区 purge 与产物清理会删除对象与元数据，仅 admin 可执行；写操作双审计（`storage.*`）。
- **viewer 只读**：只能查看用量/临期/统计，不显示清理按钮（后端 403 兜底）。
- **保留策略说明**：页面展示与 [smart-sandbox.md](smart-sandbox.md) §2/§7 一致；策略在 app-sandbox 配置（`workspace.ttlSeconds`、`workspace.quota`、`artifacts.ttlByTier`、`artifacts.quotaByTier`、`artifacts.sweepIntervalSeconds`）。

**错误映射**：未配置 → 503 `{detail:"sandbox 管理未配置"}`；上游 4xx → 原状态 + detail；上游 5xx/不可达/非法 JSON → 502 `{detail:"sandbox 服务不可用"}`。写操作成功后写 app-admin 审计（`sandbox.execution.cancel` / `sandbox.lease.release` / `sandbox.console.exec`，依赖/存储写动作见上两节），审计失败则整次操作返回 500。

**配置**（两边同时设置才启用；半配置自动清空并告警）：

```bash
# app-sandbox 侧：/internal/admin/* 的共享令牌
SANDBOX__ADMIN__TOKEN=$(openssl rand -hex 32)
# app-admin-api 侧：同一令牌 + 控制层地址
APPADMIN__SANDBOX_ADMIN__BASE_URL=http://app-sandbox:8017
APPADMIN__SANDBOX_ADMIN__TOKEN=<与 SANDBOX__ADMIN__TOKEN 相同>
```

**页面（frontend-admin `/sandbox`）**：概览（租约/执行状态、24h 失败、运行时配置摘要）；执行（过滤 + 分页表格 + 详情 Drawer：stdout/stderr 截断预览、产物元数据、审计时间线 + admin 取消执行）；租约（过滤 + admin 强制回收）；**运维终端**（admin：可连接沙箱列表 + 深色终端面板，Enter 执行 / ↑↓ 历史 / Ctrl+L 清屏 / 快捷命令 / 复制下载 transcript，展示 exit/timeout/duration）；配额（uid/日期 → 档位与 4 个 kind 用量/限额）；审计（uid/action/时间过滤，含 `sandbox.console.exec`）。

**安全**：执行详情不展示代码正文与完整 stdout/stderr（仅控制层 `previewBytes` 截断预览）；运维终端只返回命令捕获输出（每条流 64 KiB 上限，非历史内容归档）；产物只给元数据（name/size/sha256/type），不展示 objectKey、不提供下载；`/config` 不返回任何密钥；写操作双审计（app-admin 操作审计 + app-sandbox `sandbox_audit`，actor=admin，request_id 贯通）。

## 测试

```bash
cd app-go/app-admin && go test ./...   # 纯 httptest/内存（含 sqlite），无需真实 MySQL
cd frontend-admin && pnpm build        # tsc --noEmit + vite build
```

测试面为**单一黑盒包 `tests/`**（`package tests`，项目惯例对齐 app-cloud / app-kg；`internal/**` 下不再有 `_test.go`），全部只经导出的公开面验证：`config.Load/Validate`、`internal/infra/mysql` 句柄与迁移守护、`repo` 函数、`service` 构造器、`payops.Client`、`router.New(cfg, router.Deps)` + httptest，以及 `internal/integration/{cloud,sandbox}` 两个客户端的线上契约。测试用两个内存 SQLite（主库 admin_* / 支付库 pay_*）替代真实 MySQL。

- **路由 / 服务 / 配置 / DB 守护**：配置覆盖优先级与校验、迁移守护（只建四张自有表，禁建 `pay_*`，含 device_hash 就地升级）、登录/限流/会话、设备与 IP 绑定、可信代理、CORS/安全头、角色闸门、分页参数校验、审核 reason 必填与审计、内容预览审计与非分享范围 404 语义、企业账户生命周期（邀请创建/激活/登录、过期与已用 token、邀请轮换、停用/邀请/锁定登录拒绝、5 次失败锁定 15 分钟 + 解锁、邮箱唯一、PATCH 资料、不能删/停用/改自己角色、最后 active admin 保护、撤销全部会话、密码策略）、沙箱代理读写审计与上游错误映射、支付查询/过滤与 DTO（uid string / 金额分）、grant 语义三例（新建/活跃顺延/过期起算）+ 日额度熔断、退款复核代理与未配置 404、SKU 目录 CRUD（authz / 校验 / 唯一冲突 409 / 删除下架安全 / 最后在售 409 / 商品介绍字段创建-更新-清空-校验 / 非法 highlights JSON 防御式解析）。
- **客户端契约**（`tests/cloud_client_test.go`、`tests/sandbox_client_test.go`）：httptest 假上游锁定预览 URL 与 Bearer 头、管理面 `/internal/admin` 前缀与 `X-Admin-Token`、查询/请求体逐字透传、4xx `{detail}` 回显、5xx/传输/JSON 解码失败折叠为统一错误（sandbox 401/403 折为不可用，避免误踢登录）。
- **真实 MySQL 只读守护**（`tests/shares_query_live_test.go`）：仅在 `APPADMIN_TEST_DSN` 指向 dev/共享库时运行，否则 skip。

> 后端架构与红线见根 `AGENTS.md` §2.21（本地开发规范，不入 git）；原 `app-pay-admin` 设计文档（`plan/1.0.9-PayAdmin`）与 `docs/app-pay-admin.md` 已随服务退役删除。
