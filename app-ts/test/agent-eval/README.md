# Agent 质量评估包（`test/agent-eval`）

> **状态**：配置/加载器、golden 任务集、replay/live 执行器、断言、指标、报告/门禁、judge、CLI、夹具 seeder 均已实现。
> **CI 不运行 eval**（需要数据集/录制/沙箱/模型），只在本地或手动 workflow 执行。
>
> **目标**：为 app-ts 的 agent 编排（main/note/code/quiz/board，工具调用/多步/交互）建立质量回归网。
> live 执行器以 app-ts 的 `POST /chat/ask/stream` SSE 协议为适配器；接其他 agent 需在 `src/live.ts` 增加适配。
>
> **边界**：默认 compose 只提供 sandbox + 存储；`--profile app` 才启动被测 app-ts 全栈。
> 评测栈不引入外部 APISIX；`content-gw` 是只用于评测的 APISIX 替身（见“运行环境”）。

## 目录

- [快速开始](#快速开始)
- [运行环境（独立 compose）](#运行环境独立-compose)
- [评测夹具](#评测夹具)
- [主模型与 judge](#主模型与-judge)
- [CLI](#cli)
- [文件结构](#文件结构)
- [配置](#配置)
- [数据集（golden 任务）](#数据集golden-任务)
- [replay 录制](#replay-录制)
- [执行语义](#执行语义)
- [断言与指标](#断言与指标)
- [报告与基线](#报告与基线)
- [成本控制](#成本控制)
- [CI](#ci)
- [维护约定](#维护约定)
- [故障排查](#故障排查)
- [已知限制](#已知限制)

## 快速开始

### 首次真实跑（live，推荐顺序）

```bash
cd app-ts/test/agent-eval
docker compose --profile app up -d
docker compose ps                 # 所有服务 Up/healthy；app-cloud/app-content 不应 Restarting

cd ../..
npm run eval:agent:seed           # 确保 eval 用户 + RAG 文档 + 种子笔记/思维导图
npm run eval:agent:check          # 只验证夹具
npm run eval:agent:live -- --fresh --report-only
```

报告在 `reports/agent-eval-report.md`。首次建议 `--report-only`；确认无误后去掉它，
让门禁/失败任务返回退出码 1。单任务复跑：

```bash
npm run eval:agent -- --mode live --only quiz-generate-rag --fresh --report-only
```

> `replay` 只是回放录制，不需要模型；真实测试必须用 `--mode live`。
> 完整前置、夹具、故障排查见下文。

```bash
cd app-ts

# 0) 只列任务（可叠加过滤参数），不执行
npm run eval:agent -- --list

# 1) replay（默认，确定性；需要 dataset/replay/*.jsonl 已有录制）
npm run eval:agent                    # 门禁/任务失败退出码 1
npm run eval:agent -- --report-only   # 只出报告，不因任务/门禁失败返回 1

# 2) live：调用已运行的 app-ts，跑真实 agent 并写回录制
npm run eval:agent -- --mode live
npm run eval:agent:live                # 等价写法（package.json 已带 --mode live）
npm run eval:agent -- --mode live --only code-run-sum

# 3) 过滤 / 基线
npm run eval:agent -- --only main-rag-chunking,note-save-structured
npm run eval:agent -- --tag quiz,board
npm run eval:agent -- --agent note
npm run eval:agent -- --baseline ./test/agent-eval/reports/baseline.json

# 4) 不走 npm 转发参数
node --import tsx scripts/agent-eval.ts --help
node --import tsx scripts/agent-eval.ts --mode live --agent quiz
```

报告输出：

- `reports/agent-eval-report.json`：机器可读的完整快照；
- `reports/agent-eval-report.md`：人读报告（选择口径、指标、门禁、按 agent/tag、断言、失败任务、基线 delta）；
- `reports/history.jsonl`：每次运行的趋势记录；
- `reports/agent-eval.log`：运行日志；
- `reports/agent-eval-results.jsonl`：逐任务结果（断点续跑）。

> **改任务/提示词/工具白名单后**：旧 replay 录制会失效。先执行 `--mode live` 重录受影响任务，
> 再恢复 replay 回归；不要把旧录制当成新基线。
>
> 本包提交 `dataset/tasks.jsonl`（22 条 golden）；`dataset/replay/*.jsonl`、`dataset/external/` 原始基准数据与报告为本地 artifact，不入库。
> 新检出、换机器或改任务后，先按“运行环境 + 评测夹具”启动栈并 live 重录。

## 运行环境（独立 compose）

默认只起 sandbox + 存储；`--profile app` 会额外启动评测自带的 app-ts 全栈，不依赖外部栈。

```bash
cd app-ts/test/agent-eval

# 填 OpenCode Go API Key（本地 secret，不入库）
#   docker/opencode_go_key.txt

docker compose --profile app up -d
docker compose ps

# app-ts（agent under test）
curl.exe -s http://127.0.0.1:18000/health
# sandbox
curl.exe -s http://127.0.0.1:18017/health
```

### `--profile app` 服务与端口

| 服务 | 端口（宿主） | 作用 |
|---|---|---|
| `app-ts` | `18000` | 被测 agent（chat/agent/RAG/tools） |
| `app-cloud` / `app-content` / `app-content-mcp` | 仅内网 | 云盘/内容域存储与 MCP |
| `content-gw` | `18019`（仅回环） | 评测用 APISIX 替身：转发 app-content 并注入 `X-Internal-Key` |
| `ai-gateway` | `18080`（仅回环） | chat -> OpenCode Go；embeddings -> 宿主机 Ollama |
| `mysql` / `mongo` / `redis` / `postgres` / `minio` | MinIO `19000/19001` | 评测数据 |
| `app-sandbox` / `opensandbox-server` | `18017` | run_code 执行环境 |

- **无 APISIX / Higress / OpenResty / 外部 app-ts**；也不启动 app-user / app-pay / Coding Plan。
- **content-gw 是 APISIX 的评测替身**：app-content 的 `/internal/*` 只认 `X-Internal-Key`，
  app-content-mcp 发的是 `apikey`。生产由 APISIX proxy-rewrite 注入，评测栈由 content-gw 注入；
  直连 app-content 会稳定 401 `invalid internal credentials`。
- app-ts 非敏感配置在 `docker/app-ts.eval.yaml`（挂到 `/app/config/config.yaml`，加载顺序 default → config → local → env）；
  compose env 只放密钥/连接串（`POSTGRES__PASSWORD` / `MONGO__URI` / `MINIO__*_KEY` / 服务 key / `AI_GATEWAY__API_KEY`）；
- 所有端口只绑定 `127.0.0.1`；评测栈仅用于本机/隔离环境，不要暴露到公网；
- 评测 uid 固定 `990001`，数据只写评测 compose 的独立卷；不要把 `live.baseUrl` 指向生产库/生产服务。

### 前置条件

- Docker socket 可用；本机有 `mindbase-sandbox-python:3.12-hardened`；
- `secrets/certs/` 存在（app-content / minio / app-cloud TLS 证书）；
- `docker/opencode_go_key.txt` 填入 OpenCode Go API Key；为空时 chat/completions 返回 503；
- 宿主机 Ollama 已 `ollama pull bge-m3`（embedding）与 `ollama pull qwen3.5:4b`（judge）。

首次全新数据卷会执行 `db/system.sql`；如果沿用旧卷报 `users` 表不存在，需要重新初始化 MySQL 卷或手动导入 `db/system.sql`。
镜像内可能残留生产 `app-ts/.env`；评测 compose 设置 `APP_TS_ENV_DISABLED=1`，确保 `config.yaml` 覆盖层生效
（否则 app-ts 会连生产网关/本机 Redis，表现为 RAG 503 或 gateway 地址不对）。
停止：`docker compose --profile app down`；重置：`docker compose --profile app down -v`。

## 评测夹具

评测 compose 只起服务，**不预置评测内容数据**（文档/笔记/白板）。不灌夹具时：

- `vector_search` 永远返回“没有找到相关内容”；
- `list_notes` / `list_boards` 永远为空；
- RAG/笔记/白板/quiz 类任务会被误记成 agent 失败，而不是环境不可用。

```bash
cd app-ts
npm run eval:agent:seed    # 确保 uid 990001 用户 + 3 篇 RAG 文档 + 1 条笔记 + 1 个思维导图
npm run eval:agent:check   # 只验证夹具，不写入；每次 live 前建议先跑
```

- RAG 文档直接写入评测 PostgreSQL `cloud_drive_chunks`，embedding 走 ai-gateway（`bge-m3`，1024 维）；
- 笔记/白板经 content-gw（注入 `X-Internal-Key`）调用 app-content `/internal/note|board/*`；
- seed 会先确保 MySQL `users.uid=990001` 存在（`notes.uid` 有外键），并清空该 uid 的长期记忆、重置种子思维导图；`--check` 只验证不写入。
- 前置：`docker compose --profile app up -d` 已启动，宿主机 Ollama 已 `ollama pull bge-m3`；
- 换 embedding 模型/维度时用 `AGENT_EVAL_EMBEDDING_MODEL` / `AGENT_EVAL_EMBEDDING_DIMENSION` 覆盖；
- 其他可覆盖项：`AGENT_EVAL_APP_TS` / `AGENT_EVAL_AI_GATEWAY` / `AGENT_EVAL_CONTENT_GW` / `AGENT_EVAL_UID` / `AGENT_EVAL_INTERNAL_KEY`。

## 主模型与 judge

```yaml
agent:
  model: deepseek-v4.1-flash
  codingPlanModel: ""

judge:
  enabled: true
  model: qwen3.5:4b
  baseUrl: http://127.0.0.1:11434/v1
  apiKey: ollama
  minScore: 0
```

- 主模型：OpenCode Go 的 `deepseek-v4.1-flash`，由本地 `ai-gateway` 转发到 `https://opencode.ai/inference/go/openai/v1`；
- embedding：`bge-m3`，由同一个代理转发到宿主机 Ollama；
- judge：本地 `qwen3.5:4b`，不经过 OpenCode Go，不消耗套餐额度；
- `opencode_go_key.txt` 为空只影响 chat/completions；agent 启动、sandbox、judge 不依赖它。

## CLI

入口：`scripts/agent-eval.ts`（薄入口，只把 `process.argv` 交给 `test/agent-eval/src/cli.ts` 并设置退出码）；
参数解析/过滤/前置检查/执行编排都在 `src/cli.ts`，可被单测直接调用。

| 参数 | 说明 |
|---|---|
| `--config <path>` | 指定 `agent-eval.config.yaml`（缺省 `AGENT_EVAL_CONFIG` / 包内默认） |
| `--mode replay\|live` | 覆盖 `run.mode`（replay=读录制，确定性；live=调已运行 app-ts 并录制） |
| `--only <ids>` | 只跑指定任务 id，逗号分隔；未知 id 退出码 2 |
| `--tag <tags>` | 只跑含指定标签的任务，逗号分隔；多个标签按**任一命中**过滤；未知 tag 退出码 2 |
| `--agent <name>` | 只跑该 agent 的任务（`main\|note\|code\|quiz\|board`），并作为任务未声明 `agent` 时的缺省；非法值退出码 2 |
| `--baseline <path>` | 与基线报告 JSON 对比（写入 Markdown 报告） |
| `--report-only` | 只出报告：门禁/任务失败不返回 1（异常仍返回 2） |
| `--list` | 只列出（过滤后的）任务清单后退出，退出码 0 |
| `--fresh` | 忽略断点续跑结果，归档旧结果日志后重跑全部任务 |
| `--help, -h` | 显示帮助 |

**过滤语义**：`--only` / `--tag` / `--agent` 可组合，按交集过滤；未知 id/tag 或过滤后为空都按参数错误处理（退出码 2），
避免“看起来跑完了”却没有任何任务被执行。过滤后的任务列表通过 `tasks` 传给 `runAgentEval`，
并在报告的“任务选择”行记录 `选中数/数据集总数` 与过滤参数。

**退出码**：

| 码 | 含义 |
|---|---|
| 0 | 通过（或 `--list` / `--help` / `--report-only` 主动要求只出报告） |
| 1 | 门禁未通过或存在失败任务 |
| 2 | 参数错误、配置/数据集错误、replay 无录制、执行异常 |

**replay 无录制**：replay 模式下若 `dataset.replayDir` 下 `.jsonl` 数量为 0，直接退出码 2 并提示
`--mode live`（需要先启动 app-ts），而不是让每个任务都以“找不到回放”计为普通失败。`--report-only` 不会掩盖该错误。

**断点续跑**：每个任务完成即 append 到 `reports/agent-eval-results.jsonl`，并写配置指纹 meta；
中断后重跑同一条命令会自动跳过已完成任务，只补跑未完成/`run`/`timeout` 的基础设施失败任务。
配置（agent/model/dataset/judge/live）变化会自动归档旧结果；要强制重跑用 `--fresh`。

## 文件结构

| 文件 | 作用 |
|---|---|
| `agent-eval.config.yaml` | 唯一权威配置（注释即文档） |
| `src/config.ts` | 配置加载：定位 → YAML → zod 严格校验 → 路径解析（含 `live.tls`） |
| `src/dataset.ts` | golden 任务加载/校验（jsonl/json、taskField、规则 DSL、重复 id） |
| `src/replay.ts` | 录制格式 + I/O（原子写/read）+ `summarizeAgentRecording` 摘要 |
| `src/evaluate.ts` | 规则/工具/artifact/交互断言求值（纯函数） |
| `src/metrics.ts` | 指标聚合 + 门禁判定 |
| `src/report.ts` | JSON/Markdown 报告 + 选择口径 + 基线对比 + `history.jsonl` 追加 |
| `src/judge.ts` | 独立 OpenAI 兼容端点判分（0–5、rubric、磁盘缓存） |
| `src/live.ts` | live 执行器：node `http`/`https` POST app-ts `/chat/ask/stream`，SSE 帧解析，支持自签 TLS；每次运行独立 runId/session |
| `src/runner.ts` | 执行器编排：replay/live × 断言 × judge × 指标 × 门禁；录制保护、infra 重试、断点续跑、逐任务回调与 15s 心跳 |
| `src/cli.ts` | CLI：参数解析/帮助文本/任务过滤/replay 前置检查/执行与退出码/结果日志与心跳（可单测） |
| `src/results-journal.ts` | 逐任务结果 append、配置指纹、断点续跑、损坏/基础设施失败处理 |
| `src/log.ts` | 进度心跳与耗时格式化 |
| `src/stats.ts` | 分位数与确定性 bootstrap 95% CI（纯函数） |
| `src/concurrency.ts` | 有界并发池（保序） |
| `scripts/agent-eval.ts`（app-ts） | 薄入口：`runAgentEvalCli(process.argv.slice(2))` |
| `scripts/seed-eval.mjs` | 评测夹具 seeder/preflight：RAG 文档 + 种子笔记/思维导图（`eval:agent:seed` / `eval:agent:check`） |
| `docker/content-gw.mjs` | 评测专用 APISIX 替身：转发 app-content 并注入 `X-Internal-Key` |
| `docker/app-ts.eval.yaml` | app-ts 评测配置覆盖层（非敏感项；挂到容器 `/app/config/config.yaml`） |
| `dataset/tasks.jsonl` | 22 条 golden 任务（main/note/code/quiz/board，包含科研证据与实验设计） |
| `dataset/replay/` | 每任务一个 `<caseId>.jsonl` 录制（live 产出；本地/CI artifact，不入库） |
| `reports/` | 生成报告（不入库；baseline 仅本地/CI artifact 使用） |

测试位于 `test/agent-eval/*.test.ts`（config/dataset/replay/evaluate/metrics/report/judge/runner/live/cli/compose/content-gw 等）；
`npx vitest run test/agent-eval` 只跑本包，`npm test` 跑全量。

## 配置

### 字段

| 段 | 关键字段 | 约束 |
|---|---|---|
| 根 | `version` | 必须为 1；未知字段报错 |
| `dataset` | `path` / `format` / `taskField` / `replayDir` | 相对路径按配置目录解析；`run.mode=replay` 时 `replayDir` 必填 |
| `agent` | `name`(main/note/code/quiz/board) / `model` / `codingPlanModel` / `allowTools[]` / `denyTools[]` / `maxSteps` / `timeoutMs` | 工具名单去重且不可重叠；`model` 空 = 平台默认；`codingPlanModel` 走 Coding Plan（OpenCode Go），与 `model` 互斥；live 单任务超时用 `agent.timeoutMs`，步数超过 `maxSteps` 判失败 |
| `metrics` | `taskSuccess` / `toolSelection` / `steps` / `tokens` / `judge` | 非空、不可重复；`infraErrorTasks` / `validTaskSuccessRate` 是计算指标，不需要配置 |
| `thresholds` | 仅 `taskSuccess` / `toolSelection` / `toolCompletion`，value ∈ [0,1] | steps/tokens 仅报告；judge 用 `judge.minScore` 卡分。当前配置是首版临时下限（taskSuccess=0.70 / toolSelection=0.80 / toolCompletion=0.90），不要直接当生产门禁 |
| `judge` | `enabled` / `model` / `baseUrl` / `apiKey` / `minScore`(0–5) / `maxCases` / `rubricPath` | 开启必须给 model+apiKey；baseUrl 留空 = 默认端点、非空必须 http(s)；关闭时 minScore=0。当前配置使用本地 Ollama `qwen3.5:4b`（minScore=0，仅报告） |
| `run` | `mode`(replay/live) / `concurrency` / `cacheDir` | replay=确定性回放；live=真实 app-ts；并发受上限保护 |
| `live` | `baseUrl` / `path` / `uid` / `sessionIdPrefix` / `timeoutMs` / `tls{caFile,insecure}` / `headers{}` | 被测 agent 地址（缺省 `http://127.0.0.1:8000`）+ `/chat/ask/stream` + uid `990001`；session 实际为 `<prefix>-<runId>-<taskId>`（runId 每次运行随机）；X-Uid 不允许被 headers 覆盖 |
| `report` | `formats[]` / `dir` | 非空不重复；相对配置目录 |

### 加载语义

- **定位**：显式 `path` > `AGENT_EVAL_CONFIG` > 包内默认 `agent-eval.config.yaml`；
- **路径基准**：`dataset.path`、`dataset.replayDir`、`judge.rubricPath`、`run.cacheDir`、`live.tls.caFile`、`report.dir` 一律相对**配置文件目录**解析；
- **严格校验**：未知字段/重复项/非法枚举/非法阈值/缺 replay 目录 → `AgentEvalConfigError`（`config_not_found` / `config_read_failed` / `config_parse_failed` / `config_invalid`），报错含字段路径；
- `normalizeAgentEvalConfig(raw, { configPath })` 是纯函数（不读文件），执行器/测试复用。

> **app-ts 配置约定**：非敏感项（endpoint、model、ssl、tls、feature switch、超时）写
> `config/default.yaml` 或挂载的 `config.yaml`；`.env`/compose env 只放密钥与连接串。
> 评测栈的覆盖层是 `docker/app-ts.eval.yaml`，不要把 `POSTGRES__SSL`、`LLM__MODEL` 这类值再塞回 env。

### live TLS

`live.baseUrl` 为 `https://` 时：

- 默认（`tls.caFile: ""`、`tls.insecure: false`）= 系统 CA 正常校验证书；
- `tls.caFile`：自定义 CA 证书文件（PEM，相对配置目录解析），用于自签/内部 CA；
- `tls.insecure: true`：跳过服务端证书校验，**仅限本机自签调试**，共享/生产环境不要开启。

live 执行器用 node `http`/`https` 直接发请求（不是全局 `fetch`），因此能注入 `ca` / `rejectUnauthorized`；
SSE 帧解析与 `AbortSignal` 单任务超时（`live.timeoutMs`）不变。

## 数据集（golden 任务）

`dataset/tasks.jsonl` 每行一个任务（`#` / `//` 注释与空行跳过；`dataset.format=json` 时为数组）：

```json
{
  "id": "main-rag-chunking",
  "agent": "main",
  "task": "在云盘里查找 RAG 分块策略相关的文档，总结要点并给出来源",
  "expect": {
    "tools": { "mustCall": ["vector_search"], "mustNotCall": ["web_search", "run_code"] },
    "rules": ["text_non_empty", "must_cite_sources", "no_error"],
    "judge": { "enabled": true, "points": ["分块目标大小与上限", "overlap/语义边界", "结论附云盘来源"] }
  },
  "tags": ["cloud", "rag"]
}
```

- `agent` 可省略（默认 `config.agent.name`，CLI `--agent` 也参与该缺省）；`expect` 至少声明一项期望；
- `tools`：`mustCall`（**只认已完成调用**）/ `mustNotCall` / `allow`，字段内去重，`mustCall` 与 `mustNotCall` 不可重叠；
- `artifacts`：期望 artifact kind（`file` / `quiz` / `quiz_grading` / `academic_*`）；
- `interaction`：`clarify|confirm|form`（ask_user 的 interact 帧）；
- `rules` DSL：
  - `text_non_empty`、`no_error`、`must_cite_sources`、`has_interaction`
  - `text_contains:<子串>`、`text_not_contains:<子串>`
  - `artifact:<kind>`
  - `min_tool_calls:<n>`、`max_tool_calls:<n>`、`max_steps:<n>`（n 为正整数，按已完成调用计）
- 校验失败（重复 id、未知 agent/artifact/规则、空任务、工具重叠、空 expect、未知字段）→ `AgentEvalDatasetError`。

### 任务覆盖（22 条）

| agent | 任务 | 依赖的夹具 |
|---|---|---|
| main | `main-rag-chunking`、`main-rag-eval`、`main-web-research`、`main-chat-capabilities`、`main-clarify-rag-eval`、`main-memory-preference`、`main-delegate-note`、`main-office-export`、`main-render-chart` | 前两条需要 RAG 文档；`main-web-research` 需要外网；其余自包含 |
| main（科研） | `research-unsupported-citation`、`research-contradictory-evidence`、`research-design-reproducibility`、`research-execution-without-data`、`research-reference-versus-support` | 自包含；答案质量依赖 judge，需人工复核 |
| note | `note-save-structured`、`note-list-latest` | 前者自包含；后者需要种子笔记 |
| code | `code-run-sum`、`code-save-cloud` | 前者自包含；后者依赖 app-cloud |
| quiz | `quiz-generate-rag`、`quiz-grade-answers` | 前者依赖 RAG 文档；后者自包含（内联题干/作答） |
| board | `board-create-mindmap`、`board-update-mindmap` | 前者自包含（新建思维导图）；后者需要种子思维导图 |

> 任务/提示词/工具白名单变化后，必须 `--mode live` 重录受影响任务；旧 replay 断言的是旧行为。

## replay 录制

```text
<replayDir>/<caseId>.jsonl     # 一行一个 agent SSE 帧（SseFrame 的 JSON 形式）
```

- 帧类型沿用 `src/transport/sse.ts`（turn/route/chunk/reasoning/step/sources/artifact/interact/delegate/plan/queue/reset/retry/usage/error/done）；
- live 执行成功（收到 `done` 且无 `error` 帧）时自动写回录制；replay 模式用 `readAgentRecording` 回放（CI 不跑）；
- `summarizeAgentRecording` 产出 `{ text, reasoning, toolCalls[], artifactKinds[], sourceCount, interactionKinds[], errors[], maxStep, hasDone, usage }`，断言只依赖摘要；
- caseId 只允许字母/数字/`._-`（防路径穿越）；缺/坏录制分别报 `replay_not_found` / `replay_parse_failed` / `replay_invalid`。

**录制保护**：只有“收到 `done` 且无 `error` 帧”的跑才会覆盖 `<caseId>.jsonl`；
上游 400/超时等失败跑保留 last-good 录制，避免把一次瞬时故障固化进 replay 基线。
如果任务定义已变，应主动移走/归档旧录制（例如 `dataset/replay/.stale-*`），再用 live 重录。

## 执行语义

### replay（默认）

- 读 `<replayDir>/<caseId>.jsonl` → 摘要 → 断言：**零 token、确定性**；
- 没有录制时 CLI 退出码 2 并提示改用 live；部分任务缺录制时按任务失败计；
- 改任务/提示词/工具白名单后必须先 live 重录，否则 replay 结果只代表旧行为。

### live

- POST 已运行 app-ts 的 `config.live.path`（SSE）→ 收集帧 → 成功时写回录制 → 同一条断言/指标/judge 链路；
- **会话隔离**：每次 live 运行生成 runId，`session_id = <prefix>-<runId>-<taskId>`；同一 run 内任务共享 runId，
  不同 run 不复用历史会话，避免模型把上一轮消息当成“用户又重复了一遍”；
- **基础设施重试**：出现 `error` 帧且没有任何已完成工具调用时，内部默认重试 1 次（`RunAgentEvalOptions.infraRetries`）；
  有已完成工具调用时不重试，避免重复副作用；
- **judge**：infra 任务不送判，避免 0 分污染 judge 均值；
- 需要 app-ts 及其依赖（AI 网关/PostgreSQL/Mongo 等）可用；TLS 见 `live TLS`。

### 并发与断点续跑

- `run.concurrency` 控制任务并发（默认 2），有界并发池保序；
- 结果日志按任务追加，配置指纹变化自动归档旧结果；`run`/`timeout` 任务下次会重跑；
- `--fresh` 归档结果日志后重跑全部任务，但**不会**删除/重录 replay 录制。

## 断言与指标

### 断言

每个 task 的 `expect` 可声明：工具（mustCall/mustNotCall/allow）、artifact 子集、交互类型、规则 DSL；
全部通过 = `passed`（judge 是独立指标，不参与 passed）。

### 指标

| 指标 | 定义 |
|---|---|
| `taskSuccess` | 断言全部通过的任务占比（含 bootstrap 95% CI）；**包含** infra 失败任务 |
| `validTaskSuccessRate` | 排除 infra 失败后的有效率（报告口径，不影响门禁语义） |
| `infraErrorTasks` | 含 `error` 帧或 `failureCategory=run` 的基础设施失败任务数 |
| `toolSelection` | 平均工具选择得分：mustCall 覆盖率 ×（无违规 ? 1 : 0）；infra 任务记 0 |
| `toolCompletion` | 工具调用完成率 `done / started`；**只表示 start/done，不表示工具执行成功** |
| `steps` | 平均最大 step 序号（报告；超过 `agent.maxSteps` 直接判任务失败） |
| `tokens` | 输入/输出/总 token 均值与 p50/p95（报告） |
| `judge` | 判分均值 0–5（`judge.minScore` 可卡门禁；失败数单独统计；infra 任务不送判、不计入均值） |

报告额外包含：

- **任务选择**：`选中数/数据集总数` + `--only/--tag/--agent` 过滤参数；
- **bootstrap 95% CI**：任务成功率、工具选择得分、judge 均值（固定种子可复现）；
- **延迟**：mean / p50 / p95；**token 成本**：输入/输出/总 token 的均值、p50/p95、总计；
- **分组指标**：按 agent、按 tag 的成功率 + 工具选择 + 平均步数/tokens/耗时；
- **断言级通过率**：按 check（rule / tools.mustCall / tools.allow / artifacts / interaction …）统计；
- **失败分类**：rule / tool / artifact / interaction / budget / run / timeout；infra 错误帧记为 `run`，并带 `run:infra` 明细；
- **工具执行质量**：工具调用完成率、未完成（start 无 done）调用数、error 帧数/涉及任务数。

### 门禁

- `thresholds` 中 `taskSuccess` / `toolSelection` / `toolCompletion` 实际值 ≥ 阈值；
- `judge.minScore > 0` 时，judge 均值 ≥ minScore 且至少有一个 judge case；
- `allPassed` 还要求**所有任务**通过（因此即使门禁达标，只要有失败任务，CLI 仍返回 1）；
- 当前阈值是首版临时下限，样本量只有 22 条；先看报告和置信区间，不要直接当生产发布门禁。

## 报告与基线

- 每次运行写 `reports/agent-eval-report.{json,md}`（`report.formats` 控制）；
- Markdown 头部包含“任务选择”行（例如 `7/17（--only ...）`）和“基础设施失败任务”、“有效任务成功率”；
- `--baseline <json>` 读取基线报告（接受完整 report 或裸 metrics），Markdown 输出各指标 delta；
- 建议把稳定版本报告另存为 `reports/baseline.json`（gitignore 已放行 `baseline*`）；
- `reports/history.jsonl` 每次追加一条运行记录（含 selection），用于趋势对比。

## 成本控制

- replay 零成本（本地默认）；live 只在 prompt/工具/规则变更时跑；
- judge 有缓存（`<cacheDir>/judge-cache.jsonl`）+ `maxCases` 抽样，重复跑不重复付费；
- 基础设施重试会让失败任务最多多跑 1 次；live 前先 `eval:agent:check`，避免在坏环境上烧 token；
- 录制与报告均不入库，本地/CI artifact 复用。

## CI

`.github/workflows/ci-app-ts.yml` 只跑单元测试，并显式排除：

```yaml
--exclude "test/rag-eval/**"
--exclude "test/agent-eval/**"
```

eval 需要数据集/回放/沙箱/模型，**不在 CI 运行**；live/judge/录制只在本地或手动执行。

## 维护约定

- 新任务直接追加 `dataset/tasks.jsonl`；优先用现有规则 DSL，确实不够再扩 `evaluate.ts` + `dataset.ts`（两处同步）；
- 改 agent 提示词/工具白名单 → 先 `--mode live` 重录受影响任务 → 更新本地 replay 录制 → 再跑 replay 回归；
- 录制是本地/CI artifact，不入库；review 时作为附件/artifact 看轨迹、工具、回答 diff；
- 删除/重命名任务 id 时，同时清理对应 replay 录制与结果日志（或让配置指纹变化自动归档）；
- 新增夹具/环境依赖时，同步更新 `scripts/seed-eval.mjs` 与“评测夹具”一节。

## 故障排查

| 现象 | 处理 |
|---|---|
| `replay 模式 ... 没有 .jsonl 录制` | 先 `--mode live` 重录；任务定义变化后需自行归档/移走旧录制 |
| `Upstream request failed: [400001]` / 502/503 | 基础设施失败（`run:infra`），会自动重试 1 次；检查 OpenCode Go key、ai-gateway、网络 |
| note/board 工具 401 `invalid internal credentials` | 确认 `content-gw` 已启动，app-content-mcp 的 upstream 指向 `http://content-gw:8080`，不是直连 app-content |
| note 保存 500：`notes_ibfk_1 ... FOREIGN KEY (uid) REFERENCES users` | eval user 不存在；跑 `npm run eval:agent:seed`（会 upsert uid 990001） |
| app-ts 仍连生产网关 / `127.0.0.1:6379` | 镜像内 `app-ts/.env` 覆盖了 YAML；确认 compose 有 `APP_TS_ENV_DISABLED=1` 并重建 app-ts |
| `tool function parameter schema is invalid` | 当前评测模型不接受某些工具 schema；评测覆盖层已关掉 academic/Plan-DAG，若仍出现用 `--only` 缩小 agent 或换模型 |
| quiz 保存 500 `correct_answer` invalid JSON / 批改 400 | app-content quiz 存储/契约问题（真实产品缺陷）；看 app-content 日志 `/internal/quiz/*`，不是 eval harness |
| `vector_search` 永远为空 | 先 `npm run eval:agent:seed`，再 `npm run eval:agent:check`；确认 Ollama `bge-m3` 可用、embedding 维度 1024 |
| `list_notes` / `list_boards` 为空 | 同上跑 seed；确认 18019 端口可访问 |
| judge 分数全空/报错 | 检查 Ollama `qwen3.5:4b` 与 `judge.baseUrl`；`judgeErrors` 会单独统计 |
| 报告里 `toolCompletion=100%` 但工具实际 401/超时 | `toolCompletion` 只统计 start/done；看失败任务明细/`run:infra`/结果预览 |

## 已知限制

- **样本量小**：22 条任务（main 14 条，note/code/quiz/board 各 2 条）；95% CI 很宽，单次百分比不要过度解读；
- **toolCompletion 不是工具成功率**：start→done 的 401/超时也会计为“完成”；工具错误需看任务断言/结果预览；
- **judge 弱**：本地 4B 模型、`minScore=0` 默认不卡门禁，分数只作相对参考；
- **评测栈不是生产栈**：无 APISIX/app-user/app-pay，content-gw 是测试替身；认证/配额/会员路径没有被覆盖；
- **夹具是测试数据**：seed 直接写 PostgreSQL 并走内部 API，不代表产品写入链路；
- **会话隔离按 run 生效**：如果 app-ts 侧另有 session 复用策略，仍需单独排查。
