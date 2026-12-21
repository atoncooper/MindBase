# 前置条件：集群、节点、镜像与网络

> 对应清单：[`deploy/k8s/`](../../deploy/k8s/README.md)。完成本页后再创建 Secret/ConfigMap。

## 1. 集群与工具

| 项 | 要求 | 检查 |
|---|---|---|
| Kubernetes | ≥ 1.28（清单使用 kustomize `components`、PDB `policy/v1`、HPA `autoscaling/v2`） | `kubectl version --client` |
| kustomize | `kubectl` 内置即可（`kubectl apply -k`）或独立 `kustomize` | `kubectl kustomize deploy/k8s >/dev/null` |
| CoreDNS | 正常解析 Service 短名与 `*.svc.cluster.local` | `kubectl -n kube-system get pods` |
| StorageClass | 至少一个默认 SC，或为各 PVC 指定 `storageClassName` | `kubectl get storageclass` |
| Metrics Server | 可选；`app-cloud` HPA 生效前提 | `kubectl -n kube-system get deploy metrics-server` |
| Helm 3 + git | **仅安装 OpenSandbox 时需要**；脚本从上游 release checkout chart | `helm version`、`git --version` |
| MetalLB | 裸集群需要；云集群可用云 LB | `kubectl -n metallb-system get pods` |
| 镜像仓库/网络 | 能拉取 `atoncooper/mind-base-*`、`mysql:8.4`、`mongo:7`、`redis:7-alpine`、`pgvector/pgvector:pg17`、`openresty/openresty:1.27.1.2-alpine`、`busybox:1.36`、OpenSandbox 镜像；离线环境先转存 | 节点 `crictl pull` 或私有仓库 |

## 2. 节点角色与容量

base 清单的数据层由 `components/node-split` 固定到带 label `mindbase.io/database=true` 的节点（见 [node-split patches](../../deploy/k8s/components/node-split/patches)）。首次部署前给选定的数据节点打这个标签即可，无需修改清单：`bash deploy/k8s/bootstrap.sh` 会自动完成（单节点默认选它；多节点用 `--database-node <node>`）。手工部署时执行 `kubectl label node <db-node> mindbase.io/database=true --overwrite`，否则 6 个数据 StatefulSet 会一直 Pending（详见 [04-operations.md](04-operations.md) §2）。

推荐最小拓扑：

| 角色 | 建议 | 运行内容 |
|---|---|---|
| control-plane | 1 台（可调度） | 入口、APISIX、应用、Higress |
| worker | 1–2 台 | OpenResty/APISIX/frontend/业务服务/沙箱控制层与 sandbox Pods |
| database1 | 1 台（独立磁盘） | mysql、app-pay-mysql、mongo、redis、minio、postgres（6 个 StatefulSet + PVC） |

- **资源下限参考**：应用 Pod requests 合计约 2–3 CPU / 3–4 GiB（不含 OpenSandbox）；数据层 requests 约 1 CPU / 2.5 GiB，但实际磁盘按 PVC：MySQL 10Gi + app-pay 10Gi + Postgres 20Gi + Mongo 10Gi + Redis 5Gi + MinIO 20Gi +（可选）Higress 5Gi。
- **OpenSandbox**：prod profile 控制面约 server 1×(1C/2G)、gateway 3×(0.5C/0.5G)、controller 2×(0.2C/0.25G)；`pool-python` 每个 sandbox Pod request 0.25C/256Mi、上限 2C/2Gi，`poolMax: 10` 时建议至少预留 2.5 CPU / 2.5 GiB 给 sandbox Pods。小集群用 `--profile dev`（详见 [components/opensandbox.md](components/opensandbox.md)）。
- **节点标签/污点**：数据节点必须带 label `mindbase.io/database=true`（只给一个节点打）；可选再打污点 `kubectl taint node <db-node> dedicated=database:NoSchedule --overwrite`；node-split patches 已带对应 toleration，无污点时 toleration 无副作用。应用节点无需打标签。
- **反亲和/拓扑**：`openresty`、`apisix`、`app-cloud`、OpenSandbox gateway/controller 已带 `topologySpreadConstraints`（`ScheduleAnyway`，节点不足时不阻塞）；多节点集群自动分散。

## 3. 镜像与版本固定

- 镜像 tag 与来源见各 `deploy/k8s/30-apps/*.yaml`；生产不要长期使用 `:latest`：在 [`deploy/k8s/kustomization.yaml`](../../deploy/k8s/kustomization.yaml) 取消注释 `images:` 块，改 `newTag` 或 `digest`（或直接改清单的 `image:`）。
- `imagePullPolicy: Always` 用于 `atoncooper/mind-base-*` 与 `minio:latest`/Higress latest；固定 digest 后建议改为 `IfNotPresent` 或保持 `Always` 由 registry digest 决定。
- 离线/私有仓库：把所有 `image:` 改成内部 registry 地址；OpenSandbox 通过 `values/opensandbox*.yaml` 的 image 配置或 `imagePullSecrets` 指定。
- 构建本地应用镜像（在仓库根）：

```bash
docker build -t atoncooper/mind-base-app-ts:latest -f app-ts/Dockerfile .
# 其余：app-go/app-user、app-cloud、app-content、app-content-mcp、app-admin、app-sandbox；
# app-pay：docker build -t atoncooper/mind-base-app-pay:latest app-pay；
# frontend：docker build -t atoncooper/mind-base-frontend:latest frontendv2
# 镜像推到集群可访问的仓库，或在各节点 docker load / ctr import。
```

## 4. 集群网络与端口

- **入口**：`Service nginx`（OpenResty）申请 `LoadBalancer`，外部 80/443 → Pod 80/443；DNS 指向 EXTERNAL-IP。
- **不需要也不应暴露**：MySQL/Mongo/Redis/Postgres/MinIO/APISIX/app-* Service 均为 ClusterIP；排障用 `kubectl -n mind-base port-forward`。
- **Pod 出网**：需要访问 AI 网关（Higress/外部）、Resend、Google OAuth、支付宝、镜像仓库、OpenSandbox registry 等；按集群网络策略放行。
- **Required DNS names / 内部地址**（清单已配置）：`mysql`、`app-pay-mysql`、`mongo`、`redis`、`minio`、`postgres`、`app-ts`、`app-user`、`app-cloud`、`app-content`、`app-content-mcp`、`app-pay`、`app-sandbox`、`apisix`、`frontend`、`nginx`、`higress`。
- **K8s 内网协议矩阵（目标拓扑）**：

> **拓扑适配已内置**：K8s 与 Compose 共用 `openresty/`、`apisix/` 源配置（按 Compose 的 HTTPS 内网编写），K8s 清单在运行时做定向改写，无需手工改共享配置：APISIX 通过 `APISIX_TOPOLOGY=k8s` 让 `render-config.sh` 把 app-ts/app-user/app-cloud 的 upstream scheme、主动健康检查类型与 forward-auth 地址改为 HTTP；OpenResty 在 Pod 启动脚本里把 `nginx.conf` 的 `frontend`/`minio`/`app-cloud`/`app-user` 上游改写为 K8s 的 HTTP 端口。其余上游（app-content、app-pay 为 HTTPS）不变。修改共享网关配置时请同时检查这两处改写（见 `apisix/render-config.sh`、`deploy/k8s/30-apps/openresty.yaml`）。下表是 K8s 当前拓扑。

| 调用方 → 被调方 | 协议/地址 | 说明 |
|---|---|---|
| OpenResty → frontend/apisix/minio | HTTP | nginx 反代；`MINIO_PROXY_DEST=http://nginx:80` |
| OpenResty → APISIX | HTTP/HTTPS | 与 OpenResty 配置一致 |
| APISIX → app-ts/app-user/app-cloud/app-admin? | HTTP（app-admin 不经 APISIX） | K8s 内部 HTTP 拓扑 |
| APISIX → app-content | HTTPS 8004 | TLS 加密，但当前**不校验证书**；`app-board-certs/dev-ca.crt` 只追加进 APISIX 的 cosocket trust store（`/tmp/ca-bundle.crt`），不是上游校验锚 |
| APISIX → app-pay | HTTPS 8002 | TLS 加密，但当前**不校验证书**；`upstream-app-pay` 未写 `tls` 块，主动探活 `https_verify_certificate: false` |
| app-ts → app-cloud/app-user/sandbox | HTTP（K8s 显式 env） | `APP_CLOUD__BASE_URL`、`APP_AUTH__BASE_URL`、`APP_USER_SETTINGS__BASE_URL`、`SANDBOX__BASE_URL` |
| app-user → APISIX/app-cloud | HTTP（K8s 显式 env） | `APPAUTH__APP_PAY__BASE_URL=http://apisix:9080`、`APPSETTINGS__APP_CLOUD__BASE_URL=http://app-cloud:8007` |
| app-cloud → app-ts/APISIX | HTTP（K8s 显式 env） | `APPCLOUD__APP_TS__BASE_URL=http://app-ts:8000`、`APPCLOUD__QUOTA__MEMBERSHIP_BASE_URL=http://apisix:9080/internal/pay` |
| app-admin → app-cloud/app-sandbox/APISIX | HTTP | `APPADMIN__CLOUD_REVIEW__BASE_URL`、`APPADMIN__SANDBOX_ADMIN__BASE_URL`、`APPADMIN__PAY__OPS__BASE_URL` |
| app-sandbox → MySQL/OpenSandbox | HTTP | `SANDBOX__RUNTIME__OPENSANDBOX__LIFECYCLE_BASE_URL`、`opensandbox-server` |
| app-cloud/app-ts/app-sandbox → MinIO | HTTP `http://minio:9000` | `MINIO__SECURE=false`（`mindbase-defaults`），见 [minio.md](components/minio.md) |

## 5. MetalLB（裸集群）

```bash
# 1) 安装 MetalLB 本体（版本按集群选择）
kubectl apply -f https://raw.githubusercontent.com/metallb/metallb/v0.14.9/config/manifests/metallb-native.yaml
# 2) 修改 deploy/k8s/metallb.yaml 的地址池为同 VPC 子网内未占用 IP，且不要包含节点 IP
kubectl apply -f deploy/k8s/metallb.yaml
# 3) 部署后确认入口拿到池内地址
kubectl -n mind-base get svc nginx
```

- 云厂商集群：直接用云 LB 时无需 MetalLB；若需固定内网 IP/外部 LB，可将 `Service nginx` 改 `NodePort` 或按云厂商注解配置。
- MetalLB L2 模式只对同子网客户端直接生效；公网入口建议用云 NLB/CLB 指向节点或配置 BGP。

## 6. 部署前检查脚本

```bash
kubectl version --client
kubectl get nodes -o wide
kubectl get storageclass
kubectl -n kube-system get pods | grep -E "coredns|metrics-server" || true
command -v helm || true
bash deploy/k8s/40-sandbox/preflight.sh   # 仅启用沙箱时；未设 OPENSANDBOX_API_KEY 会提示
```

完成本页后继续：[02-secrets-and-configmaps.md](02-secrets-and-configmaps.md)。
