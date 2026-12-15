-- PostgreSQL 17 + pgvector — app-ts 向量库初始化（首次 initdb 时执行一次）。
-- 表由 app-ts 的 PgVectorStore.initialize() 幂等创建（cloud_drive_chunks，vector(1024)），
-- 这里只保证扩展存在；维度/索引策略见 app-ts/config/default.yaml 的 vector 段。
CREATE EXTENSION IF NOT EXISTS vector;
