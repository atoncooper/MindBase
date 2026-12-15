# PostgreSQL + pgvector（向量库）部署

> 清单：[`deploy/k8s/20-data/postgres.yaml`](../../../deploy/k8s/20-data/postgres.yaml)。数据归属：`mind_base_ts`（唯一向量表 `cloud_drive_chunks`；app-ts 所有 RAG 检索/写入）。

## 1. 作用与依赖

PostgreSQL 17 + pgvector，app-ts 专用向量库；**服务端仅 hostssl**（`pg_hba.conf`），证书由 `postgres-tls` 提供；app-ts 通过 `/app/certs/dev-ca.crt`（来自 `postgres-tls`）校验服务端证书，SAN 含 `postgres`。向量数据是派生数据：换 embedding 模型/维度必须重建并全量重灌。

依赖：Secret `postgres-tls`、`mindbase-env.POSTGRES__PASSWORD`；ConfigMap `postgres-conf`（`postgresql.conf`、`pg_hba.conf`、`01-vector.sql`）；StorageClass；database1。

## 2. 清单与资源

- Service `postgres`：headless，5432。
- StatefulSet `postgres`：1 副本；`terminationGracePeriodSeconds: 60`。
- initContainer `tls-perms`（busybox:1.36）：把 `postgres-tls` 的 `server.crt`、`server.key`、`dev-ca.crt` 拷到 emptyDir `/tls`，设置 `999:999`、crt/dev-ca 0644、key 0600（PostgreSQL 要求私钥属主为 postgres/0600）。
- 容器 `postgres`：`pgvector/pgvector:pg17`；`postgres -c config_file=/etc/postgresql/postgresql.conf`；端口 5432；
  - `POSTGRES_USER=mindbase`、`POSTGRES_DB=mind_base_ts`、`PGDATA=/var/lib/postgresql/data/pgdata`；
  - `POSTGRES_PASSWORD` 来自 Secret `POSTGRES__PASSWORD`；
  - 挂载 `data`（PVC）、`postgres-conf`（conf/hba/init SQL）、`postgres-tls`（/certs）。
- 探针：startup `pg_isready`（5s×30，首次 initdb/CA/init SQL 150s 预算）、readiness、liveness。
- 资源：requests 250m/1Gi，limits 2 CPU/4Gi。
- 节点：node-split 固定 `database1`。

## 3. 部署步骤

```bash
# 前置：Secret postgres-tls；.env 含 POSTGRES__PASSWORD；ConfigMap postgres-conf
kubectl -n mind-base create configmap postgres-conf \
  --from-file=postgresql.conf=deploy/config/postgresql/postgresql.conf \
  --from-file=pg_hba.conf=deploy/config/postgresql/pg_hba.conf \
  --from-file=01-vector.sql=deploy/config/postgresql/init/01-vector.sql
kubectl apply -k deploy/k8s
kubectl -n mind-base rollout status statefulset/postgres --timeout=300s
```

## 4. 验证

```bash
kubectl -n mind-base get statefulset postgres pod -l app=postgres -o wide
kubectl -n mind-base logs statefulset/postgres --tail=80
kubectl -n mind-base exec statefulset/postgres -- sh -c 'PGPASSWORD="$POSTGRES_PASSWORD" psql -h 127.0.0.1 -U mindbase -d mind_base_ts -c "SELECT extname FROM pg_extension; SELECT count(*) FROM cloud_drive_chunks;"'
# app-ts 连接验证：看 /health 与日志中 postgres/vector 相关错误
kubectl -n mind-base logs deploy/app-ts --tail=80 | grep -i -E "postgres|vector|pg" || true
```

期望：`data-postgres-0` Bound；`vector` 扩展存在（`01-vector.sql` 在首次初始化创建）；`cloud_drive_chunks` 可查询；app-ts 启动日志无证书/连接错误。

## 5. 备份、恢复与改密

- **备份**：`kubectl -n mind-base exec statefulset/postgres -- sh -c 'PGPASSWORD="$POSTGRES_PASSWORD" pg_dump -U mindbase -d mind_base_ts --clean --if-exists' > backup-mind_base_ts.sql`（或 PVC/CSI 快照）。
- **恢复**：停 app-ts 写入 → `psql`/`pg_restore` 导入 → 启动 app-ts；或清空重建后由 app-ts 重新向量化（成本高、可能调用 AI 网关）。
- **改密**：先库内 `ALTER ROLE mindbase PASSWORD ...`，更新 `POSTGRES__PASSWORD` Secret → 重建 `mindbase-env` → 重启 PostgreSQL 与 app-ts；`POSTGRES_PASSWORD` 仅首次 initdb 生效。
- **证书轮换**：重新签发 `postgres-tls`（保持 SAN 含 `postgres`、由内部 `dev-ca.crt` 签发）→ 更新 Secret → 重启 `postgres` 与 `app-ts`（app-ts 挂载同一 Secret 的 dev CA）。

## 6. 升级与排障

- **升级**：优先小版本；主版本升级需 pg_upgrade/逻辑导出导入；pgvector 扩展需与新 PG 版本匹配；先备份。
- **initdb 失败/Pod 一直 Init**：看 `tls-perms` initContainer 日志与 `postgres` 日志；检查 `postgres-tls` 三个键、文件权限由 init 修正、PVC 是否空；`postgres.conf` 中 `ssl=on` 与 `/certs` 路径需与挂载一致。
- **app-ts 连接报证书错误**：检查 app-ts 的 `postgres-tls` 挂载路径 `/app/certs/dev-ca.crt`、`POSTGRES__TLS__SERVER_NAME=postgres`、Secret SAN 是否含 `postgres`、`app-ts` 是否重启读到 Secret 更新。
- **vector 表为空/检索无结果**：先看 app-ts/app-cloud 文档入库是否成功；更换 embedding 模型/维度必须重建；不要手改表维度。
- **磁盘**：20Gi 起；向量/嵌入模型变化会带来重建峰值，按数据量调整 PVC。
