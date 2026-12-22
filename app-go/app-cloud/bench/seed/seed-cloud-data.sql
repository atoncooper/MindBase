-- app-cloud bench seed data (MySQL 8, schema mind_base).
--
-- Test-only. Creates users 10001..10100 (load/stress read mix) and for each:
--   * 1 root folder "perf-folder-<n>" whose video_count = @seed_files (100)
--   * 100 active files INSIDE that folder (perf-<n>.mp4, folder_id = folder.id)
--   * 10 active ROOT files (perf-root-<n>.mp4, folder_id = NULL) so a root
--     listing (GET /cloud/videos without folderId) still returns data
--   * 10 soft-deleted files for the trash read path (trash-<n>.mp4)
-- Total per user: 120 cloud_files rows (110 active + 10 trashed).
--
-- Also creates two dedicated, EMPTY users for the lifecycle scenarios so they
-- never race the read-mix uids or each other:
--   uid 10101 = journey scenario (media.jmx / journey.jmx defaults in bench.properties)
--   uid 10102 = media scenario; both start with no files, folders or trash.
--
-- DOES NOT create real MinIO objects: list / folder / search-by-name / trash
-- reads and empty-folder create/delete work on MySQL rows only; byte download,
-- parsing and vectorization are out of scope for these bench plans.
--
-- WARNING: destructive for the uid range 10001..10100 (deletes their
-- cloud_files / cloud_folders rows first). Run only against a disposable test
-- database with no other writers. Field names match db/system.sql.
--
-- Usage (from app-go/app-cloud/bench):
--   mysql -h 127.0.0.1 -P <port> -u <user> -p < seed/seed-cloud-data.sql
-- If app-cloud already booted and cached cloud_quota counters for these uids,
-- also reset the counters so /cloud/quota reflects the reseeded rows:
--   DELETE FROM mind_base.cloud_quota WHERE uid BETWEEN 10001 AND 10100;
-- (When no cloud_quota row exists, app-cloud bootstraps used_bytes from SUM.)

SET SESSION cte_max_recursion_depth = 100000;
SET @seed_base = 10001;
SET @seed_users = 100;
SET @seed_files = 100;   -- active files inside each user's folder
SET @seed_root = 10;     -- extra active root files per user
SET @seed_trash = 10;    -- soft-deleted files per user
SET @journey_uid = 10101; -- dedicated empty user: journey scenario
SET @media_uid = 10102;   -- dedicated empty user: media scenario

START TRANSACTION;

-- Clear dependent scenario/lifecycle rows so the seed is re-runnable after
-- media/journey runs (shares, refs, workspaces, quota counters, cleanup
-- outbox and derived usage all reference the files/folders below).
DELETE FROM mind_base.cloud_shares
 WHERE uid BETWEEN @seed_base AND @seed_base + @seed_users - 1
    OR uid IN (@journey_uid, @media_uid);
DELETE FROM mind_base.cloud_refs
 WHERE uid BETWEEN @seed_base AND @seed_base + @seed_users - 1
    OR uid IN (@journey_uid, @media_uid);
DELETE FROM mind_base.workspace_bindings
 WHERE uid BETWEEN @seed_base AND @seed_base + @seed_users - 1
    OR uid IN (@journey_uid, @media_uid);
DELETE FROM mind_base.workspaces
 WHERE uid BETWEEN @seed_base AND @seed_base + @seed_users - 1
    OR uid IN (@journey_uid, @media_uid);
DELETE FROM mind_base.cloud_derived_usage
 WHERE uid BETWEEN @seed_base AND @seed_base + @seed_users - 1
    OR uid IN (@journey_uid, @media_uid);
DELETE FROM mind_base.cloud_ai_cleanup
 WHERE uid BETWEEN @seed_base AND @seed_base + @seed_users - 1
    OR uid IN (@journey_uid, @media_uid);
DELETE FROM mind_base.cloud_vector_tasks
 WHERE uid BETWEEN @seed_base AND @seed_base + @seed_users - 1
    OR uid IN (@journey_uid, @media_uid);
DELETE FROM mind_base.cloud_quota
 WHERE uid BETWEEN @seed_base AND @seed_base + @seed_users - 1
    OR uid IN (@journey_uid, @media_uid);

DELETE FROM mind_base.cloud_files
 WHERE uid BETWEEN @seed_base AND @seed_base + @seed_users - 1
    OR uid IN (@journey_uid, @media_uid);

-- cloud_folders self-FKs on parent_id: detach children before deleting the
-- whole tree (journey creates nested folders; a re-seed previously failed
-- here with Error 1451).
UPDATE mind_base.cloud_folders SET parent_id = NULL
 WHERE uid BETWEEN @seed_base AND @seed_base + @seed_users - 1
    OR uid IN (@journey_uid, @media_uid);

DELETE FROM mind_base.cloud_folders
 WHERE uid BETWEEN @seed_base AND @seed_base + @seed_users - 1
    OR uid IN (@journey_uid, @media_uid);

INSERT INTO mind_base.users (uid, status, created_at, updated_at)
WITH RECURSIVE seq(n) AS (
  SELECT 0
  UNION ALL
  SELECT n + 1 FROM seq WHERE n < @seed_users - 1
)
SELECT @seed_base + n, 'active', NOW(), NOW()
FROM seq
ON DUPLICATE KEY UPDATE status = 'active', updated_at = NOW();

-- Dedicated lifecycle-scenario users (no folders/files/trash of their own).
INSERT INTO mind_base.users (uid, status, created_at, updated_at)
VALUES (@journey_uid, 'active', NOW(), NOW()),
       (@media_uid, 'active', NOW(), NOW())
ON DUPLICATE KEY UPDATE status = 'active', updated_at = NOW();

INSERT INTO mind_base.cloud_folders
  (uid, parent_id, name, video_count, sort_order, created_at, updated_at)
WITH RECURSIVE seq(n) AS (
  SELECT 0
  UNION ALL
  SELECT n + 1 FROM seq WHERE n < @seed_users - 1
)
SELECT @seed_base + n,
       NULL,
       CONCAT('perf-folder-', n + 1),
       @seed_files,
       n,
       NOW(),
       NOW()
FROM seq;

-- Active files inside each user's folder (folder_id points at that user's
-- perf-folder row; folder.video_count stays consistent with this set).
INSERT INTO mind_base.cloud_files
  (upload_uuid, uid, folder_id, original_name, file_size, mime_type,
   bucket, object_key, upload_status, created_at, updated_at)
WITH RECURSIVE seq(n) AS (
  SELECT 0
  UNION ALL
  SELECT n + 1 FROM seq WHERE n < @seed_users * @seed_files - 1
)
SELECT UUID(),
       f.uid,
       f.id,
       CONCAT('perf-', seq.n + 1, '.mp4'),
       10485760,
       'video/mp4',
       'drive-videos',
       CONCAT('seed/', UUID(), '/file.mp4'),
       'completed',
       DATE_SUB(NOW(), INTERVAL seq.n MINUTE),
       NOW()
FROM seq
JOIN mind_base.cloud_folders f
  ON f.uid = @seed_base + MOD(seq.n, @seed_users)
 AND f.parent_id IS NULL
 AND f.deleted_at IS NULL;

-- Active root files (folder_id NULL) so GET /cloud/videos (root listing)
-- returns rows for every seeded user.
INSERT INTO mind_base.cloud_files
  (upload_uuid, uid, folder_id, original_name, file_size, mime_type,
   bucket, object_key, upload_status, created_at, updated_at)
WITH RECURSIVE seq(n) AS (
  SELECT 0
  UNION ALL
  SELECT n + 1 FROM seq WHERE n < @seed_users * @seed_root - 1
)
SELECT UUID(),
       @seed_base + MOD(n, @seed_users),
       NULL,
       CONCAT('perf-root-', n + 1, '.mp4'),
       5242880,
       'video/mp4',
       'drive-videos',
       CONCAT('seed/', UUID(), '/file.mp4'),
       'completed',
       DATE_SUB(NOW(), INTERVAL seq.n MINUTE),
       NOW()
FROM seq;

-- Soft-deleted files for the trash read path.
INSERT INTO mind_base.cloud_files
  (upload_uuid, uid, folder_id, original_name, file_size, mime_type,
   bucket, object_key, upload_status, created_at, updated_at, deleted_at)
WITH RECURSIVE seq(n) AS (
  SELECT 0
  UNION ALL
  SELECT n + 1 FROM seq WHERE n < @seed_users * @seed_trash - 1
)
SELECT UUID(),
       @seed_base + MOD(n, @seed_users),
       NULL,
       CONCAT('trash-', n + 1, '.mp4'),
       1048576,
       'video/mp4',
       'drive-videos',
       CONCAT('seed/', UUID(), '/file.mp4'),
       'completed',
       DATE_SUB(NOW(), INTERVAL seq.n HOUR),
       NOW(),
       NOW()
FROM seq;

COMMIT;

SELECT COUNT(*) AS seed_users FROM mind_base.users
 WHERE uid BETWEEN @seed_base AND @seed_base + @seed_users - 1;
SELECT COUNT(*) AS dedicated_scenario_users FROM mind_base.users
 WHERE uid IN (@journey_uid, @media_uid);
SELECT COUNT(*) AS seed_folders FROM mind_base.cloud_folders
 WHERE uid BETWEEN @seed_base AND @seed_base + @seed_users - 1 AND deleted_at IS NULL;
SELECT COUNT(*) AS folder_files FROM mind_base.cloud_files
 WHERE uid BETWEEN @seed_base AND @seed_base + @seed_users - 1
   AND deleted_at IS NULL AND folder_id IS NOT NULL;
SELECT COUNT(*) AS root_files FROM mind_base.cloud_files
 WHERE uid BETWEEN @seed_base AND @seed_base + @seed_users - 1
   AND deleted_at IS NULL AND folder_id IS NULL;
SELECT COUNT(*) AS trash_files FROM mind_base.cloud_files
 WHERE uid BETWEEN @seed_base AND @seed_base + @seed_users - 1 AND deleted_at IS NOT NULL;
SELECT COUNT(*) AS folders_with_video_count_100 FROM mind_base.cloud_folders
 WHERE uid BETWEEN @seed_base AND @seed_base + @seed_users - 1
   AND deleted_at IS NULL AND video_count = @seed_files;
