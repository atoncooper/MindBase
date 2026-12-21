package repo

import (
	"time"

	"app-cloud/internal/model"
	"app-cloud/internal/utils"

	"gorm.io/gorm"
)

// AICleanupRepo — durable outbox for deleting AI derivatives (pgvector chunks)
// of trashed/replaced files. Rows are created in the same transaction as the
// file mutation and drained with FOR UPDATE SKIP LOCKED, so any replica can
// retry safely.
type AICleanupRepo struct{}

func NewAICleanupRepo() *AICleanupRepo { return &AICleanupRepo{} }

// Enqueue upserts one cleanup row (used by the internal file-replace path when
// the synchronous vector delete fails).
func (r *AICleanupRepo) Enqueue(db *gorm.DB, uid int64, uploadUUID string) error {
	now := time.Now()
	return db.Exec(
		"INSERT INTO cloud_ai_cleanup (upload_uuid, uid, attempts, next_retry_at, last_error, created_at, updated_at) "+
			"VALUES (?, ?, 0, NULL, NULL, ?, ?) "+
			"ON DUPLICATE KEY UPDATE uid = VALUES(uid), attempts = 0, next_retry_at = NULL, last_error = NULL, updated_at = NOW()",
		uploadUUID, uid, now, now).Error
}

// ClaimDue leases the oldest due row. The lease (next_retry_at in the future)
// prevents another replica from claiming it while this worker runs; a crashed
// worker's row becomes due again after the lease expires.
func (r *AICleanupRepo) ClaimDue(db *gorm.DB, lease time.Duration) (*model.CloudAICleanup, error) {
	var claimed *model.CloudAICleanup
	err := db.Transaction(func(tx *gorm.DB) error {
		var id int64
		if err := tx.Raw(
			"SELECT id FROM cloud_ai_cleanup " +
				"WHERE next_retry_at IS NULL OR next_retry_at <= NOW() " +
				"ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED",
		).Scan(&id).Error; err != nil {
			return err
		}
		if id == 0 {
			return nil
		}
		now := time.Now()
		if err := tx.Model(&model.CloudAICleanup{}).Where("id = ?", id).Updates(map[string]any{
			"attempts":      gorm.Expr("attempts + 1"),
			"next_retry_at": now.Add(lease),
			"updated_at":    now,
		}).Error; err != nil {
			return err
		}
		var row model.CloudAICleanup
		if err := tx.First(&row, id).Error; err != nil {
			return err
		}
		claimed = &row
		return nil
	})
	return claimed, err
}

// Finish removes a successful task.
func (r *AICleanupRepo) Finish(db *gorm.DB, id int64) error {
	return db.Where("id = ?", id).Delete(&model.CloudAICleanup{}).Error
}

// Fail keeps the task and schedules the next attempt.
func (r *AICleanupRepo) Fail(db *gorm.DB, id int64, attempts int, errMsg string, backoff time.Duration) error {
	now := time.Now()
	return db.Model(&model.CloudAICleanup{}).Where("id = ?", id).Updates(map[string]any{
		"last_error":    utils.TruncateBytes(errMsg, 500),
		"next_retry_at": now.Add(backoff),
		"updated_at":    now,
	}).Error
}
