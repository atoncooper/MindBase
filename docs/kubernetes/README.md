# Kubernetes 部署（K8s）

> 本目录是 MindBase 的 Kubernetes 部署权威手册；清单实现位于 [`deploy/k8s/`](../../deploy/k8s/README.md)，每个组件的部署细节见 [`components/`](components/README.md)。
> 单机/Compose 部署见 [quick-start.md](../deploy/quick-start.md) 与 [standard.md](../deploy/standard.md)；多包交付见 [packages.md](../deploy/packages.md)。

## 1. 适用范围与部署入口

适用于 K8s ≥ 1.28、`kubectl`（内置 kustomize）与默认 StorageClass 可用的集群；镜像由 `atoncooper/mind-base-*` 与基础组件镜像组成。清单是 Compose 拓扑的等价移植：Service 名与 Compose 保持一致，默认 namespace 为 `mind-base`。

- **入口**：OpenResty，Service 名为 `nginx`（`type: LoadBalancer`，80/443）；无 Ingress；裸集群由 MetalLB（[`deploy/k8s/metallb.yaml`](../../deploy/k8s/metallb.yaml)）提供 EXTERNAL-IP。
- **业务网关**：APISIX standalone（ConfigMap `apisix-config` 启动时渲染，无 etcd/Admin API/Dashboard）；Service `apisix`（9080/9443）。
- **AI 网关**：Higress；默认清单注释掉（[`deploy/k8s/30-apps/higress.yaml`](../../deploy/k8s/30-apps/higress.yaml)），可接外部网关或取消注释在集群内启用。
- **沙箱**：控制层 `app-sandbox` 在 base 清单内；运行时 OpenSandbox 由 [`deploy/k8s/40-sandbox/install.sh`](../../deploy/k8s/40-sandbox/install.sh) 安装到 `opensandbox-system`/`opensandbox`。
- **管理台 UI**：base 清单只部署 `app-admin` API（8016）；`frontend-admin` 不在集群清单内（可使用本地 dev 或另行部署静态站点），见 [app-admin.md](components/app-admin.md)。
- **不内置**：备份、监控告警、NetworkPolicy、存储层 HA、cert-manager、Ingress Controller（入口用 LoadBalancer Service）。上线前按 [04-operations.md](04-operations.md) 补齐。

## 2. 拓扑与请求方向

```text
浏览器 / 移动端
  │  DNS → MetalLB EXTERNAL-IP（Service nginx:80/443）
  ▼
OpenResty（Deployment openresty，2 副本）
  ├── /            → frontend:3000（Next.js）
  ├── /mindbase/api/v1/* → APISIX:9080（业务网关）→ app-ts / app-user / app-cloud /
  │                          app-content / app-pay / app-sandbox / app-content-mcp
  ├── /minio-proxy/* → MinIO:9000
  └── HLS/媒体缓存（per-pod emptyDir + Redis token 校验）

APISIX ──► app-ts:8000 ──► app-cloud:8007 / app-user:8006 / app-content-mcp:8019
       ├─► app-cloud:8007 ──► app-ts:8000、APISIX→app-pay、MinIO、MySQL/Mongo/Redis
       ├─► app-content:8004（HTTPS）
       ├─► app-pay:8002（HTTPS，经 APISIX key-auth internal）
       └─► app-sandbox:8017 ──► opensandbox-server（lifecycle）──► sandbox Pods（Pool）

app-admin:8016（集群内直连 MySQL/app_pay；沙箱管理面直连 app-sandbox）
app-ts / app-cloud / app-user / app-* 等 ──► AI 网关（Higress 或外部）
数据层：MySQL / app-pay-mysql / MongoDB / Redis / PostgreSQL(pgvector) / MinIO
```

## 3. 组件索引

每个组件按“作用与依赖 → 清单/资源 → 配置 → 部署 → 验证 → 运维/排障”展开：

| 组件 | 清单 | 工作负载/副本 | Service:端口 | 文档 |
|---|---|---|---|---|
| 前置与节点 | — | — | — | [01-prerequisites.md](01-prerequisites.md) |
| Secret/ConfigMap | `deploy/k8s/kustomization.yaml` 等 | — | — | [02-secrets-and-configmaps.md](02-secrets-and-configmaps.md) |
| MySQL（主库） | `20-data/mysql.yaml` | StatefulSet ×1 | `mysql:3306`（headless） | [components/mysql.md](components/mysql.md) |
| app-pay MySQL | `20-data/mysql-extras.yaml` | StatefulSet ×1 | `app-pay-mysql:3306` | [components/app-pay-mysql.md](components/app-pay-mysql.md) |
| PostgreSQL + pgvector | `20-data/postgres.yaml` | StatefulSet ×1 | `postgres:5432` | [components/postgresql.md](components/postgresql.md) |
| MongoDB | `20-data/mongo.yaml` | StatefulSet ×1 | `mongo:27017` | [components/mongodb.md](components/mongodb.md) |
| Redis | `20-data/redis.yaml` | StatefulSet ×1 | `redis:6379` | [components/redis.md](components/redis.md) |
| MinIO | `20-data/minio.yaml` | StatefulSet ×1 | `minio:9000` | [components/minio.md](components/minio.md) |
| OpenResty 入口 | `30-apps/openresty.yaml` | Deployment ×2 + PDB | `nginx:80/443`（LB） | [components/openresty.md](components/openresty.md) |
| APISIX | `30-apps/apisix.yaml` | Deployment ×2 + PDB | `apisix:9080/9443` | [components/apisix.md](components/apisix.md) |
| Higress（可选） | `30-apps/higress.yaml` | Deployment ×1 + PVC | `higress:8080/8001` | [components/higress.md](components/higress.md) |
| frontend | `30-apps/frontend.yaml` | Deployment ×1 | `frontend:3000` | [components/frontend.md](components/frontend.md) |
| app-ts | `30-apps/app-ts.yaml` | Deployment ×1 | `app-ts:8000` | [components/app-ts.md](components/app-ts.md) |
| app-user | `30-apps/app-user.yaml` | Deployment ×1 | `app-user:8006` | [components/app-user.md](components/app-user.md) |
| app-cloud | `30-apps/app-cloud.yaml` | Deployment ×2 + HPA + PDB | `app-cloud:8007` | [components/app-cloud.md](components/app-cloud.md) |
| app-content | `30-apps/app-content.yaml` | Deployment ×1 | `app-content:8004`（HTTPS） | [components/app-content.md](components/app-content.md) |
| app-content-mcp | `30-apps/app-content-mcp.yaml` | Deployment ×1 | `app-content-mcp:8019` | [components/app-content-mcp.md](components/app-content-mcp.md) |
| app-pay | `30-apps/app-pay.yaml` | Deployment ×1 | `app-pay:8002`（HTTPS） | [components/app-pay.md](components/app-pay.md) |
| app-admin | `30-apps/app-admin.yaml` | Deployment ×1 | `app-admin:8016` | [components/app-admin.md](components/app-admin.md) |
| app-sandbox | `30-apps/app-sandbox.yaml` | Deployment ×1 + PDB | `app-sandbox:8017` | [components/app-sandbox.md](components/app-sandbox.md) |
| OpenSandbox 运行时 | `40-sandbox/` | Helm + Pool/PDB/NetworkPolicy | `opensandbox-system`/`opensandbox` | [components/opensandbox.md](components/opensandbox.md) |
| 节点分工 | `components/node-split/` | kustomize component | — | [04-operations.md](04-operations.md) |

## 4. 首次部署顺序

在仓库根目录执行以下只读检查。确认当前上下文指向目标集群，再创建资源。

```bash
kubectl config current-context
kubectl get nodes -L kubernetes.io/hostname
kubectl get storageclass
kubectl kustomize deploy/k8s | grep '^kind:' | sort | uniq -c
```

| 步骤 | 操作 | 继续前确认 |
| --- | --- | --- |
| 1 | 按[前置条件](01-prerequisites.md)准备镜像、存储、节点和入口地址 | 默认清单渲染出 6 个 StatefulSet 和 11 个 Deployment。核对 [node-split](../../deploy/k8s/components/node-split/kustomization.yaml) 中的数据节点约束 |
| 2 | 按[凭据与配置](02-secrets-and-configmaps.md)创建命名空间、Secret 和 ConfigMap | Redis 与 MongoDB 的连接协议符合目标集群，主密钥已有备份 |
| 3 | 确定 [OpenSandbox](components/opensandbox.md) 与 [Higress](components/higress.md) 的部署方式 | 默认包含沙箱控制层，需另装运行时或按下一章禁用。默认不包含 Higress，需配置可达的外部地址或启用集群内网关 |
| 4 | 按[部署与验收](03-deploy-and-verify.md)应用清单并等待就绪 | PVC 已绑定，入口地址已分配，完成[用户操作验收](../deploy/verification.md) |
| 5 | 按[运维手册](04-operations.md)准备备份、监控和回滚 | 已验证恢复流程并记录版本 |

**最快路径（推荐）**：完成[前置条件](01-prerequisites.md)的集群/镜像准备后，一条命令完成第 2–4 步：

```bash
bash deploy/k8s/bootstrap.sh                 # 最小部署（不含沙箱）
bash deploy/k8s/bootstrap.sh --with-sandbox  # 含沙箱（先安装 OpenSandbox，见 40-sandbox/README.md）
bash deploy/k8s/bootstrap.sh --database-node <node>  # 多节点集群指定数据层节点
```

脚本自动生成 `.env.k8s`（Redis 明文、Mongo 去 TLS）、检查/生成开发证书、创建全部 Secret/ConfigMap、给数据节点打 `mindbase.io/database=true` 标签并 `kubectl apply -k`。默认使用 `deploy/k8s-overlays/minimal`（不含 `app-sandbox`、`app-ts SANDBOX__ENABLED=false`）。下表保留手工路径，便于理解每一步。

已有集群升级请直接阅读第 5 步。不要重新生成数据库密码、主密钥或沙箱运行时密钥。工作负载未就绪时，先按[排障指南](05-troubleshooting.md)检查事件和初始化容器。

## 5. 环境变量与配置原则

K8s 与 Compose 使用同一套服务配置约定：

1. **`.env` 只放密钥/凭证/连接串**；非敏感配置在服务 YAML（镜像内嵌）或 K8s ConfigMap/清单字面量中。`.env.example` 是当前密钥清单。
2. **`mindbase-defaults` ConfigMap** 由 kustomize 生成，提供 Compose `${VAR:-default}` 对应的非敏感兜底值（用户名、库名、MinIO endpoint、内部 HTTP 地址等），通过 `configMapRef` 注入；**`mindbase-env` Secret** 来自 `.env`，由各组件清单按需显式 `secretKeyRef` 引用（**不再整包 `envFrom`**，未映射的旧 `.env` 键不会进入容器、也不会覆盖默认值）。
3. **Secret 键与派生值都在 `env:` 显式声明**：派生 DSN、容器内文件路径、K8s 内网 HTTP 地址、以及必须和 Secret 键名不同的映射，都写在组件清单的 `env:` 中。`$(VAR)` 只能引用同一 `env:` 列表里先出现的变量，不能引用 envFrom 的变量。
4. **镜像内默认值也可改**：`app-go/*/default.yaml`、`app-ts/config/default.yaml`、`app-pay/.../application-docker.yaml` 随镜像打包；改这些文件需要重建镜像，改 Secret/ConfigMap 只需重启相关 Pod。
5. 当前 K8s 的显式 env 清单与用途见 [02-secrets-and-configmaps.md](02-secrets-and-configmaps.md) 与各组件文档；新增/修改清单时同步更新本目录对应页面。

## 6. 入口、域名、TLS 与 AI 网关

- **入口 IP**：`kubectl -n mind-base get svc nginx` 等待 `EXTERNAL-IP`；安装 MetalLB 后应用 [`metallb.yaml`](../../deploy/k8s/metallb.yaml) 并改地址池。云集群可直接用云 LB 替代。
- **DNS**：把业务域名 A 记录指向 EXTERNAL-IP；`SHARE_DOMAIN`/`SHARE_PUBLIC_IP` 可通过 `mindbase-env` 覆盖（frontend 显式读取可选 Secret 键），并确保分享/回调地址与域名一致。
- **TLS**：替换 `openresty-tls`（入口）、`apisix-tls`（APISIX 9443）、`app-board-certs`（app-content）、`postgres-tls`（PostgreSQL）、`app-pay-tls`（app-pay，含 truststore.p12）、可选 `app-content-mcp-certs`。生产用正式证书，保留内部 `dev-ca.crt` 信任链；替换 Secret 后滚动重启对应 Deployment（见 [02](02-secrets-and-configmaps.md)）。
- **生产 80→443**：清单同时暴露 80/443；生产必须按 [components/openresty.md](components/openresty.md) §5 在 OpenResty 配置中强制 80→443 跳转（保留 ACME challenge 与健康检查路径），不要让明文 80 直接承载业务。
- **AI 网关二选一**：
  - **外部/独立 Higress（默认）**：`mindbase-defaults` 的 `AI_GATEWAY__BASE_URL` 是 `http://higress:8080/v1`；app-ts/app-cloud 均把 Secret 同名键作为 optional 覆盖，因此在 `mindbase-env`/`.env.k8s` 设置外部地址后重启两者即可（或直接改 `mindbase-defaults`）。外部网关的消费者 key 与 Secret 的 `AI_GATEWAY__API_KEY` 一致。
  - **集群内 Higress**：取消 `deploy/k8s/kustomization.yaml` 中 `30-apps/higress.yaml` 的注释并 apply；`kubectl -n mind-base port-forward svc/higress 18081:8001` 配置 Provider、路由 `/v1` 与 `/api/v1`、consumer `mindbase-backend`；数据落 PVC `higress-data`。详见 [components/higress.md](components/higress.md)。
- **沙箱开关**：base 清单包含 `app-sandbox` 且 `app-ts` 默认 `SANDBOX__ENABLED=true`（`SANDBOX__BASE_URL=http://apisix:9080/internal/sandbox`）。`bootstrap.sh` 默认应用 `deploy/k8s-overlays/minimal`（不含 `app-sandbox`、`app-ts SANDBOX__ENABLED=false`）；启用沙箱时先安装 OpenSandbox，再用 `--with-sandbox`（或手工 `kubectl apply -k deploy/k8s`）。不要只删 `app-sandbox` 而仍让 `app-ts` 指向它。

## 7. 部署后验证、运维与排障

- 部署与端到端验收：[03-deploy-and-verify.md](03-deploy-and-verify.md)
- 节点分工、扩缩容、升级/回滚、备份、密钥轮换、监控：[04-operations.md](04-operations.md)
- 故障排查与已知限制：[05-troubleshooting.md](05-troubleshooting.md)
- WSL 实验集群（本机 libvirt 三 VM）企业级落地指导：[06-wsl-lab-enterprise-playbook.md](06-wsl-lab-enterprise-playbook.md)
- 清单实现说明：[`deploy/k8s/README.md`](../../deploy/k8s/README.md)；OpenSandbox 脚本说明：[`deploy/k8s/40-sandbox/README.md`](../../deploy/k8s/40-sandbox/README.md)

## 8. 与其他文档的关系

- 部署文档包：[deploy/README.md](../deploy/README.md)、[quick-start.md](../deploy/quick-start.md)、[standard.md](../deploy/standard.md)、[packages.md](../deploy/packages.md)
- 架构/配置/TLS：[architecture.md](../architecture/architecture.md)、[configuration.md](../architecture/configuration.md)、[tls.md](../architecture/tls.md)
- 服务实现：[app-ts](../../app-ts/README.md)、[app-user](../../app-go/app-user/README.md)、[app-cloud](../../app-go/app-cloud/README.md)、[app-content](../../app-go/app-content/README.md)、[app-content-mcp](../../app-go/app-content-mcp/README.md)、[app-pay](../../app-pay/README.md)、[app-admin](../../app-go/app-admin/README.md)、[app-sandbox](../../app-go/app-sandbox/README.md)
