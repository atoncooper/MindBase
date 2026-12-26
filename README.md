# MindBase

**把云盘文档、笔记与科研资料连接成可检索、可问答、可产出的个人知识库。**

MindBase 是一套可自托管的知识管理与 AI 研究工作台。上传文档后，系统可以解析、切块并建立向量索引；聊天助手按需检索资料、给出带来源的回答，并协助完成笔记、科研、出题和文档生成。

[快速部署](#快速开始) · [功能](#主要功能) · [架构](#系统架构) · [开发与测试](#开发与测试) · [文档](#文档导航)

## 主要功能

| 功能 | 说明 |
| --- | --- |
| AI 对话 | 通用问答，按需检索云盘、笔记、联网与科研工具；支持流式输出和来源展示 |
| 云盘知识库 | 文件上传、分享、回收站和工作区；文档解析、摘要、向量化与语义检索 |
| 笔记与画布 | Markdown 笔记、修订与分享；思维导图和白板 |
| 科研工作台 | 文献检索与核验、项目阶段管理、稿件导出及沙箱实验 |
| 学习与出题 | AI 自由出题、图片错题、批改、错题本与导出 |
| 文档与工具 | Word、Excel、PPT、PDF 等产物；技能包与 MCP 工具接入 |
| 平台管理 | 管理台审核、账户、支付与配额管理；沙箱租约、审计和产物管理 |

用户端支持邮箱密码、邮箱验证码和 Google OAuth。桌面端位于独立仓库 [mind-base-desktop](https://github.com/atoncooper/mind-base-desktop)。

## 快速开始

以下步骤面向**可信主机上的首次单机安装**。建议准备 8 核、16 GB 内存和 100 GB 可用磁盘，并安装 Git、Bash、Python 3、Docker 与支持 `include` 的 Compose 插件。Windows 可使用 WSL2；完整前置条件见[单机快速部署](docs/deploy/quick-start.md)。

```bash
git clone https://github.com/atoncooper/MindBase.git
cd MindBase
bash scripts/init-env.sh
```

初始化脚本生成 `.env`、服务凭据和加密主密钥，并在私人终端显示管理台初始密码。**已有实例不要重新生成或覆盖原有凭据**；先备份 `.env` 和 `secrets/`，再按[升级文档](docs/deploy/standard.md)操作。

用户端没有预置账号。启动前，在 `.env` 中配置邮箱服务或 Google OAuth；然后检查配置并构建主栈：

```bash
docker compose config -q
docker compose up -d --build
docker compose ps -a
```

| 入口 | 地址 | 登录方式 |
| --- | --- | --- |
| 用户端 | [https://localhost](https://localhost) | 使用已配置的邮箱或 Google 账号注册、登录；开发证书需先信任 |
| 管理后台 | [http://127.0.0.1:3001](http://127.0.0.1:3001) | 初始用户名 `admin`，密码为初始化时设置的 `APPADMIN__SEED__PASSWORD`；首次登录需修改 |

> 已修改过管理员密码时，以修改后的密码为准；更改 `.env` 中的初始密码不会重置已有账户。

要使用模型能力，还需按[快速部署指南](docs/deploy/quick-start.md)配置 AI 网关、供应商和模型路由。之后上传一份文档，等待处理完成，在聊天中提问并核对引用；[功能验收](docs/deploy/verification.md)列出了完整检查步骤。

单机沙箱会使用宿主机 Docker socket，应部署在可信环境；生产上线请先阅读[生产部署](docs/deploy/standard.md)及[备份与恢复](docs/deploy/recovery.md)。Kubernetes 和多机部署入口见[部署选型](docs/deploy/README.md)。

## 系统架构

```text
用户端 → OpenResty → APISIX → 业务服务
                              ├─ app-user       认证与用户设置
                              ├─ app-cloud      云盘与文档处理
                              ├─ app-content    笔记、测验、画布
                              ├─ app-ts         对话、Agent、RAG、科研与出题
                              └─ app-pay        交易与会员

管理后台 → app-admin API       管理账户、审核、支付运营与沙箱
app-ts → app-content-mcp      笔记、测验与画布工具
app-ts → app-sandbox → OpenSandbox   代码执行
```

云盘文档由 `app-cloud` 管理处理流程，`app-ts` 完成切块、向量化和检索，向量存入 PostgreSQL + pgvector 的 `cloud_drive_chunks`。笔记正文不会自动加入云盘向量索引。用户端 API 通过 OpenResty 与 APISIX；管理后台使用独立的界面、API 和会话。模型请求主要通过 AI 网关，Coding Plan 等例外以[配置文档](docs/architecture/configuration.md)为准。

数据分别由 MySQL、MongoDB、Redis、PostgreSQL 和 MinIO 保存；跨服务访问遵循各域数据归属。服务清单、端口和调用边界见[系统架构](docs/architecture/architecture.md)。

## 项目结构

| 目录 | 主要内容 |
| --- | --- |
| `frontendv2/` | 用户端：Next.js、React |
| `frontend-admin/` | 管理后台：Vite、React、Ant Design |
| `app-ts/` | AI 域：对话、Agent、RAG、科研、出题和技能 |
| `app-go/` | 用户、云盘、内容、MCP、管理和沙箱控制服务 |
| `app-pay/` | Java / Spring Boot 交易与会员服务 |
| `apisix/`、`openresty/` | 业务网关与统一入口 |
| `compose/`、`docker-compose.yml` | 单机服务编排 |
| `db/`、`deploy/`、`scripts/` | 数据库初始化、部署资产与运维脚本 |
| `docs/` | 部署、架构、开发和参考文档 |

目录职责与依赖方向详见[项目结构](docs/development/project-structure.md)。

## 开发与测试

按需要准备 Node.js ≥ 22.17、Go、Java 21 和 Docker；Go 版本以各服务 `go.mod` 为准。各模块是独立项目，请在对应目录执行命令：

```bash
# AI 服务
cd app-ts && npm ci && npm run typecheck && npm test

# Go 服务示例；每个 app-go/* 都是独立模块
cd app-go/app-cloud && go test ./...
cd app-go/app-sandbox && go test ./...

# 管理后台
cd frontend-admin && pnpm install --frozen-lockfile && pnpm build

# 用户端
cd frontendv2 && npm ci && npm run lint && npm run build
```

每组 `cd` 命令都从仓库根目录开始。app-ts 的 RAG / Agent 评测与常规 CI 的范围见[测试说明](app-ts/test/README.md)；具体开发环境和服务启动方式见[本地开发指南](docs/development/getting-started.md)。

参与开发时，请先确认数据归属、调用方向和目标模块的规范。分支使用 `feat/功能名`、`fix/问题名`、`docs/主题` 等名称；提交信息使用 `[模块] type: 说明`。不要提交 `.env`、`secrets/`、证书、数据目录、日志或构建产物。

## 文档导航

| 需求 | 文档 |
| --- | --- |
| 从哪里开始 | [文档首页](docs/README.md) |
| 单机安装与功能验收 | [快速部署](docs/deploy/quick-start.md) · [功能验收](docs/deploy/verification.md) |
| 上线、升级与恢复 | [生产部署](docs/deploy/standard.md) · [备份与恢复](docs/deploy/recovery.md) |
| 集群、两机或离线交付 | [Kubernetes](docs/kubernetes/README.md) · [部署选型](docs/deploy/README.md) · [交付清单](docs/deploy/packages.md) |
| 服务与接口 | [系统架构](docs/architecture/architecture.md) · [配置与密钥](docs/architecture/configuration.md) · [API 参考](docs/reference/api.md) |
| 开发与排障 | [开发指南](docs/development/README.md) · [常见问题](docs/reference/faq.md) · [版本记录](CHANGELOG.md) |

## 许可证

[MIT](LICENSE)
