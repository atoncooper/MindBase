# 部署、初始化与验收

> 前置：[01-prerequisites.md](01-prerequisites.md)、[02-secrets-and-configmaps.md](02-secrets-and-configmaps.md)。

## 1. 部署顺序

```bash
# 1) 前置 Secret/ConfigMap（02 文档）
kubectl -n mind-base get secret mindbase-env openresty-tls apisix-tls app-pay-tls app-board-certs postgres-tls api-key-encryption-key
kubectl -n mind-base get configmap mysql-init-sql apisix-config openresty-conf openresty-lua mysql-conf mongo-conf redis-conf postgres-conf

# 2) 需要沙箱时先安装 OpenSandbox（详见 components/opensandbox.md）
export OPENSANDBOX_API_KEY=$(openssl rand -hex 32)   # 保存；会写入两处 opensandbox-api-key Secret
bash deploy/k8s/40-sandbox/install.sh --profile dev   # 小集群；生产默认 prod；--dry-run 可先渲染

# 3) 预渲染并检查（不改变集群）
kubectl kustomize deploy/k8s >/tmp/mindbase-k8s.yaml
grep -E "^(kind:|  name:)" /tmp/mindbase-k8s.yaml | head -40

# 4) 应用 base 清单
kubectl apply -k deploy/k8s
kubectl -n mind-base get pods -w
```

清单内 initContainer 会等待依赖（MySQL/Redis/Mongo/Postgres/MinIO/app-cloud/app-user/opensandbox-server 等）；首次启动 MySQL 初始化、PostgreSQL initdb、app-pay Flyway 可能需要数分钟。

**不启用沙箱时**：在 apply 前注释 `deploy/k8s/30-apps/app-sandbox.yaml` 与 `30-apps/app-ts.yaml` 的 `SANDBOX__ENABLED=true`（改为 `false` 或删除该项），并把 `kustomization.yaml` 中 `30-apps/app-sandbox.yaml` 注释或保持但 app-sandbox init 会一直等 opensandbox-server 而 Pending/Init。推荐：改 `app-ts` 的 `SANDBOX__ENABLED=false` 且注释 `app-sandbox.yaml` 资源行。

**启用 Higress（集群内）**：取消 `deploy/k8s/kustomization.yaml` 中 `- 30-apps/higress.yaml` 注释后重新 apply；配置见 [components/higress.md](components/higress.md)。

## 2. 等待与检查状态

```bash
kubectl -n mind-base get pods -o wide
kubectl -n mind-base get svc,pvc
kubectl -n mind-base get events --sort-by=.lastTimestamp | tail -30

# 逐个 rollout（按依赖从数据层到应用）
kubectl -n mind-base rollout status statefulset/mysql statefulset/app-pay-mysql statefulset/mongo statefulset/redis statefulset/postgres statefulset/minio --timeout=300s
kubectl -n mind-base rollout status deploy/app-ts deploy/app-user deploy/app-cloud deploy/app-content deploy/app-content-mcp deploy/app-pay deploy/app-admin deploy/app-sandbox deploy/frontend deploy/apisix deploy/openresty --timeout=300s
```

期望：所有 Pod `Running`/`Ready`；`mysql/app-pay-mysql/mongo/redis/postgres/minio` 5/5；`app-cloud` 2 副本；`apisix`/`openresty` 2 副本；PVC 全部 Bound；`app-sandbox` 在 OpenSandbox 就绪后 Ready。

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
4. 管理台：`frontend-admin` 不在 K8s 清单内；本地 `cd frontend-admin && pnpm dev`（或单独部署静态站点）后将 API 代理到 `kubectl -n mind-base port-forward svc/app-admin 8016:8016`。用 `admin` / `.env` 的 `APPADMIN__SEED__PASSWORD` 登录，首登强制改密。
5. 支付宝：按 [app-pay.md](components/app-pay.md) 配置 `ALIPAY_*`；生产网关在 `application-docker.yaml`，沙箱环境改该配置或通过显式 env 覆盖。
6. 分享链接/回调地址：设置 `SHARE_DOMAIN`（以及需要时的 `SHARE_PUBLIC_IP`）到 `mindbase-env` 并重启 `frontend`；`NEXT_PUBLIC_API_URL` 是构建期变量，需按 [frontend.md](components/frontend.md) 重建镜像。

## 5. 端到端验收清单

- [ ] 入口可打开；`https://<域名>/` 首页正常；80→443 跳转按需配置。
- [ ] 用户注册/登录（邮箱验证码或 Google）；登录态在刷新后保持。
- [ ] 云盘：上传文档 → 解析/向量化 → 状态 done；AI 对话带引用来源。
- [ ] 笔记/思维导图/白板/测验：创建、保存、分享、受控预览（app-admin）。
- [ ] 管理台：改密、分享审核、支付运营（若启用支付）、沙箱管理（若启用沙箱）。
- [ ] AI 网关：`kubectl -n mind-base logs deploy/app-ts` 可见模型调用成功；AI 失败时先查网关地址/key。
- [ ] 沙箱：`install.sh --smoke` 或执行 `kubectl -n mind-base apply -f deploy/k8s/40-sandbox/manifests/smoke-test-job.yaml`，Job 成功且日志含 `sandbox smoke OK`。
- [ ] app-pay：`/health` 200；创建测试订单/回调链路（测试环境用 `--profile pay-test` 或管理台按需验证）。
- [ ] 重启演练：`kubectl -n mind-base delete pod -l app=app-cloud`（逐个）观察自动恢复；数据库 PVC 保留。
- [ ] 备份演练：按 [04-operations.md](04-operations.md) 做一次数据库/Secret 备份与恢复验证。

## 6. 首次部署常见顺序问题

- **app-admin 一直 Init**：等 `app-cloud` Service 可解析/端口监听（init 查 `nc -z app-cloud 8007`）；先确认 app-cloud Running。
- **app-sandbox 一直 Init**：等 `opensandbox-server.opensandbox-system:80`；先安装 OpenSandbox 或注释 app-sandbox + 关闭 app-ts `SANDBOX__ENABLED`。
- **app-ts 一直 Init**：等待 mongo/redis/minio/postgres/app-user；若 postgres 证书/初始化慢，看 `kubectl -n mind-base logs statefulset/postgres`。
- **APISIX 起不来**：`kubectl -n mind-base logs deploy/apisix` 查看渲染占位符是否缺失（`APISIX_CONSUMER_KEY` 等 Secret 键）；确认 `apisix-config` 与 `apisix-tls` 存在。
- **OpenResty 起不来/5xx**：确认 `openresty-conf`/`openresty-lua`/`openresty-tls` 存在；`nginx.conf` 中上游名与 Service 名一致；initContainer 等 frontend/app-ts/apisix/minio。
- **前端 API 404/跨域**：K8s 内网 API 走 OpenResty→APISIX；检查 `frontend` 构建参数 `NEXT_PUBLIC_API_URL`/`NEXT_PUBLIC_API_PREFIX`/`NEXT_PUBLIC_APISIX_HOST`。
