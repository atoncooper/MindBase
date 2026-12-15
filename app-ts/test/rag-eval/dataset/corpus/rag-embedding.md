# RAG Embedding 模型与向量空间

## 生产模型
平台侧 embedding 请求统一经由 AI 网关（Higress）出网，生产模型为 text-embedding-v4，
向量维度 1024。embedding 按批处理（batchSize 默认 10），请求失败会重试；模型名由网关
原样透传，不允许在业务代码中散建 embedding 客户端。

## 本地评测模型
本地评测可以启动 TEI + BAAI/bge-m3 的 OpenAI 兼容端点，bge-m3 同样输出 1024 维向量，
适合在调参阶段做相对对比。但 bge-m3 与 text-embedding-v4 是不同的向量空间，两者的分数
不能直接混用；使用本地模型时评估 collection（cloud_drive_eval）必须独立建库并重灌。

## 换模型的代价
更换 embedding 模型或改变维度后，旧向量全部不可复用，必须清空并全量重建 collection。
评估侧通过 config 的 embedding.model / embedding.dimension 显式记录口径，入库时把实际
模型与探测维度写入 manifest，报告据此追溯「这批指标是用哪个模型跑出来的」。

## 归一化
向量入库前做 L2 归一化，Milvus 使用内积（IP）度量等价于余弦相似度。
