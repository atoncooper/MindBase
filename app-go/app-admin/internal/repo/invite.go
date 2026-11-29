// Package repo: admin_invite data access (single-use console activation
// tokens). The raw token never reaches this layer — only its SHA-256 hex digest
// is stored and looked up.
package repo

import (
	"errors"
	"time"

	"app-admin/internal/infra/mysql"
	"app-admin/internal/model"

	"gorm.io/gorm"
)

// ErrInviteNotFound is returned when no invite row matches the token hash.
var ErrInviteNotFound = errors.New("admin invite not found")

// CreateInvite persists one activation invitation.
func CreateInvite(inv *model.AdminInvite) error {
	if inv.CreatedAt == nil {
		now := time.Now()
		inv.CreatedAt = &now
	}
	return mysql.DB.Create(inv).Error
}

// GetInviteByTokenHash resolves a token digest (nil, nil when unknown).
func GetInviteByTokenHash(hash string) (*model.AdminInvite, error) {
	var inv model.AdminInvite
	err := mysql.DB.Where("token_hash = ?", hash).First(&inv).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &inv, nil
}

// LatestInviteForUser returns the most recent invitation of an account
// (used_at IS NULL or not) — console list/detail display.
func LatestInviteForUser(userID int64) (*model.AdminInvite, error) {
	var inv model.AdminInvite
	err := mysql.DB.Where("admin_user_id = ?", userID).Order("id DESC").First(&inv).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &inv, nil
}

// ListPendingInvites returns every unconsumed invitation (one row per account
// at most after rotation, but the map keeps the latest by user id).
func ListPendingInvites() ([]model.AdminInvite, error) {
	var invites []model.AdminInvite
	if err := mysql.DB.Where("used_at IS NULL").Order("id DESC").Find(&invites).Error; err != nil {
		return nil, err
	}
	return invites, nil
}

// DeleteUnusedInvitesForUser removes the account's outstanding invitations
// before a rotation, so only the freshest link stays valid.
func DeleteUnusedInvitesForUser(userID int64) error {
	return mysql.DB.Where("admin_user_id = ? AND used_at IS NULL", userID).
		Delete(&model.AdminInvite{}).Error
}

// MarkInviteUsed consumes an invitation exactly once (used_at IS NULL guard).
// A second consumption reports ErrInviteNotFound, which the activate flow maps
// onto "链接已使用".
func MarkInviteUsed(id int64, now time.Time) error {
	res := mysql.DB.Model(&model.AdminInvite{}).
		Where("id = ? AND used_at IS NULL", id).
		Update("used_at", now)
	if res.Error != nil {
		return res.Error
	}
	if res.RowsAffected == 0 {
		return ErrInviteNotFound
	}
	return nil
}
