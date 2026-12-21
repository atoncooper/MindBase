// Package repo: AI quota plan access over the SECOND connection (app_pay).
//
// pay_ai_quota_plan / pay_ai_quota_setting are owned by app-pay (Flyway V13);
// the console is the write path for members' Credits allowances. No raw SQL.
package repo

import (
	"time"

	"app-admin/internal/infra/mysql"
	"app-admin/internal/model"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

// ListAiQuotaPlans returns all tier rows (caller sorts for display).
func ListAiQuotaPlans() ([]model.PayAiQuotaPlan, error) {
	var rows []model.PayAiQuotaPlan
	if err := mysql.PayDB.Find(&rows).Error; err != nil {
		return nil, err
	}
	return rows, nil
}

// GetAiQuotaSetting returns the singleton policy row (id=1), or nil when unseeded.
func GetAiQuotaSetting() (*model.PayAiQuotaSetting, error) {
	var row model.PayAiQuotaSetting
	err := mysql.PayDB.Where("id = ?", 1).First(&row).Error
	if isNotFound(err) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &row, nil
}

// SaveAiQuotaCatalog replaces the four tier rows + the singleton setting in one
// transaction. Rows are upserted so a fresh/dev database with missing seed rows
// can still be filled from the console and re-saving unchanged values is safe.
func SaveAiQuotaCatalog(plans []model.PayAiQuotaPlan, referencePricePerMtok float64, now time.Time) error {
	return mysql.PayDB.Transaction(func(tx *gorm.DB) error {
		for i := range plans {
			p := plans[i]
			p.UpdatedAt = now
			if err := tx.Clauses(clause.OnConflict{
				Columns: []clause.Column{{Name: "tier"}},
				DoUpdates: clause.AssignmentColumns([]string{
					"five_hour_tokens", "daily_tokens", "monthly_tokens",
					"coding_plan_daily_turns", "updated_at",
				}),
			}).Create(&p).Error; err != nil {
				return err
			}
		}
		return tx.Clauses(clause.OnConflict{
			Columns: []clause.Column{{Name: "id"}},
			DoUpdates: clause.AssignmentColumns([]string{
				"reference_price_per_mtok", "updated_at",
			}),
		}).Create(&model.PayAiQuotaSetting{
			ID:                    1,
			ReferencePricePerMtok: referencePricePerMtok,
			UpdatedAt:             now,
		}).Error
	})
}

// GetAiQuotaPolicy returns the singleton AI quota policy row (id=1), or nil when unseeded.
func GetAiQuotaPolicy() (*model.PayAiQuotaPolicy, error) {
	var row model.PayAiQuotaPolicy
	err := mysql.PayDB.Where("id = ?", 1).First(&row).Error
	if isNotFound(err) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &row, nil
}

// SaveAiQuotaPolicy upserts the singleton policy row.
func SaveAiQuotaPolicy(policyJSON string, now time.Time) error {
	return mysql.PayDB.Clauses(clause.OnConflict{
		Columns:   []clause.Column{{Name: "id"}},
		DoUpdates: clause.AssignmentColumns([]string{"policy_json", "updated_at"}),
	}).Create(&model.PayAiQuotaPolicy{ID: 1, PolicyJSON: policyJSON, UpdatedAt: now}).Error
}

// ListTierResourceQuotas returns the four tier rows (caller orders for display).
func ListTierResourceQuotas() ([]model.PayTierResourceQuota, error) {
	var rows []model.PayTierResourceQuota
	if err := mysql.PayDB.Find(&rows).Error; err != nil {
		return nil, err
	}
	return rows, nil
}

// SaveTierResourceQuotas upserts all tier rows in one transaction.
func SaveTierResourceQuotas(rows []model.PayTierResourceQuota, now time.Time) error {
	return mysql.PayDB.Transaction(func(tx *gorm.DB) error {
		for i := range rows {
			p := rows[i]
			p.UpdatedAt = now
			if err := tx.Clauses(clause.OnConflict{
				Columns: []clause.Column{{Name: "tier"}},
				DoUpdates: clause.AssignmentColumns([]string{
					"cloud_storage_bytes", "sandbox_academic_run", "sandbox_concurrent",
					"sandbox_cpu_seconds", "sandbox_artifact_bytes", "sandbox_workspace_bytes",
					"sandbox_artifact_quota_bytes", "sandbox_artifact_ttl_seconds", "updated_at",
				}),
			}).Create(&p).Error; err != nil {
				return err
			}
		}
		return nil
	})
}
