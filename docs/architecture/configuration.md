# 配置体系

> ⚠️ **Python backend（`app/`，含 `app/config/*.yaml` 分层配置）已于 2026-10-06 彻底退役**——旧的 `default.yaml → config.yaml → local.yaml` 四层合并体系随之消亡。现在是**多服务各管各的配置**，本文描述现行体系。服务清单与端口见 [architecture.md](./architecture.md)。

## 总原则

1. **.env 只放密钥/敏感信息**（API key、含密码的连接串），见 [.env.example](../../.env.example)；普通配置（开关/模型名/超时/并发/CORS 等）一律进各服务自己的 YAML。
2. **命名规则**：环境变量用双下划线嵌套到 YAML 字段（`MINIO__ACCESS_KEY` → `minio.access_key`），各服务有自己的前缀（app-user 沿用 `APPAUTH__`/`APPSETTINGS__` 两套；app-content 用 `CONTENT__`，旧 `APPBOARD__`/`APPNOTE__`/`APPQUIZ__` 仅数据源兼容；其余 `APPCLOUD__`/…）。
3. **优先级**（多数服务一致，以各自 config loader 为准）：YAML 默认值 < `.env`（godotenv）< 真实环境变量（compose `env_file` / `environment:` 注入）。
   **app-ts 例外**：本地运行时由 `src/bootstrap/env.ts` 默认加载 **`app-ts/.env`**（不是项目根 `.env`；容器仍由 compose `env_file` 注入根 `.env`）。`APP_TS_ENV_FILE` 可指定其他路径，`APP_TS_ENV_DISABLED=1` 关闭；文件不覆盖已有真实环境变量，测试环境不自动加载。

## 2026-11-22：`.env` 收敛为"仅密钥"

`.env.example` 已重写为**纯密钥清单**；`docker-compose.yml` 中
原本用 `${VAR:-default}` 从 `.env` 取值的**非密钥项**已全部落成配置文件里的字面量：

| 类别 | 现在写在哪 | 例子（原 env 名） |
|------|-----------|------------------|
| 宿主端口 | compose `ports:` 字面量（旧 env 名不再读取） | `APP_TS_PORT` / `MYSQL_PORT` / `*_UI_PORT` / `OPEN_SANDBOX_PORT` |
| 资源上限 | compose `cpus/mem_limit` 字面量 | `APPSANDBOX_CPUS` / `OPEN_SANDBOX_MEMORY` / `APP_TS_MEM_LIMIT` |
| 镜像/构建选择 | compose `image:` / `dockerfile:` 字面量 | `OPEN_SANDBOX_IMAGE` / `OPEN_SANDBOX_SANDBOX_IMAGE` / `APP_PAY_DOCKERFILE` |
| 服务行为（开关/阈值/endpoint/路径） | compose `environment:` 字面量（服务仍按 env 读取；需要长期默认值时再进该服务 YAML） | `EMAIL__ENABLED` / `GOOGLE__ENABLED` / `SANDBOX_ENABLED` / `CLOUD_ORPHAN_*` / `CLOUD_SWEEP_*` / `MINIO__ENDPOINT` / `APPADMIN__*` |
| 部署域名/分享域名 | compose 字面量（前端 build args 也在此） | `SHARE_DOMAIN` / `SHARE_PUBLIC_IP` / `NEXT_PUBLIC_API_URL` |
| 服务直接读取 env 的开关（代码内 `os.Getenv`，无 YAML 键） | compose 字面量 | `MYSQL_TLS_MODE` / `LANGCHAIN_TRACING_V2` / `LANGSMITH_*`（非密钥部分） / `ALIPAY_ENABLED` / `ALIPAY_GATEWAY_URL` / `ALIPAY_NOTIFY_URL` / `EMAIL__FROM_EMAIL` |

**仍然必须留在 `.env` 的**：密码、API key、token、加密密钥、带凭据的 DSN
（`RDBMS__URL` / `MONGO__URI` / `REDIS__URL` / `POSTGRES__PASSWORD` / `PAY_ADMIN_RDBMS_URL`）、
APISIX consumer key、支付/支付宝密钥、沙箱与 MCP 令牌、MCP OAuth 内省客户端 secret（`MCP_OAUTH_RESOURCE_SERVER_SECRET`）等，见
[`.env.example`](../../.env.example)。

升级已有部署：

1. 从 `.env` 删除非密钥行（端口、开关、域名、镜像 tag、资源上限、用户名等）——
   这些值现在由配置文件兜底，删除后 `docker compose config` 结果不变；
2. 需要与默认值不同的部署，直接改对应 compose / 服务 YAML（提交进 git），
   不要在 `.env` 里重新加变量；
3. `deploy/{docker,china,swarm,k8s}` 同样只需在 `.env` 提供密钥；栈内的端口/路径/
   资源等覆盖项都写在各自 yml 的默认值里。

> 例：`APP_PAY_DOCKERFILE=Dockerfile.local`（宿主已 `mvn package` 的快速路径）不再是
> `.env` 项 —— 需要时在 `docker-compose.yml` 的 `app-pay.build.dockerfile` 里改。

### 配置了但实际没生效：先核对这四件事

1. **根 `.env` 不是整包注入**：只有 compose `environment:`/`env_file:` 显式映射的键才进容器。旧版本遗留键（如 `MILVUS__URI`、`NEO4J_PASSWORD`、`APPTASK_*`、`PAYADMIN__*`、`BOARD_MCP_AUTH_TOKEN`、`USER_MCP__ENCRYPTION_KEY`、`SKILL_STORE__API_KEY`）已随模块删除/改名，不再被读取；`AI_GATEWAY__BASE_URL`、`ALIPAY_GATEWAY_URL`、`EXTERNAL_MCP__*` 等部署差异按上文用 compose override 或服务 YAML 提供。遇到「配了没效果」先确认键是否仍在 compose 映射里。
2. **镜像与数据库版本要一起升级**：只重建部分服务会出现新旧混跑。旧镜像可能仍要求已删除的变量（例如旧 `app-pay` 要求 `PAY_EXECUTOR_TOKEN`，新代码不再读取）；新镜像可能带新代码/新迁移。拉代码后重建所有受影响服务并 `docker compose up -d`，同时按各服务文档做数据库迁移前备份。
3. **已发布的 Flyway 迁移不可修改**（哪怕只改注释）：会改变 checksum，使已有 `flyway_schema_history` 的库在启动时因 `checksum mismatch` 失败。结构变更只能新增 `V{n+1}`；`app-pay` 的 `MigrationImmutabilityTest` 会拦截对已登记迁移的修改。
4. **Coding Plan 不在 `.env`**：套餐存在 `app-user` 的 `coding_plans` 表，走 VIP/SVIP/PROMAX 会员校验。若 `app-pay` 不可用，`GET /settings/coding-plans` 返回 503，`app-ts` 会员查询 fail-open 为 free，模型选择器就会「看不到」已配置的套餐。先查 `docker compose ps`、`docker logs mind-base-app-pay` 与 Flyway 校验；会员查询恢复后无需重配 Coding Plan。

compose 冒烟检查（CI 同样执行）：`docker compose config --format json | python3 scripts/check_compose_effective_env.py`，会断言 `PAY_INTERNAL_KEY`、MCP 服务 key 等回退值在生效配置里非空且两侧一致；也会断言 app-user 与 app-content-mcp 的 OAuth 内省 secret 同值或同空、且不等于其它既有密钥。

## 组件配置目录：`deploy/config/`

第三方基础设施组件（Redis / MySQL / MongoDB / PostgreSQL(pgvector)）的**非密钥**配置放在
[`deploy/config/`](../../deploy/config/README.md)，由 compose 栈只读挂载、由 K8s 用同一份
文件生成 ConfigMap（`mysql-conf` / `mongo-conf` / `redis-conf` / `postgres-conf`）：

| 组件 | 文件 | 挂载点 |
|------|------|--------|
| PostgreSQL | `deploy/config/postgresql/postgresql.conf` + `pg_hba.conf` + `init/01-vector.sql` | `/etc/postgresql/postgresql.conf`（`config_file`）、`/etc/postgresql/pg_hba.conf`（`hba_file`）、`/docker-entrypoint-initdb.d/01-vector.sql` |
| Redis | `deploy/config/redis/redis*.conf` | `/usr/local/etc/redis/redis.conf` |
| MySQL | `deploy/config/mysql/conf.d/00-base.cnf` + `10-tls.cnf` + `95-binlog.cnf` + `entrypoint-autosize.sh` | `/etc/mysql/conf.d/*.cnf`（容量由 entrypoint 生成 99-auto-sizing.cnf） |
| MongoDB | `deploy/config/mongodb/mongod.tmpl.conf` + `entrypoint-autosize.sh` | `/tmp/mongod.conf`（渲染） |

- 文件里**不出现密码/密钥**：口令仍走 `.env`（compose env / K8s Secret）
  或命令行参数（如 `redis-server ... --requirepass $REDIS_PASSWORD`）；
- 每栈差异用带后缀的变体（`.client` / `.plain` / `.k8s`）：根 compose 用 TLS 版，
  client/Lite 用轻量版，拆分部署（deploy/docker）用 plain 版，K8s 用 plain/k8s 版；
  MinIO 无配置文件），详见 `deploy/config/README.md` 的"例外"。

## endpoint / 连接组件与密钥边界

- **endpoint、服务名、端口、模型名、开关、超时、并发** → 写各服务 YAML（app-ts `config/default.yaml`、app-user/app-cloud 等 `default.yaml`）；
- **密钥、含密码的连接串**（API key、AccessKey、RDBMS/Mongo/Redis DSN）→ 只放 `.env` 或 Docker secret / `_FILE`；
- Docker compose 只显式注入各服务需要的密钥/连接串与少量部署差异；`APP_*_BASE_URL`、`CONTENT_MCP__URL`、AI 网关地址、TLS/日志/沙箱参数等写在各服务 YAML（`app-ts/config/default.yaml`、`app-go/*/default.yaml`、`app-pay/.../application-docker.yaml`）或 compose override；
- 本地非 Docker 开发需要 127.0.0.1 时，用各服务支持的 `config/local.yaml`（gitignored）或环境变量覆盖；`.env` 只放密钥/连接串，Compose 不再整文件注入 `.env`。

## 各服务配置入口

| 服务 | 配置入口 | env 前缀 | 敏感值占位符 |
|------|---------|---------|------|
| app-ts | `app-ts/src/config/`（`default.yaml` + loader；`postgres:` 连接 + `vector:` 表/索引段） | 无前缀（如 `POSTGRES__*`、`VECTOR__INDEX_MODE`、`REDIS__URL`、`MONGO__URI`） | `AI_GATEWAY__*`（**唯一模型凭证**；OCR/embedding/rerank 复用）；`POSTGRES__PASSWORD`；`CONTENT_MCP__API_KEY`（入站 MCP 服务 key，可由管理台动态 Key 或 `CONTENT_MCP_SERVICE_KEY` 提供） |
| app-user | `app-go/app-user/default.yaml`（服务根目录，embed 进二进制；单文件含 auth/settings 两段；`auth.mcp_oauth` 为 MCP OAuth AS；`settings.user_mcp_keys` 为个人 MCP Key 代理） | `APPAUTH__`（auth）/ `APPSETTINGS__`（settings） | auth：`EMAIL__*`/`REDIS__URL`；settings：`RDBMS__URL`/`MINIO__*`/`AI_GATEWAY__*`；主密钥走 `_FILE`；MCP OAuth：`MCP_OAUTH_RESOURCE_SERVER_SECRET`（→ `APPAUTH__MCP_OAUTH__RESOURCE_SERVER_CLIENT_SECRET`）、可选 `MCP_OAUTH_ISSUER/API_BASE_URL/AUTHORIZATION_PAGE_URL/RESOURCE_URL`；个人 MCP Key 代理：`MCP_KEY_USER_MANAGE_KEY`（→ `APPSETTINGS__USER_MCP_KEYS__ADMIN_KEY`）、可选 `APPSETTINGS__USER_MCP_KEYS__ADMIN_BASE_URL` / `APPSETTINGS__USER_MCP_KEYS__TIMEOUT_MS` |
| app-cloud | `app-go/app-cloud/internal/config/default.yaml` | `APPCLOUD__` | `MINIO__*`/`AI_GATEWAY__*`/`MONGO__URI`/`REDIS__URL`；AI 核心调用 app-ts（`APPCLOUD__APP_TS__*`）；提取码加密密钥走 `_FILE`（同 app-user 主密钥） |
| app-content | `app-go/app-content/default.yaml`（服务根目录，embed；进程级 + 唯一 database 段 + quiz 参数） | `CONTENT__`（数据源 `CONTENT__DATABASE__*`；旧 `APPBOARD__`/`APPNOTE__`/`APPQUIZ__` 兼容但须一致） | `RDBMS__URL`/`MONGO__URI`/`REDIS__URL` 仍可作为共享来源；TLS 走 `CONTENT__SERVER__TLS__*` |
| app-content-mcp（内容域 MCP：board/note/quiz 12 工具） | 代码内默认值（少量 env，无 embed YAML） | `CONTENTMCP__`（三域共用一份） | `APISIX_MCP_KEY`（compose 注入上游 `CONTENTMCP__UPSTREAM__API_KEY`）；`CONTENT_MCP_SERVICE_KEY`（旧静态入站 `SERVICE_API_KEY`）；`MCP_KEY_VERIFY_KEY`（动态 Key 校验，含用户个人 Key；app-content-mcp 映射为 `CONTENTMCP__KEYSERVICE__API_KEY`；`MCP_KEY_ISSUE_KEY` 是 app-admin 内部编程签发凭据、`MCP_KEY_USER_MANAGE_KEY` 是 app-user↔app-admin 个人 Key 管理凭据，二者都不注入本服务，详见 [MCP API Key 管理](../mcp-api-keys.md)）；**OAuth RS**：`MCP_OAUTH_RESOURCE_SERVER_SECRET`（→ `CONTENTMCP__OAUTH__CLIENT_SECRET`）、`CONTENTMCP__OAUTH__ISSUER/RESOURCE_URL/RESOURCE_METADATA_URL/INTROSPECTION_URL/CLIENT_ID` |
| app-pay | `application.yaml` + docker/test profile 变体（Flyway 管 schema） | 经 `${VAR:默认}` 占位符 | `PAY_MYSQL_*`/`ALIPAY_*`/`PAY_TLS_*` |
| app-admin | `app-go/app-admin/default.yaml`（embed）+ `-config` 覆盖层 | `APPADMIN__` | `APPADMIN__RDBMS__URL`；`APPADMIN__SEED__USERNAME`/`APPADMIN__SEED__PASSWORD`（种子账户）；`APPADMIN__SESSION__TTL_MINUTES`；`APPADMIN__MCP__VERIFY_KEY`（内部 MCP Key 校验）；`APPADMIN__MCP__ISSUE_KEY`（内部 MCP Key 签发）；`APPADMIN__MCP__USER_MANAGE_KEY`（用户个人 MCP Key 管理 `/internal/mcp-keys/user/:uid/*`，须与 VERIFY_KEY / ISSUE_KEY 均不同）；支付运营 `APPADMIN__PAY_RDBMS__URL`/`APPADMIN__PAY__OPS__KEY`/`APPADMIN__PAY__AUDIT_FILE` |
| frontend | 构建期 `NEXT_PUBLIC_API_URL`/`NEXT_PUBLIC_APISIX_HOST`（compose 插值）；运行时 `SHARE_DOMAIN`/`SHARE_PUBLIC_IP`（分享域名链，见 [根 README](../../README.md)） | — | — |

app-user 单进程监听 8006，认证与设置共用该端口。

### MCP OAuth 2.1 配置入口

- **app-user（AS）**：`auth.mcp_oauth`（`default.yaml` 已含全部默认值：issuer `https://localhost`、api_base_url `https://localhost/mindbase/api/v1`、authorization_page_url `https://localhost/oauth/authorize`、resource `https://localhost/mindbase/api/v1/mcp`、TTL 3600/2592000/600、`dcr_enabled:true`、`resource_server_client_id:mcp-resource-server`、`clients:[]`）。用 `APPAUTH__MCP_OAUTH__*` 覆盖；`APPAUTH__MCP_OAUTH__CLIENTS_JSON` 传预注册客户端 JSON 数组（整体覆盖 YAML）。
- **app-content-mcp（RS）**：无 YAML，全部为 env `CONTENTMCP__OAUTH__*`：`ISSUER`、`RESOURCE_URL`、`RESOURCE_METADATA_URL`、`INTROSPECTION_URL`、`CLIENT_ID`、`CLIENT_SECRET`、`CACHE_TTL_SECONDS`（15）、`NEGATIVE_CACHE_TTL_SECONDS`（5）、`TIMEOUT_MS`（2000）。`CLIENT_SECRET` 为空即 OAuth 关闭（API Key 仍可用）。
- **密钥**：唯一必需 secret 是 `.env` 的 `MCP_OAUTH_RESOURCE_SERVER_SECRET`，Compose 同时映射为 app-user `APPAUTH__MCP_OAUTH__RESOURCE_SERVER_CLIENT_SECRET` 与 app-content-mcp `CONTENTMCP__OAUTH__CLIENT_SECRET`（`scripts/init-env.sh` 生成，≥16 字符、独立于其他 secret）；app-user 也支持裸 env `MCP_OAUTH_RESOURCE_SERVER_SECRET` 兜底。无 `_FILE` 约定。
- **部署差异（公开 origin）**：`MCP_OAUTH_ISSUER`、`MCP_OAUTH_API_BASE_URL`、`MCP_OAUTH_AUTHORIZATION_PAGE_URL`、`MCP_OAUTH_RESOURCE_URL`、`MCP_OAUTH_RESOURCE_METADATA_URL` 为可选的公开地址覆盖（默认 `https://localhost` 系；非密钥，`.env.example` 现以注释示例列出完整 5 项）。Compose 与 `deploy/docker` 通过 compose 环境插值映射；**K8s 已可选映射**：app-user 的 `APPAUTH__MCP_OAUTH__ISSUER` / `API_BASE_URL` / `AUTHORIZATION_PAGE_URL` / `RESOURCE` 与 app-content-mcp 的 `CONTENTMCP__OAUTH__ISSUER` / `RESOURCE_URL` / `RESOURCE_METADATA_URL` 均以 `optional: true` 的 `secretKeyRef` 读取 `mindbase-env`（来自 `.env` / `.env.k8s`；app-user 键为 `MCP_OAUTH_ISSUER` / `MCP_OAUTH_API_BASE_URL` / `MCP_OAUTH_AUTHORIZATION_PAGE_URL` / `MCP_OAUTH_RESOURCE_URL`，app-content-mcp 键为 `MCP_OAUTH_ISSUER` / `MCP_OAUTH_RESOURCE_URL` / `MCP_OAUTH_RESOURCE_METADATA_URL`），缺失/为空时不注入 → 回落 `default.yaml` 的 localhost 默认值。对外域名部署须在 `.env`/`.env.k8s` **同时设置完整 5 项**并重建 Secret/Pod，保持 issuer/resource/PRM 一致。`deploy/docker` 与 K8s 的内省 URL 为 `http://app-user:8006/oauth/introspect`（app-user 明文 HTTP），Compose 根栈为 `https://app-user:8006/oauth/introspect`。
- 完整端点/scope/客户端/安全边界与 `MCP_OAUTH_*` 列表见 [mcp-oauth.md](./mcp-oauth.md)；MCP API Key 的 `MCP_KEY_VERIFY_KEY` 等见 [mcp-api-keys.md](../mcp-api-keys.md)。

### MCP 个人 API Key 配置入口（用户自助）

- **app-admin**：`mcp.user_manage_key`（`default.yaml` 默认空）由 `APPADMIN__MCP__USER_MANAGE_KEY` 覆盖（`.env` 的 `MCP_KEY_USER_MANAGE_KEY`，Compose 根栈/deploy/docker/K8s 均显式映射；K8s `mindbase-env` optional `secretKeyRef`）。为空 = `/internal/mcp-keys/user/:uid/*` 返回 503（fail closed，不影响 verify/issue/管理台）。
- **app-user（settings 代理）**：`settings.user_mcp_keys`（`default.yaml`：`admin_base_url: https://app-admin-api:8016`、`admin_key: ""`、`timeout_ms: 5000`），env 为 `APPSETTINGS__USER_MCP_KEYS__ADMIN_BASE_URL` / `APPSETTINGS__USER_MCP_KEYS__ADMIN_KEY` / `APPSETTINGS__USER_MCP_KEYS__TIMEOUT_MS`。对外用户 API 为 `/settings/mcp/api-keys`（经既有 APISIX `mcp_connections_user`，forward-auth 注入 `X-Uid`），转发到 app-admin `/internal/mcp-keys/user/{uid}`（`X-Internal-Key` = `admin_key`，与 `APPADMIN__MCP__USER_MANAGE_KEY` 同值）。`admin_base_url` 或 `admin_key` 为空 = 功能禁用（用户 API 返回 503）；app-admin 内部 401 映射为 503（避免前端误判用户会话失效）。
- **协议差异**：Compose 根栈的 `app-admin-api` 启用 TLS → `APPSETTINGS__USER_MCP_KEYS__ADMIN_BASE_URL=https://app-admin-api:8016`（`default.yaml` 默认同值；证书 SAN 含 `app-admin-api`，app-user 容器挂载 `ca-bundle.crt`）；`deploy/docker` 显式 `http://app-admin-api:8016`；K8s 显式 `http://app-admin:8016`（这两处 app-admin 为明文 HTTP）。
- **三把内部凭据独立**：`MCP_KEY_VERIFY_KEY`（verify）、`MCP_KEY_ISSUE_KEY`（issue）、`MCP_KEY_USER_MANAGE_KEY`（user manage）必须两两不同且不复用其他 secret；`scripts/check_compose_effective_env.py` 校验两端 user manage 同值或同空、独立，以及 `keyId`/body 白名单、401→503 等语义详见 [mcp-api-keys.md](../mcp-api-keys.md) 与 [app-go/app-user/README.md](../../app-go/app-user/README.md)。

app-content 为**单进程 / 单端口**：唯一 HTTPS listener 由根 `server`（default.yaml）配置，env 用 `CONTENT__SERVER__*`（旧 `APPBOARD__SERVER__*` 仍兼容）；Compose 宿主回环端口为 8004。

根配置分区：`app/server/security/log/observability`（进程级）+ `board/note/quiz`（域级数据源与业务限制）。常用高级项：
- `server.tls.min_version`（1.2/1.3）、`client_auth`（none/request/require）、`http2`、`trusted_proxies`、`graceful_shutdown_seconds`、各阶段超时；
- `security.headers`（HSTS/Frame/Referrer/Permissions）、`security.cors`（methods/headers/expose/max-age）、`security.rate_limit`（rps/burst/key/排除路径）、`security.body_limits`（三域上限）、`security.internal_api_key`；
- `log`（level/format/output/add_source/轮转）、`observability.health.timeout_seconds`、`metrics.enabled/path`、`pprof.enabled`（默认关）。

对应 env 前缀 `CONTENT__`（双下划线嵌套，如 `CONTENT__SECURITY__RATE_LIMIT__RPS=200`）；完整默认值见 `app-go/app-content/default.yaml`。

改某个服务的配置 = 改它的 YAML 默认值（committed）或在 `.env` / compose `environment:` 覆盖（敏感值）。**新增配置项必须同步该服务自己的 default.yaml**；仅密钥类才进 `.env.example`。

### app-user 日志硬化

`auth.log` 支持：

```yaml
log:
  level: info
  format: json
  output: stdout       # stdout|file|both
  add_source: true     # 输出 caller file:line
  redact_keys: ["password", "token", "secret", "api_key", "authorization", "cookie", "access_key"]
  sampling:
    enabled: true
    initial: 5         # 同 message 前 5 条必打
    thereafter: 100    # 之后每 100 条打一条
  async:
    enabled: true
    buffer: 4096
    drop_when_full: true
  file:
    path: /app/logs/app-user.log
    max_size: 100
    max_backups: 7
    max_age: 30
    compress: true
    compress_algorithm: "gzip"  # gzip | zstd
    compress_level: 6           # gzip 1-9 / zstd 1-19
    compress_queue: 8
    max_total_size: 2048        # MB，0=不限
```

- 活动文件保持明文（可 tail）；轮转后的归档按 `compress_algorithm` 压缩为 `.gz` 或 `.zst`；
- 压缩在独立 worker 队列执行，不阻塞请求；失败保留原文件并打印错误；
- 归档按 `max_backups` / `max_age` / `max_total_size` 清理；
- 默认脱敏 key（password/token/secret/api_key/authorization/cookie/access_key/sms_code 等）在 handler 层统一打码，业务日志不需要逐处处理；
- 采样按 level+message 去重，避免高频错误刷盘；
- async 使用有界 channel + 丢弃策略，避免日志阻塞请求；
- 轮转由 lumberjack 负责（大小/份数/天数/压缩）；
- 访问日志开关/采样/格式在 `server.access_log_*`（独立于业务日志）。

### app-user HTTP 入口硬化

`auth.server` 是单 listener（8006）的完整配置：

```yaml
server:
  host: 0.0.0.0
  port: 8006
  read_header_timeout_seconds: 5
  read_timeout_seconds: 15
  write_timeout_seconds: 30
  idle_timeout_seconds: 60
  shutdown_timeout_seconds: 10
  max_header_bytes: 1048576
  max_body_bytes: 1048576
  trusted_proxies: ["127.0.0.1", "::1", "172.16.0.0/12"]
  max_connections: 1024
  max_concurrent: 64
  max_concurrent_per_ip: 16
  http2_enabled: true
  compression: "both"          # none | gzip | br | both
  keepalive_max_requests: 1000
  access_log_enabled: true
  access_log_sample_rate: 100
  access_log_format: "slog"    # slog | text
tls:
  min_version: "1.2"
  cipher_suites: []
  client_ca_file: ""
  client_auth: "none"
```

- `max_body_bytes` 按域配置：auth 1MB、settings 4MB；
- 连接/并发/每 IP 并发由 `internal/infra/httpserver` 在 engine 前统一执行；
- gzip/br 根据 `Accept-Encoding` 协商；
- keep-alive 请求数上限通过 `Connection: close` 生效；
- 访问日志支持关闭、采样率、slog/text 格式；
- TLS 支持最低版本、cipher suites、mTLS 客户端 CA/校验模式；
- `http2_enabled: false` 时强制 HTTP/1.1（TLS 下默认启用 h2）。

### app-user 连接池

app-user 的 MySQL / Redis / Mongo 池参数在 `app-go/app-user/default.yaml`：

```yaml
rdbms:
  max_open_conns: 30
  max_idle_conns: 10
  conn_max_lifetime: 1800
  conn_max_idle_time_seconds: 300
redis:
  pool_size: 50
  min_idle_conns: 5
  pool_timeout_seconds: 5
  dial_timeout_seconds: 5
  read_timeout_seconds: 3
  write_timeout_seconds: 3
  max_retries: 2
mongo:
  max_pool_size: 50
  min_pool_size: 5
  max_conn_idle_time_seconds: 300
  connect_timeout_seconds: 5
  server_selection_timeout_seconds: 5
```

auth 与 settings 共用一个 MySQL pool（`auth.rdbms`）与一个 Redis client 池；Mongo 池归 settings/云盘域。

### 联网搜索（app-ts：DeepSeek / Tavily / SearXNG）

非敏感开关在 `app-ts/config/default.yaml` 的 `web` 段；**只有 API key 进 `.env`**：

```yaml
web:
  deepseekApiKey: ${DEEPSEEK_API_KEY:}   # 为空 = DeepSeek 引擎禁用
  deepseekApiBaseUrl: https://api.deepseek.com
  deepseekFetchPrimary: true
  searchTavilyApiKey: ${TAVILY_API_KEY:}
  searchSearxngUrl: ${SEARXNG_URL:}
```

- `DEEPSEEK_API_KEY`：DeepSeek 官方网页搜索/抓取（`web_search` 首选引擎；`fetch_webpage` 官方代抓优先，失败回退本地抓取）；**这是联网工具 key，不是模型凭证**——所有模型统一用 `AI_GATEWAY__API_KEY`；
- 未配置 DeepSeek 时依次回退 Tavily → SearXNG → 百度/Bing 抓取；
- 只配 key 即可，不要把 key 写进 YAML；`.env.example` 已给出占位说明。



### 会员额度（app-pay 后台 + 各服务运行时加载）

2026-11-22 起，AI 额度从「每日次数」改为 **标准 token + 三层窗口**（滚动 5 小时 / 自然日 / 自然月），所有 AI 能力共享一个池；聊天按真实 usage，出题/批改/云盘向量化/OCR/Board/科研按一次操作的估算 token 扣。


**后台权威数据（Flyway V13/V14）**：

- `pay_ai_quota_plan`：四档 5 小时 / 每日 / 每月 Credits + Coding Plan 每日轮次；
- `pay_ai_quota_setting`：参考价 `referencePricePerMTok`（月度 Credits 折算展示价值、模型权重分母）；
- `pay_ai_quota_policy`：AI 额度策略 JSON——`enabled`、窗口/桶粒度、`degradeAtPercent`、`l1MaxOutputTokens`、`costSoftMicroYuan`、`costGuardEnabled`/`costGuardMicroYuan`、`prices`、`modelWeights`、`kindTokenCost`、`externalModels`；
- `pay_tier_resource_quota`：各档云盘容量 + 沙箱额度（科研运行/日、并发、CPU 秒/日、产物写入/日、工作区常驻、产物常驻、产物 TTL）；ProMax 的产物常驻/TTL 也在后台可见。

管理台 `/pay/ai-quota-plans`（「会员额度」）分三个标签页维护上述数据（`admin` / `pay_operator` 写 + 审计；其他角色只读）。app-pay 对外/对内提供：`GET /internal/pay/ai-quota-plans`（别名 `/internal/pay/quota-catalog`，供 app-ts / app-cloud / app-sandbox）、`GET /pay/ai-quota-plans`（会员页）；管理 API 为 `/api/pay/ai-quota-plans`、`/api/pay/ai-quota-policy`、`/api/pay/tier-resource-quotas`，并各自提供 `POST .../reset` 恢复 V13/V14 出厂基线（写 `pay_*_reset` 审计行与 JSONL 事件；不清理用户已消耗的 Redis 计数）。

**app-ts 只保留基础设施项**（额度方案/策略/开关全部由后台下发；`quota.enabled` 默认 seed 为 `false`，即不限额只计量）：

```yaml
quota:
  reconIntervalMs: 21600000
  usageDailyCollection: ai_usage_daily
  gatewayUsageCollection: ai_gateway_usage
  gatewayUsageToken: ${QUOTA__GATEWAY_USAGE_TOKEN:}
```

默认 AI 额度 seed（可在管理台改）：

| 档位 | 5 小时 Credits | 每日 Credits | 每月 Credits | Coding Plan 每日轮次 |
|---|---:|---:|---:|---:|
| free | 6,000 | 30,000 | 300,000 | 0 |
| VIP | 320,000 | 1,600,000 | 48,000,000 | 100 |
| SVIP | 986,667 | 4,933,333 | 148,000,000 | 300 |
| ProMax | 1,653,333 | 8,266,667 | 248,000,000 | 600 |

默认 AI 策略 seed：`enabled=false`、5 小时 300 分钟/桶 5 分钟、降级阈值 free 50 / VIP 80 / SVIP 90 / ProMax 95、L1 输出 2048、成本熔断关闭、模型单价 11 个（如 `z-ai/glm-5.3-flash` 0.188/6.48）、按次扣费 chat_images 2000 / generate 8000 / grade 3000 等、`externalModels=[]`。

默认资源额度 seed（可在管理台改）：

| 档位 | 云盘 | 科研运行/日 | 并发 | CPU 秒/日 | 产物写入/日 | 工作区常驻 | 产物常驻 | 产物 TTL |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| free | 10 GiB | 20 | 1 | 300 | 50 MiB | 200 MiB | 200 MiB | 7 天 |
| VIP | 100 GiB | 200 | 3 | 3,600 | 500 MiB | 2 GiB | 2 GiB | 30 天 |
| SVIP | 1 TiB | 600 | 5 | 10,800 | 2 GiB | 10 GiB | 10 GiB | 90 天 |
| ProMax | 2 TiB | 1,200 | 8 | 21,600 | 4 GiB | 20 GiB | 20 GiB | 180 天 |

- **模型抵扣**：默认权重 = 模型单价 / 后台参考价；贵模型扣得更快，便宜模型更耐跑。`prices` 必须按网关实际结算价校准。
- **运行时加载**：app-ts 经 `GET /internal/pay/ai-quota-plans` 加载完整 catalog（TTL 缓存）；app-cloud / app-sandbox 经 `GET /internal/pay/quota-catalog` 加载各自资源额度（TTL 缓存）。它们的 YAML 数值仅作为 catalog 不可用时的 bootstrap fallback。
- **失败方向**：Redis 不可用 fail-open 放行；app-pay 不可用 fail-closed 回落 free；额度方案/策略从未加载成功 → AI 额度门禁 fail-open；失败/重试轮次不扣。云盘/沙箱额度加载失败时回退各自 YAML 值。
- 完整设计、API 契约与键空间见 [app-ts/README.md](../../app-ts/README.md) 与 [根 README](../../README.md)。

## 共享基础设施连接

| 基础设施 | 消费方 | 连接来源 |
|------|------|------|
| MySQL `mind_base` | app-go 五服务 | `RDBMS__URL`（或 `APP<域>__RDBMS__URL`） |
| Mongo `mind_base`（Go 共享）+ `mind_base_ts`（app-ts 自有） | Go 服务 / app-ts | `MONGO__URI`（app-ts 以库区分） |
| Redis | app-user（auth 限流/验证码）、app-content（quiz quota/分享缓存；board 缓存 db 2）、app-ts（事件桥） | `REDIS__URL` |
| PostgreSQL 17 + pgvector | app-ts（`mind_base_ts`：`cloud_drive_chunks`，云盘文档向量） | app-ts config `postgres:`（连接，密码 `POSTGRES__PASSWORD`）+ `vector:`（表/索引） |
| MinIO | app-cloud（drive-videos）、app-ts（技能 zip/壁纸） | `MINIO__*`（app-cloud 内网直连；对外预签名 URL 经 nginx `/minio-proxy/`） |

## AI 网关（Higress，`--profile ai`）

平台代发起的全部 AI 流量（LLM/embedding/rerank/OCR）统一经 Higress 出网，**供应商 key 只存在于网关**（控制台 `http://127.0.0.1:18081` 配置，持久化在 `./data/higress`，不进 `.env`/git）：

- 业务服务侧只持有 consumer key `AI_GATEWAY__API_KEY`（Higress consumer `mindbase-backend` 的 key-auth 凭证）。
- 用户不配置任何 API Key（BYOK 已于 2026-10-07 退役，app-user（settings 路由）的 `/credentials` 与 `/settings/*-configs` 端点已删除）；会员档位决定模型额度。
- 模型名在网关侧原样透传；**embedding 换模型 = 向量表（`cloud_drive_chunks`）全量重建**（app-ts 启动按维度 RED LINE 重建空表，再用 `scripts/reindex-cloud-vectors.sh --apply` 全量重嵌入）。
- 网关侧计量：usage-logger Wasm 上报 + Console Dashboard（详见 AGENTS.md §2.10）。

## 部署期密钥清单（.env 必填项）
