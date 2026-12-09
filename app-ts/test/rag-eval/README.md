# RAG 质量评估包（`test/rag-eval`）

> **状态：阶段 2（入库 + 检索录制）代码已写、尚未运行。** 2026-12 架构迁移后，**生产云盘入库也由 app-ts 完成**（app-cloud 解析全文 → 调 app-ts `/internal/rag/ingest`），评测入库与生产共用同一份 `SemanticChunker`/embedding 核心，口径一致；后续：指标纯函数 → 执行器/CLI → 报告与门禁 → judge → CI。
>
> 指标口径对齐**已随 Python backend 删除的旧评估链路**（`app/test/eval`，见 git 历史）：`recall@k` / `precision@k` / `mrr@k` + LLM judge（0–5 分、hallucination 标记）+ `citation_accuracy`。本包把它移植到 app-ts 的云盘 RAG（`uploadUuid`/`chunkId`），并支持可配置的 k 集合、检索变体对比与门禁阈值。

## 文件

| 文件 | 作用 |
|---|---|
| `rag-eval.config.yaml` | 唯一权威配置（注释即文档） |
| `config.ts` | 加载器：定位 → YAML 解析 → zod 严格校验 → 相对路径解析 |
| `config.test.ts` | 加载器单测（离线，覆盖定位优先级/路径/错误码/约束/默认值） |
| `types.ts` | 数据契约：金标 case / 回放记录 / 入库清单 |
| `dataset.ts` | 金标集加载与校验（jsonl / json；`queryField` 可配置；case id 唯一） |
| `recordings.ts` | 离线回放文件读写（`<recordingsDir>/<variant>.jsonl`） |
| `rag-runtime.ts` | live 运行时：Milvus 连接 + 专用 collection + embedding 网关（含 collection 安全校验、rerank 开关切换） |
| `ingest.ts` | **入库**：`dataset/corpus/**` → 解析 → 切块/embedding → 评估 collection，并写 `dataset/manifest.json` |
| `retrieve.ts` | **检索录制**：金标 case × 检索变体 → `RAGService.search` → 写回放文件 |
| `dataset/` | 金标集 + 语料 + 回放 + manifest（见下方契约） |
| `reports/` | 运行报告输出（`.gitignore` 忽略生成物；`baseline*` 可入库作历史锚点） |

## 配置字段（`rag-eval.config.yaml`）

| 段 | 关键字段 | 约束 |
|---|---|---|
| 根 | `version` | 必须为 `1`；未知字段直接报错 |
| `dataset` | `path` / `format`（jsonl 或 json）/ `queryField` / `recordingsDir` | 相对路径按配置文件目录解析；`run.mode=offline` 时 `recordingsDir` 必填 |
| `embedding` | `model` / `dimension` / `baseUrl` / `apiKey` / `cacheDir` | `model` 空 = 复用生产模型；`dimension` 0 = 探测，>0 时探测不一致报错；`baseUrl`+`apiKey` 成对（留空 = 复用 AI 网关），自定义网关必须显式 `model` |
| `retrieval` | `k[]` / `defaultK` / `variants[]` | k 为正整数、不可重复，加载后升序；variant `id` 唯一，`rerank`/`hybrid` 默认 false |
| `metrics` | `recall` / `hitRate` / `mrr` / `ndcg` / `precision` | 非空、不可重复 |
| `thresholds` | `<metric>@<k>`: 0–1 | 必须引用已声明的指标与 k；空对象 = 只出报告不卡门禁 |
| `judge` | `enabled` / `model` / `baseUrl` / `apiKey` / `maxCases` / `minScore` / `rubricPath` | 开启必须给 `model` + `apiKey`；`baseUrl` 默认 OpenAI 兼容端点；`minScore` ∈ [0,5]，仅在开启时允许非 0 |
| `run` | `mode`（offline 或 live）/ `concurrency` / `timeoutMs` | offline 读回放（CI 确定性）；live 直连 RAGService |
| `report` | `formats[]` / `dir` | 非空且不重复 |

## 加载语义

- **定位优先级**：显式 `loadRagEvalConfig({ path })` > 环境变量 `RAG_EVAL_CONFIG` > 包内默认 `rag-eval.config.yaml`。
- **相对路径基准**：`dataset.path`、`dataset.recordingsDir`、`judge.rubricPath`、`report.dir` 一律相对**配置文件所在目录**解析（不按进程 cwd 猜）。
- **严格校验、不静默兜底**：未知字段/重复项/非法枚举/非法阈值/offline 缺回放目录 → 抛 `RagEvalConfigError`；错误码 `config_not_found` / `config_read_failed` / `config_parse_failed` / `config_invalid`，报错含文件路径与字段路径。
- **不检查数据集文件存在性**：加载器只做配置校验；数据集/回放文件由执行器在运行时校验（便于在任意机器/CI 上单测配置）。
- **纯函数入口**：`normalizeRagEvalConfig(raw, { configPath })` 不读文件，供执行器/单测复用。

## embedding 配置（评估口径）

评测入库/检索默认**复用 app-ts 生产 embedding 配置**（`config.embedding.model` + `AI_GATEWAY__*`），保证评估 collection 与生产同一向量空间：

```yaml
embedding:
  model: ""        # 留空 = 生产模型（默认 text-embedding-v4）；对比候选模型时才填
  dimension: 0     # 0 = 启动探测；>0 = 探测后核对，不一致直接报错（防串库）
  baseUrl: ""      # 可选独立 OpenAI 兼容网关；与 apiKey 成对，均留空 = 复用 AI 网关
  apiKey: ""       # 直接填写（字面量）；真实密钥勿提交
```

- 入库时把实际使用的 `{model, dimension}` 写入 `dataset/manifest.json` 的 `embedding` 字段，报告/复现可追溯口径。
- 换模型/维度 = 不同向量空间：评估 collection（`cloud_drive_eval`）需 `reset` 重灌；生产 `cloud_drive` 仍由 app-ts 生产配置决定（红线不变）。
- 评测与生产共用同一份 `GatewayEmbeddings`/Milvus schema 代码；评测仅通过独立 collection + 可选 override 隔离。

## 成本控制（embedding 很贵时的办法）

按 token 计费的 embedding 是评测最贵的一环。本包默认已内置三层省钱机制：

1. **离线回放（最省）**：`run.mode=offline` 只读 `dataset/recordings/*.jsonl` 算指标——**零 embedding、零 Milvus**。live 只跑一次（首次/语料或模型变更时），录制结果提交仓库，CI 永远离线回放。
2. **embedding 磁盘缓存（默认开启）**：`embedding.cacheDir`（默认 `dataset/.cache/embeddings`），按 `sha256(model + 文本)` 寻址。同一文本只真实调用一次；重复 ingest、多个检索变体（query embedding 相同）全部命中。缓存按模型分文件，换模型不会串用旧向量；目录已 gitignore。
3. **增量入库**：`ingestCorpus` 默认先比对 `dataset/manifest.json` 指纹（文件正文哈希 + 切块参数 + embedding 模型/维度 + collection/uid）。全部一致 → 返回 `skipped: true`，**不调 embedding、不连 Milvus**；仅语料变化时重灌，`force/reset` 可强制。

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
- **判分口径**（执行器阶段实现，对齐旧 `judge.py`）：0–5 分 + `hallucinated` 标记；`minScore` 是门禁最低平均分（0 = 只记录不卡门禁）。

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

## 阶段 2：入库与检索录制（代码已写，尚未运行）

### 数据流

```
生产：app-cloud 解析全文（Mongo）→ app-ts /internal/rag/ingest → SemanticChunker → embedding → Milvus cloud_drive
评测：dataset/corpus/** → parseDocument → 共享入库核心（src/rag/ingestion.ts）→ 评估 collection cloud_drive_eval
  → dataset/manifest.json（file → uploadUuid）
  → retrieve.ts：金标 case × 检索变体 → RAGService.search（over-recall + rerank）
  → dataset/recordings/<variant>.jsonl（提交仓库，CI 离线回放）
```

### 模块与安全约束

- **专用 collection**：`rag-runtime.ts` 默认 `<生产 collection>_eval`，并拒绝与生产 collection 同名；`reset` 只 drop 评估 collection。
- **专用 uid**：默认 `990001`（Milvus uid 为 Int64，必须是正整数字符串）。
- **rerank 变体**：`retrieve.ts` 通过 `withRerankEnabled` 临时切换全局 `config.rerank.enabled`，串行执行、finally 恢复。
- **hybrid 变体**：hybrid 是 Milvus schema 级开关，不能运行时切换；变体 `hybrid` 必须与连接 `settings.hybridSearch` 一致，否则直接报错。
- **入库幂等**：`addCloudContent` 对同一 `uploadUuid` 先写新版本再删旧版本，重复跑不产生重复 chunk；`reset=true` 仅用于清掉已从语料删除的文件。
- **口径一致**：2026-12 起生产入库与评测入库都走 app-ts 的同一份切块/embedding 核心（`src/rag/ingestion.ts`）；差异仅在正文来源（生产 = app-cloud 解析的 PDF/Office/OCR 全文；评测 = `dataset/corpus/` 本地文档经 doc-parser）。评测指标因此可直接对齐生产检索行为。
- **注意**：生产入口是 app-ts 内部 API `/internal/rag/ingest`（apikey 守卫），评测不走 HTTP、直接调用共享入库核心并写入独立 `cloud_drive_eval` collection。

### 调用方式（后续 CLI/执行器会封装）

```ts
const config = loadRagEvalConfig();          // run.mode=live
await ingestCorpus({ config });              // 解析+入库+写 manifest
await retrieveRecordings({ config });        // 录制 dataset/recordings/*.jsonl
```

前置条件：Milvus 可达（`config.milvus`）、AI 网关 Key 已配置（embedding 维度探测）、`dataset/corpus/` 非空、`config.run.mode=live`。

## 运行

```bash
cd app-ts
npx vitest run test/rag-eval                     # 目前只有配置加载器单测（离线）
RAG_EVAL_CONFIG=/abs/custom.yaml npx vitest run test/rag-eval
```

> 入库/检索录制模块已写好但**暂未运行**；执行器（`npm run eval:rag`）、指标与报告在后续阶段加入。

## 后续步骤

1. 金标准集 `dataset/cloud-drive.jsonl` + 语料 `dataset/corpus/` + 首次入库/录制（运行一次后提交 manifest 与 recordings）；
2. 指标纯函数（recall/precision/mrr/ndcg + 逐 case 命中明细）与单测；
3. 执行器/CLI：读配置 → 回放或 live 取数 → 计算 → 汇总 → 报告；
4. 报告（json/markdown、baseline 对比）与门禁退出码；
5. 可选 judge：0–5 分 + hallucination 标记 + citation accuracy（对齐旧 `judge.py` 的 rubric）；
6. CI：离线回放进 PR 门禁；live 跑分夜间任务并归档报告。
