-- =============================================================================
-- 20261206_drop_quiz_bvid -- drop the Bilibili-era bvid columns from quiz.
-- =============================================================================
--
-- The Bilibili domain is gone (plan/1.0.23-DropBilibili): quiz questions can no
-- longer be sourced from a video page, so the historical provenance columns are
-- dead weight. This migration is idempotent and drop-only:
--
--   quiz_sets.bvid_count     -- number of bvids a summary quiz was generated from
--   quiz_questions.bvid      -- source video id on the legacy MySQL mirror row
--
-- The Mongo question documents (quiz_questions collection) keep any pre-existing
-- bvid keys untouched (history is append-only); new writes no longer emit the
-- key. Column drops are irreversible; a DB snapshot is the rollback path.
--
-- MySQL 8 has no ALTER TABLE ... DROP COLUMN IF EXISTS, so each column is
-- guarded via information_schema and executed through a prepared statement.
-- Re-running this file is a no-op; tables that never existed are skipped.
-- =============================================================================

SET @db := DATABASE();

-- --- quiz_sets.bvid_count ----------------------------------------------------
SET @ddl := IF(
    EXISTS(SELECT 1 FROM information_schema.tables
           WHERE table_schema = @db AND table_name = 'quiz_sets')
    AND EXISTS(SELECT 1 FROM information_schema.columns
           WHERE table_schema = @db AND table_name = 'quiz_sets'
             AND column_name = 'bvid_count'),
    'ALTER TABLE quiz_sets DROP COLUMN bvid_count',
    'SELECT 1'
);
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- --- quiz_questions.bvid -----------------------------------------------------
SET @ddl := IF(
    EXISTS(SELECT 1 FROM information_schema.tables
           WHERE table_schema = @db AND table_name = 'quiz_questions')
    AND EXISTS(SELECT 1 FROM information_schema.columns
           WHERE table_schema = @db AND table_name = 'quiz_questions'
             AND column_name = 'bvid'),
    'ALTER TABLE quiz_questions DROP COLUMN bvid',
    'SELECT 1'
);
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- Verification (expect zero rows):
-- SELECT table_name, column_name FROM information_schema.columns
--  WHERE table_schema = DATABASE()
--    AND ((table_name = 'quiz_sets' AND column_name = 'bvid_count')
--      OR (table_name = 'quiz_questions' AND column_name = 'bvid'));
