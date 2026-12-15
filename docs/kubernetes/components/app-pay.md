# app-pay（支付/会员）部署

> 清单：[`deploy/k8s/30-apps/app-pay.yaml`](../../../deploy/k8s/30-apps/app-pay.yaml)。实现：[app-pay/README.md](../../../app-pay/README.md)。

## 1. 作用与依赖

交易/会员服务（Java 21 + Spring Boot 3）：SKU/订单/支付宝渠道/回调/会员开通续期/退款/对账；HTTPS-only 监听 8002，仅集群内，经 APISIX 转发用户与内部请求。依赖专用 `app-pay-mysql`（Flyway 迁移）、支付宝网关（出网）、`PAY_MYSQL_PASSWORD`、`ALIPAY_*`、`PAY_INTERNAL_KEY`/`APISIX_CONSUMER_KEY`。

## 2. 清单与资源

- Service `app-pay`：ClusterIP，8002（HTTPS）；Deployment `app-pay`：1 副本，`terminationGracePeriodSeconds: 60`；镜像 `atoncooper/mind-base-app-pay:latest`（`Always`）。
- initContainer `wait-mysql`（busybox）：等 `app-pay-mysql:3306`。
- 容器 `app-pay`：`args: ["--spring.profiles.active=docker"]`；端口 8002；
  - envFrom 仅 `mindbase-defaults`（提供 `PAY_MYSQL_USER=app_pay` 等）；Secret 键均显式 `secretKeyRef`：`PAY_MYSQL_PASSWORD`、可选 `APISIX_CONSUMER_KEY`/`PAY_INTERNAL_KEY`/`ALIPAY_APP_ID`/`ALIPAY_APP_PRIVATE_KEY`/`ALIPAY_PLATFORM_PUBLIC_KEY`/`ALIPAY_GATEWAY_URL`/`ALIPAY_NOTIFY_URL`；
  - 挂载：`logs` emptyDir→`/app/logs`；`tls` Secret `app-pay-tls`→`/app/certs`（`pay.crt`、`pay.key`、`truststore.p12`，只读）。
- 启动自检（`EnvSummaryRunner`）：docker profile 强制 TLS；缺证书/密钥/数据库等会拒绝启动；Flyway 在启动时迁移。
- 探针：startup TCP 8002（5s×36，JVM+Flyway 180s 预算）、readiness TCP 8002（10s×18）、liveness TCP 8002（30s）。
- 资源：requests 250m/512Mi，limits 500m/1Gi。
- `application-docker.yaml`：`alipay.enabled: true`、`gateway-url: https://openapi.alipay.com/gateway.do`、`notify-url: ""`、`app-id/private-key/platform-public-key` 用 env 占位；`pay.rdbms.url` 由 compose/K8s command 传入 `jdbc:mysql://app-pay-mysql:3306/app_pay?...`；`pay.internal.api-key` 使用 `PAY_INTERNAL_KEY`/`APISIX_CONSUMER_KEY`。

## 3. 部署步骤

```bash
# 前置：app-pay-mysql Ready；Secret app-pay-tls（含 pay.crt/pay.key/ca.crt/truststore.p12）；
# mindbase-env 含 PAY_MYSQL_PASSWORD、ALIPAY_APP_ID/PRIVATE_KEY、ALIPAY_PLATFORM_PUBLIC_KEY、PAY_INTERNAL_KEY、APISIX_CONSUMER_KEY
kubectl apply -k deploy/k8s
kubectl -n mind-base rollout status deploy/app-pay --timeout=240s
```

## 4. 验证

```bash
kubectl -n mind-base get deploy,pod -l app=app-pay -o wide
kubectl -n mind-base logs deploy/app-pay --tail=120
kubectl -n mind-base port-forward svc/app-pay 8002:8002 &
curl -kfsS https://127.0.0.1:8002/health
# 经 APISIX：/pay/products /pay/channels；管理台支付运营/退款复核
```

期望：Pod Ready；HTTPS `/health` 200（DB 可用）；日志 Flyway 迁移成功、无证书/DB/支付宝配置错误。

## 5. 支付宝配置与沙箱

- 生产默认走 `application-docker.yaml` 的 `https://openapi.alipay.com/gateway.do`；沙箱环境把 `gateway-url` 改为 `https://openapi-sandbox.dl.alipaydev.com/gateway.do`，或在 `mindbase-env` 中显式加 `ALIPAY_GATEWAY_URL=...`（Spring env 覆盖）并重启 app-pay。
- `alipay.enabled` 默认 true；缺 `ALIPAY_APP_ID`/密钥时渠道不可用；只测试支付可用 `--profile pay-test`（独立库/端口/强制 MOCK，不随 base 清单部署）。
- 回调：`notify-url` 默认空；生产需在 `application-docker.yaml` 配置或 env 覆盖 `ALIPAY_NOTIFY_URL`，并确保公网入口可达（经 OpenResty/APISIX 路由 `/pay/callback/alipay`）。
- 支付运营/退款复核：`PAY_OPS_KEY` 供 app-admin 经 APISIX `/internal/pay/*` 调用；`PAY_READONLY_KEY` 供只读查询（如启用）；`PAY_INTERNAL_KEY` 为 `/internal/pay/*` X-Internal-Key（应用侧自校验）。

## 6. 运维、升级与排障

- **证书/truststore**：`app-pay-tls` 必须包含 `truststore.p12`，因为镜像 Dockerfile 固定 `JAVA_TOOL_OPTIONS` 指向 `/app/certs/truststore.p12`；缺少它会在调用 HTTPS（支付宝）或启动时失败。替换证书后重建 Secret 并重启 app-pay。
- **升级/回滚**：备份 `app_pay`；固定镜像 digest；Flyway 前向迁移，回滚旧镜像前确认 schema 兼容或恢复备份；单副本升级会短暂中断。
- **扩缩容**：可多实例（DB 条件更新/幂等/JobLease）；但启动迁移并发、良性锁竞争需评估；默认单副本最简单。PDB 未内置。
- **启动失败**：看 `EnvSummaryRunner` 自检日志：TLS 材料缺失、docker profile 要求 TLS、内部 key 为空、支付库不可用、Flyway 失败；检查 Secret 键名/挂载与 `app-pay-mysql`。
- **支付页 503/退款 404**：app-pay 未 Ready、`PAY_OPS_KEY` 空、`APPADMIN__PAY_RDBMS__URL` 派生错、APISIX pay-ops 路由；按 [05-troubleshooting.md](../05-troubleshooting.md) 排查。
- **日志/审计丢失**：`/app/logs` 为 emptyDir（含资金审计 JSONL）；生产必须外部采集/持久化（见 [../04-operations.md](../04-operations.md) §7）。
