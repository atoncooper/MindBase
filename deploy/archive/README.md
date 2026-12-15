# deploy/archive — 历史部署拓扑存档

本目录存放**不再维护**的部署形态，仅用于归档/溯源，请勿用于新部署。

现行可信部署路径只有两套：

1. **单机 / 单栈**：仓库根 `docker-compose.yml` + `compose/*.yml`（默认 profile 28 容器，`--profile full` 34 容器）——
   服务清单、端口、路由的权威版本见 [docs/architecture/architecture.md](../../docs/architecture/architecture.md)；
2. **Kubernetes**：`deploy/k8s/`（kustomize；入口为 OpenResty，清单见 `deploy/k8s/30-apps/openresty.yaml`）。

多机拆分（`deploy/docker/`，overlay 两机）是受支持的第三种形态，但只随根 compose 同步演进。

## 归档内容

| 目录 | 原文用途 | 归档原因 |
|------|----------|----------|
| `china/` | 中国区 Docker 部署快照（Python backend 时代，含 `Dockerfile.backend`） | Python `app/` 已于 2026-10-06 删除；编排引用不存在的 backend 服务/镜像 |
| `swarm/` | `docker stack deploy` 单文件栈 | 入口仍指向已删除的 `nginx/` 目录，且用 stock `nginx:alpine` 执行含 `lua_shared_dict`/`access_by_lua_file`/`more_set_headers` 的 OpenResty 配置，无法启动 |

归档原则：**不删除 git 历史、不再修 bug、不再接收功能变更**；如需恢复某形态，请基于现行根 compose/OpenResty 配置重新实现，而不是原地修补。
