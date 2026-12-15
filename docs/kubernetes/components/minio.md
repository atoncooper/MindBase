# MinIO（对象存储）部署

> 清单：[`deploy/k8s/20-data/minio.yaml`](../../../deploy/k8s/20-data/minio.yaml)。数据归属：云盘对象（`drive-videos` 桶）、沙箱产物（`sandbox-artifacts` 桶）、技能 zip、头像等。

## 1. 作用与依赖

MinIO 单节点（自定义镜像 `atoncooper/mind-base-minio:latest`），K8s 内为 **ClusterIP 明文 9000**；通过 Redis 发布 `clouddrive` 事件（app-cloud 依赖事件触发后处理）。依赖 Secret `mindbase-env`（`MINIO_ACCESS_KEY`、`MINIO_SECRET_KEY`、`REDIS_PASSWORD`）、ConfigMap `mindbase-defaults`（`MINIO__ENDPOINT`、`MINIO__SECURE`、`MINIO__BUCKET`）、StorageClass、database1。

## 2. 清单与资源

- Service `minio`：headless，9000（控制台 9001 未在 Service 暴露；如需用 `kubectl port-forward pod/... 9001:9001`）。
- StatefulSet `minio`：1 副本；`terminationGracePeriodSeconds: 30`；容器 `minio` 镜像 `atoncooper/mind-base-minio:latest`，`imagePullPolicy: Always`；
  - `args: ["server", "/data", "--console-address", ":9001"]`；
  - envFrom 仅 `mindbase-defaults`；根账号/Redis 密码显式 `secretKeyRef`：`MINIO_ROOT_USER`←Secret `MINIO_ACCESS_KEY`、`MINIO_ROOT_PASSWORD`←Secret `MINIO_SECRET_KEY`、`MINIO_NOTIFY_REDIS_PASSWORD_clouddrive`←Secret `REDIS_PASSWORD`；
  - Redis 通知（`clouddrive`）：`MINIO_NOTIFY_REDIS_ENABLE_clouddrive=on`、format `access`、address `redis:6379`、password←Secret `REDIS_PASSWORD`、key `minio:events:clouddrive`、events `put,delete,completemultipartupload`；
  - `MINIO_API_ABORT_INCOMPLETE_MULTIPART_UPLOAD_DAYS=1`。
- 挂载：`data` PVC 20Gi RWO→`/data`。
- 探针：startup/readiness 10s 等 `/minio/health/live`，liveness 30s。
- 资源：requests 100m/256Mi，limits 500m/1Gi。
- 节点：node-split 固定 `database1`。

## 3. 部署步骤

```bash
kubectl apply -k deploy/k8s
kubectl -n mind-base rollout status statefulset/minio --timeout=300s
```

部署后由 app-cloud / app-ts / app-sandbox 按需创建/使用桶；首个应用启动时 MinIO 需可用（各组件 initContainer 已等待 `minio:9000`）。

## 4. 验证

```bash
kubectl -n mind-base get statefulset minio pod -l app=minio -o wide
kubectl -n mind-base logs statefulset/minio --tail=80
kubectl -n mind-base port-forward svc/minio 9000:9000 &
curl -fsS http://127.0.0.1:9000/minio/health/live
# 业务：app-cloud 上传文档/头像；app-ts 技能；app-sandbox 产物导出
kubectl -n mind-base logs deploy/app-cloud --tail=100 | grep -i -E "minio|bucket|s3" || true
```

期望：MinIO Ready；app-cloud 日志无 `AccessDenied`/TLS 错误；上传后 `drive-videos` 出现对象；sandbox 产物写入 `sandbox-artifacts`。

## 5. 配置要点（K8s 特有）

- `MINIO__SECURE=false`、`MINIO__ENDPOINT=http://minio:9000` 必须存在于 `mindbase-defaults`；服务读取的键为 `MINIO__*`（双下划线），而 `.env` 使用 `MINIO_ACCESS_KEY`/`MINIO_SECRET_KEY`（单下划线），组件清单已做 `secretKeyRef` 映射。
- app-cloud 读取共享 `MINIO__ENDPOINT`/`MINIO__SECURE`（内部 HTTP），并需要 `MINIO__EVENT_TOKEN`（Secret `MINIO_EVENT_TOKEN`）；app-sandbox 显式设置 `SANDBOX__MINIO__BUCKET=sandbox-artifacts`，避免误用 ConfigMap 的 `drive-videos` 桶；app-ts 使用 `drive-videos` 桶存技能 zip。
- app-cloud/前端通过 OpenResty 的 `/minio-proxy/*` 提供同源对象访问；app-cloud 的 `public_endpoint` 默认空 → 返回相对 `/minio-proxy`，由 nginx 回写 Host 到 `minio:9000`；更换外部域名/直连 MinIO 时再覆盖 `MINIO__PUBLIC_ENDPOINT`/`MINIO__PUBLIC_HOST`。
- MinIO 控制台（9001）未暴露；生产如需管理控制台，用 port-forward 或临时 Service，并限制来源。

## 6. 备份、恢复与升级

- **备份**：优先 PVC/云盘快照；或 `mc mirror` 到外部 S3 兼容存储（需 MinIO client/凭据）。对象与 MySQL/Mongo 元数据需配套备份（恢复顺序：对象存储先可用，再恢复业务库）。
- **恢复**：恢复 PVC/对象后启动 app-cloud 等；MinIO 事件通知以 Redis 为准，漏事件可由业务侧补偿任务处理后重新入队。
- **改根凭证**：MinIO 根账号口令与数据目录绑定关系需按 MinIO 官方方式变更，并同步 Secret `MINIO_ACCESS_KEY`/`MINIO_SECRET_KEY` → 重建 `mindbase-env` → 重启 MinIO、app-cloud、app-ts、app-sandbox；变更前备份/WORM 评估，最稳妥是维护窗口重建。
- **升级**：备份后固定 `minio` 镜像 tag/digest；单副本升级会短暂不可用；跨版本升级前确认镜像兼容。
- **容量**：20Gi 起；云盘对象/沙箱产物增长快，生产需扩容 PVC（同 PVC 限制）或迁分布式 MinIO。

## 7. 排障

- `AccessDenied`/`SignatureDoesNotMatch`：Secret 键映射或 MinIO 根凭证与客户端不一致；检查 app-cloud/app-ts/app-sandbox 环境变量（只确认存在，不打印值）。
- `x509`/`server gave HTTP response to HTTPS client`：`MINIO__ENDPOINT` 与 `MINIO__SECURE` 不匹配；确认 ConfigMap `MINIO__SECURE=false` 并重启服务。
- 上传成功但云盘状态不推进：MinIO→Redis 通知未启用/密码错误/app-cloud 消费异常；看 MinIO 日志与 app-cloud Redis 订阅/队列日志。
- 桶不存在/权限错误：确认桶由应用自动创建，或手工用 `mc mb` 创建（`drive-videos`、`sandbox-artifacts`）；root 账号对桶拥有全权。
