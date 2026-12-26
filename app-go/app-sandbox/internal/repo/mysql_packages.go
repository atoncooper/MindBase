package repo

import (
	"app-sandbox/internal/utils"
	"context"
	"errors"
	"time"

	"app-sandbox/internal/model"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

// MySQL package-layer stores (sandbox_package*, app-go/app-sandbox/README.md).

func (m *MySQL) GetActiveLayer(ctx context.Context) (*model.SandboxPackageLayer, error) {
	var row model.SandboxPackageLayer
	err := m.db.WithContext(ctx).Where("id = ?", model.PackageLayerRowID).First(&row).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	return &row, nil
}

func (m *MySQL) SaveActiveLayer(ctx context.Context, layer *model.SandboxPackageLayer) error {
	row := *layer
	row.ID = model.PackageLayerRowID
	return m.db.WithContext(ctx).Clauses(clause.OnConflict{
		Columns: []clause.Column{{Name: "id"}},
		DoUpdates: clause.AssignmentColumns([]string{
			"active_build_id", "active_subpath", "packages_json", "python_version",
			"specs_json", "total_size_bytes", "updated_at",
		}),
	}).Create(&row).Error
}

func (m *MySQL) CreateBuild(ctx context.Context, build *model.SandboxPackageBuild) error {
	return m.db.WithContext(ctx).Create(build).Error
}

func (m *MySQL) GetBuild(ctx context.Context, id string) (*model.SandboxPackageBuild, error) {
	var row model.SandboxPackageBuild
	err := m.db.WithContext(ctx).Where("id = ?", id).First(&row).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	return &row, nil
}

func (m *MySQL) UpdateBuild(ctx context.Context, build *model.SandboxPackageBuild) error {
	return m.db.WithContext(ctx).Model(&model.SandboxPackageBuild{}).
		Where("id = ?", build.ID).
		Updates(map[string]any{
			"kind":           build.Kind,
			"specs_json":     build.SpecsJSON,
			"status":         build.Status,
			"stage":          build.Stage,
			"resolved_json":  build.ResolvedJSON,
			"log_text":       build.LogText,
			"volume_subpath": build.VolumeSubpath,
			"python_version": build.PythonVersion,
			"created_by":     build.CreatedBy,
			"error":          build.Error,
			"started_at":     build.StartedAt,
			"finished_at":    build.FinishedAt,
		}).Error
}

func (m *MySQL) ListBuilds(ctx context.Context, limit int) ([]model.SandboxPackageBuild, error) {
	var rows []model.SandboxPackageBuild
	err := m.db.WithContext(ctx).
		Order("created_at DESC, id DESC").Limit(clampLimit(limit)).
		Find(&rows).Error
	return rows, err
}

func (m *MySQL) MarkStaleBuildsFailed(ctx context.Context, now time.Time, reason string) (int64, error) {
	res := m.db.WithContext(ctx).Model(&model.SandboxPackageBuild{}).
		Where("status IN ?", model.PackageActiveStatuses).
		Updates(map[string]any{
			"status":      model.PackageStatusFailed,
			"stage":       "failed",
			"error":       utils.TruncatePackageError(reason),
			"finished_at": now,
		})
	return res.RowsAffected, res.Error
}

func (m *MySQL) ListInstalledPackages(ctx context.Context) ([]model.SandboxPackage, error) {
	var rows []model.SandboxPackage
	err := m.db.WithContext(ctx).Order("name ASC").Find(&rows).Error
	return rows, err
}

func (m *MySQL) ReplaceInstalledPackages(ctx context.Context, packages []model.SandboxPackage) error {
	return m.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		if err := tx.Where("1 = 1").Delete(&model.SandboxPackage{}).Error; err != nil {
			return err
		}
		if len(packages) == 0 {
			return nil
		}
		return tx.CreateInBatches(&packages, 100).Error
	})
}

func (m *MySQL) UpsertPackageEvent(ctx context.Context, event *model.SandboxPackageEvent) error {
	row := *event
	if row.Count <= 0 {
		row.Count = 1
	}
	row.ID = 0
	return m.db.WithContext(ctx).Clauses(clause.OnConflict{
		Columns: []clause.Column{{Name: "name"}, {Name: "module"}, {Name: "source"}},
		DoUpdates: clause.Assignments(map[string]any{
			"count":        gorm.Expr("count + 1"),
			"last_seen_at": row.LastSeenAt,
		}),
	}).Create(&row).Error
}

func (m *MySQL) ListPackageEvents(ctx context.Context, source string, limit int) ([]model.SandboxPackageEvent, error) {
	q := m.db.WithContext(ctx).Model(&model.SandboxPackageEvent{})
	if source != "" {
		q = q.Where("source = ?", source)
	}
	var rows []model.SandboxPackageEvent
	err := q.Order("count DESC, name ASC").Limit(clampLimit(limit)).Find(&rows).Error
	return rows, err
}
