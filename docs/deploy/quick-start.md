# 快速部署（单机 Docker Compose）

> 部署文档包 · 快速分册。目标：一台机器跑起主栈 + AI 网关，完成登录与最小验收。约 30–60 分钟。
> 生产（TLS/备份/升级/验收）用 [standard.md](standard.md)；K8s 用 [K8s 手册](../kubernetes/README.md)；多包交付用 [packages.md](packages.md)。

## 1. 前置

- Docker 24+（含 Compose v2，建议 ≥2.20）；Linux/macOS/Windows Docker Desktop。
- 最低 4C/8G/40GB；推荐 8C/16G/100GB+；80/443 空闲；能访问镜像源/GitHub。

```bash
docker --version && docker compose version
git clone https://github.com/atoncooper/MindBase.git && cd MindBase
```

## 2. 生成密钥与 `.env`

```bash
bash scripts/init-env.sh          # 一键生成 .env + secrets/api_key_encryption_key
docker compose config -q && echo 'compose config ok'
```

脚本会复制 `.env.example`、生成随机网关/数据库/沙箱密钥与 DSN、创建主密钥并打印 **admin 初始密码**与 **AI 网关 key**；已有 `.env` 会拒绝覆盖（`--force` 可重建，但主密钥会保留）。需要 Python 3 / Git Bash（Windows 可用 WSL 或 Git Bash）。

主密钥**部署后不可更换**（更换=已加密用户凭证/提取码无法恢复），请离线备份。`.env` 只放密钥/含密码连接串。

必填项（缺失会导致 compose 解析失败或功能不可用）：

- 网关：`APISIX_CONSUMER_KEY`、`AI_GATEWAY__API_KEY`；
- 数据库：`MYSQL_ROOT_PASSWORD`/`MYSQL_PASSWORD`、`PAY_MYSQL_ROOT_PASSWORD`/`PAY_MYSQL_PASSWORD`、`MONGO_PASSWORD`、`REDIS_PASSWORD`、`POSTGRES__PASSWORD`；
- 连接串：`RDBMS__URL`（`mysql+aiomysql://mind_base:<PASS>@mysql:3306/mind_base`）、`REDIS__URL`（`rediss://:<PASS>@redis:6379/0`）、`MONGO__URI`（`mongodb://admin:<PASS>@mongo:27017/?authSource=admin&tls=true`）；
- MinIO：`MINIO_ACCESS_KEY`、`MINIO_SECRET_KEY`；
- 管理台/沙箱/登录：`APPADMIN__SEED__PASSWORD`、`OPENSANDBOX_API_KEY`、`SANDBOX_ADMIN_TOKEN`、`EMAIL__API_KEY`（Google 需在 `app-user` 配置启用，并填 `GOOGLE__CLIENT_ID`/`GOOGLE__CLIENT_SECRET`）；
- 建议：`APP_CLOUD_ATTEST_SECRET`、`APP_CLOUD_ADMIN_REVIEW_TOKEN`、`MINIO_EVENT_TOKEN`。

没有 Python/不想用脚本：手工 `cp .env.example .env`，按上表填必填项，并生成主密钥：`mkdir -p secrets && openssl rand -base64 32 > secrets/api_key_encryption_key && chmod 600 secrets/api_key_encryption_key`。DSN 中的主机名是 compose 服务名。

## 3. 启动

```bash
docker compose up -d                 # 默认主栈（含支付、沙箱、管理台；不含 AI 网关）
docker compose ps
docker compose --profile ai up -d    # 追加 Higress（AI 必需）
```

- 首次会构建第一方镜像并拉取第三方镜像，约 10–20 分钟；`cert-gen` 自动生成开发证书。
- `--profile` 是选择启动范围：先起主栈，再追加 `ai`；单独 `--profile ai` 只起 Higress 及其依赖。
- 其他：`--profile tools`（调试工具）、`--profile pay-test`（支付测试）；`--profile full` 含 tools/pay-test，生产禁用。

## 4. 配置 AI 网关（Higress）

> 默认情况下，`app-ts`/`app-cloud` 的配置把 AI 请求发到本机 `http://higress:8080/v1`。若使用外部/独立 AI 网关，可跳过本机 Higress：改 `app-ts/config/default.yaml` 的 `aiGateway.baseUrl` 与 `app-go/app-cloud/default.yaml` 的 `embedding.base_url`（或 compose override 加 `AI_GATEWAY__BASE_URL`），再重建 `app-ts`、`app-cloud`。

1. 打开 `http://127.0.0.1:18081`（仅回环；远程用 SSH 隧道），初始化控制台管理员。
2. 配置供应商：对话模型 `z-ai/glm-5.3-flash`（如 OpenRouter）；DashScope 提供 `text-embedding-v4`、`gte-rerank-v2` 与 ASR。
3. 配置路由 `/v1`（聊天/embedding）和 `/api/v1`（原生透传：rerank 等），模型名原样透传；**不要随意更换 embedding 模型**（需重建向量表）。
4. 创建 Key-Auth 消费者 `mindbase-backend`，key 填 `.env` 的 `AI_GATEWAY__API_KEY`。
5. 配置持久化在 `./data/higress`；key 不一致时改 `.env` 后 `docker compose up -d app-ts app-cloud app-user`。

## 5. 首次登录

- **管理台**：`http://127.0.0.1:3001`，`admin` / `.env` 的 `APPADMIN__SEED__PASSWORD`，首登强制改密。
- **用户端**：`https://localhost`（自签证书先信任）或 `http://localhost`。没有内置账号：邮箱方式在 `.env` 填 `EMAIL__API_KEY`（Resend；发件人默认 `onboarding@resend.dev` 仅测试，生产改 `app-go/app-user/default.yaml` 的 `auth.email.from_email` 或 compose override 设 `EMAIL__FROM_EMAIL`）；Google 方式在 `app-go/app-user/default.yaml` 启用 `auth.google.enabled` 并填 `redirect_uri`，`.env` 填 `GOOGLE__CLIENT_ID`/`GOOGLE__CLIENT_SECRET`。改配置或 `.env` 后重建 `app-user`。
- **支付**（可选）：默认启 app-pay；真实支付宝按 [app-pay/README.md](../../app-pay/README.md) 配置；测试用 `--profile pay-test`。
- **沙箱**：默认已含；先 `bash deploy/sandbox/build.sh`；`OPENSANDBOX_API_KEY` 非空。docker socket ≈ root，仅可信单机；多租户用 K8s。

## 6. 验证

- 浏览器：用户端能打开登录页；管理台能登录。
- 健康（默认应用端口为 HTTPS，带 `-sk`）：

```bash
curl -sk https://127.0.0.1:8000/health   # vector.available=true
curl -sk https://127.0.0.1:8006/health
curl -sk https://127.0.0.1:8007/health
curl -sk https://127.0.0.1:8004/health
curl -sk https://127.0.0.1:8002/health
curl -sk https://127.0.0.1:8016/health
curl -fsS http://127.0.0.1:8017/health
```

- 端到端：注册/登录 → 上传文档等待向量化 done → 对话带引用 → 笔记/题目 → 沙箱（若启用）→ 管理台。

## 7. 日常与 FAQ

```bash
docker compose down                     # 停（保留数据卷）
docker compose up -d --build            # 更新后重建
docker compose build app-ts && docker compose up -d --no-build app-ts
# docker compose down -v               # ⚠️ 删除全部数据卷，生产严禁
```

- **compose 报 `set_..._in_.env`**：`.env` 对应必填项为空，补齐后重试。
- **AI 失败**：`--profile ai` 是否启动；供应商/路由/消费者 key；改 `.env` 后是否重建；embedding 模型是否换过。
- **收不到验证码**：`EMAIL__API_KEY`、发件人配置、Google 凭证/启用配置；改完重建 `app-user`。
- **管理台 502**：`curl -sk https://127.0.0.1:8016/health`，看 `logs app-admin-api`。
- **沙箱不可用**：三件套 healthy；`OPENSANDBOX_API_KEY`；硬化镜像；`SANDBOX__ENABLED` 由 compose 注入。
- **证书警告**：默认自签，测试可继续；生产按 [standard.md](standard.md) §5 替换。
- 更多： [deploy/README.md](README.md) 健康检查、[standard.md](standard.md) 排障、[faq.md](../reference/faq.md)。

## 8. 下一步

- 生产：[standard.md](standard.md)；K8s：[K8s 手册](../kubernetes/README.md)；多包分发：[packages.md](packages.md)。
- 架构/配置：[architecture.md](../architecture/architecture.md)、[configuration.md](../architecture/configuration.md)、[TLS](../architecture/tls.md)。
- 本地开发：[getting-started.md](../development/getting-started.md)。
