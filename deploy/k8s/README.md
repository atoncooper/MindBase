# MindBase — Kubernetes 部署

本目录将 `docker-compose.yml` 的完整拓扑（2×MySQL、Redis、Mongo、PostgreSQL+pgvector、
MinIO、frontend、APISIX（standalone）、Higress、OpenResty 入口（Service 名保留 `nginx`）、app-ts（AI 域）、app-go 四服务
（user/content/cloud/admin）、app-content-mcp（board+note+quiz 合并的单一 MCP）、
app-pay、app-admin（统一管理后台：分享审核 + 支付运营 + 沙箱 + 账户 + 审计，:8016 回环）、
app-sandbox（沙箱控制层））等价移植为 k8s 清单；OpenSandbox 运行时（lifecycle
server / controller / ingress-gateway / warm pool）见 [40-sandbox](40-sandbox/README.md)。

> B 站域已于 2026-12 移除：收藏夹、视频 ASR、视频向量化、知识图谱、知识盲区、收藏夹出题、定时出题全部下线；
> 图数据库、图谱服务、定时出题执行器及其专用 MySQL 不再部署。
> 云盘文档向量检索改用 **PostgreSQL 17 + pgvector**（`20-data/postgres.yaml`，库 `mind_base_ts`、
> 表 `cloud_drive_chunks`）；旧向量库与独立配置库已删除（APISIX 切 standalone）。
> 向量是派生数据：切换后由 app-cloud 的 `cloud_vector_tasks` 全量重灌。

> ⚠️ Python backend 已于 2026-10-06 退役（见 docs/archive/python-decommission.md）——
> 旧 `backend.yaml` 已删除，app-ts 沿用其 8000 端口与网关路由语义。

**核心设计：所有 Service 名称与 compose 服务名完全一致**
（`mysql`/`redis`/`mongo`/`postgres`/`minio`/`apisix`/`higress`/`nginx`（OpenResty 入口的 Service 名，实现为 Deployment/openresty）…），
因此 `.env` 里的连接串与 compose 的 environment 覆盖值**零改动**即可工作。

## 0. 前置要求

- Kubernetes ≥ 1.28，`kubectl` 已配置（kustomize 内置于 kubectl）；
- 默认 StorageClass 可用（StatefulSet/PVC 未指定 storageClassName，取默认）；
- 能拉取镜像：`atoncooper/mind-base-*`（含 `mind-base-minio`/`mind-base-certgen`，MinIO 上游已从
  Docker Hub 移除，见 scripts/minio.Dockerfile）、`pgvector/pgvector:pg17`、
  `mysql:8.4`、`mongo:7`、`redis:7-alpine`、
  `atoncooper/mind-base-apisix`（stock APISIX，standalone）、`openresty/openresty:1.27.1.2-alpine`（入口；须用 OpenResty，stock nginx 无法加载 lua 配置）、busybox、
  Higress all-in-one（国内集群直连阿里云仓库无压力；海外建议自行转存）。

## 1. 一次性创建 Secret（不进 git）

Secret 一律从本地文件生成，**清单里没有任何真实密钥**：

```bash
# ① 应用全部环境变量（= compose 的 env_file: .env，逐字等价）
kubectl -n mind-base create secret generic mindbase-env --from-env-file=.env

# ② OpenResty TLS + 内部上游信任锚（secrets/certs/openresty/ 已有开发证书；生产换正式证书后重跑）
#    dev-ca.crt 是 edge → APISIX:9443 / MinIO / frontend 的内网证书校验锚（proxy_ssl_verify on）
kubectl -n mind-base create secret generic openresty-tls \
  --from-file=fullchain.pem=secrets/certs/openresty/fullchain.pem \
  --from-file=privkey.pem=secrets/certs/openresty/privkey.pem \
  --from-file=dev-ca.crt=secrets/certs/openresty/dev-ca.crt

# ③ app-pay TLS（服务端 HTTPS-only）
kubectl -n mind-base create secret generic app-pay-tls \
  --from-file=pay.crt=app-pay/certs/pay.crt \
  --from-file=pay.key=app-pay/certs/pay.key \
  --from-file=ca.crt=app-pay/certs/ca.crt

# ④ app-content board 域 TLS + APISIX 信任锚（dev-ca.crt 进 apisix 的 ca-bundle；
#    宿主证书在 secrets/certs/app-content；Secret 名沿用历史 app-board-certs）
kubectl -n mind-base create secret generic app-board-certs \
  --from-file=dev-ca.crt=secrets/certs/app-content/dev-ca.crt \
  --from-file=server.crt=secrets/certs/app-content/server.crt \
  --from-file=server.key=secrets/certs/app-content/server.key

# ④b PostgreSQL TLS（服务端仅 hostssl；dev CA 签发的 postgres 叶子，SAN=postgres）。
#    同时被 app-ts 用作校验 PG 服务端证书的 CA（挂载 /app/certs/dev-ca.crt）。
#    ⚠️ 私钥为 postgres(999) 0600（gen-certs.sh 生成）——创建 Secret 需 root（sudo kubectl ...）；
#       容器内由 postgres StatefulSet 的 initContainer 再修正属主/权限（Secret 卷默认 root:root）。
kubectl -n mind-base create secret generic postgres-tls \
  --from-file=server.crt=secrets/certs/postgres/server.crt \
  --from-file=server.key=secrets/certs/postgres/server.key \
  --from-file=dev-ca.crt=secrets/certs/postgres/dev-ca.crt

# ⑤ 主加密密钥（SESSDATA 解密;app-user 经 _FILE 约定读
#    /run/secrets/api_key_encryption_key——.env 里的 *_FILE 宿主相对路径
#    在容器内无效,清单中的 env 覆盖会指向此挂载路径）
kubectl -n mind-base create secret generic api-key-encryption-key \
  --from-file=api_key_encryption_key=secrets/api_key_encryption_key
```

## 1b. 一次性创建 ConfigMap（静态配置文件）

> kustomize 的 load restrictor 禁止引用目录外文件（kubectl ≥1.36 也已拒绝
> `loadRestrictions: LoadRestrictionsNone`），所以这些 ConfigMap 与 Secret
> 一样用 kubectl 从仓库文件创建，**必须在 `apply -k` 之前完成**：

```bash
kubectl -n mind-base create configmap mysql-init-sql \
  --from-file=system.sql=db/system.sql
# APISIX HTTPS leaf（9443 监听）——从 cert-gen 产物创建（standalone，无 Admin/Dashboard）
kubectl -n mind-base create secret generic apisix-tls \
  --from-file=server.crt=secrets/certs/apisix/server.crt \
  --from-file=server.key=secrets/certs/apisix/server.key \
  --from-file=dev-ca.crt=secrets/certs/apisix/dev-ca.crt
kubectl -n mind-base create configmap apisix-config \
  --from-file=config.yaml=apisix/config.k8s.yaml \
  --from-file=apisix.yaml.template=apisix/apisix.yaml.template \
  --from-file=render-config.sh=apisix/render-config.sh
kubectl -n mind-base create configmap openresty-conf \
  --from-file=nginx.conf=openresty/nginx.conf \
  --from-file=locations.conf=openresty/locations.conf \
  --from-file=public-page-cache.conf=openresty/public-page-cache.conf
kubectl -n mind-base create configmap openresty-lua \
  --from-file=openresty/lua
# 数据层组件配置（同源文件也供 compose 栈挂载，见 deploy/config/README.md）
kubectl -n mind-base create configmap mysql-conf \
  --from-file=00-base.cnf=deploy/config/mysql/conf.d/00-base.cnf \
  --from-file=95-binlog.cnf=deploy/config/mysql/conf.d/95-binlog.cnf \
  --from-file=entrypoint.sh=deploy/config/mysql/entrypoint-autosize.sh
kubectl -n mind-base create configmap mongo-conf \
  --from-file=mongod.tmpl.conf=deploy/config/mongodb/mongod.tmpl.conf \
  --from-file=entrypoint.sh=deploy/config/mongodb/entrypoint-autosize.sh
kubectl -n mind-base create configmap redis-conf \
  --from-file=redis.conf=deploy/config/redis/redis.plain.conf \
  --from-file=entrypoint.sh=deploy/config/redis/entrypoint-autosize.sh
kubectl -n mind-base create configmap postgres-conf \
  --from-file=postgresql.conf=deploy/config/postgresql/postgresql.conf \
  --from-file=pg_hba.conf=deploy/config/postgresql/pg_hba.conf \
  --from-file=01-vector.sql=deploy/config/postgresql/init/01-vector.sql
```

更新流程：改仓库源文件后重跑对应 `create configmap --dry-run=client -o yaml | kubectl apply -f -`，
再 `kubectl -n mind-base rollout restart deploy/<apisix|openresty> statefulset/<mysql|postgres>`。

`.env` 改动后需同步：`kubectl -n mind-base delete secret mindbase-env && 重新 create`，
再 `kubectl -n mind-base rollout restart deploy`。

## 1c. 环境变量分层（mindbase-defaults ConfigMap，kustomize 生成）

所有工作负载的 `envFrom` 顺序固定为两层，等价 compose 的 `${VAR:-default}` 语义：

1. `mindbase-defaults`（ConfigMap，kustomize literals 生成，见 kustomization.yaml）——
   **只放非密钥**兜底值（用户名、库名、前缀、endpoint、可信代理网段）；
2. `mindbase-env`（Secret，来自 .env）——同名键**覆盖**第 1 层；
   密码、API key、含凭据 DSN 只在 Secret（2026-11-22 已从 ConfigMap 移除，历史
   ConfigMap 里的 dev 密码是安全缺陷）。

> 需要派生 DSN 的服务（app-user、app-cloud、app-admin）在清单里
> 用「先取 Secret 密码 → `$(VAR)` 拼 DSN」的 in-list 模式实现；因此 `.env` 必须包含
> `MYSQL_PASSWORD` / `PAY_MYSQL_PASSWORD` / `POSTGRES__PASSWORD`（以及
> `RDBMS__URL`/`MONGO__URI`/`REDIS__URL` 供 app-content/app-ts 等使用）。

推论：

- `.env` 只需要放「想覆盖的键 + 必填密钥」；没写的键自动落到 defaults；
- `APISIX_CONSUMER_KEY` 是唯一**硬必需**键（多处 valueFrom 直引用，缺失 = Pod 起不来）；
- 沙箱（可选）：`SANDBOX_ENABLED=true`、`SANDBOX_BASE_URL=http://apisix:9080/internal/sandbox`、
  `SANDBOX_API_KEY=$APISIX_CONSUMER_KEY`、`SANDBOX_ADMIN_TOKEN`（app-sandbox 与 app-admin 同值）、
  `OPENSANDBOX_API_KEY`（与 [40-sandbox](40-sandbox/README.md) 安装时的值一致）；
- `CONTENT_MCP_UID`、`CONTENT_MCP_AUTH_TOKEN`、`PAY_OPS_KEY` 为 optional 引用
  （缺失 = 对应功能停用，不影响启动）；app-content-mcp 的 TLS 证书 Secret
  （`app-content-mcp-certs`）同样是 optional volume：只在开启 MCP TLS 时需要；
- 少数服务特定值以显式 `env:` 写死（显式 env 优先于 envFrom），想用 .env 覆盖它们时
  需 `kubectl patch`：app-ts/app-cloud/app-user 的 `AI_GATEWAY__BASE_URL`、
  app-ts 的 `OCR__MODEL`、app-content 的 board TLS
  证书路径（`APPBOARD__SERVER__TLS__CERT/KEY`，固定指向 Secret 挂载的 `/app/certs`）；
- compose 的 `${APISIX_CONSUMER_KEY}` 交叉引用在 K8s 用「先取源值再派生」的
  in-list 模式实现：`$(VAR)` 只能引用同容器 env 列表中**先定义**的变量，
  **envFrom 变量不可被 $(VAR) 引用**（K8s 硬限制——原清单 60 处踩坑已全部修复）；
- 数据层口令全部走 Secret 引用：redis 命令行 `$(REDIS_PASSWORD)`、minio 事件通知
  口令、mongo 初始化口令、postgres 的 `POSTGRES_PASSWORD`、minio 的 MINIO_ROOT_*；
  改口令 = 改 `.env` + 重建 `mindbase-env` + rollout restart（不再改 ConfigMap）。
  ⚠️ postgres 例外：`POSTGRES_PASSWORD` 只在首次 initdb 生效，改 `.env` 不会改库内口令，
  需 `kubectl -n mind-base exec statefulset/postgres -- psql -U mindbase -d mind_base_ts -c "ALTER USER mindbase PASSWORD '...'"`。

其他两处 compose→k8s 的行为差异：

| 项 | compose | k8s |
|----|---------|-----|
| OpenResty resolver | Docker 内嵌 DNS `127.0.0.11` | nginx.conf 不可改源文件，容器启动时 `sed` 改写为本 Pod 集群 DNS 后以副本启动（见 `30-apps/openresty.yaml` command；镜像为 `openresty/openresty`） |
| APISIX 依赖 | depends_on cert-gen | 无依赖（standalone data_plane + yaml provider，不连独立配置库；initContainer 已移除） |

## 2. 部署 / 更新

> 启用沙箱（app-ts `SANDBOX_ENABLED=true`）时，**先**安装 OpenSandbox
> 运行时（见 [40-sandbox/README.md](40-sandbox/README.md)），再 apply 主栈；
> 否则 app-sandbox 的 initContainer 会等待 `opensandbox-server`。

```bash
bash deploy/k8s/40-sandbox/install.sh   # 仅启用沙箱时需要
kubectl apply -k deploy/k8s
kubectl -n mind-base get pods -w
```

启动顺序由各 Deployment/StatefulSet 的 **initContainer 等待探针**保证
（app-go 各等 mysql/mongo/redis/minio 就绪、app-ts 等 mongo/redis/minio/postgres、
openresty 等上游…；postgres 无外部依赖（配置/证书来自 ConfigMap/Secret），
apisix 是 standalone data_plane，无 initContainer），无需手工排序。

## 3. 部署后初始化（一次性）

| 事项 | 操作 |
|------|------|
| Higress 控制台 | `kubectl -n mind-base port-forward svc/higress 18081:8001` → http://127.0.0.1:18081 初始化 admin、配 Provider（供应商真实 key 只在这里）/ Consumer `mindbase-backend`(BEARER) / 路由 `/v1`、`/api/v1`、`/api-ws`；**modelMapping 保持空透传** |
| 网关 consumer key 回填 | 控制台生成的 key 填入 `.env` 的 `AI_GATEWAY__API_KEY` → 重建 mindbase-env Secret → rollout restart deploy/app-ts deploy/app-cloud deploy/app-user |
| app-admin | `kubectl -n mind-base port-forward svc/app-admin 8016:8016` → http://127.0.0.1:8016（统一后台：分享审核 + 支付运营 + 沙箱 + 账户 + 审计，种子账户 admin / app-admin，首登强制改密）；前端 frontend-admin 本地 `pnpm dev`（/api 代理 8016）。支付运营读 app-pay-mysql，退款复核需 `.env` 的 `PAY_OPS_KEY` |
| app-sandbox | `kubectl -n mind-base port-forward svc/app-sandbox 8017:8017` → `/health`、`/ready`；运行时依赖 40-sandbox 的 OpenSandbox |
| 入口地址 | 入口 Service 名为 `nginx`（OpenResty）且是 LoadBalancer：本地集群直接用分配的地址；云上绑域名 + 正式证书（更新 `openresty-tls` Secret 后 `rollout restart deploy/openresty`） |

## 4. 与 docker-compose 的差异（有意为之）

| 项 | compose | k8s |
|----|---------|-----|
| app-pay-test / 测试 MySQL | `--profile pay-test` | **未移植**（测试实例与生产隔离的诉求在 k8s 下应另起 namespace） |
| redis-commander / mongo-express | `--profile tools` | **未移植**（用 port-forward + 本地工具替代） |
| app-content 证书共享 | 宿主目录 `./secrets/certs/app-content` 双挂载 | **Secret `app-board-certs`**：server.crt/server.key 给 app-content（board 域），dev-ca.crt 给 apisix——确定性高于自动生成；证书轮换 = 更新 Secret + 重启两服务 |
| app-pay TLS | 宿主目录 `./app-pay/certs` | Secret `app-pay-tls`（服务端 HTTPS-only） |
| MySQL 建表脚本 | 宿主 `db/system.sql` | ConfigMap `mysql-init-sql`（§1b kubectl 创建，改 SQL 后重建 + restart mysql） |
| APISIX 路由 | standalone（渲染 `conf/apisix.yaml`，无 Admin/Dashboard） | 同左：ConfigMap `apisix-config` 提供 config.yaml/template/render 脚本，Pod 启动时渲染 |
| 数据层组件配置 | `deploy/config/<组件>/`（postgresql/redis/mysql/mongo，只读挂载） | 同一份文件生成 ConfigMap（`mysql-conf`/`mongo-conf`/`redis-conf`/`postgres-conf`，§1b kubectl 创建） |
| OpenResty 配置 | 宿主 `openresty/*.conf` + `openresty/lua/` | ConfigMap `openresty-conf`/`openresty-lua`（subPath；同上 restart） |
| Higress 版本 | `:latest` + 可选 digest 钉死 | 同左；生产建议把 Deployment 的 image 改成 `@sha256:` 钉死 |
| 数据持久化 | named volumes | PVC（mysql 10Gi×2（主库+pay 库）、mongo 10Gi、redis 5Gi、minio 20Gi、postgres 20Gi、higress 5Gi）；服务日志与 OpenResty 缓存为 emptyDir |
| 环境变量分层 | `env_file: .env` + compose `${VAR:-default}` | envFrom 两层（见 §1c）；`$(VAR)` 派生改 in-list 模式 |

| 沙箱运行时 | compose 默认启动（app-sandbox + sandbox-tls + opensandbox-server）+ 可选 fake runtime | OpenSandbox Helm（40-sandbox）；`app-sandbox` 强制 `runtime.type=opensandbox` + warm pool `pool-python` |
| 探针语义与 compose healthcheck 一致（mysqladmin ping / mongosh ping /
redis-cli ping / pg_isready / minio health/live / backend /health）；
无 HTTP 健康端点的 TLS 服务（app-pay）用 tcpSocket 探活；app-content 单端口 8004（HTTPS）的 startup/readiness/liveness 都用 httpGet + `scheme: HTTPS` 探同一个 `/health`（kubelet 探针不校验证书）；
## 5. 日常运维

```bash
# 看状态
kubectl -n mind-base get pods,svc,pvc
# 日志
kubectl -n mind-base logs deploy/app-ts -f
# 改 APISIX 路由：改 apisix/apisix.yaml.template → 重建 apisix-config ConfigMap →
#   kubectl -n mind-base rollout restart deploy/apisix（standalone：无 Admin API/Dashboard/独立配置库）
# 扩容 app-ts（无状态，可扩；注意 PostgreSQL 连接池（poolMax=10/replica）与任务账本并发）
kubectl -n mind-base scale deploy/app-ts --replicas=2
```

### 5b. 运维参数速查（标准改动位置，改这里、别散改）

| 要改什么 | 改哪里 | 说明 |
|---------|--------|------|
| 镜像版本升级/回滚 | kustomization.yaml 末尾 images: 块（取消注释） | kustomize 集中覆盖，不逐个改 30-apps；生产建议 digest 钉死 |
| 存储容量 | 20-data/*.yaml 的 volumeClaimTemplates + higress PVC | 已建 PVC 扩容需 SC 支持 allowVolumeExpansion |
| 存储类 | 各 PVC 里「# storageClassName:」注释行 | 缺省用集群默认 SC |
| 节点分配 | components/node-split/patches/*.yaml 的 hostname | 搬节点流程见 §7 |
| 副本数 | 各 Deployment 的 replicas | 应用层默认已多副本（app-cloud 2+HPA 2-6、openresty 2、apisix 2）；有状态服务保持 1（HA 路线见 plan/1.0.14） |
| 探针启动预算 | 各 workload startupProbe 的 failureThreshold × periodSeconds | postgres 首次 initdb 150s / app-pay JVM 180s / mysql 首次种子导入 180s，其余 30–75s |
| 入口 IP | metallb.yaml 地址池 / 入口 LoadBalancer Service（名 `nginx`） | 见 metallb.yaml 头部说明 |
| 凭据/静态配置 | §1 Secret / §1b ConfigMap 重建流程 | .env 改动后重建 mindbase-env + rollout restart |

探针约定（全套统一）：startupProbe 门控启动期（预算内没起来 = 容器重启兜底），
通过后 readiness/liveness 立即接管——因此**不要再**往探针上加
initialDelaySeconds，慢启动一律调 startupProbe 预算。

## 6. 未覆盖（后续按需）

- 网络策略（NetworkPolicy 限制 DB 仅被应用访问）、cert-manager 自动证书、
  Prometheus 抓取配置（app-cloud 已暴露 `/metrics`，集群内可达；抓取端与告警规则未建）、
  备份（PVC 快照/CronJob mysqldump）。
- **入口内网上游 TLS 矩阵**：compose 由 cert-gen 为 frontend(8443 sidecar)/minio(9000)/app-* 注入 dev-CA
  证书，`openresty/nginx.conf` 的 upstream 是 `https://frontend:8443` / `https://minio:9000` /
  `https://app-user:8006` 等；k8s 清单目前只给 apisix/app-content/app-pay 挂了证书，
  其余上游仍是明文端口。切换入口到 OpenResty 后必须按 compose 补齐对应 Secret/端口，
  否则页面/媒体面 502（本清单尚未验证该矩阵）。
- 存储层 HA（分布式 MinIO 纠删 / MySQL 主从 / Redis Sentinel / Mongo RS / PostgreSQL
  流复制）——完整路线与触发条件见
  `plan/1.0.14-AppCloud-Distributed`（本地设计文档，不入 git）。
- HPA 生效前提：集群需安装 metrics-server（未装时 HPA 不动作，副本稳定在 2）。
- 生产化前的硬性检查：替换所有 `change-me` 占位密钥、Higress 镜像钉 digest、
  OpenResty 正式证书、MySQL 关闭 root 远程。

## 6b. 2026-10-20 分布式第一阶段（已落地）

| 变更 | 内容 | 说明 |
|------|------|------|
| app-cloud | replicas 2 + HPA(2-6, CPU 60%) + PDB(minAvailable 1) + hostname 打散 + terminationGracePeriodSeconds 30 | 多实例语义（租约/outbox/Lua 预留/共享 attest 密钥）已在服务侧完成，见 AGENTS.md §2.14 |
| openresty / apisix | 各 replicas 2 + PDB(minAvailable 1) + hostname 打散 | 两者均无状态，消除入口/业务网关单点 |
| redis | AOF everysec（RDB 保留） | 纯 RDB 快照间隔内 failover 会丢 app-cloud 上传会话与配额 pending 预留；everysec 最多丢 1s |
| app-cloud `/metrics` | Prometheus 文本格式（HTTP 黄金指标 / 上传完成结果 / 配额预留结果 / 管线队列 / 租约竞争） | 集群内可达；OpenResty 不路由 /metrics |
| joblock TTL | `joblock.lease_ttl_seconds`（默认 900，env `APPCLOUD__JOBLOCK__LEASE_TTL_SECS`） | 需 > 10min 任务超时；接近滚动更新间隔以便接管 |

注意：Redis 的 `maxmemory 256mb + allkeys-lru` 意味着内存压力下会淘汰**带 TTL 的键**
（上传会话/限流计数都可能被逐）——扩量前建议评估调大 maxmemory 或按用途拆实例。
有状态服务 HA（MySQL 主从、分布式 MinIO、Sentinel）是第二阶段，未在本轮改动。

## 7. 节点分工：数据层钉 database 节点（node-split component）

当前集群 5 节点：1 control-plane + 2 worker + 2 database。数据层通过
`components/node-split`（kustomize component，在 base kustomization 的
`components:` 字段常驻启用）钉到 database 节点：

| 节点角色 | patch 文件 | 承载（6 个带 PVC 的 workload） |
|---------|-----------|------------------------------|
| database1 | `patches/database1-*.yaml` | mysql / app-pay-mysql / mongo / redis / minio / postgres |

> database2 目前不再承载任何 workload（图数据库已移除），对应节点可下线或复用。

1. database 节点打污点（一次性）——应用 Pod 不会落上去（两个 database 都要打）：

   ```bash
   kubectl taint node <database节点名> dedicated=database:NoSchedule
   ```

   component 里的 tolerations 已按该污点配置；节点未打污点时 toleration 无副作用。

2. 钉节点随 `kubectl apply -k deploy/k8s` 一起生效，无需单独 apply——
   由此保证「钉节点先于首次 apply」的 local-path PVC 绑定顺序不会踩错。
   换节点 / 调整分配：改 `components/node-split/patches/<node>-<服务名>.yaml`
   里的 `kubernetes.io/hostname`（hostname 见各 patch 文件，单一事实来源）。

3. 应用层无需 patch：control-plane（内置污点）与 database（第 1 步污点）
   都不可调度，应用自动全部落 worker 节点；未来扩 worker 时打同样的
   worker 标签即可参与调度。（ROLES 显示 `work-2` 只是角色标签名不同，
   应用调度靠污点隔离、不依赖 worker 标签，不受影响。）

⚠️ local-path 的 PVC 数据绑定在**首次调度到的节点**——改某服务的 hostname = 搬家，
   必须先删 PVC 重建，否则 pod 永远 Pending（旧卷挂不到新节点）：

   ```bash
   kubectl -n mind-base get pods -o wide      # ① 核对该服务当前所在节点
   kubectl -n mind-base delete pvc <数据卷>    # ② 确认数据可弃/已备份后删
   kubectl delete pv <对应 PV>                 # ③ PV 卡 Released 时手动清
   kubectl apply -k deploy/k8s                 # ④ pod 在新节点重建 PVC
   ```

⚠️ component 会覆盖线上手工 patch 过的同名字段（nodeSelector/tolerations）——
   apply 前先 `kubectl -n mind-base get pods -o wide` 核对现状，与 patches/*.yaml
   不符时先改 hostname 再 apply。higress 未随集群部署（跑在独立服务器，base 中已注释），
   恢复部署时在 `components/node-split/patches/` 补对应 patch（同为带 PVC 的 Deployment）。

MetalLB（入口 LoadBalancer Service 的实现；Service 名沿用 `nginx`，kubeadm 裸集群默认无人认领）：
安装本体后 `kubectl apply -f deploy/k8s/metallb.yaml`（文件头有说明）。
