# app-sandbox（沙箱控制层）部署

> 清单：[`deploy/k8s/30-apps/app-sandbox.yaml`](../../../deploy/k8s/30-apps/app-sandbox.yaml)。实现：[app-go/app-sandbox/README.md](../../../app-go/app-sandbox/README.md)；运行时：[opensandbox.md](opensandbox.md)。

## 1. 作用与依赖

代码执行控制层（Go，:8017）：租约复用、会员档位配额、内存准入、审计、执行 SSE/轮询、workspace 文件、包层管理、产物存储。实际执行由 OpenSandbox lifecycle 与 sandbox Pods 提供；app-ts 经 APISIX `/internal/sandbox/*` 调用，app-admin 同命名空间直连 `/internal/admin/*`。

依赖：主 MySQL（`RDBMS__URL`，租约/配额/审计/包层元数据）；MinIO（`sandbox-artifacts` 桶）；OpenSandbox `opensandbox-server`（`opensandbox-system` namespace，80 端口）；Secret `opensandbox-api-key`（mind-base namespace，与运行时同值）；Secret `mindbase-env`（`APISIX_CONSUMER_KEY`、`APISIX_SANDBOX_KEY`（必需，映射为 `SANDBOX__AUTH__API_KEY`）、`SANDBOX_ADMIN_TOKEN`）；`opensandbox-api-key`。

## 2. 清单与资源

- Service `app-sandbox`：ClusterIP，8017；Deployment `app-sandbox`：**1 副本，strategy `Recreate`**（避免滚动期间两个 sweeper/幂等缓存并存）；PDB `maxUnavailable: 1`；`automountServiceAccountToken: false`；`terminationGracePeriodSeconds: 30`。
- 镜像 `atoncooper/mind-base-app-sandbox:latest`（`Always`）。
- initContainer：`wait-mysql`（mysql:3306）、`wait-opensandbox`（`opensandbox-server.opensandbox-system.svc.cluster.local:80`）。**不启用沙箱时不要单独部署本服务**，否则会一直 Init。
- envFrom 仅 `mindbase-defaults`；Secret 键显式 `secretKeyRef`：
  - `RDBMS__URL`、`APISIX_CONSUMER_KEY`（共享 M2M key：quota/会员查询 `/internal/pay/membership/*` 等）；
  - `SANDBOX__AUTH__API_KEY` ← Secret `APISIX_SANDBOX_KEY`（required；APISIX `internal_sandbox` consumer key + app-ts `SANDBOX__API_KEY` 的 `X-API-Key`，三处同值；缺键时 Pod `CreateContainerConfigError`，不回落共享 key）；
  - `SANDBOX__RUNTIME__OPENSANDBOX__LIFECYCLE_BASE_URL=http://opensandbox-server.opensandbox-system.svc.cluster.local:80`；
  - `SANDBOX__RUNTIME__OPENSANDBOX__EXECD_PORT=44772`；`SANDBOX__RUNTIME__OPENSANDBOX__POOL_REF=pool-python`；
  - `SANDBOX__RUNTIME__OPENSANDBOX__API_KEY`（Secret `opensandbox-api-key`，key `api-key`）；
  - `SANDBOX__ADMIN__TOKEN`（Secret `SANDBOX_ADMIN_TOKEN`，optional；空 = 管理面禁用）；
  - `MINIO__ACCESS_KEY`/`MINIO__SECRET_KEY`（Secret `MINIO_ACCESS_KEY`/`MINIO_SECRET_KEY` 映射）；`SANDBOX__MINIO__BUCKET=sandbox-artifacts`；
  - `SANDBOX__LOG__OUTPUT=both`；
  - 其余：MinIO endpoint/secure（`mindbase-defaults`：`http://minio:9000` + `MINIO__SECURE=false`）、运行时类型/镜像/包层/pip guard 默认值来自镜像内 `default.yaml`（默认 `runtime.type=opensandbox`）。
- 挂载：`logs` emptyDir→`/app/logs`；`tmp` emptyDir→`/tmp`。
- 探针：startup `GET /health`（5s×24）、readiness `GET /ready`（10s×3）、liveness `GET /health`（30s）。
- 资源：requests 100m/128Mi，limits 1 CPU/1Gi。
- 安全：pod `securityContext` 设 `runAsNonRoot: true` 与 `fsGroup: 65532`（使 emptyDir `/app/logs` 对非 root 进程可写）；容器 `allowPrivilegeEscalation: false`、`readOnlyRootFilesystem: true`、`seccompProfile: RuntimeDefault`、drop ALL（需要 `/tmp`、`/app/logs` 可写卷）。

## 3. 部署步骤

```bash
# 1) 先完成 OpenSandbox 安装（见 opensandbox.md），确认 opensandbox-server Ready 且 mind-base 命名空间已有 opensandbox-api-key Secret
kubectl -n opensandbox-system get deploy opensandbox-server
kubectl -n mind-base get secret opensandbox-api-key
# 2) mindbase-env 含 APISIX_CONSUMER_KEY、APISIX_SANDBOX_KEY、SANDBOX_ADMIN_TOKEN、RDBMS__URL、MINIO_*；app-ts 的 SANDBOX__ENABLED=true
kubectl apply -k deploy/k8s
kubectl -n mind-base rollout status deploy/app-sandbox --timeout=240s
```

## 4. 验证

```bash
kubectl -n mind-base get deploy,pod -l app=app-sandbox -o wide
kubectl -n mind-base logs deploy/app-sandbox --tail=120
kubectl -n mind-base port-forward svc/app-sandbox 8017:8017 &
curl -fsS http://127.0.0.1:8017/health && curl -fsS http://127.0.0.1:8017/ready
# 端到端 smoke（需要 APISIX_SANDBOX_KEY；smoke Job 的 API_KEY 已映射 Secret 的 APISIX_SANDBOX_KEY，
# 旧 APISIX_CONSUMER_KEY 会 401；真实创建/执行/回收）
kubectl -n mind-base delete job sandbox-smoke --ignore-not-found
kubectl -n mind-base apply -f deploy/k8s/40-sandbox/manifests/smoke-test-job.yaml
kubectl -n mind-base wait --for=condition=Complete job/sandbox-smoke --timeout=180s
kubectl -n mind-base logs job/sandbox-smoke
```

期望：`/ready` 200；smoke Job 成功且日志含 `sandbox smoke OK`（`exitCode=0`、stdout 含 `42`）。

## 5. 配置要点

- **运行时开关**：OpenSandbox 未安装时，保持 `app-ts` 的 `SANDBOX__ENABLED=false` 并注释 `app-sandbox.yaml`；不要只删 app-sandbox 而保留 app-ts 指向它。
- **包层/资源/镜像**：`app-go/app-sandbox/default.yaml` 默认 `runtime.type=opensandbox`、镜像 `mindbase-sandbox-python:3.12-hardened`、包层 `sandbox-packages`、pip index 阿里云、pip guard 开启、`artifacts.store=minio`；覆盖时在组件清单 `env:` 中加 `SANDBOX__...`（如 `SANDBOX__PACKAGES__ENABLED=false`；不再自动读取 `.env` 中的非映射键）。K8s 清单默认按 `poolRef=pool-python` 从热池分配，不走直建镜像。
- **MinIO**：`SANDBOX__MINIO__BUCKET=sandbox-artifacts` 与 app-cloud 的 `drive-videos` 分开；endpoint/secure 来自 ConfigMap；凭据显式映射。
- **配额**：app-sandbox 调 app-pay 查会员档位（`SANDBOX__QUOTA__APP_PAY__BASE_URL` 默认 `http://apisix:9080/internal/pay`，`APISIX_CONSUMER_KEY` 鉴权）；app-pay 不可达 fail-open free。
- **入站鉴权与密钥分权**：经 APISIX `/internal/sandbox/v1/*` 的调用由 consumer `internal_sandbox` 的 `APISIX_SANDBOX_KEY` 鉴权；app-sandbox 自身再校验 `SANDBOX__AUTH__API_KEY`（同值）。app-ts 清单映射 `SANDBOX__API_KEY`、app-sandbox 映射 `SANDBOX__AUTH__API_KEY`，均来自 Secret `APISIX_SANDBOX_KEY`。若 `APISIX_SANDBOX_KEY` 与 `APISIX_CONSUMER_KEY` 重复，APISIX 后定义 consumer 覆盖会导致部分路由 403（见 [../05-troubleshooting.md](../05-troubleshooting.md)）。
- **TLS**：app-sandbox 自身只监听 HTTP（8017），TLS 终止在 APISIX；APISIX→app-sandbox 上游为 HTTP，不需要证书。APISIX→app-content/app-pay 的 HTTPS 仅加密、不校验证书（详见 [../05-troubleshooting.md](../05-troubleshooting.md)）。
- **管理面**：`SANDBOX_ADMIN_TOKEN` 为空时 `/internal/admin/*` 禁用（app-admin 沙箱页 503）；与 app-admin 的 `APPADMIN__SANDBOX_ADMIN__TOKEN` 同值。

## 6. 扩缩容、升级与排障

- **不要直接扩副本**：进程内幂等缓存/sweeper 假设单 leader；清单 `Recreate`。需要多副本前实现 leader election/幂等落库（见 app-sandbox README）。
- **升级/回滚**：先装/升级 OpenSandbox 兼容版本（execd/pool 镜像与 server 一致），再更新 app-sandbox 镜像；固定 digest；升级前备份 MySQL 审计/包层元数据与 MinIO；PDB 允许 maxUnavailable 1。
- **一直 Init**：`opensandbox-server` 未就绪/Service 名错；检查 `kubectl -n opensandbox-system get svc opensandbox-server`；或 MySQL 未就绪。
- **ready 失败/502**：lifecycle API key 不一致（两个 namespace 的 `opensandbox-api-key`）、OpenSandbox Pool 空/节点资源不足、gateway/NetworkPolicy 阻断；看 app-sandbox 与 opensandbox-system 日志。
- **401/403**：APISIX `APISIX_SANDBOX_KEY`、app-ts `SANDBOX__API_KEY`、app-sandbox `SANDBOX__AUTH__API_KEY` 三处不一致，或 `APISIX_SANDBOX_KEY` 与共享 key 重复（consumer 被覆盖）；确认 Secret 三键存在且互不相同（[../05-troubleshooting.md](../05-troubleshooting.md) §4 只比对哈希）。
- **MinIO 产物失败**：MinIO 凭据/endpoint/secure、桶存在性；看日志中 MinIO 错误。
- **run_code 不实际执行**：app-ts `SANDBOX__ENABLED` 是否为 true；APISIX `/internal/sandbox` 路由；app-sandbox health；OpenSandbox。
