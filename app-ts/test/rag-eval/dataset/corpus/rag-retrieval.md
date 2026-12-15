# RAG 检索策略

## 两阶段检索
检索采用「先召回、后精排」的两阶段结构：第一阶段用向量相似度做 over-recall，取出比最终
需要更多的候选（例如最终返回 8 条，先召回几十条）；第二阶段交给 rerank 模型精排。

## 用户隔离
检索必须以调用者的 uid 作为强制过滤条件，无 uid 的请求直接拒绝（fail-closed），禁止退化成
全库检索。业务侧还可以通过 scope.uploadUuids 把检索范围限定在文件夹或选中的文档内。

## 混合检索
Milvus collection 支持 hybrid 模式：向量检索与稀疏/关键词检索并行执行，再通过 RRF
（Reciprocal Rank Fusion）融合两路排名。hybrid 属于 collection schema 级开关，不能在进程内
临时切换；切换后需要重建 collection。

## 唯一 collection
云盘文档的唯一 collection 是 cloud_drive；评测使用独立的 cloud_drive_eval，两者互不影响。
