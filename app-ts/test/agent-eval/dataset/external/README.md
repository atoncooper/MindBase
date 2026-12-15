# 外部通用 Agent 测试集（本地）

下载到 `app-ts/test/agent-eval/dataset/external/`，该目录被 `.gitignore` 忽略，不提交。
总计约 **34.6 MB**（限制 500 MB 内）。

| Suite | 版本/commit | 内容 | 约大小 | License |
|---|---|---|---|---|
| BFCL v4 | PyPI `bfcl-eval==2026.3.23`（官方 gorilla commit `6ea57973c7a6097fd7c5915698c54c17c5b1b6c8` 的 `bfcl_eval/`） | `data/BFCL_v4_*.json`、`possible_answer/`、multi-turn/memory/web-search 支持数据 | 11.7 MB | 以官方 repo 为准 |
| τ²-bench | repo commit `d92229001ad574251e4696545abcae1e74c3edaf` | airline/retail/telecom 的 tasks/db/policy/split + task_subsets | 22.4 MB | 见 `LICENSE` |
| AgentDojo | repo commit `089ed468cf3ed0322acc66b0211f26d9d90dbf60` | `src/agentdojo/data` + 默认任务套件 + attacks | 0.6 MB | 见 `LICENSE` |

## 来源
- BFCL: https://github.com/ShishirPatil/gorilla / https://pypi.org/project/bfcl-eval/
- τ²-bench: https://github.com/sierra-research/tau2-bench
- AgentDojo: https://github.com/ethz-spylab/agentdojo

## 说明
- 这是**原始 benchmark 数据**，尚未转换成 `agent-eval` 的 `tasks.jsonl` 格式。
- 转换需要按各自协议适配工具/环境；BFCL/τ²/AgentDojo 的工具接口与 MindBase 不同，不能直接当产品任务集。
- GAIA 需要 HuggingFace 登录且 test 答案不公开，未下载；SWE-bench/OSWorld 等环境过重，未纳入这批最小通用集。
- 重下载/更新时以官方 repo commit 为准；评测报告中必须记录 commit。
