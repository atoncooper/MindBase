package repo

import (
	"errors"
	"strconv"
	"strings"
	"time"

	"app-admin/internal/infra/mysql"
	"app-admin/internal/model"

	"gorm.io/gorm"
)

// UpdateOwnProfile commits the profile and its audit record together.
func UpdateOwnProfile(id int64, username string, updates map[string]any, fields string, ip string) error {
	return mysql.DB.Transaction(func(tx *gorm.DB) error {
		for key, value := range updates {
			if value == nil {
				updates[key] = gorm.Expr("NULL")
			}
		}
		updates["updated_at"] = time.Now()
		result := tx.Model(&model.AdminUser{}).Where("id = ?", id).Updates(updates)
		if result.Error != nil {
			if (errors.Is(result.Error, gorm.ErrDuplicatedKey) || containsUniqueViolation(result.Error)) && strings.Contains(strings.ToLower(result.Error.Error()), "email") {
				return ErrEmailExists
			}
			return result.Error
		}
		if result.RowsAffected == 0 {
			return ErrUserNotFound
		}
		targetType, targetID, detail := "admin_user", strconv.FormatInt(id, 10), "fields="+fields
		return tx.Create(&model.AdminAudit{AdminName: username, Action: "profile_update", TargetType: &targetType, TargetID: &targetID, Detail: &detail, ClientIP: strPtr(ip)}).Error
	})
}
