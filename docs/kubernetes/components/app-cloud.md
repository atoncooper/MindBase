# app-cloud（云盘/配额/分享/流水线）部署

> 清单：[`deploy/k8s/30-apps/app-cloud.yaml`](../../../deploy/k8s/30-apps/app-cloud.yaml)。实现：[app-go/app-cloud/README.md](../../../app-go/app-cloud/README.md)。

## 1. 作用与依赖

云盘权威服务：上传/分片/配额/回收站/分享与审核状态、workspaces、文档解析状态机与后台流水线、HLS 视频处理、分享预览签名。依赖主 MySQL（元数据/配额/分享）、Mongo（文档内容/摘要）、Redis（缓存/队列/限流/租约）、MinIO（对象存储 + 事件）、app-ts（`/internal/rag/*` 解析后的切块/向量化/检索）、app-pay（会员配额，经 APISIX key-auth）。

## 2. 清单与资源

- Service `app-cloud`：ClusterIP，8007；Deployment `app-cloud`：**2 副本**，`terminationGracePeriodSeconds: 30`，`topologySpreadConstraints`；PDB `minAvailable: 1`；HPA `minReplicas: 2` / `maxReplicas: 6` / CPU 60%（需 metrics-server）。
- initContainer `wait-deps`（busybox）：等 `mysql:3306`、`minio:9000`、`redis:6379`。
- 容器 `app-cloud`：镜像 `atoncooper/mind-base-app-cloud:latest`（`Always`）；端口 8007；
  - envFrom 仅 `mindbase-defaults`；Secret 键全部显式 `secretKeyRef`：
  - 显式 env：
    - `MYSQL_PASSWORD`（secretKeyRef）→ `APPCLOUD__RDBMS__URL=mysql+aiomysql://mind_base:$(MYSQL_PASSWORD)@mysql:3306/mind_base`；
    - `APPCLOUD__APP_TS__BASE_URL=http://app-ts:8000`、`APPCLOUD__QUOTA__MEMBERSHIP_BASE_URL=http://apisix:9080/internal/pay`（K8s 内网 HTTP）；
    - `APPCLOUD__INTERNAL__API_KEY`（Secret `APISIX_CONSUMER_KEY`，optional）；
    - `APPCLOUD__ATTEST__SECRET`（Secret `APP_CLOUD_ATTEST_SECRET`）、`APPCLOUD__ADMIN_REVIEW__TOKEN`（Secret `APP_CLOUD_ADMIN_REVIEW_TOKEN`）、`MINIO__EVENT_TOKEN`（Secret `MINIO_EVENT_TOKEN`）；
    - `MINIO__ACCESS_KEY`/`MINIO__SECRET_KEY`（Secret `MINIO_ACCESS_KEY`/`MINIO_SECRET_KEY` 映射）；
    - `SECURITY__API_KEY_ENCRYPTION_KEY_FILE=/run/secrets/api_key_encryption_key`；
    - `APPCLOUD__LOG__OUTPUT=both`。
  - 其余显式 Secret 映射：`REDIS__URL`、`MONGO__URI`、`APISIX_CONSUMER_KEY`、`AI_GATEWAY__API_KEY`（可选）、`MINIO__ACCESS_KEY/SECRET_KEY`（见上），以及可选 `AI_GATEWAY__BASE_URL`、`MINIO__PUBLIC_ENDPOINT`/`MINIO__PUBLIC_HOST`；未设置 `AI_GATEWAY__BASE_URL` 时从 `mindbase-defaults` 读取本机 Higress 默认值。
- 挂载：`logs` emptyDir→`/app/logs`；`enc-key` Secret→`/run/secrets`（只读）。
- 安全上下文：Pod 级 `runAsNonRoot: true`、`runAsUser/runAsGroup: 10001`、`fsGroup: 10001`、`fsGroupChangePolicy: OnRootMismatch`、`automountServiceAccountToken: false`；容器 `allowPrivilegeEscalation: false`、`capabilities.drop: ["ALL"]`（与镜像 `USER 10001:10001` 对齐）。
- 日志：`/app/logs` 为 emptyDir，`APPCLOUD__LOG__OUTPUT=both` 同时写 stdout 与文件；fsGroup 10001 让 kubelet 把 emptyDir 属组改为 10001 并补组写权限，避免非 root 写文件日志 EACCES。emptyDir 随 Pod 重建丢失，生产请接外部日志采集/持久化（见 [../04-operations.md](../04-operations.md) §7）。
- 探针：startup/readiness/liveness `GET /health`（8007；5s×12 / 10s / 30s）。
- 资源：requests 50m/128Mi，limits 500m/512Mi。

## 3. 部署步骤

```bash
# 前置：mindbase-env（含 MYSQL_PASSWORD、REDIS__URL、MONGO__URI、MINIO_*、
# APISIX_CONSUMER_KEY、APP_CLOUD_ATTEST_SECRET、APP_CLOUD_ADMIN_REVIEW_TOKEN、
# MINIO_EVENT_TOKEN）、api-key-encryption-key Secret、mysql-conf 等
kubectl apply -k deploy/k8s
kubectl -n mind-base rollout status deploy/app-cloud --timeout=240s
kubectl -n mind-base get hpa app-cloud
```

## 4. 验证

```bash
kubectl -n mind-base get deploy,pod -l app=app-cloud -o wide
kubectl -n mind-base logs deploy/app-cloud --tail=120
kubectl -n mind-base port-forward svc/app-cloud 8007:8007 &
curl -fsS http://127.0.0.1:8007/health
# 业务：上传文档→向量化 done→检索/摘要；MinIO 对象与 Redis 事件
```

期望：2 副本 Ready；HPA 显示 CPU 指标（无 metrics-server 时保持 2 副本）；日志无 MinIO TLS/凭据错误、无 app-ts 502/TLS 错误、无 MySQL 认证错误；上传后状态推进。

## 5. 配置与密钥要点

- **MinIO**：`MINIO__ENDPOINT=http://minio:9000` + `MINIO__SECURE=false` 来自 `mindbase-defaults`（app-cloud 已支持共享 env 覆盖）；`MINIO__ACCESS_KEY`/`MINIO__SECRET_KEY` 显式映射；桶默认 `drive-videos`；`MINIO__EVENT_TOKEN` 与 MinIO webhook 一致。
- **app-ts**：`APPCLOUD__APP_TS__BASE_URL=http://app-ts:8000`；`APPCLOUD__INTERNAL__API_KEY` 使用共享 APISIX key；解析/向量化走 app-ts `/internal/rag/*`。
- **会员**：`APPCLOUD__QUOTA__MEMBERSHIP_BASE_URL=http://apisix:9080/internal/pay` + `APISIX_CONSUMER_KEY`；默认镜像内为 Compose HTTPS 地址，K8s 必须保留 HTTP 覆盖。
- **签名/审核**：`APP_CLOUD_ATTEST_SECRET`（下载/预览签名）与 `APP_CLOUD_ADMIN_REVIEW_TOKEN`（app-admin 受控预览）必须与 app-admin 配置一致；缺失时对应能力失败/禁用。
- **加密主密钥**：与 app-user 共用 `api-key-encryption-key`；丢失将无法解密已存提取码/敏感设置。
- **HLS**：Redis 使用 `REDIS__URL`；OpenResty HLS 使用 6379/DB1 回退 db0；MinIO 事件通知使用 Redis 6379。

## 6. 扩缩容、升级与排障

- **HPA**：安装 metrics-server 后自动在 2–6 间扩；扩副本前核对 MySQL 最大连接（`副本数 × 10 < max_connections × 60%`）；PDB 保证节点维护至少 1 个。
- **多实例安全**：后台 job 有租约锁（Redis/PG/MySQL），outbox 抢占、配额原子预留、共享 attest secret；`APP_CLOUD_ATTEST_SECRET` 必须所有副本一致（同一 Secret）。
- **升级/回滚**：固定镜像 tag/digest；升级前备份 MySQL/Mongo/MinIO；Flyway 不适用于 app-cloud（主库迁移由服务幂等执行），回滚注意 schema 向后兼容；`cloud_vector_tasks` 等 outbox 在升级后继续消费。
- **上传卡住/不推进**：看 app-cloud 日志中解析任务、app-ts `/internal/rag/*`、MinIO 事件、Redis 队列；确认 app-cloud→app-ts HTTP 可达、`APPCLOUD__INTERNAL__API_KEY` 与 app-ts `INTERNAL__API_KEY` 一致。
- **MinIO 错误**：确认 `MINIO__ENDPOINT`/`MINIO__SECURE` 同时生效（默认 ConfigMap 已设），Secret 映射存在，`MINIO__EVENT_TOKEN` 与 MinIO 通知配置一致；必要时看 `kubectl logs statefulset/minio`。
- **会员额度总是 free**：app-cloud→APISIX 8080 不可达、`APISIX_CONSUMER_KEY` 错误或 app-pay 未 Ready；fail-closed 回落 free。
- **HLS 403/转码失败**：Redis 密码/URL、MinIO、ffmpeg 镜像、OpenResty HLS Redis 配置；看 `cloud_hls` 日志与 HLS 队列。
