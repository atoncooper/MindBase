# app-content-mcp（内容域 MCP server）部署

> 清单：[`deploy/k8s/30-apps/app-content-mcp.yaml`](../../../deploy/k8s/30-apps/app-content-mcp.yaml)。实现：[app-go/app-content-mcp/README.md](../../../app-go/app-content-mcp/README.md)。

## 1. 作用与依赖

单一 MCP server（Go + mcp-go）：board 6 + note 4 + quiz 2 共 12 工具，单端口 8019；app-ts 经容器网络直连 `app-content-mcp:8019/mcp`（服务模式：`apikey` + `X-Uid`），外部宿主用 `Authorization: Bearer`；**不经 APISIX / OpenResty（APISIX 没有 `/mcp` 路由）**。本服务再经 APISIX 内部 HTTP 上游访问 app-content（`/internal/{board,note,quiz}/*`）。依赖 APISIX Service（上游 `http://apisix:9080`）、分域 key `APISIX_MCP_KEY`（consumer `internal_mcp`，仅上游出站）与独立入站服务 key `CONTENT_MCP_SERVICE_KEY`（app-ts 服务模式）；动态 Key 校验依赖 app-admin 内部接口（见下）。

## 2. 清单与资源

- Service `app-content-mcp`：ClusterIP，8019；Deployment `app-content-mcp`：1 副本；镜像 `atoncooper/mind-base-app-content-mcp:latest`（`Always`）。
- Pod securityContext：`runAsNonRoot`、`65532:65532`、`fsGroup: 65532`；容器 drop ALL、`allowPrivilegeEscalation: false`。
- initContainer `wait-deps`（busybox）：等 `apisix:9080`。
- envFrom 仅 `mindbase-defaults`；显式 Secret/env：
  - `CONTENTMCP__UPSTREAM__BASE_URL=http://apisix:9080`；`CONTENTMCP__UPSTREAM__API_KEY` 直接 `secretKeyRef` 到 Secret 的 `APISIX_MCP_KEY`（required；不再映射共享 `APISIX_CONSUMER_KEY`）；`CONTENTMCP__UPSTREAM__UID`（Secret `CONTENT_MCP_UID`，optional，默认 0）；
  - `CONTENTMCP__SERVER__AUTH_TOKEN`（Secret `CONTENT_MCP_AUTH_TOKEN`，optional）；`CONTENTMCP__SERVER__SERVICE_API_KEY` 直接 `secretKeyRef` 到 `CONTENT_MCP_SERVICE_KEY`（required；与 app-ts `CONTENT_MCP__API_KEY` 同值，独立于上游 `APISIX_MCP_KEY`）；
  - 动态 Key 校验：`CONTENTMCP__KEYSERVICE__URL=http://app-admin:8016`；`CONTENTMCP__KEYSERVICE__API_KEY` 映射 Secret `MCP_KEY_VERIFY_KEY`（optional；空 = 动态校验禁用，仅接受旧静态 key）；动态 Key 支持 `service` / `external` / `third_party`（后者按请求 `X-Uid` 代表用户）；同端口 `POST /mcp/keys/verify` 供内部与第三方凭据自检（普通 JSON，共用 `/mcp` 鉴权链）；
  - `CONTENTMCP__SERVER__TLS__ENABLED=false`、`CONTENTMCP__SERVER__TLS__CERT_FILE=/app/certs/server.crt`、`KEY_FILE=/app/certs/server.key`；
  - 日志默认 `both`、`logs/app-content-mcp.log`（代码默认；K8s 未再显式注入）；
  - 可选外部 Bearer 工具白名单 `CONTENTMCP__SERVER__BEARER_ALLOWED_TOOLS`（默认空 = 全部 12 工具；**当前 K8s 清单未注入**，需要时在清单中自行添加该 env；`deploy/docker/38` 已注入）；注意它只约束 tools，不约束 board resources。
- 挂载：`logs` emptyDir→`/app/logs`；`tls` Secret `app-content-mcp-certs`（optional）→`/app/certs`（只读）。
- 探针：startup/readiness/liveness `GET /health`（8019；5s×12 / 10s / 30s）。
- 资源：requests 50m/128Mi，limits 500m/256Mi。

## 3. 部署步骤

```bash
# 前置：mindbase-env（必需 APISIX_MCP_KEY、CONTENT_MCP_SERVICE_KEY；可选 CONTENT_MCP_AUTH_TOKEN/CONTENT_MCP_UID）；APISIX Ready
kubectl apply -k deploy/k8s
kubectl -n mind-base rollout status deploy/app-content-mcp --timeout=180s
```

## 4. 验证

```bash
kubectl -n mind-base get deploy,pod -l app=app-content-mcp -o wide
kubectl -n mind-base logs deploy/app-content-mcp --tail=100
kubectl -n mind-base port-forward svc/app-content-mcp 8019:8019 &
curl -fsS http://127.0.0.1:8019/health
# 通过 app-ts 的工具调用验证 board/note/quiz 工具与 12 工具面
```

期望：Pod Ready；`/health` 200；日志无 APISIX/上游连接错误、无 401（key 不一致）；app-ts 的 `list_boards/get_board` 等工具可用。

## 5. 开启 TLS（跨主机/外部 MCP 客户端）

1. 准备 `secrets/certs/app-content-mcp/` 证书并创建 Secret `app-content-mcp-certs`（见 [../02-secrets-and-configmaps.md](../02-secrets-and-configmaps.md)）；
2. 将 `app-content-mcp.yaml` 的 `CONTENTMCP__SERVER__TLS__ENABLED` 改为 `"true"`，并同步 APISIX/调用方使用 HTTPS；
3. apply 并滚动重启，验证 `curl -kfsS https://127.0.0.1:8019/health`；
4. 跨主机暴露时注意 NetworkPolicy/入口限制；默认 TLS 关闭仅适合集群内 HTTP。

## 6. 扩缩容、升级与排障

- **扩缩容**：无状态，可水平扩；每个副本经 APISIX 调上游，注意上游 APISIX 与后端连接；无 PDB。
- **升级/回滚**：固定镜像 tag；工具契约/参数冻结（12 工具），改工具需同步 app-ts wrapper；升级前确认 APISIX 路由模板。
- **Init 卡住**：APISIX 未 Ready/Service 不可解析；先确保 `svc/apisix` 存在。
- **401/403**：Secret `APISIX_MCP_KEY` 与 APISIX consumer `internal_mcp`、本服务 `UPSTREAM__API_KEY` 一致；`CONTENT_MCP_SERVICE_KEY` 与本服务 `SERVICE_API_KEY`、app-ts `CONTENT_MCP__API_KEY` 一致（两组 key 相互独立）；管理台动态 Key 还需 `MCP_KEY_VERIFY_KEY` 与本服务 `CONTENTMCP__KEYSERVICE__API_KEY` 一致、能访问 `CONTENTMCP__KEYSERVICE__URL`（K8s 为 `http://app-admin:8016`），且 app-admin `security.ip_allowlist` 允许本服务 Pod 网段；若同时出现会员查询 403，先排查三 consumer key 重复（`internal_mcp` 覆盖 `internal`，见 [../05-troubleshooting.md](../05-troubleshooting.md)）；外部 Bearer 模式检查 `CONTENT_MCP_AUTH_TOKEN` 与 `AUTH_TOKEN` 一致；服务模式请求头 `apikey` + `X-Uid`。
- **工具调用 502/超时**：上游 app-content/app-user 不可达、APISIX 路由/HTTPS 握手问题；看 APISIX 与 app-content 日志；`UPSTREAM__BASE_URL` 必须为 HTTP `http://apisix:9080`（K8s）。APISIX→app-content 上游 HTTPS 当前仅加密、不校验证书，不要以 `dev-ca.crt` 为校验锚排查（见 [../05-troubleshooting.md](../05-troubleshooting.md)）。
- **日志权限**：Pod 用 65532/fsGroup；日志卷为 emptyDir，确保 `/app/logs` 可写（清单已设）；保留 `CONTENTMCP__LOG__OUTPUT` 默认 both。
