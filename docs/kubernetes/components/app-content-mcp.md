# app-content-mcp（内容域 MCP server）部署

> 清单：[`deploy/k8s/30-apps/app-content-mcp.yaml`](../../../deploy/k8s/30-apps/app-content-mcp.yaml)。实现：[app-go/app-content-mcp/README.md](../../../app-go/app-content-mcp/README.md)。

## 1. 作用与依赖

单一 MCP server（Go + mcp-go）：board 6 + note 4 + quiz 2 共 12 工具，单端口 8019。**入站路径并存**：① app-ts 仍经容器网络直连 `app-content-mcp:8019/mcp`（服务模式：`apikey` + `X-Uid`）；② 公开网关路径 `https://<origin>/mindbase/api/v1/mcp` 与 `/mindbase/api/v1/mcp/keys/verify`（OpenResty 精确 location → APISIX `mcp_public`，无 forward-auth、保留 `X-Uid`）→ 本服务，支持 API Key 与 **OAuth 2.1 Bearer**（`mbo_at_`，经 app-user `/oauth/introspect` 内省，`mcp:tool:*` scope）；③ 同端口 `POST /mcp/keys/verify` 凭据自检；OAuth 启用时 `/.well-known/oauth-protected-resource*` 也公开（→ APISIX `oauth_protected_resource_metadata`）。`/health`、`/metrics` 仍只在容器内网/回环，**不新增 APISIX/OpenResty 路由**。本服务再经 APISIX 内部 HTTP 上游访问 app-content（`/internal/{board,note,quiz}/*`）。依赖 APISIX Service（上游 `http://apisix:9080`）、分域 key `APISIX_MCP_KEY`（consumer `internal_mcp`，仅上游出站）与独立入站服务 key `CONTENT_MCP_SERVICE_KEY`（app-ts 服务模式）；动态 Key 校验依赖 app-admin 内部接口；OAuth 内省依赖 app-user（见下）。完整 OAuth 见 [docs/architecture/mcp-oauth.md](../../architecture/mcp-oauth.md)。

## 2. 清单与资源

- Service `app-content-mcp`：ClusterIP，8019；Deployment `app-content-mcp`：1 副本；镜像 `atoncooper/mind-base-app-content-mcp:latest`（`Always`）。
- Pod securityContext：`runAsNonRoot`、`65532:65532`、`fsGroup: 65532`；容器 drop ALL、`allowPrivilegeEscalation: false`。
- initContainer `wait-deps`（busybox）：等 `apisix:9080`。
- envFrom 仅 `mindbase-defaults`；显式 Secret/env：
  - `CONTENTMCP__UPSTREAM__BASE_URL=http://apisix:9080`；`CONTENTMCP__UPSTREAM__API_KEY` 直接 `secretKeyRef` 到 Secret 的 `APISIX_MCP_KEY`（required；不再映射共享 `APISIX_CONSUMER_KEY`）；`CONTENTMCP__UPSTREAM__UID`（Secret `CONTENT_MCP_UID`，optional，默认 0）；
  - `CONTENTMCP__SERVER__AUTH_TOKEN`（Secret `CONTENT_MCP_AUTH_TOKEN`，optional）；`CONTENTMCP__SERVER__SERVICE_API_KEY` 直接 `secretKeyRef` 到 `CONTENT_MCP_SERVICE_KEY`（required；与 app-ts `CONTENT_MCP__API_KEY` 同值，独立于上游 `APISIX_MCP_KEY`）；
  - 动态 Key 校验：`CONTENTMCP__KEYSERVICE__URL=http://app-admin:8016`；`CONTENTMCP__KEYSERVICE__API_KEY` 映射 Secret `MCP_KEY_VERIFY_KEY`（optional；空 = 动态校验禁用，仅接受旧静态 key）；动态 Key 支持内网 `service`（由可信服务传递 `X-Uid`），以及用户端 `/mcp/keys` 自助创建的个人 Key（`callerType=external`、`callerName=personal`、`boundUid=ownerUid=本人 uid`；校验链路不变，verify 返回体不含 `ownerUid`）；同端口 `POST /mcp/keys/verify` 供内部与第三方凭据自检（普通 JSON，共用 `/mcp` 鉴权链）；
  - **OAuth 2.1 RS**：`CONTENTMCP__OAUTH__INTROSPECTION_URL=http://app-user:8006/oauth/introspect`（K8s app-user 明文 HTTP；Compose 根栈为 https）、`CONTENTMCP__OAUTH__CLIENT_ID=mcp-resource-server`、`CONTENTMCP__OAUTH__CLIENT_SECRET` 映射 Secret `MCP_OAUTH_RESOURCE_SERVER_SECRET`（optional；为空 = OAuth 关闭，API Key 仍可用；须与 app-user `APPAUTH__MCP_OAUTH__RESOURCE_SERVER_CLIENT_SECRET` 同值）。**清单已可选映射** `CONTENTMCP__OAUTH__ISSUER` / `RESOURCE_URL` / `RESOURCE_METADATA_URL`（`MCP_OAUTH_ISSUER` / `MCP_OAUTH_RESOURCE_URL` / `MCP_OAUTH_RESOURCE_METADATA_URL` 的 optional `secretKeyRef` → `mindbase-env`）；缺失/为空时不注入，默认 `https://localhost` 系。**对外域名部署须在 `.env`/`.env.k8s` 同时设置完整 5 项**（含 app-user 的 API base / 同意页）并重建 Secret/Pod，与 app-user 的 issuer/resource 对齐、PRM 指向正式域名，并核对 `/.well-known/oauth-protected-resource*` 可经入口访问。启用时未带凭据的 `/mcp` 401 带 `WWW-Authenticate: Bearer resource_metadata="..."`；内省依赖失败返回 503（fail closed）；
  - `CONTENTMCP__SERVER__TLS__ENABLED=false`、`CONTENTMCP__SERVER__TLS__CERT_FILE=/app/certs/server.crt`、`KEY_FILE=/app/certs/server.key`；
  - 日志默认 `both`、`logs/app-content-mcp.log`（代码默认；K8s 未再显式注入）；
  - 可选外部 Bearer 工具白名单 `CONTENTMCP__SERVER__BEARER_ALLOWED_TOOLS`（默认空 = 全部 12 工具；**当前 K8s 清单未注入**，需要时在清单中自行添加该 env；`deploy/docker/38` 已注入）；注意它只约束 tools，不约束 board resources。
- 挂载：`logs` emptyDir→`/app/logs`；`tls` Secret `app-content-mcp-certs`（optional）→`/app/certs`（只读）。
- 探针：startup/readiness/liveness `GET /health`（8019；5s×12 / 10s / 30s）。
- 资源：requests 50m/128Mi，limits 500m/256Mi。

## 3. 部署步骤

```bash
# 前置：mindbase-env（必需 APISIX_MCP_KEY、CONTENT_MCP_SERVICE_KEY；可选 CONTENT_MCP_AUTH_TOKEN/CONTENT_MCP_UID）；APISIX Ready
# 可选 OAuth：在 .env/.env.k8s 提供 MCP_OAUTH_RESOURCE_SERVER_SECRET（与 app-user 同值）+ 完整 5 项 MCP_OAUTH_* 公开 URL（对外域名；缺省 https://localhost）；APISIX / OpenResty 使用含新路由的配置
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
# OAuth 启用时（经公开入口）：PRM 公开可读、未带凭据的 /mcp 返回 401 + WWW-Authenticate
curl -fsS https://<origin>/.well-known/oauth-protected-resource
curl -si -X POST https://<origin>/mindbase/api/v1/mcp -H 'Content-Type: application/json' -d '{}' | head -20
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
- **401/403**：Secret `APISIX_MCP_KEY` 与 APISIX consumer `internal_mcp`、本服务 `UPSTREAM__API_KEY` 一致；`CONTENT_MCP_SERVICE_KEY` 与本服务 `SERVICE_API_KEY`、app-ts `CONTENT_MCP__API_KEY` 一致（两组 key 相互独立）；动态 Key（管理台/内部签发与用户个人 Key）还需 `MCP_KEY_VERIFY_KEY` 与本服务 `CONTENTMCP__KEYSERVICE__API_KEY` 一致、能访问 `CONTENTMCP__KEYSERVICE__URL`（K8s 为 `http://app-admin:8016`），且 app-admin `security.ip_allowlist` 允许本服务 Pod 网段；若同时出现会员查询 403，先排查三 consumer key 重复（`internal_mcp` 覆盖 `internal`，见 [../05-troubleshooting.md](../05-troubleshooting.md)）；外部 Bearer 模式检查 `CONTENT_MCP_AUTH_TOKEN` 与 `AUTH_TOKEN` 一致；服务模式请求头 `apikey` + `X-Uid`。
- **OAuth 401/503/404**：先看 401 是否带 `WWW-Authenticate: Bearer resource_metadata=...`（带 = OAuth 已启用）。503 表示本服务调 `CONTENTMCP__OAUTH__INTROSPECTION_URL` 失败（超时/非 200/响应非法）：确认 app-user Ready、URL 协议正确（K8s 为 http）、`MCP_OAUTH_RESOURCE_SERVER_SECRET` 两端一致。401 检查 `CONTENTMCP__OAUTH__ISSUER`/`RESOURCE_URL` 与 app-user metadata/PRM 一致（默认 `https://localhost` 在正式域名下会导致 aud/iss 不符）、token 未过期、scope 含目标工具；无绑定 `client_credentials` token 还需 `X-Uid`。K8s 需在 `.env`/`.env.k8s` 设置完整 5 项 `MCP_OAUTH_*` 并重建 `mindbase-env`/Pod（缺失时默认 localhost）。404 PRM = OAuth 关闭（secret 为空）或 APISIX/OpenResty 未加载新路由；404 metadata = APISIX `oauth_as_metadata` 未渲染。详见 [../05-troubleshooting.md](../05-troubleshooting.md)。
- **工具调用 502/超时**：上游 app-content/app-user 不可达、APISIX 路由/HTTPS 握手问题；看 APISIX 与 app-content 日志；`UPSTREAM__BASE_URL` 必须为 HTTP `http://apisix:9080`（K8s）。APISIX→app-content 上游 HTTPS 当前仅加密、不校验证书，不要以 `dev-ca.crt` 为校验锚排查（见 [../05-troubleshooting.md](../05-troubleshooting.md)）。
- **日志权限**：Pod 用 65532/fsGroup；日志卷为 emptyDir，确保 `/app/logs` 可写（清单已设）；保留 `CONTENTMCP__LOG__OUTPUT` 默认 both。
