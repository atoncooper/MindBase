# RAG 精排（Rerank）

## 模型与流程
精排使用 gte-rerank-v2 模型对召回候选重新打分。典型流程是：向量检索 over-recall 得到
候选列表，然后把 query 与候选片段成对送入 rerank 模型，按精排分数重新排序并截断到最终
返回的 top-N。

## 分数语义
检索结果同时携带 vector score 与 rerankScore 两个分数：前者来自向量相似度，后者来自
rerank 模型。融合排序时以 rerankScore 为主，vector score 仅作为兜底或调试信息展示。

## 开关与评测
rerank 由配置项开关控制，评测里可以定义 dense（纯向量）与 dense+rerank 两个检索变体，
对比召回率与 nDCG 的差异，用来判断精排是否真的带来收益。评测时临时切换开关必须串行
执行并在 finally 中恢复，避免变体之间互相污染。
