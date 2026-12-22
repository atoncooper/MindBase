# app-user（用户/认证/设置）部署

> 清单：[`deploy/k8s/30-apps/app-user.yaml`](../../../deploy/k8s/30-apps/app-user.yaml)。实现：[app-go/app-user/README.md](../../../app-go/app-user/README.md)。

## 1. 作用与依赖

用户域服务：认证/注册/登录/会话、APISIX forward-auth 校验、用户偏好/头像/MCP/API Key 设置与 Coding Plan、**个人 MCP API Key 设置代理**（`/settings/mcp/api-keys` → app-admin 按用户内部接口），以及**内置 MCP OAuth 2.1 授权服务器（AS）**（`/oauth/*`、根 `/.well-known/oauth-*`；资源服务器是 app-content-mcp，客户端包括前端 `/oauth/authorize` 同意页）。单进程**单监听 8006**：auth 与 settings 两组路由在同一端口按路径分发（没有独立的设置端口）。依赖主 MySQL、Redis（会话/token/限流）、MinIO（仅 app-cloud 代管头像）、app-cloud（头像/默认目录）、app-pay（会员档位校验）；个人 MCP Key 管理另依赖 app-admin 内部接口（`APPSETTINGS__USER_MCP_KEYS__ADMIN_BASE_URL`，K8s 为 `http://app-admin:8016`）。

## 2. 清单与资源

- Service `app-user`：ClusterIP，仅 8006（auth/forward-auth + settings 路由）；Deployment `app-user`：1 副本；镜像 `atoncooper/mind-base-app-user:latest`（`Always`）。
- initContainer `wait-deps`（busybox）：等 `mysql:3306`、`redis:6379`、`minio:9000`。
- envFrom 仅 `mindbase-defaults`；Secret 键均显式 `secretKeyRef`：
- 显式 env：
  - `MYSQL_PASSWORD`（secretKeyRef）→ 派生 `APPAUTH__RDBMS__URL`/`APPSETTINGS__RDBMS__URL`（`mind_base`）；
  - `APPAUTH__APP_PAY__BASE_URL=http://apisix:9080`、`APPSETTINGS__APP_CLOUD__BASE_URL=http://app-cloud:8007`（K8s 内网 HTTP；覆盖镜像默认 HTTPS）；
  - `SECURITY__API_KEY_ENCRYPTION_KEY_FILE=/run/secrets/api_key_encryption_key`；
  - `APPAUTH__LOG__OUTPUT=both`、`APPSETTINGS__LOG__OUTPUT=both`；
  - `APISIX_CONSUMER_KEY`（Secret）与 `APPAUTH__INTERNAL__API_KEY=$(APISIX_CONSUMER_KEY)`；
  - Secret 显式映射：`REDIS__URL`、`MONGO__URI`、`EMAIL__API_KEY`、`EMAIL__FROM_EMAIL`、`EMAIL__FRONTEND_URL`、`GOOGLE__CLIENT_ID`/`GOOGLE__CLIENT_SECRET`/`GOOGLE__ENABLED`/`GOOGLE__REDIRECT_URI`、`AI_GATEWAY__API_KEY`（以上可选键均为 optional）。
  - **个人 MCP API Key 代理**：`APPSETTINGS__USER_MCP_KEYS__ADMIN_BASE_URL=http://app-admin:8016`（K8s 内网 HTTP；deploy/docker 为 `http://app-admin-api:8016`；Compose 根栈为 HTTPS `https://app-admin-api:8016`）；`APPSETTINGS__USER_MCP_KEYS__ADMIN_KEY` 映射 Secret `MCP_KEY_USER_MANAGE_KEY`（optional，与 app-admin `APPADMIN__MCP__USER_MANAGE_KEY` 同值）。缺失/为空 = 个人 Key 功能禁用（`/settings/mcp/api-keys` 返回 503），不影响其余功能；app-admin 内部 401 会被本服务映射为 503。该代理与 OAuth AS 是两条独立链路。
  - **MCP OAuth 2.1 AS**：`APPAUTH__MCP_OAUTH__RESOURCE_SERVER_CLIENT_SECRET` 映射 Secret `MCP_OAUTH_RESOURCE_SERVER_SECRET`（optional；须与 app-content-mcp `CONTENTMCP__OAUTH__CLIENT_SECRET` 同值，≥16 字符；为空 = 不注册内省客户端、启动告警，OAuth 实际不可用但既有 API Key 正常）。**清单已可选映射公开 origin**：`MCP_OAUTH_ISSUER`→`APPAUTH__MCP_OAUTH__ISSUER`、`MCP_OAUTH_API_BASE_URL`→`APPAUTH__MCP_OAUTH__API_BASE_URL`、`MCP_OAUTH_AUTHORIZATION_PAGE_URL`→`APPAUTH__MCP_OAUTH__AUTHORIZATION_PAGE_URL`、`MCP_OAUTH_RESOURCE_URL`→`APPAUTH__MCP_OAUTH__RESOURCE`（均 `optional: true` 的 `secretKeyRef` 到 `mindbase-env`，来源 `.env` / `.env.k8s`）。缺失/为空时不注入 → 默认值全是 `https://localhost` 系；**对外域名部署须在 `.env`/`.env.k8s` 同时设置完整 5 项**（另含 app-content-mcp 用的 `MCP_OAUTH_RESOURCE_METADATA_URL` 与 `MCP_OAUTH_RESOURCE_SERVER_SECRET`）并重建 `mindbase-env` 与 app-user / app-content-mcp Pod，统一到正式 origin（否则 metadata/同意页/token `aud` 指向 localhost）；用 `APPAUTH__MCP_OAUTH__ISSUER` 只覆盖 issuer 且未设置同意页 env 时，同意页默认派生为 `<issuer>/oauth/authorize`，但 API base/resource 不会派生，须分别设置。预注册客户端可用 `APPAUTH__MCP_OAUTH__CLIENTS_JSON`（JSON 数组，整体覆盖 YAML）。
- 挂载：`logs` emptyDir→`/app/logs`；`enc-key`（Secret `api-key-encryption-key`）→`/run/secrets`（只读）。
- 安全上下文：Pod 级 `runAsNonRoot: true`、`runAsUser/runAsGroup: 65532`、`fsGroup: 65532`、`fsGroupChangePolicy: OnRootMismatch`、`automountServiceAccountToken: false`；容器 `allowPrivilegeEscalation: false`、`capabilities.drop: ["ALL"]`（与 distroless nonroot 镜像一致）。
- 日志：`/app/logs` 为 emptyDir，`APPAUTH__LOG__OUTPUT=both` 让单进程 logger 同时写 stdout 与文件（清单同时保留 `APPSETTINGS__LOG__OUTPUT=both` 以保持 env 兼容）；fsGroup 65532 让 kubelet 把 emptyDir 属组改为 65532 并补组写权限，避免非 root 写文件日志 EACCES。emptyDir 随 Pod 重建丢失，生产请接外部日志采集/持久化（见 [../04-operations.md](../04-operations.md) §7）。
- 探针：startup/readiness/liveness `GET /health`（8006；5s×12 / 10s / 30s）；唯一监听口 8006 上 auth 与 settings 同进程提供。
- 资源：requests 100m/192Mi，limits 1 CPU/1Gi。

## 3. 部署步骤

```bash
# 前置：mindbase-env（含 MYSQL_PASSWORD/REDIS__URL/MONGO__URI/APISIX_CONSUMER_KEY，
# 登录所需 EMAIL__API_KEY / GOOGLE__*）、api-key-encryption-key Secret
# 可选 OAuth：MCP_OAUTH_RESOURCE_SERVER_SECRET + 完整 5 项 MCP_OAUTH_* 公开 URL（对外域名；写入 .env/.env.k8s 后重建 mindbase-env）
# 可选个人 MCP Key：MCP_KEY_USER_MANAGE_KEY（与 app-admin 同值；写入 .env/.env.k8s 后重建 mindbase-env 并重启 app-admin/app-user）
kubectl apply -k deploy/k8s
kubectl -n mind-base rollout status deploy/app-user --timeout=180s
```

## 4. 登录配置（邮箱 / Google）

- **邮箱验证码/注册**：在 `mindbase-env` 配置 `EMAIL__API_KEY`（Resend）→ 重建 Secret 并重启 app-user。发件人/回调默认在 `app-go/app-user/default.yaml` 的 `auth.email.from_email`（默认 `onboarding@resend.dev` 仅测试）；生产需改该 YAML 并重建镜像，或在 `mindbase-env` 中显式添加 `EMAIL__FROM_EMAIL=<已验证域名>` 后重启（env 直接覆盖，K8s 可用 Secret 作为临时/部署覆盖）。**同时设置 `EMAIL__FRONTEND_URL=https://<域名>`**（清单已映射为 optional Secret 键），否则邮件里的验证/重置链接可能指向镜像默认 `http://localhost:3000`。
- **Google OAuth**：在 `mindbase-env` 填 `GOOGLE__CLIENT_ID`、`GOOGLE__CLIENT_SECRET`；启用开关与回调地址：改 `app-go/app-user/default.yaml` 的 `auth.google.enabled: true` / `auth.google.redirect_uri: https://<域名>/oauth/google/callback` 并重建镜像；或不重建镜像，在 `mindbase-env` 中加 `GOOGLE__ENABLED=true`、`GOOGLE__REDIRECT_URI=https://<域名>/oauth/google/callback`（直接 env 覆盖）后重启。回调地址必须与 Google Console 配置完全一致。
- **主密钥**：`api-key-encryption-key` 用于 API Key/敏感设置加密；与 app-cloud 共用。必须与 `SECURITY__API_KEY_ENCRYPTION_KEY_FILE` 指向的挂载一致；不要删除/随意轮换。

## 5. 验证

```bash
kubectl -n mind-base get deploy,pod -l app=app-user -o wide
kubectl -n mind-base logs deploy/app-user --tail=120
kubectl -n mind-base port-forward svc/app-user 8006:8006 &
curl -fsS http://127.0.0.1:8006/health
# 通过入口：注册/登录（邮箱或 Google）；刷新后会话保持；设置页读取偏好
# OAuth AS（经公开入口；issuer 须为正式 origin）
curl -fsS https://<origin>/.well-known/oauth-authorization-server
curl -fsS https://<origin>/.well-known/openid-configuration
# 用测试客户端走 /oauth/authorize 同意页 → code → /mindbase/api/v1/oauth/token → 带 Bearer 调 /mcp
# 验证 /internal 面不可经公开入口访问（/mindbase/api/v1/internal/* 在边缘 404）
# 个人 MCP API Key（启用时）：登录后打开 /mcp/keys，创建 Key（明文只显示一次）并用它调 /mcp；
#   关闭 MCP_KEY_USER_MANAGE_KEY 时该页应显示 503「功能未启用」
```

## 6. 运维与排障

- **改配**：Secret 更新后重启 app-user；改镜像内 YAML 需重建镜像。`APPAUTH__APP_PAY__BASE_URL`/`APPSETTINGS__APP_CLOUD__BASE_URL` 不要删（否则回落到 HTTPS 默认值，在 K8s HTTP 拓扑下失败）。
- **认证/会员校验失败**：检查 `APISIX_CONSUMER_KEY` 与 APISIX 一致、app-pay 可达；`APPAUTH__APP_PAY__KEY` 默认回落 `APISIX_CONSUMER_KEY`；看日志。
- **头像/默认目录失败**：app-cloud 必须 Ready 且 `APPSETTINGS__APP_CLOUD__BASE_URL=http://app-cloud:8007`；`APPSETTINGS__APP_CLOUD__API_KEY` 回落 `APISIX_CONSUMER_KEY`。
- **个人 MCP API Key（`/mcp/keys`）503/404/401**：① 503「功能未启用」= `APPSETTINGS__USER_MCP_KEYS__ADMIN_KEY` 或 `ADMIN_BASE_URL` 为空（Secret `MCP_KEY_USER_MANAGE_KEY` 未映射/为空）；② 503「认证失败，请检查服务端配置」= app-user 与 app-admin 的 `MCP_KEY_USER_MANAGE_KEY` 不一致/一侧为空（app-admin `APPADMIN__MCP__USER_MANAGE_KEY`）；③ 503「暂时不可用」= app-user 不可达 app-admin 或超时/协议不符（K8s 必须 `http://app-admin:8016`；deploy/docker `http://app-admin-api:8016`；Compose 根栈 `https://app-admin-api:8016`），看 `[MCP_USER_KEYS]` 日志；app-admin 若配 `security.ip_allowlist` 需包含 app-user Pod 网段；④ 404 = keyId 不存在/非本人（用户面只认 `owner_uid=当前 uid`，管理台给同 uid 签发的 Key 不可见）；⑤ 401 = forward-auth 未注入有效 `X-Uid`（会话问题）；app-admin 内部 401 不会透传为 401。详见 [05-troubleshooting.md](../05-troubleshooting.md) 与 [mcp-api-keys.md](../../../docs/mcp-api-keys.md)。
- **加密/设置读取失败**：检查 `api-key-encryption-key` Secret 挂载与 key 权限；主密钥更换需重加密，不能只换 Secret。
- **扩缩容**：多副本时 `APPAUTH__WORKER_ID` 必须互异（默认 2；K8s 单副本可忽略；扩副本请为每个副本设置不同 worker id，避免 snowflake uid 冲突）；无状态认证/设置 API 可水平扩，注意 DB/Redis 连接。
- **OAuth 2.1 AS**：`/oauth/register`、`/oauth/token`、`/oauth/introspect`、`/oauth/revoke`、`GET/POST /oauth/authorize`（JSON API，需要 MindBase 会话 Bearer）由本服务提供；metadata 在根 domain。同意页 `/oauth/authorize` 是 frontend 页面。内省用资源服务器客户端（`can_introspect=true`）且只能查看 token 的非秘密元数据。常见问题：metadata 仍是 `https://localhost` → K8s 在 `.env`/`.env.k8s` 同时设置完整 5 项 `MCP_OAUTH_*` 并重建 `mindbase-env`/Pod（其它部署补 `APPAUTH__MCP_OAUTH__*` / compose 环境）；app-content-mcp 内省 401 → `MCP_OAUTH_RESOURCE_SERVER_SECRET` 两端不一致或为空；启动日志出现 `[MCP_OAUTH] resource-server client secret missing` → Secret 缺键/为空；`APPAUTH__MCP_OAUTH__CLIENTS_JSON` 非法或客户端配置不合法 → 启动失败（看日志 `init mcp oauth provider`）；OAuth 关闭时 metadata 404、其它端点 503。表 `oauth_clients/oauth_codes/oauth_tokens` 为 CREATE-only（`oauth_clients` 仅 DCR 公开客户端，预注册客户端不入库）；OAuth AS 当前无独立审计表，仅 AccessLog/metrics；DCR 匿名开放仅靠网关限流（可设 `APPAUTH__MCP_OAUTH__DCR_ENABLED=false`）。完整说明见 [mcp-oauth.md](../../architecture/mcp-oauth.md) 与 [app-go/app-user/README.md](../../../app-go/app-user/README.md)。
- **升级/回滚**：固定镜像 tag；先备份 MySQL；变更登录/主密钥相关配置前备份 Secret；回滚注意数据库 schema 兼容（app-user 启动迁移）。
