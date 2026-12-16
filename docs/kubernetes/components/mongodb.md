# MongoDB 部署

> 清单：[`deploy/k8s/20-data/mongo.yaml`](../../../deploy/k8s/20-data/mongo.yaml)。数据归属：笔记正文/修订（`note_documents`/`note_revisions`）、白板、测验题目、代码执行相关文档等。

## 1. 作用与依赖

MongoDB 7，供 app-ts、app-user、app-cloud、app-content 使用。依赖 Secret `mindbase-env`（`MONGO_PASSWORD`、`MONGO__URI`）、ConfigMap `mongo-conf`、StorageClass、database1。

## 2. 清单与资源

- Service `mongo`：headless，27017；StatefulSet `mongo`：1 副本；`terminationGracePeriodSeconds: 60`。
- 容器 `mongo`：`mongo:7`；command entrypoint autosize；envFrom 仅 `mindbase-defaults`；
  - `MONGO_TLS=0`（K8s 内网明文）；`MONGO_TMPL=/opt/mindbase/mongod.tmpl.conf`；
  - `MONGO_INITDB_ROOT_USERNAME` 来自 `mindbase-defaults.MONGO_USER`（`admin`）；
  - `MONGO_INITDB_ROOT_PASSWORD` 来自 Secret `MONGO_PASSWORD`。
- 挂载：`data` PVC 10Gi RWO→`/data/db`；`mongo-conf`（`mongod.tmpl.conf`、`entrypoint.sh`）。
- 探针：startup/readiness/liveness 用 `mongosh --eval "db.adminCommand('ping')"`；startup 10s×12。
- 资源：requests 100m/256Mi，limits 500m/1Gi。
- 节点：node-split 固定 `database1`。

## 3. 部署步骤

```bash
kubectl -n mind-base create configmap mongo-conf \
  --from-file=mongod.tmpl.conf=deploy/config/mongodb/mongod.tmpl.conf \
  --from-file=entrypoint.sh=deploy/config/mongodb/entrypoint-autosize.sh
kubectl apply -k deploy/k8s
kubectl -n mind-base rollout status statefulset/mongo --timeout=300s
```

## 4. 验证

```bash
kubectl -n mind-base get statefulset mongo pod -l app=mongo -o wide
kubectl -n mind-base exec statefulset/mongo -- sh -c 'mongosh --quiet --username "$MONGO_INITDB_ROOT_USERNAME" --password "$MONGO_INITDB_ROOT_PASSWORD" --authenticationDatabase admin --eval "db.adminCommand({ping:1})"'
# 业务读：app-user/app-cloud/app-content 日志不应出现 AuthenticationFailed
```

## 5. 注意点与运维

- **认证只在空数据目录初始化**：`MONGO_INITDB_ROOT_*` 仅在首次启动生效；已有数据的 PVC 改 Secret 密码不会改库内用户。
- **用户名必须与 `MONGO__URI` 一致**：`mindbase-defaults.MONGO_USER=admin`；`.env` 的 `MONGO__URI` 必须使用 `admin` 作为用户名，否则即使 Pod 正常，业务连接也会 AuthenticationFailed。
- **备份**：`kubectl -n mind-base exec statefulset/mongo -- sh -c 'mongodump --username "$MONGO_INITDB_ROOT_USERNAME" --password "$MONGO_INITDB_ROOT_PASSWORD" --authenticationDatabase admin --archive' > backup-mongo.archive`（或 PVC 快照）。
- **恢复**：停相关应用 → `mongorestore --username ... --password ... --authenticationDatabase admin --archive < backup-mongo.archive` → 启动并验收。
- **升级**：备份后固定镜像 tag；MongoDB 主版本升级需按官方升级路径（不可跨大版本直接降级）；单副本升级会中断。
- **容量**：10Gi 起；笔记正文/修订与 quiz 文档增长快时扩容（同 PVC 限制）。

## 6. 排障

- 启动失败：检查 `mongo-conf` 缺失、PVC Pending、Secret `MONGO_PASSWORD` 为空、`MONGO_USER` 被覆盖。
- 业务 AuthenticationFailed：核对 `MONGO__URI` 用户/密码/`authSource=admin` 与 Secret；已有数据时需在 mongo 内改密。
- 应用连接超时：确认 `MONGO__URI` 中主机为 `mongo`、端口 27017（K8s Service 名与 compose 一致）；NetworkPolicy（如启用）放行。
