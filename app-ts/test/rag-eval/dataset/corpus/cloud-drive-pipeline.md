# 云盘向量化管道

## 处理流程
用户上传文档后，app-cloud 负责下载对象存储文件、解析 PDF/Office/HTML 文本并做 OCR，
把解析全文写入 MongoDB。随后 app-cloud 通过 M2M 接口调用 app-ts 的 /internal/rag/ingest，
由 app-ts 完成切块、embedding 与 Milvus 版本化写入；解析全文也可以通过
/internal/cloud/document-text 提供给 app-ts（单文档上限 8 MiB）。

## 状态机
cloud_files 的向量化状态包括 pending、processing、done、failed 与 not_supported。
任务通过 cloud_vector_tasks outbox 表投递，worker 池消费；失败按退避重试，超过阈值标记 failed。
done 状态下如果 content_hash 未变化，重复触发会直接复用已有向量计数，不重复付费。

## 删除与清理
删除文档或清空回收站时，app-cloud 先删存储与 Mongo 数据，再调用 app-ts /internal/rag/delete
清理向量；purge 过程有补偿与对账，避免出现「文件已删、向量残留」的孤儿数据。
