# app-admin — 统一管理后台（Go + Gin）

MindBase 的统一管理后台 API：分享审核、支付运营（订单/会员/SKU/补偿开通/退款复核）、沙箱控制台代理、控制台账户与审计。配套前端为 `frontend-admin/`。

## 端口与入口

- `app-admin-api`（本服务）：`8016`，HTTPS、仅回环，不经主站 APISIX/OpenResty。
- `app-admin`（管理台 UI）：`http://127.0.0.1:3001`，同源代理 `/api` 到本服务；Compose 默认只绑回环。
- 健康检查：`curl -sk https://127.0.0.1:8016/health`。

## 部署

- Compose：`docker compose up -d --build app-admin`（会启动 API 与所需 MySQL 依赖；完整主栈见 [quick-start](../../docs/deploy/quick-start.md)）。
- K8s：清单只部署 API（`app-admin`）；管理台 UI 不在 K8s 清单内，本地 `cd frontend-admin && pnpm dev` 或另行部署，详见 [app-admin 部署](../../docs/kubernetes/components/app-admin.md)。
- 种子账户：`admin`，初始密码为 `.env` 的 `APPADMIN__SEED__PASSWORD`。**无默认口令**：缺失、为空、仅空白或等于已知弱口令 `app-admin` 时启动自检失败（fail-closed）；请显式设为随机强口令。首次登录强制改密。
- 支付运营需要 `PAY_ADMIN_RDBMS_URL`（未配时由 `PAY_MYSQL_*` 推导）；退款复核需 `PAY_OPS_KEY`；沙箱面板需 `SANDBOX_ADMIN_TOKEN`。

## 本地运行与测试

```bash
cd app-go/app-admin
APPADMIN__RDBMS__URL='mysql+aiomysql://mind_base:<pass>@127.0.0.1:3306/mind_base' \
APPADMIN__SEED__PASSWORD='<随机强口令>' go run .
go test ./...
```

## 文档

- 前端与管理台：[frontend-admin/README.md](../../frontend-admin/README.md)；接口/鉴权/测试见本目录 `internal/` 与 `tests/`；架构见 [docs/architecture/architecture.md](../../docs/architecture/architecture.md)
- 部署：[deploy/README](../../docs/deploy/README.md)、[TLS](../../docs/architecture/tls.md)、[配置](../../docs/architecture/configuration.md)
