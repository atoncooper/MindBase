# OpenResty 入口（Service `nginx`）部署

> 清单：[`deploy/k8s/30-apps/openresty.yaml`](../../../deploy/k8s/30-apps/openresty.yaml)。Service 名保留为 `nginx`（集群内引用与入口约定），实际 workload 是 Deployment `openresty`。

## 1. 作用与依赖

唯一公网入口：TLS 终止（80/443）、路由（页面/API/分享页/对象代理/媒体）、页面/媒体/HLS 缓存与 token 校验；Service `nginx` 类型 `LoadBalancer`，外部 IP 由 MetalLB 或云 LB 提供。

依赖：ConfigMap `openresty-conf`（`nginx.conf`、`locations.conf`、`public-page-cache.conf`）、`openresty-lua`（`openresty/lua` 目录）；Secret `openresty-tls`（`fullchain.pem`、`privkey.pem`、`dev-ca.crt`）；上游 Service `frontend`、`app-ts`、`apisix`、`minio`；Redis（HLS token）；`PURGE_TOKEN`（可选）。

## 2. 清单与资源

- Service `nginx`：`type: LoadBalancer`，80/443 → 容器 80/443；由 MetalLB 分配 EXTERNAL-IP（或云 LB/NodePort 替代）。
- Deployment `openresty`：**2 副本** + PDB `minAvailable: 1`；`topologySpreadConstraints`；`revisionHistoryLimit: 3`；镜像 `openresty/openresty:1.27.1.2-alpine`（`IfNotPresent`）。
- initContainer `wait-upstreams`（busybox:1.36）：等 `frontend:3000`、`app-ts:8000`、`apisix:9080`、`minio:9000`。
- 启动命令：读 `/etc/resolv.conf` 的 nameserver，把 `nginx.conf` 中 compose 的 `127.0.0.11` 替换为集群 DNS，再以 `/tmp/nginx.conf` 启动 OpenResty；创建 `/var/cache/openresty`。
- env：`PURGE_TOKEN`（Secret optional）、`HLS_REDIS_HOST=redis`、`HLS_REDIS_PORT=6379`、`HLS_REDIS_DB=1`、`HLS_REDIS_PASSWORD`（Secret `REDIS_PASSWORD` optional）。
- 挂载：`nginx.conf`→`/usr/local/openresty/nginx/conf/nginx.conf`；`locations.conf`→`/etc/openresty/locations.conf`；`public-page-cache.conf`→`/etc/openresty/public-page-cache.conf`；`openresty-lua`→`/etc/openresty/lua`；`openresty-tls`→`/etc/openresty/certs`；`certbot-www`、`cache` 为 emptyDir（per-pod 缓存）。
- 探针：startup `GET /_edge/health`（HTTP 80，5s×6）、readiness 同路径（10s）、liveness TCP 80（30s）。
- 资源：requests 100m/128Mi，limits 500m/512Mi。

## 3. 部署步骤

```bash
# 前置 ConfigMap/Secret（详见 ../02-secrets-and-configmaps.md）
kubectl -n mind-base create configmap openresty-conf \
  --from-file=nginx.conf=openresty/nginx.conf \
  --from-file=locations.conf=openresty/locations.conf \
  --from-file=public-page-cache.conf=openresty/public-page-cache.conf
kubectl -n mind-base create configmap openresty-lua --from-file=openresty/lua
kubectl -n mind-base create secret generic openresty-tls \
  --from-file=fullchain.pem=secrets/certs/openresty/fullchain.pem \
  --from-file=privkey.pem=secrets/certs/openresty/privkey.pem \
  --from-file=dev-ca.crt=secrets/certs/openresty/dev-ca.crt

kubectl apply -k deploy/k8s
kubectl -n mind-base rollout status deploy/openresty --timeout=180s
kubectl -n mind-base get svc nginx -w    # 等 EXTERNAL-IP
```

## 4. 验证

```bash
kubectl -n mind-base get deploy,pod,svc -l app=openresty -o wide
kubectl -n mind-base logs deploy/openresty --tail=80
kubectl -n mind-base port-forward svc/nginx 8080:80 &
curl -fsS http://127.0.0.1:8080/_edge/health
curl -kI https://<EXTERNAL-IP>/            # 或使用已解析域名
curl -fsS http://127.0.0.1:8080/mindbase/api/v1/...   # 需要业务鉴权时看 401/200
```

## 5. TLS、域名与缓存

- **TLS**：`openresty-tls` 的 `fullchain.pem`/`privkey.pem` 必须匹配业务域名；生产替换为正式证书，保留 `dev-ca.crt` 供内部信任；替换后 `rollout restart deploy/openresty`。
- **DNS**：A 记录指向 `svc/nginx` 的 EXTERNAL-IP；前端/分享/回调/支付 notify 域名与 `SHARE_DOMAIN`、`GOOGLE__REDIRECT_URI`、`ALIPAY_NOTIFY_URL` 等保持一致。
- **80/443**：清单同时暴露 80/443；生产按需在 OpenResty 配置中强制 80→443 跳转（注意分享页/健康检查兼容）。
- **缓存**：主缓存是 per-pod emptyDir（Pod 重建即清空），可重建；HLS token 校验使用 Redis（K8s 6379/DB1 回退 db0）；`PURGE_TOKEN` 为空时 `/_purge` 禁用。
- **修改配置**：改 `openresty/` 源文件 → 重建 ConfigMap → 重启 Deployment；`nginx.conf` 中上游名与 K8s Service 名需一致。

## 6. 扩缩容、升级与排障

- **扩缩容**：入口无状态，可增加副本；LoadBalancer 分发；PDB 保证节点维护时至少 1 副本；注意 per-pod 缓存命中率。
- **升级**：固定镜像 tag；`kubectl apply -k` 滚动；升级前备份/记录配置；改 configmap 后滚动重启。
- **Init 卡住**：上游（frontend/app-ts/apisix/minio）未就绪；按依赖顺序先启动数据层/业务服务。
- **502/无法解析上游**：看 logs（resolver 替换是否成功、集群 DNS 是否可达）；`kubectl -n mind-base get svc` 确认 Service/端口；`wait-upstreams` 已保证初始可达，运行期需检查 Service Endpoints。
- **入口无 EXTERNAL-IP**：MetalLB/云 LB 问题（见 [../01-prerequisites.md](../01-prerequisites.md)）。
- **HLS 403**：确认 OpenResty `HLS_REDIS_PORT=6379`、Redis 密码/DB、app-cloud 的 `REDIS__URL` 指向同一 Redis、nginx 配置时间/签名。
