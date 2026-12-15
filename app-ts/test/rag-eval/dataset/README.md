# RAG 评测数据集（starter）

> ⚠️ **这是自建的 starter 语料 + 金标集，不是公开基准**：用于跑通「入库 → 检索录制 → 指标 → 报告」链路与 CI 回归。
> 真正评估检索能力时，请替换为内部真实云盘 query（人工标注）或公开中文检索集（T2Retrieval / DuRetrieval 子集），
> 并保留本目录的格式与一致性约束。

## 内容

| 文件 | 说明 |
|---|---|
| `corpus/*.md` | 6 篇中文文档（RAG 切块 / embedding / 检索 / rerank / 评测 / 云盘管道），每篇 600~1200 字 |
| `cloud-drive.jsonl` | 16 条金标 case：15 条检索断言 + 1 条纯生成（`expected: []`，只送 judge） |
| `recordings/` | 离线检索回放（`<variant.id>.jsonl`，由 record 模式录制；dataset 目录不入库） |
| `manifest.json` | 入库清单（file → uploadUuid），首次 `ingestCorpus()` 后生成（本地 artifact，不入库；切换数据集后重新生成） |

## 关键约定

- **uploadUuid 由相对路径确定性派生**：`stableUploadUuid("rag-chunking.md")` = `eval-` + sha256(path) 前 24 hex。
  重灌/换机器都不变，金标才能稳定引用；**不要手改**。
- `grade` 1–3 用于 nDCG（强/中/弱相关）；binary 指标只看是否命中。
- `expectedAnswerPoints` / `negativeKeywords` 只给 judge 用（judge 为可选扩展，评测执行器默认关闭，开启后按配置调用独立判分端点）。
- 语料正文改动后：`uploadUuid` 不变（路径不变），但需要重灌评估 collection；金标一般无需改。
- 增删/重命名语料文件会改变 uploadUuid → 用一致性测试或下面的脚本重新生成金标引用。

## 一致性守护（CI）

`test/rag-eval/dataset-consistency.test.ts` 会校验：

- 金标每条 `expected.uploadUuid` 都能在 `corpus/` 中找到；
- `uploadUuids` 限定范围同样合法；
- case id 唯一、文档与金标非空、存在跨文档 case。

改数据集后跑：

```bash
cd app-ts
npx vitest run test/rag-eval
```

## 替换为真实/公开数据集

1. **内部真实数据（推荐做产品门禁）**：从云盘 query 日志采样 100–200 条，人工标注相关文档（2 人 + 仲裁），
   保留 query 原文与 expected uploadUuid（文档需先入库拿到稳定 ID）。
2. **公开中文检索集（做能力对比）**：T2Retrieval / DuRetrieval（C-MTEB，见 huggingface `C-MTEB/*`）抽 100–200 条，
   corpus 转成 `corpus/*.md`（或保留 jsonl 解析扩展），qrels 映射为 `expected`（doc_id → uploadUuid，4 级相关度映射 grade 1–3）。
3. **合成扩量**：从已入库 chunk 反向生成 query，人工抽检；只用于扩充回归，不单独作为可信结论。

> 公开集与内部集的报告要**分开**：公开集看趋势，内部集当门禁。语料体积大时不要提交原始数据，只提交转换后的金标 + manifest。
