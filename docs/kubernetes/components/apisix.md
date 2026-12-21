# APISIX 业务网关部署

> 清单：[`deploy/k8s/30-apps/apisix.yaml`](../../../deploy/k8s/30-apps/apisix.yaml)。APISIX 3.x standalone（data_plane + yaml provider），无 etcd/Admin API/Dashboard。

## 1. 作用与依赖

业务 API 统一入口：forward-auth 调 app-user 校验会话、key-auth 保护 `/internal/*`、限流、路由到 app-ts/app-user/app-cloud/app-content/app-pay/app-sandbox（app-content-mcp **不经 APISIX**：app-ts 直连 `app-content-mcp:8019/mcp`，APISIX 没有 `/mcp` 路由）。由 OpenResty 反向代理暴露；自身 Service 为 ClusterIP（9080/9443）。

依赖：Secret `mindbase-env`（`APISIX_CONSUMER_KEY`、`APISIX_MCP_KEY`、`APISIX_SANDBOX_KEY` 均必需；`PAY_READONLY_KEY`/`PAY_OPS_KEY`/`PAY_INTERNAL_KEY` 可选）；Secret `apisix-tls`（9443 证书）；Secret `app-board-certs`（只取 `dev-ca.crt` 并入 `/tmp/ca-bundle.crt`，作为 APISIX cosocket trust store；**当前 APISIX→app-content/app-pay 上游 HTTPS 仅加密、不校验证书，该文件不是上游校验锚**）；ConfigMap `apisix-config`（`config.yaml`、`apisix.yaml.template`、`render-config.sh`）。

## 2. 清单与资源

- Service `apisix`：ClusterIP，9080（HTTP）/9443（HTTPS）。
- Deployment `apisix`：**2 副本**，`revisionHistoryLimit: 3`，`topologySpreadConstraints`（节点分散，ScheduleAnyway）；PDB `minAvailable: 1`。
- 容器 `apisix`：镜像 `atoncooper/mind-base-apisix:latest`（`IfNotPresent`）；端口 9080/9443；
  - env：`APISIX_CONSUMER_KEY`、`APISIX_MCP_KEY`、`APISIX_SANDBOX_KEY`（均 Secret，required；缺键 Pod `CreateContainerConfigError`）；`PAY_READONLY_KEY`/`PAY_OPS_KEY`/`PAY_INTERNAL_KEY`（Secret，optional）；`APISIX_STAND_ALONE=true`；代理变量清空（`HTTP_PROXY`/`HTTPS_PROXY` 等）与 `NO_PROXY` 内部名单；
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
- `apisix-tls`/`app-board-certs` 更新后需重启 APISIX 重新渲染/加载证书。

## 6. 扩缩容、升级与排障

- **扩缩容**：standalone 每副本独立渲染，可水平扩；入口 OpenResty 会负载到多个 APISIX Pod；确保 PDB 与节点分散。
- **升级**：固定镜像 tag/digest（`atoncooper/mind-base-apisix`）；先验证 `kubectl kustomize` 与模板渲染；升级前备份/保存模板；变更后按 §4 验证。
- **CrashLoop/启动失败**：看 `kubectl -n mind-base logs deploy/apisix`：常见为 `APISIX_CONSUMER_KEY` 空、`apisix-tls`/`app-board-certs`/`apisix-config` 缺失、模板占位符未替换、端口 9080 冲突。若 Pod 是 `CreateContainerConfigError`：`mindbase-env` 缺 `APISIX_CONSUMER_KEY`/`APISIX_MCP_KEY`/`APISIX_SANDBOX_KEY` 等必需键（`kubectl describe pod` 会列出缺失 key）。
- **全部 API 404/401**：检查 APISIX 是否成功渲染；`APISIX_CONSUMER_KEY`/`APISIX_MCP_KEY`/`APISIX_SANDBOX_KEY` 与调用方/消费者一致且两两不同（重复 key 时后定义 consumer 覆盖，部分路由 403）；forward-auth 指向的 app-user 是否可达；`X-Uid` 注入。
- **上游 502/TLS**：APISIX→app-content（8004）/app-pay（8002）当前是 HTTPS **仅加密、不校验证书**（APISIX 版本/配置限制）；`app-board-certs/dev-ca.crt` 只并入 `/tmp/ca-bundle.crt` 作为 cosocket trust store，不是上游校验锚。502 先查上游是否监听/健康、Service 端口、SNI/握手与路由渲染；到内部 HTTP 服务（app-ts/app-user/app-cloud/app-sandbox）不需要证书。待 APISIX 升级支持 upstream TLS 校验后启用 `tls.verify` 并用 NetworkPolicy 收紧。按 [05-troubleshooting.md](../05-troubleshooting.md) 排查。
