// Package repo is the data-access layer for the five app-sandbox tables.
//
// Two implementations satisfy the same narrow interfaces: MySQL (production,
// shared mind_base database) and Memory (unit tests, no database required).
// State transitions are conditional updates (WHERE state IN ...) so concurrent
// callers cannot clobber each other; callers treat a false result as "someone
// else moved it first".
package repo

import (
	"context"
	"errors"
	"time"

	"app-sandbox/internal/model"
)

// ErrNotFound is returned when a row does not exist.
var ErrNotFound = errors.New("repo: not found")

// LeaseRepo is the sandbox_lease access contract.
type LeaseRepo interface {
	CreateLease(ctx context.Context, lease *model.SandboxLease) error
	GetLease(ctx context.Context, id string) (*model.SandboxLease, error)
	// FindReusable returns the newest ready/idle, unexpired lease with the same
	// (uid, project, purpose, specHash) identity, or ErrNotFound.
	FindReusable(ctx context.Context, uid int64, projectID, purpose, specHash string, now time.Time) (*model.SandboxLease, error)
	// CountActiveByUID counts unexpired active leases (concurrency quota input).
	CountActiveByUID(ctx context.Context, uid int64, now time.Time) (int64, error)
	// MarkReady persists the runtime id and moves creating -> ready.
	MarkReady(ctx context.Context, id, runtimeID string, now, expiresAt time.Time) (bool, error)
	// ClaimForExec moves a ready/idle lease to busy.
	ClaimForExec(ctx context.Context, id string, now time.Time) (bool, error)
	// MarkIdle moves a busy lease back to idle, renewing last_used_at/expires_at.
	MarkIdle(ctx context.Context, id string, now, expiresAt time.Time) (bool, error)
	// Renew extends an unexpired ready/idle lease when it is handed out again.
	Renew(ctx context.Context, id string, now, expiresAt time.Time) (bool, error)
	// Extend extends a ready/idle lease even if its TTL already elapsed. Used by
	// idle keep-alive after a long idle period (Renew intentionally refuses
	// expired rows so normal reuse semantics stay strict).
	Extend(ctx context.Context, id string, now, expiresAt time.Time) (bool, error)
	// SetState is a conditional transition from one of "from" to "to".
	SetState(ctx context.Context, id string, from []string, to string) (bool, error)
	// ListExpired returns active leases whose TTL elapsed.
	ListExpired(ctx context.Context, now time.Time, limit int) ([]model.SandboxLease, error)
	// ListStuckCreating returns leases stuck in creating before the given time.
	ListStuckCreating(ctx context.Context, before time.Time, limit int) ([]model.SandboxLease, error)
	// ListActive returns every creating/ready/busy/idle lease (orphan checks).
	ListActive(ctx context.Context, limit int) ([]model.SandboxLease, error)
	ListLeasesByUID(ctx context.Context, uid int64, limit int) ([]model.SandboxLease, error)
	// ListByState returns leases in the given states (admin/diagnostics).
	ListLeasesByState(ctx context.Context, states []string, limit int) ([]model.SandboxLease, error)
	// ListReleasing returns leases whose runtime delete failed and must be retried.
	ListReleasing(ctx context.Context, limit int) ([]model.SandboxLease, error)
}

// Finish carries the terminal fields of an execution.
type Finish struct {
	Status         string
	ExitCode       *int
	StdoutBytes    int64
	StderrBytes    int64
	StdoutPreview  string
	StderrPreview  string
	StdoutFull     string
	StderrFull     string
	ArtifactPrefix string
	ErrorCode      string
	FinishedAt     time.Time
}

// ExecutionRepo is the sandbox_execution access contract.
type ExecutionRepo interface {
	CreateExecution(ctx context.Context, exec *model.SandboxExecution) error
	GetExecution(ctx context.Context, id string) (*model.SandboxExecution, error)
	SetLease(ctx context.Context, id, leaseID string) error
	// MarkRunning stamps started_at/deadline_at on a queued execution.
	MarkRunning(ctx context.Context, id string, startedAt, deadlineAt time.Time) (bool, error)
	// Finish writes the terminal state; false when it was already terminal.
	Finish(ctx context.Context, id string, fin Finish) (bool, error)
	// UpdateOutput persists captured streams even when a cancel/sweeper already
	// moved the row to a terminal state.
	UpdateOutput(ctx context.Context, id string, fin Finish) error
	// Cancel marks a queued/running execution canceled (idempotent).
	Cancel(ctx context.Context, id, errorCode string, finishedAt time.Time) (bool, error)
	// ListTimedOut returns running executions whose deadline passed.
	ListTimedOut(ctx context.Context, now time.Time, limit int) ([]model.SandboxExecution, error)
	ListExecutionsByLease(ctx context.Context, leaseID string) ([]model.SandboxExecution, error)
	ListExecutionsByUID(ctx context.Context, uid int64, limit int) ([]model.SandboxExecution, error)
	// CountActiveExecutionsByUID counts queued/running executions (a workspace
	// must never be purged while one is in flight).
	CountActiveExecutionsByUID(ctx context.Context, uid int64) (int64, error)
}

// Artifact ordering keys accepted by ListArtifactsByUID / ListArtifactsFiltered.
const (
	ArtifactOrderCreatedDesc = "created_at"
	ArtifactOrderSizeDesc    = "size_bytes"
	ArtifactOrderExpiresAsc  = "expires_at"
	ArtifactOrderLRUAsc      = "last_access_at"
)

// ArtifactRepo is the sandbox_artifact access contract (metadata + lifecycle).
type ArtifactRepo interface {
	CreateArtifacts(ctx context.Context, artifacts []model.SandboxArtifact) error
	ListArtifactsByExecution(ctx context.Context, executionID string) ([]model.SandboxArtifact, error)
	GetArtifact(ctx context.Context, id string) (*model.SandboxArtifact, error)
	// ListArtifactsByUID returns one uid's artifacts in the requested order
	// (limit clamped). LRU order puts never-accessed rows first.
	ListArtifactsByUID(ctx context.Context, uid int64, order string, limit int) ([]model.SandboxArtifact, error)
	// SumArtifactBytesByUID is the standing storage usage of one uid.
	SumArtifactBytesByUID(ctx context.Context, uid int64) (int64, error)
	// DeleteArtifacts hard-deletes metadata rows by id (storage reclaim).
	DeleteArtifacts(ctx context.Context, ids []string) (int64, error)
	// TouchArtifactAccess refreshes last_access_at (LRU input).
	TouchArtifactAccess(ctx context.Context, ids []string, at time.Time) error
	// ListExpiredArtifacts returns unpinned rows past expires_at.
	ListExpiredArtifacts(ctx context.Context, now time.Time, limit int) ([]model.SandboxArtifact, error)
	// ListArtifactUsageByUID aggregates per-uid count/bytes (quota sweeper).
	ListArtifactUsageByUID(ctx context.Context) ([]ArtifactUsage, error)
	// ListArtifactObjectKeys returns metadata rows for orphan reconciliation.
	ListArtifactObjectKeys(ctx context.Context, limit int) ([]ArtifactObjectRow, error)
	// ListArtifactsMissingExpiry returns legacy rows created before artifact
	// TTLs existed (expires_at IS NULL), oldest first; used by the one-time
	// backfill so legacy objects become reclaimable too.
	ListArtifactsMissingExpiry(ctx context.Context, limit int) ([]model.SandboxArtifact, error)
	// SetArtifactExpiry assigns expires_at to one legacy row (backfill).
	SetArtifactExpiry(ctx context.Context, id string, expiresAt time.Time) error
	// ListArtifactsFiltered is the admin storage artifact page.
	ListArtifactsFiltered(ctx context.Context, filter ArtifactFilter) ([]model.SandboxArtifact, int64, error)
	// ArtifactStorageStats aggregates the whole artifact table; expiringSoon is
	// the count with expires_at in (now, now+7d].
	ArtifactStorageStats(ctx context.Context, now time.Time) (ArtifactStats, error)
}

// ArtifactUsage is one uid's aggregated artifact storage.
type ArtifactUsage struct {
	UID   int64
	Count int64
	Bytes int64
}

// ArtifactObjectRow is the minimal metadata needed for object reconciliation.
type ArtifactObjectRow struct {
	ID        string
	UID       int64
	ObjectKey string
	SizeBytes int64
}

// ArtifactFilter is the optional filter set of the admin artifact list.
type ArtifactFilter struct {
	UID *int64
	// Before bounds the row age (created_at <= before); used by admin purge.
	Before   *time.Time
	Page     int
	PageSize int
	Sort     string
}

// ArtifactStats aggregates count/bytes plus the pinned/expiring counts.
type ArtifactStats struct {
	Count        int64
	Bytes        int64
	Pinned       int64
	ExpiringSoon int64
}

// WorkspaceFilter is the optional filter set of the admin workspace list.
type WorkspaceFilter struct {
	State    string
	Page     int
	PageSize int
	Sort     string
}

// WorkspaceStats aggregates the whole sandbox_workspace table.
type WorkspaceStats struct {
	Count          int64
	UsedBytes      int64
	Pinned         int64
	ExpiringSoon   int64
	CleanupPending int64
}

// WorkspaceRepo is the sandbox_workspace access contract (one row per uid).
type WorkspaceRepo interface {
	GetWorkspace(ctx context.Context, uid int64) (*model.SandboxWorkspace, error)
	// SaveWorkspace upserts the whole row by uid (create on first lease).
	SaveWorkspace(ctx context.Context, workspace *model.SandboxWorkspace) error
	// TouchWorkspaceAccess records an access and extends the idle TTL.
	TouchWorkspaceAccess(ctx context.Context, uid int64, at, expiresAt time.Time) error
	// UpdateWorkspaceUsage stores the measured size and write timestamp.
	UpdateWorkspaceUsage(ctx context.Context, uid, usedBytes int64, lastWriteAt time.Time, state string) error
	SetWorkspaceState(ctx context.Context, uid int64, state string) error
	// ListExpiredWorkspaces returns unpinned rows past expires_at (oldest first).
	ListExpiredWorkspaces(ctx context.Context, now time.Time, limit int) ([]model.SandboxWorkspace, error)
	// ListOverQuotaWorkspaceCandidates returns unpinned rows using more than
	// minBytes, least recently accessed first (tier quota is decided by the
	// service, one candidate at a time).
	ListOverQuotaWorkspaceCandidates(ctx context.Context, minBytes int64, limit int) ([]model.SandboxWorkspace, error)
	ListWorkspacesFiltered(ctx context.Context, filter WorkspaceFilter) ([]model.SandboxWorkspace, int64, error)
	// WorkspaceStats aggregates the whole workspace table; expiringSoon is the
	// count with expires_at in (now, now+7d].
	WorkspaceStats(ctx context.Context, now time.Time) (WorkspaceStats, error)
}

// UsageDelta is one set of daily-counter increments.
type UsageDelta struct {
	Executions    int64
	CPUMillis     int64
	ArtifactBytes int64
	LeasesCreated int64
}

// UsageRepo is the sandbox_usage_daily access contract.
type UsageRepo interface {
	// Increment upserts the (uid, day) row, adding the deltas.
	IncrementUsage(ctx context.Context, uid int64, day string, delta UsageDelta) error
	// GetUsage returns the row; a missing row is returned as the zero value.
	GetUsage(ctx context.Context, uid int64, day string) (model.SandboxUsageDaily, error)
}

// AuditRepo is the append-only sandbox_audit access contract.
type AuditRepo interface {
	InsertAudit(ctx context.Context, audit *model.SandboxAudit) error
	ListAuditByExecution(ctx context.Context, executionID string) ([]model.SandboxAudit, error)
	ListAuditByUID(ctx context.Context, uid int64, limit int) ([]model.SandboxAudit, error)
}
