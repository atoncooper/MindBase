# app-pay — 交易/会员服务（Java + Spring Boot）

MindBase 的交易执行器：SKU → 订单 → 支付（支付宝/MOCK）→ 会员开通/续期 → 退款；含订单状态机、回调幂等、补偿与对账 job、资金审计。

## 端口与入口

- 容器端口：`8002`（HTTPS-only，仅回环）；`/health` 真实探测 DB；`/actuator/{health,metrics,prometheus}`。
- 经 APISIX 路由用户支付接口；`/internal/pay/*` 由网关 key-auth 保护；测试实例为 `pay-test`（18002）。

## 部署

- 证书：首次部署需有 `app-pay/certs/`（Compose 由 `cert-gen` 生成；本机可 `bash app-pay/scripts/gen-dev-cert.sh` 或 `.ps1`）；缺失时启动自检拒绝启动。
- Compose：默认主栈已包含 `app-pay` 与 `app-pay-mysql`；`docker compose up -d app-pay app-pay-mysql`。
- 本地：先起 `app-pay-mysql`（宿主 3307），在 `app-pay/` 下 `mvn spring-boot:run`。
- 生产：替换正式 TLS 证书（`PAY_TLS_CERT`/`PAY_TLS_KEY`），在 `.env` 填 `PAY_MYSQL_PASSWORD`、`ALIPAY_*` 凭证；渠道开关/网关/回调地址在 `src/main/resources/application-docker.yaml` 配置（沙箱网关改为 `https://openapi-sandbox.dl.alipaydev.com/gateway.do`，或 compose override 设 `ALIPAY_GATEWAY_URL`）；`PAY_OPS_KEY` 用于管理台退款复核；禁止使用 `PAY_TLS_ENABLED=false`。
- 测试：`mvn test`；测试环境可用 `--profile pay-test`（独立库/端口/强制 MOCK，生产禁用）。

## 文档

- 实现：本目录 `src/main/java/`（状态机/渠道/审计/API）；数据库迁移：`src/main/resources/db/migration/`
- 部署：[docs/deploy/standard.md](../docs/deploy/standard.md)、[K8s：app-pay 部署](../docs/kubernetes/components/app-pay.md)、[TLS](../docs/architecture/tls.md)；架构：[docs/architecture/architecture.md](../docs/architecture/architecture.md)
