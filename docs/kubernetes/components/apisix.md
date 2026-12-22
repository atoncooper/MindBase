# APISIX 业务网关部署

> 清单：[`deploy/k8s/30-apps/apisix.yaml`](../../../deploy/k8s/30-apps/apisix.yaml)。APISIX 3.x standalone（data_plane + yaml provider），无 etcd/Admin API/Dashboard。

## 1. 作用与依赖

业务 API 统一入口：forward-auth 调 app-user 校验会话、key-auth 保护 `/internal/*`、限流、路由到 app-ts/app-user/app-cloud/app-content/app-pay/app-sandbox/**app-content-mcp**。除用户/内部路由外，还承载 **MCP 公开接入**（精确 `/mcp`、`/mcp/keys/verify` → `upstream-app-content-mcp`，无 forward-auth，由 RS 自验 API Key/OAuth Bearer）与 **OAuth 2.1 公开端点**（`/oauth`、`/oauth/*` → app-user；根 `/.well-known/oauth-authorization-server`、`/.well-known/openid-configuration` → app-user；`/.well-known/oauth-protected-resource*` → app-content-mcp）；app-ts 经内网直连 `app-content-mcp:8019/mcp` 的服务模式路径仍保留。由 OpenResty 反向代理暴露；自身 Service 为 ClusterIP（9080/9443）。详见 [mcp-oauth.md](../../architecture/mcp-oauth.md)。

依赖：Secret `mindbase-env`（`APISIX_CONSUMER_KEY`、`APISIX_MCP_KEY`、`APISIX_SANDBOX_KEY` 均必需；`PAY_READONLY_KEY`/`PAY_OPS_KEY`/`PAY_INTERNAL_KEY` 可选）；Secret `apisix-tls`（9443 证书）；Secret `app-board-certs`（只取 `dev-ca.crt` 并入 `/tmp/ca-bundle.crt`，作为 APISIX cosocket trust store；**当前 APISIX→app-content/app-pay 上游 HTTPS 仅加密、不校验证书，该文件不是上游校验锚**）；ConfigMap `apisix-config`（`config.yaml`、`apisix.yaml.template`、`render-config.sh`）。

## 2. 清单与资源

- Service `apisix`：ClusterIP，9080（HTTP）/9443（HTTPS）。
- Deployment `apisix`：**2 副本**，`revisionHistoryLimit: 3`，`topologySpreadConstraints`（节点分散，ScheduleAnyway）；PDB `minAvailable: 1`。
- 容器 `apisix`：镜像 `atoncooper/mind-base-apisix:latest`（`IfNotPresent`）；端口 9080/9443；
  - env：`APISIX_CONSUMER_KEY`、`APISIX_MCP_KEY`、`APISIX_SANDBOX_KEY`（均 Secret，required；缺键 Pod `CreateContainerConfigError`）；`PAY_READONLY_KEY`/`PAY_OPS_KEY`/`PAY_INTERNAL_KEY`（Secret，optional）；`APISIX_STAND_ALONE=true`；`APISIX_TOPOLOGY=k8s`（把 app-ts/app-user/app-cloud/**app-content-mcp** 的 upstream scheme、主动/被动健康检查与 forward-auth 地址改写为 HTTP；其余上游仍按模板）；代理变量清空（`HTTP_PROXY`/`HTTPS_PROXY` 等）与 `NO_PROXY` 内部名单（含 `app-content-mcp`）；
  - 挂载：`apisix-config` → `/usr/local/apisix/conf/config.yaml`、`apisix.yaml.template`、`render-config.sh`；`app-board-certs` 的 `dev-ca.crt` → `conf/certs/board/dev-ca.crt`（entrypoint 并入 `/tmp/ca-bundle.crt` 仅作 cosocket trust store；当前不用于上游证书校验）；`apisix-tls` 的 `server.crt`/`server.key` → `conf/certs/apisix/`；
  - 探针：startup TCP 9080（5s×24），readiness TCP 9080（10s×12），liveness TCP 9080（30s）；
  - 资源：requests 100m/256Mi，limits 500m/1Gi。
- 启动时镜像/entrypoint 根据 `apisix.yaml.template` 与 env 渲染 `/usr/local/apisix/conf/apisix.yaml`；APISIX 每秒轮询热加载；没有 etcd/Admin API（9180）与 Dashboard。

## 3. 部署步骤

```bash
# 前置（详见 ../02-secrets-and-configmaps.md）
kubectl -n mind-base create secret generic apisix-tls \
  --from-file=server.crt=secrets/certs/apisix/server.crt \
  --from-file=server.key=secrets/certs/apisix/server.key \
  --from-file=dev-ca.crt=secrets/certs/apisix/dev-ca.crt
kubectl -n mind-base create secret generic app-board-certs \
  --from-file=dev-ca.crt=secrets/certs/app-content/dev-ca.crt \
  --from-file=server.crt=secrets/certs/app-content/server.crt \
  --from-file=server.key=secrets/certs/app-content/server.key
kubectl -n mind-base create configmap apisix-config \
  --from-file=config.yaml=apisix/config.k8s.yaml \
  --from-file=apisix.yaml.template=apisix/apisix.yaml.template \
  --from-file=render-config.sh=apisix/render-config.sh

kubectl apply -k deploy/k8s
kubectl -n mind-base rollout status deploy/apisix --timeout=180s
```

## 4. 验证

```bash
kubectl -n mind-base get deploy,pod,svc -l app=apisix -o wide
kubectl -n mind-base logs deploy/apisix --tail=100
kubectl -n mind-base get configmap apisix-config -o jsonpath="{.data.apisix\.yaml\.template}" >/dev/null && echo configmap-ok
kubectl -n mind-base port-forward svc/apisix 9080:9080 &
curl -s -o /dev/null -w "%{http_code}\n" http://127.0.0.1:9080/    # 期望 404/401 等，不是连接失败
# 渲染期不应出现重复 consumer key 告警（不输出 key 值）
kubectl -n mind-base logs deploy/apisix --tail=100 | grep -i "WARNING: APISIX_.*KEY" || echo no-duplicate-key-warning
# 经入口验证业务 API（需要先完成 OpenResty/用户登录）
```

期望：Pod Ready；启动日志有 `[apisix-config] rendered ...` 且无 `WARNING: APISIX_MCP_KEY/SANDBOX_KEY ...` 重复 key 告警；`__APISIX_MCP_KEY__`/`__APISIX_SANDBOX_KEY__` 等占位符均已替换。

## 5. 更新路由与配置

1. 修改 `apisix/apisix.yaml.template` / `apisix/config.k8s.yaml`（或 `apisix/render-config.sh`）；
2. 重建 ConfigMap（`--dry-run=client -o yaml | kubectl apply -f -`）；
3. `kubectl -n mind-base rollout restart deploy/apisix`（或等文件轮询；生产推荐显式重启以确保模板/密钥更新）；
4. 观察 logs 中渲染/启动成功，并用 APISIX 访问验证。

- 模板占位符（`__APISIX_CONSUMER_KEY__`、`__APISIX_MCP_KEY__`、`__APISIX_SANDBOX_KEY__`、`__PAY_*__` 等）由 `render-config.sh` 用 Secret env 替换；若渲染失败/占位符残留，entrypoint 退出 → Pod CrashLoop，看 logs。
- 三个 consumer key 必须两两不同：`APISIX_CONSUMER_KEY`（`internal`）、`APISIX_MCP_KEY`（`internal_mcp`）、`APISIX_SANDBOX_KEY`（`internal_sandbox`）。`CONTENT_MCP_SERVICE_KEY` 仅用于 app-ts → app-content-mcp 入站，不经 APISIX 渲染，但须与 `APISIX_MCP_KEY` 分离。若 `APISIX_MCP_KEY`/`APISIX_SANDBOX_KEY` 留空或与共享 key 相同，`render-config.sh` 会向 stderr 打印重复 key `WARNING`（不退出，兼容旧 `.env`），但 APISIX 后定义 consumer 会覆盖前者，可能导致 MCP/笔记/quiz/board 或会员查询 403；修复见 [05-troubleshooting.md](../05-troubleshooting.md)。改 key 后需重建 `mindbase-env` 并同时滚动重启 `apisix` 与 `app-content-mcp`/`app-ts`/`app-sandbox`。
- 新增接口必须显式加 APISIX 路由 + OpenResty edge 前缀（无 catch_all）；参考 [docs/reference/api.md](../../reference/api.md) 与 [apisix/README.md](../../../apisix/README.md)。
- **MCP / OAuth 路由**（共享模板 `apisix.yaml.template`）：`mcp_public` 的 `uris` 是精确 `[/mcp, /mcp/keys/verify]`（**不能改成 `/mcp/*`**，否则会吞掉 app-ts 的 `/mcp/servers/*` 用户设置路由），无 forward-auth、proxy-rewrite 覆盖 `X-MCP-Public: 1`（保留 `X-Uid`），挂 30rps/burst20 限流；`oauth_as_public` 匹配 `[/oauth, /oauth/*]`（剥离客户端 `X-Uid`/`X-Roles`、20rps/burst20）；`oauth_as_metadata` 为 GET 的 AS metadata；`oauth_protected_resource_metadata` 为 GET `/.well-known/oauth-protected-resource` 及子路径 → app-content-mcp。`upstream-app-content-mcp` 指向 `app-content-mcp:8019`、读超时 3600s，K8s 下由 `APISIX_TOPOLOGY=k8s` 改写为 http。同意页 `/oauth/authorize` 是前端页面，不经过 APISIX。
- `apisix-tls`/`app-board-certs` 更新后需重启 APISIX 重新渲染/加载证书。改 OAuth/MCP 相关路由（`mcp_public`、`oauth_as_public`、`oauth_as_metadata`、`oauth_protected_resource_metadata`、`upstream-app-content-mcp`）后须重建 `apisix-config` 并滚动重启 `apisix`，同时确认 OpenResty 已加载新的 `locations.conf`。
- **个人 MCP API Key 管理路由（无新网关路由）**：用户端 `/mcp/keys` 调用的 `/mindbase/api/v1/settings/mcp/api-keys` 走 OpenResty 通用 `/mindbase/api/v1/` 前缀与既有 APISIX `mcp_connections_user` 路由（`uris: [/settings/mcp, /settings/mcp/*]`，forward-auth → `upstream-app-user-settings` 的 app-user），由 APISIX 校验会话并注入 `X-Uid`；app-user settings 再以 `X-Internal-Key`=`MCP_KEY_USER_MANAGE_KEY` 调 app-admin `/internal/mcp-keys/user/:uid/*` / `.../:keyId` / `.../rotate` / `.../revoke`（app-admin 内部接口不经 APISIX/OpenResty 暴露，无对应 APISIX 路由）。**不需要也不得**为 `/settings/mcp/api-keys` 新增网关路由或改成公开路由（仍为 forward-auth 用户路由）。

## 6. 扩缩容、升级与排障

- **扩缩容**：standalone 每副本独立渲染，可水平扩；入口 OpenResty 会负载到多个 APISIX Pod；确保 PDB 与节点分散。
- **升级**：固定镜像 tag/digest（`atoncooper/mind-base-apisix`）；先验证 `kubectl kustomize` 与模板渲染；升级前备份/保存模板；变更后按 §4 验证。
- **CrashLoop/启动失败**：看 `kubectl -n mind-base logs deploy/apisix`：常见为 `APISIX_CONSUMER_KEY` 空、`apisix-tls`/`app-board-certs`/`apisix-config` 缺失、模板占位符未替换、端口 9080 冲突。若 Pod 是 `CreateContainerConfigError`：`mindbase-env` 缺 `APISIX_CONSUMER_KEY`/`APISIX_MCP_KEY`/`APISIX_SANDBOX_KEY` 等必需键（`kubectl describe pod` 会列出缺失 key）。
- **全部 API 404/401**：检查 APISIX 是否成功渲染；`APISIX_CONSUMER_KEY`/`APISIX_MCP_KEY`/`APISIX_SANDBOX_KEY` 与调用方/消费者一致且两两不同（重复 key 时后定义 consumer 覆盖，部分路由 403）；forward-auth 指向的 app-user 是否可达；`X-Uid` 注入。**MCP/OAuth 404** 先确认新路由已渲染（`mcp_public`、`oauth_as_public`、`oauth_as_metadata`、`oauth_protected_resource_metadata`、`upstream-app-content-mcp`）与 OpenResty 精确 location；**OAuth 401/503** 见 [05-troubleshooting.md](../05-troubleshooting.md)（内省 URL、两端 secret、issuer/resource 一致）。
- **上游 502/TLS**：APISIX→app-content（8004）/app-pay（8002）当前是 HTTPS **仅加密、不校验证书**（APISIX 版本/配置限制）；`app-board-certs/dev-ca.crt` 只并入 `/tmp/ca-bundle.crt` 作为 cosocket trust store，不是上游校验锚。502 先查上游是否监听/健康、Service 端口、SNI/握手与路由渲染；到内部 HTTP 服务（app-ts/app-user/app-cloud/app-content-mcp/app-sandbox；K8s 下由 `APISIX_TOPOLOGY=k8s` 改写）不需要证书。`upstream-app-content-mcp` 在 Compose 为 HTTPS（8019 TLS 启用），K8s/deploy docker 改写为 HTTP。待 APISIX 升级支持 upstream TLS 校验后启用 `tls.verify` 并用 NetworkPolicy 收紧。按 [05-troubleshooting.md](../05-troubleshooting.md) 排查。
