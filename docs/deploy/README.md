# 部署文档包（docs/deploy）

本目录是部署文档包：快速部署、规范化部署、多包分发三本分册 + 本总览；Kubernetes 部署独立成册，见 [`docs/kubernetes/`](../kubernetes/README.md)。

## 选哪本

| 目标 | 看这里 |
|---|---|
| 第一次单机跑起来 | [quick-start.md](quick-start.md) |
| 生产上线（TLS/备份/升级/验收） | [standard.md](standard.md) |
| Kubernetes 部署 | [../kubernetes/README.md](../kubernetes/README.md)（独立目录，按组件分册） |
| 按多个包交付/分发 | [packages.md](packages.md) |
| 两机分离 | [deploy/docker/README.md](../../deploy/docker/README.md) |
| 沙箱运行时 | [deploy/sandbox/README.md](../../deploy/sandbox/README.md)、[K8s 沙箱](../../deploy/k8s/40-sandbox/README.md) |
| 评测（非生产） | [agent-eval](../../app-ts/test/agent-eval/README.md)、[rag-eval](../../app-ts/test/rag-eval/README.md) |

## 分册

```text
docs/deploy/
├── README.md         # 本页
├── quick-start.md    # 单机快速部署
├── standard.md       # 规范化生产部署
└── packages.md       # 多包分发/交付
```

> K8s 部署手册已独立到 [`docs/kubernetes/`](../kubernetes/README.md)：含前置、Secret/ConfigMap、部署验收、运维、排障与 19 个组件分册（[components/](../kubernetes/components/README.md)）。

## 默认栈与 profiles

- 默认 `docker compose up -d`：主栈（入口/前端、业务、支付、沙箱、管理台、数据层、证书），不含 Higress/调试工具/支付测试。
- 追加 AI：先起主栈，再 `docker compose --profile ai up -d`；`--profile` 是选择范围，不是叠加。
- `--profile tools` / `pay-test`：仅调试；`--profile full` 含两者，**生产禁用**。
- 第一方镜像多为 `pull_policy: never`：升级/分发用 `docker compose build` 或 `docker load`，不要期待 `compose pull` 更新。

## 通用约定

- 命令默认在仓库根执行；`.env` 只放密钥/含密码连接串，其余配置在 YAML。
- 公网只开 OpenResty 80/443；其余端口回环，管理台/Higress 控制台用 SSH 隧道。
- 用户端无内置账号：配 `EMAIL__API_KEY`（Resend）或 Google；管理台种子 `admin` 的密码由 `APPADMIN__SEED__PASSWORD` 指定。
- 主密钥 `secrets/api_key_encryption_key` 部署后不可更换；`.env`/`secrets/` 必须备份、不入 Git/镜像。

## 健康检查速查

```bash
curl -sk https://127.0.0.1:8000/health   # app-ts；vector.available=true 表示 pgvector 就绪
curl -sk https://127.0.0.1:8006/health   # app-user
curl -sk https://127.0.0.1:8007/health   # app-cloud
curl -sk https://127.0.0.1:8004/health   # app-content
curl -sk https://127.0.0.1:8002/health   # app-pay
curl -sk https://127.0.0.1:8016/health   # app-admin-api
curl -fsS http://127.0.0.1:8017/health   # app-sandbox
```

不要用 `http://localhost/health`（不是网关路由）；以容器 healthcheck/页面为准。

> 旧入口 `setup-guide.md` / `deployment.md` 已迁移；旧路径对照见 [docs/README.md](../README.md)。
