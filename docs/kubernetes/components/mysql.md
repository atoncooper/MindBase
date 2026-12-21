# MySQL（主库）部署

> 清单：[`deploy/k8s/20-data/mysql.yaml`](../../../deploy/k8s/20-data/mysql.yaml)。数据归属：`mind_base`（用户、云盘、笔记/测验/白板元数据、分享、沙箱审计/包层等）。

## 1. 作用与依赖

主业务数据库（MySQL 8.4）。被 app-user、app-cloud、app-admin、app-content、app-sandbox 等使用；app-ts 不直连主库。首次启动由 `/docker-entrypoint-initdb.d/system.sql` 建表播种；之后由服务自身迁移/写入（app-cloud 的增量 ALTER 在启动时幂等执行）。

依赖：Secret `mindbase-env`（`MYSQL_ROOT_PASSWORD`、`MYSQL_PASSWORD`）；ConfigMap `mysql-init-sql`、`mysql-conf`；StorageClass；节点 `database1`。

## 2. 清单与资源

- Service `mysql`：headless（`clusterIP: None`），3306；StatefulSet 通过 `serviceName: mysql` 提供稳定 DNS。
- StatefulSet `mysql`：1 副本；`terminationGracePeriodSeconds: 60`；`revisionHistoryLimit: 3`。
- 容器 `mysql`：`mysql:8.4`，`imagePullPolicy: IfNotPresent`；端口 3306；
  - `MYSQL_DATABASE=mind_base`；
  - envFrom 仅 `mindbase-defaults`（`MYSQL_USER=mind_base`）；Secret 密钥显式 `secretKeyRef`：`MYSQL_ROOT_PASSWORD`、`MYSQL_PASSWORD`；
  - command：`/bin/sh /opt/mindbase/entrypoint-autosize.sh`，按 Pod cgroup 生成 `99-auto-sizing.cnf`。
- 存储：`volumeClaimTemplates.data`，10Gi，`ReadWriteOnce`（默认 SC；可取消注释指定 `storageClassName: local-path`）；运行期数据 `/var/lib/mysql`。
- 配置挂载：`mysql-conf` → `/etc/mysql/conf.d/00-base.cnf`、`/etc/mysql/conf.d/95-binlog.cnf`、`/opt/mindbase/entrypoint-autosize.sh`；`mysql-init-sql` → `/docker-entrypoint-initdb.d`（仅空数据目录首次执行）。
- 探针：startup `mysqladmin ping`（10s×18，首次初始化 180s 预算）、readiness（10s×12）、liveness（30s）。
- 资源：requests 250m/512Mi，limits 1 CPU/1Gi。
- 节点：`components/node-split` 固定到带 label `mindbase.io/database=true` 的数据节点（`bash deploy/k8s/bootstrap.sh` 或手工 `kubectl label node <db-node> mindbase.io/database=true --overwrite`）。

## 3. 部署步骤

```bash
# 1) 前置（在仓库根执行；完整命令见 ../02-secrets-and-configmaps.md）
kubectl apply -f deploy/k8s/00-namespace.yaml
kubectl -n mind-base create secret generic mindbase-env --from-env-file=.env.k8s
kubectl -n mind-base create configmap mysql-init-sql --from-file=system.sql=db/system.sql
kubectl -n mind-base create configmap mysql-conf \
  --from-file=00-base.cnf=deploy/config/mysql/conf.d/00-base.cnf \
  --from-file=95-binlog.cnf=deploy/config/mysql/conf.d/95-binlog.cnf \
  --from-file=entrypoint.sh=deploy/config/mysql/entrypoint-autosize.sh

# 2) 确认数据节点已打 mindbase.io/database=true 标签（见 04-operations.md §2；bootstrap.sh 会自动完成）
kubectl apply -k deploy/k8s
kubectl -n mind-base rollout status statefulset/mysql --timeout=300s
```

> 若单独 apply：`kubectl -n mind-base apply -f deploy/k8s/20-data/mysql.yaml`；但 base 清单会同时创建 namespace/默认 ConfigMap 与 patch，推荐 `kubectl apply -k deploy/k8s`。

## 4. 验证

```bash
kubectl -n mind-base get statefulset mysql pod -l app=mysql -o wide
kubectl -n mind-base logs statefulset/mysql --tail=80
kubectl -n mind-base exec statefulset/mysql -- sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -e "SHOW DATABASES; USE mind_base; SHOW TABLES;"'
kubectl -n mind-base get pvc data-mysql-0
```

期望：`data-mysql-0` Bound；`mind_base` 及业务表存在；`app-user/app-cloud/app-admin/app-content/app-sandbox` 日志无 DB 认证错误。

## 5. 备份、恢复与改密

- **备份**：`kubectl -n mind-base exec statefulset/mysql -- sh -c 'mysqldump -uroot -p"$MYSQL_ROOT_PASSWORD" --single-transaction --routines --triggers --databases mind_base' > backup-mind_base.sql`；定期且存集群外。
- **恢复**：停应用层写入 → `kubectl -n mind-base exec -i statefulset/mysql -- sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD"' < backup-mind_base.sql` → 启动应用层并验收。
- **改密**：先在库内 `ALTER USER`，再更新 `mindbase-env` 的 `MYSQL_PASSWORD`/`MYSQL_ROOT_PASSWORD`，重建 Secret 并滚动重启应用与 MySQL；仅改 Secret 不会改库内密码。
- **初始化 SQL**：`mysql-init-sql` 仅在空 PVC 首次启动生效；已初始化库需手工迁移或重建数据目录。
- **节点迁移**：local-path 绑定节点；按 [../04-operations.md](../04-operations.md) §2.2 备份后删 PVC 重建。

## 6. 升级与排障

- **升级**：备份；在 `kustomization.yaml` 固定目标 `mysql` 镜像 tag（或 digest）；先评估 8.4 小版本兼容；`kubectl apply -k deploy/k8s` 后由 StatefulSet 滚动更新（单副本会短暂中断）；恢复验证后再切换应用。
- **启动失败**：看 `describe pod`/events；常见为 `mysql-init-sql` 缺失、Secret 缺 `MYSQL_ROOT_PASSWORD`、PVC Pending（SC/节点）、`database1` hostname 不匹配。
- **认证失败**：检查 Secret 改密与库内是否一致；注意 `MYSQL_USER` 在 `mindbase-defaults` 为 `mind_base`，不得与 Secret/DSN 不一致。
- **存储告警**：10Gi 初始值偏小，生产按数据量扩容（StatefulSet volumeClaimTemplates 不可原地改；需备份后扩 PVC/重建，或使用支持扩容的 SC）。
