# Redis 部署

> 清单：[`deploy/k8s/20-data/redis.yaml`](../../../deploy/k8s/20-data/redis.yaml)。用途：缓存（db0 业务缓存/队列；HLS token 历史 db1）、限流、任务队列、MinIO 事件通知、会话/幂等辅助。

## 1. 作用与依赖

Redis 7（`redis:7-alpine`），K8s 内为**单端口明文 6379**，配置来自 `deploy/config/redis/redis.plain.conf`。被 app-ts、app-user、app-cloud、app-content、app-sandbox 使用；MinIO 事件通知与 OpenResty HLS token 也连接 Redis。

**与 Compose 的差异**：Compose 使用 `deploy/config/redis/redis.conf`（TLS 6379 + 明文 6380）；K8s 使用 `redis.plain.conf`（明文 6379）。因此：

- K8s 的 `mindbase-env.REDIS__URL` 必须是 `redis://:<REDIS_PASSWORD>@redis:6379/0`（或等价明文 URL），不能沿用 `init-env.sh` 为 Compose 生成的 `rediss://...`；
- OpenResty HLS 在 K8s 清单中 `HLS_REDIS_PORT=6379`（原 Compose 为 6380）；
- MinIO 事件通知固定 `redis:6379`。

依赖：Secret `mindbase-env`（`REDIS_PASSWORD`、`REDIS__URL`）；ConfigMap `redis-conf`；StorageClass；database1。

## 2. 清单与资源

- Service `redis`：headless，6379；StatefulSet `redis`：1 副本；`terminationGracePeriodSeconds: 30`。
- 容器 `redis`：`redis:7-alpine`；command entrypoint autosize；
  - `REDIS_CONF=/usr/local/etc/redis/redis.conf`；`REDIS_PASSWORD` 来自 Secret；
  - 挂载 `data` PVC 5Gi→`/data`；`redis-conf`（`redis.conf`、`entrypoint.sh`）。
- 配置：`port 6379`、`appendonly yes`、`save 900 1 / 300 10 / 60 10000`；entrypoint 按 cgroup 内存设置 `maxmemory`/策略。
- 探针：startup/readiness/liveness 用 `redis-cli -a "$REDIS_PASSWORD" ping | grep PONG`（startup 5s×6，readiness 10s，liveness 30s）。
- 资源：requests 50m/128Mi，limits 250m/512Mi。
- 节点：node-split 固定 `database1`。

## 3. 部署步骤

```bash
kubectl -n mind-base create configmap redis-conf \
  --from-file=redis.conf=deploy/config/redis/redis.plain.conf \
  --from-file=entrypoint.sh=deploy/config/redis/entrypoint-autosize.sh
# 确认 .env.k8s（或 .env）中 REDIS__URL 为 redis://...@redis:6379/0 后再创建 mindbase-env
kubectl apply -k deploy/k8s
kubectl -n mind-base rollout status statefulset/redis --timeout=180s
```

## 4. 验证

```bash
kubectl -n mind-base get statefulset redis pod -l app=redis -o wide
kubectl -n mind-base exec statefulset/redis -- sh -c 'redis-cli -a "$REDIS_PASSWORD" ping'
kubectl -n mind-base exec statefulset/redis -- sh -c 'redis-cli -a "$REDIS_PASSWORD" CONFIG GET maxmemory; redis-cli -a "$REDIS_PASSWORD" INFO persistence | head'
# 应用日志排查：REDIS__URL/认证/TLS 错误
```

## 5. 运维与注意事项

- **持久化**：AOF + RDB 快照落 `/data`（PVC 5Gi）；缓存/队列丢失可从业务重建，但正在进行的任务/幂等/HLS token/限流窗口会受影响；支付幂等不依赖 Redis 作为唯一真相（需结合 DB 审计/状态机）。
- **备份**：可选；若需保留队列/限流/幂等窗口，停写或做 PVC 快照/BGREWRITEAOF；恢复后应用会重建缓存。
- **重置缓存**：维护窗口清空 DB（`FLUSHDB`/删 PVC 重建）；不会影响 MySQL/Mongo 等权威数据，但会清空队列与缓存。
- **改密**：先 Redis `CONFIG SET requirepass`/重启配置，再更新 `REDIS_PASSWORD`（及 `REDIS__URL`）Secret，重建 `mindbase-env`，滚动重启所有用 Redis 的服务、MinIO、OpenResty；注意同步 MinIO 通知密码与 OpenResty `HLS_REDIS_PASSWORD`。
- **扩容/HA**：单副本无 Sentinel/Cluster；生产高可用迁移托管 Redis 或部署 Operator/Sentinel，并更新 `REDIS__URL`；队列/限流需评估多实例一致性。
- **K8s HLS**：OpenResty 使用 6379/DB1，未命中回退 db0（`hls_token.lua`）；app-cloud 把 token 写入 `REDIS__URL` 指向的库；确保两侧连同一 Redis 实例与密码。

## 6. 排障

- `rediss://` 连接失败/`tls: first record does not look like a TLS handshake`：K8s 为明文，改用 `redis://`（见上）。
- `NOAUTH`/`WRONGPASS`：`REDIS_PASSWORD` 与 `REDIS__URL` 中密码不一致；改密后未重建 Secret/未重启 Pod。
- `OOM command not allowed`：`maxmemory` 按 Pod 内存由 entrypoint 计算；调大 resources.limits 或清理缓存/队列。
- HLS 403：见 [../05-troubleshooting.md](../05-troubleshooting.md)。
