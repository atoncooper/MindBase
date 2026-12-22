# 运维：节点分工、扩缩容、升级回滚、备份与安全

> 日常改配置与排障见 [05-troubleshooting.md](05-troubleshooting.md)；组件细节见 [components/](components/README.md)。

## 1. 日常变更入口

| 变更 | 做法 | 生效 |
|---|---|---|
| 首次部署/前置资源 | `bash deploy/k8s/bootstrap.sh`（默认最小部署；`--with-sandbox` 含沙箱；`--database-node` 指定数据节点） | 幂等创建 Secret/ConfigMap 并 apply（不删除资源） |
| 密钥/DSN 变更（`.env`） | 重建 `mindbase-env` Secret → 重启相关 Deployment | 滚动重启 |
| 普通配置（端口/阈值/开关） | 改服务 YAML（需重建镜像）或 K8s 显式 env/ConfigMap | 重建镜像或重启 Pod |
| APISIX 路由/插件 | 改 `apisix/apisix.yaml.template` / `config.k8s.yaml` → 重建 `apisix-config` ConfigMap → 重启 `deploy/apisix` | 重启后渲染 |
| OpenResty 配置/Lua | 改 `openresty/` 源文件 → 重建 `openresty-conf`/`openresty-lua` → 重启 `deploy/openresty` | 重启 |
| 数据层配置 | 改 `deploy/config/...` 源文件 → 重建对应 ConfigMap → 重启对应 StatefulSet | 重启 |
| 应用镜像 | 改 `kustomization.yaml` `images:` 或清单 `image:` → `kubectl apply -k` | 滚动更新 |
| 前端 public 变量 | 重新构建 frontend 镜像（build args）→ 更新 `image:` | 重建镜像 |
| TLS 证书 | 重建对应 TLS Secret → 重启对应 Deployment/StatefulSet | 重启 |

## 2. 数据层节点分工（`components/node-split`）

`kustomization.yaml` 的 `components:` 常驻启用 `components/node-split`，将 6 个带 PVC 的 StatefulSet（mysql、app-pay-mysql、mongo、redis、minio、postgres）固定到带 label `mindbase.io/database=true` 的节点：

```yaml
nodeSelector:
  mindbase.io/database: "true"
tolerations:
  - key: dedicated
    operator: Equal
    value: database
    effect: NoSchedule
```

### 2.1 首次部署前给数据节点打标签

单节点集群直接执行 `bash deploy/k8s/bootstrap.sh`（自动选择唯一节点并打标签）。多节点集群用脚本或手工打标签：

```bash
kubectl get nodes -o wide
bash deploy/k8s/bootstrap.sh --database-node <db-node>
# 或手工：
kubectl label node <db-node> mindbase.io/database=true --overwrite
# 可选污点（阻止其他 Pod 调度到数据节点）：
kubectl taint node <db-node> dedicated=database:NoSchedule --overwrite
```

只给一个节点打 `mindbase.io/database=true`（打多个会让数据层分散，`local-path` PVC 仍各自绑定首次调度节点）。不打污点也可以（toleration 无副作用），只是不能阻止其他 Pod 调度到数据库节点；生产建议打污点。应用 Pod 自带 `topologySpreadConstraints` 时仍可能调度到 db 节点（若未加污点），属正常。

### 2.2 搬移数据库节点

⚠️ `local-path` 等节点本地 PV 绑定在首次调度的节点上；改标签前必须先备份并处理 PVC，否则 Pod 会永久 Pending 或挂到旧盘。

1. 备份全部数据（§4），并记录当前容器镜像/节点；
2. 按依赖停止写入：先停应用层（`scale deploy --replicas=0` 或 `kubectl apply` 用临时 overlay），再 `kubectl -n mind-base scale statefulset/<db> --replicas=0`；
3. 删除旧 PVC（会删除对应本地卷数据；确认备份已校验）：`kubectl -n mind-base delete pvc <name>-0`；使用动态卷的还要确认 PV 的 reclaimPolicy（Delete/Retain）与旧盘；
4. 把 label 从旧节点移到新节点（只保留一个 `mindbase.io/database=true`），按需调整污点，再 apply：
   ```bash
   kubectl label node <old-db-node> mindbase.io/database-
   kubectl label node <new-db-node> mindbase.io/database=true --overwrite
   kubectl apply -k deploy/k8s   # 或重跑 bash deploy/k8s/bootstrap.sh --database-node <new-db-node>
   ```
5. 等 PVC Bound、Pod Running，按 §4 恢复数据；
6. 启动应用层，执行 [03-deploy-and-verify.md](03-deploy-and-verify.md) 验收。

不同数据库的恢复方式见 §4；MySQL 的 `mysql-init-sql` 只在新 PVC 首次启动时执行。

## 3. 扩缩容

| 组件 | 默认 | 扩容建议 |
|---|---|---|
| `app-cloud` | 2 副本 + HPA 2–6（CPU 60%）+ PDB minAvailable=1 | 需 metrics-server；扩副本前核对 MySQL 连接：`副本数 × rdbms.max_open_conns(10) < max_connections × 60%`；共享 MinIO/Redis/MySQL 已支持多实例（租约/outbox/原子配额） |
| `app-ts` | 1 | 可多副本；注意 AI 请求并发、Mongo/Redis/PG 连接、文件/日志为本地 emptyDir；无状态部分可扩，任务/会话按 DB/Redis 共享；先小步加并观察 |
| `app-content` / `app-content-mcp` / `app-admin` | 1 | 可按负载扩；app-content 有 TLS/fsGroup 与 DB 连接上限；app-content-mcp 无状态 |
| `app-pay` | 1 | 多副本需 DB 锁/幂等（已具备 job lock/条件更新）；Flyway 迁移在启动时执行，建议先扩前确认版本一致；保持单副本最简单 |
| `app-admin` | 1 | 管理后台低频；扩副本注意 seed 插入幂等与审计落盘（emptyDir 丢失） |
| `app-sandbox` | 1（Recreate） | **不要直接扩容**：单 leader 的幂等缓存/sweeper 假设；需先实现 leader election/落库幂等；PDB `maxUnavailable: 1` |
| `openresty` / `apisix` | 2 + PDB | 可按入口流量扩；确保 `topologySpreadConstraints` 允许分散；APISIX standalone 每副本独立渲染 |
| `frontend` | 1 | 可扩；无需共享状态；注意构建期 public 变量一致 |
| 数据层 | 各 1 | 清单不含 HA/只读副本；需要高可用请迁移到托管/Operator 集群（MySQL InnoDB Cluster、Mongo ReplicaSet、Redis Sentinel/Cluster、PostgreSQL HA、MinIO 分布式）或保留 pvc 快照 |
| OpenSandbox | server 1 / gateway 3 / controller 2（prod） | 控制面扩缩按 [components/opensandbox.md](components/opensandbox.md)；sandbox 并发由 `pool-python` 的 `poolMax` 与节点资源决定 |

```bash
kubectl -n mind-base get hpa
kubectl -n mind-base scale deploy/app-cloud --replicas=3      # 临时；HPA 接管后以 HPA 为准
kubectl -n mind-base scale deploy/app-ts --replicas=2
kubectl -n mind-base rollout status deploy/app-cloud
```

## 4. 备份与恢复（清单未内置，必须自建）

### 4.1 需要备份的对象

- 数据库：MySQL `mind_base`、MySQL `app_pay`、PostgreSQL `mind_base_ts`（向量表可由全量重新向量化重建，但备份仍推荐）、MongoDB（笔记正文/修订/quiz/board）、Redis（队列/缓存；是否需持久化取决于 RPO）、MinIO 对象（`drive-videos`、`sandbox-artifacts` 等）；
- K8s 配置：`mindbase-env`、TLS Secrets、ConfigMaps、`.env`、`secrets/` 本地文件、OpenSandbox values/API Key；
- PVC：可用 CSI/云盘快照、Velero 或停写后拷贝；`local-path` 无快照能力，需逻辑备份；
- `higress-data` PVC（若集群内启用 Higress）。

### 4.2 示例命令（按需调整镜像内工具/认证）

```bash
# MySQL 主库（在 Pod 内使用 Secret 注入的 MYSQL_ROOT_PASSWORD）
kubectl -n mind-base exec statefulset/mysql -- sh -c \
  'mysqldump -uroot -p"$MYSQL_ROOT_PASSWORD" --single-transaction --routines --triggers --databases mind_base' > backup-mind_base.sql

# app-pay MySQL
kubectl -n mind-base exec statefulset/app-pay-mysql -- sh -c \
  'mysqldump -uroot -p"$MYSQL_ROOT_PASSWORD" --single-transaction --routines --triggers app_pay' > backup-app_pay.sql

# PostgreSQL（pgvector）；备份整个库
kubectl -n mind-base exec statefulset/postgres -- sh -c \
  'PGPASSWORD="$POSTGRES_PASSWORD" pg_dump -U mindbase -d mind_base_ts --clean --if-exists' > backup-mind_base_ts.sql

# MongoDB（容器内 mongodump 路径按镜像版本；也可导出业务库）
kubectl -n mind-base exec statefulset/mongo -- sh -c \
  'mongodump --username "$MONGO_INITDB_ROOT_USERNAME" --password "$MONGO_INITDB_ROOT_PASSWORD" --authenticationDatabase admin --archive' > backup-mongo.archive

# MinIO：优先 PVC/对象存储快照；或用 mc mirror 到外部 S3 兼容存储
# kubectl -n mind-base exec statefulset/minio -- mc ...

# 配置（Secret/ConfigMap 导出；注意加密保存、不要提交 git）
kubectl -n mind-base get secret mindbase-env openresty-tls apisix-tls app-board-certs app-pay-tls postgres-tls api-key-encryption-key -o yaml > backup-secrets.yaml
kubectl -n mind-base get configmap mysql-init-sql mysql-conf mongo-conf redis-conf postgres-conf apisix-config openresty-conf openresty-lua -o yaml > backup-configmaps.yaml
```

- 生产建议用 CronJob/备份系统自动化，并将备份存到集群外、加密、校验可恢复；至少每季度做一次**恢复演练**。
- 恢复顺序：先停应用层 → 恢复 Secret/ConfigMap/数据层 → 启动数据层并校验 → 启动应用层 → 端到端验收。
- MySQL 恢复可用 `mysql -uroot -p... < dump.sql`；PostgreSQL `psql -U mindbase -d mind_base_ts -f dump.sql`（或 `pg_restore` 若用自定义格式）；Mongo `mongorestore --archive`。
- 恢复后 Redis 缓存可空（会重建），但队列/幂等状态会丢失；涉及支付/对账时需按业务核对。

## 5. 升级、回滚与镜像固定

1. **备份**（§4）并记录当前 `kubectl -n mind-base get deploy,statefulset -o wide` 与镜像 digest；
2. **固定目标版本**：在 `kustomization.yaml` 的 `images:` 写 `newTag` 或 `digest`（推荐 digest）；或在各清单直接改 `image:`；生产避免 `:latest`；
3. 预渲染检查：`kubectl kustomize deploy/k8s >/tmp/new.yaml`；`kubectl diff -k deploy/k8s`；
4. 应用：`kubectl apply -k deploy/k8s`；观察 `kubectl -n mind-base rollout status deploy/<svc>` 与 Pod/Events；
5. 验收：[03-deploy-and-verify.md](03-deploy-and-verify.md) 的清单 + 关键业务回归；
6. **回滚**：优先把 `images:` 改回旧 tag/digest 并 `kubectl apply -k deploy/k8s`（或 `kubectl rollout undo deploy/<svc>`）；数据库迁移（尤其 app-pay Flyway 前向迁移）不可简单回滚，需恢复升级前备份并确认代码版本匹配；
7. **OpenSandbox 单独升级**：见 [components/opensandbox.md](components/opensandbox.md)（`helm history`/`helm rollback`；CRD 带 keep）；
8. **向量模型/维度变更**：更换 embedding 模型/维度属于红线，必须清空/重建 `cloud_drive_chunks` 并全量重灌；不能只滚动应用。

## 6. 密钥与证书轮换

| 对象 | 做法 | 注意 |
|---|---|---|
| 入口/服务 TLS | 重新签发 → 重建对应 Secret → 滚动重启对应组件 | 域名/SAN 必须匹配；保留 `dev-ca.crt` 内部信任链 |
| `APISIX_CONSUMER_KEY` | 更新 Secret、APISIX 渲染、各服务 env；滚动全部相关 Pod | 涉及 APISIX consumer、内部 M2M、AI RAG、sandbox 等；建议维护窗口一次切齐 |
| `PAY_READONLY_KEY` / `PAY_OPS_KEY` / `PAY_INTERNAL_KEY` | 更新 Secret 后重建 `mindbase-env`，重启 APISIX/app-admin/app-pay | 与 APISIX pay consumer 配置一致；`PAY_INTERNAL_KEY` 影响 `/internal/pay/*` 头 |
| 数据库密码 | 先在库内 `ALTER USER`/改密 → 更新 Secret → 重启服务 | PostgreSQL 仅首次 initdb 读 `POSTGRES_PASSWORD`；MySQL/Mongo 同理 |
| MinIO 根凭证 | 需在 MinIO 侧变更/重建数据（或通过 MinIO 管理方式）并同步 `mindbase-env` → 重启 app-ts/app-cloud/app-sandbox | 根账号变更涉及 MinIO 数据目录认证；最稳妥是维护窗口重建/迁移 |
| `AI_GATEWAY__API_KEY` | 与 Higress consumer key 同步更新 Secret → 重启 app-ts/app-cloud/app-user | 外部网关需同样更新 |
| `APP_CLOUD_ATTEST_SECRET` / `APP_CLOUD_ADMIN_REVIEW_TOKEN` / `SANDBOX_ADMIN_TOKEN` / `MINIO_EVENT_TOKEN` / `CONTENT_MCP_SERVICE_KEY` / `CONTENT_MCP_AUTH_TOKEN` | 更新 Secret → 重启相关双边服务（app-cloud/app-admin/app-sandbox 等） | 必须成对一致，否则 401/403 或能力禁用 |
| `MCP_KEY_VERIFY_KEY` | 更新 Secret → 重启 app-admin 与 app-content-mcp | 两端必须一致；留空/不一致时动态 MCP Key 校验失败（旧静态 key 不受影响） |
| `MCP_KEY_ISSUE_KEY` | 更新 Secret → 重启 app-admin；通知内部签发调用方换新 key | 必须与 `MCP_KEY_VERIFY_KEY` 不同；留空/不一致时 `/internal/mcp-keys/issue` 返回 503/401（校验与旧静态 key 不受影响） |
| `MCP_KEY_USER_MANAGE_KEY` | 生成新的独立随机值 → 更新 `mindbase-env` → **同时**滚动重启 app-admin 与 app-user | app-user 的 `APPSETTINGS__USER_MCP_KEYS__ADMIN_KEY` 与 app-admin 的 `APPADMIN__MCP__USER_MANAGE_KEY` 必须同值；轮换窗口内旧值会导致一侧 401，app-user 把上游内部 401 映射为 **503**（个人 Key 功能暂不可用，不会登出用户会话）；留空/不一致时 `/settings/mcp/api-keys` 返回 503。不影响 admin API Key、内部签发与 OAuth；既有个人 Key 本身不因管理凭据轮换而失效；怀疑泄露时同时审计 `mcp_key_*`（个人操作 `admin_name=user:<uid>`） |
| `MCP_OAUTH_RESOURCE_SERVER_SECRET` | 生成新随机值（≥16 字符，独立于其他 secret）→ 更新 Secret → **同时**滚动重启 app-user 与 app-content-mcp | 两端必须一致；轮换窗口内旧 access/refresh token 仍有效但新内省用新 secret；只改一侧会导致 RS 内省 401 → 503（fail closed，API Key 不受影响）；轮换后按 [05-troubleshooting.md](05-troubleshooting.md) 验证 PRM/metadata 与内省 |
| `OPENSANDBOX_API_KEY` | 更新 `opensandbox-system` 与 `mind-base` 两个 Secret，重启 server 与 app-sandbox | 见 [components/opensandbox.md](components/opensandbox.md) |
| 主密钥 `api-key-encryption-key` | **不能只换 Secret**；需先用旧密钥解密、用新密钥重加密存量数据（明文提取码/敏感设置等），再切换 | 轮换前备份；丢失主密钥将无法解密已有数据 |
| `APPADMIN__SEED__PASSWORD` | 必须为强口令（不能等于 `app-admin`）；缺失、为空或等于 `app-admin` 时 app-admin 启动失败（fail-closed）；仅首次种子账户生效，之后在管理台改密 | 修改 Secret 不会重置已存在账户；改后需重启 Deployment |

## 7. 监控、日志与告警

- **基础**：安装 metrics-server（HPA 必需）；`kubectl -n mind-base top pods` 查看资源；
- **Prometheus Operator（可选）**：apply `deploy/k8s/40-sandbox/manifests/servicemonitor.yaml`（`app-sandbox` 的 `/metrics` 与 OpenSandbox controller metrics；需对应 CRD 与 `release` label）；app-pay/其他服务暴露 `/metrics` 或 `/actuator/prometheus`，可按需补 ServiceMonitor；
- **关键指标**：Pod Ready/重启次数、PVC 使用率、MySQL/Postgres/Mongo/Redis 连接与慢查询、MinIO 容量/错误、app-cloud HLS/outbox/配额、app-ts AI 调用失败率与延迟、app-pay 订单/回调/退款失败、OpenSandbox controller reconcile/失败率/pool available；
- **日志**：
  - 清单的日志卷均为 `emptyDir`（Pod 删除/重建即丢）；`kubectl logs` 可临时排障，生产请接入节点日志采集（Fluent Bit/Logtail/云日志）或改 Sidecar/持久化卷；
  - 写文件日志的服务（`APPCLOUD__LOG__OUTPUT=both`、`APPAUTH__LOG__OUTPUT=both`（app-user 单进程共用该 logger，清单同时保留 `APPSETTINGS__LOG__OUTPUT=both`）、`SANDBOX__LOG__OUTPUT=both`、`APPADMIN__LOG__OUTPUT=both`）需要能写 `/app/logs`：`app-cloud`（UID 10001）、`app-user`/`app-sandbox`/`app-admin`（distroless nonroot 65532）的 Pod 已设置对应 `securityContext.fsGroup` + `fsGroupChangePolicy: OnRootMismatch`，kubelet 挂载 emptyDir 时把属组改为该 GID 并补组写权限，避免非 root 进程写 `/app/logs` 时 EACCES；
  - `app-ts` 为 stdout-only：清单设置 `LOG__FILE_ENABLED=false`（镜像默认 `log.fileEnabled: true` 会写文件），日志只走容器 stdout 由节点采集；在该 Deployment 上重新开启文件日志前必须先补 `fsGroup`；
  - **app-admin 资金审计仍会丢**：`logs/pay-audit.jsonl`（保留 365 天）同样落在 `/app/logs` emptyDir，Pod 重建/节点漂移即丢失；生产必须接外部日志采集/持久化（或改挂持久卷），不能把 emptyDir 当审计留痕；
  - emptyDir 的其他风险：节点磁盘压力/驱逐会清空；多副本间不共享（审计/文件日志各副本独立），不可当共享存储；清单未设 `sizeLimit`，日志/临时文件异常增长可能写满节点磁盘，生产建议按需加 `emptyDir.sizeLimit` 或改持久卷；
- **告警建议**：Pod CrashLoop/NotReady、PVC >80%、DB 磁盘/连接、5xx 比例、AI 调用失败、支付回调/退款失败、sandbox 失败率/池空、入口证书过期。

## 8. 安全加固清单

- 替换所有默认/示例口令：`MYSQL_*`、`PAY_MYSQL_*`、`MONGO_PASSWORD`、`REDIS_PASSWORD`、`POSTGRES__PASSWORD`、`MINIO_ACCESS_KEY/SECRET_KEY`、`APISIX_CONSUMER_KEY`、`PAY_*_KEY`、`APPADMIN__SEED__PASSWORD`、`OPENSANDBOX_API_KEY`、`APP_CLOUD_*` 等；`APPADMIN__SEED__PASSWORD` 缺失、为空或等于 `app-admin` 时 app-admin 拒绝启动（fail-closed），不要依赖示例默认值；
- `.env`、`secrets/`、证书文件、`backup-*` 不入库/不进镜像；K8s 开 Secret 加密存储与 RBAC 最小权限；
- **仅入口 `nginx`（OpenResty，LoadBalancer）暴露**；APISIX/数据层不暴露；管理台 UI 不在 K8s 清单内，**app-admin API 仅 ClusterIP**（`kubectl -n mind-base port-forward svc/app-admin 8016:8016` 访问），不挂 APISIX/OpenResty 路由，也不要裸露到公网；
- **`X-Forwarded-*` 信任边界**：`mindbase-defaults` 不设置 `APPADMIN__SECURITY__TRUSTED_PROXIES`，app-admin 默认 `trusted_proxies: []`（**不信任任何转发头**）；不要配置 `10.0.0.0/8` 这类覆盖整个集群内网的网段。K8s 链路没有前置反向代理；若确实在 app-admin 前加了反代，只在 ConfigMap/显式 env 配置该代理的**真实源地址**（单 IP 或精确 CIDR），并确保客户端无法绕过代理直连；没有前置代理时保持为空；
- **入口 TLS 与 80→443**：生产用正式证书并启用 443；按 [components/openresty.md](components/openresty.md) §5 的「80/443」说明与 `openresty/nginx.conf` 注释，把 80 server 改为 `return 301 https://$host$request_uri;` 并让业务 location 只在 443 server 生效（保留 ACME/健康检查兼容）；内部 APISIX/app-content/app-pay/PostgreSQL 使用各自证书；`app-admin`/`app-sandbox`/`app-ts` 等内网 HTTP 只在可信 VPC/NetworkPolicy 内；
- **工作负载最小权限**：`app-cloud`/`app-user`/`app-sandbox`/`app-admin` 的 Pod 已加 `securityContext`（`runAsNonRoot`、非 root `runAsUser/runAsGroup`、`fsGroup` + `fsGroupChangePolicy: OnRootMismatch` 以写 emptyDir `/app/logs`）；容器加 `allowPrivilegeEscalation: false`、`capabilities.drop: ["ALL"]`，Pod 关闭 `automountServiceAccountToken`；`app-sandbox` 额外 `readOnlyRootFilesystem: true`。新增工作负载照此基线配置；需要写 `/app/logs` 的组件必须同时补 fsGroup（或改 stdout-only）；
- 启用 NetworkPolicy（默认拒绝 + 按 [01-prerequisites.md](01-prerequisites.md) 的「K8s 内网协议矩阵」放行；OpenSandbox 有可选 policy）；限制 DB/Redis/MinIO 只被应用命名空间访问；
- 沙箱：启 `--profile prod` + `--with-policy`；评估 gVisor/Kata、egress 策略与镜像白名单；限制 `poolMax`；
- 备份加密并定期恢复演练；审计日志（app-admin 资金审计为 emptyDir，生产需采集到外部/持久化，见 §7）；
- OpenSandbox server/gateway 仅 ClusterIP；不要把 lifecycle API 暴露到公网；跨集群暴露需启用 OSEP 路由签名。

## 9. 暂停服务与卸载

**不要用 `kubectl delete -k deploy/k8s` 暂停服务。** [基础清单](../../deploy/k8s/kustomization.yaml)包含 Namespace，整套删除会连同命名空间中的 Secret 和 PVC 一起删除。底层存储能否保留取决于 PV 的回收策略。

先执行只读检查，记录副本数、自动扩缩容配置和卷绑定关系。

```bash
kubectl config current-context
kubectl -n mind-base get deployment,statefulset,hpa
kubectl -n mind-base get pvc
kubectl get pv -o custom-columns=NAME:.metadata.name,CLAIM:.spec.claimRef.name,NS:.spec.claimRef.namespace,POLICY:.spec.persistentVolumeReclaimPolicy
```

- **临时维护**时先暂停入口流量，等待上传和后台任务结束。检查 HPA 或其他控制器是否会恢复副本，按需缩减业务工作负载，保留数据服务、命名空间、Secret 和 PVC。恢复时按原副本数和扩缩容策略还原并执行[验收](03-deploy-and-verify.md)。
- **永久退役**前确认备份已在隔离环境恢复，核对共享资源、DNS、证书和数据留存要求。按核准的资源清单逐项移除应用和入口，单独处理数据卷及命名空间。OpenSandbox 的运行时与集群级资源按[运行时指南](components/opensandbox.md)处理，不要误删其他租户使用的 CRD 或 MetalLB 配置。
