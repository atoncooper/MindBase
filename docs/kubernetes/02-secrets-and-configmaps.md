# Secret、ConfigMap 与证书（部署前一次性准备）

> K8s 的 Secret/ConfigMap **不随 git 分发**，必须在 `kubectl apply -k deploy/k8s` 之前创建。本文所有命令在仓库根目录执行。

> **最快路径**：`bash deploy/k8s/bootstrap.sh` 会自动生成 `.env.k8s`（Redis 明文、Mongo 去 TLS）、检查/生成开发证书、创建下面全部 Secret/ConfigMap 并给数据节点打标签，然后 `kubectl apply -k`（默认最小部署，不含沙箱）。本文保留手工步骤，供审计、定制或排障使用；脚本不删除资源、不轮换已有密钥。

## 1. 配置分层

| 层 | 来源 | 内容 | 谁消费 |
|---|---|---|---|
| `mindbase-env` Secret | `.env.k8s`（`kubectl create secret --from-env-file=.env.k8s`） | 所有密钥/凭证/含密码 DSN/内部 token | 各组件清单按需显式 `secretKeyRef` 引用（**不整包 `envFrom`**） |
| `mindbase-defaults` ConfigMap | `deploy/k8s/kustomization.yaml` 的 `literals` | 非敏感兜底：用户名、库名、`MINIO__ENDPOINT`/`MINIO__SECURE`/`MINIO__BUCKET`、`PAY_MYSQL_USER`、`AI_GATEWAY__BASE_URL` 等 | 服务的 `envFrom.configMapRef`（显式 `env:` 优先） |
| 组件 ConfigMap | `kubectl create configmap`（见 §4） | 配置文件：MySQL/Mongo/Redis/Postgres 配置、APISIX 模板、OpenResty 配置/Lua、初始化 SQL | 对应 Pod 挂载或启动渲染 |
| 组件 Secret | `kubectl create secret`（见 §3） | TLS 证书/私钥、主密钥、OpenSandbox API Key | 对应 Pod 挂载或 env |
| 镜像内 YAML | `app-go/*/default.yaml`、`app-ts/config/default.yaml`、`app-pay/.../application-docker.yaml` | 普通配置默认值（端口、阈值、开关、超时、TLS 开关/路径等） | 服务进程；改它需重建镜像 |

**原则**：`.env` 只放密钥/凭证/连接串；非敏感项写服务 YAML、ConfigMap 或清单字面量。`.env.example` 是密钥清单一览；`logs`、`secrets/` 不入库。

## 2. `.env` 必需键与 K8s 特别注意

可先 `bash scripts/init-env.sh` 生成 `.env` 与 `secrets/api_key_encryption_key`（已包含独立的 `APISIX_MCP_KEY`/`APISIX_SANDBOX_KEY`/`CONTENT_MCP_SERVICE_KEY` 与 `MCP_OAUTH_RESOURCE_SERVER_SECRET`；脚本会打印 admin 初始密码和 AI 网关 key，不打印分域 key）。K8s 创建 `mindbase-env` 前请核对：

| 键 | 用于 | 说明 |
|---|---|---|
| `APISIX_CONSUMER_KEY` | 共享 M2M/内部接口；APISIX consumer `internal`；app-ts/app-user/app-cloud/app-content/app-sandbox | **硬必需**；缺失会导致 APISIX 渲染失败及多个 Pod 起不来；仍用于会员查询（`/internal/pay/membership/*`）、quiz、app-user/app-cloud 内部面 |
| `APISIX_MCP_KEY` / `APISIX_SANDBOX_KEY` | APISIX consumer `internal_mcp`/`internal_sandbox`；app-content-mcp 上游 key（`CONTENTMCP__UPSTREAM__API_KEY`）；app-ts `SANDBOX__API_KEY`；app-sandbox `SANDBOX__AUTH__API_KEY` | **K8s 必须显式提供**（新环境由 `init-env.sh` 生成；已有 `.env` 请手工补独立随机值，见下方旧 `.env` 说明）；清单为必需 `secretKeyRef`，Secret 缺键时对应 Pod 报 `CreateContainerConfigError`。须与 `APISIX_CONSUMER_KEY` 及彼此不同：相同则 `render-config.sh` 输出重复 key WARNING，APISIX standalone 后定义 consumer 覆盖前者 → MCP/笔记/quiz/board 或会员查询 403 |
| `CONTENT_MCP_SERVICE_KEY` | app-ts → app-content-mcp 入站服务 key（`CONTENT_MCP__API_KEY` / `CONTENTMCP__SERVER__SERVICE_API_KEY`） | **K8s 必须显式提供**，且与 `APISIX_MCP_KEY` 分离：入站 key 泄露不会直接获得 APISIX `internal_mcp` 上游权限；新环境由 `init-env.sh` 生成。旧 `.env` 请手工补随机值并重建 `mindbase-env`；Compose 在缺失时回落到旧行为（`APISIX_MCP_KEY`）以兼容旧 `.env` |
| `PAY_READONLY_KEY` / `PAY_OPS_KEY` / `PAY_INTERNAL_KEY` | APISIX pay consumer；app-admin 退款复核；app-pay internal X-Internal-Key | 可选；`PAY_OPS_KEY` 为空则管理台退款复核组隐藏。`PAY_INTERNAL_KEY` 若写入 Secret 必须为非空字符串：空值会被 Spring 当作已设置而不回落 `APISIX_CONSUMER_KEY`，导致 app-pay 启动自检失败（Compose 已改为在未设置时显式回落） |
| `PURGE_TOKEN` | OpenResty `/_purge` | 可选；空 = 禁用 purge |
| `MYSQL_PASSWORD` / `MYSQL_ROOT_PASSWORD` / `RDBMS__URL` | MySQL 主库；app-user/cloud/admin/app-content/app-sandbox | K8s 主库为明文 3306；`RDBMS__URL` 给 app-content/app-sandbox 等共享读取 |
| `PAY_MYSQL_PASSWORD` / `PAY_MYSQL_ROOT_PASSWORD` | app-pay-mysql；app-pay；app-admin 派生支付库 DSN | `PAY_MYSQL_USER` 在 ConfigMap 中固定为 `app_pay` |
| `MONGO_PASSWORD` / `MONGO__URI` | Mongo 初始化；app-ts/app-user/app-cloud/app-content | URI 中的用户为 `admin`（`mindbase-defaults.MONGO_USER`） |
| `REDIS_PASSWORD` / `REDIS__URL` | Redis 认证；app-ts/app-user/app-cloud/app-content/app-sandbox；MinIO 事件通知；OpenResty HLS | **K8s Redis 是明文 6379**；若 `.env` 由 `init-env.sh` 为 Compose 生成 `rediss://`，请为 K8s 使用 `redis://:<REDIS_PASSWORD>@redis:6379/0`（可复制 `.env` 为 `.env.k8s` 后改这一行再创建 Secret） |
| `POSTGRES__PASSWORD` | PostgreSQL + app-ts | PostgreSQL 仅 hostssl；证书由 `postgres-tls` 提供 |
| `MINIO_ACCESS_KEY` / `MINIO_SECRET_KEY` | MinIO 根账号；app-ts/app-cloud/app-sandbox | K8s 中这些服务通过显式 `MINIO__ACCESS_KEY`/`MINIO__SECRET_KEY` 映射读取；不要改 Secret 键名 |
| `MINIO_EVENT_TOKEN` | MinIO 事件 webhook → app-cloud 校验 | 映射为 `MINIO__EVENT_TOKEN`；为空时结算端点 fail-closed |
| `AI_GATEWAY__API_KEY` | app-ts / app-cloud / app-user | 必须与 Higress consumer `mindbase-backend` 的 key 一致 |
| `LANGSMITH_API_KEY`、`SKILL_STORE_API_KEY` | app-ts 可选能力 | 留空即关闭对应可选功能 |
| `SANDBOX_ADMIN_TOKEN`、`OPENSANDBOX_API_KEY` | app-sandbox/app-admin 管理面；OpenSandbox lifecycle | 沙箱运行时安装见 [components/opensandbox.md](components/opensandbox.md)；`OPENSANDBOX_API_KEY` 会由安装脚本写入两个 namespace 的 `opensandbox-api-key` |
| `APP_CLOUD_ADMIN_REVIEW_TOKEN`、`APP_CLOUD_ATTEST_SECRET` | app-cloud ↔ app-admin 受控预览；分享下载/预览签名 | 建议随机；缺少时对应能力禁用或失败 |
| `CONTENT_MCP_AUTH_TOKEN` | app-content-mcp 外部 Bearer 宿主（可选） | 服务模式不依赖；服务模式入站使用 `CONTENT_MCP_SERVICE_KEY`，上游出站使用 `APISIX_MCP_KEY` |
| `MCP_KEY_VERIFY_KEY` | app-admin `/internal/mcp-keys/verify` 的 `X-Internal-Key` 凭据；app-content-mcp 动态 Key 校验 | 可选；留空 = 动态 Key 校验禁用（仅旧静态 key）；使用管理台/动态 Key 时必须设置。`init-env.sh` 生成；K8s 清单为 optional secretKeyRef |
| `MCP_KEY_ISSUE_KEY` | app-admin `/internal/mcp-keys/issue` 的 `X-Internal-Key` 凭据（内部编程签发）；**必须与 `MCP_KEY_VERIFY_KEY` 不同** | 可选；留空 = 内部签发禁用（503），不影响校验；`init-env.sh` 生成；K8s 清单为 optional secretKeyRef |
| `MCP_KEY_USER_MANAGE_KEY` | 用户个人 MCP API Key 管理凭据（`X-Internal-Key`）：app-admin `/internal/mcp-keys/user/:uid/*` 的 `APPADMIN__MCP__USER_MANAGE_KEY` 与 app-user settings 代理的 `APPSETTINGS__USER_MCP_KEYS__ADMIN_KEY` 共用同一值 | 可选；留空 = 用户个人 Key 功能禁用（`/settings/mcp/api-keys` 返回 503），admin API Key / 内部签发 / OAuth 仍可用；**必须独立随机值**（不得与 `MCP_KEY_VERIFY_KEY` / `MCP_KEY_ISSUE_KEY` / OAuth secret / `PAY_*` 等复用）；`init-env.sh` 生成；K8s 清单映射到 app-admin 与 app-user 两处，均为 optional `secretKeyRef` |
| `MCP_OAUTH_RESOURCE_SERVER_SECRET` | MCP OAuth 2.1 内省客户端共用 secret：app-user `APPAUTH__MCP_OAUTH__RESOURCE_SERVER_CLIENT_SECRET` + app-content-mcp `CONTENTMCP__OAUTH__CLIENT_SECRET` | **可选但 OAuth 需要**：`init-env.sh` 生成（≥16 字符、独立随机值，须与 `APISIX_*`/`CONTENT_MCP_*`/`MCP_KEY_*`/`PAY_OPS_KEY` 不同）；两侧同值；任一侧缺失/为空 = OAuth 关闭或内省 401→503（API Key 不受影响）。K8s 清单为 optional secretKeyRef，映射到 app-user 与 app-content-mcp |
| `MCP_OAUTH_ISSUER` / `MCP_OAUTH_API_BASE_URL` / `MCP_OAUTH_AUTHORIZATION_PAGE_URL` / `MCP_OAUTH_RESOURCE_URL` / `MCP_OAUTH_RESOURCE_METADATA_URL` | OAuth 2.1 公开地址覆盖（app-user：issuer / API base / 同意页 / resource；app-content-mcp：issuer / resource / PRM） | 可选、非密钥（`.env.example` 已有注释示例；缺省均 `https://localhost` 系）。K8s 清单以 optional `secretKeyRef` 读 `mindbase-env`（app-user 4 项、app-content-mcp 3 项），缺失/为空时不注入 → 使用 `default.yaml` 默认值。对外域名部署须在 `.env`/`.env.k8s` **同时设置完整 5 项**并重建 `mindbase-env` 与两服务 Pod，保证 issuer/resource/PRM 一致 |
| `APPADMIN__SEED__PASSWORD` | app-admin 首次种子管理员 `admin` 密码 | 必须显式设随机值；缺失/空/弱默认（如 `app-admin`）会导致 app-admin 启动失败（不再回落弱默认）；首次登录强制改密 |
| `EMAIL__API_KEY`、`GOOGLE__CLIENT_ID`/`GOOGLE__CLIENT_SECRET`、`ALIPAY_*` | 登录 / 支付可选能力 | 启用方式与发件人/回调/网关配置见 [app-user.md](components/app-user.md)、[app-pay.md](components/app-pay.md) |

> 注意：`.env` 里的 `MINIO_ACCESS_KEY`、`APP_CLOUD_ADMIN_REVIEW_TOKEN` 等键名与部分服务内部读取的 `MINIO__ACCESS_KEY`、`APPCLOUD__ADMIN_REVIEW__TOKEN` 不同；组件清单已用 `secretKeyRef` 做映射。新增服务时请检查键名是否一致。

> **旧 `.env` 说明**：K8s 清单不再把 `mindbase-env` 整包 `envFrom` 给所有服务；只有组件清单显式 `secretKeyRef` 映射的键才会进入容器。**`APISIX_MCP_KEY`、`APISIX_SANDBOX_KEY`、`CONTENT_MCP_SERVICE_KEY` 现已映射**（apisix/app-ts/app-content-mcp/app-sandbox，均为必需键）；已有 `.env` 若缺这些键，**请手工补独立随机值**（如 `openssl rand -hex 32`，`CONTENT_MCP_SERVICE_KEY` 不要与 `APISIX_MCP_KEY`/`APISIX_CONSUMER_KEY` 相同）并重建 `mindbase-env`；`MCP_KEY_VERIFY_KEY` 为可选键（映射到 app-admin 与 app-content-mcp），启用管理台动态 MCP Key 时手工补充并重建 Secret；`MCP_KEY_ISSUE_KEY`（→ app-admin）可选，启用内部编程签发时补充；`MCP_KEY_USER_MANAGE_KEY` 为可选键（同时映射到 app-admin 与 app-user，缺失/为空 = 个人 Key 功能禁用、返回 503，不影响 admin API Key / 内部签发 / OAuth），启用用户个人 Key 时用 `init-env.sh` 生成或手工 `openssl rand -hex 32` 补独立随机值，重建 Secret 后重启 app-admin 与 app-user。**OAuth 2.1**：`MCP_OAUTH_RESOURCE_SERVER_SECRET` 为可选键（同时映射到 app-user 与 app-content-mcp；缺失/为空 = OAuth 禁用，API Key 正常）；启用 OAuth 时从 `.env.example` 取说明/用 `init-env.sh` 生成或手工 `openssl rand -hex 32`，重建 Secret 后两侧都要重启。**OAuth 公开 origin**：5 个 `MCP_OAUTH_*` URL 键（`MCP_OAUTH_ISSUER` / `API_BASE_URL` / `AUTHORIZATION_PAGE_URL` / `RESOURCE_URL` / `RESOURCE_METADATA_URL`）也已作为 optional `secretKeyRef` 映射（app-user 4 项 / app-content-mcp 3 项，读 `mindbase-env`），缺失/为空时不注入 → 按 `default.yaml` 的 `https://localhost` 系。对外域名部署须在 `.env`/`.env.k8s` **同时设置完整 5 项**并重建 `mindbase-env` 与两服务 Pod，保持 issuer/resource/PRM 一致；详见 [components/app-user.md](components/app-user.md) / [components/app-content-mcp.md](components/app-content-mcp.md) / [configuration.md](../architecture/configuration.md)。**不要用 `bash scripts/init-env.sh --force` 重建已有环境**：`--force` 会轮换数据库/Redis/token/管理台口令等既有密钥，破坏面很大（已有 `.env` 时脚本默认也会拒绝覆盖）。其余未映射的历史键（如旧的非密钥配置）不会生效；但**已映射的可选覆盖键仍会生效**（如 `AI_GATEWAY__BASE_URL`、`ALIPAY_GATEWAY_URL`、`EMAIL__FROM_EMAIL`/`EMAIL__FRONTEND_URL`、`GOOGLE__*`、`SHARE_DOMAIN`、`MINIO__PUBLIC_ENDPOINT` 等），因此请基于 `.env.example` 清理并逐项确认 `.env.k8s`，不要直接沿用旧 `.env`。

## 3. 创建 Secret

### 3.1 命名空间与主 Secret

先检查 `kubectl config current-context`。以下转换仅适用于初始化脚本生成的文件和仓库默认集群清单。[MongoDB](../../deploy/k8s/20-data/mongo.yaml) 设置 `MONGO_TLS=0`，[Redis](../../deploy/k8s/20-data/redis.yaml) 使用明文端口。若使用自建 TLS 服务，请按实际证书和地址配置，跳过转换。

```bash
umask 077
(
  set -eC
  sed -e 's#^REDIS__URL=rediss://#REDIS__URL=redis://#' \
      -e '/^MONGO__URI=/s/&tls=true//g' .env > .env.k8s
)
```

上面的子 Shell 禁止覆盖已有 `.env.k8s`。若文件已存在，请直接核对其内容。补齐目标环境的登录凭据和 AI 网关地址。以下检查不打印连接串，任一检查失败时先修正文件。

```bash
grep -q '^REDIS__URL=redis://' .env.k8s && echo 'Redis OK'
grep -q '^MONGO__URI=mongodb://.*authSource=admin' .env.k8s &&
  ! grep -Eq '^MONGO__URI=.*(tls|ssl)=true' .env.k8s && echo 'MongoDB OK'
```

确认两项均显示 OK 后，首次部署执行以下命令。已有 Secret 的更新步骤见本页后文。

```bash
kubectl apply -f deploy/k8s/00-namespace.yaml
kubectl -n mind-base create secret generic mindbase-env --from-env-file=.env.k8s

# 生成/保存 API key 加密主密钥（app-user / app-cloud 共用；文件与 .env 无关）
kubectl -n mind-base create secret generic api-key-encryption-key \
  --from-file=api_key_encryption_key=secrets/api_key_encryption_key
```

主密钥也已由 `scripts/init-env.sh` 生成到 `secrets/api_key_encryption_key`；请离线备份该文件，丢失后已加密的敏感数据无法解密。

### 3.2 TLS Secrets

证书默认由 Compose 的 `cert-gen` 生成（或生产正式证书替换）；`app-pay` 的 `truststore.p12` 由 `cert-truststore` 服务用 app-pay 镜像的 JRE `cacerts` + 内部 `dev-ca` 生成（需先构建 `app-pay` 镜像）。可先在仓库根执行：

```bash
docker compose build cert-gen app-pay
docker compose run --rm --no-deps cert-gen all
docker compose run --rm --no-deps cert-truststore
```

文件路径如下。**生产替换为正式证书后**保留内部 `dev-ca.crt` 链（用于内部 TLS 校验）。

```bash
# OpenResty 入口（全链 + 私钥 + 内部 CA）
kubectl -n mind-base create secret generic openresty-tls \
  --from-file=fullchain.pem=secrets/certs/openresty/fullchain.pem \
  --from-file=privkey.pem=secrets/certs/openresty/privkey.pem \
  --from-file=dev-ca.crt=secrets/certs/openresty/dev-ca.crt

# APISIX 9443（server cert/key + dev CA）
kubectl -n mind-base create secret generic apisix-tls \
  --from-file=server.crt=secrets/certs/apisix/server.crt \
  --from-file=server.key=secrets/certs/apisix/server.key \
  --from-file=dev-ca.crt=secrets/certs/apisix/dev-ca.crt

# app-content HTTPS + dev-ca 并入 APISIX cosocket CA bundle（名字保留历史 app-board-certs；
# 当前 APISIX→app-content/app-pay 上游 HTTPS 只加密、不校验证书，待 APISIX 升级后收紧）
kubectl -n mind-base create secret generic app-board-certs \
  --from-file=dev-ca.crt=secrets/certs/app-content/dev-ca.crt \
  --from-file=server.crt=secrets/certs/app-content/server.crt \
  --from-file=server.key=secrets/certs/app-content/server.key

# app-pay HTTPS + truststore（Dockerfile 的 JAVA_TOOL_OPTIONS 需要 /app/certs/truststore.p12）
kubectl -n mind-base create secret generic app-pay-tls \
  --from-file=pay.crt=app-pay/certs/pay.crt \
  --from-file=pay.key=app-pay/certs/pay.key \
  --from-file=ca.crt=app-pay/certs/ca.crt \
  --from-file=truststore.p12=app-pay/certs/truststore.p12

# PostgreSQL 服务端证书；initContainer 会复制到 emptyDir 并修正为 postgres(999)/0600
kubectl -n mind-base create secret generic postgres-tls \
  --from-file=server.crt=secrets/certs/postgres/server.crt \
  --from-file=server.key=secrets/certs/postgres/server.key \
  --from-file=dev-ca.crt=secrets/certs/postgres/dev-ca.crt

# 可选：app-content-mcp TLS（默认关闭；启用见 components/app-content-mcp.md）
kubectl -n mind-base create secret generic app-content-mcp-certs \
  --from-file=dev-ca.crt=secrets/certs/app-content-mcp/dev-ca.crt \
  --from-file=server.crt=secrets/certs/app-content-mcp/server.crt \
  --from-file=server.key=secrets/certs/app-content-mcp/server.key
```

- `postgres-tls` 的文件属主问题已由 initContainer 处理，无需为创建 Secret 使用 root；若本地证书文件仅 root 可读，才需要 `sudo`。
- `app-content-mcp-certs` 缺失时对应卷为 `optional: true`，Pod 仍能启动（TLS 关闭）；启用 TLS 时需同时创建并设置 `CONTENTMCP__SERVER__TLS__ENABLED=true`。
- 入口证书（`openresty-tls`）的 SAN 必须包含业务域名；正式证书替换后重启 `deploy/openresty`。

### 3.3 OpenSandbox Secret（安装运行时自动创建）

`deploy/k8s/40-sandbox/install.sh` 会创建：

- `opensandbox-system/opensandbox-api-key`（Helm values 引用，key 为 `api-key`）
- `mind-base/opensandbox-api-key`（app-sandbox 通过 `SANDBOX__RUNTIME__OPENSANDBOX__API_KEY` 读取）

两个 Secret 的值来自环境变量 `OPENSANDBOX_API_KEY`；请保存该值，轮换时同步更新两个 namespace。详见 [components/opensandbox.md](components/opensandbox.md)。

## 4. 创建 ConfigMap

由 kustomize 自动生成：`mindbase-defaults`（无需手工创建）。以下 8 个必须手工创建（kustomize load restrictor 不允许引用目录外源文件）：

```bash
# MySQL 初始化 SQL 与配置/自动调参入口
kubectl -n mind-base create configmap mysql-init-sql --from-file=system.sql=db/system.sql
kubectl -n mind-base create configmap mysql-conf \
  --from-file=00-base.cnf=deploy/config/mysql/conf.d/00-base.cnf \
  --from-file=95-binlog.cnf=deploy/config/mysql/conf.d/95-binlog.cnf \
  --from-file=entrypoint.sh=deploy/config/mysql/entrypoint-autosize.sh

# MongoDB / Redis / PostgreSQL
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

# APISIX standalone 渲染源（config.k8s.yaml + 路由模板 + 渲染脚本）
kubectl -n mind-base create configmap apisix-config \
  --from-file=config.yaml=apisix/config.k8s.yaml \
  --from-file=apisix.yaml.template=apisix/apisix.yaml.template \
  --from-file=render-config.sh=apisix/render-config.sh

# OpenResty 配置与 Lua
kubectl -n mind-base create configmap openresty-conf \
  --from-file=nginx.conf=openresty/nginx.conf \
  --from-file=locations.conf=openresty/locations.conf \
  --from-file=public-page-cache.conf=openresty/public-page-cache.conf
kubectl -n mind-base create configmap openresty-lua --from-file=openresty/lua
```

`mindbase-defaults` 当前包含（见 [`deploy/k8s/kustomization.yaml`](../../deploy/k8s/kustomization.yaml)）：

```text
MYSQL_USER=mind_base
MONGO_USER=admin
CONTENT__DATABASE__MONGO__DATABASE=mind_base
CONTENT__DATABASE__MONGO__BOARD_DATABASE=MindBase
CONTENT__DATABASE__REDIS__KEY_PREFIX=mind-base:
MINIO__ENDPOINT=http://minio:9000
MINIO__SECURE=false
MINIO__BUCKET=drive-videos
PAY_MYSQL_USER=app_pay
AI_GATEWAY__BASE_URL=http://higress:8080/v1
```

> `MINIO__SECURE=false` 必须保留：K8s MinIO 为 ClusterIP 明文 9000，而镜像内默认值面向 Compose 的 HTTPS MinIO。`AI_GATEWAY__BASE_URL` 是默认本机 Higress 地址；外部网关时由 Secret 可选键（app-ts/app-cloud 均映射）或改此 ConfigMap 值覆盖。**不设置 `APPADMIN__SECURITY__TRUSTED_PROXIES`**：app-admin 默认不信任任何 `X-Forwarded-*`；K8s 不部署 admin UI 且链路无前置反代，不要用 `10.0.0.0/8` 这类过宽网段；如确有反代，请填真实代理源地址段。

## 5. 各组件 Secret/ConfigMap 映射

所有 Secret 键均由组件清单显式 `secretKeyRef` 注入（无整包 Secret `envFrom`）；`mindbase-defaults` 仍通过 `configMapRef` 注入；其余配置来自镜像内 YAML。关键映射如下，完整列表见各组件文档。

| 组件 | 显式 Secret/Config 映射（关键项） | 原因/说明 |
|---|---|---|
| 数据层 | mysql：`MYSQL_ROOT_PASSWORD`、`MYSQL_PASSWORD`；app-pay-mysql：`PAY_MYSQL_PASSWORD`、`PAY_MYSQL_ROOT_PASSWORD`、`PAY_MYSQL_USER`（ConfigMap）；mongo：`MONGO_INITDB_ROOT_PASSWORD`；minio：`MINIO_ACCESS_KEY`/`MINIO_SECRET_KEY`、`REDIS_PASSWORD`；postgres：`POSTGRES_PASSWORD`；redis：`REDIS_PASSWORD` | 数据层只读取自身需要的密钥；`mindbase-defaults` 提供非敏感用户名/默认值 |
| app-ts | Secret：`POSTGRES__PASSWORD`、`MONGO__URI`、`REDIS__URL`、`MINIO__ACCESS_KEY/SECRET_KEY`、`APISIX_CONSUMER_KEY`、`CONTENT_MCP_SERVICE_KEY`、`APISIX_SANDBOX_KEY`、可选 `AI_GATEWAY__API_KEY`/`AI_GATEWAY__BASE_URL`/`LANGSMITH_API_KEY`/`SKILL_STORE_API_KEY`；配置：`APP_CLOUD__BASE_URL`、`APP_AUTH__BASE_URL`、`APP_USER_SETTINGS__BASE_URL`、`APP_PAY__BASE_URL`、`APP_QUIZ__BASE_URL`、`SANDBOX__ENABLED/BASE_URL`、`SANDBOX__API_KEY`（来自 `APISIX_SANDBOX_KEY`）、`CONTENT_MCP__API_KEY`（来自 `CONTENT_MCP_SERVICE_KEY`）、`LOG__FILE_ENABLED=false` | 覆盖 YAML 面向 Compose HTTPS 的默认值；K8s 内部 HTTP；`SANDBOX__ENABLED` 镜像默认 false；`LOG__FILE_ENABLED` 才是 app-ts 读取的变量名（旧 `LOG__FILEENABLED` 无效） |
| app-user | Secret：`MYSQL_PASSWORD`、`REDIS__URL`、`MONGO__URI`、`APISIX_CONSUMER_KEY`、可选 `EMAIL__API_KEY`/`EMAIL__FROM_EMAIL`/`EMAIL__FRONTEND_URL`/`GOOGLE__CLIENT_ID`/`GOOGLE__CLIENT_SECRET`/`GOOGLE__ENABLED`/`GOOGLE__REDIRECT_URI`/`AI_GATEWAY__API_KEY`、可选 `MCP_OAUTH_RESOURCE_SERVER_SECRET`（→ `APPAUTH__MCP_OAUTH__RESOURCE_SERVER_CLIENT_SECRET`）、可选公开 origin `MCP_OAUTH_ISSUER` / `MCP_OAUTH_API_BASE_URL` / `MCP_OAUTH_AUTHORIZATION_PAGE_URL` / `MCP_OAUTH_RESOURCE_URL`（→ `APPAUTH__MCP_OAUTH__ISSUER` / `API_BASE_URL` / `AUTHORIZATION_PAGE_URL` / `RESOURCE`，optional）、可选 `MCP_KEY_USER_MANAGE_KEY`（→ `APPSETTINGS__USER_MCP_KEYS__ADMIN_KEY`，optional；个人 MCP Key 代理）；派生 `APPAUTH__RDBMS__URL`/`APPSETTINGS__RDBMS__URL`；HTTP 覆盖 `APPAUTH__APP_PAY__BASE_URL`/`APPSETTINGS__APP_CLOUD__BASE_URL`/`APPSETTINGS__USER_MCP_KEYS__ADMIN_BASE_URL=http://app-admin:8016`；主密钥文件路径；日志 both | `$(VAR)` 只能引用同一 `env:` 列表先出现的变量；K8s 内网 HTTP；OAuth 公开 origin 已可选映射（缺失/为空 → default.yaml 的 `https://localhost` 系）；对外域名部署须在 `.env`/`.env.k8s` 设全 5 项并重建 Secret/Pod；个人 MCP Key 的 admin base URL 在 K8s 显式覆盖为 http（app-admin 为明文 HTTP），`MCP_KEY_USER_MANAGE_KEY` 缺失/为空 → `/settings/mcp/api-keys` 503（功能禁用）；key 必须与 app-admin 同值 |
| app-cloud | Secret：`MYSQL_PASSWORD`、`REDIS__URL`、`MONGO__URI`、`APISIX_CONSUMER_KEY`、`MINIO__ACCESS_KEY/SECRET_KEY`、可选 `AI_GATEWAY__API_KEY`/`AI_GATEWAY__BASE_URL`/`MINIO__PUBLIC_ENDPOINT`/`MINIO__PUBLIC_HOST`/`APP_CLOUD_ATTEST_SECRET`/`APP_CLOUD_ADMIN_REVIEW_TOKEN`/`MINIO_EVENT_TOKEN`；配置：`APPCLOUD__APP_TS__BASE_URL`、`APPCLOUD__QUOTA__MEMBERSHIP_BASE_URL`、主密钥路径、日志 both | K8s MinIO 凭据/事件 token 映射；内部 HTTP；`MINIO__*` 来自 `mindbase-defaults` |
| app-admin | Secret：`MYSQL_PASSWORD`、`PAY_MYSQL_PASSWORD`、`APPADMIN__SEED__PASSWORD`（必需；缺失/空/弱默认启动失败）、`PAY_OPS_KEY`、`SANDBOX_ADMIN_TOKEN`、`APP_CLOUD_ADMIN_REVIEW_TOKEN`、可选 `MCP_KEY_VERIFY_KEY`（→ `APPADMIN__MCP__VERIFY_KEY`）、可选 `MCP_KEY_ISSUE_KEY`（→ `APPADMIN__MCP__ISSUE_KEY`）、可选 `MCP_KEY_USER_MANAGE_KEY`（→ `APPADMIN__MCP__USER_MANAGE_KEY`）；派生主库/支付库 DSN；沙箱/支付运营/预览 base + token；日志 both | 直连 app-cloud/app-sandbox/APISIX 与派生 DSN；不设置 `trusted_proxies`（默认 `[]`，不信任 XFF）；三把 MCP 内部凭据（VERIFY/ISSUE/USER_MANAGE）须两两不同；user manage 凭据同时映射给 app-user，缺失/为空 → `/internal/mcp-keys/user/:uid/*` 503，不影响 verify/issue |
| app-content | Secret：`RDBMS__URL`、`MONGO__URI`、`REDIS__URL`、`APISIX_CONSUMER_KEY`；配置：`CONTENT__INTERNAL_API_KEY`、`CONTENT__LOG__OUTPUT=both`、TLS enabled/cert/key | DB URL 显式注入；TLS 文件路径与内部 key |
| app-content-mcp | Secret：`APISIX_MCP_KEY`（必需，映射到 `CONTENTMCP__UPSTREAM__API_KEY`，上游 `internal_mcp` key）、`CONTENT_MCP_SERVICE_KEY`（必需，映射到 `CONTENTMCP__SERVER__SERVICE_API_KEY`，与 app-ts 入站同源）、可选 `MCP_KEY_VERIFY_KEY`（映射到 `CONTENTMCP__KEYSERVICE__API_KEY`，动态 Key 校验）、可选 `CONTENT_MCP_AUTH_TOKEN`/`CONTENT_MCP_UID`、可选 `MCP_OAUTH_RESOURCE_SERVER_SECRET`（→ `CONTENTMCP__OAUTH__CLIENT_SECRET`，OAuth RS 内省）、可选公开 origin `MCP_OAUTH_ISSUER` / `MCP_OAUTH_RESOURCE_URL` / `MCP_OAUTH_RESOURCE_METADATA_URL`（→ `CONTENTMCP__OAUTH__ISSUER` / `RESOURCE_URL` / `RESOURCE_METADATA_URL`，optional）；配置：`CONTENTMCP__UPSTREAM__BASE_URL=http://apisix:9080`、`CONTENTMCP__KEYSERVICE__URL=http://app-admin:8016`、`CONTENTMCP__OAUTH__INTROSPECTION_URL=http://app-user:8006/oauth/introspect`、`CONTENTMCP__OAUTH__CLIENT_ID=mcp-resource-server`、TLS 开关/路径 | 上游地址、`internal_mcp` key、入站服务 key、动态 Key 校验、可选外部 Bearer、OAuth RS；TLS 默认关；缺必需 key 时 Pod `CreateContainerConfigError`；OAuth 公开 origin 已可选映射（缺失/为空 → `https://localhost` 默认）；对外域名部署须在 `.env`/`.env.k8s` 设全 5 项并重建 Secret/Pod |
| app-sandbox | Secret：`RDBMS__URL`、`APISIX_CONSUMER_KEY`（quota/会员查询等共享面）、`APISIX_SANDBOX_KEY`（映射到 `SANDBOX__AUTH__API_KEY`，必需）、`SANDBOX_ADMIN_TOKEN`、`opensandbox-api-key`（`api-key`）、`MINIO_ACCESS_KEY/SECRET_KEY`；配置：`SANDBOX__RUNTIME__OPENSANDBOX__*`（lifecycle URL、execd 端口、poolRef、API key）、`SANDBOX__MINIO__BUCKET=sandbox-artifacts`、日志 both | OpenSandbox 连接、MinIO 凭据映射、桶隔离；沙箱入站鉴权用独立 `APISIX_SANDBOX_KEY` |
| app-pay | Secret：`PAY_MYSQL_PASSWORD`、可选 `APISIX_CONSUMER_KEY`/`PAY_INTERNAL_KEY`/`ALIPAY_APP_ID`/`ALIPAY_APP_PRIVATE_KEY`/`ALIPAY_PLATFORM_PUBLIC_KEY`/`ALIPAY_GATEWAY_URL`/`ALIPAY_NOTIFY_URL`；ConfigMap `PAY_MYSQL_USER`；`args: --spring.profiles.active=docker`；TLS 挂载 `app-pay-tls` | `application-docker.yaml` 默认开启渠道/生产网关/空 notify；env 覆盖可选；truststore 由 Secret 提供 |
| frontend | Secret（可选）：`SHARE_DOMAIN`、`SHARE_PUBLIC_IP`、`NEXT_PUBLIC_API_URL`；配置：`NEXT_PUBLIC_APISIX_HOST=nginx:80`、`MINIO_PROXY_DEST=http://nginx:80` | 分享域名/同源代理；public API URL 仍以构建期为准 |
| apisix / openresty / higress | 见各组件文档（`APISIX_CONSUMER_KEY`/`APISIX_MCP_KEY`/`APISIX_SANDBOX_KEY`/`PAY_*`、`PURGE_TOKEN`/`REDIS_PASSWORD`、Higress 显式端口与 NO_PROXY） | 入口配置/渲染/缓存；分域 key 三键必须两两不同（渲染脚本告警）；APISIX 清单设 `APISIX_TOPOLOGY=k8s`（把 app-ts/app-user/app-cloud/app-content-mcp 上游与 forward-auth 改写为 HTTP；含新增 `upstream-app-content-mcp`）；Higress 默认注释 |
## 6. 更新 Secret / ConfigMap

```bash
# 1) 重建 Secret（不改命令语义，用 dry-run 生成后 apply，避免删除重建期间不可用）
kubectl -n mind-base create secret generic mindbase-env --from-env-file=.env.k8s --dry-run=client -o yaml | kubectl apply -f -
# 2) 滚动重启受影响的服务（或全部 rollout restart deploy）
kubectl -n mind-base rollout restart deploy/app-ts deploy/app-cloud deploy/app-user deploy/app-admin deploy/app-content deploy/app-content-mcp deploy/app-sandbox deploy/app-pay deploy/apisix deploy/openresty
kubectl -n mind-base rollout status deploy/app-ts

# 3) ConfigMap 更新（例如改 APISIX 路由模板后）
kubectl -n mind-base create configmap apisix-config \
  --from-file=config.yaml=apisix/config.k8s.yaml \
  --from-file=apisix.yaml.template=apisix/apisix.yaml.template \
  --from-file=render-config.sh=apisix/render-config.sh \
  --dry-run=client -o yaml | kubectl apply -f -
kubectl -n mind-base rollout restart deploy/apisix

# 4) TLS Secret 更新（例如替换 openresty-tls / apisix-tls / app-board-certs / app-pay-tls）
kubectl -n mind-base rollout restart deploy/openresty deploy/apisix deploy/app-content deploy/app-pay statefulset/postgres
```

- Secret/ConfigMap 以 env 形式注入的服务，改后必须滚动重启才会读到新值；挂载卷可能自动更新，但进程是否热加载取决于实现（APISIX 每秒轮询 apisix.yaml；nginx 配置需重启）。
- PostgreSQL 的 `POSTGRES_PASSWORD` 只在空数据目录初始化时生效；更换需库内 `ALTER ROLE` 并同步 Secret，不能只改 Secret。
- MySQL/Mongo root 密码同理：初始化后改 Secret 不会改库内密码；需先在库内改密并同步。
- `APPADMIN__SEED__PASSWORD` 是首次种子账户密码；初始化后修改 Secret 不会重置已有账户密码（请用管理台改密）。
- 主密钥 `api-key-encryption-key` 轮换需要重加密存量数据，不能直接替换 Secret；见 [04-operations.md](04-operations.md)。
