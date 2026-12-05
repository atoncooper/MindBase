-- DROP Bilibili domain tables (2026-12-05, plan/1.0.23-DropBilibili).
--
-- IRREVERSIBLE: the user explicitly approved deleting the data (no archive, no
-- rollback window). Run this ONLY after every writer is stopped:
--   1) stop the Bilibili-domain services (app-user bili domain is already gone;
--      make sure no old app-ts/app-user build can still write these tables);
--   2) take a MySQL snapshot if the operator wants an escape hatch;
--   3) apply with mysql < this file (scripts/drop-bilibili-data.sh does it).
--
-- Order matters only because arc_meta has an FK to video; FK checks are disabled
-- here anyway so a partial legacy schema cannot block the drop.
--
-- Mongo / Milvus / Neo4j / app_task cleanup lives in scripts/drop-bilibili-data.sh
-- (they are not reachable from SQL).

SET FOREIGN_KEY_CHECKS = 0;

DROP TABLE IF EXISTS quiz_task_answer;          -- scheduled quiz (app-task)
DROP TABLE IF EXISTS quiz_task;                 -- scheduled quiz task row
DROP TABLE IF EXISTS task_quiz_answer;          -- legacy app-task mirror (if present)
DROP TABLE IF EXISTS task_quiz_notification;    -- legacy app-task email queue
DROP TABLE IF EXISTS task_quiz_task;            -- legacy app-task scheduling rows
DROP TABLE IF EXISTS async_tasks;               -- ASR / build live-task rows
DROP TABLE IF EXISTS video_versions;            -- ASR version history
DROP TABLE IF EXISTS arc_meta;                  -- per-video AI metadata (FK -> video)
DROP TABLE IF EXISTS video;                     -- video pages
DROP TABLE IF EXISTS collection;                -- favorites -> videos mapping
DROP TABLE IF EXISTS favorite_folders;          -- Bilibili favorite folders

-- OAuth credentials that are now unusable: Bilibili SESSDATA (encrypted
-- access_token in user_oauth.provider='bilibili') and WeChat tokens (WeChat
-- login was removed with the login cleanup). Accounts themselves stay intact.
DELETE FROM user_oauth WHERE provider IN ('bilibili', 'wechat');

SET FOREIGN_KEY_CHECKS = 1;
