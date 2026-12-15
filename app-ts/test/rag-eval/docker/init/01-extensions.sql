-- 评估库初始化：rag-eval 运行时只负责建表，扩展在库首次创建时准备好。
CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pg_trgm;
