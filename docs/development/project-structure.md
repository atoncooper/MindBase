# 项目结构

> 本文说明仓库怎么组织、代码放在哪里、依赖方向与测试矩阵。
> 项目介绍见根 [README](../../README.md)；系统运行形态（服务、端口、路由）见 [architecture.md](../architecture/architecture.md)。

---

## 一、顶层目录

| 目录 / 文件 | 作用 |
|-------------|------|
| `frontendv2/` | 用户端 Web（Next.js 16 App Router），用户可见的全部页面 |
| `frontend-admin/` | 统一管理后台 SPA（Vite + React 18 + antd），分享审核 / 用户 / 沙箱 / 支付运营 / 账户 / 审计 |
| `app-ts/` | AI 域服务（Node 22 + Fastify + tsx）：chat / agent / 云盘文档 RAG / quiz AI / skills / 学术 |
| `app-go/` | 各领域 Go 微服务：user（auth/settings）/ content（note/quiz/board 三域合一）/ content-mcp（内容域 MCP server，12 工具）/ cloud / admin / sandbox |
| `app-pay/` | 交易 / 会员服务（Java 21 + Spring Boot 3 + MyBatis-Plus，HTTPS-only） |
| `app-go/app-content-mcp/` | 内容域 MCP server（board / note / quiz 12 工具面），把 app-content 能力暴露给 agent；旧 `mcp/` 三服务已合并至此 |
| `apisix/` | APISIX 声明式配置（路由 / 上游 / forward-auth / key-auth / 限流） |
| `openresty/` | 统一入口（TLS、静态页、页面与接口分发、缓存） |
| `db/` | MySQL 初始化 schema（`system.sql`） |
| `deploy/` | 部署资产：`docker/`（两机分离）、`k8s/`（生产清单与沙箱）、`sandbox/`（硬化运行镜像）、`config/`（数据层配置）、`archive/`（历史方案，如 `archive/china`） |
| `scripts/` | 开发与运维脚本（证书、清理、初始化等） |
| `ops/` | Higress 自研 Wasm 插件与运维归档 |
| `skills/` | 内置技能包样例 |
| `api/` | 历史 OpenAPI 规格存档（Python 时代产物，已不代表当前服务；`api/README.md` 未同步清理；当前 API 以 [api.md](../reference/api.md) 与各服务路由为准） |
| `docs/` | 文档（索引 [docs/README.md](../README.md)） |
| `docker-compose.yml` | 生产编排入口（仅 `include` + 共享 volumes/network；**需要 Docker Compose ≥ 2.20**） |
| `compose/gateway.yml` | 入口与 AI 网关：openresty、apisix、higress(+higress-tls) |
| `compose/certs.yml` | 证书与信任初始化：cert-gen、cert-truststore |
| `compose/sandbox.yml` | 沙箱运行时：opensandbox-server |
| `compose/tools.yml` | 调试工具（profiles: tools）：redis-commander、mongo-express |

---

## 二、app-ts（AI 域）

```text
app-ts/
├── config/default.yaml        # 默认配置（唯一默认值来源；密钥才进 .env）
├── prompts/                   # LLM 文案唯一家，按域子目录（目录即命名空间）
│   ├── agents/                #   agent 系统提示词（main/note/code/quiz/board 等）
│   ├── chat/ office/          #   服务级提示词（chat 上下文/压缩、Office 写作与生成）
│   └── quiz/ render/          #   出题/批改、图表渲染提示词
├── test/                      # vitest 离线单测
└── src/
    ├── index.ts               # 薄启动器（bootstrap + fatal 日志）
    ├── bootstrap/container.ts # 组合根：全部 DI 装配
    ├── transport/             # 网络边界：http/（server.ts + routes/）、sse.ts、internal-client.ts（无 gRPC）
    ├── services/              # 业务编排（chat / quiz / 向量化 / admission / 子 agent 服务…）
    ├── agent/                 # 编排：orchestrator / react / lifecycle / manifest + 1 主 4 子 agent（main + note/code/quiz/board；另有 custom/dag/prompts 等辅助模块）
    ├── tools/                 # 工具层（按域分组，registry 注册）
    ├── rag/                   # chunk / embed / rerank / rrf / pgvector 适配（cloud_drive_chunks）
    ├── repository/            # 契约在根，实现按 memory/ mongo/ minio/ redis/ 归位（无 grpc/；MikroORM 连接在 infra/）
    ├── context/ llm/          # agent 上下文 / 网关模型工厂
    ├── transport/http/routes/ # 每域一个 controller 模块
    └── skills/ mcp/ utils/    # 技能子系统、MCP client、通用工具
````

**依赖方向**：`routes → services → harness → agent/tools → repository 契约`。具体实现只在 `bootstrap/container.ts` 选择；`transport` 不放业务语义。

---

## 三、app-go（各域权威服务）

每个服务自带 `README.md`，结构统一：

```text
app-go/app-<域>/
├── main.go                  # 入口：config → db → repo → service → router → 优雅关停
├── default.yaml             # 默认配置（通常 go:embed 进二进制）
├── Dockerfile
├── internal/
│   ├── config/ db/ logger/ metrics/
│   ├── model/ repo/ service/ router/
└── tests/                   # black-box 测试（不与源码同目录）
````

> `app-content` 为合并服务：`cmd/app-content/` + 根目录 `default.yaml` + `internal/{config,app,model,repo,service,router,infra}/{board,note,quiz}/`，详见 [app-content/README.md](../../app-go/app-content/README.md)。

| 服务 | 领域 | 端口 |
|------|------|------|
| app-user | 认证 / 注册登录 / 会话 / forward-auth + 用户偏好 / 头像 / MCP 设置 / Coding Plan（单监听 8006；B 站域已移除） | 8006 |
| app-cloud | 云盘 / workspaces / 配额 / 分享 | 8007 |
| app-content | 内容域：笔记 / 测验 / 板存储（三域合一，单进程） | 8004（HTTPS，单端口） |
| app-content-mcp | 内容域 MCP server（board 6 + note 4 + quiz 2 = 12 工具） | 8019 |
| app-admin | 统一管理后台 API：分享审核（含受控预览）+ 支付运营（订单/会员/SKU/退款复核/补偿开通）+ 沙箱代理 + 账户 + 审计 | 8016 |
| app-sandbox | 沙箱控制平面（租约 / 配额 / 审计 / 产物 / 准入） | 8017 |

---

## 四、前端

```text
frontendv2/
├── app/                    # Next.js App Router（chat / research / notes / mindmap /
│                           #   cloud-drive / quiz / skills / membership …）
├── components/             # 按功能域组织的 UI 组件
├── lib/api/                # 唯一 API 调用入口（按域分模块，组件禁止直接 fetch）
├── lib/chat-stream.ts      # SSE 流解析
├── lib/nav-config.ts       # 顶部导航配置（主栏 / 更多 / 账户）
└── app/globals.css         # Tailwind v4 主题 tokens

frontend-admin/             # 独立 SPA，不复用 frontendv2 代码
├── src/api/                # 唯一请求层（client.ts + 域模块）
├── src/pages/              # Login / Shares / Users / Sandbox / pay/* / Accounts / Audit
└── src/components/         # 布局 / 改密 / 格式化工具
````

**前端红线**：所有请求经 `lib/api/`（或管理台 `src/api/`）；不在组件内直接 `fetch`；不猜测 / 伪造 session id；不缓存替代后端数据源。

---

## 五、依赖方向与边界

| 层 / 组件 | 规则 |
|-----------|------|
| 前端 | 组件 → `lib/api/` → HTTP；不回传 / 不透传 cookie |
| app-ts | `transport/http/routes` → `services` → `harness` → `agent/tools` → `repository` 契约 |
| Go 服务 | `router → service → repo`；router 只做参数解析 + 鉴权 + 调用 |
| 管理台 | app-admin 只读用户 / 分享元数据 / 支付数据，写审核列 + SKU 目录 CRUD + 会员补偿开通（唯一资金写）+ 退款复核（经 app-pay internal）+ 账户管理；受控预览仅短时内联 URL/纯文本，无下载/导出（见 [app-admin/README.md](../../app-go/app-admin/README.md)） |
| 网关 | APISIX 无 catch_all：新增端点必须显式加路由（唯一标准模板 `apisix/apisix.yaml.template`；渲染脚本 `apisix/render-config.sh`，产物 gitignore） |
| 数据归属 | 每个域唯一写者；跨服务只读须在注释中标明（见 [architecture.md](../architecture/architecture.md)） |

---

## 六、新增代码落位

| 需求 | 位置 |
|------|------|
| app-ts 新增 HTTP 端点 | `src/transport/http/routes/<域>.ts` + `server.ts` 注册 + APISIX 路由 |
| 新增数据仓储 | `src/repository/<域>.ts` 契约 → `memory/` → `mongo/`（或 MikroORM）→ 组合根装配 |
| 新增 / 调整 agent | `src/agent/manifest.ts`（名称 + 描述唯一来源）+ `agent/<名>/agent.ts` |
| 新增 agent 工具 | `src/tools/<域>/` 工厂 + 组合根注册 |
| 新增 / 调整提示词 | `prompts/<域>/<名>.md`（命名空间 = 相对路径去 `.md`） |
| 新增前端页面 | `frontendv2/app/<route>/page.tsx` + `components/<域>/` + `lib/api/<域>.ts` + `nav-config.ts` |
| 新增 Go 服务 | 按 `app-go/app-<域>/` 骨架（config / db / repo / service / router / tests）+ compose + APISIX 上游 |
| 新增配置项 | 服务 `default.yaml` + 配置类型；仅密钥才进 `.env.example` 与 [configuration.md](../architecture/configuration.md) |

---

## 七、测试矩阵

| 范围 | 命令 | 说明 |
|------|------|------|
| app-ts | `npm run typecheck`、`npm test` | vitest 离线；Mongo 依赖用例无实例自动 skip，PostgreSQL 一律用注入 fake Pool |
| Go 服务 | `go test ./...` | 各 `app-go/app-*`（含 `app-content-mcp`） |
| app-sandbox | `go test ./...`（`tests/` 目录） | black-box；MySQL 用例需 `SANDBOX__TEST_DSN` |
| app-pay | `mvn test` | 纯 JUnit，无外部 DB |
| frontendv2 | `npm run lint`、`npx tsc --noEmit`、`next build` | CI `ci-frontend` |
| frontend-admin | `pnpm build` | tsc --noEmit + vite build |

CI 工作流在 `.github/workflows/`：按目录分服务触发，`docker-build` 在 push main / tag 时构建镜像。桌面端（独立仓库）的 CI 与 Release 在该仓库内维护。

---

## 八、提交约定

- 提交信息：`[模块] type: 说明`（模块如 chat / rag / frontend / board / pay / agent / docs）。
- 不提交：`.env`、数据库数据、密钥、构建产物、本地日志。
- 普通配置走各服务 YAML；只有密钥 / 连接串进 `.env` 与 `.env.example`。
- 新增 / 删除服务时同步：`docker-compose.yml`、APISIX 路由、`openresty/` 分发、[architecture.md](../architecture/architecture.md)、[configuration.md](../architecture/configuration.md)。

---

## 相关文档

- [README](../../README.md) —— 项目介绍
- [architecture.md](../architecture/architecture.md) —— 服务清单、端口、路由、数据归属
- [getting-started.md](./getting-started.md) —— 本地开发环境
- [configuration.md](../architecture/configuration.md) —— 配置与密钥
- [api.md](../reference/api.md) —— API 面与鉴权
