# app-ts — AI 域服务（Node/TS）

MindBase 的 AI 域：聊天与多 Agent 编排、云盘 RAG（切块/embedding/pgvector/检索/rerank）、出题/批改、学术与科研工作台、技能、Coding Plan 解析等。

## 端口与入口

- 容器端口：`8000`；`/health`（含 `vector.available`）、`/agent/runtime`；Compose 默认 HTTPS、仅回环。
- 经 APISIX 路由 `/chat/*`、`/academic/*`、`/research/*`、`/quiz/ai/*` 等；内部接口 `/internal/*` 供 app-cloud 等调用。

## 部署

- Compose：默认主栈已包含；`docker compose up -d app-ts`；AI 能力需要 `--profile ai` 启动 Higress，配置见 [quick-start](../docs/deploy/quick-start.md) §5。
- K8s：`deploy/k8s/30-apps/app-ts.yaml`；注意 K8s 清单默认 HTTP 监听且 Higress 默认在集群外，详见 [app-ts 部署](../docs/kubernetes/components/app-ts.md)。
- 关键配置：`AI_GATEWAY__*`、`POSTGRES__*`、`MONGO__URI`、`REDIS__URL`、`MINIO__*`、`APISIX_CONSUMER_KEY`；非敏感项在 `config/default.yaml`。
- 本地开发：`cd app-ts && cp .env.example .env && npm ci && npm run dev`（读取 `app-ts/.env`，详见 [getting-started](../docs/development/getting-started.md)）。

## 用户自定义 MCP 出站安全

`userMcp`（`config/default.yaml`）控制用户在 app-user 设置中配置的第三方 MCP 连接：

- 默认要求 HTTPS（`allowInsecureHttp: false`）；生产不得开启。仅本地开发/测试可显式开启 `allowPrivateHosts` 与 `allowInsecureHttp`（两者独立）。
- DNS 解析后校验全部地址，并固定到已校验 IP 建立连接（保留原域名用于 Host 与 TLS SNI/证书校验）；私网、回环、链路本地/云元数据、CGNAT、保留/文档/组播网段、IPv4 映射/兼容/NAT64/6to4/Teredo 嵌入的禁止地址，以及公网+私网混合解析结果均被拒绝。
- 重定向默认拒绝（`allowRedirects: false`）；开启后最多 3 跳，每一跳重新校验并固定地址，跨主机不转发凭证头。
- 响应体在传输流式读取阶段即受 `maxResponseBytes`（默认 10MB）限制；`tools/list` 分页受 `discovery.maxPages/maxTools/timeoutMs` 限制并检测重复游标。
- 第三方工具目录、工具描述与工具结果统一按不可信数据处理：清理控制字符/换行、移除边界标记、限制长度，并用显式边界与提示标注为数据而非指令；`allowedTools`（非空时仅允许匹配项）与 `blockedTools`（拒绝优先）可按 `tool` / `server/tool` / `server/*` 匹配。
- `externalMcp`（运维显式声明的第三方 server）使用同一套响应字节上限、发现上限与不可信输出标注；`contentMcp` 也强制响应字节上限与发现上限。
- 用户 MCP 的 OAuth 元数据/注册/令牌端点由 app-user 发现与换取：同样要求 HTTPS（仅 `allow_private_hosts` 本地开发开关可放宽）、拒绝私网/保留/映射地址、解析后固定 IP 且拒绝重定向，避免通过 OAuth 发现绕过 MCP 端点限制。
- 观测：`/agent/runtime` 的 MCP 统计包含握手次数/耗时、活跃调用、超时与响应字节；日志不记录参数、正文、认证头或 Key。
- 连接复用仍按测量结果决定：当前每次操作仍建立/释放短会话；先用 `handshakes` / `totalHandshakeDurationMs` / `activeCalls` 与并发压测确认握手占比和瓶颈，再评估会话复用（写操作不自动重试，复用前需明确会话隔离与失效语义）。

## 测试与评测

```bash
cd app-ts && npm run typecheck && npm test
# 质量评测（独立栈/密钥，非生产）见 test/agent-eval/README.md、test/rag-eval/README.md
```

## 文档

- 架构：[architecture](../docs/architecture/architecture.md)；配置：[configuration](../docs/architecture/configuration.md)
- 实现：本目录 `src/`（agent/tools/rag/services/routes）；部署：[deploy/README](../docs/deploy/README.md)；开发：[getting-started](../docs/development/getting-started.md)
