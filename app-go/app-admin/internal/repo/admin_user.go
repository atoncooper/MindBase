// Package repo: admin console accounts, DB sessions, admin-plane queries and
// the single controlled write onto the shared schema (cloud_shares moderation
// columns). Everything here is the data-access layer; business rules live in
// internal/service.
package repo

import (
	"errors"
	"fmt"
	"strings"
	"time"

	"app-admin/internal/infra/mysql"
	"app-admin/internal/model"

	"golang.org/x/crypto/bcrypt"
	"gorm.io/gorm"
)

// Console roles. Every role can read the console and change its own password;
// write access is split by domain so accounts follow least privilege:
//
//	admin            - super admin: every write + console account management
//	moderator        - content review: share moderation + controlled preview
//	pay_operator     - payment ops: SKU, membership quota, grants, refund review
//	sandbox_operator - sandbox ops: cancel/release/console/packages/storage
//	mcp_operator     - MCP access-key lifecycle
//	viewer           - read only
const (
	RoleAdmin           = "admin"
	RoleModerator       = "moderator"
	RolePayOperator     = "pay_operator"
	RoleSandboxOperator = "sandbox_operator"
	RoleMcpOperator     = "mcp_operator"
	RoleViewer          = "viewer"
)

// adminRoles is the complete, ordered role catalogue used for validation and
// the console account UI. Keep it in sync with frontend-admin/src/roles.ts.
var adminRoles = []string{
	RoleAdmin,
	RoleModerator,
	RolePayOperator,
	RoleSandboxOperator,
	RoleMcpOperator,
	RoleViewer,
}

// AdminRoles returns a copy of the supported console roles.
func AdminRoles() []string {
	return append([]string(nil), adminRoles...)
}

// IsValidAdminRole reports whether role is one of the supported console roles.
func IsValidAdminRole(role string) bool {
	for _, r := range adminRoles {
		if r == role {
			return true
		}
	}
	return false
}

var (
	ErrUserNotFound   = errors.New("admin user not found")
	ErrUserExists     = errors.New("username already exists")
	ErrWeakPassword   = errors.New("new password must be at least 8 characters")
	ErrWrongOldPass   = errors.New("old password incorrect")
	ErrSessionExpired = errors.New("session expired or unknown")
)

// ── accounts ─────────────────────────────────────────────────────────────

func GetUserByUsername(username string) (*model.AdminUser, error) {
	var u model.AdminUser
	err := mysql.DB.Where("username = ?", username).First(&u).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &u, nil
}

func GetUserByID(id int64) (*model.AdminUser, error) {
	var u model.AdminUser
	err := mysql.DB.First(&u, id).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &u, nil
}

// CountAdminUsers reports the number of console accounts (seed guard).
func CountAdminUsers() (int64, error) {
	var n int64
	err := mysql.DB.Model(&model.AdminUser{}).Count(&n).Error
	return n, err
}

func hashPassword(password string) (string, error) {
	hash, err := bcrypt.GenerateFromPassword([]byte(password), bcrypt.DefaultCost)
	if err != nil {
		return "", fmt.Errorf("hash password: %w", err)
	}
	return string(hash), nil
}

// EnsureSeedAdmin preserves an existing unique active super administrator,
// even when the configured seed username has changed.
func EnsureSeedAdmin(username, password string) error {
	var admins []model.AdminUser
	if err := mysql.DB.Where("role = ?", RoleAdmin).Find(&admins).Error; err != nil {
		return err
	}
	if len(admins) > 1 {
		return fmt.Errorf("存在多个超级管理员，请先确定唯一管理员")
	}
	if len(admins) == 1 {
		if admins[0].Status != "" && admins[0].Status != model.AdminStatusActive {
			return fmt.Errorf("唯一超级管理员未启用，请先恢复该账户")
		}
		return nil
	}
	existing, err := GetUserByUsername(username)
	if err != nil {
		return err
	}
	if existing != nil {
		return fmt.Errorf("没有超级管理员，且初始账户名已被普通账户占用")
	}
	hash, err := hashPassword(password)
	if err != nil {
		return err
	}
	u := &model.AdminUser{
		Username:           username,
		PasswordHash:       hash,
		Role:               RoleAdmin,
		MustChangePassword: true,
		DisplayName:        username,
		Status:             model.AdminStatusActive,
		CreatedBy:          "system",
	}
	return mysql.DB.Create(u).Error
}

// SetUserPassword re-hashes and stores a new password, optionally clearing
// must_change_password (self-service change via /api/me/password).
func SetUserPassword(id int64, password string, clearMustChange bool) error {
	if len(password) < 8 {
		return ErrWeakPassword
	}
	hash, err := hashPassword(password)
	if err != nil {
		return err
	}
	updates := map[string]any{
		"password_hash":       hash,
		"password_updated_at": time.Now(),
		"updated_at":          time.Now(),
	}
	if clearMustChange {
		updates["must_change_password"] = false
	}
	res := mysql.DB.Model(&model.AdminUser{}).Where("id = ?", id).Updates(updates)
	if res.Error != nil {
		return res.Error
	}
	if res.RowsAffected == 0 {
		return ErrUserNotFound
	}
	return nil
}

// TouchLogin stamps the successful-login metadata and clears the failure /
// lock state: last_login_at, last_login_ip, failed_logins=0, locked_until=NULL.
func TouchLogin(id int64, ip string) error {
	return UpdateAdminUserFields(id, map[string]any{
		"last_login_at": time.Now(),
		"last_login_ip": truncate(ip, 64),
		"failed_logins": 0,
		"locked_until":  nil,
	})
}

func containsUniqueViolation(err error) bool {
	if err == nil {
		return false
	}
	msg := err.Error()
	return strings.Contains(msg, "Duplicate entry") || strings.Contains(msg, "UNIQUE constraint failed")
}

// ── console account management (admin-only /api/console/users) ───────────

// ListAdminUsers returns every console account ordered by username (the /api/console/users contract: username ASC).
func ListAdminUsers() ([]model.AdminUser, error) {
	var users []model.AdminUser
	if err := mysql.DB.Order("username ASC").Find(&users).Error; err != nil {
		return nil, err
	}
	return users, nil
}

// CreateAdminUser inserts a new console account. New accounts must change the
// password on first login, exactly like the seeded admin. Duplicate usernames
// surface as ErrUserExists (409 at the HTTP boundary).
func CreateAdminUser(username, password, role string) (*model.AdminUser, error) {
	hash, err := hashPassword(password)
	if err != nil {
		return nil, err
	}
	now := time.Now()
	u := &model.AdminUser{
		Username:           username,
		PasswordHash:       hash,
		Role:               role,
		MustChangePassword: true,
		DisplayName:        username,
		Status:             model.AdminStatusActive,
		CreatedBy:          "system",
		CreatedAt:          &now,
		UpdatedAt:          &now,
	}
	if err := mysql.DB.Create(u).Error; err != nil {
		if errors.Is(err, gorm.ErrDuplicatedKey) || containsUniqueViolation(err) {
			return nil, ErrUserExists
		}
		return nil, err
	}
	return u, nil
}

// ResetUserPassword sets a new password AND forces a password change on the
// next login (admin-initiated reset). Sessions are invalidated by the caller
// (repo.DeleteUserSessions) so a stolen cookie cannot survive a reset.
func ResetUserPassword(id int64, password string) error {
	if len(password) < 8 {
		return ErrWeakPassword
	}
	hash, err := hashPassword(password)
	if err != nil {
		return err
	}
	res := mysql.DB.Model(&model.AdminUser{}).Where("id = ?", id).Updates(map[string]any{
		"password_hash":        hash,
		"must_change_password": true,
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

// DeleteAdminUser removes one console account (sessions are deleted first by
// the service so no orphan session can resolve a deleted user).
func DeleteAdminUser(id int64) error {
	res := mysql.DB.Delete(&model.AdminUser{}, id)
	if res.Error != nil {
		return res.Error
	}
	if res.RowsAffected == 0 {
		return ErrUserNotFound
	}
	return nil
}

// CountAdminUsersByRole reports how many accounts carry role (last-admin guard).
func CountAdminUsersByRole(role string) (int64, error) {
	var n int64
	err := mysql.DB.Model(&model.AdminUser{}).Where("role = ?", role).Count(&n).Error
	return n, err
}
