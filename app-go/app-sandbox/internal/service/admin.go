package service

import (
	"time"

	"app-sandbox/internal/config"
	"app-sandbox/internal/model"
	"app-sandbox/internal/repo"
	"app-sandbox/internal/runtime"
)

// Admin API results are domain data. The wire structs live in internal/dto,
// which maps these aggregates to the JSON contract with app-admin; no aggregate
// ever carries a code body (the store keeps code_sha256 + truncated previews).

// OverviewCounts aggregates the state counts plus the last-24h counters.
type OverviewCounts struct {
	LeaseCounts map[string]int64
	ExecCounts  map[string]int64
	Total24h    int64
	Failures    int64
}

// ExecutionAdminPage is one normalized page of executions plus artifact stats.
type ExecutionAdminPage struct {
	Rows     []model.SandboxExecution
	Stats    map[string]repo.ArtifactStat
	Total    int64
	Page     int
	PageSize int
}

// ExecutionAdminDetail is one execution plus artifact metadata and audit rows.
type ExecutionAdminDetail struct {
	Row       *model.SandboxExecution
	Stat      repo.ArtifactStat
	Artifacts []model.SandboxArtifact
	Audit     []model.SandboxAudit
}

// LeaseAdminPage is one normalized page of leases.
type LeaseAdminPage struct {
	Rows     []model.SandboxLease
	Total    int64
	Page     int
	PageSize int
}

// AuditAdminPage is one normalized page of audit rows.
type AuditAdminPage struct {
	Rows     []model.SandboxAudit
	Total    int64
	Page     int
	PageSize int
}

// ConsoleTarget is one connectable sandbox of the admin ops terminal: an
// active lease plus the runtime sandbox id commands execute in.
type ConsoleTarget struct {
	LeaseID    string
	UID        int64
	ProjectID  string
	Purpose    string
	State      string
	RuntimeID  string
	CreatedAt  time.Time
	ExpiresAt  time.Time
	LastUsedAt time.Time
}

// ConsoleExecResult is one shell command executed in a live lease. Output is
// capped to 64 KiB per stream; Truncated reports that a stream was cut.
type ConsoleExecResult struct {
	LeaseID   string
	RuntimeID string
	Command   string
	// Cwd is the directory the command ran in; the console sends its virtual
	// cwd and gets the resulting PWD back so a cd persists across commands.
	Cwd      string
	Stdout   string
	Stderr   string
	ExitCode int
	// Incomplete is true when execd ended the stream before reporting
	// execution_complete (observed on non-zero exits): output/exit are then
	// approximate, so the terminal renders a warning instead of a 502.
	Incomplete bool
	TimedOut   bool
	DurationMS int64
	Truncated  bool
}

// QuotaAdminSnapshot is one uid's usage for a day plus the resolved tier limits.
type QuotaAdminSnapshot struct {
	UID           int64
	Day           string
	Executions    int64
	CPUMillis     int64
	ArtifactBytes int64
	Tier          Tier
	Limits        map[string]int64
}

// AdminDeps carries the repositories/services the admin API reads and the
// write paths it delegates to.
type AdminDeps struct {
	Config       *config.Config
	Leases       repo.LeaseRepo
	Executions   repo.ExecutionRepo
	Artifacts    repo.ArtifactRepo
	Usage        repo.UsageRepo
	Audit        repo.AuditRepo
	Queries      repo.AdminQueries
	Workspaces   repo.WorkspaceRepo
	ExecService  *ExecutionService
	LeaseManager *LeaseManager
	Quota        *QuotaService
	// Workspace/Lifecycle/ArtifactStore power the storage admin API (nil-safe).
	Workspace     *WorkspaceManager
	Lifecycle     *ArtifactLifecycle
	ArtifactStore ArtifactStore
	// Packages powers the package-layer admin API (nil = packages disabled).
	Packages *PackageService
	// Runtime backs the admin ops terminal (nil = terminal unavailable, 502).
	Runtime runtime.Runtime
	Now     func() time.Time
}

// StorageOverview is GET /internal/admin/storage/overview.
type StorageOverview struct {
	Workspaces            repo.WorkspaceStats
	Artifacts             repo.ArtifactStats
	WorkspaceQuotaByTier  map[string]int64
	ArtifactQuotaByTier   map[string]int64
	WorkspaceTTLSeconds   int
	ArtifactTTLByTier     map[string]int64
	WorkspaceSweepSeconds int
	ArtifactSweepSeconds  int
	WorkspaceEnabled      bool
	WorkspaceBackend      string
	OrphanDryRun          bool
}

// StorageWorkspacePage is one page of the admin workspace list.
type StorageWorkspacePage struct {
	Rows     []model.SandboxWorkspace
	Total    int64
	Page     int
	PageSize int
}

// StorageArtifactPage is one page of the admin artifact list plus the table
// aggregate.
type StorageArtifactPage struct {
	Rows     []model.SandboxArtifact
	Total    int64
	Page     int
	PageSize int
	Summary  repo.ArtifactStats
}

// AdminService serves the internal admin API: read-only queries over the
// sandbox_* tables plus cancel/release, which delegate to the live services so
// runtime state and audit stay consistent with the agent paths.
type AdminService struct {
	cfg        *config.Config
	leases     repo.LeaseRepo
	execs      repo.ExecutionRepo
	artifacts  repo.ArtifactRepo
	usage      repo.UsageRepo
	audit      repo.AuditRepo
	queries    repo.AdminQueries
	workspaces repo.WorkspaceRepo
	execSvc    *ExecutionService
	leaseMgr   *LeaseManager
	quota      *QuotaService
	storage    *WorkspaceManager
	lifecycle  *ArtifactLifecycle
	store      ArtifactStore
	packages   *PackageService
	rt         runtime.Runtime
	now        func() time.Time
}

// NewAdminService wires the admin service.
func NewAdminService(d AdminDeps) *AdminService {
	now := d.Now
	if now == nil {
		now = time.Now
	}
	return &AdminService{
		cfg:        d.Config,
		leases:     d.Leases,
		execs:      d.Executions,
		artifacts:  d.Artifacts,
		usage:      d.Usage,
		audit:      d.Audit,
		queries:    d.Queries,
		workspaces: d.Workspaces,
		execSvc:    d.ExecService,
		leaseMgr:   d.LeaseManager,
		quota:      d.Quota,
		storage:    d.Workspace,
		lifecycle:  d.Lifecycle,
		store:      d.ArtifactStore,
		packages:   d.Packages,
		rt:         d.Runtime,
		now:        now,
	}
}
