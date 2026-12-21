// Package repo is the data-access layer for the auth tables. Pure GORM
// queries — business rules live in internal/service.
package repo

import (
	"time"

	"app-user/internal/model/auth"

	"gorm.io/gorm"
)

// OAuthServerRepo — persistence for the built-in OAuth 2.1 authorization server
// (DCR clients, one-time authorization codes, opaque access/refresh tokens).
type OAuthServerRepo struct{}

func NewOAuthServerRepo() *OAuthServerRepo { return &OAuthServerRepo{} }

// CreateClient stores one dynamically registered public client.
func (r *OAuthServerRepo) CreateClient(db *gorm.DB, c *model.OAuthClient) error {
	return db.Create(c).Error
}

// FindClient looks up a DCR client by client_id; nil when absent.
func (r *OAuthServerRepo) FindClient(db *gorm.DB, clientID string) (*model.OAuthClient, error) {
	var c model.OAuthClient
	err := db.Where("client_id = ?", clientID).First(&c).Error
	if err == gorm.ErrRecordNotFound {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &c, nil
}

// CreateCode stores a hashed, single-use authorization code.
func (r *OAuthServerRepo) CreateCode(db *gorm.DB, c *model.OAuthCode) error {
	return db.Create(c).Error
}

// FindCode looks up an authorization code by its SHA-256 hash.
func (r *OAuthServerRepo) FindCode(db *gorm.DB, codeHash string) (*model.OAuthCode, error) {
	var c model.OAuthCode
	err := db.Where("code_hash = ?", codeHash).First(&c).Error
	if err == gorm.ErrRecordNotFound {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &c, nil
}

// ConsumeCode atomically marks a code as used. It returns false when another
// request already consumed it (or it is gone), which the caller maps to
// invalid_grant.
func (r *OAuthServerRepo) ConsumeCode(db *gorm.DB, codeHash string, now time.Time) (bool, error) {
	res := db.Model(&model.OAuthCode{}).
		Where("code_hash = ? AND used_at IS NULL", codeHash).
		Update("used_at", now)
	if res.Error != nil {
		return false, res.Error
	}
	return res.RowsAffected == 1, nil
}

// CreateToken stores one hashed access token row (with an optional refresh token).
func (r *OAuthServerRepo) CreateToken(db *gorm.DB, t *model.OAuthToken) error {
	return db.Create(t).Error
}

// FindTokenByAccessHash looks up an access token row by its SHA-256 hash.
func (r *OAuthServerRepo) FindTokenByAccessHash(db *gorm.DB, accessHash string) (*model.OAuthToken, error) {
	var t model.OAuthToken
	err := db.Where("access_hash = ?", accessHash).First(&t).Error
	if err == gorm.ErrRecordNotFound {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &t, nil
}

// FindTokenByRefreshHash looks up a refresh token row by its SHA-256 hash.
func (r *OAuthServerRepo) FindTokenByRefreshHash(db *gorm.DB, refreshHash string) (*model.OAuthToken, error) {
	var t model.OAuthToken
	err := db.Where("refresh_hash = ?", refreshHash).First(&t).Error
	if err == gorm.ErrRecordNotFound {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &t, nil
}

// RevokeTokenRow atomically revokes one token row (used for refresh rotation
// and revocation). A false result means it was already revoked concurrently.
func (r *OAuthServerRepo) RevokeTokenRow(db *gorm.DB, id uint64, now time.Time) (bool, error) {
	res := db.Model(&model.OAuthToken{}).
		Where("id = ? AND revoked_at IS NULL", id).
		Update("revoked_at", now)
	if res.Error != nil {
		return false, res.Error
	}
	return res.RowsAffected == 1, nil
}

// RevokeAllForUser invalidates every OAuth credential of a user: active
// access/refresh token rows get revoked_at and unused authorization codes get
// used_at. Called on password reset / logout-all so OAuth grants cannot outlive
// the session that authorized them.
func (r *OAuthServerRepo) RevokeAllForUser(db *gorm.DB, uid int64, now time.Time) error {
	return db.Transaction(func(tx *gorm.DB) error {
		if err := tx.Model(&model.OAuthToken{}).
			Where("uid = ? AND revoked_at IS NULL", uid).
			Update("revoked_at", now).Error; err != nil {
			return err
		}
		return tx.Model(&model.OAuthCode{}).
			Where("uid = ? AND used_at IS NULL", uid).
			Update("used_at", now).Error
	})
}

// RevokeByHashForClient revokes an access or refresh token only when it belongs
// to the authenticated client. Unknown/foreign tokens are a no-op (RFC 7009
// requires 200 and no token existence oracle).
func (r *OAuthServerRepo) RevokeByHashForClient(db *gorm.DB, hash, clientID string, now time.Time) (int64, error) {
	res := db.Model(&model.OAuthToken{}).
		Where("(access_hash = ? OR refresh_hash = ?) AND client_id = ? AND revoked_at IS NULL", hash, hash, clientID).
		Update("revoked_at", now)
	return res.RowsAffected, res.Error
}
