# app-user — 认证与用户设置服务（Go）

MindBase 的用户域服务：邮箱密码/验证码/Google OAuth 登录、会话 token、账户安全、用户偏好与头像、Coding Plan / 用户 MCP 设置等。它是网关 forward-auth 的认证权威，并通过 `/internal/auth/verify` 向 APISIX 提供身份校验。

## 端口与入口

- 容器内端口：`8006`（auth 与 settings 共用单 listener）；`/health` 为健康探针。
- 对外不直接暴露；Compose 仅映射 `127.0.0.1:8006` 供本机调试，生产经 OpenResty/APISIX 访问。

## 部署

- Compose：根目录 `docker compose up -d app-user`（默认主栈已包含）；健康检查 `curl -sk https://127.0.0.1:8006/health`。
- K8s：由 `deploy/k8s/30-apps/app-user.yaml` 部署；Secret/ConfigMap 与前置见 [app-user 部署](../../docs/kubernetes/components/app-user.md)。
- 关键配置：数据库 DSN（`RDBMS__URL`，清单会派生 `APPAUTH__RDBMS__URL`/`APPSETTINGS__RDBMS__URL`）、`APISIX_CONSUMER_KEY`、`REDIS__URL`、`MONGO__URI`、`SECURITY__API_KEY_ENCRYPTION_KEY_FILE`、`AI_GATEWAY__API_KEY`。
- 用户端登录：`.env` 填 `EMAIL__API_KEY`，或在 `default.yaml` 启用 Google 并填 `GOOGLE__CLIENT_ID`/`GOOGLE__CLIENT_SECRET`；发件人/Google 启用与回调在 `default.yaml` 配置；详见 [quick-start](../../docs/deploy/quick-start.md) 与 [configuration](../../docs/architecture/configuration.md)。

## 本地运行与测试

```bash
cd app-go/app-user && go run ./cmd/app-user   # 需先准备 MySQL/Redis 等依赖，见 docs/development/getting-started.md
go test ./...
```

## 文档

- 架构与认证：[architecture](../../docs/architecture/architecture.md)、[Google OAuth](../../docs/architecture/auth-google-oauth.md)、[服务间 API Key](../../docs/architecture/service-key-auth.md)
- 部署：[deploy/README](../../docs/deploy/README.md)；配置：[configuration](../../docs/architecture/configuration.md)
