# RAG 质量评估包（`test/rag-eval`）

> **状态：离线评估闭环已就绪**——指标纯函数、离线执行器、JSON/Markdown 报告、门禁、baseline 对比与 `npm run eval:rag` CLI（offline/record 双模式 + `--list`）均已实现，starter 数据集（语料/金标/说明入库）可直接跑。**入库 + 检索录制已统一到 `--mode record`，但尚未运行**（需要 PostgreSQL/pgvector + embedding 端点）：首次录制产出 `dataset/recordings/*.jsonl`（CRUD-RAG、录制、缓存、manifest 与报告为本地 artifact，不入库；**CI 不运行 eval/录制**）。judge 生成质量判分尚未接入执行器（`judge.enabled=true` 会显式报错），其余检索指标可用。2026-12 架构迁移后，**生产云盘入库也由 app-ts 完成**（app-cloud 解析全文 → 调 app-ts `/internal/rag/ingest`），评测入库与生产共用同一份 `SemanticChunker`/embedding 核心，口径一致。
>
> 指标口径对齐**已随 Python backend 删除的旧评估链路**（`app/test/eval`，见 git 历史）：`recall@k` / `precision@k` / `mrr@k` + LLM judge（0–5 分、hallucination 标记）+ `citation_accuracy`。本包把它移植到 app-ts 的云盘 RAG（`uploadUuid`/`chunkId`），并支持可配置的 k 集合、检索变体对比与门禁阈值。

## 文件

| 文件 | 作用 |
|---|---|
| `rag-eval.config.yaml` | **唯一评测配置**：数据集 / embedding / 评估库 / 检索变体 / 门禁 / 报告全部在此 |
| `docker-compose.yml` | **独立 pgvector 评估库**（端口 55432、独立 volume，只起 PG） |
| `docker/init/01-extensions.sql` | 评估库初始化（vector / pg_trgm 扩展） |
| `docker-compose.yml` 内 | 评估库账号/密码/端口全部直写（rager / rag_eval_pw / 55432），无需 .env |
| `run.ps1` / `run.sh` | 录制 + 离线评估（**不启动/停止数据库**；库需先手动启动；支持 `--skip-record`） |
| `src/config.ts` | 加载器：定位 → YAML 解析 → zod 严格校验 → 相对路径解析 |
| `config.test.ts` | 加载器单测（离线，覆盖定位优先级/路径/错误码/约束/默认值） |
| `src/embedding-cache.ts` | embedding 磁盘缓存（按 model + 文本寻址，避免重复计费） |
| `src/types.ts` | 数据契约：金标 case / 回放记录 / 入库清单 |
| `src/dataset.ts` | 金标集加载与校验（jsonl / json；`queryField` 可配置；case id 唯一） |
| `src/recordings.ts` | 回放文件 I/O：逐 case append + 原子重写 + `<variant>.meta.json` 配置指纹 + 断点续录/旧文件归档 |
| `src/rag-runtime.ts` | live 运行时：PostgreSQL 连接 + 专用表 + embedding 网关（含表名安全校验、rerank 开关切换） |
| `src/ingest.ts` | **入库**：`dataset/corpus/**` → 解析 → 切块/embedding → 评估表，并写 `dataset/manifest.json` |
| `src/retrieve.ts` | **检索录制**：金标 case × 检索变体 → `RAGService.search` → 立即 append 回放；支持断点续录、15s 心跳日志、失败重跑 |
| `src/metrics.ts` | 指标纯函数：recall/hitRate/mrr/ndcg/precision/map（top-K、文档级去重）与门禁判定 |
| `src/runner.ts` | 离线执行器：读回放 → 逐 case 指标 → 变体/k 汇总 + 分组指标 → 门禁 |
| `src/concurrency.ts` | 有界并发执行器（结果保序、单项超时/异常隔离） |
| `src/stats.ts` | 分位数 / case 级 bootstrap 置信区间（确定性种子） |
| `src/log.ts` | 进度心跳（默认 15s/2% 双阈值）与耗时格式化；stderr + `reports/record.log` |
| `src/generation.ts` | 可选生成评测：OpenAI 兼容 chat/completions 生成答案 + 拒答判定 |
| `src/generation-metrics.ts` | 生成质量/拒答/上下文覆盖指标（离线纯函数） |
| `src/text-metrics.ts` | 中文友好的 bigram F1 / ROUGE-L / 要点覆盖 / 关键词命中 |
| `src/report.ts` | 报告构建与输出（JSON + Markdown，写入 `report.dir`）：含分组指标、bootstrap CI、延迟 p50/p95；`--baseline` 时附逐变体/逐指标 delta；每次运行追加 `reports/history.jsonl` |
| `metrics.test.ts` / `runner.test.ts` / `report.test.ts` | 指标、执行器、报告（分组/CI/延迟）的离线单测（临时目录造配置/回放） |
| `concurrency.test.ts` / `stats.test.ts` | 并发上限/保序/超时隔离、分位数与 bootstrap CI 单测 |
| `src/cli.ts` | CLI 实现（可单测）：参数解析、offline/record 分发、`--variant`/`--only` 过滤、baseline、统一退出码 |
| `cli.test.ts` | CLI 单测：offline 门禁/过滤/`--list`/baseline、record 前置与失败统计（注入录制器，不连库） |
| `../../scripts/rag-eval.ts` | 薄进程入口：`npm run eval:rag`（参数解析与模式分发在 `cli.ts`） |
| `dataset/corpus/*.md` | starter 语料（6 篇中文文档：切块/embedding/检索/rerank/评测/云盘管道） |
| `dataset/cloud-drive.jsonl` | starter 金标集（16 条 case：15 检索 + 1 纯生成） |
| `dataset/README.md` | 数据集说明、一致性约定、替换为真实/公开数据集的方法 |
| `dataset-consistency.test.ts` | 数据集一致性守护（金标 uploadUuid ↔ corpus 路径） |
| `dataset/` | 金标集 + 语料 + 回放 + manifest（见下方契约） |
| `reports/` | 运行报告输出（生成物，不入库；baseline 仅本地/CI artifact 使用） |

## 唯一配置

所有参数都在 `rag-eval.config.yaml`：数据集、embedding、评估库 `storage`、检索变体、门禁、报告目录。
默认口径 = **CRUD-RAG + 本地 Ollama bge-m3 + docker 评估库**；切生产基线（text-embedding-v4 + rerank）
或 starter 数据集时，只改该文件顶部的 `dataset` / `embedding` / `variants`，不需要额外 `--config`。

## 配置字段（`rag-eval.config.yaml`）

| 段 | 关键字段 | 约束 |
|---|---|---|
| 根 | `version` | 必须为 `1`；未知字段直接报错 |
| `dataset` | `path` / `format`（jsonl 或 json）/ `queryField` / `recordingsDir` | 相对路径按配置文件目录解析；`run.mode=offline` 时 `recordingsDir` 必填 |
| `embedding` | `model` / `dimension` / `baseUrl` / `apiKey` / `cacheDir` | `model` 空 = 复用生产模型；`dimension` 0 = 探测，>0 时探测不一致报错；`baseUrl`+`apiKey` 成对（留空 = 复用 AI 网关），自定义网关必须显式 `model` |
| `storage` | `host` / `port` / `database` / `user` / `password` / `ssl` / `tlsRootCert` / `tlsServerName` / `poolMax` / `connectionTimeoutMs` / `statementTimeoutMs` | **可选**：不填 = 复用 app-ts `config.postgres`；填了则只影响评测连接（推荐指向 docker-compose 的独立评估库）。所有参数（含密码）直接写 YAML，不依赖环境变量 |
| `retrieval` | `k[]` / `defaultK` / `variants[]` | k 为正整数、不可重复，加载后升序；variant `id` 唯一，`rerank`/`hybrid` 默认 false |
| `metrics` | `recall` / `hitRate` / `mrr` / `ndcg` / `precision` / `map` | 非空、不可重复；`map` = AP@K（平均精度） |
| `generation` | `enabled` / `model` / `baseUrl` / `apiKey` / `maxContextChars` / `maxTokens` / `temperature` / `timeoutMs` | 可选；开启后 record 会用检索上下文调用 LLM 生成答案并写回放。`enabled=true` 必须给 `model`；`baseUrl+apiKey` 成对；留空 = 复用 AI 网关。当前配置默认开启本地 `qwen3.5:4b` |
| `thresholds` | `<metric>@<k>`: 0–1 | 必须引用已声明的指标与 k；空对象 = 只出报告不卡门禁。当前唯一配置填了首版临时下限（recall@5=0.60 / map@5=0.35 / ndcg@10=0.50），跑出基线后按 CI 下限调整 |
| `judge` | `enabled` / `model` / `baseUrl` / `apiKey` / `maxCases` / `minScore` / `rubricPath` | 开启必须给 `model` + `apiKey`；`baseUrl` 默认 OpenAI 兼容端点；`minScore` ∈ [0,5]，仅在开启时允许非 0 |
| `run` | `mode`（offline 或 live）/ `concurrency` / `ingestConcurrency` / `timeoutMs` | `concurrency` = 检索录制 case 级并发；`ingestConcurrency` = 入库文件级并发；`timeoutMs` = 单 case 超时（0 = 不限）；变体之间仍串行 |
| `report` | `formats[]` / `dir` | 非空且不重复 |

## 加载语义

- **定位优先级**：显式 `loadRagEvalConfig({ path })` > 环境变量 `RAG_EVAL_CONFIG` > 包内默认 `rag-eval.config.yaml`。
- **相对路径基准**：`dataset.path`、`dataset.recordingsDir`、`judge.rubricPath`、`report.dir` 一律相对**配置文件所在目录**解析（不按进程 cwd 猜）。
- **严格校验、不静默兜底**：未知字段/重复项/非法枚举/非法阈值/offline 缺回放目录 → 抛 `RagEvalConfigError`；错误码 `config_not_found` / `config_read_failed` / `config_parse_failed` / `config_invalid`，报错含文件路径与字段路径。
- **不检查数据集文件存在性**：加载器只做配置校验；数据集/回放文件由执行器在运行时校验（便于在任意机器/CI 上单测配置）。
- **纯函数入口**：`normalizeRagEvalConfig(raw, { configPath })` 不读文件，供执行器/单测复用。

## embedding 配置（评估口径）

唯一配置当前固定为**本地 Ollama bge-m3**（离线可跑）；切换口径只改同一个 YAML 的 `embedding` 段：

```yaml
embedding:
  model: bge-m3                 # 生产基线：留空 = 复用 app-ts 生产模型（text-embedding-v4）
  dimension: 1024               # 探测值；换模型时保持 0 或改成探测值
  baseUrl: http://127.0.0.1:11434/v1   # 生产基线：留空 = 复用 AI 网关
  apiKey: ollama                # 生产基线：留空（网关 Key 由 app-ts 配置提供）
  cacheDir: ./dataset/crud-rag/.cache/embeddings
```

> 切生产基线：把 `model/baseUrl/apiKey` 清空，并在 `retrieval.variants` 加回 `dense-rerank`（需网关可达）。

- 入库时把实际使用的 `{model, dimension}` 写入 `dataset/manifest.json` 的 `embedding` 字段，报告/复现可追溯口径。
- 换模型/维度 = 不同向量空间：评估表（`cloud_drive_chunks_eval`）需 `reset` 重灌；生产 `cloud_drive_chunks` 仍由 app-ts 生产配置决定（红线不变）。
- 评测与生产共用同一份 `GatewayEmbeddings`/pgvector schema 代码；评测仅通过独立表 + 可选 override 隔离。

## 独立 pgvector 评估库（Docker Compose）

评测需要可写的 PostgreSQL(pgvector) 来建独立评估表（`cloud_drive_chunks_eval`），
不要复用生产库。`test/rag-eval/docker-compose.yml` 起一个只监听 `127.0.0.1:55432`
的评估库（独立 volume `mindbase_rag_eval_pgdata`），与仓库根 compose 解耦：

```bash
cd app-ts/test/rag-eval
docker compose -f docker-compose.yml up -d
docker compose -f docker-compose.yml ps      # 等 healthy
```

评估库的账号/密码/端口（`rager` / `rag_eval_pw` / `55432`）直接写死在
`docker-compose.yml` 与评测 YAML 的 `storage` 段里，不需要 `.env`、也不读环境变量。

`rag-eval.config.yaml` 的 `storage` 段已内置指向它：

```yaml
storage:
  host: 127.0.0.1
  port: 55432
  database: rag_eval
  user: rager
  password: rag_eval_pw     # 本地评估库专用，直接写配置文件
  ssl: false
```

评估库需要**你手动启动**（`run.ps1` / `run.sh` 不会启动或停止任何容器）：

```bash
# 1) 手动启动评估库
cd app-ts/test/rag-eval
docker compose -f docker-compose.yml up -d

# 2) 录制 + 离线评估
cd ../..
./test/rag-eval/run.ps1                  # 入库+录制 -> 离线评估（唯一配置）
./test/rag-eval/run.ps1 -SkipRecord      # 只跑离线评估（已有 recordings）
./test/rag-eval/run.sh                   # Git Bash / Linux
```

注意：评估库是**一次性/可丢弃**数据；`docker compose down -v` 会连同向量一起删除，
下次 `--mode record` 会重新入库。生产 PostgreSQL(`mind_base_ts`) 与生产表不受影响。

## 并发、超时与进度日志

`--mode record` 的两个阶段都可以并发（由唯一配置的 `run` 段控制）：

| 配置 | 作用 | 说明 |
|---|---|---|
| `run.concurrency` | 检索录制时同时在飞的 case 数 | 变体之间仍串行（rerank 开关是全局的）；建议不超过 `storage.poolMax` |
| `run.ingestConcurrency` | 入库时同时处理的文件数 | 单文件内部 chunk embedding 仍受 app-ts `embedding.concurrency`（默认 2）约束 |
| `run.timeoutMs` | 单个检索 case 超时（0 = 不限制） | 超时按“失败 case”记录，不中断整轮 |

运行时写 stderr 进度（含已完成/总数、失败数、用时、预计剩余），录制结束打印每个变体的
`cases/failed/用时/回放路径`；耗时接近超时的慢查询会单独告警（最多 5 条，避免刷屏）。
回放文件新增可选 `durationMs`，离线报告据此输出每个变体的延迟 p50/p95。
退出码/CLI stdout 摘要保持不变。

## 生成质量 / 拒答 / 成本（可选）

当前唯一配置已开启本地生成（`generation.enabled=true`，模型 `qwen3.5:4b`，`baseUrl=http://127.0.0.1:11434/v1`）；**上下文成本与覆盖率始终记录**：

- 录制裁剪时始终写入 `contextChars`（拼进生成 prompt 的上下文字符数）和 `contextRecall`（expectedAnswerPoints 被上下文覆盖的比例）
- 开启生成后，额外写入 `answer` / `promptTokens` / `completionTokens`；离线报告新增：
  - `answerF1`（字符 bigram F1，中文友好）、`answerRougeL`
  - `answerPointCoverage`（答案对金标要点的覆盖）
  - `negativeKeywordFree`（答案不含金标禁止词的比例；幻觉代理）
  - `refusalAccuracy` / `falseRefusalRate`（负例拒答率 / 可回答 case 误拒答率）
  - `cost`：上下文均值/p50/p95 字符数、prompt/completion tokens 总量

开启本地 Ollama（先 `ollama pull qwen3.5:4b`）：

```yaml
generation:
  enabled: true
  model: qwen3.5:4b
  baseUrl: http://127.0.0.1:11434/v1
  apiKey: ollama
```

> 生成答案只用于评测，不进入生产链路；生成失败会写 `answerError`，不影响检索录制。
> 负例（`answerable: false`）检索指标跳过，仅用于拒答/成本统计。

## 成本控制（embedding 很贵时的办法）

按 token 计费的 embedding 是评测最贵的一环。本包默认已内置三层省钱机制：

1. **离线回放（最省）**：`run.mode=offline` 只读 `dataset/recordings/*.jsonl` 算指标——**零 embedding、零向量库**。live 只跑一次（首次/语料或模型变更时），录制结果不提交仓库（本地 artifact 保存），**CI 不运行 eval/离线回放**。
2. **embedding 磁盘缓存（默认开启）**：`embedding.cacheDir`（默认 `dataset/.cache/embeddings`），按 `sha256(model + 文本)` 寻址。同一文本只真实调用一次；重复 ingest、多个检索变体（query embedding 相同）全部命中。缓存按模型分文件，换模型不会串用旧向量；目录已 gitignore。
3. **增量入库**：`ingestCorpus` 默认先比对 `dataset/manifest.json` 指纹（文件正文哈希 + 切块参数 + embedding 模型/维度 + 表名/uid）。全部一致 → 返回 `skipped: true`，**不调 embedding、不连 PostgreSQL**；仅语料变化时重灌，`force/reset` 可强制。

进一步降低成本：

| 手段 | 说明 |
|---|---|
| 语料子集 | 只入库「正例 + 难负例」相关文档，不要整份 BEIR（5k 文档 ≈ 数十万 token）；指标按子集口径报告 |
| 本地 embedding 服务 | 把 `embedding.baseUrl/apiKey/model` 指向自建 OpenAI 兼容端点（Xinference / TEI / vLLM + bge-m3、bge-small-zh 等）→ 零按次成本；⚠️ 与生产模型不同时只做相对对比，不能与生产绝对指标混用 |
| judge 抽样 | `judge.maxCases` 限制送判条数；judge 结果按 case 缓存（后续可加） |
| 分批/少跑 | 先离线回放验证指标管线，确认无误再跑 live；报告记录 manifest 的 model/dimension，避免“模型换了还在比” |

> 粗估：中文按 `tokens ≈ 字符数 / 1.5`；1 万 chunk × 250 字符 ≈ 167 万 token（按所选模型单价计）。缓存命中后这部分为 0。

## judge 配置（apiKey + model 显式指定）

判分是**独立端点**，不与系统被测模型共用网关凭证（避免同源偏差），因此 `apiKey` 与 `model` 都在本配置文件里给出：

```yaml
judge:
  enabled: true
  model: gpt-4o-mini                    # OpenAI 兼容 chat/completions 的 model 名
  baseUrl: https://api.openai.com/v1    # 留空 = 该默认值；可换任意 OpenAI 兼容端点
  apiKey: sk-xxxx                       # 直接填写判分专用 Key（字面量）
```

- **校验规则**：`enabled=true` 时 `model` 与 `apiKey` 必填；`baseUrl` 必须是 http(s) URL；未开启时允许预填（便于本地先配好再开）。
- **密钥写法**：`apiKey` / `baseUrl` 均为**字面量直写**，不做环境变量占位符替换（写什么用什么）。
- **本地密钥**：真实 Key 直接写在配置里即可，但**不要提交**；建议复制一份 `rag-eval.config.local.yaml`（已加入 `.gitignore`）填写，再用 `RAG_EVAL_CONFIG` 指向它。
- **判分口径**（尚未接入执行器，对齐旧 `judge.py`）：0–5 分 + `hallucinated` 标记；`minScore` 是门禁最低平均分（0 = 只记录不卡门禁）。开启判分时执行器会显式报错，避免静默忽略配置。

## 测试集（starter 数据集，已就绪）

`dataset/` 下已放入一套**自建 starter 数据集**（不是公开基准），用于本地跑通链路：

- `dataset/corpus/`：6 篇中文文档（RAG 切块 / embedding / 检索 / rerank / 评测 / 云盘向量化管道），每篇 600~1200 字；
- `dataset/cloud-drive.jsonl`：16 条金标 case（15 条检索断言 + 1 条纯生成判分），含跨文档 case 与 `expectedAnswerPoints`；
- `uploadUuid` 由相对路径确定性派生（`eval-` + sha256 前 24 hex），重灌不变；
- `dataset-consistency.test.ts` 在本地守护：金标引用的文档必须存在、uploadUuid 必须可派生、case id 唯一。

```bash
npx vitest run test/rag-eval        # 配置 + 数据集一致性（离线）
```

**替换为真实数据**（详见 [dataset/README.md](dataset/README.md)）：

| 来源 | 用途 | 做法 |
|---|---|---|
| 内部真实云盘 query（人工标注） | **产品门禁** | 采样 100–200 条 query，2 人标注 + 仲裁，保留 expected uploadUuid |
| 公开中文检索集（T2Retrieval / DuRetrieval，C-MTEB） | 检索能力对比 | 抽 100–200 case，corpus 转 `corpus/*.md`，qrels 映射 expected + grade |
| 合成扩量 | 回归补充 | 从已入库 chunk 反向生成 query，人工抽检；不单独作为可信结论 |

> 公开集看趋势，内部集当门禁；两者报告分开。替换后先跑 `npx vitest run test/rag-eval` 校验一致性。

## 数据契约

**金标准 case（`dataset.path`，jsonl 每行一条 / json 数组）**

```json
{
  "id": "q-001",
  "query": "云盘文档里 RAG 的分块策略是什么",
  "category": "single_doc",
  "expected": [
    { "uploadUuid": "eval-<sha256 前 24 hex>", "chunkId": "可选，仅诊断", "grade": 2 }
  ],
  "uploadUuids": ["可选：限定检索范围"],
  "expectedAnswerPoints": ["按语义边界分块", "目标 750 字、最大 900 字"],
  "negativeKeywords": ["视频", "B 站"],
  "tags": ["chunking"]
}
```

- retrieval 指标只看 `expected`；`grade` 1–3 用于 nDCG，缺省视为 1；binary 指标只看是否命中。
- `uploadUuid` 由入库模块按语料相对路径确定性派生（`eval-` + sha256 前 24 hex），重灌不变；`chunkId` 含 version，**不要用于指标匹配**。
- judge 用 `expectedAnswerPoints` / `negativeKeywords`；两者缺省时 judge 跳过该 case（后续实现）。

**入库清单（`dataset/manifest.json`）**：入库成功后自动生成，记录 `file` → `uploadUuid` / `title` / `chunks` / `mime`，供金标集与回放核对。

**离线检索回放（`<recordingsDir>/<variant.id>.jsonl`）**

```json
{ "caseId": "q-001", "query": "……", "documents": [
  { "chunkId": "eval-...:1735...:0", "uploadUuid": "eval-...", "score": 0.83, "text": "截断正文" }
] }
```

- `documents` 按检索排名顺序；同一 case 缺失回放 = 该 case 检索为空（报告记录为未覆盖）。
- 单个 case 检索失败时该行带 `error` 字段，其余 case 继续录制。

## live 录制：入库与检索录制（`--mode record`）

### 数据流

```
生产：app-cloud 解析全文（Mongo）→ app-ts /internal/rag/ingest → SemanticChunker → embedding → PostgreSQL cloud_drive_chunks
评测：dataset/corpus/** → parseDocument → 共享入库核心（src/rag/ingestion.ts）→ 评估表 cloud_drive_chunks_eval
  → dataset/manifest.json（file → uploadUuid）
  → retrieve.ts：金标 case × 检索变体 → RAGService.search（over-recall + rerank）
  → dataset/recordings/<variant>.jsonl（不入库；本地/CI artifact 保存）
```

### 模块与安全约束

- **专用表**：`rag-runtime.ts` 默认 `<生产表>_eval`，并拒绝与生产表同名；`reset` 只清空评估表。
- **专用 uid**：默认 `990001`（uid 为 bigint，必须是正整数字符串）。
- **rerank 变体**：`retrieve.ts` 通过 `withRerankEnabled` 临时切换全局 `config.rerank.enabled`，串行执行、finally 恢复。
- **hybrid 变体**：pgvector 路径只做 dense 检索，不支持 hybrid/BM25（Milvus 已退役）；live 运行时选 hybrid 变体会直接报错（后续再评估）。
- **入库幂等**：共享入库核心（`src/rag/ingestion.ts` 的 `ingestCloudDocument`）对同一 `uploadUuid` 原子替换旧版本，重复跑不产生重复 chunk；`reset=true` 仅用于清掉已从语料删除的文件。
- **口径一致**：2026-12 起生产入库与评测入库都走 app-ts 的同一份切块/embedding 核心（`src/rag/ingestion.ts`）；差异仅在正文来源（生产 = app-cloud 解析的 PDF/Office/OCR 全文；评测 = `dataset/corpus/` 本地文档经 doc-parser）。评测指标因此可直接对齐生产检索行为。
- **注意**：生产入口是 app-ts 内部 API `/internal/rag/ingest`（apikey 守卫），评测不走 HTTP、直接调用共享入库核心并写入独立 `cloud_drive_chunks_eval` 表。

### 调用方式（`npm run eval:rag -- --mode record` 一条命令完成入库 + 录制）

```bash
cd app-ts
npm run eval:rag -- --mode record                       # 增量入库（manifest 指纹命中则跳过 embedding）→ 录制全部变体
npm run eval:rag -- --mode record --force               # 强制重灌语料 + 归档旧回放并重录
npm run eval:rag -- --mode record --variant dense --only q-001,q-002
node --import tsx scripts/rag-eval.ts --mode record     # 不依赖 npm script 的直接运行方式
```

record 模式按以下顺序执行，任一步失败都会以退出码 2 结束并给出可操作提示：

1. 配置切到 `run.mode=live`（CLI 的 `--mode` 覆盖配置文件里的 `run.mode`）；
2. `ingestCorpus`：解析 `dataset/corpus/**` → 切块/embedding → 评估向量表（默认 `<生产表>_eval`），
   并写 `dataset/manifest.json`；`--force` 透传给入库器；
3. `retrieveRecordings`：金标 case × 变体调 `RAGService.search`，**每个 case 完成即 append** 到 `dataset/recordings/<variant>.jsonl`；变体结束按金标顺序原子重写；同时维护 `<variant>.meta.json` 支持断点续录；
4. 打印每个变体的 `cases/failed/path`；存在失败 case 时退出码 1（回放行带 `error` 字段，指标按未命中计）。

前置条件：PostgreSQL 17 + pgvector 可达（评估配置 `storage` 段，未配置时回落到 `config.postgres`；
启动方式见上文「独立 pgvector 评估库」）、embedding 网关可用（`AI_GATEWAY__*` 或
`embedding.baseUrl/apiKey` 成对配置；本地离线可用 Ollama bge-m3）、`dataset/corpus/` 非空。
hybrid 变体暂不支持录制（pgvector 路径只做 dense 检索），配置了 `hybrid: true` 会在入库前直接拒绝。

也可按模块调用（离线指标同样由 CLI 封装）：

```ts
const config = loadRagEvalConfig();          // run.mode=live
await ingestCorpus({ config });              // 解析+入库+写 manifest
await retrieveRecordings({ config });        // 录制 dataset/recordings/*.jsonl
```

## 运行（CLI）

```bash
cd app-ts
npm run eval:rag                                  # offline（默认）：读 dataset/recordings/*.jsonl → 指标/门禁/报告
npm run eval:rag -- --config /abs/custom.yaml     # 换配置
npm run eval:rag -- --list                        # 列出金标 case、检索变体与各变体回放是否存在
npm run eval:rag -- --variant dense --only q-001,q-002
npm run eval:rag -- --baseline test/rag-eval/reports/baseline.json   # 与基线报告对比
npm run eval:rag -- --report-only                 # 只出报告，门禁未通过也返回 0
npm run eval:rag -- --mode record                 # 入库 + 录制回放（需要 PostgreSQL/pgvector + embedding 网关）
npm run eval:rag -- --mode record --force         # 强制重灌语料 + 归档旧回放后重新录制

# 直接运行（不依赖 npm script；Node 22.17+ 的 --import 加载 tsx）
node --import tsx scripts/rag-eval.ts --help
node --import tsx scripts/rag-eval.ts --mode record
node --import tsx scripts/rag-eval.ts --baseline test/rag-eval/reports/baseline.json

npx vitest run test/rag-eval                      # 本包单测（配置/数据集一致性/指标/执行器/报告/CLI）
```

**选项**（`cli.ts` 解析，未知参数/未知变体/未知 case 一律退出码 2）：

| 选项 | 说明 |
|---|---|
| `--config <path>` | 指定 `rag-eval.config.yaml`（缺省 `RAG_EVAL_CONFIG` / 包内默认） |
| `--mode offline\|record` | `offline`（默认）读回放算指标；`record` 入库并录制回放（覆盖配置 `run.mode`） |
| `--variant <id,id>` | 只评估/录制指定变体（逗号分隔，缺省全部） |
| `--only <caseId,...>` | 只评估/录制指定金标 case（逗号分隔，缺省全部） |
| `--baseline <json>` | offline 下与基线报告（既往 `rag-eval-report.json`）对比，写入 JSON delta 与 Markdown「与基线对比」段 |
| `--report-only` | offline 下只出报告，不因门禁未通过返回非 0 |
| `--list` | 打印金标 case（id + query 摘要）、变体与各变体回放文件是否存在，退出码 0 |
| `--force` | record 下强制重灌语料并重录（忽略 manifest 与断点续录；旧回放归档为 `.stale-*`） |
| `--help` | 显示用法与退出码 |

- **前置（offline）**：`dataset/recordings/<variant>.jsonl` 已由 record 模式在本地/CI artifact 生成；缺失时 CLI 提示
  「先运行 `eval:rag --mode record`」并以退出码 2 结束。
- **退出码**：`0` 通过/成功；`1` 门禁未通过或录制存在失败 case；`2` 参数/配置/数据集/回放/前置错误（含 record 缺 PostgreSQL/pgvector 或 embedding 网关）。
- **报告**：写到 `report.dir`（默认 `test/rag-eval/reports/`）：`rag-eval-report.json` + `rag-eval-report.md`；每次运行再追加 `history.jsonl`（趋势），录制日志在 `record.log`。
  基线对比只读取既往报告的 `schemaVersion` / `generatedAt` / `variants[].metrics`，不参与门禁。
- **离线**：offline 全程不连 PostgreSQL、不调 embedding/rerank，可在本机直接跑；**CI 不执行 `npm run eval:rag`**。

## 指标与门禁口径

| 指标 | 口径 |
|---|---|
| `recall@k` | 命中金标文档数 / 金标文档数 |
| `hitRate@k` | top-k 是否命中任意金标文档（0/1） |
| `mrr@k` | 1 / 首个命中排名；未命中为 0 |
| `ndcg@k` | DCG@k / IDCG@k，相关度取 `expected.grade`（缺省 1，1~3 级） |
| `precision@k` | 命中金标文档数 / k |
| `map@k` | 平均精度 AP@k = Σ(命中位置 i 的 precision@i) / min(金标数, k) |

- **文档级**：检索排名先按 `uploadUuid` 去重（首次出现位置即排名），同一文档多个 chunk 不重复计分。
- **分组指标**：报告额外按「金标文档数（1 / 2 / 3+）」和「金标分类（category）」拆分每个变体的指标，避免 1-doc 简单题掩盖多文档/长文档问题。
- **置信区间**：对每个变体每个指标做 case 级 bootstrap（1000 次重采样，95%），报告 JSON 的 `confidence` 与 Markdown 的「指标置信区间」段；固定种子保证可复现。
- **延迟**：回放文件记录 `durationMs`（检索）/`generationMs`（生成），报告输出每个变体的 mean/p50/p95；旧回放没有该字段时该段为空。
- **断点续录**：每个 case 完成立即 append；重启录指纹一致时自动跳过已完成 case，失败记录与损坏行会剔除重跑；配置/数据集/模型变化时旧回放归档为 `.stale-*`。
- **覆盖度**：缺失回放、回放行带 `error` 的 case 按未命中计分，并在报告「覆盖度」单独计数；`expected` 为空的 case 只做生成判分，不参与检索指标。
- **门禁**：`thresholds: { <metric>@<k>: 0–1 }` 对**每个检索变体**分别核对，全部达标才算通过；未配置门禁只出报告。当前配置的阈值是首版临时下限，跑出第一份报告后请按 CI 下限收紧，不要直接当生产门禁。
- **judge**：`judge.enabled=true` 时执行器显式报错（判分未接入），避免静默忽略配置的门禁。

## 后续步骤

1. ✅ 金标准集 `dataset/cloud-drive.jsonl` + 语料 `dataset/corpus/` 已就绪（starter）；首次 `--mode record` 录制待跑（运行一次后提交 manifest 与 recordings）；
2. ✅ 指标纯函数（recall/hitRate/mrr/ndcg/precision + 逐 case 命中明细）与单测；
3. ✅ 离线执行器：读回放 → 计算 → 汇总 → 门禁 → 报告（`npm run eval:rag`）；
4. ✅ 报告（json/markdown）、门禁退出码与 `--baseline` 历史对比；
5. judge 生成质量判分：0–5 分 + hallucination 标记 + citation accuracy（对齐旧 `judge.py` 的 rubric），并接入 `judge.minScore` 门禁。**当前已提供 generation 启发式指标**（F1/ROUGE-L/要点覆盖/拒答/禁止词），judge 仍未接入；
6. ✅ 本地离线回放/报告归档（CI 不运行 eval）。

## CRUD-RAG 公开数据集（本地）

仓库自带的是 6 篇 starter 语料；如需更大规模的中文评测集，可先用 CRUD-RAG：

- 数据准备（入本地 ignored 目录，不入库）：
  `npx tsx scripts/import-crud-rag.ts --input <split_merged.json> --out test/rag-eval/dataset/crud-rag`
- 唯一评测配置：`test/rag-eval/rag-eval.config.yaml`（默认指向 CRUD-RAG 语料；**4,394 条检索 QA + 30 条负例**；录制在 `dataset/crud-rag/`，报告在 `test/rag-eval/reports/`）
- 负例（`answerable:false`）不参与检索指标，用于拒答/误答评估（需开启 `generation.enabled`）
- 生成录制后：`npm run eval:rag`（默认就是该配置）
