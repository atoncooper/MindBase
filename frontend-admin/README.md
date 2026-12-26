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

`/login` 登录与强制改密；`/shares` 分享审核与受控预览；`/users` 用户只读；`/sandbox` 沙箱面板；`/pay/orders`、`/pay/memberships`、`/pay/events`、`/pay/products`、`/pay/ai-quota-plans`、`/pay/grants`、`/pay/refunds` 支付运营；`/accounts` 控制台账户与角色权限矩阵；`/mcp-keys` MCP API Key 管理（仅 `admin` / `mcp_operator` 可写，明文仅展示一次）；`/audit` 审计日志。

### 角色与权限

角色元数据与权限判定集中在 `src/roles.ts`（需与后端 `app-go/app-admin/internal/repo/admin_user.go` 的角色集合一致）：

- `admin` 超级管理员：全部写权限 + 控制台账户 / 角色管理；
- `moderator` 内容审核员：分享审核 + 受控预览；
- `pay_operator` 支付运营：SKU、会员额度（含恢复默认）、补偿开通、退款复核；
- `sandbox_operator` 沙箱运维：取消执行 / 回收租约 / 运维终端 / 依赖与存储清理；
- `mcp_operator` MCP Key 管理：MCP Key 生命周期；
- `viewer` 只读观察员：全部只读。

前端按权限显隐菜单与按钮，真正的拦截在 `app-admin` 路由中间件。`/accounts` 页提供角色权限矩阵弹窗与逐角色权限摘要。

### 蓝色信息提示

后台的蓝色 `info` 提示统一使用 `src/components/InfoNotice.tsx`，右上角可点 × 关闭；页面级提示传入 `persistKey` 后会在当前浏览器记住关闭状态（`localStorage`），弹窗 / 一次性提示仅关闭当前视图。

### 会员额度页

`/pay/ai-quota-plans` 三标签（AI 额度方案 / AI 策略 / 云盘与沙箱额度）支持行内编辑、保存前校验、月度等值折算、逐标签「恢复默认」，每个写操作与恢复默认都会写审计。

简要约束：组件禁止直接 `fetch`（统一走 `src/api/client.ts`）；不提供文件下载/导出；受控预览仅 `admin` / `moderator` 且每次落审计；登录态使用 HttpOnly cookie。

## 文档

- 管理台后端/权限/接口：[app-go/app-admin/README.md](../app-go/app-admin/README.md) 与 `app-go/app-admin/internal/`；架构见 [docs/architecture/architecture.md](../docs/architecture/architecture.md)
- 部署：[docs/deploy/README.md](../docs/deploy/README.md)；配置与密钥：[docs/architecture/configuration.md](../docs/architecture/configuration.md)
