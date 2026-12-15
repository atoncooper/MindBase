# RAG 质量评估

## 指标
检索层使用 recall@k、precision@k、MRR 与 nDCG：k 是截断位置，可以配置多个 k 分别计算；
nDCG 使用 expected.grade（1 到 3 级相关度）计算折损累计增益。生成层使用 LLM judge
打 0 到 5 分，并额外标记 hallucination 与 citation_accuracy。

## 金标与回放
金标集是一组 case，每条包含 query 与 expected 文档列表（uploadUuid + 可选 grade）；
uploadUuid 由语料相对路径确定性派生，重新灌库后保持不变。检索结果录制到
recordings/<variant>.jsonl，CI 读取录制离线计算指标，不依赖 Milvus 与模型，保证确定性。

## 成本与可信度
embedding 有磁盘缓存（按 model + 文本内容寻址），入库有 manifest 指纹可跳过重复入库；
judge 可抽样（maxCases）。公开数据集（如 BEIR、T2Retrieval）适合做检索能力的相对对比，
但产品门禁应该使用内部人工标注的云盘 query 集，两者分开报告。
