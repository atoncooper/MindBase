# app-ts 测试目录

所有测试集中在 `test/`，并按**被测模块所属域**分目录；禁止在 `test/` 根平铺测试文件。
`vitest.config.ts` 只收集 `test/**/*.test.ts`。

| 目录 | 覆盖范围 |
|------|----------|
| `agent/` | agent 运行时 / ReAct / plan-DAG / 上下文压缩 / 委托 / 工具执行闸门与熔断 |
| `agent-eval/` | Agent 质量评估包：golden 任务 + replay/live 执行器 + 断言/指标/报告 + judge + 夹具 seeder（见 `agent-eval/README.md`） |
| `chat/` | 聊天路由与 SSE、会话/轮次、准入队列、模型选择、会话文档与摘要、AI 定时任务 |
| `rag/` | RAG 包：chunking、uid 隔离检索、pgvector 适配/注入契约 |
| `rag-eval/` | RAG 质量评估包：配置/加载器 + 语料入库 + 检索录制 + 指标/门禁/报告执行器（`npm run eval:rag`，离线回放） |
| `documents/` | doc-parser、OCR、docx/pptx/xlsx 详情解析 |
| `cloud/` | 云盘工具（摘要/读文件/保存产物/语义检索）与云盘导入 |
| `content/` | 笔记（note-code）与白板补全等内容域服务/工具 |
| `research/` | 科研项目、阶段门禁、工作台、autopilot/copilot、图表与导出编排 |
| `academic/` | 学术 agent、仓储/服务/路由、参考文献与稿件导出、投稿/导出门禁 |
| `literature/` | 文献检索与全文增强（客户端 + 路由） |
| `quiz/` | 出题/批改/续答与 quiz MCP 工具 |
| `office/` | Office 导出/渲染/视觉回归/结构复核 |
| `sandbox/` | run_code、沙箱执行与路由、依赖缺失引导 |
| `tools/` | web 抓取/搜索、MCP client、ask_user、file artifact |
| `quota/` | 额度/会员/Coding Plan/用量对账/L1 降级 |
| `infra/` | 连接层（Mongo/Redis/PostgreSQL/MinIO/AI 网关）、配置与分层加载、日志、时间、临时文件 |

`agent-eval/`、`rag-eval/` 是本地/手动评测包：CI 显式排除 `test/rag-eval/**`、`test/agent-eval/**`，不跑 eval 测试、录制或报告。

`fixtures/` 与 `golden/` 是共享数据（CI `office-eval` 依赖 `test/golden/office/`），不属于任何域。

## 运行

```bash
npm test                              # 全量（离线）
npx vitest run test/rag               # 单个域
npx vitest run test/rag/rag-scope.test.ts   # 单个文件
```

## 约定

- 测试与被测模块的 import 路径为 `../../src/...`（测试位于 `test/<域>/`，比 `src/` 深两级）。
- 新测试先选域目录再落文件；跨域共用的数据放 `fixtures/`。
- 不在测试里连真实 PostgreSQL/Mongo：用 fake/注入端口，Mongo 集成用例在无实例时 `ctx.skip()`。
