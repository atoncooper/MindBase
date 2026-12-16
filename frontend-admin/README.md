# frontend-admin — 统一管理后台前端

独立管理后台前端（Vite + React 18 + TypeScript + antd v5），覆盖分享审核、沙箱控制台、支付运营、控制台账户与审计；后端为 `app-go/app-admin`（compose 服务 `app-admin-api`）。

## 运行

```bash
pnpm i
pnpm dev      # http://localhost:3001，dev 代理 /api -> app-admin
pnpm build    # tsc --noEmit && vite build

# Docker Compose（仓库根；启动 UI + API + DB/schema 依赖）
docker compose up -d --build app-admin
# 浏览器访问 http://127.0.0.1:3001
```

- Compose 中 `app-admin` 用 Nginx 提供静态文件，同源 `/api` 代理到 `app-admin-api:8016`；端口仅绑回环（`APP_ADMIN_WEB_PORT` 可改）。
- 种子账户：`admin`，初始密码在 `.env` 的 `APPADMIN__SEED__PASSWORD`；首次登录强制改密。
- K8s 清单只部署 API；本 UI 需本地 `pnpm dev` 或另行部署，详见 [app-admin 部署](../docs/kubernetes/components/app-admin.md)。

## 页面

`/login` 登录与强制改密；`/shares` 分享审核与受控预览；`/users` 用户只读；`/sandbox` 沙箱面板；`/pay/orders`、`/pay/memberships`、`/pay/events`、`/pay/products`、`/pay/grants`、`/pay/refunds` 支付运营；`/accounts` 控制台账户；`/mcp-keys` MCP API Key 管理（viewer 只读，admin 签发/改策略/启停/轮换/吊销，明文仅展示一次）；`/audit` 审计日志。

简要约束：组件禁止直接 `fetch`（统一走 `src/api/client.ts`）；不提供文件下载/导出；受控预览仅 admin 且每次落审计；登录态使用 HttpOnly cookie。

## 文档

- 管理台后端/权限/接口：[app-go/app-admin/README.md](../app-go/app-admin/README.md) 与 `app-go/app-admin/internal/`；架构见 [docs/architecture/architecture.md](../docs/architecture/architecture.md)
- 部署：[docs/deploy/README.md](../docs/deploy/README.md)；配置与密钥：[docs/architecture/configuration.md](../docs/architecture/configuration.md)
