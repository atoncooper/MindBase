package repo

import (
	"errors"
	"strings"
	"time"

	"app-admin/internal/infra/mysql"
	"app-admin/internal/model"

	"gorm.io/gorm"
)

// ErrMcpKeyTransitionConflict reports that a guarded mcp_api_keys update
// matched no row: the key was deleted or its status changed between the read
// and the write.
var ErrMcpKeyTransitionConflict = errors.New("mcp api key state changed")

// CreateMcpKey inserts one key row.
func CreateMcpKey(key *model.McpAPIKey) error {
	if key.CreatedAt == nil {
		now := time.Now()
		key.CreatedAt = &now
	}
	if key.UpdatedAt == nil {
		key.UpdatedAt = key.CreatedAt
	}
	return mysql.DB.Create(key).Error
}

// GetMcpKeyByKeyID resolves a public key id (nil, nil when unknown).
func GetMcpKeyByKeyID(keyID string) (*model.McpAPIKey, error) {
	var key model.McpAPIKey
	err := mysql.DB.Where("key_id = ?", keyID).First(&key).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &key, nil
}

// DeleteMcpKey removes one key row. It is used only to clean up a key whose
// creation could not be audited, so no active credential is left without a
// ledger entry.
func DeleteMcpKey(keyID string) error {
	return mysql.DB.Where("key_id = ?", keyID).Delete(&model.McpAPIKey{}).Error
}

// GetMcpKeyByHash resolves a key by the SHA-256 hex digest of the raw key
// (nil, nil when unknown). The digest is unique, so at most one row matches.
func GetMcpKeyByHash(hash string) (*model.McpAPIKey, error) {
	var key model.McpAPIKey
	err := mysql.DB.Where("key_hash = ?", hash).First(&key).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &key, nil
}

// ListMcpKeys returns keys newest-first (created_at DESC, id DESC).
// callerType and status are exact-match SQL filters; q is a case-insensitive
// substring match over name, caller_name, key_id and key_prefix applied in Go
// so the behavior stays identical on MySQL and the SQLite test database.
func ListMcpKeys(callerType, status, q string) ([]model.McpAPIKey, error) {
	query := mysql.DB.Model(&model.McpAPIKey{})
	if callerType != "" {
		query = query.Where("caller_type = ?", callerType)
	}
	if status != "" {
		query = query.Where("status = ?", status)
	}
	var rows []model.McpAPIKey
	if err := query.Order("created_at DESC").Order("id DESC").Find(&rows).Error; err != nil {
		return nil, err
	}
	needle := strings.ToLower(strings.TrimSpace(q))
	if needle == "" {
		return rows, nil
	}
	filtered := make([]model.McpAPIKey, 0, len(rows))
	for i := range rows {
		row := &rows[i]
		if strings.Contains(strings.ToLower(row.Name), needle) ||
			strings.Contains(strings.ToLower(row.CallerName), needle) ||
			strings.Contains(strings.ToLower(row.KeyID), needle) ||
			strings.Contains(strings.ToLower(row.KeyPrefix), needle) {
			filtered = append(filtered, *row)
		}
	}
	return filtered, nil
}

// UpdateMcpKeyFields applies a partial update to one non-revoked key. The
// guarded WHERE keeps a concurrently revoked key immutable; a zero row count
// tells the caller to re-classify the conflict (missing / revoked / moved).
func UpdateMcpKeyFields(keyID string, updates map[string]any) (int64, error) {
	res := mysql.DB.Model(&model.McpAPIKey{}).
		Where("key_id = ? AND status <> ?", keyID, model.McpKeyStatusRevoked).
		Updates(updates)
	return res.RowsAffected, res.Error
}

// CountLiveMcpKeysByOwner counts a user's active/disabled personal keys. It is
// used to bound per-user key growth (revoked rows are retained for the audit
// trail but do not count toward the live-key quota).
func CountLiveMcpKeysByOwner(ownerUID int64) (int64, error) {
	var n int64
	err := mysql.DB.Model(&model.McpAPIKey{}).
		Where("owner_uid = ? AND status <> ?", ownerUID, model.McpKeyStatusRevoked).
		Count(&n).Error
	return n, err
}

// ListMcpKeysByOwner returns every key owned by one user (owner_uid = uid,
// all statuses) newest-first (created_at DESC, id DESC). Keys issued by the
// console / internal issue API carry owner_uid NULL and are never returned.
func ListMcpKeysByOwner(ownerUID int64) ([]model.McpAPIKey, error) {
	var rows []model.McpAPIKey
	err := mysql.DB.Where("owner_uid = ?", ownerUID).
		Order("created_at DESC").Order("id DESC").Find(&rows).Error
	if err != nil {
		return nil, err
	}
	return rows, nil
}

// TransitionMcpKey applies updates only while the row is in one of
// fromStatuses. RowsAffected == 0 means the row is missing or its status moved
// concurrently (ErrMcpKeyTransitionConflict is returned by callers that need
// the distinction).
func TransitionMcpKey(keyID string, fromStatuses []string, updates map[string]any) (int64, error) {
	query := mysql.DB.Model(&model.McpAPIKey{}).Where("key_id = ?", keyID)
	if len(fromStatuses) > 0 {
		query = query.Where("status IN ?", fromStatuses)
	}
	res := query.Updates(updates)
	return res.RowsAffected, res.Error
}

// RotateMcpKey atomically shortens the old key expiry and inserts the
// replacement row. The guarded old-row update is the commit point: when the old
// key is no longer active the transaction rolls back and the new row is never
// written.
func RotateMcpKey(oldKeyID string, newKey *model.McpAPIKey, oldExpiresAt, now time.Time) error {
	return mysql.DB.Transaction(func(tx *gorm.DB) error {
		res := tx.Model(&model.McpAPIKey{}).
			Where("key_id = ? AND status = ?", oldKeyID, model.McpKeyStatusActive).
			Updates(map[string]any{"expires_at": oldExpiresAt, "updated_at": now})
		if res.Error != nil {
			return res.Error
		}
		if res.RowsAffected == 0 {
			return ErrMcpKeyTransitionConflict
		}
		if err := tx.Create(newKey).Error; err != nil {
			return err
		}
		return nil
	})
}

// TouchMcpKeyLastUsed records a successful verification, writing at most once
// per minInterval: the guard matches only rows whose last_used_at is still
// NULL or older than now-minInterval. UpdateColumn deliberately leaves
// updated_at untouched (last use is not a configuration change). It reports
// whether this call performed the write.
func TouchMcpKeyLastUsed(keyID string, now time.Time, minInterval time.Duration) (bool, error) {
	cutoff := now.Add(-minInterval)
	res := mysql.DB.Model(&model.McpAPIKey{}).
		Where("key_id = ? AND (last_used_at IS NULL OR last_used_at <= ?)", keyID, cutoff).
		UpdateColumn("last_used_at", now)
	if res.Error != nil {
		return false, res.Error
	}
	return res.RowsAffected > 0, nil
}
