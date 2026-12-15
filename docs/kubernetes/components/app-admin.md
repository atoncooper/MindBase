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
  - `APPADMIN__SEED__PASSWORD`（Secret `APPADMIN__SEED__PASSWORD`，optional；为空启动自检失败）；
  - `APPADMIN__SANDBOX_ADMIN__BASE_URL=http://app-sandbox:8017` + `APPADMIN__SANDBOX_ADMIN__TOKEN`（Secret `SANDBOX_ADMIN_TOKEN`，optional）；
  - `APPADMIN__PAY__OPS__BASE_URL=http://apisix:9080` + `APPADMIN__PAY__OPS__KEY`（Secret `PAY_OPS_KEY`，optional）；
  - `APPADMIN__CLOUD_REVIEW__BASE_URL=http://app-cloud:8007` + `APPADMIN__CLOUD_REVIEW__TOKEN`（Secret `APP_CLOUD_ADMIN_REVIEW_TOKEN`，optional）；
  - `APPADMIN__LOG__OUTPUT=both`。
- 挂载：`logs` emptyDir→`/app/logs`（资金审计 JSONL 落在此，Pod 重建丢失，生产需采集）。
- 探针：startup/readiness/liveness `GET /health`（8016；5s×12 / 10s / 30s）。
- 资源：requests 50m/64Mi，limits 250m/256Mi。

## 3. 部署步骤

```bash
# 前置：mindbase-env（含 MYSQL_PASSWORD、PAY_MYSQL_PASSWORD、APPADMIN__SEED__PASSWORD、
# PAY_OPS_KEY、SANDBOX_ADMIN_TOKEN、APP_CLOUD_ADMIN_REVIEW_TOKEN）；app-cloud、app-sandbox 已部署
kubectl apply -k deploy/k8s
kubectl -n mind-base rollout status deploy/app-admin --timeout=180s
```

## 4. 管理台 UI 与登录

K8s 只部署 API（8016），UI 不在清单内：

```bash
# 方式 A：本地跑 frontend-admin 并代理到 port-forward（最简）
kubectl -n mind-base port-forward svc/app-admin 8016:8016 &
cd frontend-admin && pnpm install && pnpm dev   # 按前端配置把 /api 代理到 127.0.0.1:8016
# 方式 B：自行构建静态站点并用 Nginx/Ingress 托管，/api 反代到 app-admin:8016
```

- 初始账户：用户名 `admin`（固定在 default.yaml），密码为 `.env`/Secret 的 `APPADMIN__SEED__PASSWORD`；首次登录强制改密。
- 修改 `APPADMIN__SEED__PASSWORD` Secret 不会重置已存在账户；重置请通过管理台或数据库操作。
- 管理台 API 默认仅集群内；生产若经入口暴露，必须加 TLS、访问控制与审计，不要裸露到公网。

## 5. 验证

```bash
kubectl -n mind-base get deploy,pod -l app=app-admin -o wide
kubectl -n mind-base logs deploy/app-admin --tail=120
kubectl -n mind-base port-forward svc/app-admin 8016:8016 &
curl -fsS http://127.0.0.1:8016/health
# 登录 admin；检查分享审核、沙箱页、支付运营页；退款复核是否显示取决于 PAY_OPS_KEY
```

期望：Ready；`/health` 200；日志无 MySQL/app-cloud 等待超时；登录成功；受控预览可用（需 `APP_CLOUD_ADMIN_REVIEW_TOKEN` 与 app-cloud 一致）；沙箱管理可用（`SANDBOX_ADMIN_TOKEN` 一致）；支付页 DB 可用（`PAY_MYSQL_PASSWORD` 正确）。

## 6. 配置、升级与排障

- **预览 503/404**：`APPADMIN__CLOUD_REVIEW__TOKEN` 与 app-cloud `APPCLOUD__ADMIN_REVIEW__TOKEN` 必须同值非空；base URL 为 HTTP `http://app-cloud:8007`；否则 preview 禁用（其余后台不受影响）。
- **沙箱页 503**：`SANDBOX_ADMIN_TOKEN` 为空或与 app-sandbox 不一致；app-sandbox 不可达；检查 base URL。
- **退款复核不显示/503**：`PAY_OPS_KEY` 为空（页面组隐藏）或 APISIX pay-ops 路由/key 不一致；app-pay 不可达。
- **支付页 503**：`APPADMIN__PAY_RDBMS__URL` 派生失败（`PAY_MYSQL_PASSWORD` 缺/错）或 `app-pay-mysql` 未就绪；app-admin 其余功能仍可用。
- **升级/回滚**：固定镜像 tag；备份主库/app_pay；资金审计 JSONL 在 emptyDir，升级/重启前先采集；账户/审计 schema 变更需兼容。
- **扩缩容**：低频管理面单副本即可；多副本需注意后台 seed 幂等与本地审计文件（emptyDir 各副本独立）；如需审计完整性，改持久卷或外部日志。
