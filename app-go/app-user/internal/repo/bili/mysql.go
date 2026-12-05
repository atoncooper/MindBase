// MySQL data access for the acquisition tables: video / video_versions /
// collection / favorite_folders / async_tasks. Pure GORM queries; business
// rules live in the service layer. RED LINE: no repo method writes the
// vectorized*/kg* columns of video (they belong to the Python AI stack).
package repo

import (
	"app-user/internal/utils"
	"context"
	"encoding/json"
	"time"

	"app-user/internal/model/bili"

	"gorm.io/gorm"
)

// async_tasks task types / lifecycle statuses (shared vocabulary with the
// service layer and the janitor). The table is shared with the AI stack's
// vec_page rows, so every update stays scoped to a task_type.
const (
	TaskTypeBuild = "build"
	TaskTypeASR   = "asr"

	TaskStatusPending    = "pending"
	TaskStatusProcessing = "processing"
	TaskStatusDone       = "done"
	TaskStatusFailed     = "failed"
	TaskStatusCancelled  = "cancelled"

	// StaleRecoveryError is persisted as async_tasks.error when the janitor
	// fails an abandoned pending/processing row.
	StaleRecoveryError = "stale recovery"
)

// ── Video (ASR state machine) ────────────────────────────────────────

type VideoRepo struct{}

func NewVideoRepo() *VideoRepo { return &VideoRepo{} }

// GetByBvidCid returns the page row or nil.
func (VideoRepo) GetByBvidCid(ctx context.Context, db *gorm.DB, bvid string, cid int64) (*model.Video, error) {
	var v model.Video
	err := db.WithContext(ctx).Where("bvid = ? AND cid = ?", bvid, cid).First(&v).Error
	if err == gorm.ErrRecordNotFound {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &v, nil
}

// GetByBvidIndex resolves a page by (bvid, page_index) — reasr/update path.
func (VideoRepo) GetByBvidIndex(ctx context.Context, db *gorm.DB, bvid string, pageIndex int) (*model.Video, error) {
	var v model.Video
	err := db.WithContext(ctx).Where("bvid = ? AND page_index = ?", bvid, pageIndex).First(&v).Error
	if err == gorm.ErrRecordNotFound {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &v, nil
}

// ListByBvid returns all pages of a video ordered by page_index.
func (VideoRepo) ListByBvid(ctx context.Context, db *gorm.DB, bvid string) ([]model.Video, error) {
	var rows []model.Video
	err := db.WithContext(ctx).Where("bvid = ?", bvid).Order("page_index ASC").Find(&rows).Error
	return rows, err
}

// Create inserts a fresh page row (version=1, is_processed=false).
func (VideoRepo) Create(ctx context.Context, db *gorm.DB, v *model.Video) error {
	now := time.Now().UTC()
	v.CreatedAt = now
	v.UpdatedAt = now
	if v.Version == nil {
		ver := 1
		v.Version = &ver
	}
	return db.WithContext(ctx).Create(v).Error
}

// MarkProcessed is the ASR success transition: is_processed=true,
// content_source="asr", version=version+1 — one atomic UPDATE.
func (VideoRepo) MarkProcessed(ctx context.Context, db *gorm.DB, id int64, version int) error {
	return db.WithContext(ctx).Model(&model.Video{}).Where("id = ?", id).Updates(map[string]any{
		"is_processed":   true,
		"content_source": "asr",
		"version":        version + 1,
		"updated_at":     time.Now().UTC(),
	}).Error
}

// MarkUnprocessed is the failure safety: never leave is_processed=true with
// empty Mongo content (cross-store consistency guard).
func (VideoRepo) MarkUnprocessed(ctx context.Context, db *gorm.DB, id int64) error {
	return db.WithContext(ctx).Model(&model.Video{}).Where("id = ?", id).Updates(map[string]any{
		"is_processed":   false,
		"content_source": nil,
		"updated_at":     time.Now().UTC(),
	}).Error
}

// MarkUserEdit overwrites content metadata without bumping the version.
func (VideoRepo) MarkUserEdit(ctx context.Context, db *gorm.DB, id int64) error {
	return db.WithContext(ctx).Model(&model.Video{}).Where("id = ?", id).Updates(map[string]any{
		"is_processed":   true,
		"content_source": "user_edit",
		"updated_at":     time.Now().UTC(),
	}).Error
}

// ── VideoVersion ─────────────────────────────────────────────────────

type VideoVersionRepo struct{}

func NewVideoVersionRepo() *VideoVersionRepo { return &VideoVersionRepo{} }

// InsertLatest marks prior versions not-latest and inserts the new one.
func (VideoVersionRepo) InsertLatest(ctx context.Context, db *gorm.DB,
	bvid string, cid int64, pageIndex, version int, contentSource string) error {
	now := time.Now().UTC()
	return db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		if err := tx.Model(&model.VideoVersion{}).
			Where("bvid = ? AND cid = ? AND is_latest = ?", bvid, cid, true).
			Update("is_latest", false).Error; err != nil {
			return err
		}
		return tx.Create(&model.VideoVersion{
			BvID: bvid, CID: cid, PageIndex: pageIndex, Version: version,
			ContentSource: &contentSource, IsLatest: utils.BoolPtr(true), CreatedAt: now,
		}).Error
	})
}

// ListByBvidCid returns version rows newest-first.
func (VideoVersionRepo) ListByBvidCid(ctx context.Context, db *gorm.DB, bvid string, cid int64) ([]model.VideoVersion, error) {
	var rows []model.VideoVersion
	err := db.WithContext(ctx).Where("bvid = ? AND cid = ?", bvid, cid).
		Order("version DESC").Limit(100).Find(&rows).Error
	return rows, err
}

// ── Collection / favorite_folders ────────────────────────────────────

type CollectionRepo struct{}

func NewCollectionRepo() *CollectionRepo { return &CollectionRepo{} }

// CountByMediaID counts a folder's rows — served by the leading media_id column
// of ix_collection_media_created (db/system.sql).
func (CollectionRepo) CountByMediaID(ctx context.Context, db *gorm.DB, mediaID int64) (int64, error) {
	var n int64
	err := db.WithContext(ctx).Model(&model.Collection{}).Where("media_id = ?", mediaID).Count(&n).Error
	return n, err
}

func (CollectionRepo) DeleteByMediaID(ctx context.Context, db *gorm.DB, mediaID int64) error {
	return db.WithContext(ctx).Where("media_id = ?", mediaID).Delete(&model.Collection{}).Error
}

// BulkInsert writes a full folder snapshot in chunks of 200. db may be a
// *gorm.DB transaction: SyncVideos wraps delete + bulk insert + folder touch in
// one tx so a partial sync can never leave the folder empty/duplicated.
func (CollectionRepo) BulkInsert(ctx context.Context, db *gorm.DB, rows []model.Collection) error {
	if len(rows) == 0 {
		return nil
	}
	now := time.Now().UTC()
	for i := range rows {
		rows[i].CreatedAt = now
		rows[i].UpdatedAt = now
	}
	return db.WithContext(ctx).CreateInBatches(rows, 200).Error
}

// CountBvidUsage counts how many collection rows reference a bvid (removal
// safety: only delete vectors/content when the last reference disappears).
// CountBvidUsage is served by ix_collection_bvid (db/system.sql).
func (CollectionRepo) CountBvidUsage(ctx context.Context, db *gorm.DB, bvid string) (int64, error) {
	var n int64
	err := db.WithContext(ctx).Model(&model.Collection{}).Where("bvid = ?", bvid).Count(&n).Error
	return n, err
}

type FolderRepo struct{}

func NewFolderRepo() *FolderRepo { return &FolderRepo{} }

// UpsertFolder inserts or refreshes a folder row for (uid, media_id).
func (FolderRepo) UpsertFolder(ctx context.Context, db *gorm.DB,
	uid, mediaID int64, title string, mediaCount int, isDefault bool) (*model.FavoriteFolder, error) {
	now := time.Now().UTC()
	var folder model.FavoriteFolder
	err := db.WithContext(ctx).Where("uid = ? AND media_id = ?", uid, mediaID).First(&folder).Error
	if err == gorm.ErrRecordNotFound {
		folder = model.FavoriteFolder{
			UID: &uid, MediaID: mediaID, Title: title, MediaCount: &mediaCount,
			IsDefault: utils.BoolPtr(isDefault), CreatedAt: now, UpdatedAt: now,
		}
		if err := db.Create(&folder).Error; err != nil {
			return nil, err
		}
		return &folder, nil
	}
	if err != nil {
		return nil, err
	}
	updates := map[string]any{
		"title": title, "media_count": mediaCount,
		"is_default": isDefault, "updated_at": now,
	}
	if err := db.Model(&model.FavoriteFolder{}).Where("id = ?", folder.ID).Updates(updates).Error; err != nil {
		return nil, err
	}
	folder.Title = title
	folder.MediaCount = &mediaCount
	folder.IsDefault = utils.BoolPtr(isDefault)
	folder.UpdatedAt = now
	return &folder, nil
}

func (FolderRepo) ListByUID(ctx context.Context, db *gorm.DB, uid int64) ([]model.FavoriteFolder, error) {
	var rows []model.FavoriteFolder
	err := db.WithContext(ctx).Where("uid = ? AND deleted_at IS NULL", uid).
		Order("is_default DESC, id ASC").Find(&rows).Error
	return rows, err
}

func (FolderRepo) GetByID(ctx context.Context, db *gorm.DB, id int64) (*model.FavoriteFolder, error) {
	var f model.FavoriteFolder
	err := db.WithContext(ctx).First(&f, id).Error
	if err == gorm.ErrRecordNotFound {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &f, nil
}

func (FolderRepo) UpdateSelected(ctx context.Context, db *gorm.DB, id int64, uid int64, selected bool) (bool, error) {
	res := db.WithContext(ctx).Model(&model.FavoriteFolder{}).
		Where("id = ? AND uid = ?", id, uid).Update("is_selected", selected)
	return res.RowsAffected > 0, res.Error
}

func (FolderRepo) SoftDelete(ctx context.Context, db *gorm.DB, id int64, uid int64) (bool, error) {
	now := time.Now().UTC()
	res := db.WithContext(ctx).Model(&model.FavoriteFolder{}).
		Where("id = ? AND uid = ?", id, uid).
		Updates(map[string]any{"deleted_at": now, "updated_at": now})
	return res.RowsAffected > 0, res.Error
}

func (FolderRepo) TouchSync(ctx context.Context, db *gorm.DB, id int64, mediaCount int) error {
	now := time.Now().UTC()
	return db.WithContext(ctx).Model(&model.FavoriteFolder{}).Where("id = ?", id).
		Updates(map[string]any{"media_count": mediaCount, "last_sync_at": now, "updated_at": now}).Error
}

// ── async_tasks ──────────────────────────────────────────────────────

type TaskRepo struct{}

func NewTaskRepo() *TaskRepo { return &TaskRepo{} }

func (TaskRepo) Create(ctx context.Context, db *gorm.DB, uid *int64, taskID, taskType, target string) (*model.AsyncTask, error) {
	now := time.Now().UTC()
	status := "pending"
	progress := 0
	t := &model.AsyncTask{
		UID: uid, TaskID: taskID, TaskType: taskType, Target: target,
		Status: &status, Progress: &progress, CreatedAt: now, UpdatedAt: now,
	}
	if err := db.WithContext(ctx).Create(t).Error; err != nil {
		return nil, err
	}
	return t, nil
}

func (TaskRepo) GetByTaskID(ctx context.Context, db *gorm.DB, taskID string) (*model.AsyncTask, error) {
	var t model.AsyncTask
	err := db.WithContext(ctx).Where("task_id = ?", taskID).First(&t).Error
	if err == gorm.ErrRecordNotFound {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &t, nil
}

// Start marks processing (progress=5). Conditional on pending: a cancelled or
// already-final row must not be resurrected by a racing flow.
func (TaskRepo) Start(ctx context.Context, db *gorm.DB, id int64) error {
	now := time.Now().UTC()
	progress := 5
	return db.WithContext(ctx).Model(&model.AsyncTask{}).
		Where("id = ? AND status = ?", id, TaskStatusPending).
		Updates(map[string]any{"status": TaskStatusProcessing, "progress": progress, "updated_at": now}).Error
}

// UpdateProgress advances progress/message (steps JSON replaced wholesale).
func (TaskRepo) UpdateProgress(ctx context.Context, db *gorm.DB, id int64, progress int, stepsJSON, resultJSON string) error {
	now := time.Now().UTC()
	updates := map[string]any{"progress": progress, "updated_at": now, "status": "processing"}
	if stepsJSON != "" {
		updates["steps"] = stepsJSON
	}
	if resultJSON != "" {
		updates["result"] = resultJSON
	}
	return db.WithContext(ctx).Model(&model.AsyncTask{}).
		Where("id = ? AND status IN (?, ?)", id, TaskStatusPending, TaskStatusProcessing).
		Updates(updates).Error
}

// Complete / Fail finalize with completed_at (status-dependent stamping,
// parity with the Python repository). Both are conditional on the task still
// being active so a late goroutine can never overwrite cancelled/failed/done.
func (TaskRepo) Complete(ctx context.Context, db *gorm.DB, id int64, resultJSON string) error {
	now := time.Now().UTC()
	status := "done"
	progress := 100
	return db.WithContext(ctx).Model(&model.AsyncTask{}).
		Where("id = ? AND status IN (?, ?)", id, TaskStatusPending, TaskStatusProcessing).
		Updates(map[string]any{"status": status, "progress": progress,
			"result": resultJSON, "completed_at": now, "updated_at": now}).Error
}

func (TaskRepo) Fail(ctx context.Context, db *gorm.DB, id int64, errMsg string) error {
	now := time.Now().UTC()
	status := "failed"
	return db.WithContext(ctx).Model(&model.AsyncTask{}).
		Where("id = ? AND status IN (?, ?)", id, TaskStatusPending, TaskStatusProcessing).
		Updates(map[string]any{"status": status, "error": errMsg,
			"completed_at": now, "updated_at": now}).Error
}

// FindActiveBuildByUID returns the active build row for a uid. Rows whose
// updated_at is older than staleBefore are ignored (janitor zombies): without
// this cutoff a crashed build would be reused forever before the janitor runs.
func (TaskRepo) FindActiveBuildByUID(ctx context.Context, db *gorm.DB, uid int64, staleBefore time.Time) (*model.AsyncTask, error) {
	var t model.AsyncTask
	err := db.WithContext(ctx).
		Where("uid = ? AND task_type = ? AND status IN (?, ?) AND updated_at >= ?",
			uid, TaskTypeBuild, TaskStatusPending, TaskStatusProcessing, staleBefore).
		Order("id DESC").First(&t).Error
	if err == gorm.ErrRecordNotFound {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &t, nil
}

// FindLiveASRTaskForPage returns the in-flight ASR task for one page, ignoring
// rows staler than staleBefore. The query shape is kept index-friendly: the
// newest pending/processing asr rows (bounded by 50) are filtered by the JSON
// target in memory because async_tasks.target is not a key column.
func (TaskRepo) FindLiveASRTaskForPage(ctx context.Context, db *gorm.DB, bvid string, cid int64, staleBefore time.Time) (*model.AsyncTask, error) {
	var rows []model.AsyncTask
	if err := db.WithContext(ctx).
		Where("task_type = ? AND status IN (?, ?) AND updated_at >= ?",
			TaskTypeASR, TaskStatusPending, TaskStatusProcessing, staleBefore).
		Order("id DESC").Limit(50).Find(&rows).Error; err != nil {
		return nil, err
	}
	for i := range rows {
		target := decodeTaskTarget(rows[i].Target)
		if target == nil {
			continue
		}
		if target["bvid"] == bvid && taskTargetCID(target["cid"]) == cid {
			return &rows[i], nil
		}
	}
	return nil, nil
}

// FindStaleActiveTasks lists pending/processing rows of one task type whose
// updated_at is older than staleBefore, oldest first (janitor batch).
func (TaskRepo) FindStaleActiveTasks(ctx context.Context, db *gorm.DB, taskType string, staleBefore time.Time, limit int) ([]model.AsyncTask, error) {
	if limit <= 0 {
		limit = 200
	}
	var rows []model.AsyncTask
	err := db.WithContext(ctx).
		Where("task_type = ? AND status IN (?, ?) AND updated_at < ?",
			taskType, TaskStatusPending, TaskStatusProcessing, staleBefore).
		Order("id ASC").Limit(limit).Find(&rows).Error
	return rows, err
}

// FailStale moves one stale active row to failed. The WHERE clause repeats the
// staleness guard so a flow that advanced between the scan and this update is
// never killed by the janitor (race-safe, idempotent).
func (TaskRepo) FailStale(ctx context.Context, db *gorm.DB, id int64, staleBefore time.Time, message string) (bool, error) {
	now := time.Now().UTC()
	res := db.WithContext(ctx).Model(&model.AsyncTask{}).
		Where("id = ? AND status IN (?, ?) AND updated_at < ?",
			id, TaskStatusPending, TaskStatusProcessing, staleBefore).
		Updates(map[string]any{
			"status": TaskStatusFailed, "error": message,
			"completed_at": now, "updated_at": now,
		})
	return res.RowsAffected > 0, res.Error
}

// TouchActive is the DB heartbeat for a running flow: it refreshes updated_at
// while (and only while) the row is still pending/processing. A terminal or
// cancelled row is left untouched, so a heartbeat goroutine naturally becomes a
// no-op (the caller stops it when TouchActive reports false).
func (TaskRepo) TouchActive(ctx context.Context, db *gorm.DB, id int64) (bool, error) {
	res := db.WithContext(ctx).Model(&model.AsyncTask{}).
		Where("id = ? AND status IN (?, ?)", id, TaskStatusPending, TaskStatusProcessing).
		Update("updated_at", time.Now().UTC())
	return res.RowsAffected > 0, res.Error
}

// CancelTask marks an active task cancelled (idempotent: a terminal row is left
// untouched). Returns the current row (nil when the task does not exist) and
// whether this call performed the transition.
func (TaskRepo) CancelTask(ctx context.Context, db *gorm.DB, taskID string, now time.Time) (*model.AsyncTask, bool, error) {
	res := db.WithContext(ctx).Model(&model.AsyncTask{}).
		Where("task_id = ? AND status IN (?, ?)", taskID, TaskStatusPending, TaskStatusProcessing).
		Updates(map[string]any{
			"status": TaskStatusCancelled, "completed_at": now, "updated_at": now,
		})
	if res.Error != nil {
		return nil, false, res.Error
	}
	row, err := (TaskRepo{}).GetByTaskID(ctx, db, taskID)
	if err != nil {
		return nil, false, err
	}
	return row, res.RowsAffected > 0, nil
}

// decodeTaskTarget parses an async_tasks.target JSON object (nil when the raw
// value is not a JSON object).
func decodeTaskTarget(raw string) map[string]any {
	var m map[string]any
	if json.Unmarshal([]byte(raw), &m) != nil {
		return nil
	}
	return m
}

// taskTargetCID accepts the JSON number forms produced by the handlers
// (float64 after encoding/json, or int64 for in-memory callers).
func taskTargetCID(v any) int64 {
	switch n := v.(type) {
	case float64:
		return int64(n)
	case int64:
		return n
	case int:
		return int64(n)
	default:
		return 0
	}
}

// MarshalJSON helper for nullable JSON columns.
func MustJSON(v any) string {
	raw, err := json.Marshal(v)
	if err != nil {
		return "{}"
	}
	return string(raw)
}
