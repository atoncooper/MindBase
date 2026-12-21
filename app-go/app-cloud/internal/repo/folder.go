package repo

import (
	"time"

	"app-cloud/internal/model"

	"gorm.io/gorm"
)

// FolderRepo — cloud_folders access (tree, CRUD, soft delete).
type FolderRepo struct{}

func NewFolderRepo() *FolderRepo { return &FolderRepo{} }

// ListByUID returns all active folders of a user (tree assembled in service).
func (r *FolderRepo) ListByUID(db *gorm.DB, uid int64) ([]model.CloudFolder, error) {
	var rows []model.CloudFolder
	err := db.Where("uid = ? AND deleted_at IS NULL", uid).
		Order("COALESCE(sort_order, 0), id").Find(&rows).Error
	return rows, err
}

// ListByParent returns the active folders directly under parentID (nil = root),
// ordered by name. Only one level is read: the M2M listing contract is
// per-directory so callers can walk the tree without buffering all folders.
func (r *FolderRepo) ListByParent(db *gorm.DB, uid int64, parentID *int64) ([]model.CloudFolder, error) {
	var rows []model.CloudFolder
	q := db.Where("uid = ? AND deleted_at IS NULL", uid)
	if parentID == nil {
		q = q.Where("parent_id IS NULL")
	} else {
		q = q.Where("parent_id = ?", *parentID)
	}
	err := q.Order("name, id").Find(&rows).Error
	return rows, err
}

// GetByID returns one active folder (owner-checked).
func (r *FolderRepo) GetByID(db *gorm.DB, id int64, uid int64) (*model.CloudFolder, error) {
	var f model.CloudFolder
	err := db.Where("id = ? AND uid = ? AND deleted_at IS NULL", id, uid).First(&f).Error
	if err != nil {
		if err == gorm.ErrRecordNotFound {
			return nil, nil
		}
		return nil, err
	}
	return &f, nil
}

// Create inserts a folder; parent ownership is validated by the service.
func (r *FolderRepo) Create(db *gorm.DB, f *model.CloudFolder) error {
	now := time.Now()
	if f.CreatedAt == nil {
		f.CreatedAt = &now
	}
	if f.UpdatedAt == nil {
		f.UpdatedAt = &now
	}
	return db.Create(f).Error
}

// Update patches name and/or parent_id (owner-checked). Pass hasParent to
// distinguish "not provided" from "explicitly NULL" (move to root).
func (r *FolderRepo) Update(db *gorm.DB, id int64, uid int64, fields map[string]any) error {
	if len(fields) == 0 {
		return nil
	}
	fields["updated_at"] = time.Now()
	res := db.Model(&model.CloudFolder{}).
		Where("id = ? AND uid = ? AND deleted_at IS NULL", id, uid).Updates(fields)
	if res.Error != nil {
		return res.Error
	}
	if res.RowsAffected == 0 {
		return gorm.ErrRecordNotFound
	}
	return nil
}

// SubtreeIDs collects folder_id and (when includeChildren) all descendant
// ids via recursive CTE.
func (r *FolderRepo) SubtreeIDs(db *gorm.DB, id int64, uid int64, includeChildren bool) ([]int64, error) {
	if !includeChildren {
		return []int64{id}, nil
	}
	var ids []int64
	err := db.Raw(`
		WITH RECURSIVE subtree AS (
			SELECT id, 0 AS depth FROM cloud_folders
				WHERE id = ? AND uid = ? AND deleted_at IS NULL
			UNION
			SELECT c.id, s.depth + 1 FROM cloud_folders c
				JOIN subtree s ON c.parent_id = s.id
				WHERE c.deleted_at IS NULL AND s.depth < 64
		)
		SELECT id FROM subtree`, id, uid).Scan(&ids).Error
	return ids, err
}

// ListByIDs returns the active folders of one user restricted to ids. Used to
// label a shared subtree without loading the owner's entire folder tree.
func (r *FolderRepo) ListByIDs(db *gorm.DB, uid int64, ids []int64) ([]model.CloudFolder, error) {
	var rows []model.CloudFolder
	if len(ids) == 0 {
		return rows, nil
	}
	err := db.Where("uid = ? AND deleted_at IS NULL AND id IN ?", uid, ids).Find(&rows).Error
	return rows, err
}

// SoftDeleteTree soft-deletes the folder (and its subtree when includeChildren,
// since files' folder_id would dangle otherwise).
func (r *FolderRepo) SoftDeleteTree(db *gorm.DB, ids []int64, uid int64) (int64, error) {
	now := time.Now()
	res := db.Model(&model.CloudFolder{}).
		Where("uid = ? AND id IN ?", uid, ids).
		Updates(map[string]any{"deleted_at": now, "updated_at": now})
	return res.RowsAffected, res.Error
}

// UpdateCounts recomputes video_count for every folder of a user from the
// live cloud_files rows (one-shot repair, parity with recalc_all_counts).
func (r *FolderRepo) UpdateCounts(db *gorm.DB, uid int64) error {
	return db.Exec(`
		UPDATE cloud_folders f
		LEFT JOIN (
			SELECT folder_id, COUNT(*) AS c FROM cloud_files
			WHERE uid = ? AND deleted_at IS NULL AND folder_id IS NOT NULL
			GROUP BY folder_id
		) x ON x.folder_id = f.id
		SET f.video_count = COALESCE(x.c, 0)
		WHERE f.uid = ? AND f.deleted_at IS NULL`, uid, uid).Error
}
