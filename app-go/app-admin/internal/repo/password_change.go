package repo

import (
	"time"

	"app-admin/internal/infra/mysql"
	"app-admin/internal/model"

	"gorm.io/gorm"
)

// ChangeOwnPassword atomically updates the credential, revokes other sessions,
// and records the security event. The old hash prevents concurrent overwrites.
func ChangeOwnPassword(user *model.AdminUser, password, currentToken, ip string) error {
	hash, err := hashPassword(password)
	if err != nil {
		return err
	}
	return mysql.DB.Transaction(func(tx *gorm.DB) error {
		now := time.Now()
		result := tx.Model(&model.AdminUser{}).Where("id = ? AND password_hash = ?", user.ID, user.PasswordHash).Updates(map[string]any{
			"password_hash": hash, "password_updated_at": now, "updated_at": now, "must_change_password": false,
		})
		if result.Error != nil {
			return result.Error
		}
		if result.RowsAffected == 0 {
			return ErrWrongOldPass
		}
		if err := tx.Where("admin_user_id = ? AND session_token <> ?", user.ID, currentToken).Delete(&model.AdminSession{}).Error; err != nil {
			return err
		}
		detail := "self password change; other sessions revoked"
		return tx.Create(&model.AdminAudit{AdminName: user.Username, Action: "change_password", ClientIP: strPtr(ip), Detail: &detail}).Error
	})
}
