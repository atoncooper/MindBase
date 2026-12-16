# MindBase

> 把笔记、云盘文档与科研素材变成可检索、可问答、可产出的个人知识库。

MindBase 是一套**自托管的个人知识库与 AI 研究工作台**。它把云盘文档、Markdown 笔记、题目、思维导图、文献与科研资料集中起来，完成三件事：

1. **把资料变成可检索的知识**：上传文档 → 解析/OCR → 切块 → 向量化 → 写入 PostgreSQL + pgvector；
2. **把知识用于产出**：带来源的 AI 对话、科研工作台、笔记、出题/批改、思维导图/白板、Office 文档与可视化产物；
3. **把数据和产出管起来**：云盘与分享、审核、会员/配额、沙箱、管理后台。

整套系统可以完全跑在自己的机器或集群里：数据在自己的数据库里，模型请求经自己部署的 AI 网关出网，普通用户不需要配置任何模型 API Key。

**适合谁**：需要管理私有文档与文献的研究者、希望把资料变成可问答知识库的个人与小团队。

> 当前边界（2026-12）：B 站域（扫码登录、收藏夹、视频 ASR、视频向量化、知识图谱等）已整体移除；系统聚焦**笔记、云盘、科研**。登录方式为**邮箱密码 / 邮箱验证码 / Google OAuth**。

**目录**：[能做什么](#能做什么) · [系统组成](#系统组成) · [部署（详细）](#部署) · [本地开发](#本地开发) · [文档](#文档) · [项目状态](#项目状态)

---

## 能做什么

| 能力 | 你得到什么 |
|---|---|
| **对话与多 Agent** | 主 agent 负责知识库问答；可按任务委托给笔记、代码、出题、思维导图子 agent；答案流式输出并带来源；支持按轮选模型（含 Coding Plan 套餐）、图表/2D/3D 数学图/对比图/mermaid 等富内容产物 |
| **科研工作台** | 项目六阶段推进、Crossref/OpenAlex/arXiv 文献检索与 DOI 核验、BibTeX/Word/Markdown/LaTeX 稿件导出、分析脚本在沙箱真实执行 |
| **云盘与文档知识库** | 分片直传（单文件最大 5GB）、配额、回收站、提取码分享；文档解析/OCR、摘要、AI 标签、语义检索与“问这份文件” |
| **笔记 / 题目 / 思维导图** | Markdown 笔记与公开分享；AI 自由出题、错题图片、错题强化、大纲出题与批改、错题本/导出；思维导图与白板 |
| **技能与 MCP** | 技能包安装/卸载/技能商店；内容域 MCP 提供 12 个工具；支持用户 MCP 与外部 MCP 接入 |
| **代码执行与智能沙箱** | `run_code` 在隔离沙箱中执行；租约复用、档位配额、内存准入、审计、产物；管理台可搜索/安装/回滚 Python 依赖并查看热度 |
| **文档与产物** | 对话可生成并回存 Word/Excel/PPT/PDF 等文件（Office 导出/可视化复核），支持图片、图表与文件卡片 |
| **会员、支付与管理台** | 免费/VIP/SVIP 档位驱动配额与排队；支付宝/测试渠道；管理台做分享审核、受控预览、支付运营、沙箱运维、账户与审计 |
| **桌面端** | 独立仓库 [mind-base-desktop](https://github.com/atoncooper/mind-base-desktop)：Tauri 2 本地应用，数据只在本机，与 Web 后端无运行时依赖 |

各功能的实现与入口以代码和各服务 README 为准：`app-ts/README.md`、`app-go/*/README.md`、`app-pay/README.md`、`frontendv2/`。

---

## 系统组成

一条请求的主干：**浏览器 → OpenResty（TLS/入口）→ APISIX（鉴权/路由/限流）→ 各业务服务**；AI 请求由 `app-ts` 经 **Higress AI 网关**出网；数据分别落在 MySQL、MongoDB、Redis、PostgreSQL(pgvector) 和 MinIO。

```text
浏览器 / 桌面端
   │
   ▼
OpenResty 80/443（TLS、静态页、缓存、媒体代理）
   │
   ▼
APISIX 9080/9443（forward-auth、key-auth、路由、限流）
   │
   ├─ app-ts  :8000   AI 域：对话/agent/云盘 RAG/学术/出题/技能 ──► Higress AI 网关 ──► 模型供应商
   ├─ app-user :8006  登录/会话/偏好
   ├─ app-cloud :8007 云盘、分享、回收站、解析与向量化状态机
   ├─ app-content :8004 笔记/题目/思维导图存储（HTTPS）
   ├─ app-content-mcp :8019 内容域 MCP（12 工具）
   ├─ app-pay :8002   交易/会员（HTTPS）
   ├─ app-admin :8016 管理后台 API（UI 在 :3001）
   └─ app-sandbox :8017 沙箱控制层 ──► OpenSandbox 运行时
   │
   ▼
MySQL / MongoDB / Redis / PostgreSQL+pgvector / MinIO
```

| 组件 | 默认端口 | 作用 |
|---|---|---|
| `frontendv2` | 3000 | 用户端 Next.js 16 应用 |
| `openresty` | 80 / 443 | 统一入口：TLS、页面/媒体、APISIX 转发 |
| `apisix` | 9080 / 9443（仅容器网络） | 登录校验、服务间 key、路由与限流 |
| `app-ts` | 8000 | AI 域：对话/agent、云盘 RAG、出题、学术科研、技能 |
| `app-user` | 8006 | 认证（APISIX forward-auth 后端）、会话、用户设置 |
| `app-cloud` | 8007 | 云盘权威：上传/配额/分享/回收站/解析/工作区 |
| `app-content` | 8004 | 笔记、题目、思维导图/白板三域存储（HTTPS） |
| `app-content-mcp` | 8019 | 内容域 MCP Server，供 agent 调用 |
| `app-pay` | 8002 | 交易与会员（Java Spring Boot，HTTPS） |
| `app-admin` + `app-admin-api` | 3001 / 8016 | 统一管理后台（UI + API） |
| `app-sandbox` | 8017 | 沙箱控制层：租约、配额、审计、产物 |
| `opensandbox-server` | 8080（容器内） | 创建/执行/删除沙箱（Docker 或 K8s 运行时） |
| `higress` | 18080 / 18443 / 18081 | AI 网关：统一模型出口与控制台（`--profile ai`） |
| 数据层 | 回环端口 | MySQL、app-pay MySQL、MongoDB、Redis、PostgreSQL(pgvector)、MinIO |

- **数据归属**：每个域只有一个写者。MySQL 存业务元数据；MongoDB 存会话/笔记正文/科研数据；PostgreSQL 的 `mind_base_ts.cloud_drive_chunks` 是唯一向量表；Redis 做缓存/限流/队列；MinIO 存文件、技能包、沙箱产物。
- **AI 出网**：供应商密钥只存在 Higress；`app-ts` 只拿 `AI_GATEWAY__API_KEY`。详见 [docs/architecture/architecture.md](docs/architecture/architecture.md) 与 [docs/architecture/configuration.md](docs/architecture/configuration.md)。
- **技术栈**：Next.js 16 + React 19 + Tailwind（用户端）、Vite + React + antd（管理台）、Node 22 + Fastify 5（AI 域）、Go 1.25 + Gin（领域服务）、Java 21 + Spring Boot 3.5（交易）、PostgreSQL 17 + pgvector、MySQL 8.4、MongoDB 7、Redis 7、MinIO。

### 代码在哪

| 目录 | 内容 |
|---|---|
| `app-ts/` | AI 域（Node/TS）：对话、agent、云盘 RAG、学术科研、出题、技能、Office 产物 |
| `app-go/` | Go 领域服务：`app-user`、`app-cloud`、`app-content`、`app-content-mcp`、`app-admin`、`app-sandbox` |
| `app-pay/` | 交易/会员服务（Java/Spring Boot） |
| `frontendv2/` | 用户端前端（Next.js） |
| `frontend-admin/` | 管理台前端（Vite + React） |
| `compose/`、`docker-compose.yml` | 单机编排（数据、应用、网关、证书、沙箱、调试工具） |
| `apisix/`、`openresty/` | 业务网关与入口配置 |
| `deploy/` | 部署资产：`docker/`（两机分离）、`k8s/`（K8s 清单与沙箱）、`sandbox/`（硬化运行镜像）、`config/` |
| `scripts/` | 证书、初始化 `.env`、向量重建、孤儿清理等脚本 |
| `db/`、`deploy/config/` | MySQL 初始化/迁移 SQL 与数据层配置 |
| `docs/` | 文档中心（部署、开发、架构、参考四类） |
| `api/` | 历史 OpenAPI 规格存档（Python 时代产物；`api/README.md` 未同步清理，当前 API 以 `docs/reference/api.md` 与各服务路由为准） |

---

## 部署

部署分两条路：**单机 Docker Compose**（推荐，最快跑通）和 **Kubernetes**（多副本/隔离/多租户沙箱）。下面先讲单机，K8s 在最后给出入口。

> **最短路径**：`bash scripts/init-env.sh` → `docker compose up -d` → `docker compose --profile ai up -d` → 打开 `http://127.0.0.1:18081` 配 AI 网关 → 打开 `http://127.0.0.1:3001` 登录管理台。每一步的细节和排错见下文。

### 先理解 5 件事

| 概念 | 通俗解释 |
|---|---|
| **Docker Compose** | 一个命令把数据库、后端、前端、网关全部拉起来；所有服务跑在同一台机器上。 |
| **`.env` 与主密钥** | 密码、API Key、连接串都放在 `.env`；主密钥 `secrets/api_key_encryption_key` 用来加密用户凭证/分享提取码，**部署后不要更换**。 |
| **profile** | Compose 的“分组开关”。默认启动主栈；AI 网关、Office 渲染（Gotenberg）、调试工具、支付测试各自是可选分组。 |
| **Higress** | AI 网关：模型供应商的 Key 只放在这里，业务服务拿一个本地 key 调它。这样用户不用各自配 Key，也方便换模型。 |
| **账号** | 管理台有初始管理员 `admin`；**用户端没有内置账号**，必须先用邮箱或 Google 注册。 |

### 0. 准备环境

- 一台 Linux / macOS 或 Windows（Docker Desktop）机器；**4 核 8 GB 内存、40 GB 磁盘**起步，推荐 8 核 16 GB、100 GB 以上；沙箱会额外占用 CPU/内存。
- 已安装 Docker 24+ 与 Compose v2；`docker --version`、`docker compose version` 能正常输出。
- 80/443 端口空闲；能访问 GitHub、Docker 镜像源与模型供应商。
- 需要 Git；脚本 `scripts/init-env.sh` 需要 Python 3（Windows 可用 WSL / Git Bash）。
- 可选：Linux 服务器建议配置 Docker 镜像加速与独立数据盘；远程访问用 SSH 隧道，不要直接暴露数据库端口。

### 1. 获取代码并生成密钥

```bash
git clone https://github.com/atoncooper/MindBase.git
cd MindBase
bash scripts/init-env.sh
docker compose config -q && echo 'compose 配置正常'
```

`init-env.sh` 会做三件事：

1. 复制 `.env.example` 为 `.env`，生成随机的网关（含独立的 `APISIX_MCP_KEY`/`APISIX_SANDBOX_KEY`/`CONTENT_MCP_SERVICE_KEY`）/数据库/沙箱/管理台密钥和连接串；
2. 创建 `secrets/api_key_encryption_key` 主密钥（已存在则保留，不会覆盖）；
3. 在终端打印 **管理台初始密码** 和 **AI 网关消费者 key**，请记下来，下一步和首次登录会用到。

已有 `.env` 时脚本会拒绝覆盖；确需重建用 `bash scripts/init-env.sh --force`（主密钥仍保留）。没有 Python 可以手工 `cp .env.example .env` 后按注释填写必填项，并执行 `mkdir -p secrets && openssl rand -base64 32 > secrets/api_key_encryption_key && chmod 600 secrets/api_key_encryption_key`。

**还需要手工补的第三方配置**（不补也能启动，但对应功能不可用）：

| 配置 | 用途 | 怎么填 |
|---|---|---|
| `EMAIL__API_KEY` | 邮箱注册/登录/验证码 | Resend 控制台创建 API Key；发件人默认 `onboarding@resend.dev` 仅测试，生产设 `EMAIL__FROM_EMAIL`（compose 已映射，留空回落 `app-go/app-user/default.yaml`）；同时设 `EMAIL__FRONTEND_URL=https://<域名>`（密码重置邮件链接基址，留空默认 `http://localhost:3000`），改完重建 `app-user` |
| `GOOGLE__CLIENT_ID` / `GOOGLE__CLIENT_SECRET` | Google 登录（可选） | 在 Google Cloud Console 创建 OAuth Client；启用/回调可设 `GOOGLE__ENABLED=true`、`GOOGLE__REDIRECT_URI=https://<域名>/oauth/google/callback`（compose 已映射；留空回落 `app-go/app-user/default.yaml` 的 `auth.google.enabled`/`redirect_uri`），`.env` 填 Client ID/Secret；改完重建 `app-user` |
| `ALIPAY_*` | 支付宝支付（可选） | 按 [app-pay/README.md](app-pay/README.md) 在 `.env` 填 `ALIPAY_APP_ID`/应用与平台密钥；渠道开关、网关与回调地址在 `app-pay/src/main/resources/application-docker.yaml` 配置（缺密钥时渠道不可用）；`PAY_OPS_KEY` 已由 `init-env.sh` 生成；只用测试渠道可先不配 |
| `LANGSMITH_API_KEY` | LLM 链路追踪（可选） | 留空即可 |
| 外部 AI 网关地址（可选） | 默认走本机 Higress（`http://higress:8080/v1`） | 外部网关时改 `app-ts/config/default.yaml` 的 `aiGateway.baseUrl` 与 `app-go/app-cloud/default.yaml` 的 `embedding.base_url`（或 compose override 加 `AI_GATEWAY__BASE_URL`），再重建 `app-ts`/`app-cloud` |

> `.env`、`secrets/`、`app-pay/certs/`、`data/` 都不要提交到 Git，也不要发到群里。主密钥和数据库密码请离线备份。

### 2. 启动主栈与 AI 网关

```bash
docker compose up -d                 # 默认主栈：数据库、业务服务、入口、支付、沙箱、管理台
docker compose --profile ai up -d    # 追加 Higress AI 网关（AI 功能必须）
docker compose ps                    # 等所有服务变成 healthy / running
```

- 首次启动会构建第一方镜像并拉取第三方镜像，**通常 10–20 分钟**，取决于网络；耐心等待 `docker compose ps` 全绿。
- 默认启动已包含：前端、OpenResty、APISIX、app-ts、app-user、app-cloud、app-content、app-content-mcp、app-pay、app-admin、app-sandbox、OpenSandbox、全部数据库与证书初始化。
- 默认**不包含**：Higress（`ai`）、Office 渲染（`office`，Gotenberg）、调试工具（`tools`）、支付测试实例（`pay-test`）。
- `--profile` 是“选择要启动哪些分组”，不是叠加：先起主栈，再追加 `ai`；单独执行 `--profile ai up -d` 只起 Higress 及其无 profile 基础依赖（mysql/mongo/redis/cert-gen），不含业务应用。
- `--profile office up -d`（或 `--profile office up -d gotenberg`）启用 Gotenberg：Office 导出/渲染需要；`office` 不在默认栈和 `full` 中，需单独启用。
- `--profile full` = 主栈 + AI + 调试工具 + 支付测试实例（仍不含 `office`），**只用于演示，生产不要用**。
- 数据库、Redis、MinIO、Higress 控制台等端口默认只监听 `127.0.0.1`；远程访问请用 SSH 隧道。

### 3. 配置 AI 网关（Higress）

服务已经能启动，但还不会调用模型；需要在 Higress 里配置供应商、路由和消费者。

1. 打开控制台 `http://127.0.0.1:18081`（远程服务器用 `ssh -L 18081:127.0.0.1:18081 <user>@<host>` 转发），首次进入初始化控制台管理员。
2. 添加**供应商（Provider）**并填真实 Key：
   - 对话模型：一个能提供默认模型 `z-ai/glm-5.3-flash` 的 OpenAI 兼容供应商（例如 OpenRouter）；
   - 向量/重排：DashScope（阿里云百炼），默认 embedding 是 `text-embedding-v4`、rerank 是 `gte-rerank-v2`；OCR/摘要等也复用同一网关。
3. 配置**模型路由**：覆盖 `/v1`（聊天/embedding）和 `/api/v1`（原生透传：rerank 等），模型名保持原样透传。
4. 创建消费者 `mindbase-backend`，认证方式选 **Key-Auth**，key 填 `init-env.sh` 打印的 `AI_GATEWAY__API_KEY`（两处必须完全一致）。
5. 保存后立即生效，配置持久化在 `./data/higress`，重建容器不会丢。

完成后可以继续下一步；如果 AI 对话报错，先看 [常见问题](#6-常见问题) 的 AI 排查。

> **使用外部网关**：如果已有独立 Higress/AI 网关，可以不用启动本机 `--profile ai`；把 `app-ts/config/default.yaml` 的 `aiGateway.baseUrl` 和 `app-go/app-cloud/default.yaml` 的 `embedding.base_url` 改成外部地址（或 compose override 加同名环境变量），再重建 `app-ts`、`app-cloud`。外部网关同样要配好路由和消费者 key。
> 说明：Compose 不再把 `.env` 全量注入容器；`.env` 只放密钥/连接串，其他配置改对应 YAML 或 compose override。
> **不要随意更换 embedding 模型**：不同模型的向量空间不兼容，换模型后需要清空并重建 `cloud_drive_chunks`（脚本：`scripts/reindex-cloud-vectors.sh`）。

### 4. 首次登录

| 入口 | 地址 | 账号 |
|---|---|---|
| 管理后台 | `http://127.0.0.1:3001` | 用户名 `admin`，密码是 `init-env.sh` 打印的 `APPADMIN__SEED__PASSWORD`（必须显式随机设置；缺失/为空时启动自检失败，无默认弱口令）；首次登录会强制改密 |
| 用户端 | `https://localhost`（自签证书首次需信任）或 `http://localhost` | **无内置账号**；先配好邮箱或 Google 登录（见下），再注册/登录 |

- 邮箱注册：在 `.env` 补 `EMAIL__API_KEY`（Resend），执行 `docker compose up -d app-user`。正式使用请设 `EMAIL__FROM_EMAIL` 为已验证域名，并设 `EMAIL__FRONTEND_URL=https://<域名>`（密码重置邮件链接的前端基址；两者留空分别回落 YAML 默认发件人/`http://localhost:3000`）。
- Google 登录：在 `app-go/app-user/default.yaml` 把 `auth.google.enabled` 设为 `true`、`auth.google.redirect_uri` 设为 `https://<域名>/oauth/google/callback`（或用 env 覆盖：`GOOGLE__ENABLED=true`、`GOOGLE__REDIRECT_URI=https://<域名>/oauth/google/callback`）；在 `.env` 填 `GOOGLE__CLIENT_ID`、`GOOGLE__CLIENT_SECRET`；重建 `app-user`。
- 登录后建议先：会员中心看档位（默认 free）→ 云盘上传一份文档等向量化完成 → 对话里问它并检查引用。
- 支付：默认已启动 `app-pay` 与独立 MySQL；真实支付宝需在 `.env` 填 `ALIPAY_*` 凭证（渠道默认在 `application-docker.yaml` 开启，生产/沙箱网关也在该文件切换；缺密钥时不可用）；测试支付用 `docker compose --profile pay-test up -d`（独立库/端口/强制 MOCK，仅测试）。不配置支付不影响其他功能。
- 沙箱：默认已启动，但首次使用前建议先构建硬化运行镜像：`bash deploy/sandbox/build.sh`（或在 `.env`/compose 指定已推送镜像）。单机沙箱会挂载 Docker socket，**只适合可信环境**；多租户请用 K8s。

### 5. 验证部署

先用浏览器确认：管理台能登录并改密；用户端能注册/登录；上传文档后状态变为向量化完成；对话能返回并带来源；管理台沙箱页能打开。

命令行健康检查（默认应用端口为 HTTPS，所以 `curl` 带 `-sk`；`app-sandbox` 为 HTTP）：

```bash
curl -sk https://127.0.0.1:8000/health   # app-ts；vector.available=true 表示向量库可用
curl -sk https://127.0.0.1:8006/health   # app-user
curl -sk https://127.0.0.1:8007/health   # app-cloud
curl -sk https://127.0.0.1:8004/health   # app-content
curl -sk https://127.0.0.1:8002/health   # app-pay
curl -sk https://127.0.0.1:8016/health   # app-admin-api
curl -fsS http://127.0.0.1:8017/health   # app-sandbox
```

入口 `http://localhost/health` 确实存在（OpenResty → APISIX → app-ts），但只覆盖 app-ts 且经 `api_cache` 缓存 5s，仅适合粗粒度存活探活；深度检查以页面、容器 healthcheck 和上面的回环端口为准。

### 6. 常见问题

| 现象 | 先检查什么 |
|---|---|
| 第一次启动很久 / 页面打不开 | 首次构建+初始化本来慢；`docker compose ps` 看是否还在 build/starting；`docker compose logs -f openresty frontend` |
| `compose` 报 `set_..._in_.env` | `.env` 里对应的必填项为空；重新跑 `bash scripts/init-env.sh`（已存在会拒绝，可手工补）或按 `.env.example` 填 |
| 80/443 被占用 | 停掉占用程序，或改 compose 中 `openresty` 的端口映射 |
| AI 对话报错 | ① 是否执行过 `docker compose --profile ai up -d`；② `higress` 是否 healthy；③ 供应商 Key/默认模型路由是否配好；④ `.env` 的 `AI_GATEWAY__API_KEY` 与消费者 key 是否一致；⑤ 改过 `.env` 后是否执行 `docker compose up -d app-ts app-cloud app-user`；⑥ 是否换过 embedding 模型 |
| 管理台打不开/登录失败 | 看 `docker compose logs -f app-admin-api`；确认使用的是 `init-env.sh` 打印的初始密码（`APPADMIN__SEED__PASSWORD`）；管理台只在回环 3001 |
| 用户端无法注册/收不到验证码 | 是否配了 `EMAIL__API_KEY` 或 Google 凭证；是否在 `app-go/app-user/default.yaml` 启用 Google/配置发件人；改配置或 `.env` 后是否重建 `app-user` |
| 沙箱 `run_code` 不可用 | 沙箱三件套是否 healthy（`app-sandbox`/`sandbox-tls`/`opensandbox-server`）；`OPENSANDBOX_API_KEY` 是否非空；是否构建过硬化镜像；`docker compose logs app-sandbox` |
| 某个服务 unhealthy/Exited | `docker compose ps` 找服务名 → `docker compose logs -f <服务名>`；常见是缺少 `secrets/api_key_encryption_key`、`APISIX_CONSUMER_KEY` 为空、`.env` 未填 |
| 磁盘越来越满 | `docker system df -v`；旧镜像/日志/数据卷占用；不要执行 `docker compose down -v`（会删数据） |

### 7. 日常启停与升级

```bash
docker compose logs -f app-ts                 # 看日志（替换服务名）
docker compose down                           # 停止，保留数据卷
docker compose up -d --build                  # 更新后重新构建并启动主栈
docker compose --profile ai up -d             # 确保 AI 网关也在运行
# docker compose down -v                      # ⚠️ 删除所有数据卷，生产严禁
```

- 只改代码后重起单个服务：`docker compose build app-ts && docker compose up -d --no-build app-ts`。
- 升级前先备份数据库与 `.env`/`secrets/`/`data/higress`；升级步骤和回滚见 [docs/deploy/standard.md](docs/deploy/standard.md)。

### 8. 生产上线要补的 5 件事

| 事项 | 说明 |
|---|---|
| **HTTPS** | 用正式证书替换 `secrets/certs/openresty/`，在 `.env`/宿主 env 设 `MB_CERT_KEEP=1` 并重建 cert-gen（防止每次 up 被开发证书签发覆盖），配置 80→443，不要长期使用自签证书；见 [TLS 文档](docs/architecture/tls.md) 与 [standard.md](docs/deploy/standard.md) |
| **密钥** | 所有默认/示例密码换成随机值；主密钥、数据库密码、AI 网关 key、`APPADMIN__SEED__PASSWORD` 离线备份；不要让 `.env` 进 Git |
| **网络** | 公网只开 80/443 和受限 SSH；管理台 3001、Higress 控制台 18081、数据库端口只走 VPN/SSH 隧道；生产禁用 `tools`/`pay-test`/`full` |
| **备份与恢复** | 定期备份 MySQL、MongoDB、PostgreSQL、MinIO、`.env`、`secrets/`、`data/higress`；至少做一次恢复演练；见 [standard.md](docs/deploy/standard.md) 的备份章节 |
| **监控与变更** | 监控服务健康/磁盘/备份；升级前备份、记录镜像版本、准备回滚；详细红线见 [standard.md](docs/deploy/standard.md) |

生产规范、验收清单和排障表见 **[docs/deploy/standard.md](docs/deploy/standard.md)**。需要把系统作为源码/镜像/K8s/两机包交付给别人时，见 **[docs/deploy/packages.md](docs/deploy/packages.md)**。

### 9. Kubernetes 部署

当需要**多副本、网络隔离、多租户沙箱**或已有 K8s 集群时使用。完整步骤见 **[docs/kubernetes/README.md](docs/kubernetes/README.md)**（按组件部署：[components/](docs/kubernetes/components/README.md)），这里是整体流程：

1. 准备集群（建议 K8s ≥1.28、默认 StorageClass；裸机入口装 MetalLB，指标装 metrics-server），准备镜像仓库/离线镜像。
2. 准备 `.env`、主密钥、证书（可复用 `cert-gen` 生成开发证书、`cert-truststore` 生成 app-pay truststore；生产替换正式证书）。
3. 创建 namespace，再创建 Secret（`mindbase-env`、主密钥、TLS 等）与 ConfigMap（初始化 SQL、APISIX/OpenResty、数据层配置）。
4. `kubectl apply -k deploy/k8s` 部署主栈；需要代码执行时先按 `deploy/k8s/40-sandbox/install.sh` 安装 OpenSandbox，否则注释掉 `app-sandbox` 并把 `app-ts` 的 `SANDBOX__ENABLED` 改为 `false`。
5. 配入口域名/TLS、Higress 网关（集群内启用或外部网关），按 [部署与验收](docs/kubernetes/03-deploy-and-verify.md) 初始化并验收。

K8s 注意事项：base 清单默认不部署 Higress（使用外部网关时在 `mindbase-env`/`.env.k8s` 设置 `AI_GATEWAY__BASE_URL`，app-ts/app-cloud 均已可选映射，或改 `mindbase-defaults` 后重启两者）；管理台 UI 不在清单内（只有 `app-admin` API，可用本地 `frontend-admin` 或自行部署）；备份、监控、NetworkPolicy 需自行补齐；沙箱、数据层和节点分工看手册。

### 10. 部署相关文件

| 文件 | 用途 |
|---|---|
| `scripts/init-env.sh` | 首次生成 `.env` 与主密钥（`--force` 可重建 `.env`，不覆盖主密钥） |
| `.env.example` | 所有密钥/连接串清单与说明；`.env` 由它生成，**不要提交 `.env`** |
| `docker-compose.yml` + `compose/*.yml` | 单机编排（数据、应用、网关、证书、沙箱、调试工具） |
| `deploy/sandbox/build.sh` | 构建硬化沙箱运行镜像 |
| `deploy/k8s/` | K8s 清单、`40-sandbox` 安装脚本、`metallb.yaml` |
| `docs/kubernetes/` | K8s 部署手册：总览、前置、Secret/ConfigMap、部署验收、运维、排障、19 个组件分册 |
| `deploy/docker/` | 两机分离/拆分部署方案 |
| `docs/deploy/` | 部署文档包：快速、规范、多包、总览（K8s 手册见 `docs/kubernetes/`） |

---

## 本地开发

需要 Docker、Node.js ≥ 22.17、Go 1.25+（改 Go 服务时）、Python 3（部分脚本）。常见做法是：**容器跑全栈，本地热重载 `app-ts` 和 `frontendv2`**。

```bash
# 1) 先按“部署”把容器跑起来（至少数据层和网关）
# 2) 终端 A：本地起 app-ts（读取 app-ts/.env，不读根 .env）
cd app-ts && cp .env.example .env && npm ci && npm run dev
# 3) 终端 B（回到仓库根）：起用户端
cd frontendv2 && npm ci && npm run dev
```

- 本地 `app-ts` 连接容器里的 PostgreSQL 时需覆盖 `POSTGRES__HOST=127.0.0.1`、`POSTGRES__PASSWORD` 和证书路径；`frontendv2` 开发代理需要把 APISIX 的 9080 映射到宿主（用 `docker-compose.override.yml`）。
- 各服务本地启动方式、override 示例和测试命令见 [docs/development/getting-started.md](docs/development/getting-started.md)；目录结构与依赖方向见 [docs/development/project-structure.md](docs/development/project-structure.md)。

测试入口：

```bash
cd app-ts && npm run typecheck && npm test        # AI 域
cd app-go/app-user && go test ./...               # Go 服务（按目录替换）
cd frontend-admin && pnpm build                   # 管理台类型检查+构建
cd frontendv2 && npm run lint && npm run build    # 用户端
```

提交前请只提交与本次改动相关的文件；**不要提交** `.env`、`secrets/`、证书、日志、`data/`、构建产物以及任何本地生成的报告。提交信息格式：`[模块] type: 说明`。新增 API 端点必须显式配置 APISIX 路由（没有兜底路由）。

---

## 文档

| 想了解 | 看这里 |
|---|---|
| 文档总目录/按角色阅读路线 | [docs/README.md](docs/README.md) |
| 部署文档包总览 | [docs/deploy/README.md](docs/deploy/README.md) |
| 用 Docker 快速跑起来 | [docs/deploy/quick-start.md](docs/deploy/quick-start.md) |
| 生产部署与运维 | [docs/deploy/standard.md](docs/deploy/standard.md) |
| Kubernetes 部署 | [docs/kubernetes/README.md](docs/kubernetes/README.md)（[组件分册](docs/kubernetes/components/README.md)） |
| 多包分发（源码/镜像/两机/K8s） | [docs/deploy/packages.md](docs/deploy/packages.md) |
| 本地开发 | [docs/development/getting-started.md](docs/development/getting-started.md) |
| 架构、端口、路由、数据归属 | [docs/architecture/architecture.md](docs/architecture/architecture.md) |
| 配置与密钥 | [docs/architecture/configuration.md](docs/architecture/configuration.md) |
| API 概览（当前 API 参考；`api/` 为历史 OpenAPI 规格存档，`api/README.md` 未同步清理） | [docs/reference/api.md](docs/reference/api.md) |
| 各服务简介与部署 | [app-ts/README.md](app-ts/README.md)、[app-go/](app-go/)、[app-pay/README.md](app-pay/README.md) |
| 常见问题 | [docs/reference/faq.md](docs/reference/faq.md) |
| 变更记录 | [CHANGELOG.md](CHANGELOG.md) |

---

## 项目状态

MindBase 处于活跃开发中。Python 后端已于 2026-10 退役，AI 域由 `app-ts` 承接；B 站域已于 2026-12 整体移除，系统聚焦笔记、云盘与科研（见 [CHANGELOG.md](CHANGELOG.md)）。

近期重点：科研工作台与学术 agent、智能沙箱（依赖治理/工作区/产物）、管理台（审核/支付/沙箱/账户）、检索与 RAG 质量、MongoDB 仓储向 MikroORM 迁移。

已知边界：沙箱的真实隔离强度取决于运行时（Docker 单机仅适合可信环境，多租户用 K8s + 策略）；MikroORM 迁移覆盖部分仓储；浏览器端到端回归尚未全覆盖；K8s 清单不内置备份/监控/NetworkPolicy，需要按生产要求补齐。

---

## 参与开发

- 先读 [docs/development/project-structure.md](docs/development/project-structure.md) 与相关服务文档；各目录的 `README.md` 只讲简介与部署，架构/接口细节在 `docs/`。
- 改动前确认数据归属与调用方向：每个域只有一个写者，跨域读走服务接口；不要直接读写其他服务的表。
- 新增配置：非敏感项写服务 YAML；只有密钥/连接串进 `.env`；Compose 只显式注入所需密钥，不再把 `.env` 全量塞进容器。
- 测试：`app-ts` 跑 `npm run typecheck && npm test`；Go 服务跑 `go test ./...`；管理台跑 `pnpm build`；CI 按目录分服务执行。
- 不要提交 `.env`、`secrets/`、证书、`data/`、日志、构建产物、评测/测试报告或其他本地生成物。

---

## License

[MIT](LICENSE)
