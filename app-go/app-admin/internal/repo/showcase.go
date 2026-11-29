// Package repo: admin_showcase_item data access (landing-page showcase CMS).
// Ordering is sort_order ASC, id ASC everywhere the contract exposes a list.
package repo

import (
	"errors"
	"time"

	"app-admin/internal/infra/mysql"
	"app-admin/internal/model"

	"gorm.io/gorm"
)

// Showcase CMS errors (mapped to 404 / 409 at the HTTP boundary).
var (
	ErrShowcaseNotFound  = errors.New("showcase item not found")
	ErrShowcaseKeyExists = errors.New("showcase key already exists")
)

// ListShowcaseItems returns the full catalog in display order.
func ListShowcaseItems() ([]model.ShowcaseItem, error) {
	var items []model.ShowcaseItem
	if err := mysql.DB.Order("sort_order ASC, id ASC").Find(&items).Error; err != nil {
		return nil, err
	}
	return items, nil
}

// GetShowcaseItem loads one row by id (nil, nil when absent).
func GetShowcaseItem(id int64) (*model.ShowcaseItem, error) {
	var it model.ShowcaseItem
	err := mysql.DB.First(&it, id).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &it, nil
}

// GetShowcaseItemByKey loads one row by slug (uniqueness pre-check).
func GetShowcaseItemByKey(key string) (*model.ShowcaseItem, error) {
	var it model.ShowcaseItem
	err := mysql.DB.Where("`key` = ?", key).First(&it).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &it, nil
}

// CountShowcaseItems reports the catalog size (reorder / seed guards).
func CountShowcaseItems() (int64, error) {
	var n int64
	err := mysql.DB.Model(&model.ShowcaseItem{}).Count(&n).Error
	return n, err
}

// CreateShowcaseItem inserts one section; a duplicate slug maps to
// ErrShowcaseKeyExists (409).
func CreateShowcaseItem(it *model.ShowcaseItem) error {
	if err := mysql.DB.Create(it).Error; err != nil {
		if errors.Is(err, gorm.ErrDuplicatedKey) || containsUniqueViolation(err) {
			return ErrShowcaseKeyExists
		}
		return err
	}
	return nil
}

// UpdateShowcaseItem writes the mutable fields of an existing row (full
// replacement, key unchanged). Missing row -> ErrShowcaseNotFound.
func UpdateShowcaseItem(it *model.ShowcaseItem) error {
	now := time.Now()
	res := mysql.DB.Model(&model.ShowcaseItem{}).Where("id = ?", it.ID).Updates(map[string]any{
		"eyebrow":      it.Eyebrow,
		"title":        it.Title,
		"description":  it.Description,
		"bullets_json": it.BulletsJSON,
		"visual_key":   it.VisualKey,
		"cta_label":    it.CTALabel,
		"cta_href":     it.CTAHref,
		"tone":         it.Tone,
		"flip":         it.Flip,
		"sort_order":   it.SortOrder,
		"enabled":      it.Enabled,
		"updated_at":   now,
	})
	if res.Error != nil {
		return res.Error
	}
	if res.RowsAffected == 0 {
		return ErrShowcaseNotFound
	}
	return nil
}

// DeleteShowcaseItem removes one section.
func DeleteShowcaseItem(id int64) error {
	res := mysql.DB.Delete(&model.ShowcaseItem{}, id)
	if res.Error != nil {
		return res.Error
	}
	if res.RowsAffected == 0 {
		return ErrShowcaseNotFound
	}
	return nil
}

// ReorderShowcaseItems assigns sort_order = position (1-based) for every id in
// one transaction. The caller validates that ids is exactly the current set.
func ReorderShowcaseItems(ids []int64) error {
	return mysql.DB.Transaction(func(tx *gorm.DB) error {
		for i, id := range ids {
			res := tx.Model(&model.ShowcaseItem{}).Where("id = ?", id).
				Updates(map[string]any{"sort_order": i + 1, "updated_at": time.Now()})
			if res.Error != nil {
				return res.Error
			}
			if res.RowsAffected == 0 {
				return ErrShowcaseNotFound
			}
		}
		return nil
	})
}
