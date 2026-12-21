package service

import (
	"context"
	"errors"
	"time"

	"app-sandbox/internal/model"
	"app-sandbox/internal/repo"
)

// Storage quota/TTL maps exposed by the overview are keyed by the normalized
// tiers so the console never has to infer defaults.
var storageTiers = []string{"free", "vip", "svip", "promax"}

// StorageOverview aggregates workspace + artifact usage, quotas, TTLs and the
// sweep configuration. It never touches object storage (cheap admin read).
func (s *AdminService) StorageOverview(ctx context.Context) (StorageOverview, error) {
	now := s.now()
	var overview StorageOverview
	if s.workspaces != nil {
		stats, err := s.workspaces.WorkspaceStats(ctx, now)
		if err != nil {
			return overview, err
		}
		overview.Workspaces = stats
	}
	if s.artifacts != nil {
		stats, err := s.artifacts.ArtifactStorageStats(ctx, now)
		if err != nil {
			return overview, err
		}
		overview.Artifacts = stats
	}
	overview.WorkspaceQuotaByTier = make(map[string]int64, len(storageTiers))
	overview.ArtifactQuotaByTier = make(map[string]int64, len(storageTiers))
	overview.ArtifactTTLByTier = make(map[string]int64, len(storageTiers))
	if s.quota != nil {
		s.quota.RefreshQuotaCatalog(ctx)
	}
	for _, tier := range storageTiers {
		if s.quota != nil {
			overview.WorkspaceQuotaByTier[tier] = s.quota.WorkspaceQuotaBytes(tier)
			overview.ArtifactQuotaByTier[tier] = s.quota.ArtifactQuotaBytes(tier)
			overview.ArtifactTTLByTier[tier] = int64(s.quota.ArtifactTTL(tier) / time.Second)
		} else {
			overview.WorkspaceQuotaByTier[tier] = s.cfg.WorkspaceQuotaBytes(tier)
			overview.ArtifactQuotaByTier[tier] = s.cfg.ArtifactQuotaBytes(tier)
			overview.ArtifactTTLByTier[tier] = int64(s.cfg.ArtifactTTL(tier) / time.Second)
		}
	}
	overview.WorkspaceTTLSeconds = int(s.cfg.WorkspaceTTL() / time.Second)
	overview.WorkspaceSweepSeconds = int(s.cfg.WorkspaceSweepInterval() / time.Second)
	overview.ArtifactSweepSeconds = int(s.cfg.ArtifactSweepInterval() / time.Second)
	overview.WorkspaceEnabled = s.cfg.Workspace.Enabled
	overview.WorkspaceBackend = s.cfg.Workspace.Backend
	overview.OrphanDryRun = s.cfg.Artifacts.OrphanDryRun
	return overview, nil
}

// StorageWorkspaces returns one page of per-uid workspace usage.
func (s *AdminService) StorageWorkspaces(ctx context.Context, filter repo.WorkspaceFilter) (StorageWorkspacePage, error) {
	if s.workspaces == nil {
		return StorageWorkspacePage{Rows: []model.SandboxWorkspace{}}, nil
	}
	page, pageSize := repo.NormalizePagination(filter.Page, filter.PageSize)
	filter.Page, filter.PageSize = page, pageSize
	rows, total, err := s.workspaces.ListWorkspacesFiltered(ctx, filter)
	if err != nil {
		return StorageWorkspacePage{}, err
	}
	return StorageWorkspacePage{Rows: rows, Total: total, Page: page, PageSize: pageSize}, nil
}

// PurgeWorkspace empties one uid's workspace through the helper sandbox path
// (audited as storage.workspace.purge, actor=admin). Refuses while the uid has
// an active lease/execution.
func (s *AdminService) PurgeWorkspace(ctx context.Context, uid int64, requestID string) (int64, error) {
	if uid <= 0 {
		return 0, errValidation("uid 无效")
	}
	if s.storage == nil || !s.storage.Enabled() {
		return 0, ErrStorageDisabled
	}
	freed, err := s.storage.PurgeForAdmin(ctx, uid, requestID)
	if errors.Is(err, repo.ErrNotFound) {
		return 0, ErrNotFound
	}
	return freed, err
}

// StorageArtifacts returns one page of artifact metadata plus the table
// aggregate.
func (s *AdminService) StorageArtifacts(ctx context.Context, filter repo.ArtifactFilter) (StorageArtifactPage, error) {
	page, pageSize := repo.NormalizePagination(filter.Page, filter.PageSize)
	filter.Page, filter.PageSize = page, pageSize
	if s.artifacts == nil {
		return StorageArtifactPage{Rows: []model.SandboxArtifact{}, Page: page, PageSize: pageSize}, nil
	}
	rows, total, err := s.artifacts.ListArtifactsFiltered(ctx, filter)
	if err != nil {
		return StorageArtifactPage{}, err
	}
	stats, err := s.artifacts.ArtifactStorageStats(ctx, s.now())
	if err != nil {
		return StorageArtifactPage{}, err
	}
	return StorageArtifactPage{Rows: rows, Total: total, Page: page, PageSize: pageSize, Summary: stats}, nil
}

// PurgeArtifacts removes artifacts by uid and/or age (audited). At least one
// filter is required so a malformed request can never wipe the whole table.
func (s *AdminService) PurgeArtifacts(ctx context.Context, uid *int64, before *time.Time, requestID string) (int64, error) {
	if uid == nil && before == nil {
		return 0, errValidation("uid 与 before 至少提供一个")
	}
	if uid != nil && *uid <= 0 {
		return 0, errValidation("uid 无效")
	}
	if s.lifecycle == nil {
		return 0, ErrStorageDisabled
	}
	return s.lifecycle.PurgeMatching(ctx, repo.ArtifactFilter{UID: uid, Before: before}, requestID)
}
