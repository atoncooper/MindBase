# app-ts（AI 域服务）部署

> 清单：[`deploy/k8s/30-apps/app-ts.yaml`](../../../deploy/k8s/30-apps/app-ts.yaml)。实现：[app-ts/README.md](../../../app-ts/README.md)。

## 1. 作用与依赖

AI 域唯一实现：聊天/agent、云盘文档 RAG（切块/embedding/检索/rerank）、出题 AI、技能、学术/科研 REST。依赖：Mongo（会话/文档）、Redis（配额/限流/队列）、MinIO（技能/图片）、PostgreSQL（向量库，仅 TLS）、app-user（认证/设置 MCP）、app-cloud（云盘/内部 RAG 回调）、APISIX（app-pay/app-quiz/app-sandbox）、app-content-mcp、AI 网关（Higress 或外部）。

## 2. 清单与资源

- Service `app-ts`：ClusterIP，8000；Deployment `app-ts`：1 副本；镜像 `atoncooper/mind-base-app-ts:latest`（`Always`）；端口 8000。
- initContainer `wait-deps`（busybox）：等 `mongo:27017`、`redis:6379`、`minio:9000`、`postgres:5432`、`app-user:8006`。
- envFrom 仅 `mindbase-defaults`；
- 显式 env（K8s 内网 HTTP / 拓扑覆盖）：
  - `APP_CLOUD__BASE_URL=http://app-cloud:8007`；`APP_AUTH__BASE_URL=http://app-user:8006`；`APP_USER_SETTINGS__BASE_URL=http://app-user:8006`；
  - `APP_PAY__BASE_URL=http://apisix:9080/internal/pay`；`APP_QUIZ__BASE_URL=http://apisix:9080/internal/quiz`；
  - `SANDBOX__ENABLED=true`、`SANDBOX__BASE_URL=http://apisix:9080/internal/sandbox`（不启用沙箱时改 `false`）；`SANDBOX__API_KEY` 直接 `secretKeyRef` 到 Secret 的 `APISIX_SANDBOX_KEY`（与 APISIX consumer `internal_sandbox`、app-sandbox `SANDBOX__AUTH__API_KEY` 同值）；
  - `LOG__FILE_ENABLED=false`（stdout-only；app-ts loader 读取 `log.fileEnabled` → `LOG__FILE_ENABLED`，旧 `LOG__FILEENABLED` 键名无效）；
  - `CONTENT_MCP__API_KEY` 直接 `secretKeyRef` 到 Secret 的 `CONTENT_MCP_SERVICE_KEY`（与上游 `APISIX_MCP_KEY` 分离）；`CONTENT_MCP__URL=http://app-content-mcp:8019/mcp`；
  - `APISIX_CONSUMER_KEY`（Secret，必需）仍用于 app-ts 调 APISIX `/internal/pay/*`（会员查询）、`/internal/quiz/*` 与 app-user 内部面；
  - Secret 显式映射：`POSTGRES__PASSWORD`、`REDIS__URL`、`MONGO__URI`、`MINIO__ACCESS_KEY/SECRET_KEY`、`APISIX_CONSUMER_KEY`、`CONTENT_MCP_SERVICE_KEY`、`APISIX_SANDBOX_KEY`，以及可选 `AI_GATEWAY__API_KEY`、`AI_GATEWAY__BASE_URL`（与 app-cloud 共用）、`LANGSMITH_API_KEY`、`SKILL_STORE_API_KEY`。未设置 `AI_GATEWAY__BASE_URL` 时走 `mindbase-defaults` 的 `http://higress:8080/v1`。
- 挂载：`logs` emptyDir → `/app/logs`；`pg-ca`（Secret `postgres-tls` 的 `dev-ca.crt`）→ `/app/certs/dev-ca.crt`（PostgreSQL 单向 TLS 校验）。
- 探针：startup/readiness/liveness `GET /health`（8000；5s×12 / 10s / 30s）。
- 资源：requests 50m/128Mi，limits 500m/1Gi。

## 3. 部署步骤

```bash
# 前置：Secret mindbase-env（含 POSTGRES__PASSWORD、REDIS__URL、MONGO__URI、MINIO_*、
# APISIX_CONSUMER_KEY、APISIX_MCP_KEY、CONTENT_MCP_SERVICE_KEY、APISIX_SANDBOX_KEY、AI_GATEWAY__API_KEY 等）、
# postgres-tls、ConfigMap 默认值、PostgreSQL 已 Ready
kubectl apply -k deploy/k8s
kubectl -n mind-base rollout status deploy/app-ts --timeout=180s
```

- 若使用外部 AI 网关：在 `mindbase-env` 设置 `AI_GATEWAY__BASE_URL=<外部网关>/v1`（app-ts 与 app-cloud 均已映射为 optional Secret 键）或修改 `mindbase-defaults` 的同名值，再重启 app-ts/app-cloud；确保 `AI_GATEWAY__API_KEY` 与该网关 consumer 一致。
- 不启用沙箱：`SANDBOX__ENABLED=false`（并注释 `app-sandbox.yaml`）；沙箱启用时 app-ts 通过 APISIX `/internal/sandbox` 到 app-sandbox。

## 4. 验证

```bash
kubectl -n mind-base get deploy,pod -l app=app-ts -o wide
kubectl -n mind-base logs deploy/app-ts --tail=120
kubectl -n mind-base port-forward svc/app-ts 8000:8000 &
curl -fsS http://127.0.0.1:8000/health
# 功能验收：登录后聊天/上传文档向量化/出题/技能；看日志 [BOOT]/[INFRA]/[TRACING]
```

期望：Pod Ready；`/health` 200；日志无 postgres 证书/TLS 错误、无 mongo/redis 连接失败；AI 调用成功（无网关 401/连接拒绝）；`cloud tools registered`。

## 5. 配置与密钥

- `MINIO__ENDPOINT` 来自 `mindbase-defaults`（`http://minio:9000`），`MINIO__SECURE=false` 覆盖镜像默认 HTTPS；`MINIO__BUCKET=drive-videos`。
- `POSTGRES__PASSWORD` 来自 Secret；`POSTGRES__TLS__ROOT_CERT` 默认 `/app/certs/dev-ca.crt` 由 Secret 挂载；`POSTGRES__TLS__SERVER_NAME=postgres`；不要在没有 CA/SAN 的情况下关闭 `ssl`。
- `AI_GATEWAY__API_KEY`、`LANGSMITH_API_KEY`、`SKILL_STORE_API_KEY` 已通过显式 `secretKeyRef` 注入；新增可选集成密钥时需在组件清单补对应 `secretKeyRef`（K8s 不再整包注入 Secret）。
- **分域 M2M key**：`CONTENT_MCP_SERVICE_KEY`（app-ts → app-content-mcp 服务模式 `CONTENT_MCP__API_KEY`，与 app-content-mcp `SERVICE_API_KEY` 同值，独立于上游 `APISIX_MCP_KEY`）；`APISIX_SANDBOX_KEY`（app-ts → APISIX `internal_sandbox` / app-sandbox `SANDBOX__AUTH__API_KEY`）与 `APISIX_MCP_KEY` 必须与 `APISIX_CONSUMER_KEY` 互不相同，否则 APISIX 重复 key 覆盖会导致 MCP 或会员查询 403；`render-config.sh` 会打印 WARNING（不打印 key 值），排障见 [../05-troubleshooting.md](../05-troubleshooting.md)。
- 普通配置（模型、配额、超时、提示词）在 `app-ts/config/default.yaml`，随镜像发布；改动需重建镜像。

## 6. 扩缩容、升级与排障

- **扩缩容**：可多副本；注意 Redis/PG/Mongo 连接池与 AI 网关限流；无本地持久状态（日志 emptyDir）；后台任务租约基于 DB/Redis；先小步扩并观察。
- **升级**：固定镜像 tag/digest；`kubectl apply -k` 滚动；升级前备份 PG/Mongo；换模型/embedding 需按 [../04-operations.md](../04-operations.md) 评估向量重建。
- **Init 卡住**：等待 `app-user`/`postgres` 等未 Ready；先查数据层与 app-user；`postgres` 证书/初始化慢时看其日志。
- **AI 失败**：确认 `AI_GATEWAY__BASE_URL`（Secret/`mindbase-defaults` 生效值，外部/集群内）可达、`AI_GATEWAY__API_KEY` 与网关 consumer 一致；Higress 未启用但仍指 `http://higress:8080/v1` 是默认陷阱，按 [higress.md](higress.md) 配置。
- **向量/PG 错误**：看日志证书/SAN 错误；确认 `postgres-tls` 更新后 app-ts 重启；`POSTGRES__PASSWORD` 与 PostgreSQL 一致。
- **MCP 调用失败**：`CONTENT_MCP__URL` 与 `CONTENT_MCP__API_KEY` 必须对应 app-content-mcp 的 `SERVICE_API_KEY`（两边均来自 Secret 的 `CONTENT_MCP_SERVICE_KEY`）；app-content-mcp 再经 APISIX `/internal/{board,note,quiz}/*`（上游 `CONTENTMCP__UPSTREAM__API_KEY` 来自 `APISIX_MCP_KEY`，consumer `internal_mcp`）访问 app-content；同时排查三 consumer key 是否重复。
- **沙箱调用失败**：`SANDBOX__ENABLED`、`SANDBOX__BASE_URL`、app-ts `SANDBOX__API_KEY` 与 app-sandbox `SANDBOX__AUTH__API_KEY`/APISIX `APISIX_SANDBOX_KEY` 同值、APISIX `internal_sandbox` 路由、app-sandbox/logs、OpenSandbox。
