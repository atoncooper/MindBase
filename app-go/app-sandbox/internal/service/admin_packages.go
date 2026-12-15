package service

import (
	"context"

	"app-sandbox/internal/model"
)

// Package-layer admin facade (app-go/app-sandbox/README.md). The heavy lifting lives
// in PackageService; AdminService only forwards so the HTTP layer keeps a single
// admin dependency and every admin read stays in one place.

// Packages returns the active-layer/installed-packages aggregate.
func (s *AdminService) Packages(ctx context.Context) (PackageSnapshot, error) {
	if s.packages == nil {
		return PackageSnapshot{}, nil
	}
	return s.packages.Snapshot(ctx)
}

// PackageEvents returns the missing-dependency telemetry rows.
func (s *AdminService) PackageEvents(ctx context.Context, source string, limit int) ([]model.SandboxPackageEvent, error) {
	if s.packages == nil {
		return []model.SandboxPackageEvent{}, nil
	}
	return s.packages.Events(ctx, source, limit)
}

// ResolvePackages queues a dry-run dependency resolution job.
func (s *AdminService) ResolvePackages(ctx context.Context, specs []string, python, actor, requestID string) (*model.SandboxPackageBuild, error) {
	if s.packages == nil {
		return nil, ErrPackagesDisabled
	}
	return s.packages.StartResolve(ctx, specs, python, actor, requestID)
}

// InstallPackages queues a layer build/activation job.
func (s *AdminService) InstallPackages(ctx context.Context, specs []string, note, actor, requestID string) (*model.SandboxPackageBuild, error) {
	if s.packages == nil {
		return nil, ErrPackagesDisabled
	}
	return s.packages.StartInstall(ctx, specs, note, actor, requestID)
}

// PackageJobs returns the recent build jobs.
func (s *AdminService) PackageJobs(ctx context.Context, limit int) ([]model.SandboxPackageBuild, error) {
	if s.packages == nil {
		return []model.SandboxPackageBuild{}, nil
	}
	return s.packages.Jobs(ctx, limit)
}

// PackageJob returns one build job.
func (s *AdminService) PackageJob(ctx context.Context, id string) (*model.SandboxPackageBuild, error) {
	if s.packages == nil {
		return nil, ErrPackageJobNotFound
	}
	return s.packages.Job(ctx, id)
}

// SearchPackages filters the cached PyPI project-name index for the admin
// "安装依赖" search box (app-go/app-sandbox/README.md).
func (s *AdminService) SearchPackages(ctx context.Context, query string, limit int) ([]PackageSearchHit, error) {
	if s.packages == nil {
		return nil, packageSearchError(ErrPackageIndexUnavailable, "包索引不可用，请检查沙箱出口网络/代理")
	}
	return s.packages.SearchPackages(ctx, query, limit)
}

// PackageVersions lists the installable releases of one distribution.
func (s *AdminService) PackageVersions(ctx context.Context, name string) (*PackageVersionInfo, error) {
	if s.packages == nil {
		return nil, packageSearchError(ErrPackageIndexUnavailable, "PyPI 版本接口不可用，请检查沙箱出口网络/代理")
	}
	return s.packages.PackageVersions(ctx, name)
}

// RollbackPackages re-activates a published build and returns its manifest.
func (s *AdminService) RollbackPackages(ctx context.Context, buildID, actor, requestID string) (*model.SandboxPackageLayer, ResolvedTree, error) {
	if s.packages == nil {
		return nil, ResolvedTree{}, ErrPackagesDisabled
	}
	layer, err := s.packages.Rollback(ctx, buildID, actor, requestID)
	if err != nil {
		return nil, ResolvedTree{}, err
	}
	tree, _ := DecodeResolvedTree(layer.PackagesJSON)
	return layer, tree, nil
}
