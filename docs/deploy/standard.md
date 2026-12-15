# 规范化部署（生产）

> 部署文档包 · 生产分册。目标：可复现、可验收、可回滚。首次试跑看 [quick-start.md](quick-start.md)；K8s 看 [K8s 手册](../kubernetes/README.md)；多包交付看 [packages.md](packages.md)。
> 架构/端口/数据归属以 [architecture.md](../architecture/architecture.md) 为准；配置与密钥见 [configuration.md](../architecture/configuration.md)；证书细节见 [tls.md](../architecture/tls.md)。

## 0. 流程与红线

| 阶段 | 产出/退出条件 |
|---|---|
| S0 版本冻结 | 记录 git commit/tag、镜像 tag+digest、部署包类型；不部署浮动 `latest` |
| S1 主机/网络 | 只放行 80/443（+ 受限 SSH）；DNS、StorageClass、磁盘、NTP 就绪 |
| S2 密钥/证书 | `.env` 600、`secrets/` 700、主密钥离线备份、正式证书链/SAN 校验通过 |
| S3 启动/初始化 | 默认栈 + Higress 全部健康；管理员改密；DB 初始化完成 |
| S4 AI/登录 | 网关供应商/路由/消费者、Resend 或 Google 配置完成；用户可注册 |
| S5 验收 | 第 13 节必选项通过并留档 |
| S6 备份/监控 | 备份任务 + 至少一次恢复演练；关键告警有人接收 |
| S7 变更/升级 | 备份→更新→验收→观察；有回滚方案 |

**红线：**

- 生产禁用 `--profile full`（含 `tools`/`pay-test`）；用默认栈 + `--profile ai`。
- `.env`、`secrets/`、`app-pay/certs/`、`data/higress` 不入 Git/镜像/工单；构建走根 context，保持 `.dockerignore` 生效（CI 运行 `scripts/check-app-ts-build-context.sh`）。
- 公网只开 80/443；管理台 3001、Higress 控制台 18081、数据层/调试端口仅回环/VPN/SSH 隧道。
- 生产用正式证书并启用 80→443；不要用开发自签 CA 对外。
- 显式随机设置 `APPADMIN__SEED__PASSWORD`，首登改密；不要依赖 `admin/app-admin`。
- 用户端没有内置账号：至少配置 `EMAIL__API_KEY`（Resend）或 Google OAuth 之一。
- 不执行 `docker compose down -v`；不随意切换 embedding 模型（需 reindex）；备份必须加密+异地并演练。
- 单机沙箱挂载宿主 Docker socket（≈ root）：仅可信单机；多租户走 K8s 沙箱。

## 1. 入口与端口

- 入口：OpenResty `80/443` 公网；请求 → APISIX → 各服务；`/cloud/` 上传与 `/minio-proxy/` 由 edge 直连。
- 回环端口（默认仅调试）：app-ts 8000、app-content 8004(HTTPS)、app-user 8006(HTTPS)、app-cloud 8007(HTTPS)、app-content-mcp 8019、app-sandbox 8017、app-pay 8002(HTTPS)、app-admin UI 3001 / API 8016(HTTPS)、frontend 3000。
- 数据层：MySQL 3306、app-pay-mysql 3307、Mongo 27017、Redis 6379、Postgres 5432、MinIO 控制台 9001，全部 `127.0.0.1`。
- Higress：`127.0.0.1:18080/18443/18081`（控制台用 SSH 隧道）。
- AI 网关地址：默认 `http://higress:8080/v1`（本机 `--profile ai`）；使用外部网关时改 `app-ts/config/default.yaml` 与 `app-go/app-cloud/default.yaml` 的地址（或 compose override 加 `AI_GATEWAY__BASE_URL`），重建 `app-ts`/`app-cloud`。
- 防火墙只放行 80/443 + 受限 SSH；**不要依赖 compose 的绑定地址当安全边界**。

## 2. 前置与资源

- Linux x86_64（Ubuntu 22.04+/Debian 12+）、Docker 24+、Compose ≥2.20、域名 A 记录、NTP。
- 单机：最低 4C/8G + 100GB SSD；推荐 8C/16G + 200GB SSD；沙箱再加约 2C/4G；Docker 数据盘独立/空间充足。
- [ ] 协调发布/回滚/验收负责人；确定拓扑（单机/两机/K8s）与备份方案。
- [ ] 部署前跑：`docker compose config -q`、检查端口/DNS/磁盘/时钟。

## 3. 密钥与环境

> 本地/测试可用 `bash scripts/init-env.sh` 一键生成随机 `.env` 与主密钥；生产建议自行生成并离线保管，不要把 `.env` 或主密钥写进工单/仓库。

```bash
mkdir -p secrets
cp .env.example .env
openssl rand -base64 32 > secrets/api_key_encryption_key
chmod 600 secrets/api_key_encryption_key .env && chmod 700 secrets
```

`.env` 只放密钥/含密码连接串；其余配置在 YAML。详细清单以 `.env.example` 为准；生产必核：

| 分组 | 关键项 |
|---|---|
| 主密钥 | `secrets/api_key_encryption_key`（不可更换；离线备份） |
| 网关 | `APISIX_CONSUMER_KEY`；`AI_GATEWAY__API_KEY`（= Higress 消费者 key；供应商 key 只在网关） |
| 数据库 | `MYSQL_*`、`PAY_MYSQL_*`、`MONGO_PASSWORD`、`REDIS_PASSWORD`、`POSTGRES__PASSWORD`；`RDBMS__URL`/`MONGO__URI`/`REDIS__URL` |
| MinIO | `MINIO_ACCESS_KEY`/`MINIO_SECRET_KEY` |
| 管理台/登录 | `APPADMIN__SEED__PASSWORD`；`EMAIL__API_KEY`（发件人改 `app-go/app-user/default.yaml` 或 compose override）；Google 启用/回调改 `app-go/app-user/default.yaml`，凭证填 `GOOGLE__CLIENT_ID`/`GOOGLE__CLIENT_SECRET` |
| 沙箱 | `OPENSANDBOX_API_KEY`、`SANDBOX_ADMIN_TOKEN`（`SANDBOX__ENABLED` 由 compose 注入） |
| 云盘/审核 | `APP_CLOUD_ATTEST_SECRET`、`APP_CLOUD_ADMIN_REVIEW_TOKEN`、`MINIO_EVENT_TOKEN` |
| 支付 | `ALIPAY_*`、`PAY_OPS_KEY`（退款复核）、`PAY_READONLY_KEY`/`PAY_INTERNAL_KEY`（按需） |

- DSN 格式：`RDBMS__URL=mysql+aiomysql://mind_base:<PASS>@mysql:3306/mind_base`；`REDIS__URL=rediss://:<PASS>@redis:6379/0`；`MONGO__URI=mongodb://admin:<PASS>@mongo:27017/?authSource=admin&tls=true`。
- MySQL/Mongo/Postgres 密码只在**首次初始化数据卷**时写入库内；之后改 `.env` 不改库内口令（需库内改密并同步）。
- 主密钥丢失/更换 = 已加密用户凭证/分享提取码不可恢复。
- 邮件默认发件人 `onboarding@resend.dev` 仅用于测试；生产改 `app-go/app-user/default.yaml` 的 `auth.email.from_email`（或 compose override 设 `EMAIL__FROM_EMAIL`）并重建 `app-user`。
- 容器重建才读取新 env：改 `.env` 后 `docker compose up -d <服务>`。

## 4. Profiles 与启动

| 目标 | 命令 |
|---|---|
| 默认主栈（含支付、沙箱、管理台；不含 AI/工具/测试） | `docker compose up -d --build` |
| 追加 AI 网关 | `docker compose --profile ai up -d`（先起主栈；单独 `--profile ai` 只起 AI 相关） |
| 调试工具 / 支付测试（仅非生产） | `docker compose --profile tools up -d` / `--profile pay-test up -d` |
| 全部（含 tools/pay-test，**生产禁用**） | `docker compose --profile full up -d` |

- 第一方镜像多为 `pull_policy: never`：`up --build` 本机构建；镜像包用 `docker load`；`docker compose pull` 不会拉第一方新版本。
- 生产标准启动：`docker compose up -d --build` → `docker compose --profile ai up -d`。

## 5. HTTPS / TLS

- 开发证书由 `cert-gen` 自动生成到 `secrets/certs/`；生产替换正式 `fullchain.pem`/`privkey.pem` 后重启 openresty；内部 `dev-ca.crt` 保留用于服务间校验。
- 生产步骤：① 正式证书放入 `secrets/certs/openresty/`（SAN 覆盖域名）；② 用 `MB_CERT_KEEP=1` 防止 cert-gen 覆盖；③ 在 `openresty/nginx.conf` 配置 80→443 跳转、业务只在 443 提供；④ `docker compose restart openresty`；⑤ 验证 `curl -I http://<domain>` 跳转、`curl -I https://<domain>` 正常、证书链有效。
- app-pay 默认 HTTPS-only，证书在 `app-pay/certs/`；缺失会拒绝启动。app-content/MCP 默认 TLS；详见 [tls.md](../architecture/tls.md)。
- Let's Encrypt：`bash scripts/setup-ssl.sh letsencrypt <domain> <email>`（临时停 openresty 占 80）；续期见脚本/[tls.md](../architecture/tls.md)。

## 6. 监控与日志

- 健康：app-ts `https://127.0.0.1:8000/health`（`vector.available=true`）；app-user `:8006/health`、app-cloud `:8007/health`、app-content `:8004/health`、app-pay `:8002/health`、app-admin-api `:8016/health`、app-sandbox `:8017/health`（均 HTTPS 除 app-sandbox；带 `-sk`）。
- **不要用入口 `/health`** 判断（未声明该路由）；用容器 healthcheck/回环端口/`docker compose ps`。
- 日志：`docker compose logs -f <service>`；服务同时写 `/app/logs`（命名卷，轮转）；app-ts 日志规范见 [logging.md](../architecture/logging.md)。
- 审计：`pay-audit.jsonl`、`admin_audit`、`sandbox_audit`；建议外部监控抓取各服务 health/`/metrics`（app-cloud/app-sandbox/app-pay）。
- 磁盘/内存：PostgreSQL/MinIO 大件；`docker stats`、`docker system df -v`；定期巡检容量。

## 7. 备份与恢复

```bash
mkdir -p backup
# MySQL 主库与 app-pay 库（密码取容器内 env，避免命令行明文）
docker compose exec -T mysql sh -c 'exec mysqldump -uroot -p"$MYSQL_ROOT_PASSWORD" --single-transaction --routines --triggers mind_base' > backup/mind_base.sql
docker compose exec -T app-pay-mysql sh -c 'exec mysqldump -uroot -p"$PAY_MYSQL_ROOT_PASSWORD" --single-transaction app_pay' > backup/app_pay.sql
# PostgreSQL（向量可重建，但建议保留快照）
docker compose exec -T postgres pg_dump -U mindbase -d mind_base_ts -Fc > backup/mind_base_ts.dump
```

- Mongo/MinIO：停写后拷卷（`mongo_data`/`minio_data`）或用对应 dump/mirror；恢复=停服务→还原卷/库→启动。
- 必须备份：MySQL、Mongo、Postgres、MinIO、`.env`、`secrets/`、`app-pay/certs/`、`data/higress`、当前版本/配置。
- 备份加密 + 异地保存 + 定期恢复演练；升级前额外全量备份；回滚代码前先恢复对应 DB（Flyway 前向迁移不可逆）。
- `docker compose down` 保留卷；`down -v` 删除全部数据卷（生产严禁）。

## 8. 扩容与沙箱（简）

- `app-cloud` 可 `--scale app-cloud=2`（同 `APP_CLOUD_ATTEST_SECRET`）；app-ts/app-pay/app-sandbox 当前单副本/单 leader；多副本/HA 走 K8s 路线。
- 沙箱：默认主栈已含 `app-sandbox`、`sandbox-tls`、`opensandbox-server`；先 `bash deploy/sandbox/build.sh` 构建硬化镜像；`OPENSANDBOX_API_KEY` 非空。详见 [quick-start](quick-start.md) §5 与 [app-sandbox/README.md](../../app-go/app-sandbox/README.md)。

## 9. Kubernetes（入口）

K8s 完整步骤、Secret/ConfigMap、入口/MetalLB、Higress 集群内外方案、OpenSandbox、节点分工与排障见 [K8s 手册](../kubernetes/README.md)；清单实现见 [deploy/k8s/README.md](../../deploy/k8s/README.md)。

## 10. 升级与回滚

1. 记录当前 commit/镜像 ID/digest；备份数据库、卷、`.env`/`secrets/`、`data/higress`。
2. 更新代码/镜像/清单；`docker compose config -q` 预检；按需 `docker compose build` 或 `docker load`。
3. 先更新数据层/依赖并等待健康；再更新服务；最后 `docker compose --profile ai up -d`。
4. 升级后执行验收（第 13 节）；观察日志/健康/磁盘一个业务周期。
5. 回滚：切回旧 commit/镜像 → `docker compose up -d`；涉及迁移则恢复对应备份；**不要依赖逆向迁移**。

```bash
cd /opt/mind-base && git pull
docker compose build && docker compose up -d
# 只更新改动服务：
# docker compose build app-ts frontend && docker compose up -d --no-build app-ts frontend
```

## 11. 故障排查

| 现象 | 处理 |
|---|---|
| 502 | 上游/网关未就绪：`docker compose ps`、`logs openresty apisix app-ts`；APISIX standalone 检查渲染是否成功 |
| 401/403 | 会话过期/权限；`/internal/*` 需 `APISIX_CONSUMER_KEY`；直连应用端口绕过网关也会 401 |
| 用户收不到验证码 | 未配 `EMAIL__API_KEY` 或发件人被 Resend 限制；检查 `app-go/app-user/default.yaml` 的发件人/Google 配置；改完重建 `app-user` |
| AI 失败 | 未启 `--profile ai`/Higress 不健康；供应商/路由缺失；`AI_GATEWAY__API_KEY` 不一致；改 `.env` 未重建服务；换过 embedding 模型 |
| 管理台/登录 | 看 `logs app-admin-api`；`APPADMIN__SEED__PASSWORD` 与使用值是否一致；端口仅回环需 SSH 隧道 |
| `app-pay` 起不来 | 证书缺失/路径错、Flyway 失败、`app-pay-mysql` 未 healthy |
| 沙箱不可用 | 三件套是否 healthy；`OPENSANDBOX_API_KEY` 一致；硬化镜像构建；`SANDBOX__ENABLED` 已注入 |
| 功能降级 | Mongo/Redis/Postgres 不可用：`/health` 的 `vector.available=false`，看日志 `memory fallback`/`degraded` |
| 端口冲突/磁盘 | 改 compose 对应 `ports:`；`docker stats`/`docker system df -v` |

## 12. 上线验收清单

**基础设施/安全**

- [ ] 公网仅 80/443 + 受限 SSH；回环端口不可达；生产未启用 tools/pay-test/full；
- [ ] 默认栈 + `--profile ai` 全部健康；注册/登录/管理台可用；
- [ ] `.env`/主密钥/证书已离线加密备份；默认口令已替换；admin 已改密；
- [ ] 版本（commit/镜像 digest/部署包）已记录；

**功能**

- [ ] 入口 HTTPS 正常、HTTP 跳转（生产）、证书链有效；
- [ ] 云盘上传→解析→向量化 done，`vector.available=true`；对话有引用；
- [ ] 笔记/题目正常；AI 网关供应商/路由/消费者正确；
- [ ] 沙箱 `run_code` 可用（若启用）；支付按需；
- [ ] 备份任务已运行并完成至少一次恢复演练；

**运维**

- [ ] 日志轮转/监控/磁盘告警已建立；告警接收人/回滚负责人明确；
- [ ] 升级/回滚步骤、最近备份 ID 已写入变更记录。

## 13. 相关文档

- 部署：[README.md](README.md)、[quick-start.md](quick-start.md)、[K8s 手册](../kubernetes/README.md)、[packages.md](packages.md)
- 两机分离：[deploy/docker/README.md](../../deploy/docker/README.md)；沙箱镜像：[deploy/sandbox/README.md](../../deploy/sandbox/README.md)
- 架构/配置/TLS：[architecture/architecture.md](../architecture/architecture.md)、[configuration.md](../architecture/configuration.md)、[tls.md](../architecture/tls.md)
- 服务：[app-ts/README.md](../../app-ts/README.md)、[app-go 各服务](../../app-go/)、[app-pay/README.md](../../app-pay/README.md)
