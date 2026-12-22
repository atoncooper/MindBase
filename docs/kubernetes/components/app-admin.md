# app-admin（统一管理后台 API）部署

> 清单：[`deploy/k8s/30-apps/app-admin.yaml`](../../../deploy/k8s/30-apps/app-admin.yaml)。实现：[app-go/app-admin/README.md](../../../app-go/app-admin/README.md)；UI：[frontend-admin/README.md](../../../frontend-admin/README.md)。

## 1. 作用与依赖

统一管理后台 API（8016）：分享审核、受控内容预览（经 app-cloud 内部接口）、用户只读、沙箱管理代理（直连 app-sandbox）、支付运营（第二连接 app_pay：查询/补偿开通/退款复核经 APISIX pay-ops）。依赖主 MySQL、`app_pay` MySQL、app-cloud、app-sandbox、APISIX。**管理台 UI 不在 K8s 清单内**。

## 2. 清单与资源

- Service `app-admin`：ClusterIP，8016；Deployment `app-admin`：1 副本；镜像 `atoncooper/mind-base-app-admin:latest`（`Always`）。
- initContainer：`wait-mysql`（mysql:3306）、`wait-app-cloud`（app-cloud:8007，等待其幂等 ALTER 分享审核列）。
- envFrom 仅 `mindbase-defaults`；全部 Secret 键经显式 `secretKeyRef` 注入：
  - `MYSQL_PASSWORD`（Secret）→ `APPADMIN__RDBMS__URL=mysql+aiomysql://mind_base:$(MYSQL_PASSWORD)@mysql:3306/mind_base`；
  - `PAY_MYSQL_PASSWORD`（Secret）→ `APPADMIN__PAY_RDBMS__URL=mysql+aiomysql://app_pay:$(PAY_MYSQL_PASSWORD)@app-pay-mysql:3306/app_pay`（`PAY_ADMIN_RDBMS_URL` 在 K8s 清单中不生效，显式 env 优先）；
  - `APPADMIN__SEED__PASSWORD`（Secret `APPADMIN__SEED__PASSWORD`，**必填、非 optional**）：`default.yaml` 不再带默认口令；Secret 缺该键则 Pod 在启动前失败，值为空/仅空白/等于已知弱口令 `app-admin`（去首尾空白、大小写不敏感）则 `config.Validate` 报错并退出（fail-closed）；
  - `APPADMIN__SANDBOX_ADMIN__BASE_URL=http://app-sandbox:8017` + `APPADMIN__SANDBOX_ADMIN__TOKEN`（Secret `SANDBOX_ADMIN_TOKEN`，optional）；
  - `APPADMIN__PAY__OPS__BASE_URL=http://apisix:9080` + `APPADMIN__PAY__OPS__KEY`（Secret `PAY_OPS_KEY`，optional）；
  - `APPADMIN__CLOUD_REVIEW__BASE_URL=http://app-cloud:8007` + `APPADMIN__CLOUD_REVIEW__TOKEN`（Secret `APP_CLOUD_ADMIN_REVIEW_TOKEN`，optional）；
  - `APPADMIN__MCP__VERIFY_KEY`（Secret `MCP_KEY_VERIFY_KEY`，optional）：app-content-mcp 校验动态 Key 摘要/授权；空则 `/internal/mcp-keys/verify` 返回 503（动态 Key 校验禁用，旧静态 key 仍可用）；
  - `APPADMIN__MCP__ISSUE_KEY`（Secret `MCP_KEY_ISSUE_KEY`，optional）：独立的内部编程签发凭据，用于 `/internal/mcp-keys/issue`（与 VERIFY_KEY 不同）；空则签发接口返回 503（校验不受影响）；
  - `APPADMIN__MCP__USER_MANAGE_KEY`（Secret `MCP_KEY_USER_MANAGE_KEY`，optional）：个人 MCP API Key 管理内部接口 `/internal/mcp-keys/user/:uid/*` 的 `X-Internal-Key`（app-user 的 `/settings/mcp/api-keys` 代理调用；与 app-user `APPSETTINGS__USER_MCP_KEYS__ADMIN_KEY` 同值，必须与 VERIFY/ISSUE 均不同）；空则个人 Key 管理接口返回 503（不影响 verify/issue/管理台）；
  - `APPADMIN__LOG__OUTPUT=both`。
- 权限加固：Pod 级 `securityContext` 为 `runAsNonRoot: true`、`runAsUser/runAsGroup: 65532`、`fsGroup: 65532`、`fsGroupChangePolicy: OnRootMismatch`，并设 `automountServiceAccountToken: false`；容器级 `allowPrivilegeEscalation: false` + `capabilities.drop: ["ALL"]`。镜像为 distroless `nonroot`（Dockerfile `USER nonroot:nonroot`，UID/GID 65532），无需 root。
- 挂载：`logs` emptyDir→`/app/logs`，是清单中唯一的可写挂载。K8s emptyDir 不会继承镜像内目录属主，`fsGroup: 65532` 才能让 65532 写入 `app-admin.log` 与资金审计 `/app/logs/pay-audit.jsonl`（SHA-256 哈希链，365 天）；缺 fsGroup 时这两类落盘会失败。emptyDir 随 Pod 重建/删除丢失，生产需采集或改持久卷。
- 可信代理：`security.trusted_proxies` 默认空（`default.yaml` 为 `[]`），即永不信任 `X-Forwarded-For/Proto/Host`，客户端地址/HTTPS 状态直接取 TCP peer。仅当 app-admin 前确有可信反向代理（如 UI 的 Nginx）时才显式配置其精确 IP/CIDR；不要配置整个集群 Pod 网段，否则任意 Pod 都能伪造来源 IP 与会话绑定依据。
- 探针：startup/readiness/liveness `GET /health`（8016；5s×12 / 10s / 30s）。
- 资源：requests 50m/64Mi，limits 250m/256Mi。

## 3. 部署步骤

```bash
# 前置：mindbase-env 必须含 MYSQL_PASSWORD、PAY_MYSQL_PASSWORD 与必填的
# APPADMIN__SEED__PASSWORD（随机强口令；不能为空或 app-admin），以及可选的
# PAY_OPS_KEY、SANDBOX_ADMIN_TOKEN、APP_CLOUD_ADMIN_REVIEW_TOKEN；启用管理台动态 MCP Key 时
# 还需 MCP_KEY_VERIFY_KEY（与 app-content-mcp 的 CONTENTMCP__KEYSERVICE__API_KEY 一致）；
# 如需内部编程签发，再加 MCP_KEY_ISSUE_KEY（与 VERIFY_KEY 不同）；app-cloud、app-sandbox 已部署
# 如需用户个人 MCP API Key（/mcp/keys），再加 MCP_KEY_USER_MANAGE_KEY（与 app-user 同值；与 VERIFY/ISSUE 不同）
kubectl apply -k deploy/k8s
kubectl -n mind-base rollout status deploy/app-admin --timeout=180s
```

> `APPADMIN__SEED__PASSWORD` 在 Deployment 中不是 optional：Secret 缺键时 Pod 会卡在 `CreateContainerConfigError`；键存在但为空/仅空白/弱口令时进程启动即退出（`config validation failed`）。

## 4. 管理台 UI 与登录

K8s 只部署 API（8016），UI 不在清单内：

```bash
# 方式 A：本地跑 frontend-admin 并代理到 port-forward（最简）
kubectl -n mind-base port-forward svc/app-admin 8016:8016 &
cd frontend-admin && pnpm install && pnpm dev   # 按前端配置把 /api 代理到 127.0.0.1:8016
# 方式 B：自行构建静态站点并用 Nginx/Ingress 托管，/api 反代到 app-admin:8016
```

- 初始账户：用户名 `admin`（固定在 default.yaml），密码必须由 `.env`/Secret 的 `APPADMIN__SEED__PASSWORD` 显式提供；没有任何内置默认口令（`admin/app-admin` 不可用），首次登录强制改密。
- 修改 `APPADMIN__SEED__PASSWORD` Secret 不会重置已存在账户；重置请通过管理台或数据库操作。
- 管理台 API 默认仅集群内；生产若经入口暴露，必须加 TLS、访问控制与审计，不要裸露到公网。

## 5. 验证

```bash
kubectl -n mind-base get deploy,pod -l app=app-admin -o wide
# 确认 Secret 必填键存在（不打印值）；缺失时 Pod 会 CreateContainerConfigError
kubectl -n mind-base get secret mindbase-env -o jsonpath='{.data.APPADMIN__SEED__PASSWORD}' >/dev/null && echo seed-key-present
kubectl -n mind-base logs deploy/app-admin --tail=120
kubectl -n mind-base port-forward svc/app-admin 8016:8016 &
curl -fsS http://127.0.0.1:8016/health
# 登录 admin；检查分享审核、沙箱页、支付运营页；退款复核是否显示取决于 PAY_OPS_KEY
```

期望：Ready；`/health` 200；日志无 MySQL/app-cloud 等待超时、无 `config validation failed`；登录成功；受控预览可用（需 `APP_CLOUD_ADMIN_REVIEW_TOKEN` 与 app-cloud 一致）；沙箱管理可用（`SANDBOX_ADMIN_TOKEN` 一致）；支付页 DB 可用（`PAY_MYSQL_PASSWORD` 正确）；`/app/logs/pay-audit.jsonl` 在首次资金操作后可写（非权限错误）。

个人 MCP API Key（启用时）：确认 `mindbase-env` 含 `MCP_KEY_USER_MANAGE_KEY` 且 app-user/app-admin 同值；通过入口登录用户端 `/mcp/keys` 能列出/创建个人 Key；管理台「MCP Key」页可见该 Key（`callerType=external`、`callerName=personal`、绑定用户=uid、创建人=`user:<uid>`；API view 含 `ownerUid`）；对应审计 `mcp_key_create` 的 `admin_name=user:<uid>`。

## 6. 配置、升级与排障

- **Pod `CreateContainerConfigError` / 一直不 Ready**：`mindbase-env` 缺 `APPADMIN__SEED__PASSWORD` 键（清单已去掉 `optional: true`）。补进 Secret 后重建 Pod/滚动重启。
- **启动即退出，日志 `config validation failed ... seed.password`**：`APPADMIN__SEED__PASSWORD` 为空、仅空白或等于弱口令 `app-admin`（大小写不敏感）。改为随机强口令后重启；`seed` 只在账户缺失时插入，已有账户改密走管理台。
- **日志/审计写不进去（`permission denied`）**：Pod 以 UID 65532 运行，`/app/logs` 依赖 `fsGroup: 65532`；若改过 securityContext 或挂载了非 emptyDir 卷（PVC 属主不是 65532），资金审计 JSONL 与 lumberjack 日志会失败。检查 `kubectl -n mind-base describe pod -l app=app-admin` 的卷属主/权限。
- **登录限流或会话 IP 绑定异常（所有请求像同一个 IP）**：`APPADMIN__SECURITY__TRUSTED_PROXIES` 默认为空，不采信 `X-Forwarded-*`；在可信反代后部署时按精确 CIDR 设置（不要用过宽的 Pod 网段），否则来源 IP 一律是代理地址或可被任意 Pod 伪造。
- **预览 503/404**：`APPADMIN__CLOUD_REVIEW__TOKEN` 与 app-cloud `APPCLOUD__ADMIN_REVIEW__TOKEN` 必须同值非空；base URL 为 HTTP `http://app-cloud:8007`；否则 preview 禁用（其余后台不受影响）。
- **沙箱页 503**：`SANDBOX_ADMIN_TOKEN` 为空或与 app-sandbox 不一致；app-sandbox 不可达；检查 base URL。
- **退款复核不显示/503**：`PAY_OPS_KEY` 为空（页面组隐藏）或 APISIX pay-ops 路由/key 不一致；app-pay 不可达。
- **支付页 503**：`APPADMIN__PAY_RDBMS__URL` 派生失败（`PAY_MYSQL_PASSWORD` 缺/错）或 `app-pay-mysql` 未就绪；app-admin 其余功能仍可用。
- **升级/回滚**：固定镜像 tag；备份主库/app_pay；资金审计 JSONL 在 emptyDir，升级/重启前先采集；账户/审计 schema 变更需兼容。
- **动态 MCP Key 校验/签发 503/401**：verify 看 `MCP_KEY_VERIFY_KEY`（与 app-content-mcp 的 `CONTENTMCP__KEYSERVICE__API_KEY` 一致），issue 看 `MCP_KEY_ISSUE_KEY`（与签发调用方一致，且必须不同于 VERIFY_KEY）；对应 key 为空 → 503，不一致 → 401；`security.ip_allowlist` 非空时需包含 app-content-mcp 与内部签发调用方的 Pod/节点网段，否则请求被 403。详见 [MCP API Key 管理](../../mcp-api-keys.md)。
- **个人 MCP Key 管理接口 503/401/404**：检查 `APPADMIN__MCP__USER_MANAGE_KEY` 是否由 Secret `MCP_KEY_USER_MANAGE_KEY` 注入、与 app-user `APPSETTINGS__USER_MCP_KEYS__ADMIN_KEY` 是否同值（空 → 503 `MCP personal key management not configured`；不一致/缺失/拿 verify/issue 凭据调 → 401；app-user 会把内部 401 映射成用户面 503）；`security.ip_allowlist` 非空时需包含 app-user Pod/容器网段；404 表示 keyId 不存在、属于他人或 `owner_uid` 为空（管理台/内部签发 Key）。个人 Key 的权威数据在 `mcp_api_keys`（`owner_uid` 列；`mysql.Migrate` 增量 AutoMigrate 补列）。详见 [MCP API Key 管理](../../mcp-api-keys.md)。
- **扩缩容**：低频管理面单副本即可；多副本需注意后台 seed 幂等与本地审计文件（emptyDir 各副本独立）；如需审计完整性，改持久卷或外部日志。
