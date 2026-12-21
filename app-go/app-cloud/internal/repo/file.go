// Package repo is the data-access layer for the cloud tables. Pure GORM
// queries — business rules live in internal/service.
package repo

import (
	"strings"
	"time"
	"unicode/utf8"

	"app-cloud/internal/model"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

// FileRepo — cloud_files access.
type FileRepo struct{}

func NewFileRepo() *FileRepo { return &FileRepo{} }

// GetByID returns the active (non-deleted) file row for (id, uid).
func (r *FileRepo) GetByID(db *gorm.DB, id int64, uid int64) (*model.CloudFile, error) {
	var f model.CloudFile
	err := db.Where("id = ? AND uid = ? AND deleted_at IS NULL", id, uid).First(&f).Error
	if err != nil {
		if err == gorm.ErrRecordNotFound {
			return nil, nil
		}
		return nil, err
	}
	return &f, nil
}

// GetByUUID returns the active (non-deleted) file row for (uuid, uid).
func (r *FileRepo) GetByUUID(db *gorm.DB, uploadUUID string, uid int64) (*model.CloudFile, error) {
	var f model.CloudFile
	err := db.Where("upload_uuid = ? AND uid = ? AND deleted_at IS NULL", uploadUUID, uid).First(&f).Error
	if err != nil {
		if err == gorm.ErrRecordNotFound {
			return nil, nil
		}
		return nil, err
	}
	return &f, nil
}

// Create inserts the CloudFile row (called only on complete_upload) and
// bumps the cloud_quota counter in the same transaction.
func (r *FileRepo) Create(db *gorm.DB, f *model.CloudFile) error {
	now := time.Now()
	if f.CreatedAt == nil {
		f.CreatedAt = &now
	}
	if f.UpdatedAt == nil {
		f.UpdatedAt = &now
	}
	return db.Transaction(func(tx *gorm.DB) error {
		if err := tx.Create(f).Error; err != nil {
			return err
		}
		return r.applyUsageDelta(tx, f.UID, f.FileSize)
	})
}

// CreateIfAbsentAndBump inserts the cloud_files row and, ONLY when this call
// actually inserted it, bumps cloud_quota in the same transaction. It is the
// idempotent settlement primitive shared by the client complete endpoint and
// the MinIO bucket-notification webhook: both may race or retry (MinIO
// delivers notifications at-least-once), and the unique upload_uuid index
// guarantees quota is charged exactly once.
func (r *FileRepo) CreateIfAbsentAndBump(db *gorm.DB, f *model.CloudFile) (bool, error) {
	now := time.Now()
	if f.CreatedAt == nil {
		f.CreatedAt = &now
	}
	if f.UpdatedAt == nil {
		f.UpdatedAt = &now
	}
	inserted := false
	err := db.Transaction(func(tx *gorm.DB) error {
		res := tx.Clauses(clause.OnConflict{DoNothing: true}).Create(f)
		if res.Error != nil {
			return res.Error
		}
		if res.RowsAffected == 0 {
			// Already settled by the other path (complete vs webhook retry).
			return nil
		}
		inserted = true
		return r.applyUsageDelta(tx, f.UID, f.FileSize)
	})
	if err != nil {
		return false, err
	}
	return inserted, nil
}

// ExistsByUploadUUID reports whether any cloud_files row (including trashed /
// soft-deleted) references the upload UUID. Includes soft-deleted rows so a
// recently trashed file is not mistaken for an orphan object.
func (r *FileRepo) ExistsByUploadUUID(db *gorm.DB, uploadUUID string) (bool, error) {
	var n int64
	if err := db.Unscoped().Model(&model.CloudFile{}).
		Where("upload_uuid = ?", uploadUUID).Count(&n).Error; err != nil {
		return false, err
	}
	return n > 0, nil
}

// ExistsByObjectKey reports whether any cloud_files row references the object
// key (used by the orphan reconciler).
func (r *FileRepo) ExistsByObjectKey(db *gorm.DB, objectKey string) (bool, error) {
	var n int64
	if err := db.Unscoped().Model(&model.CloudFile{}).
		Where("object_key = ?", objectKey).Count(&n).Error; err != nil {
		return false, err
	}
	return n > 0, nil
}

// ClaimVectorPending atomically moves a file to vector_status=pending unless
// it is already pending/processing. Returns false when another request owns
// the in-flight run, which is the cheap idempotency guard against repeated
// "入库" clicks (each reprocess would otherwise re-run OCR/summary/embedding).
// It also re-enables vectorizable: a file previously marked not_supported
// (OCR disabled, ingest rejected, transient config) must be retryable through
// the explicit process/reprocess endpoints.
func (r *FileRepo) ClaimVectorPending(db *gorm.DB, uploadUUID string, uid int64) (bool, error) {
	now := time.Now()
	res := db.Model(&model.CloudFile{}).
		Where("upload_uuid = ? AND uid = ? AND deleted_at IS NULL", uploadUUID, uid).
		Where("vector_status IS NULL OR vector_status NOT IN ?", []string{"pending", "processing"}).
		Updates(map[string]any{"vector_status": "pending", "vectorizable": true, "updated_at": now})
	if res.Error != nil {
		return false, res.Error
	}
	return res.RowsAffected > 0, nil
}

// UpdateMeta patches title/description/tags/folder_id (owner-checked).
// Only non-nil entries are applied; use UpdateMetaExplicit for "set to NULL".
func (r *FileRepo) UpdateMeta(db *gorm.DB, uploadUUID string, uid int64, fields map[string]any) error {
	if len(fields) == 0 {
		return nil
	}
	fields["updated_at"] = time.Now()
	res := db.Model(&model.CloudFile{}).
		Where("upload_uuid = ? AND uid = ? AND deleted_at IS NULL", uploadUUID, uid).
		Updates(fields)
	if res.Error != nil {
		return res.Error
	}
	if res.RowsAffected == 0 {
		return gorm.ErrRecordNotFound
	}
	return nil
}

// shouldCleanupVectors reports whether a file can have app-ts vectors worth
// deleting. Fresh uploads stay vector_status=pending and never ran ingest;
// skipping them avoids one app-ts HTTP call and one outbox row per file when a
// large folder is trashed.
func shouldCleanupVectors(status *string, chunkCount *int) bool {
	if chunkCount != nil && *chunkCount > 0 {
		return true
	}
	if status == nil {
		return false
	}
	switch *status {
	case "done", "processing", "failed":
		return true
	default:
		return false
	}
}

// enqueueAICleanupTx registers durable vector-cleanup tasks for upload_uuids
// inside the caller's transaction. Rows are inserted in one multi-row upsert
// per 100 files instead of one round-trip per file; a retry resets
// attempts/backoff so a re-trashed file gets a fresh cleanup budget.
func enqueueAICleanupTx(tx *gorm.DB, uid int64, uploadUUIDs []string) error {
	if len(uploadUUIDs) == 0 {
		return nil
	}
	now := time.Now()
	for start := 0; start < len(uploadUUIDs); start += 100 {
		end := start + 100
		if end > len(uploadUUIDs) {
			end = len(uploadUUIDs)
		}
		var b strings.Builder
		args := make([]any, 0, (end-start)*4)
		b.WriteString("INSERT INTO cloud_ai_cleanup (upload_uuid, uid, attempts, next_retry_at, last_error, created_at, updated_at) VALUES ")
		first := true
		for _, uploadUUID := range uploadUUIDs[start:end] {
			if uploadUUID == "" {
				continue
			}
			if !first {
				b.WriteString(",")
			}
			first = false
			b.WriteString("(?, ?, 0, NULL, NULL, ?, ?)")
			args = append(args, uploadUUID, uid, now, now)
		}
		if first {
			continue
		}
		b.WriteString(" ON DUPLICATE KEY UPDATE uid = VALUES(uid), attempts = 0, next_retry_at = NULL, last_error = NULL, updated_at = NOW()")
		if err := tx.Exec(b.String(), args...).Error; err != nil {
			return err
		}
	}
	return nil
}

func deleteAICleanupTx(tx *gorm.DB, uploadUUID string) error {
	return tx.Exec("DELETE FROM cloud_ai_cleanup WHERE upload_uuid = ?", uploadUUID).Error
}

// SoftDelete marks the file deleted. Trash still occupies storage, so the
// quota counter is NOT decremented here (only physical purge releases bytes).
// A durable vector-cleanup task is enqueued in the same transaction so a
// trashed document stops being retrievable by app-ts/vector_search immediately
// even if app-ts is temporarily unreachable.
func (r *FileRepo) SoftDelete(db *gorm.DB, uploadUUID string, uid int64) error {
	now := time.Now()
	return db.Transaction(func(tx *gorm.DB) error {
		var f model.CloudFile
		// Locking read serializes concurrent trash toggles of the same row.
		err := tx.Where("upload_uuid = ? AND uid = ? AND deleted_at IS NULL", uploadUUID, uid).
			Clauses(clause.Locking{Strength: "UPDATE"}).First(&f).Error
		if err != nil {
			return err // gorm.ErrRecordNotFound preserved for callers
		}
		if err := tx.Model(&model.CloudFile{}).Where("id = ?", f.ID).
			Updates(map[string]any{"deleted_at": now, "updated_at": now}).Error; err != nil {
			return err
		}
		if shouldCleanupVectors(f.VectorStatus, f.VectorChunkCount) {
			return enqueueAICleanupTx(tx, uid, []string{uploadUUID})
		}
		return nil
	})
}

// Restore undoes a soft delete. Trash was still counted in quota, so no quota
// delta is applied. The file's AI vectors were removed when it was trashed, so
// its vector status is reset to pending (or not_supported for non-vectorizable
// files); the user can re-run ingest. If the original parent folder has been
// deleted, the file is lifted to the root instead of becoming invisible.
func (r *FileRepo) Restore(db *gorm.DB, uploadUUID string, uid int64) error {
	return db.Transaction(func(tx *gorm.DB) error {
		var f model.CloudFile
		err := tx.Where("upload_uuid = ? AND uid = ? AND deleted_at IS NOT NULL", uploadUUID, uid).
			Clauses(clause.Locking{Strength: "UPDATE"}).First(&f).Error
		if err != nil {
			return err
		}
		fields := map[string]any{
			"deleted_at":         nil,
			"updated_at":         time.Now(),
			"vector_status":      "not_supported",
			"vector_chunk_count": 0,
		}
		if f.Vectorizable {
			fields["vector_status"] = "pending"
		}
		if f.FolderID != nil {
			var folderCount int64
			if err := tx.Model(&model.CloudFolder{}).
				Where("id = ? AND uid = ? AND deleted_at IS NULL", *f.FolderID, uid).
				Count(&folderCount).Error; err != nil {
				return err
			}
			if folderCount == 0 {
				fields["folder_id"] = nil
			}
		}
		if err := tx.Model(&model.CloudFile{}).Where("id = ?", f.ID).
			Updates(fields).Error; err != nil {
			return err
		}
		return deleteAICleanupTx(tx, uploadUUID)
	})
}

// ListByFolder returns a page of active files (root when folderID is nil),
// whitelisted sort columns only.
func (r *FileRepo) ListByFolder(db *gorm.DB, uid int64, folderID *int64,
	page, pageSize int, sortCol, order string) ([]model.CloudFile, int64, error) {
	q := db.Model(&model.CloudFile{}).Where("uid = ? AND deleted_at IS NULL", uid)
	if folderID != nil {
		q = q.Where("folder_id = ?", *folderID)
	} else {
		q = q.Where("folder_id IS NULL")
	}
	var total int64
	if err := q.Count(&total).Error; err != nil {
		return nil, 0, err
	}
	var rows []model.CloudFile
	err := q.Order(safeSort(sortCol) + " " + safeOrder(order) + ", id DESC").
		Offset((page - 1) * pageSize).Limit(pageSize).Find(&rows).Error
	return rows, total, err
}

// ListByFolderOffset is ListByFolder with an arbitrary offset (M2M cursor
// pagination); callers page through the total with offset/limit.
func (r *FileRepo) ListByFolderOffset(db *gorm.DB, uid int64, folderID *int64,
	offset, limit int, sortCol, order string) ([]model.CloudFile, int64, error) {
	q := db.Model(&model.CloudFile{}).Where("uid = ? AND deleted_at IS NULL", uid)
	if folderID != nil {
		q = q.Where("folder_id = ?", *folderID)
	} else {
		q = q.Where("folder_id IS NULL")
	}
	var total int64
	if err := q.Count(&total).Error; err != nil {
		return nil, 0, err
	}
	var rows []model.CloudFile
	err := q.Order(safeSort(sortCol) + " " + safeOrder(order) + ", id DESC").
		Offset(offset).Limit(limit).Find(&rows).Error
	return rows, total, err
}

// SoftDeleteByFolderIDs trash-soft-deletes every active file inside the
// given folders (folder delete cascade) and enqueues AI cleanup for each
// flipped file in the same transaction. Quota is unchanged (trash still
// occupies storage). Returns affected file count.
func (r *FileRepo) SoftDeleteByFolderIDs(db *gorm.DB, uid int64, folderIDs []int64) (int64, error) {
	if len(folderIDs) == 0 {
		return 0, nil
	}
	now := time.Now()
	var affected int64
	err := db.Transaction(func(tx *gorm.DB) error {
		type cleanupRow struct {
			UploadUUID     string
			VectorStatus   *string
			VectorChunkCnt *int
		}
		var cleanupRows []cleanupRow
		// Locking read over the matched rows: the cleanup entries must match
		// exactly the rows this update flips (no interleaving soft-delete).
		if err := tx.Model(&model.CloudFile{}).
			Select("upload_uuid, vector_status, vector_chunk_count AS vector_chunk_cnt").
			Where("uid = ? AND folder_id IN ? AND deleted_at IS NULL", uid, folderIDs).
			Clauses(clause.Locking{Strength: "UPDATE"}).
			Scan(&cleanupRows).Error; err != nil {
			return err
		}
		var uuids []string
		for _, row := range cleanupRows {
			if shouldCleanupVectors(row.VectorStatus, row.VectorChunkCnt) {
				uuids = append(uuids, row.UploadUUID)
			}
		}
		res := tx.Model(&model.CloudFile{}).
			Where("uid = ? AND folder_id IN ? AND deleted_at IS NULL", uid, folderIDs).
			Updates(map[string]any{"deleted_at": now, "updated_at": now})
		if res.Error != nil {
			return res.Error
		}
		affected = res.RowsAffected
		return enqueueAICleanupTx(tx, uid, uuids)
	})
	return affected, err
}

// ListTrash returns soft-deleted files (newest deletion first).
func (r *FileRepo) ListTrash(db *gorm.DB, uid int64) ([]model.CloudFile, error) {
	var rows []model.CloudFile
	err := db.Where("uid = ? AND deleted_at IS NOT NULL", uid).
		Order("deleted_at DESC").Find(&rows).Error
	return rows, err
}

// ListTrashPage returns one bounded trash page plus the total. The previous
// unbounded query loaded every soft-deleted row into memory; a large trash can
// otherwise dominate a replica under concurrent opens.
func (r *FileRepo) ListTrashPage(db *gorm.DB, uid int64, page, pageSize int) ([]model.CloudFile, int64, error) {
	var total int64
	if err := db.Model(&model.CloudFile{}).
		Where("uid = ? AND deleted_at IS NOT NULL", uid).
		Count(&total).Error; err != nil {
		return nil, 0, err
	}
	var rows []model.CloudFile
	err := db.Where("uid = ? AND deleted_at IS NOT NULL", uid).
		Order("deleted_at DESC").
		Offset((page - 1) * pageSize).
		Limit(pageSize).
		Find(&rows).Error
	return rows, total, err
}

// ListByUUIDs returns the active files of one user for the given upload_uuids
// (semantic result hydration: "does this hit still exist for this owner?").
func (r *FileRepo) ListByUUIDs(db *gorm.DB, uid int64, uploadUUIDs []string) ([]model.CloudFile, error) {
	if len(uploadUUIDs) == 0 {
		return nil, nil
	}
	var rows []model.CloudFile
	err := db.Where("uid = ? AND deleted_at IS NULL AND upload_uuid IN ?", uid, uploadUUIDs).
		Find(&rows).Error
	return rows, err
}

// ListActiveByFolderIDs returns the active files inside the given folders.
// Only the identifying columns are selected — callers use it to build the
// allowed file set for a folder-scoped semantic search.
func (r *FileRepo) ListActiveByFolderIDs(db *gorm.DB, uid int64, folderIDs []int64) ([]model.CloudFile, error) {
	if len(folderIDs) == 0 {
		return nil, nil
	}
	var rows []model.CloudFile
	err := db.Select("upload_uuid, folder_id, original_name, title, mime_type, file_size").
		Where("uid = ? AND deleted_at IS NULL AND folder_id IN ?", uid, folderIDs).
		Find(&rows).Error
	return rows, err
}

// SearchByName matches active files by name/title. Short queries and a
// full-text miss fall back to the exact substring LIKE path; length >= 2 first
// tries the ngram FULLTEXT index (ft_cloud_files_name) so large drives do not
// scan every row for each search.
func (r *FileRepo) SearchByName(db *gorm.DB, uid int64, pattern string, limit int) ([]model.CloudFile, error) {
	q := strings.TrimSpace(pattern)
	if q == "" {
		return []model.CloudFile{}, nil
	}
	if runes := []rune(q); len(runes) > 200 {
		q = string(runes[:200])
	}
	if utf8.RuneCountInString(q) >= 2 {
		var rows []model.CloudFile
		phrase := `"` + strings.NewReplacer("\\", " ", `"`, " ").Replace(q) + `"`
		err := db.Where(
			"uid = ? AND deleted_at IS NULL AND MATCH(original_name, title) AGAINST (? IN BOOLEAN MODE)",
			uid, phrase,
		).Order("created_at DESC").Limit(limit).Find(&rows).Error
		if err == nil && len(rows) > 0 {
			return rows, nil
		}
	}
	return r.searchByNameLike(db, uid, q, limit)
}

func (r *FileRepo) searchByNameLike(db *gorm.DB, uid int64, q string, limit int) ([]model.CloudFile, error) {
	var rows []model.CloudFile
	escaped := strings.NewReplacer("\\", "\\\\", "%", "\\%", "_", "\\_").Replace(q)
	like := "%" + escaped + "%"
	err := db.Where(
		"uid = ? AND deleted_at IS NULL AND (original_name LIKE ? OR title LIKE ?)",
		uid, like, like,
	).Order("created_at DESC").Limit(limit).Find(&rows).Error
	return rows, err
}

// UsedBytes returns the user's used bytes for quota accounting. Trashed files
// are included: their objects still occupy MinIO until the purge sweeper
// removes them. Fast path reads the cloud_quota counter (O(1), maintained
// transactionally by create/restore/purge); a missing row lazily bootstraps
// from the authoritative SUM. The reconciler heals any counter drift — the SUM
// stays the accounting authority.
func (r *FileRepo) UsedBytes(db *gorm.DB, uid int64) (int64, error) {
	var counter int64
	if err := db.Raw("SELECT used_bytes FROM cloud_quota WHERE uid = ?", uid).Scan(&counter).Error; err != nil {
		return 0, err
	}
	if counter != 0 {
		return counter, nil
	}
	// Zero counter: either a genuinely empty user or no row yet. Bootstrap
	// missing rows from SUM so the fast path sticks after the first hit.
	sum, err := r.sumUsedBytes(db, uid)
	if err != nil {
		return 0, err
	}
	var exists int64
	if err := db.Raw("SELECT COUNT(*) FROM cloud_quota WHERE uid = ?", uid).Scan(&exists).Error; err != nil {
		return 0, err
	}
	if exists == 0 {
		if err := r.applyUsageDelta(db, uid, sum); err != nil {
			return 0, err
		}
	}
	return sum, nil
}

// sumUsedBytes is the authoritative accounting query (includes trash and
// derived HLS artifacts).
func (r *FileRepo) sumUsedBytes(db *gorm.DB, uid int64) (int64, error) {
	var used, derived int64
	err := db.Model(&model.CloudFile{}).
		Where("uid = ?", uid).
		Session(&gorm.Session{}).
		Select("COALESCE(SUM(file_size), 0)").
		Scan(&used).Error
	if err != nil {
		return 0, err
	}
	if err := db.Raw("SELECT COALESCE(SUM(bytes), 0) FROM cloud_derived_usage WHERE uid = ?", uid).
		Scan(&derived).Error; err != nil {
		return 0, err
	}
	return used + derived, nil
}

// applyUsageDelta moves the cloud_quota counter by delta (+upload / -purge).
// Upsert keeps the row self-seeding. Must run inside the mutation's
// transaction so the counter can never drift from cloud_files mid-crash.
func (r *FileRepo) applyUsageDelta(tx *gorm.DB, uid int64, delta int64) error {
	if delta == 0 {
		return nil
	}
	return tx.Exec(
		"INSERT INTO cloud_quota (uid, used_bytes, updated_at) VALUES (?, ?, NOW()) "+
			"ON DUPLICATE KEY UPDATE used_bytes = used_bytes + ?, updated_at = NOW()",
		uid, delta, delta).Error
}

// ListPurgeable returns soft-deleted rows whose deleted_at is older than
// `olderThan` (trash sweeper input).
func (r *FileRepo) ListPurgeable(db *gorm.DB, olderThan time.Time, limit int) ([]model.CloudFile, error) {
	var rows []model.CloudFile
	err := db.Where("deleted_at IS NOT NULL AND deleted_at < ?", olderThan).
		Limit(limit).Find(&rows).Error
	return rows, err
}

// HardDelete removes the DB row entirely and releases its bytes from quota in
// the same transaction. The AI cleanup row (if any) and the vector task row are
// removed too so neither can resurrect work for a purged file.
func (r *FileRepo) HardDelete(db *gorm.DB, f *model.CloudFile) error {
	if f == nil {
		return nil
	}
	return db.Transaction(func(tx *gorm.DB) error {
		if err := tx.Where("id = ?", f.ID).Delete(&model.CloudFile{}).Error; err != nil {
			return err
		}
		if err := r.applyUsageDelta(tx, f.UID, -f.FileSize); err != nil {
			return err
		}
		if err := deleteAICleanupTx(tx, f.UploadUUID); err != nil {
			return err
		}
		return tx.Exec("DELETE FROM cloud_vector_tasks WHERE upload_uuid = ?", f.UploadUUID).Error
	})
}

// UpdateMetaWithQuota is UpdateMeta plus a quota delta, in one transaction.
// Used by internal-file replacement where file_size changes and the ledger must
// move with it atomically.
func (r *FileRepo) UpdateMetaWithQuota(db *gorm.DB, uploadUUID string, uid int64,
	fields map[string]any, quotaDelta int64) error {
	if len(fields) == 0 {
		return nil
	}
	fields["updated_at"] = time.Now()
	return db.Transaction(func(tx *gorm.DB) error {
		res := tx.Model(&model.CloudFile{}).
			Where("upload_uuid = ? AND uid = ? AND deleted_at IS NULL", uploadUUID, uid).
			Updates(fields)
		if res.Error != nil {
			return res.Error
		}
		if res.RowsAffected == 0 {
			return gorm.ErrRecordNotFound
		}
		return r.applyUsageDelta(tx, uid, quotaDelta)
	})
}

// SetDerivedBytes records the current bytes of derived artifacts (HLS) for one
// file and moves cloud_quota by the delta, in one transaction. bytes=0 removes
// the row (used after assets are purged/replaced).
func (r *FileRepo) SetDerivedBytes(db *gorm.DB, uid int64, uploadUUID string, bytes int64) error {
	if bytes < 0 {
		bytes = 0
	}
	return db.Transaction(func(tx *gorm.DB) error {
		var old int64
		if err := tx.Raw("SELECT bytes FROM cloud_derived_usage WHERE upload_uuid = ? FOR UPDATE", uploadUUID).
			Scan(&old).Error; err != nil {
			return err
		}
		delta := bytes - old
		if bytes == 0 {
			if err := tx.Exec("DELETE FROM cloud_derived_usage WHERE upload_uuid = ?", uploadUUID).Error; err != nil {
				return err
			}
		} else if err := tx.Exec(
			"INSERT INTO cloud_derived_usage (upload_uuid, uid, bytes, updated_at) VALUES (?, ?, ?, NOW()) "+
				"ON DUPLICATE KEY UPDATE uid = VALUES(uid), bytes = VALUES(bytes), updated_at = NOW()",
			uploadUUID, uid, bytes).Error; err != nil {
			return err
		}
		return r.applyUsageDelta(tx, uid, delta)
	})
}

// ExistingObjectKeys returns the subset of object keys that have any
// cloud_files row (including trashed). Used by the orphan sweep to avoid one
// query per listed object.
func (r *FileRepo) ExistingObjectKeys(db *gorm.DB, keys []string) (map[string]bool, error) {
	out := make(map[string]bool, len(keys))
	if len(keys) == 0 {
		return out, nil
	}
	var found []string
	if err := db.Unscoped().Model(&model.CloudFile{}).
		Where("object_key IN ?", keys).
		Pluck("object_key", &found).Error; err != nil {
		return nil, err
	}
	for _, key := range found {
		out[key] = true
	}
	return out, nil
}

// safeSort whitelists sort columns (query params are user input).
func safeSort(col string) string {
	switch col {
	case "file_size", "original_name", "mime_type":
		return col
	default:
		return "created_at"
	}
}

func safeOrder(order string) string {
	if order == "asc" {
		return "ASC"
	}
	return "DESC"
}
