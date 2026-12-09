# Agent 质量评估包（`test/agent-eval`）

> **状态：阶段 1–4 全部完成**——配置/加载器、golden 任务集、replay 录制、replay/live 执行器、规则求值、指标、报告/门禁、judge、CLI、CI 接入。
> 目标：给 app-ts 的 agent 编排（main / note / code / quiz / board + DAG）建立**质量回归网**，而不只是"循环机制不崩"。

## 快速开始

```bash
cd app-ts

# 1) replay（默认，CI/本地确定性）——需要先有录制（见下方 live）
npm run eval:agent                 # 门禁失败退出码 1
npm run eval:agent -- --report-only   # 只出报告，不失败退出

# 2) live：调已运行的 app-ts 跑真实 agent，并写回录制
npm run eval:agent -- --mode live

# 3) 指定配置 / 基线对比
npm run eval:agent -- --config ./test/agent-eval/agent-eval.config.yaml --baseline ./test/agent-eval/reports/baseline.json
```

报告输出：`reports/agent-eval-report.json`（机器可读）+ `reports/agent-eval-report.md`（人读，含门禁/失败任务/基线 delta）。

## 文件

| 文件 | 作用 |
|---|---|
| `agent-eval.config.yaml` | 唯一权威配置（注释即文档） |
| `config.ts` | 配置加载：定位 → YAML → zod 严格校验 → 路径解析 |
| `dataset.ts` | golden 任务加载/校验（jsonl/json、taskField、规则 DSL、重复 id） |
| `replay.ts` | 录制格式 + I/O（write/read/recordAgentRun）+ `summarizeAgentRecording` 摘要 |
| `evaluate.ts` | 规则/工具/artifact/交互断言求值（纯函数） |
| `metrics.ts` | 指标聚合（含 bootstrap 95% CI）+ 门禁判定 |
| `report.ts` | JSON/Markdown 报告 + baseline 对比 |
| `judge.ts` | 独立 OpenAI 兼容端点判分（0–5、rubric、磁盘缓存） |
| `live.ts` | live HTTP 执行器（POST app-ts `/chat/ask/stream`，SSE 解析） |
| `runner.ts` | 执行器编排：replay/live × 断言 × judge × 指标 × 门禁 |
| `scripts/agent-eval.ts`（app-ts） | CLI（`npm run eval:agent`） |
| `dataset/tasks.jsonl` | 17 条 golden 任务（main/note/code/quiz/board） |
| `dataset/replay/` | 每任务一个 `<caseId>.jsonl` 录制（live 产出，可入库） |
| `reports/` | 生成报告（gitignore；`baseline*` 可入库） |

## 配置字段

| 段 | 关键字段 | 约束 |
|---|---|---|
| 根 | `version` | 必须为 1；未知字段报错 |
| `dataset` | `path` / `format` / `taskField` / `replayDir` | 相对路径按配置目录解析；`run.mode=replay` 时 `replayDir` 必填 |
| `agent` | `name`(main/note/code/quiz/board) / `model` / `allowTools[]` / `denyTools[]` / `maxSteps` / `timeoutMs` | 工具名单去重且不可重叠；model 空 = 平台默认 |
| `metrics` | `taskSuccess\|toolSelection\|steps\|tokens\|judge` | 非空、不可重复 |
| `thresholds` | 仅 `taskSuccess` / `toolSelection`，value ∈ [0,1] | steps/tokens 仅报告；judge 用 `judge.minScore` 卡分 |
| `judge` | `enabled` / `model` / `baseUrl` / `apiKey` / `minScore`(0–5) / `maxCases` / `rubricPath` | 开启必须给 model+apiKey（apiKey 直接写）；baseUrl 留空 = 默认端点、非空必须 http(s)；关闭时 minScore=0 |
| `run` | `mode`(replay/live) / `concurrency` / `cacheDir` | replay=确定性回放（CI）；live=真实 app-ts |
| `live` | `baseUrl` / `path` / `uid` / `sessionIdPrefix` / `timeoutMs` / `headers{}` | 默认 `http://127.0.0.1:8000` + `/chat/ask/stream` + uid `990001`；X-Uid 不允许被 headers 覆盖 |
| `report` | `formats[]` / `dir` | 非空不重复；相对配置目录 |

### 加载语义

- **定位**：显式 `path` > `AGENT_EVAL_CONFIG` > 包内默认 `agent-eval.config.yaml`；
- **路径基准**：`dataset.path`、`dataset.replayDir`、`judge.rubricPath`、`run.cacheDir`、`report.dir` 一律相对**配置文件目录**解析；
- **严格校验**：未知字段/重复项/非法枚举/非法阈值/缺 replay 目录 → `AgentEvalConfigError`（`config_not_found` / `config_read_failed` / `config_parse_failed` / `config_invalid`），报错含字段路径；
- `normalizeAgentEvalConfig(raw, { configPath })` 是纯函数（不读文件），执行器/测试复用。

## golden 任务格式

`dataset/tasks.jsonl` 每行一个任务（`#` / `//` 注释与空行跳过；`dataset.format=json` 时为数组）：

```json
{
  "id": "agent-001",
  "agent": "main",
  "task": "在云盘里查找 RAG 分块策略相关的文档，总结要点并给出来源",
  "expect": {
    "tools": { "mustCall": ["vector_search"], "mustNotCall": ["web_search", "run_code"] },
    "artifacts": ["file"],
    "interaction": "clarify",
    "rules": ["text_non_empty", "must_cite_sources", "no_error", "max_tool_calls:3"],
    "judge": { "enabled": true, "points": ["结论附云盘来源"] }
  },
  "tags": ["cloud", "rag"],
  "notes": "可选的备注"
}
```

- `agent` 可省略（默认 `config.agent.name`）；`expect` 至少声明一项期望；
- `tools`：`mustCall`（**只认已完成调用**）/ `mustNotCall` / `allow`，字段内去重，`mustCall` 与 `mustNotCall` 不可重叠；
- `artifacts`：期望 artifact kind（`file` / `quiz` / `quiz_grading` / `academic_*`）；
- `interaction`：`clarify|confirm|form`（ask_user 的 interact 帧）；
- `rules` DSL：
  - `text_non_empty`、`no_error`、`must_cite_sources`、`has_interaction`
  - `text_contains:<子串>`、`text_not_contains:<子串>`
  - `artifact:<kind>`
  - `min_tool_calls:<n>`、`max_tool_calls:<n>`、`max_steps:<n>`（n 为正整数，按已完成调用计）
- 校验失败（重复 id、未知 agent/artifact/规则、空任务、工具重叠、空 expect、未知字段）→ `AgentEvalDatasetError`。

## replay 录制格式

```
<replayDir>/<caseId>.jsonl     # 一行一个 agent SSE 帧（SseFrame 的 JSON 形式）
```

- 帧类型沿用 `src/transport/sse.ts`（chunk/reasoning/step/sources/artifact/interact/delegate/plan/queue/reset/retry/usage/error/done）；
- live 执行时自动写回录制；CI 用 `readAgentRecording` 回放；
- `summarizeAgentRecording` 产出 `{ text, reasoning, toolCalls[], artifactKinds[], sourceCount, interactionKinds[], errors[], maxStep, hasDone, usage }`，断言只依赖摘要；
- caseId 只允许字母/数字/`._-`（防路径穿越）；缺/坏录制分别报 `replay_not_found` / `replay_parse_failed` / `replay_invalid`。

## 断言与指标

**断言**（每个 task 的 `expect`）：工具（mustCall/mustNotCall/allow）、artifact 子集、交互类型、规则 DSL；全部通过 = `passed`。

| 指标 | 定义 |
|---|---|
| `taskSuccess` | 断言全部通过的任务占比（含 bootstrap 95% CI） |
| `toolSelection` | 平均工具选择得分：mustCall 覆盖率 ×（无违规 ? 1 : 0） |
| `steps` | 平均最大 step 序号（报告，不参与 thresholds） |
| `tokens` | 平均 token 消耗（报告） |
| `judge` | 判分均值 0–5（`judge.minScore` 可卡门禁） |

**门禁**：`thresholds`（taskSuccess/toolSelection，实际 ≥ 阈值） + `judge.minScore`（需至少一个 judge case）。

**退出码**（CLI）：0 通过；1 任务/门禁失败；2 配置/数据集/运行异常。`--report-only` 强制 0。

## 两种模式

- **replay（默认，CI）**：读 `<replayDir>/<caseId>.jsonl` → 摘要 → 断言——**零 token、确定性**；
- **live（本地/夜间）**：POST 已运行 app-ts 的 `config.live.path`（SSE）→ 收集帧 → 自动录制 → 同一条断言/指标/judge 链路。需要 app-ts 及其依赖（AI 网关/Milvus/Mongo 等）可用。

## judge

- 独立 OpenAI 兼容端点（`judge.baseUrl` 留空 = `https://api.openai.com/v1`），`model/apiKey` 直接写；建议用与生成不同源的模型；
- 输入：任务 + `judge.points` 要点 + 最终回答 + 已完成工具 + 来源数 + errors；输出 JSON `{score, reason}`（截断 0–5）；
- 结果缓存 `<cacheDir>/judge-cache.jsonl`（model+prompt hash），重复跑不重复付费；
- `judge.maxCases` 限制送判条数；judge 失败只记 `judgeError`，不影响任务 passed。

## 成本控制

replay 零成本（CI 默认）；live 只在 prompt/工具/规则变更时跑；judge 有缓存 + `maxCases` 抽样；录制文件可入库复用。

## 报告与基线

- 每次运行写 `reports/agent-eval-report.{json,md}`（`report.formats` 控制）；
- `--baseline <json>` 读取基线报告（接受完整 report 或裸 metrics），Markdown 里输出各指标 delta；
- 建议把稳定版本报告另存为 `reports/baseline.json`（gitignore 已放行 `baseline*`）。

## CI

`.github/workflows/ci-app-ts.yml` 中有 "Agent quality eval (replay, opt-in)"：**只有 `dataset/replay/` 存在录制时才执行**（无录制跳过），不阻塞初始接入；live/judge 不进 CI（需真实服务与付费 key）。

## 目录约定

- 新任务直接追加 `dataset/tasks.jsonl`；新断言优先用现有规则 DSL，确实不够再扩 `evaluate.ts` + `dataset.ts`（两处同步）；
- 改 agent 提示词/工具白名单 → 跑 `--mode live` 重录受影响任务 → 提交 replay 录制 → replay 回归；
- 录制是数据文件，可在 PR 里 review diff（能看出轨迹/工具/回答变化）。
