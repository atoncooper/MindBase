// Package repo: enterprise console-account lifecycle data access (extended
// profile fields, status, lock state, email uniqueness). Business rules live in
// internal/service; this file is SQL only.
package repo

import (
	"errors"
	"strings"
	"time"

	"app-admin/internal/infra/mysql"
	"app-admin/internal/model"

	"gorm.io/gorm"
)

// ErrEmailExists is returned when the unique email index (or the pre-check)
// collides. The account endpoints answer 409 for both ErrUserExists and this.
var ErrEmailExists = errors.New("email already exists")

// CreateAdminUserRecord inserts a fully populated console account (used by the
// enterprise create flows). Name/email collisions surface as ErrUserExists /
// ErrEmailExists.
func CreateAdminUserRecord(u *model.AdminUser) (*model.AdminUser, error) {
	now := time.Now()
	if u.CreatedAt == nil {
		u.CreatedAt = &now
	}
	u.UpdatedAt = &now
	if u.DisplayName == "" {
		u.DisplayName = u.Username
	}
	if u.Status == "" {
		u.Status = model.AdminStatusActive
	}
	if err := mysql.DB.Create(u).Error; err != nil {
		if errors.Is(err, gorm.ErrDuplicatedKey) || containsUniqueViolation(err) {
			if strings.Contains(strings.ToLower(err.Error()), "email") {
				return nil, ErrEmailExists
			}
			return nil, ErrUserExists
		}
		return nil, err
	}
	return u, nil
}

// GetUserByEmail resolves an account by email (case-insensitive pre-check in
// front of the nullable unique index).
func GetUserByEmail(email string) (*model.AdminUser, error) {
	email = strings.TrimSpace(email)
	if email == "" {
		return nil, nil
	}
	var u model.AdminUser
	err := mysql.DB.Where("LOWER(email) = ?", strings.ToLower(email)).First(&u).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &u, nil
}

// UpdateAdminUserFields applies a partial update and bumps updated_at. A
// missing row yields ErrUserNotFound.
func UpdateAdminUserFields(id int64, updates map[string]any) error {
	// GORM map updates skip nil values; a nil here means "clear the column"
	// (email / locked_until), so translate it into an explicit SQL NULL.
	for key, value := range updates {
		if value == nil {
			updates[key] = gorm.Expr("NULL")
		}
	}
	updates["updated_at"] = time.Now()
	res := mysql.DB.Model(&model.AdminUser{}).Where("id = ?", id).Updates(updates)
	if res.Error != nil {
		return res.Error
	}
	if res.RowsAffected == 0 {
		return ErrUserNotFound
	}
	return nil
}

// SetUserStatus flips admin_user.status (active / disabled / invited).
func SetUserStatus(id int64, status string) error {
	return UpdateAdminUserFields(id, map[string]any{"status": status})
}

// CountActiveAdmins counts accounts that can still administer the console:
// role=admin AND status=active (an empty status counts as active for rows that
// predate the lifecycle columns). Drives the last-admin guards.
func CountActiveAdmins() (int64, error) {
	var n int64
	err := mysql.DB.Model(&model.AdminUser{}).
		Where("role = ? AND (status = ? OR status = '')", RoleAdmin, model.AdminStatusActive).
		Count(&n).Error
	return n, err
}

// RecordLoginFailure increments failed_logins atomically and reports the new
// value so the caller can decide whether to lock the account.
func RecordLoginFailure(id int64) (int, error) {
	res := mysql.DB.Model(&model.AdminUser{}).Where("id = ?", id).
		UpdateColumn("failed_logins", gorm.Expr("failed_logins + 1"))
	if res.Error != nil {
		return 0, res.Error
	}
	if res.RowsAffected == 0 {
		return 0, ErrUserNotFound
	}
	var u model.AdminUser
	if err := mysql.DB.Select("failed_logins").First(&u, id).Error; err != nil {
		return 0, err
	}
	return u.FailedLogins, nil
}

// LockAccount hard-locks the account until the given instant.
func LockAccount(id int64, until time.Time) error {
	return UpdateAdminUserFields(id, map[string]any{"locked_until": until})
}

// ResetLoginFailures clears failed_logins + locked_until (successful login or
// an admin unlock).
func ResetLoginFailures(id int64) error {
	return UpdateAdminUserFields(id, map[string]any{
		"failed_logins": 0,
		"locked_until":  nil,
	})
}

// ActivateUserPassword stores a new password and activates the account in one
// update: status=active, must_change_password=false, password_updated_at=now,
// failure/lock state cleared. Used by the public activation flow only.
func ActivateUserPassword(id int64, password string) error {
	hash, err := hashPassword(password)
	if err != nil {
		return err
	}
	res := mysql.DB.Model(&model.AdminUser{}).Where("id = ?", id).Updates(map[string]any{
		"password_hash":        hash,
		"status":               model.AdminStatusActive,
		"must_change_password": false,
		"password_updated_at":  time.Now(),
		"failed_logins":        0,
		"locked_until":         gorm.Expr("NULL"),
		"updated_at":           time.Now(),
	})
	if res.Error != nil {
		return res.Error
	}
	if res.RowsAffected == 0 {
		return ErrUserNotFound
	}
	return nil
}

// UnlockUser clears the failed-login counters (admin unlock endpoint).
func UnlockUser(id int64) error {
	return ResetLoginFailures(id)
}
