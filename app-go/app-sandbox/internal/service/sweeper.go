package service

import (
	"context"
	"errors"
	"log/slog"
	"time"

	"app-sandbox/internal/config"
	"app-sandbox/internal/infra/metrics"
	"app-sandbox/internal/model"
	"app-sandbox/internal/repo"
	"app-sandbox/internal/runtime"
)

// SweepReport summarizes one sweeper pass (also returned by SweepOnce so tests
// can assert reclamation behaviour).
type SweepReport struct {
	ExpiredLeases      int `json:"expiredLeases"`
	TimedOutExecutions int `json:"timedOutExecutions"`
	StuckCreating      int `json:"stuckCreating"`
	ReleasingRetried   int `json:"releasingRetried"`
	RuntimeMissing     int `json:"runtimeMissing"`
	Orphans            int `json:"orphans"`
	// Storage lifecycle counters (workspace TTL/LRU + artifact TTL/LRU/orphans).
	WorkspacesPurged int `json:"workspacesPurged"`
	WorkspacesFailed int `json:"workspacesFailed"`
	ArtifactsExpired int `json:"artifactsExpired"`
	ArtifactsPruned  int `json:"artifactsPruned"`
	ArtifactOrphans  int `json:"artifactOrphans"`
	ArtifactMissing  int `json:"artifactMissing"`
}

// Sweeper reclaims everything the happy path leaves behind: expired leases,
// executions past their deadline, leases stuck in creating, failed runtime
// deletes and (dry-run configurable) leases whose runtime resource vanished.
//
// Single-replica only: leader election is not implemented, so
// this must run with exactly one control-plane instance.
type Sweeper struct {
	cfg        *config.Config
	leaseRepo  repo.LeaseRepo
	leases     *LeaseManager
	executions *ExecutionService
	audit      repo.AuditRepo
	rt         runtime.Runtime
	metrics    *metrics.Metrics
	now        func() time.Time

	workspace     *WorkspaceManager
	lifecycle     *ArtifactLifecycle
	lastWorkspace time.Time
	lastArtifacts time.Time
}

// NewSweeper wires the sweeper.
func NewSweeper(
	cfg *config.Config,
	leaseRepo repo.LeaseRepo,
	leases *LeaseManager,
	executions *ExecutionService,
	audit repo.AuditRepo,
	rt runtime.Runtime,
	m *metrics.Metrics,
) *Sweeper {
	return &Sweeper{
		cfg:        cfg,
		leaseRepo:  leaseRepo,
		leases:     leases,
		executions: executions,
		audit:      audit,
		rt:         rt,
		metrics:    m,
		now:        time.Now,
	}
}

// SetStorage wires the workspace + artifact lifecycle passes (nil = disabled).
func (s *Sweeper) SetStorage(workspace *WorkspaceManager, lifecycle *ArtifactLifecycle) {
	s.workspace = workspace
	s.lifecycle = lifecycle
}

// Run blocks until ctx is canceled, sweeping every configured interval.
func (s *Sweeper) Run(ctx context.Context) {
	interval := s.cfg.SweeperInterval()
	if interval <= 0 {
		interval = 15 * time.Second
	}
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			if _, err := s.SweepOnce(ctx); err != nil {
				slog.Warn("[SWEEPER] pass failed", "err", err)
			}
		}
	}
}

// SweepOnce performs one reclaim pass and returns what it changed.
func (s *Sweeper) SweepOnce(ctx context.Context) (SweepReport, error) {
	report := SweepReport{}
	now := s.now()

	// 1) Executions past their deadline: cancel (idempotent) and mark timeout.
	timedOut, err := s.executions.listTimedOut(ctx, now, 200)
	if err != nil {
		return report, err
	}
	for _, row := range timedOut {
		if s.executions.CancelExecution(ctx, row.ID, "execution_timeout", "sweeper") {
			report.TimedOutExecutions++
			s.count("timed_out_executions")
		}
	}

	// 1.5) Idle keep-alive: ready/idle sandboxes stay warm even when nobody uses
	// them. Renew both the DB lease and the runtime sandbox before they expire;
	// this is what makes "keep empty sandboxes" different from the old TTL reap.
	if s.cfg.Lease.KeepIdle {
		active, aerr := s.leaseRepo.ListActive(ctx, 200)
		if aerr != nil {
			slog.Warn("[SWEEPER] idle keep-alive list failed", "err", aerr)
		} else {
			renewBefore := now.Add(s.cfg.LeaseTTL() / 2)
			for _, lease := range active {
				if lease.State != model.LeaseStateReady && lease.State != model.LeaseStateIdle {
					continue
				}
				if lease.ExpiresAt.After(renewBefore) {
					continue
				}
				renewed, rerr := s.leaseRepo.Extend(ctx, lease.ID, now, now.Add(s.cfg.LeaseTTL()))
				if rerr != nil || !renewed {
					slog.Warn("[SWEEPER] idle lease renew failed", "lease", lease.ID, "err", rerr)
					continue
				}
				if lease.RuntimeID != "" {
					if rerr := s.rt.Renew(ctx, lease.RuntimeID, now.Add(s.cfg.LeaseTTL()+5*time.Minute)); rerr != nil {
						slog.Warn("[SWEEPER] idle runtime renew failed", "lease", lease.ID, "runtimeId", lease.RuntimeID, "err", rerr)
					}
				}
				s.count("idle_renewed")
			}
		}
	}

	// 2) Expired leases: cancel in-flight work, delete the runtime sandbox, mark
	// terminated (release handles all three and stays idempotent). With idle
	// keep-alive on, ready/idle rows are excluded even if a renewal was missed.
	expired, err := s.leaseRepo.ListExpired(ctx, now, 200)
	if err != nil {
		return report, err
	}
	for _, lease := range expired {
		if s.cfg.Lease.KeepIdle && (lease.State == model.LeaseStateReady || lease.State == model.LeaseStateIdle) {
			continue
		}
		if _, rerr := s.leases.Release(ctx, lease.ID, "expired", "sweeper"); rerr != nil {
			slog.Warn("[SWEEPER] expired lease release failed", "lease", lease.ID, "err", rerr)
			continue
		}
		report.ExpiredLeases++
		s.count("expired_leases")
	}

	// 3) Leases stuck in creating (runtime never confirmed): fail them.
	stuckBefore := now.Add(-time.Duration(s.cfg.Sweeper.CreateTimeoutMS) * time.Millisecond)
	if s.cfg.Sweeper.CreateTimeoutMS <= 0 {
		stuckBefore = now.Add(-s.cfg.CreateTimeout())
	}
	stuck, err := s.leaseRepo.ListStuckCreating(ctx, stuckBefore, 100)
	if err != nil {
		return report, err
	}
	for _, lease := range stuck {
		if _, ferr := s.leases.MarkFailed(ctx, lease.ID, "create_timeout", "sweeper"); ferr != nil {
			slog.Warn("[SWEEPER] failed lease could not be marked", "lease", lease.ID, "err", ferr)
			continue
		}
		report.StuckCreating++
		s.count("stuck_creating")
	}

	// 4) Leases whose runtime delete failed on a previous pass: retry the delete.
	releasing, err := s.leaseRepo.ListReleasing(ctx, 100)
	if err != nil {
		return report, err
	}
	for _, lease := range releasing {
		if _, rerr := s.leases.RetryRelease(ctx, lease.ID, "releasing_retry", "sweeper"); rerr != nil {
			slog.Warn("[SWEEPER] releasing retry failed", "lease", lease.ID, "err", rerr)
			continue
		}
		report.ReleasingRetried++
		s.count("releasing_retried")
	}

	// 5) Runtime resource missing (or orphan): active leases whose sandbox cannot
	// be found. Dry-run only logs (orphanDryRun); otherwise fail the lease and
	// cancel its executions. Runtime-side orphans (sandbox present, row missing)
	// need a runtime List API.
	active, err := s.leaseRepo.ListActive(ctx, 200)
	if err != nil {
		return report, err
	}
	for _, lease := range active {
		if lease.RuntimeID == "" {
			continue
		}
		if _, gerr := s.rt.Get(ctx, lease.RuntimeID); gerr == nil {
			continue
		} else if !errors.Is(gerr, runtime.ErrNotFound) {
			slog.Warn("[SWEEPER] runtime get failed", "lease", lease.ID, "err", gerr)
			continue
		}
		if s.cfg.Sweeper.OrphanDryRun {
			report.Orphans++
			s.count("orphans_dry_run")
			slog.Warn("[SWEEPER] orphan lease detected (dry-run)", "lease", lease.ID, "runtimeId", lease.RuntimeID, "uid", lease.UID)
			continue
		}
		s.executions.CancelByLease(ctx, lease.ID, "runtime_missing", "sweeper")
		if _, ferr := s.leases.MarkFailed(ctx, lease.ID, "runtime_missing", "sweeper"); ferr != nil {
			slog.Warn("[SWEEPER] orphan lease could not be failed", "lease", lease.ID, "err", ferr)
			continue
		}
		report.RuntimeMissing++
		s.count("runtime_missing")
	}

	// 6) Storage lifecycle: workspace TTL/LRU and artifact TTL/LRU/orphan passes
	// run on their own (longer) intervals, not on every 15s lease tick.
	if s.workspace != nil {
		interval := s.cfg.WorkspaceSweepInterval()
		if s.lastWorkspace.IsZero() || now.Sub(s.lastWorkspace) >= interval {
			wreport, werr := s.SweepWorkspacesOnce(ctx)
			s.lastWorkspace = now
			if werr != nil {
				slog.Warn("[SWEEPER] workspace sweep failed", "err", werr)
			}
			report.WorkspacesPurged += wreport.Expired + wreport.OverQuota
			report.WorkspacesFailed += wreport.Failed
		}
	}
	if s.lifecycle != nil {
		interval := s.cfg.ArtifactSweepInterval()
		if s.lastArtifacts.IsZero() || now.Sub(s.lastArtifacts) >= interval {
			areport, aerr := s.SweepArtifactsOnce(ctx)
			s.lastArtifacts = now
			if aerr != nil {
				slog.Warn("[SWEEPER] artifact sweep failed", "err", aerr)
			}
			report.ArtifactsExpired += areport.Expired
			report.ArtifactsPruned += areport.Pruned
			report.ArtifactOrphans += areport.OrphanObjects
			report.ArtifactMissing += areport.MissingRows
		}
	}

	return report, nil
}

// SweepWorkspacesOnce runs one workspace TTL/LRU pass (also used by tests).
func (s *Sweeper) SweepWorkspacesOnce(ctx context.Context) (WorkspaceSweepReport, error) {
	if s.workspace == nil {
		return WorkspaceSweepReport{}, nil
	}
	return s.workspace.Sweep(ctx, s.now())
}

// SweepArtifactsOnce runs one artifact TTL/LRU/orphan pass (also used by tests).
func (s *Sweeper) SweepArtifactsOnce(ctx context.Context) (ArtifactSweepReport, error) {
	if s.lifecycle == nil {
		return ArtifactSweepReport{}, nil
	}
	return s.lifecycle.Sweep(ctx, s.now())
}

func (s *Sweeper) count(reason string) {
	if s.metrics != nil {
		s.metrics.Inc("sandbox_sweeper_actions_total", map[string]string{"reason": reason})
	}
}
