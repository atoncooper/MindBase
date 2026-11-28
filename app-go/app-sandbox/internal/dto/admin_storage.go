package dto

import (
	"time"

	"app-sandbox/internal/model"
	"app-sandbox/internal/service"
)

// Storage admin wire contract (snake_case): GET/POST /internal/admin/storage/*.
// app-admin proxies these byte-for-byte; app-sandbox only checks the shared
// admin token (roles are enforced by app-admin).

// StorageUsageView is one storage section of the overview.
type StorageUsageView struct {
	Count        int64 `json:"count"`
	UsedBytes    int64 `json:"used_bytes"`
	Pinned       int64 `json:"pinned"`
	ExpiringSoon int64 `json:"expiring_soon"`
}

// StorageWorkspaceStatsView is the workspace section (adds cleanup_pending).
type StorageWorkspaceStatsView struct {
	StorageUsageView
	CleanupPending int64 `json:"cleanup_pending"`
}

// StorageTTLView is the effective TTL configuration.
type StorageTTLView struct {
	WorkspaceSeconds int              `json:"workspace_seconds"`
	ArtifactsByTier  map[string]int64 `json:"artifacts_by_tier"`
}

// StorageConfigView is the read-only lifecycle configuration of the overview.
type StorageConfigView struct {
	WorkspaceEnabled     bool   `json:"workspace_enabled"`
	Backend              string `json:"backend"`
	SweepIntervalSeconds int    `json:"sweep_interval_seconds"`
	ArtifactSweepSeconds int    `json:"artifact_sweep_interval_seconds"`
	OrphanDryRun         bool   `json:"orphan_dry_run"`
}

// StorageOverviewView is GET /internal/admin/storage/overview.
type StorageOverviewView struct {
	Workspaces           StorageWorkspaceStatsView `json:"workspaces"`
	Artifacts            StorageUsageView          `json:"artifacts"`
	WorkspaceQuotaByTier map[string]int64          `json:"workspace_quota_by_tier"`
	ArtifactQuotaByTier  map[string]int64          `json:"artifact_quota_by_tier"`
	TTL                  StorageTTLView            `json:"ttl"`
	Config               StorageConfigView         `json:"config"`
}

// WorkspaceStorageView is one row of GET /internal/admin/storage/workspaces.
type WorkspaceStorageView struct {
	UID          int64      `json:"uid"`
	VolumeName   string     `json:"volume_name"`
	Backend      string     `json:"backend"`
	State        string     `json:"state"`
	UsedBytes    int64      `json:"used_bytes"`
	LastAccessAt *time.Time `json:"last_access_at"`
	LastWriteAt  *time.Time `json:"last_write_at"`
	ExpiresAt    *time.Time `json:"expires_at"`
	Pinned       bool       `json:"pinned"`
	CreatedAt    time.Time  `json:"created_at"`
	UpdatedAt    time.Time  `json:"updated_at"`
}

// WorkspaceStoragePage is the storage workspace list envelope.
type WorkspaceStoragePage struct {
	Items []WorkspaceStorageView `json:"items"`
	Total int64                  `json:"total"`
	Limit int                    `json:"limit"`
}

// ArtifactStorageView is one row of GET /internal/admin/storage/artifacts.
type ArtifactStorageView struct {
	ID           string     `json:"id"`
	UID          int64      `json:"uid"`
	Name         string     `json:"name"`
	ObjectKey    string     `json:"object_key"`
	SizeBytes    int64      `json:"size_bytes"`
	SHA256       string     `json:"sha256"`
	ContentType  string     `json:"content_type"`
	ExecutionID  string     `json:"execution_id"`
	CreatedAt    time.Time  `json:"created_at"`
	ExpiresAt    *time.Time `json:"expires_at"`
	Pinned       bool       `json:"pinned"`
	LastAccessAt *time.Time `json:"last_access_at"`
}

// ArtifactStoragePage is the storage artifact list envelope.
type ArtifactStoragePage struct {
	Summary StorageUsageView      `json:"summary"`
	Items   []ArtifactStorageView `json:"items"`
	Total   int64                 `json:"total"`
	Limit   int                   `json:"limit"`
}

// PurgeArtifactsResponse is POST /internal/admin/storage/artifacts/purge.
type PurgeArtifactsResponse struct {
	Deleted int64 `json:"deleted"`
}

// NewStorageOverviewView maps the admin storage overview.
func NewStorageOverviewView(overview service.StorageOverview) StorageOverviewView {
	return StorageOverviewView{
		Workspaces: StorageWorkspaceStatsView{
			StorageUsageView: StorageUsageView{
				Count:        overview.Workspaces.Count,
				UsedBytes:    overview.Workspaces.UsedBytes,
				Pinned:       overview.Workspaces.Pinned,
				ExpiringSoon: overview.Workspaces.ExpiringSoon,
			},
			CleanupPending: overview.Workspaces.CleanupPending,
		},
		Artifacts: StorageUsageView{
			Count:        overview.Artifacts.Count,
			UsedBytes:    overview.Artifacts.Bytes,
			Pinned:       overview.Artifacts.Pinned,
			ExpiringSoon: overview.Artifacts.ExpiringSoon,
		},
		WorkspaceQuotaByTier: overview.WorkspaceQuotaByTier,
		ArtifactQuotaByTier:  overview.ArtifactQuotaByTier,
		TTL: StorageTTLView{
			WorkspaceSeconds: overview.WorkspaceTTLSeconds,
			ArtifactsByTier:  overview.ArtifactTTLByTier,
		},
		Config: StorageConfigView{
			WorkspaceEnabled:     overview.WorkspaceEnabled,
			Backend:              overview.WorkspaceBackend,
			SweepIntervalSeconds: overview.WorkspaceSweepSeconds,
			ArtifactSweepSeconds: overview.ArtifactSweepSeconds,
			OrphanDryRun:         overview.OrphanDryRun,
		},
	}
}

// NewWorkspaceStoragePage maps one admin workspace page.
func NewWorkspaceStoragePage(page service.StorageWorkspacePage) WorkspaceStoragePage {
	items := make([]WorkspaceStorageView, 0, len(page.Rows))
	for _, row := range page.Rows {
		items = append(items, WorkspaceStorageView{
			UID: row.UID, VolumeName: row.VolumeName, Backend: row.Backend, State: row.State,
			UsedBytes: row.UsedBytes, LastAccessAt: row.LastAccessAt, LastWriteAt: row.LastWriteAt,
			ExpiresAt: row.ExpiresAt, Pinned: row.Pinned, CreatedAt: row.CreatedAt, UpdatedAt: row.UpdatedAt,
		})
	}
	return WorkspaceStoragePage{Items: items, Total: page.Total, Limit: page.PageSize}
}

// NewArtifactStoragePage maps one admin artifact page plus the table aggregate.
func NewArtifactStoragePage(page service.StorageArtifactPage) ArtifactStoragePage {
	items := make([]ArtifactStorageView, 0, len(page.Rows))
	for _, row := range page.Rows {
		items = append(items, ArtifactStorageView{
			ID: row.ID, UID: row.UID, Name: row.Name, ObjectKey: row.ObjectKey,
			SizeBytes: row.SizeBytes, SHA256: row.SHA256, ContentType: row.ContentType,
			ExecutionID: row.ExecutionID, CreatedAt: row.CreatedAt, ExpiresAt: row.ExpiresAt,
			Pinned: row.Pinned, LastAccessAt: row.LastAccessAt,
		})
	}
	return ArtifactStoragePage{
		Summary: StorageUsageView{
			Count: page.Summary.Count, UsedBytes: page.Summary.Bytes,
			Pinned: page.Summary.Pinned, ExpiringSoon: page.Summary.ExpiringSoon,
		},
		Items: items, Total: page.Total, Limit: page.PageSize,
	}
}

// NewStorageWorkspaceView is a single row (unused by the page shaped API but
// kept for symmetry / future detail endpoints).
func NewStorageWorkspaceView(row model.SandboxWorkspace) WorkspaceStorageView {
	return WorkspaceStorageView{
		UID: row.UID, VolumeName: row.VolumeName, Backend: row.Backend, State: row.State,
		UsedBytes: row.UsedBytes, LastAccessAt: row.LastAccessAt, LastWriteAt: row.LastWriteAt,
		ExpiresAt: row.ExpiresAt, Pinned: row.Pinned, CreatedAt: row.CreatedAt, UpdatedAt: row.UpdatedAt,
	}
}
