package repo

import (
	"context"
	"time"

	"app-sandbox/internal/model"
)

// PackageRepo is the package-layer access contract: the single active layer
// row, the resolve/install jobs, and the normalized installed-package list.
type PackageRepo interface {
	// GetActiveLayer returns the active manifest row (ErrNotFound when no layer
	// has ever been published).
	GetActiveLayer(ctx context.Context) (*model.SandboxPackageLayer, error)
	// SaveActiveLayer upserts the single row (id=model.PackageLayerRowID).
	SaveActiveLayer(ctx context.Context, layer *model.SandboxPackageLayer) error

	CreateBuild(ctx context.Context, build *model.SandboxPackageBuild) error
	GetBuild(ctx context.Context, id string) (*model.SandboxPackageBuild, error)
	// UpdateBuild persists the whole row (status/stage/log/resolved/volume).
	UpdateBuild(ctx context.Context, build *model.SandboxPackageBuild) error
	// ListBuilds returns the most recent jobs (newest first).
	ListBuilds(ctx context.Context, limit int) ([]model.SandboxPackageBuild, error)
	// MarkStaleBuildsFailed fails every queued/resolving/installing job left
	// behind by a restart (the builder sandbox died with the process).
	MarkStaleBuildsFailed(ctx context.Context, now time.Time, reason string) (int64, error)

	// ListInstalledPackages returns the active build's installed packages.
	ListInstalledPackages(ctx context.Context) ([]model.SandboxPackage, error)
	// ReplaceInstalledPackages atomically replaces the installed manifest.
	ReplaceInstalledPackages(ctx context.Context, packages []model.SandboxPackage) error
}

// PackageEventRepo is the missing-dependency telemetry contract.
type PackageEventRepo interface {
	// UpsertPackageEvent increments count and refreshes last_seen_at for the
	// UNIQUE(name, module, source) row, inserting it with count=1 on first sight.
	UpsertPackageEvent(ctx context.Context, event *model.SandboxPackageEvent) error
	// ListPackageEvents returns the hottest rows first (source filter optional).
	ListPackageEvents(ctx context.Context, source string, limit int) ([]model.SandboxPackageEvent, error)
}
