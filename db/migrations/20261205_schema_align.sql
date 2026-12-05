-- =============================================================================
-- 20261205_schema_align -- align an already initialized mind_base database with
-- db/system.sql and the services' runtime CREATE TABLE DDL.
-- =============================================================================
--
-- Background
-- ----------
-- db/system.sql is executed ONLY by MySQL's docker-entrypoint-initdb.d hook on a
-- fresh data volume. Databases that already exist (created by the old Python
-- stack or by an earlier release) never re-run it, while the Go services'
-- bootstrap DDL is CREATE TABLE IF NOT EXISTS only (a no-op for existing
-- tables). A column that exists only in the runtime DDL therefore never reaches
-- an existing database.
--
-- This migration is additive-only and idempotent. It fixes the drift detected
-- by scripts/check_schema_drift.py:
--
--   video.vector_asr_version  int          NULL  AFTER vector_error
--   video.kg_status           varchar(20)  NULL  AFTER vector_asr_version
--   video.kg_version          int          NULL  AFTER kg_status
--
-- Historical note: these columns belonged to the Bilibili video/KG domain,
-- which was removed on 2026-12-05 (plan/1.0.23-DropBilibili). The statements
-- below are guarded by a table-existence probe, so on the post-removal schema
-- (no video table) this file is a safe no-op; it is kept only because an older
-- database may still have the table when migrations run in filename order.
--
-- MySQL 8 has no ALTER TABLE ... ADD COLUMN IF NOT EXISTS (that is a MariaDB
-- extension), so each column is probed via information_schema and only then
-- altered through a prepared statement. Re-running this file is a no-op.
-- Do not add destructive statements (DROP/UPDATE/DELETE/MODIFY) here.
-- =============================================================================

SET @db := DATABASE();

-- --- video.vector_asr_version ------------------------------------------------
SET @ddl := IF(
    EXISTS(SELECT 1 FROM information_schema.tables
           WHERE table_schema = @db AND table_name = 'video')
    AND NOT EXISTS(SELECT 1 FROM information_schema.columns
           WHERE table_schema = @db AND table_name = 'video'
             AND column_name = 'vector_asr_version'),
    'ALTER TABLE video ADD COLUMN vector_asr_version int NULL AFTER vector_error',
    'SELECT 1'
);
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- --- video.kg_status ---------------------------------------------------------
SET @ddl := IF(
    EXISTS(SELECT 1 FROM information_schema.tables
           WHERE table_schema = @db AND table_name = 'video')
    AND NOT EXISTS(SELECT 1 FROM information_schema.columns
           WHERE table_schema = @db AND table_name = 'video'
             AND column_name = 'kg_status'),
    'ALTER TABLE video ADD COLUMN kg_status varchar(20) NULL AFTER vector_asr_version',
    'SELECT 1'
);
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- --- video.kg_version --------------------------------------------------------
SET @ddl := IF(
    EXISTS(SELECT 1 FROM information_schema.tables
           WHERE table_schema = @db AND table_name = 'video')
    AND NOT EXISTS(SELECT 1 FROM information_schema.columns
           WHERE table_schema = @db AND table_name = 'video'
             AND column_name = 'kg_version'),
    'ALTER TABLE video ADD COLUMN kg_version int NULL AFTER kg_status',
    'SELECT 1'
);
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- Verification (expect exactly 3 rows):
-- SELECT column_name, column_type, is_nullable
--   FROM information_schema.columns
--  WHERE table_schema = DATABASE() AND table_name = 'video'
--    AND column_name IN ('vector_asr_version', 'kg_status', 'kg_version');
