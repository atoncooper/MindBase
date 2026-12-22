# 部署、初始化与验收

> 前置：[01-prerequisites.md](01-prerequisites.md)、[02-secrets-and-configmaps.md](02-secrets-and-configmaps.md)。

> **最快路径**：`bash deploy/k8s/bootstrap.sh` 一次性完成下文的准备与应用（默认最小部署，不含沙箱；`--with-sandbox` 含沙箱，`--database-node <node>` 多节点指定数据节点，`--wait` 等待就绪）。以下为手工路径与验收步骤。

## 1. 部署顺序

先选择运行方式，再渲染清单。默认包含 `app-sandbox`，其初始化容器会等待 OpenSandbox。

- **启用沙箱**时，按[运行时安装指南](components/opensandbox.md)完成安装，确认 `mind-base` 下已有 `opensandbox-api-key`。已安装时复用原有密钥。
- **禁用沙箱**时，直接应用最小 overlay：`kubectl apply -k deploy/k8s-overlays/minimal`（不含 `app-sandbox`、`app-ts SANDBOX__ENABLED=false`）；`bootstrap.sh` 默认就是它。手工修改 base 时则从 [kustomization.yaml](../../deploy/k8s/kustomization.yaml) 移除 `30-apps/app-sandbox.yaml` 并把 [app-ts 清单](../../deploy/k8s/30-apps/app-ts.yaml) 的 `SANDBOX__ENABLED` 改为 `"false"`。跳过后文涉及沙箱的检查。
- **使用集群内 AI 网关**时，先启用 `30-apps/higress.yaml` 资源。外部网关请按[网关配置](components/higress.md)指定可达地址。

```bash
kubectl config current-context
kubectl -n mind-base get secret mindbase-env openresty-tls apisix-tls app-pay-tls app-board-certs postgres-tls api-key-encryption-key
kubectl -n mind-base get configmap mysql-init-sql apisix-config openresty-conf openresty-lua mysql-conf mongo-conf redis-conf postgres-conf
kubectl get nodes -L kubernetes.io/hostname
kubectl get nodes -l mindbase.io/database=true
kubectl kustomize deploy/k8s | grep '^kind:' | sort | uniq -c
```

如果数据节点没有 `mindbase.io/database=true` 标签，先按[节点分工](04-operations.md) §2 打标签（或让 `bootstrap.sh` 自动完成）。确认上下文、依赖和渲染结果后再应用。

```bash
kubectl apply -k deploy/k8s
kubectl -n mind-base get pods,pvc
```

清单内 initContainer 会等待依赖（MySQL/Redis/Mongo/Postgres/MinIO/app-cloud/app-user/opensandbox-server 等）；首次启动 MySQL 初始化、PostgreSQL initdb、app-pay Flyway 可能需要数分钟。

## 2. 等待与检查状态

```bash
kubectl -n mind-base get pods -o wide
kubectl -n mind-base get svc,pvc
kubectl -n mind-base get events --sort-by=.lastTimestamp | tail -30

# 按实际部署的资源逐个检查，超时后先排查该工作负载
(
  set -e
  for kind in statefulset deployment; do
    resources=$(kubectl -n mind-base get "$kind" -o name)
    for resource in $resources; do
      kubectl -n mind-base rollout status "$resource" --timeout=300s
    done
  done
)
```

期望：所有 Pod `Running`/`Ready`；`mysql/app-pay-mysql/mongo/redis/postgres/minio` 全部 6 个数据 StatefulSet 各 1/1（即 6/6）；`app-cloud` 2 副本；`apisix`/`openresty` 2 副本；PVC 全部 Bound；base 部署时 `app-sandbox` 在 OpenSandbox 就绪后 Ready（最小部署不含 `app-sandbox`）。若数据 Pod 长时间 Pending，先查数据节点是否已打 `mindbase.io/database=true` 标签（[04-operations.md](04-operations.md) §2）。

## 3. 组件健康检查（port-forward）

| 组件 | 命令 | 期望 |
|---|---|---|
| OpenResty | `kubectl -n mind-base port-forward svc/nginx 8080:80` → `curl -fsS http://127.0.0.1:8080/_edge/health` | 200（或按 nginx 健康路径） |
| frontend | `kubectl -n mind-base port-forward svc/frontend 3000:3000` → `curl -I http://127.0.0.1:3000/` | 200/3xx 页面 |
| APISIX | `kubectl -n mind-base port-forward svc/apisix 9080:9080` → `curl -s -o /dev/null -w "%{http_code}" http://127.0.0.1:9080/` | 404/401 等网关响应（非连接拒绝） |
| app-ts | `kubectl -n mind-base port-forward svc/app-ts 8000:8000` → `curl -fsS http://127.0.0.1:8000/health` | 200 JSON |
| app-user | `kubectl -n mind-base port-forward svc/app-user 8006:8006` → `curl -fsS http://127.0.0.1:8006/health` | 200 |
| app-cloud | `kubectl -n mind-base port-forward svc/app-cloud 8007:8007` → `curl -fsS http://127.0.0.1:8007/health` | 200 |
| app-content | `kubectl -n mind-base port-forward svc/app-content 8004:8004` → `curl -kfsS https://127.0.0.1:8004/health` | 200（HTTPS） |
| app-content-mcp | `kubectl -n mind-base port-forward svc/app-content-mcp 8019:8019` → `curl -fsS http://127.0.0.1:8019/health` | 200 |
| app-pay | `kubectl -n mind-base port-forward svc/app-pay 8002:8002` → `curl -kfsS https://127.0.0.1:8002/health` | 200（HTTPS；DB 可用） |
| app-admin | `kubectl -n mind-base port-forward svc/app-admin 8016:8016` → `curl -fsS http://127.0.0.1:8016/health` | 200 |
| app-sandbox | `kubectl -n mind-base port-forward svc/app-sandbox 8017:8017` → `curl -fsS http://127.0.0.1:8017/health && curl -fsS http://127.0.0.1:8017/ready` | 200；ready 返回依赖可用 |
| MinIO | `kubectl -n mind-base port-forward svc/minio 9000:9000` → `curl -fsS http://127.0.0.1:9000/minio/health/live` | 200 |
| OpenSandbox | `kubectl -n opensandbox-system port-forward svc/opensandbox-server 8080:80` → `curl -fsS http://127.0.0.1:8080/health` | 200 |

日志排查：`kubectl -n mind-base logs deploy/<name> --tail=100`；`kubectl -n mind-base describe pod/<pod>`；`kubectl -n mind-base get events --sort-by=.lastTimestamp`。

## 4. 入口、DNS、TLS 与首次登录

1. 确认 `kubectl -n mind-base get svc nginx` 的 `EXTERNAL-IP`；DNS A 记录指向该 IP（或云 LB），等待生效。
2. 用正式证书替换 `openresty-tls`（SAN 含域名），重启 `deploy/openresty`；如用自签证书，浏览器首次需信任或仅用 `curl -k` 验证。
3. 打开 `https://<域名>/`；用户端无内置账号，需按 [app-user.md](components/app-user.md) 配置 `EMAIL__API_KEY`（或 Google 登录）。
4. 管理台：`frontend-admin` 不在 K8s 清单内；本地 `cd frontend-admin && pnpm dev`（或单独部署静态站点）后将 API 代理到 `kubectl -n mind-base port-forward svc/app-admin 8016:8016`。用 `admin` / `.env` 的 `APPADMIN__SEED__PASSWORD` 登录（该值必须显式设置；缺失/为空时 app-admin-api 启动自检失败），首登强制改密。
5. 支付宝：按 [app-pay.md](components/app-pay.md) 配置 `ALIPAY_*`；生产网关在 `application-docker.yaml`，沙箱环境改该配置或通过显式 env 覆盖。
6. 分享链接/回调地址：设置 `SHARE_DOMAIN`（以及需要时的 `SHARE_PUBLIC_IP`）到 `mindbase-env` 并重启 `frontend`；`NEXT_PUBLIC_API_URL` 是构建期变量，需按 [frontend.md](components/frontend.md) 重建镜像。

## 5. 端到端验收清单

- [ ] 入口可打开；`https://<域名>/` 首页正常；80→443 强制跳转已配置（生产必需，见 [components/openresty.md](components/openresty.md) §5）。
- [ ] 用户注册/登录（邮箱验证码或 Google）；登录态在刷新后保持。
- [ ] 云盘：上传文档 → 解析/向量化 → 状态 done；AI 对话带引用来源。
- [ ] MCP OAuth 2.1（启用时）：按 [mcp-oauth.md](../architecture/mcp-oauth.md) 在 `.env` 设置完整 5 项 `MCP_OAUTH_*` 公开 URL、重建 `mindbase-env` 并重启 app-user/app-content-mcp 后，`curl -fsS https://<域名>/.well-known/oauth-authorization-server`、`curl -fsS https://<域名>/.well-known/oauth-protected-resource` 返回 JSON，且未带凭据的 `curl -i https://<域名>/mindbase/api/v1/mcp` 返回 401 + `WWW-Authenticate: Bearer resource_metadata="https://<域名>/.well-known/oauth-protected-resource"`；同意页 `/oauth/authorize` 可登录并授权。
- [ ] MCP 个人 API Key（启用时）：登录用户端打开 `/mcp/keys`（或 `/mcp` 页「我的访问密钥」）可创建/列出/轮换/撤销仅代表本人的 Key（创建/轮换明文只显示一次）；用 `Authorization: Bearer <key>`（不需要 `X-Uid`）调 `/mindbase/api/v1/mcp` 的 `tools/list` 成功；`POST /mindbase/api/v1/mcp/keys/verify` 返回 `callerType=external`、`callerName=personal`、`uid=本人`；管理台「MCP Key」页可见该 Key（`ownerUid` 仅在 API view 中，页面以 `callerName=personal`/boundUid/createdBy 识别）；未配置 `MCP_KEY_USER_MANAGE_KEY` 时该页 503「功能未启用」，不影响管理台 Key 与 OAuth；
- [ ] 笔记/思维导图/白板/测验：创建、保存、分享、受控预览（app-admin）。
- [ ] 管理台：改密、分享审核、支付运营（若启用支付）、沙箱管理（若启用沙箱）。
- [ ] AI 网关：`kubectl -n mind-base logs deploy/app-ts` 可见模型调用成功；AI 失败时先查网关地址/key。
- [ ] 沙箱：`install.sh --smoke` 或执行 `kubectl -n mind-base apply -f deploy/k8s/40-sandbox/manifests/smoke-test-job.yaml`，Job 成功且日志含 `sandbox smoke OK`。
- [ ] app-pay：`/health` 200；创建测试订单/回调链路（测试环境用 `--profile pay-test` 或管理台按需验证）。
- [ ] 重启演练：`kubectl -n mind-base delete pod -l app=app-cloud`（逐个）观察自动恢复；数据库 PVC 保留。
- [ ] 备份演练：按 [04-operations.md](04-operations.md) 做一次数据库/Secret 备份与恢复验证。

## 6. 首次部署常见顺序问题

- **app-admin 一直 Init**：等 `app-cloud` Service 可解析/端口监听（init 查 `nc -z app-cloud 8007`）；先确认 app-cloud Running。
- **app-sandbox 一直 Init**：等 `opensandbox-server.opensandbox-system:80`；先安装 OpenSandbox，或改用最小 overlay（`kubectl apply -k deploy/k8s-overlays/minimal`，不含 app-sandbox 且 app-ts `SANDBOX__ENABLED=false`；`bootstrap.sh` 默认即此）。
- **app-ts 一直 Init**：等待 mongo/redis/minio/postgres/app-user；若 postgres 证书/初始化慢，看 `kubectl -n mind-base logs statefulset/postgres`。
- **APISIX 起不来**：`kubectl -n mind-base logs deploy/apisix` 查看渲染占位符是否缺失（`APISIX_CONSUMER_KEY` 等 Secret 键）；确认 `apisix-config` 与 `apisix-tls` 存在。
- **OpenResty 起不来/5xx**：确认 `openresty-conf`/`openresty-lua`/`openresty-tls` 存在；`nginx.conf` 中上游名与 Service 名一致；initContainer 等 frontend/app-ts/apisix/minio。
- **前端 API 404/跨域**：K8s 内网 API 走 OpenResty→APISIX；检查 `frontend` 构建参数 `NEXT_PUBLIC_API_URL`/`NEXT_PUBLIC_API_PREFIX`/`NEXT_PUBLIC_APISIX_HOST`。
