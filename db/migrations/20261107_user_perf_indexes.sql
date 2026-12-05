-- =============================================================================
-- 20261107_user_perf_indexes — 用户域查询索引补齐（app-user: auth）
-- =============================================================================
--
-- 背景：app-user 的 auth 域（共享 mind_base 库）在以下热点查询上缺少
-- 可用的复合索引，列表/轮询/校验路径会退化为大范围扫描或 filesort：
--   （async_tasks / collection 两组索引已随 2026-12-05 Bilibili 域删除移除；
--     新库不再创建这两张表，旧库请先跑 20261205_drop_bilibili.sql。）
--   * verification_codes：(purpose, code) 校验、(target, purpose) 取最新验证码。
--   * user_tokens ：按 expires_at 清理过期会话 / 扫描有效 token。
--   * rbac_user_role：唯一授予行 (uid, role_id)。
--
-- ⚠️ 执行注意：
--   1. 这是【共享库】（app-user / app-ts / 旧 Python 栈同库读写），索引变更属于
--      DDL，会持有元数据锁；请务必在【低峰期】执行，并逐条观察，不要并发跑
--      其他重查询 / 大批量写入。
--   2. system.sql 已把同样的索引写进对应 create table 定义（全新库无需执行本
--      文件）；本文件只用于【已存在的线上库】补齐索引。
--   3. MySQL 8 没有 CREATE INDEX IF NOT EXISTS / DROP INDEX IF EXISTS，重复执行
--      会报 "Duplicate key name"，属预期：看到该错误说明对应索引已存在，跳过即可。
--   4. rbac_user_role 的唯一索引 (uid, role_id) 必须先按 (uid, role_id) 去重，
--      否则 ALTER 会以 "Duplicate entry" 失败（第 5 组注释里的探查/去重 SQL）。
--
-- 建议执行顺序：按本文件从上到下；每组独立提交，失败不阻塞其他组。
-- =============================================================================

-- ── 3. verification_codes ───────────────────────────────────────────────────
-- 校验码核验：WHERE purpose=? AND code=?；取最新码：
-- WHERE target=? AND purpose=? ORDER BY created_at DESC。
ALTER TABLE verification_codes
    ADD INDEX ix_vc_purpose_code (purpose, code),
    ADD INDEX ix_vc_target_purpose_created (target, purpose, created_at),
    ADD INDEX ix_vc_expires_at (expires_at);

-- 旧 idx_vc_target_purpose (target, purpose) 被第 2 个索引最左前缀覆盖，可删：
-- ALTER TABLE verification_codes DROP INDEX idx_vc_target_purpose;

-- ── 4. user_tokens ──────────────────────────────────────────────────────────
-- 过期会话清理 / 有效 token 扫描：WHERE expires_at < NOW() / > NOW()。
ALTER TABLE user_tokens
    ADD INDEX ix_user_tokens_expires_at (expires_at);

-- 保留清理按 created_at 全表扫描，单独补一个索引（login_attempts 的现有索引
-- 都以 ip/email/uid 为前缀，无法服务 WHERE created_at < ...）。
ALTER TABLE login_attempts
    ADD INDEX ix_la_created_at (created_at);

-- ── 5. rbac_user_role：先按 (uid, role_id) 去重，再加唯一索引 ────────────────
-- ① 探查重复（返回空集才可继续）：
--    SELECT uid, role_id, COUNT(*) AS n
--      FROM rbac_user_role
--     GROUP BY uid, role_id
--    HAVING n > 1;
-- ② 去重：每对 (uid, role_id) 只保留 id 最小的一行（其余视为重复授予）。
--    建议先备份：CREATE TABLE rbac_user_role_bak_20261107 AS SELECT * FROM rbac_user_role;
--    DELETE r FROM rbac_user_role r
--      JOIN (
--        SELECT uid, role_id, MIN(id) AS keep_id
--          FROM rbac_user_role
--         GROUP BY uid, role_id
--      ) k ON k.uid = r.uid AND k.role_id = r.role_id
--     WHERE r.id <> k.keep_id;
-- ③ 再加唯一索引（该索引同时满足 uid 上的外键索引需求）。
-- ⚠️ 若线上已存在同义唯一索引，直接跳过本组。
ALTER TABLE rbac_user_role
    ADD UNIQUE INDEX uq_rbac_user_role_uid_role (uid, role_id);
