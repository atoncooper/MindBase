# app-pay MySQL（支付专用库）部署

> 清单：[`deploy/k8s/20-data/mysql-extras.yaml`](../../../deploy/k8s/20-data/mysql-extras.yaml)。数据归属：`app_pay`（订单、会员、权益事件、回调流水、SKU 目录、Flyway 迁移历史）。

## 1. 作用与依赖

独立于主库的支付数据库，与 app-pay 同生命周期；app-admin 通过第二 GORM 连接只读/运营写入；其他服务不直连。表结构由 app-pay 启动时 Flyway 迁移（`app-pay/src/main/resources/db/migration/V*.sql`）管理，因此**本实例不挂载 init SQL**。

依赖：Secret `mindbase-env`（`PAY_MYSQL_ROOT_PASSWORD`、`PAY_MYSQL_PASSWORD`；`PAY_MYSQL_USER` 在 `mindbase-defaults`）；ConfigMap `mysql-conf`；StorageClass；database1。

## 2. 清单与资源

- Service `app-pay-mysql`：headless，3306；StatefulSet `app-pay-mysql`：1 副本，`terminationGracePeriodSeconds: 60`。
- 容器 `mysql`：`mysql:8.4`；command entrypoint autosize；envFrom 仅 `mindbase-defaults`；`MYSQL_DATABASE=app_pay`；并显式 `secretKeyRef` 映射 `MYSQL_USER`（`mindbase-defaults.PAY_MYSQL_USER=app_pay`）、`MYSQL_PASSWORD`（Secret `PAY_MYSQL_PASSWORD`）、`MYSQL_ROOT_PASSWORD`（Secret `PAY_MYSQL_ROOT_PASSWORD`）。
- 存储：`data` PVC 10Gi RWO；`/var/lib/mysql`；配置挂载 `mysql-conf`（00-base.cnf、95-binlog.cnf、entrypoint.sh）。
- 探针：startup/readiness `mysqladmin ping`；无 liveness（与主库不同）。
- 资源：requests 100m/256Mi，limits 500m/512Mi。
- 节点：node-split 固定 `database1`。

## 3. 部署步骤

```bash
# 前置：.env 含 PAY_MYSQL_PASSWORD / PAY_MYSQL_ROOT_PASSWORD；已创建 mysql-conf（见 mysql.md）
kubectl apply -k deploy/k8s
kubectl -n mind-base rollout status statefulset/app-pay-mysql --timeout=300s
```

独立 apply：`kubectl -n mind-base apply -f deploy/k8s/20-data/mysql-extras.yaml`（需先有 namespace/Secret/mysql-conf）。

## 4. 验证

```bash
kubectl -n mind-base get statefulset app-pay-mysql pod -l app=app-pay-mysql -o wide
kubectl -n mind-base exec statefulset/app-pay-mysql -- sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -e "SHOW DATABASES; USE app_pay; SHOW TABLES;"'
# app-pay 启动后应完成 Flyway 迁移；如失败看 app-pay 日志
kubectl -n mind-base logs deploy/app-pay --tail=120
```

期望：`app_pay` 存在；Flyway 迁移历史表与业务表创建成功；app-pay `/health` 200。

## 5. 备份、恢复与升级

- **备份**：`kubectl -n mind-base exec statefulset/app-pay-mysql -- sh -c 'mysqldump -uroot -p"$MYSQL_ROOT_PASSWORD" --single-transaction --routines --triggers app_pay' > backup-app_pay.sql`。
- **恢复**：停 app-pay/app-admin 支付写入 → 导入 dump → 启动；恢复的 dump 必须与代码版本（Flyway 版本）兼容。
- **Flyway 升级**：只前向迁移；升级前必须备份，回滚应用版本前先确认迁移兼容或恢复备份（不要直接跑旧代码接新 schema）。
- **改密**：先库内 `ALTER USER`，再更新 `PAY_MYSQL_PASSWORD`/`PAY_MYSQL_ROOT_PASSWORD` Secret，重建 `mindbase-env` 并重启 app-pay-mysql、app-pay、app-admin。
- **存储扩容**：10Gi 起；按订单/审计增长调整（同 mysql 的 PVC 限制）。

## 6. 排障

- app-pay `Init` 卡住：等 `app-pay-mysql` 3306；看其 Pod/服务。
- app-pay 启动失败：看 Flyway/数据库认证日志；确认 `PAY_MYSQL_USER=app_pay` 与 `PAY_MYSQL_PASSWORD` 匹配；库非空时密码必须与初始化时一致。
- app-admin 支付页 503：`APPADMIN__PAY_RDBMS__URL` 由 `PAY_MYSQL_PASSWORD` 派生（`app_pay@app-pay-mysql:3306/app_pay`）；检查 Secret、双库连接与 app-admin 日志。
- `mysql-conf` 缺失/配置错误：与主库共用 `mysql-conf`；先按 [mysql.md](mysql.md) 创建。
