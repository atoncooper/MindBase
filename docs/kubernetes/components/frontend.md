# frontend（Next.js 用户端）部署

> 清单：[`deploy/k8s/30-apps/frontend.yaml`](../../../deploy/k8s/30-apps/frontend.yaml)。镜像构建自 `frontendv2/`（Next.js 16，App Router）。

## 1. 作用与依赖

用户端页面/SSR + 同源 `/minio-proxy` rewrite；不直接对公网暴露，由 OpenResty 反向代理（`frontend:3000`）。依赖 `nginx`（API/对象代理目标）与构建时写入的 public 变量。

## 2. 清单与资源

- Service `frontend`：ClusterIP，3000；Deployment `frontend`：1 副本；镜像 `atoncooper/mind-base-frontend:latest`（`Always`）；端口 3000。
- 可选 Secret 键经显式 `secretKeyRef` 注入：`SHARE_DOMAIN`、`SHARE_PUBLIC_IP`、`NEXT_PUBLIC_API_URL`；
- 显式 env：`NEXT_PUBLIC_APISIX_HOST=nginx:80`、`MINIO_PROXY_DEST=http://nginx:80`（server-side rewrite 使用）。
- 探针：startup/readiness `GET /`（5s×12 / 10s），liveness TCP 3000（30s）。
- 资源：requests 100m/256Mi，limits 500m/1Gi。
- **关键**：`NEXT_PUBLIC_API_URL`、`NEXT_PUBLIC_API_PREFIX`、`NEXT_PUBLIC_APISIX_HOST`、`MINIO_PROXY_DEST` 在**构建镜像时**写入客户端/服务端 bundle；运行期改 env 不会改变浏览器端 API 地址。

## 3. 构建镜像（重要）

```bash
# 在仓库根执行；按实际域名/前缀传 build args
docker build -t atoncooper/mind-base-frontend:<tag> \
  --build-arg NEXT_PUBLIC_API_URL=https://<你的域名> \
  --build-arg NEXT_PUBLIC_API_PREFIX=/mindbase/api/v1 \
  --build-arg NEXT_PUBLIC_APISIX_HOST=nginx:80 \
  --build-arg MINIO_PROXY_DEST=http://nginx:80 \
  frontendv2
# 推到集群可访问仓库，并更新 deploy/k8s/30-apps/frontend.yaml 的 image 或 kustomization images
```

- `NEXT_PUBLIC_API_PREFIX` 必须与 OpenResty/APISIX 的 edge 前缀一致（默认 `/mindbase/api/v1`）。
- 本地开发/Compose 的构建参数见 `frontendv2/Dockerfile`/`compose/apps.yml`；K8s 生产不要沿用 `https://localhost`。

## 4. 部署与验证

```bash
kubectl apply -k deploy/k8s
kubectl -n mind-base rollout status deploy/frontend --timeout=180s
kubectl -n mind-base port-forward svc/frontend 3000:3000 &
curl -I http://127.0.0.1:3000/
# 经入口验证
curl -kI https://<域名>/
```

期望：首页可打开；浏览器 Network 中 API 请求指向 `https://<域名>/mindbase/api/v1/...`（而非 localhost 或错误域名）；`/minio-proxy` 请求正常。

## 5. 域名、分享与配置

- 分享链接/展示域名：将 `SHARE_DOMAIN`（及需要时的 `SHARE_PUBLIC_IP`）加入 `mindbase-env` Secret 后重启 `frontend`（`share-base` 路由读取）；或改应用代码/配置后重建镜像。
- `NEXT_PUBLIC_API_URL` 若运行期通过 Secret 覆盖，只影响 server-side `resolveApiBase` 等逻辑，**浏览器 bundle 仍用构建值**；换域名必须重建镜像。
- `NODE_EXTRA_CA_CERTS` 已由 Dockerfile 固定；K8s 运行时若需要信任内部 CA，需挂载对应 CA 到该路径或使用公共 CA。

## 6. 扩缩容、升级与排障

- **扩缩容**：可扩副本（无状态）；需保证所有副本镜像构建参数一致；入口 LoadBalancer 分发。
- **升级**：固定镜像 tag/digest 后 `kubectl apply -k`；换域名/前缀必须重建镜像。
- **页面正常但 API 404/跨域/指向 localhost**：构建参数错误或旧镜像；重建并更新 image；检查 `NEXT_PUBLIC_API_URL`/`NEXT_PUBLIC_API_PREFIX`/`NEXT_PUBLIC_APISIX_HOST`。
- **/minio-proxy 失败**：`MINIO_PROXY_DEST=http://nginx:80` 与 OpenResty `/minio-proxy` 配置；MinIO 可用性。
- **分享链接域名错误**：`SHARE_DOMAIN`/`SHARE_PUBLIC_IP` 未设置或 Secret 未重建/未重启；或 OpenResty 域名证书不匹配。
