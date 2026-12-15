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

## 测试与评测

```bash
cd app-ts && npm run typecheck && npm test
# 质量评测（独立栈/密钥，非生产）见 test/agent-eval/README.md、test/rag-eval/README.md
```

## 文档

- 架构：[architecture](../docs/architecture/architecture.md)；配置：[configuration](../docs/architecture/configuration.md)
- 实现：本目录 `src/`（agent/tools/rag/services/routes）；部署：[deploy/README](../docs/deploy/README.md)；开发：[getting-started](../docs/development/getting-started.md)
