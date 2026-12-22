# 单机生产部署与升级

首次上线先读第 1–3 节，按第 5 节准备证书和入口，再执行第 4 节启动命令。已有实例请从第 10 节开始。集群操作见 [Kubernetes 手册](../kubernetes/README.md)。

在完成[业务验收](verification.md)和[恢复演练](recovery.md)前，保持入口仅对测试人员开放。

## 0. 发布前检查

| 阶段 | 产出/退出条件 |
|---|---|
| S0 版本冻结 | 记录 git commit/tag、镜像 tag+digest、部署包类型；不部署浮动 `latest` |
| S1 主机/网络 | 只放行 80/443（+ 受限 SSH）；DNS、磁盘、NTP 就绪 |
| S2 密钥/证书 | `.env` 600、`secrets/` 700、主密钥离线备份、正式证书链/SAN 校验通过 |
| S3 启动/初始化 | 常驻服务就绪，证书任务成功退出；管理员改密；DB 初始化完成 |
| S4 AI/登录 | 网关供应商/路由/消费者、Resend 或 Google 配置完成；用户可注册 |
| S5 验收 | 第 12 节上线验收清单必选项通过并留档 |
| S6 备份/监控 | 备份任务 + 至少一次恢复演练；关键告警有人接收 |
| S7 变更/升级 | 备份→更新→验收→观察；有回滚方案 |

**红线：**

- 默认栈包含 Higress 和 Gotenberg。生产禁用 `--profile full`，其中包含调试工具和支付测试实例。
- `.env`、`secrets/`、`app-pay/certs/`、`data/higress` 不入 Git/镜像/工单；构建走根 context，保持 `.dockerignore` 生效（CI 运行 `scripts/check-app-ts-build-context.sh`）。
- 公网只开 80/443；管理台 3001、Higress 控制台 18081、数据层/调试端口仅回环/VPN/SSH 隧道。
- 生产用正式证书并启用 80→443；不要用开发自签 CA 对外。
- 显式随机设置 `APPADMIN__SEED__PASSWORD`（缺失/为空时 app-admin-api 启动自检失败），首登改密；不再有内置默认弱口令。
- 用户端没有内置账号：至少配置 `EMAIL__API_KEY`（Resend）或 Google OAuth 之一。
- 不执行 `docker compose down -v`；不随意切换 embedding 模型（需 reindex）；备份必须加密+异地并演练。
- 单机沙箱挂载宿主 Docker socket（≈ root）：仅可信单机；多租户走 K8s 沙箱。

## 1. 入口与端口

- 入口：OpenResty `80/443` 公网；请求 → APISIX → 各服务；`/mindbase/api/v1/cloud/upload/*` 上传会话与 `/minio-proxy/` 由 edge 直连。
- 公开面还包含 **MCP**：`/mindbase/api/v1/mcp` 与 `/mindbase/api/v1/mcp/keys/verify`（OpenResty 精确 location → APISIX `mcp_public` → app-content-mcp:8019；无 forward-auth，API Key 或 OAuth 2.1 Bearer）；**OAuth 2.1**：`/mindbase/api/v1/oauth/*`（→ app-user）、根 `/.well-known/oauth-authorization-server` / `/.well-known/openid-configuration`（app-user）与 `/.well-known/oauth-protected-resource*`（app-content-mcp）、同意页 `/oauth/authorize`（Next 页面）。`/health`、`/metrics` 不在公开路由内。详见 [mcp-oauth.md](../architecture/mcp-oauth.md)。
- 回环端口（默认仅调试）：app-ts 8000、app-content 8004(HTTPS)、app-user 8006(HTTPS)、app-cloud 8007–8009 中的可用端口（HTTPS）、app-content-mcp 8019、app-sandbox 8017、app-pay 8002(HTTPS)、app-admin UI 3001 / API 8016(HTTPS)、frontend 3000。
- 数据层：MySQL 3306、app-pay-mysql 3307、Mongo 27017、Redis 6379、Postgres 5432、MinIO 控制台 9001，全部 `127.0.0.1`。
- Higress：`127.0.0.1:18080/18443/18081`（控制台用 SSH 隧道）。
- AI 网关地址：默认 `http://higress:8080/v1`（默认启动）；使用外部网关时改 `app-ts/config/default.yaml` 与 `app-go/app-cloud/default.yaml` 的地址（或 compose override 加 `AI_GATEWAY__BASE_URL`），重建 `app-ts`/`app-cloud`。
- 防火墙只放行 80/443 + 受限 SSH；**不要依赖 compose 的绑定地址当安全边界**。

## 2. 前置与资源

- Linux x86_64（Ubuntu 22.04+/Debian 12+）、Docker 24+、Compose ≥2.20、域名 A 记录、NTP。
- 单机：最低 4C/8G + 100GB SSD；推荐 8C/16G + 200GB SSD；沙箱再加约 2C/4G；Docker 数据盘独立/空间充足。
- [ ] 协调发布/回滚/验收负责人；确定拓扑（单机/两机/K8s）与备份方案。
- [ ] 核对配置后执行 `docker compose config -q`，检查端口/DNS/磁盘/时钟。

## 3. 密钥与环境

首次安装可从密钥管理系统注入配置，或在受控终端执行以下命令。脚本会显示初始管理密码和网关消费者密钥，请关闭终端录制。已有环境直接核对原有配置，避免重置数据库凭据或主密钥。

```bash
umask 077
bash scripts/init-env.sh
test -s secrets/api_key_encryption_key && docker compose config -q
```

`.env` 只放密钥/含密码连接串；其余配置在 YAML。详细清单以 `.env.example` 为准；生产必核：

| 分组 | 关键项 |
|---|---|
| 主密钥 | `secrets/api_key_encryption_key`（不可更换；离线备份） |
| 网关 | `APISIX_CONSUMER_KEY`；`APISIX_MCP_KEY`/`APISIX_SANDBOX_KEY`/`CONTENT_MCP_SERVICE_KEY`（`init-env.sh` 自动生成；K8s 必填、Compose 使用独立服务凭据，见下）；`MCP_OAUTH_RESOURCE_SERVER_SECRET`（MCP OAuth 2.1 内省客户端 secret，app-user 与 app-content-mcp 共用，`init-env.sh` 生成，须独立于其它 secret；留空 = OAuth 禁用、API Key 仍可用）；`AI_GATEWAY__API_KEY`（= Higress 消费者 key；供应商 key 只在网关） |
| 数据库 | `MYSQL_*`、`PAY_MYSQL_*`、`MONGO_PASSWORD`、`REDIS_PASSWORD`、`POSTGRES__PASSWORD`；`RDBMS__URL`/`MONGO__URI`/`REDIS__URL` |
| MinIO | `MINIO_ACCESS_KEY`/`MINIO_SECRET_KEY` |
| 管理台/登录 | `APPADMIN__SEED__PASSWORD`（必须显式随机设置，缺失/为空则启动自检失败，无默认弱口令）；`EMAIL__API_KEY`、`EMAIL__FROM_EMAIL`、`EMAIL__FRONTEND_URL`（密码重置链接基址，生产设 `https://<域名>`）；`GOOGLE__ENABLED`/`GOOGLE__REDIRECT_URI`、`GOOGLE__CLIENT_ID`/`GOOGLE__CLIENT_SECRET` |
| 沙箱 | `OPENSANDBOX_API_KEY`、`SANDBOX_ADMIN_TOKEN`（`SANDBOX__ENABLED` 由 compose 注入） |
| 云盘/审核 | `APP_CLOUD_ATTEST_SECRET`、`APP_CLOUD_ADMIN_REVIEW_TOKEN`、`MINIO_EVENT_TOKEN` |
| 支付 | `ALIPAY_*`、`PAY_OPS_KEY`（退款复核）、`PAY_READONLY_KEY`/`PAY_INTERNAL_KEY`（按需） |

- DSN 格式：`RDBMS__URL=mysql+aiomysql://mind_base:<PASS>@mysql:3306/mind_base`；`REDIS__URL=rediss://:<PASS>@redis:6379/0`；`MONGO__URI=mongodb://admin:<PASS>@mongo:27017/?authSource=admin&tls=true`。
- MySQL/Mongo/Postgres 密码只在**首次初始化数据卷**时写入库内；之后改 `.env` 不改库内口令（需库内改密并同步）。
- 主密钥丢失/更换 = 已加密用户凭证/分享提取码不可恢复。
- 邮件默认发件人 `onboarding@resend.dev` 仅用于测试；生产改 `app-go/app-user/default.yaml` 的 `auth.email.from_email`（或设 `EMAIL__FROM_EMAIL`）并重建 `app-user`。`EMAIL__FRONTEND_URL` 是密码重置邮件中链接的前端基址（`{EMAIL__FRONTEND_URL}/reset-password?token=...`），生产必须设为 `https://<域名>`；compose 已映射 `EMAIL__FROM_EMAIL`/`EMAIL__FRONTEND_URL`/`GOOGLE__ENABLED`/`GOOGLE__REDIRECT_URI`，留空则回落 `app-go/app-user/default.yaml`（默认前端地址 `http://localhost:3000`）。
- `APISIX_MCP_KEY` / `APISIX_SANDBOX_KEY` / `CONTENT_MCP_SERVICE_KEY`：`bash scripts/init-env.sh` 自动生成，**无需手工填写**（旧 `.env` 可能缺失）；`MCP_KEY_VERIFY_KEY`（管理台动态 MCP Key 校验，Compose 可选、启用动态 Key 时必填）同样由脚本生成；如需内部编程签发，再启用脚本生成的独立 `MCP_KEY_ISSUE_KEY`（须与 `MCP_KEY_VERIFY_KEY` 不同；留空 = 签发禁用）；用户个人 MCP API Key（`/mcp/keys`）需第三把独立的 `MCP_KEY_USER_MANAGE_KEY`（app-user `APPSETTINGS__USER_MCP_KEYS__ADMIN_KEY` ↔ app-admin `APPADMIN__MCP__USER_MANAGE_KEY`，须与 VERIFY/ISSUE 及 OAuth/PAY secret 不同；留空 = 个人 Key 功能禁用（503），admin API Key/内部签发/OAuth 仍可用；`scripts/check_compose_effective_env.py` 断言两端同值或同空）。**K8s 必填**：APISIX / app-ts / app-content-mcp / app-sandbox 清单使用必需 `secretKeyRef`，缺失会 `CreateContainerConfigError`。**Compose 使用独立服务凭据**：`APISIX_MCP_KEY`/`APISIX_SANDBOX_KEY` 留空时回落 `APISIX_CONSUMER_KEY`，`CONTENT_MCP_SERVICE_KEY` 留空时回落 `APISIX_MCP_KEY`（旧 `.env` 兼容）；三者共用同一 key 可能相互覆盖并导致 MCP/沙箱/会员查询 403，且入站 MCP key 会同时具备 APISIX 内部路由权限，生产建议保持独立随机值。
- **MCP OAuth 2.1**：`MCP_OAUTH_RESOURCE_SERVER_SECRET` 是唯一必需的新密钥（`init-env.sh` 生成；Compose、deploy/docker、K8s 都映射到 app-user `APPAUTH__MCP_OAUTH__RESOURCE_SERVER_CLIENT_SECRET` 与 app-content-mcp `CONTENTMCP__OAUTH__CLIENT_SECRET`；`check_compose_effective_env.py` 断言两侧同值或同空且不与其他 secret 重复）。**公开 origin 必须覆盖**：默认 `issuer/api base/resource/PRM` 都是 `https://localhost` 系；`MCP_OAUTH_ISSUER`、`MCP_OAUTH_API_BASE_URL`、`MCP_OAUTH_AUTHORIZATION_PAGE_URL`、`MCP_OAUTH_RESOURCE_URL`、`MCP_OAUTH_RESOURCE_METADATA_URL` 是可选覆盖（非密钥，`.env.example` 已有注释示例）。Compose 与 `deploy/docker` 通过 compose 环境插值映射；**K8s 清单已可选映射这 5 项**（`optional: true` 的 `secretKeyRef` 读取 `mindbase-env`：app-user 映射 `MCP_OAUTH_ISSUER` / `MCP_OAUTH_API_BASE_URL` / `MCP_OAUTH_AUTHORIZATION_PAGE_URL` / `MCP_OAUTH_RESOURCE_URL` 到 `APPAUTH__MCP_OAUTH__ISSUER` / `API_BASE_URL` / `AUTHORIZATION_PAGE_URL` / `RESOURCE`，app-content-mcp 映射 `MCP_OAUTH_ISSUER` / `MCP_OAUTH_RESOURCE_URL` / `MCP_OAUTH_RESOURCE_METADATA_URL` 到 `CONTENTMCP__OAUTH__ISSUER` / `RESOURCE_URL` / `RESOURCE_METADATA_URL`），缺失/为空时不注入 → 仍用 `https://localhost` 默认。对外域名部署须在 `.env`（K8s 为 `.env.k8s`）**同时设置完整 5 项**，重建 `mindbase-env` 并重启 app-user / app-content-mcp，且保持 issuer/resource/PRM 一致；否则默认仍为 localhost。`deploy/docker` 与 K8s 的 app-user 为明文 HTTP，内省 URL 已是 `http://app-user:8006/oauth/introspect`；Compose 根栈为 HTTPS。K8s / `deploy/docker` 的 APISIX 清单均设 `APISIX_TOPOLOGY=k8s`，会把 `upstream-app-content-mcp` 改写为 http。轮换 secret 需同时更新两侧并重启两个服务。
- 容器重建才读取新 env：改 `.env` 后 `docker compose up -d <服务>`。

## 4. Profiles 与启动

| 目标 | 命令 |
|---|---|
| 全部业务服务，含 Higress、TLS 代理和 Gotenberg | `docker compose up -d` |
| 更新源码后重建 | `docker compose up -d --build` |
| 调试工具或支付测试（仅非生产） | `docker compose --profile tools up -d` 或 `docker compose --profile pay-test up -d` |
| 全量含调试和测试（生产禁用） | `docker compose --profile full up -d` |

默认配置针对单机轻负载。首次启动前按上文准备 .env。内存紧张时先用 `docker compose --parallel 1 build` 串行构建，再运行 `docker compose up -d`。用 `docker compose ps -a` 检查常驻服务以及两个证书任务（退出码应为 0）。Higress 控制台位于 http://127.0.0.1:18081，模型供应商、路由和消费者仍需配置。

各容器的内存上限独立生效，未预留等量物理内存。默认关闭 Higress 内置观测套件，保留控制台和代理。MySQL 主库与支付库缓冲池分别为 192 和 128 MiB，PostgreSQL shared_buffers 为 64 MiB，work_mem 为 4 MiB。前端和 app-ts 的 Node 老生代分别限制在 192 和 384 MiB。容器限额不涵盖镜像构建、WSL 虚拟机及动态创建的实验容器。

生产高并发、批量转换或索引构建前，请用 `docker stats --no-stream` 观测峰值，按负载在 Compose 覆盖文件中同时调整对应服务的 mem_limit 和堆或缓存参数。Redis 保留 noeviction，达到容量上限时写入会失败。

## 5. HTTPS / TLS

- 开发证书由 `cert-gen` 自动生成到 `secrets/certs/`；`compose/certs.yml` 已把 `MB_CERT_KEEP`（默认 `0`）、`MB_CERT_HOST`（默认 `mindbase`）、`MB_CERT_FORCE`（默认 `0`）传入 cert-gen。默认（`0`）下每次 `docker compose up` 仍会检查开发证书，缺失/将过期/SAN 不匹配时重签；`MB_CERT_FORCE=1` 强制重签（`MB_CERT_KEEP=1` 时已有文件优先保留）。
- 生产证书：替换 `secrets/certs/openresty/fullchain.pem`/`privkey.pem`（正式证书链，SAN 覆盖业务域名）并保留内部 `dev-ca.crt` 供服务间校验；`app-pay/certs/` 与 `secrets/certs/` 下的服务证书同理。**必须设置 `MB_CERT_KEEP=1`**（写入宿主 env 或仓库根 `.env`），之后每次 `docker compose up` 运行 cert-gen 都不会覆盖已有正式证书；不设置则默认仍按开发证书逻辑检查/签发。修改该 env 后要**重建/重新创建 cert-gen** 才生效（`docker compose up -d --force-recreate cert-gen` 或 `docker compose run --rm cert-gen`；仅 `restart` 不会读取新 env）。`MB_CERT_KEEP=1` 只保护已存在文件，缺失的证书仍会补签，因此先放齐正式证书再启用；`MB_CERT_HOST` 可用于让开发证书 SAN 覆盖业务域名。
- 生产步骤：① 正式证书放入 `secrets/certs/openresty/`（SAN 覆盖域名），保留内部 `dev-ca.crt`；② 在 `.env`/宿主 env 设 `MB_CERT_KEEP=1`（可同时设 `MB_CERT_HOST=<域名>`）并重建 cert-gen；③ 在 `openresty/nginx.conf` 配置业务请求 80→443 跳转，保留 `/_edge/health` 探针和 ACME 验证路径；④ `docker compose restart openresty`；⑤ 验证 `curl -I http://<domain>` 跳转、`curl -I https://<domain>` 正常、证书链有效。
- app-pay 默认 HTTPS-only，证书在 `app-pay/certs/`；缺失会拒绝启动。app-content/MCP 默认 TLS；详见 [tls.md](../architecture/tls.md)。
- Let's Encrypt：`bash scripts/setup-ssl.sh letsencrypt <domain> <email>`（临时停 openresty 占 80）；续期见脚本/[tls.md](../architecture/tls.md)。

## 6. 监控与日志

- 健康（默认应用端口为 HTTPS，curl 带 `-sk`）：app-ts `https://127.0.0.1:8000/health`（`vector.available=true`）；app-user `:8006/health`、app-cloud 使用 `docker compose port app-cloud 8007` 返回的地址加 `/health`、app-content `:8004/health`、app-pay `:8002/health`、app-admin-api `:8016/health`、app-sandbox `http://127.0.0.1:8017/health`。
- 入口 `/health`：OpenResty → APISIX `system_ts` → app-ts 确有该路由，但仅作粗粒度探活（只覆盖 app-ts）且经 `api_cache` 缓存 5s（`proxy_cache_valid 200 5s`），不能代表其他服务/数据层健康；深度检查用上面的回环端口 health、容器 healthcheck 与 `docker compose ps`。
- 日志：`docker compose logs -f <service>`；服务同时写 `/app/logs`（命名卷，轮转）；app-ts 日志规范见 [logging.md](../architecture/logging.md)。
- 审计：`pay-audit.jsonl`、`admin_audit`、`sandbox_audit`；建议外部监控抓取各服务 health/`/metrics`（app-cloud/app-sandbox/app-pay）。
- 磁盘/内存：PostgreSQL/MinIO 大件；`docker stats`、`docker system df -v`；定期巡检容量。

## 7. 备份与恢复

按[备份与恢复演练](recovery.md)准备同一时间点的业务数据、对象、密钥和发布版本。升级前核对最近一次演练结果，确认备份能在隔离主机恢复。`docker compose down` 保留数据卷，但不能代替备份。

## 8. 扩容与沙箱（简）

- `app-cloud` 可 `--scale app-cloud=2`（同 `APP_CLOUD_ATTEST_SECRET`）；app-ts/app-pay/app-sandbox 当前单副本/单 leader；多副本/HA 走 K8s 路线。
- 沙箱：默认主栈已含 `app-sandbox`、`sandbox-tls`、`opensandbox-server`；先 `bash deploy/sandbox/build.sh` 构建硬化镜像；`OPENSANDBOX_API_KEY` 非空。详见 [沙箱镜像](../../deploy/sandbox/README.md) 与 [app-sandbox/README.md](../../app-go/app-sandbox/README.md)。

## 9. Kubernetes（入口）

K8s 完整步骤、Secret/ConfigMap、入口/MetalLB、Higress 集群内外方案、OpenSandbox、节点分工与排障见 [K8s 手册](../kubernetes/README.md)；清单实现见 [deploy/k8s/README.md](../../deploy/k8s/README.md)。

## 10. 升级与回滚

1. 记录当前提交、镜像 ID、覆盖文件、启用的 profiles 和备份编号。暂停写入并等待任务结束，完成[一致性备份](recovery.md)。
2. 在独立目录准备目标版本，审阅[变更记录](../../CHANGELOG.md)及本次涉及的[主库迁移](../../db/migrations/)。`db/system.sql` 只在初始化空库时执行。不要在已有库上批量重放历史 SQL。支付库由 app-pay 的 Flyway 管理。
3. 在目标部署目录核对原有项目名、卷和绑定路径，确认沿用原有配置和密钥。执行 `docker compose config -q`。源码交付执行 `docker compose build`，镜像交付按[交付清单](packages.md)加载并核对镜像 ID。
4. 执行 `docker compose up -d --no-build`。完成[分层验收](verification.md)和第 12 节检查后再恢复流量。

**回滚条件**包括迁移失败、关键服务持续重启、已有数据无法读取或核心操作无法完成。保持停写并保存日志。若旧版本兼容当前数据结构，恢复原配置和镜像后重新部署。若存在不兼容迁移，先在隔离环境恢复升级前的整组数据和原版本，核对切换后新增的写入，再决定如何切回。涉及支付时先核对渠道订单，避免重复处理。

## 11. 故障排查

| 现象 | 处理 |
|---|---|
| 502 | 上游/网关未就绪：`docker compose ps`、`logs openresty apisix app-ts`；APISIX standalone 检查渲染是否成功 |
| 401/403 | 会话过期/权限；按调用方核对通用、MCP 或沙箱消费者密钥；直连应用端口绕过网关也会 401。MCP 401 先看响应头 `WWW-Authenticate`：有 `resource_metadata` 说明 OAuth 已启用，按 [mcp-oauth.md](../architecture/mcp-oauth.md) 检查 issuer/resource/PRM 与 `MCP_OAUTH_RESOURCE_SERVER_SECRET`；OAuth token 内省失败会变 503（fail closed），检查 app-user 可达与两侧 secret 一致 |
| OAuth/MCP 经网关 404 | 确认 OpenResty 已加载新 `locations.conf`（精确 `/mindbase/api/v1/mcp`、`/mindbase/api/v1/mcp/keys/verify`、`/mindbase/api/v1/oauth/` 与根 `.well-known`），APISIX 已渲染新模板（`mcp_public`、`oauth_as_public`、`oauth_as_metadata`、`oauth_protected_resource_metadata`、`upstream-app-content-mcp`）；`/oauth/authorize` 页面走 frontend 而非 APISIX |
| 用户收不到验证码 | 未配 `EMAIL__API_KEY` 或发件人被 Resend 限制；检查 `app-go/app-user/default.yaml` 的发件人/Google 配置；改完重建 `app-user` |
| AI 失败 | Higress 不健康；供应商/路由缺失；`AI_GATEWAY__API_KEY` 不一致；改 `.env` 未重建服务；换过 embedding 模型 |
| 管理台/登录 | 看 `logs app-admin-api`；`APPADMIN__SEED__PASSWORD` 与使用值是否一致；端口仅回环需 SSH 隧道 |
| `app-pay` 起不来 | 证书缺失/路径错、Flyway 失败、`app-pay-mysql` 未 healthy |
| 沙箱不可用 | 三件套是否 healthy；`OPENSANDBOX_API_KEY` 一致；硬化镜像构建；`SANDBOX__ENABLED` 已注入 |
| 功能降级 | Mongo/Redis/Postgres 不可用：`/health` 的 `vector.available=false`，看日志 `memory fallback`/`degraded` |
| 端口冲突/磁盘 | 改 compose 对应 `ports:`；`docker stats`/`docker system df -v` |

## 12. 上线验收清单

**基础设施/安全**

- [ ] 公网仅 80/443 + 受限 SSH；回环端口不可达；生产未启用 tools/pay-test/full；
- [ ] 默认栈 全部健康；注册/登录/管理台可用；
- [ ] `.env`/主密钥/证书已离线加密备份；无默认弱口令（`APPADMIN__SEED__PASSWORD` 已显式随机设置）；admin 已改密；
- [ ] 版本（commit/镜像 digest/部署包）已记录；

**功能**

- [ ] 入口 HTTPS 正常、HTTP 跳转（生产）、证书链有效；
- [ ] 邮件验证码/密码重置可用且链接指向正式域名（`EMAIL__FRONTEND_URL=https://<域名>`，发件人 `EMAIL__FROM_EMAIL` 已验证）；
- [ ] 云盘上传→解析→向量化 done，`vector.available=true`；对话有引用；
- [ ] 笔记/题目正常；AI 网关供应商/路由/消费者正确；
- [ ] MCP 公开入口正常（`/mindbase/api/v1/mcp` 未带凭据返回 401 且带 `WWW-Authenticate: Bearer resource_metadata="https://<域名>/.well-known/oauth-protected-resource"`；PRM 与 AS metadata 的 issuer/端点/回调地址均为正式域名；如需 OAuth，用测试客户端走通同意页 → code → token → tools/list）；API Key 调用与 `/mcp/keys/verify` 仍可用；
- [ ] MCP 个人 API Key（启用时）：登录用户打开 `/mcp/keys` 能列出/创建个人 Key（创建弹窗只显示一次 `mcm_` 明文），用 `Authorization: Bearer <key>`（不带 `X-Uid`）调 `/mindbase/api/v1/mcp` 的 `tools/list` 成功，`/mcp/keys/verify` 返回 `callerType=external`、`callerName=personal`、`uid=本人`；轮换/撤销生效（受 15s 缓存 TTL 影响）；关闭 `MCP_KEY_USER_MANAGE_KEY` 时该页显示 503「功能未启用」且不影响管理台 Key/OAuth；
- [ ] 沙箱 `run_code` 可用（若启用）；支付按需；
- [ ] 备份任务已运行并完成至少一次恢复演练；

**运维**

- [ ] 日志轮转/监控/磁盘告警已建立；告警接收人/回滚负责人明确；
- [ ] 升级/回滚步骤、最近备份 ID 已写入变更记录。

## 13. 相关文档

- 部署：[README.md](README.md)、[quick-start.md](quick-start.md)、[K8s 手册](../kubernetes/README.md)、[packages.md](packages.md)
- 两机分离：[deploy/docker/README.md](../../deploy/docker/README.md)；沙箱镜像：[deploy/sandbox/README.md](../../deploy/sandbox/README.md)
- 架构/配置/TLS：[architecture/architecture.md](../architecture/architecture.md)、[configuration.md](../architecture/configuration.md)、[tls.md](../architecture/tls.md)
- MCP 鉴权：[MCP OAuth 2.1 授权](../architecture/mcp-oauth.md)、[MCP API Key 管理](../mcp-api-keys.md)
- 服务：[app-ts/README.md](../../app-ts/README.md)、[app-go 各服务](../../app-go/)、[app-pay/README.md](../../app-pay/README.md)
