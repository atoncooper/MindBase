# 生产部署指南

> 编排结构：根 `docker-compose.yml` 只做 `include` + 共享 volumes/network；模块按职责拆分：
> `data`（数据组件）、`apps`（业务服务）、`gateway`（openresty/apisix/higress）、`certs`（证书）、
> `sandbox`（opensandbox-server）、`tools`（调试工具）。需要 Docker Compose **≥ 2.20**；
> 改服务请改对应模块文件，日常命令不变（`docker compose up -d`）。


> 单机 Docker Compose 生产部署（HTTPS、监控、备份、扩容、沙箱）。Kubernetes 见
> [deploy/k8s/README.md](../deploy/k8s/README.md)；服务/端口/路由/数据归属的权威版本见
> [architecture.md](architecture.md)，配置体系见 [configuration.md](configuration.md)。

## 1. 架构与入口

```text
浏览器 ──80/443──► OpenResty（TLS/负载均衡/缓存/限流）──► APISIX（业务网关）
  ├─ /cloud/（大文件上传，绕过网关，auth_request 注入 X-Uid）→ app-cloud
  ├─ /minio-proxy/（预签名对象同源代理）→ minio
  └─ 其余 API → APISIX:9080（容器内）
       ├─ forward-auth → app-user（auth 路由）/internal/auth/verify（注入 X-Uid/X-Roles）
       ├─ key-auth     → 服务间 /internal/*、MCP
       └─ → app-ts / app-go 各服务 / app-pay / app-sandbox
```

| 端口 | 服务 | 默认可达性 | 说明 |
|---|---|---|---|
| 80 / 443 | openresty | **公网** | 唯一生产入口（TLS/负载均衡/缓存）；443 需证书（第 5 节） |
| 3000 | frontend | 0.0.0.0 | 生产可只经 OpenResty；防火墙限制 |
| 9080 | APISIX | 无宿主端口 | 仅容器网络；调试 `docker compose exec apisix` |
| 8000 / 8001-8016 | app-ts、app-user（8006）、app-content（8004 单端口）、其他 app-go 服务 | 127.0.0.1 | 回环调试口，对外走网关 |
| 3001 / 8016 | app-admin UI / API | 127.0.0.1 | 管理台仅回环，远程用 SSH 隧道 |
| 8002 | app-pay | 127.0.0.1 | HTTPS-only |
| 3306 / 27017 / 6379 / 5432 / 9001 | MySQL/Mongo/Redis/PostgreSQL(pgvector)/MinIO 控制台 | **compose 默认 127.0.0.1**（2026-12 起） | 仅本机调试；对外一律经网关 |
| 18080 / 18443 / 18081 | Higress 网关 / 控制台 | 网关回环；控制台 0.0.0.0 | 控制台生产限来源 IP |

> ⚠️ 默认 compose 把数据库/对象存储端口映射到所有网卡（方便本地调试）。生产只放行 80/443，
> 其余端口在防火墙/安全组拒绝；管理台与网关控制台只经 VPN/SSH 隧道访问。

## 2. 前置与资源

- Linux x86_64（Ubuntu 22.04+/Debian 12+）、Docker 24+ 与 Compose v2、域名 A 记录指向服务器。
- 端口：80、443 对外，其余按第 1 节限制。
- 资源（经验值，全部容器同机）：最低 4C/8G + 100GB SSD；推荐 8C/16G + 200GB SSD。
  PostgreSQL（pgvector 向量库）、MinIO 是磁盘/内存大件；启用沙箱再预留约 2C/4G（第 9 节）。
- 时区：以各服务配置为准；备份与定时任务跨时区时注意触发时间口径。

## 3. 密钥与环境

```bash
cd /opt/mind-base
cp .env.example .env
mkdir -p secrets
openssl rand -base64 32 > secrets/api_key_encryption_key
chmod 600 secrets/api_key_encryption_key
```

`.env` 只放密钥/含密码连接串；普通开关、端口、模型名在各自服务 YAML（见 [configuration.md](configuration.md)）。

| 变量 | 必填性 | 用途 / 生成 |
|---|---|---|
| `secrets/api_key_encryption_key`（文件） | 必填 | 用户凭证加密主密钥；`openssl rand -base64 32`。**部署后不可更换**（更换=已存数据无法解密） |
| `APISIX_CONSUMER_KEY` | 硬必填 | 服务间 key-auth；compose 多处 `:?` 校验，缺失直接起不来。`python3 -c "import secrets; print(secrets.token_urlsafe(36))"` |
| `AI_GATEWAY__API_KEY` | 必填 | **唯一模型凭证**：所有 LLM / embedding / rerank / OCR 统一走 AI 网关；供应商真实 key 只在网关控制台配置，不进 `.env`。不要再配 OPENAI/GLM/DeepSeek/OCR 等模型 key |
| `DEEPSEEK_API_KEY` | 可选（联网工具） | **不是模型 key**：仅 `web_search` / `fetch_webpage` 官方联网接口；不填则回退 Tavily/SearXNG/百度/Bing |
| `MYSQL_ROOT_PASSWORD` / `MYSQL_USER` / `MYSQL_PASSWORD` | 生产必填 | 主库 `mind_base`；不填则用 compose 开发默认值 |
| `MONGO_USER` / `MONGO_PASSWORD`；`REDIS_PASSWORD`；`MINIO_ACCESS_KEY` / `MINIO_SECRET_KEY` | 生产必填 | Mongo / 缓存 / 对象存储 |
| `RDBMS__URL` / `MONGO__URI` / `REDIS__URL` | 生产建议显式 | 含密码连接串；不写则用 compose 默认 |
| `POSTGRES__PASSWORD` | **必填** | app-ts 向量库（PostgreSQL 17 + pgvector，库 `mind_base_ts`）的 `mindbase` 用户密码；compose `:?` 校验。**首次 initdb 生效，后续改 .env 不会改库内口令**，需 `ALTER USER mindbase PASSWORD '…'`（k8s 同） |
| `OPENSANDBOX_API_KEY`、`SANDBOX_ADMIN_TOKEN`、`SANDBOX_ENABLED=true` | 启用沙箱时 | 见第 9 节 |
| `PAY_MYSQL_ROOT_PASSWORD` / `PAY_MYSQL_USER` / `PAY_MYSQL_PASSWORD` | 启用支付时 | app-pay 独立库 `app_pay` |
| `PAY_TLS_CERT` / `PAY_TLS_KEY`（`PAY_TLS_ENABLED`） | 生产必填 | 正式证书；默认 `certs/pay.crt` 与 `certs/pay.key`；`false` 仅本机排障 |
| `PAY_EXECUTOR_TOKEN`、`PAY_READONLY_KEY` / `PAY_OPS_KEY`、`ALIPAY_*` | 按功能 | 委托令牌、内部 key 分离、支付宝凭证 |
| `PAY_OPS_KEY` | 启用退款复核时可选 | app-admin 退款复核经 APISIX pay-ops consumer 调 app-pay internal 端点；留空 = 复核页 404 隐藏 |
| `APP_CLOUD_ATTEST_SECRET` | 多副本时必填 | 分享设备证明 HMAC，各副本同值（`openssl rand -hex 32`） |
| `APP_CLOUD_ADMIN_REVIEW_TOKEN` | 启用审核预览时 | app-admin ↔ app-cloud 共享令牌，两边同值 |
| `SHARE_DOMAIN`、LangSmith 两项 | 可选 | 分享域名、tracing（模型 key 不在此列） |
| `SESSION__SECRET` | **无需配置** | 现行根 compose 与各服务均不读取（仅 `deploy/archive/china`（已归档）旧变体引用） |
| `LLM__API_KEY` | **无需配置** | 平台 AI 统一经 Higress 出网，只用 `AI_GATEWAY__API_KEY` |

- 密钥不落日志；`.env`、`secrets/` 已在 `.gitignore`，禁止提交/贴群。改 `.env` 后用 `docker compose up -d`（必要时加 `--force-recreate`）让新环境变量生效。
- **镜像构建**：根 `.dockerignore` 全局排除 `**/.env`、`**/.env.*`、`**/config/local.yaml`、`**/*.local.yaml`、`**/test/`、`**/opencode_go_key.txt`、`**/logs/`、`**/data/`；CI 运行 `scripts/check-app-ts-build-context.sh` 防回归。不要绕过根 `.dockerignore`（例如把 `app-ts/` 单独作为构建上下文）；**若某个历史镜像曾包含 `.env`，按密钥泄露处理并轮换所有相关密钥**。

## 4. Profiles 启动矩阵

| 命令 | 启动内容 | 说明 |
|---|---|---|
| `docker compose up -d --build` | 默认全栈（2026-12 实测 23 个服务）：frontend / frontend-tls / openresty / APISIX / app-ts / app-go 各服务 / app-content(-mcp) / app-pay(+独立 MySQL) / app-admin(+api) / **app-sandbox + sandbox-tls + opensandbox-server（沙箱已默认启动）** / 存储（mysql/mongo/redis/postgres/minio）/ cert-gen + cert-truststore | 首次必须 `--build` |
| `--profile ai` | 追加 Higress AI 网关（追加后用于平台 LLM/embedding 出网） | 单独执行只起 6 个服务（higress+higress-tls+mysql/mongo/redis+cert-gen），**不含**主栈 |
| `--profile sandbox` | 单独拉起沙箱三件套 | **已并入默认集合**，无需再追加；单独执行只起 8 个服务（含 mysql/mongo/redis/minio/cert-gen） |
| `--profile pay-test` | 追加 app-pay-test（回环 18002）与测试库（回环 18306） | 仅测试，不用于生产 |
| `--profile tools` | 追加 redis-commander / mongo-express | 仅内网调试 |
| `--profile pay` / `--profile admin` | 默认集合已含 app-pay / app-admin；仅单域最小栈时显式指定 | 单独执行会排除默认全栈 |
| `--profile full` | 一次启动全量（实测 29 个服务）：默认全栈（含沙箱）+ higress(+higress-tls) + pay-test(+库) + tools | 功能最全的一种启动方式（管理台默认已含支付运营） |
| `--profile note` / `quiz` / `board` / `content` | 内容域 `app-content`（+ 对应 `*-mcp`） | 单域最小栈；app-content profiles 是并集，旧 note/quiz/board 语义保留 |

> **compose profile 语义（实测 `docker compose config --services`）**：服务带 `profiles: [""]` 属于默认集合；
> **一旦传入 `--profile X`，默认集合不再自动启动**。因此上表「追加」应分两步：
>
> ```bash
> docker compose up -d --build                 # ① 默认全栈（已含沙箱）
> docker compose --profile ai up -d            # ② 追加 Higress
> ```
>
> 沙箱（app-sandbox / sandbox-tls / opensandbox-server）已在 ① 默认启动；仅需单独调试沙箱时执行
> `docker compose up -d app-sandbox sandbox-tls opensandbox-server`。
>
> 或一次到底：`docker compose --profile full up -d`。单独 `--profile ai` 只会起 6 个服务，**不会**拉起主栈。

- 只起部分服务：`docker compose up -d --build app-ts openresty apisix`（依赖按 `depends_on` 自动拉起）。
- **依赖按域划分**：`depends_on` 只声明真实启动依赖。**app-ts 只依赖自己的数据面 Mongo + Redis + PostgreSQL(pgvector)**（app-ts 不使用 MySQL；MySQL 属于 app-user/app-content/app-cloud 等 Go 服务；PG 在 compose 中为 `required: false`，单 `--profile ts` 起 app-ts 时允许缺失并按契约降级为空检索）；**MinIO 属于 app-cloud 云盘域**，不是 app-ts / OpenResty 的启动依赖——`docker compose up -d --build app-ts frontend` 不会再构建或启动 minio。minio 缺失时 app-ts 按能力降级（聊天图片内存兜底、会话文档原件不落对象存储、技能 zip 不可写），核心 chat/RAG 不受影响；需要对象存储时显式 `docker compose up -d minio` 或随 cloud 栈启动。
- 若 Mongo/Redis/网关等已由外部提供：`docker compose up -d --no-deps app-ts frontend` 只启动这两个容器（需自行保证 endpoint/网络可达）。
- **镜像策略**：第一方镜像（`atoncooper/mind-base-*`）大多 `pull_policy: never`（app-ts / minio 为 `missing`）——`never` 的必须本地构建（`docker compose build` / `up --build`）或 `docker load` 预导入；`docker compose pull` 只对基础设施镜像与 `missing` 策略的服务有效。
- **`--build` 的语义**：`docker compose up -d --build` 会重建**所有**带 `build:` 的第一方镜像（cert-gen / app-ts / frontend / Go 服务…），**不会**因为容器已在运行而跳过；重建镜像也不等于重建容器（数据卷不受影响）。只想更新代码/配置时：`docker compose build <变更的服务>` 后 `docker compose up -d --no-build`，或直接 `up -d --no-build`（完全不构建，镜像缺失会报错）。
- **MinIO 镜像（默认不构建）**：minio 服务默认只有 `image`，**不参与** `up --build` 的构建图——CI 已发布 `atoncooper/mind-base-minio`，首次 `up` 会正常 pull（或提前 `docker pull` / `docker load`）。这样避免每次更新都触发 GitHub 下载 120MB 二进制（受限网络常见 `curl: (35) TLS connect error … unexpected eof`，会直接让整个 `up` 失败）。确需本地构建/离线环境时用一次性 `docker build`（**不写进 compose**：compose 的 `--build` 是全局开关，写了 build 块就会让每次 `up --build` 都重建 minio）：
  ```bash
  docker build -t atoncooper/mind-base-minio:latest -f scripts/minio.Dockerfile scripts
  # 受限网络：注入代理或镜像源（MINIO_BINARY_MIRROR 默认 ghfast 前缀；置空可关闭 fallback）
  docker build -t atoncooper/mind-base-minio:latest -f scripts/minio.Dockerfile scripts \
    --build-arg HTTPS_PROXY=http://host.docker.internal:10808 \
    --build-arg MINIO_BINARY_MIRROR=https://ghfast.top/https://github.com/minio/minio/releases/download
  ```
  构建层带 BuildKit cache mount（`/var/cache/minio`），同一 builder 只下载一次。
- 生产建议：先 `docker compose up -d --build`（默认已含沙箱），再 `docker compose --profile ai up -d` 追加 AI 网关；app-ts 侧保持 `SANDBOX_ENABLED=true`。

## 5. HTTPS / TLS

- **入口 OpenResty**：cert-gen 在每次 `up` 前自动签发开发证书（共享 dev CA + openresty/app-content/app-pay/MCP 叶子）到仓库根 `secrets/certs/`（`openresty` / `app-content` / `app-content-mcp` 子目录；app-pay 例外仍写 `app-pay/certs/`），幂等且过期/缺失自动重签；自签会告警，仅适合内网验证。
- **生产替换**：正式 `fullchain.pem`/`privkey.pem` 放 `secrets/certs/openresty/`（或 `MB_CERT_KEEP=1` 让 cert-gen 不覆盖；正式证书需覆盖域名 SAN），然后 `docker compose restart openresty`。Let's Encrypt 用 `bash scripts/setup-ssl.sh letsencrypt <domain> <email>`（临时停 openresty 用 80 端口验证）。
- `openresty/nginx.conf` 的 443 server 默认启用（证书路径 `/etc/openresty/certs/fullchain.pem` 与 `privkey.pem`）；80 保留 ACME challenge；两者共用 `locations.conf`。
- 反向代理注意：`/chat` 等 SSE 必须关 buffering；`/cloud/` 上传上限 5g 并**经 APISIX forward-auth**；`/cloud/s/`、`/cloud-stream/`、`/minio-proxy/` 由 edge 直连并缓存。业务 API 路由在 APISIX，页面/静态/媒体分发在 `openresty/locations.conf`。
- **app-pay**：`server.ssl` 默认启用，证书默认 `certs/pay.crt` 与 `certs/pay.key`，生产用 `PAY_TLS_CERT`/`PAY_TLS_KEY` 覆盖；证书缺失启动自检拒绝启动；APISIX 的 `upstream-app-pay` 走 HTTPS（当前仅加密不校验证书）。
- **app-content（board 面）**：默认 HTTPS-only；显式证书用 `CONTENT__SERVER__TLS__CERT`/`...__KEY`；APISIX 只读挂其 `dev-ca.crt`，首次起栈后 `/board/*` 报证书/502 时 `docker compose restart apisix` 刷新信任锚。
- **MCP（app-content-mcp）**：默认回环 HTTP（8019）；跨机设 `CONTENT_MCP_TLS_ENABLED=true` 并让客户端信任 dev CA（`secrets/certs/app-content-mcp/dev-ca.crt`）。

## 6. 监控与日志

| 服务 | 健康/指标端点（容器内） | 备注 |
|---|---|---|
| app-ts | `:8000/health`、`:8000/agent/runtime` | health 含向量库（`vector.available`，PostgreSQL/pgvector）可用性；runtime 含队列/超时/breaker |
| app-go 服务 | app-user 8006、app-content 8004（HTTPS，三面共用；宿主调试口 `APP_CONTENT_PORT`）、app-cloud 8007 的 `/health` | app-cloud 另有 `/metrics`；app-content board 面为 HTTPS |
| app-content-mcp | `:8019/health` | 内容域 MCP server（board+note+quiz 12 工具，单端点 `/mcp`） |
| app-pay | `:8002/health`（HTTPS，真实 DB 探测）+ `/actuator/{health,metrics,prometheus}` | |
| app-admin-api | `:8016/health` | 主库不可用 503；支付库配置了但不可用 → 503 `pay database unavailable`；否则 `pay:"ok"\|"disabled"` |
| app-sandbox | `:8017/health`、`/ready`（MySQL ping）、`/metrics` | |
| opensandbox-server | `:8080/health` | |
| 基础设施 | compose healthcheck / 依赖链（mysql、mongo、redis、postgres、minio 等） | `docker compose ps` 看 healthy |

> 入口 OpenResty 的 `/health` 会转发到 APISIX，而 APISIX 未声明该路由——**不要把入口 `/health` 当健康判据**；用容器 healthcheck、直连回环端口或 `docker compose exec` 检查。

- 日志：`docker compose logs -f <service>`；app-go/app-pay/MCP 同时写 `/app/logs`（lumberjack 轮转，命名卷 `*_logs`；app-content 用 `app_content_logs`）；**app-ts 同时写 `/app/logs`（rotating-file-stream 按大小/时间轮转 + gzip，保留 14 个，命名卷 `app_ts_logs`，字段/脱敏/运维命令见 [logging.md](logging.md)）**；OpenResty 在容器 stdout/stderr。
- **app-ts 本地临时文件（文档解析）**：解析时把原件下载到容器内 `os.tmpdir()`（默认 `/tmp/mindbase-agent`，目录含 uid 哈希 + 轮次 id，回合结束由程序删除），**容器 `/tmp` 必须可写**（`read_only: true` 时给 `/tmp` 挂 tmpfs 或用 `TEMP_FILES__DIR` 指到可写卷）；建议宿主机/容器 `ulimit -n ≥ 8192`（全局临时文件上限 32、并发写 8，见 [temp-files.md](temp-files.md)）。
- 审计：`pay-audit.jsonl`（app-pay 卷 `/app/logs`，365 天哈希链；**app-admin 的资金审计同名同格式，落 `app_admin_logs` 卷**）、`admin_audit`（MySQL mind_base，app-admin 全部后台操作）、`sandbox_audit`（MySQL mind_base，app-sandbox）；学术证据在 Mongo `academic_runs`。
- 建议外部监控：入口 `GET /` + 各服务回环 health；Prometheus 抓取 app-cloud/app-sandbox/app-pay 指标；日志集中采集容器 stdout。

## 7. 备份与恢复

先 `mkdir -p backup`；数据库密码用容器内环境变量取（不要在命令行明文）。

```bash
# MySQL（3 个独立实例/库）
docker compose exec -T mysql sh -c 'exec mysqldump -uroot -p"$MYSQL_ROOT_PASSWORD" --single-transaction --routines --triggers mind_base' > backup/mind_base.sql
docker compose exec -T app-pay-mysql sh -c 'exec mysqldump -uroot -p"$PAY_MYSQL_ROOT_PASSWORD" --single-transaction app_pay' > backup/app_pay.sql

# 恢复示例（MySQL）
docker compose exec -T mysql sh -c 'exec mysql -uroot -p"$MYSQL_ROOT_PASSWORD" mind_base' < backup/mind_base.sql
```

- **MongoDB**：官方 `mongo:7` 镜像不保证自带 `mongodump`，推荐**停写后备份数据卷**：`docker compose stop mongo` → 确认卷 `docker volume ls -q | grep -E '(^|_)mongo_data$'` → `docker run --rm -v <volume>:/data -v "$PWD/backup":/backup alpine tar czf /backup/mongo_data.tgz -C /data .` → `docker compose start mongo`；恢复=停 mongo、解包回卷、启动。若环境已有 `mongodump`，也可对 `mind_base` 与 `mind_base_ts` 分别 `--archive --gzip`。
- **PostgreSQL（pgvector 向量库）**：`pg_dump -Fc` 在线逻辑备份；恢复用 `pg_restore`。向量是**派生数据**，也可以不备份：删表后由 app-cloud 的 `cloud_vector_tasks` 重放（`scripts/reindex-cloud-vectors.sh --apply`）重建。示例：
  ```bash
  docker compose exec -T postgres pg_dump -U mindbase -d mind_base_ts -Fc > backup/mind_base_ts.dump
  # 恢复（先停 app-ts 写入）
  docker compose stop app-ts
  docker compose exec -T postgres pg_restore -U mindbase -d mind_base_ts --clean --if-exists < backup/mind_base_ts.dump
  docker compose start app-ts
  ```
- **MinIO（命名卷）**：同理先停写再拷卷（`minio_data`）。恢复统一为：`docker compose stop <svc>` → `docker run --rm -v <volume>:/data -v "$PWD/backup":/backup alpine sh -c 'cd /data && tar xzf /backup/<file>.tgz'` → `docker compose start <svc>`。
- **证书与密钥**：`.env`、`secrets/`（`api_key_encryption_key` + `certs/`：`openresty` / `app-content` / `app-content-mcp` / `postgres`）、`app-pay/certs`（例外）必须随备份保存（丢主密钥=用户凭证不可恢复；PostgreSQL 私钥为 postgres(999) 0600，备份/拷贝需 root）。
- **顺序**：升级/迁移前先备份 MySQL+Mongo；app-pay 由 Flyway 前向迁移（不可逆），回滚代码前先恢复对应库备份。
- `docker compose down` 保留卷；`docker compose down -v` 删除全部数据卷（生产严禁）。

## 8. 扩容与多实例

| 服务 | 多实例能力 | 说明 |
|---|---|---|
| openresty / frontend / APISIX | 无状态，可扩 | 单机 compose 受宿主端口限制；多副本应上 K8s/Swarm |
| app-go 服务 | 无状态，可扩 | APISIX upstream 当前每服务单 node，扩容需同步改 upstream 或走 OpenResty 变量解析 |
| app-cloud | **支持** `docker compose up -d --scale app-cloud=2` | 宿主端口池 8007-8009；OpenResty `resolver 127.0.0.11 valid=10s` 自动纳用（APISIX upstream 为静态块，扩容/换 IP 需 reload）；后台任务租约锁 + Mongo outbox 认领；多副本必须同 `APP_CLOUD_ATTEST_SECRET`；APISIX upstream 仍单 node（仅 workspaces 兜底） |
| app-ts | 当前按单副本运行 | 进程内 admission/计划/限流/缓存，扩副本前需外置 |
| app-pay | 单实例语义（JobLease 防 job 翻倍） | 订单状态机/回调幂等依赖条件更新；多实例前评估内存态闸门 |
| app-sandbox | 单副本 | 进程内幂等缓存 + 单 sweeper；扩副本需 leader election/幂等落库 |
| 有状态存储 | 单实例 | MySQL/Mongo/Redis/PostgreSQL/MinIO 的 HA 见 deploy/k8s 路线 |

## 9. 沙箱部署（代码执行）

链路：`app-ts` → APISIX `/internal/sandbox/*`（key-auth）→ `app-sandbox`（租约/配额/审计）→ OpenSandbox lifecycle → sandbox 容器。

```bash
# .env（沙箱相关）
OPENSANDBOX_API_KEY=<openssl rand -hex 32>   # 两侧同值
SANDBOX_ENABLED=true                        # app-ts 侧启用
SANDBOX_ADMIN_TOKEN=<openssl rand -hex 32>  # 管理面板令牌（可空=面板禁用）

# Smart Sandbox 硬化运行镜像（首次部署必须先构建，或把 SANDBOX_RUNTIME_IMAGE 指向已推送镜像）
bash deploy/sandbox/build.sh

docker compose up -d --build                 # 默认全栈（含沙箱三件套）
docker compose up -d app-sandbox sandbox-tls opensandbox-server  # 仅单独补起沙箱（可选）
```

- **Smart Sandbox（2026-11-28 起）**：运行镜像默认 `mindbase-sandbox-python:3.12-hardened`（禁 pip/ensurepip + shim），
  用户沙箱按 uid 挂载持久卷 `sandbox-ws-{uid}`（`/workspace`，含 `/code`、`/output` 软链）；
  第三方包只由管理员在管理台「沙箱 → 依赖管理」一键安装到只读包层 `sandbox-packages`；
  缺失依赖会记录并在管理台展示；产物/工作区有 TTL+配额 LRU 回收。详见
  [smart-sandbox.md](smart-sandbox.md) 与 [code-execution.md](code-execution.md) §5。
- 数据卷：`sandbox-ws-*`、`sandbox-packages` 是持久命名卷，**不要 `docker volume prune`**；清理走管理台
  「存储管理」或 TTL sweeper。首次沙箱创建会拒绝使用缺失的硬化镜像（先在宿主构建/拉取）。
- 单机 compose 的 `opensandbox-server` 挂载宿主 Docker socket 创建 sibling sandbox 容器：**docker socket ≈ root**，只允许可信单机；多租户/生产用 K8s 隔离（[deploy/k8s/40-sandbox/README.md](../deploy/k8s/40-sandbox/README.md)）。
- 运行时默认 `SANDBOX_RUNTIME_TYPE=opensandbox`；仅本地演示可设 `fake`（不会真实隔离执行）。
- 验证：`curl -fsS http://127.0.0.1:8017/health`、`/ready`；`curl -fsS -H "OPEN-SANDBOX-API-KEY: $OPENSANDBOX_API_KEY" http://127.0.0.1:8080/health`。
- 单机最小部署：[deploy/docker/opensandbox/README.md](../deploy/docker/opensandbox/README.md)；生产 K8s（热池/NetworkPolicy/Helm）：[deploy/k8s/40-sandbox/README.md](../deploy/k8s/40-sandbox/README.md)。

## 10. Kubernetes 部署（摘要）

完整清单、Secret/ConfigMap、节点分工与运维见 [deploy/k8s/README.md](../deploy/k8s/README.md)。顺序：

```bash
# ① Secret/ConfigMap（仓库根执行；完整清单见 README §1/§1b）
kubectl -n mind-base create secret generic mindbase-env --from-env-file=.env
# ⚠️ deploy/k8s 清单仍是 nginx 版（待同步 OpenResty）；以下命令按现有清单保留，迁移后改为 openresty-tls / openresty-conf
kubectl -n mind-base create secret generic nginx-tls --from-file=fullchain.pem=secrets/certs/openresty/fullchain.pem --from-file=privkey.pem=secrets/certs/openresty/privkey.pem
kubectl -n mind-base create secret generic api-key-encryption-key --from-file=api_key_encryption_key=secrets/api_key_encryption_key
kubectl -n mind-base create configmap mysql-init-sql --from-file=system.sql=db/system.sql
kubectl -n mind-base create configmap apisix-config --from-file=config.yaml=apisix/config.yaml --from-file=apisix.yaml.template=apisix/apisix.yaml.template --from-file=render-config.sh=apisix/render-config.sh
kubectl -n mind-base create configmap nginx-conf --from-file=nginx.conf=openresty/nginx.conf --from-file=locations.conf=openresty/locations.conf

# ② 沙箱（可选，先于主栈）；③ 主栈（namespace: mind-base）
bash deploy/k8s/40-sandbox/install.sh
kubectl apply -k deploy/k8s
kubectl -n mind-base get pods -w
```

- 入口是 nginx `Service type=LoadBalancer`（裸集群配 `metallb.yaml`），**无 Ingress 资源**；域名/证书走 `nginx-tls` Secret。
- 管理台（app-admin，含支付运营/沙箱/账户/审计）与 app-sandbox 在 K8s 中通过 `kubectl port-forward` 访问，不对外暴露。

## 11. 升级与回滚

```bash
cd /opt/mind-base && git pull
docker compose build              # 重建带 build 的第一方镜像（minio 默认不在其中，走发布镜像）
docker compose up -d
# 只重建改动服务（更快、不碰其他镜像）：
# docker compose build app-ts frontend && docker compose up -d --no-build app-ts frontend
# minio 镜像缺失/需要改 Dockerfile 时才显式构建：
# docker build -t atoncooper/mind-base-minio:latest -f scripts/minio.Dockerfile scripts
# 回滚：切回上一个可用 commit 后重建
git checkout <last-good-commit> && docker compose build && docker compose up -d
```

- **镜像**：第一方镜像大多 `never`（app-ts 为 `missing`），`docker compose pull` 拉不到新版本，必须 `build`；预构建/CI 镜像用 `docker load` 导入后 `up -d`（升级前记录旧镜像 ID，回滚可 `docker tag` 回去）。
- **数据库迁移**：app-pay 启动时 Flyway 自动执行 `db/migration/V*.sql`（前向迁移、`baseline-on-migrate`）；MySQL 主库 `db/system.sql` 只在首次初始化执行；app-go/app-content/app-sandbox 启动时 `CREATE TABLE IF NOT EXISTS`/AutoMigrate 增量建表；Mongo 无迁移。**回滚代码前先恢复对应数据库备份**，不要依赖逆向迁移。
- **向量**：更换 embedding 模型或维度会使现有 `vector(1024)` 向量表不兼容——app-ts 启动按 RED LINE 重建空表，必须全量重新嵌入（`scripts/reindex-cloud-vectors.sh --apply`，先 `--dry-run` 评估成本）；升级前确认不做模型切换。
- 数据卷在 `up -d`/`down` 间保留；只有 `down -v` 会清空。

## 12. 故障排查

| 现象 | 常见原因与处理 |
|---|---|
| 502 Bad Gateway | 上游未就绪：`docker compose ps` 看 apisix/frontend/app-ts；`docker compose logs openresty`；APISIX 为 standalone，查 `logs apisix`（渲染/启动失败，确认 `conf/apisix.yaml` 以 `#END` 结尾） |
| 401 / 403 | 会话过期（app-user auth 路由 forward-auth 401）；服务间 `/internal/*` 需 `APISIX_CONSUMER_KEY`（key-auth）；直连应用端口绕过网关也会 401（只信任网关注入的 X-Uid） |
| app-pay 起不来 | 证书缺失（`PAY_TLS_CERT` 路径错/未生成 → 启动自检拒绝）；Flyway 迁移失败；`app-pay-mysql` 未 healthy |
| app-ts 功能降级 | Mongo/PostgreSQL(pgvector)/Redis 不可用时启动日志出现 `memory fallback` / `[PGVECTOR] ... degraded`；服务仍可用但数据不落/检索为空（`/health` 的 `vector.available=false`），修复依赖后重启 |
| 沙箱不可用 | 沙箱容器未启动（`docker compose ps` 查 app-sandbox / sandbox-tls / opensandbox-server）或 app-ts 侧 `SANDBOX_ENABLED` 非 true；`/ready` 失败（MySQL ping）；`OPENSANDBOX_API_KEY` 两侧不一致；查 `logs app-sandbox opensandbox-server` |
| 管理台 3001 打不开 | 仅回环：`ssh -L 3001:127.0.0.1:3001 user@host` 后访问 http://127.0.0.1:3001；`APPADMIN__SECURITY__IP_ALLOWLIST` 会拦截来源 IP |
| 端口冲突 | 改 `docker-compose.yml` 对应服务的 `ports:` 字面量（不再经 .env）；`docker compose ps` 查看占用 |
| 内存/磁盘告警 | PostgreSQL/MinIO 为大件：`docker stats`、`docker system df -v`；必要时迁数据卷到更大磁盘 |

## 相关文档

- [architecture.md](architecture.md)：服务/端口/路由/数据归属；[configuration.md](configuration.md)：配置体系与密钥清单
- [setup-guide.md](setup-guide.md)：本地 Docker 起步
- 专项：[app-cloud.md](app-cloud.md)、[app-content.md](app-content.md)、[app-pay.md](app-pay.md)、[app-admin.md](app-admin.md)、[academic-agent.md](academic-agent.md)、[code-execution.md](code-execution.md)
- 机器可读部署清单：[deploy/k8s/README.md](../deploy/k8s/README.md)、[deploy/docker/opensandbox/README.md](../deploy/docker/opensandbox/README.md)
