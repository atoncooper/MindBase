package memoryrepo

import (
	. "app-sandbox/internal/repo"
	"context"
	"errors"
	"sort"
	"strings"
	"sync"
	"time"

	"app-sandbox/internal/model"
)

// ErrDuplicate is returned by the memory store when an id already exists.
var ErrDuplicate = errors.New("repo: duplicate key")

// Memory is a mutex-protected in-memory implementation of every repository
// interface. It exists for unit tests (no MySQL needed); rows are deep-copied on write and read so callers can never
// alias stored state.
type Memory struct {
	mu         sync.RWMutex
	leases     map[string]model.SandboxLease
	executions map[string]model.SandboxExecution
	artifacts  []model.SandboxArtifact
	workspaces map[int64]model.SandboxWorkspace
	usage      map[string]model.SandboxUsageDaily
	audits     []model.SandboxAudit

	// Package layer (smart sandbox): active manifest, async jobs, installed
	// manifest mirror and missing-dependency telemetry.
	packageLayer      *model.SandboxPackageLayer
	packageBuilds     map[string]model.SandboxPackageBuild
	installedPackages map[string]model.SandboxPackage
	packageEvents     map[string]model.SandboxPackageEvent
}

// NewMemory returns an empty in-memory store.
func NewMemory() *Memory {
	return &Memory{
		leases:            make(map[string]model.SandboxLease),
		executions:        make(map[string]model.SandboxExecution),
		artifacts:         make([]model.SandboxArtifact, 0),
		workspaces:        make(map[int64]model.SandboxWorkspace),
		usage:             make(map[string]model.SandboxUsageDaily),
		packageBuilds:     make(map[string]model.SandboxPackageBuild),
		installedPackages: make(map[string]model.SandboxPackage),
		packageEvents:     make(map[string]model.SandboxPackageEvent),
	}
}

var (
	_ AdminQueries     = (*Memory)(nil)
	_ LeaseRepo        = (*Memory)(nil)
	_ ExecutionRepo    = (*Memory)(nil)
	_ ArtifactRepo     = (*Memory)(nil)
	_ UsageRepo        = (*Memory)(nil)
	_ AuditRepo        = (*Memory)(nil)
	_ WorkspaceRepo    = (*Memory)(nil)
	_ PackageRepo      = (*Memory)(nil)
	_ PackageEventRepo = (*Memory)(nil)
)

func intPtrCopy(p *int) *int {
	if p == nil {
		return nil
	}
	v := *p
	return &v
}

func timePtrCopy(p *time.Time) *time.Time {
	if p == nil {
		return nil
	}
	v := *p
	return &v
}

func cloneLease(l model.SandboxLease) model.SandboxLease { return l }

func cloneExecution(e model.SandboxExecution) model.SandboxExecution {
	e.ExitCode = intPtrCopy(e.ExitCode)
	e.StartedAt = timePtrCopy(e.StartedAt)
	e.DeadlineAt = timePtrCopy(e.DeadlineAt)
	e.FinishedAt = timePtrCopy(e.FinishedAt)
	return e
}

func inStates(state string, states []string) bool {
	for _, s := range states {
		if s == state {
			return true
		}
	}
	return false
}

func usageKey(uid int64, day string) string { return day + "|" + itoa(uid) }

func itoa(v int64) string {
	if v == 0 {
		return "0"
	}
	neg := v < 0
	if neg {
		v = -v
	}
	var buf [20]byte
	i := len(buf)
	for v > 0 {
		i--
		buf[i] = byte('0' + v%10)
		v /= 10
	}
	if neg {
		i--
		buf[i] = '-'
	}
	return string(buf[i:])
}

// ── leases ───────────────────────────────────────────────────────────

func (m *Memory) CreateLease(_ context.Context, lease *model.SandboxLease) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, ok := m.leases[lease.ID]; ok {
		return ErrDuplicate
	}
	m.leases[lease.ID] = cloneLease(*lease)
	return nil
}

func (m *Memory) GetLease(_ context.Context, id string) (*model.SandboxLease, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	l, ok := m.leases[id]
	if !ok {
		return nil, ErrNotFound
	}
	out := cloneLease(l)
	return &out, nil
}

func (m *Memory) FindReusable(_ context.Context, uid int64, projectID, purpose, specHash string, now time.Time) (*model.SandboxLease, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	var best *model.SandboxLease
	for _, l := range m.leases {
		if l.UID != uid || l.ProjectID != projectID || l.Purpose != purpose || l.SpecHash != specHash {
			continue
		}
		if !inStates(l.State, model.LeaseReusableStates) || !l.ExpiresAt.After(now) {
			continue
		}
		if best == nil || l.LastUsedAt.After(best.LastUsedAt) {
			candidate := cloneLease(l)
			best = &candidate
		}
	}
	if best == nil {
		return nil, ErrNotFound
	}
	return best, nil
}

func (m *Memory) CountActiveByUID(_ context.Context, uid int64, now time.Time) (int64, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	var n int64
	for _, l := range m.leases {
		if l.UID == uid && inStates(l.State, model.LeaseActiveStates) && l.ExpiresAt.After(now) {
			n++
		}
	}
	return n, nil
}

func (m *Memory) MarkReady(_ context.Context, id, runtimeID string, now, expiresAt time.Time) (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	l, ok := m.leases[id]
	if !ok || l.State != model.LeaseStateCreating {
		return false, nil
	}
	l.State = model.LeaseStateReady
	l.RuntimeID = runtimeID
	l.LastUsedAt = now
	l.ExpiresAt = expiresAt
	m.leases[id] = l
	return true, nil
}

func (m *Memory) ClaimForExec(_ context.Context, id string, now time.Time) (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	l, ok := m.leases[id]
	if !ok || !inStates(l.State, model.LeaseReusableStates) {
		return false, nil
	}
	l.State = model.LeaseStateBusy
	l.LastUsedAt = now
	m.leases[id] = l
	return true, nil
}

func (m *Memory) MarkIdle(_ context.Context, id string, now, expiresAt time.Time) (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	l, ok := m.leases[id]
	if !ok || l.State != model.LeaseStateBusy {
		return false, nil
	}
	l.State = model.LeaseStateIdle
	l.LastUsedAt = now
	l.ExpiresAt = expiresAt
	m.leases[id] = l
	return true, nil
}

func (m *Memory) Renew(_ context.Context, id string, now, expiresAt time.Time) (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	l, ok := m.leases[id]
	if !ok || !inStates(l.State, model.LeaseReusableStates) || !l.ExpiresAt.After(now) {
		return false, nil
	}
	l.LastUsedAt = now
	l.ExpiresAt = expiresAt
	m.leases[id] = l
	return true, nil
}

func (m *Memory) SetState(_ context.Context, id string, from []string, to string) (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	l, ok := m.leases[id]
	if !ok || !inStates(l.State, from) {
		return false, nil
	}
	l.State = to
	m.leases[id] = l
	return true, nil
}

func (m *Memory) ListExpired(_ context.Context, now time.Time, limit int) ([]model.SandboxLease, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make([]model.SandboxLease, 0)
	for _, l := range m.leases {
		if inStates(l.State, model.LeaseActiveStates) && !l.ExpiresAt.After(now) {
			out = append(out, cloneLease(l))
		}
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].ExpiresAt.Before(out[j].ExpiresAt) })
	return truncateLeases(out, limit), nil
}

func (m *Memory) ListStuckCreating(_ context.Context, before time.Time, limit int) ([]model.SandboxLease, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make([]model.SandboxLease, 0)
	for _, l := range m.leases {
		if l.State == model.LeaseStateCreating && !l.CreatedAt.After(before) {
			out = append(out, cloneLease(l))
		}
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].CreatedAt.Before(out[j].CreatedAt) })
	return truncateLeases(out, limit), nil
}

func (m *Memory) ListActive(ctx context.Context, limit int) ([]model.SandboxLease, error) {
	return m.ListLeasesByState(ctx, model.LeaseActiveStates, limit)
}

// ListConsoleTargets returns the admin ops terminal's connectable leases: only
// ready/idle/busy rows whose runtime sandbox id is persisted, newest first.
func (m *Memory) ListConsoleTargets(_ context.Context, limit int) ([]model.SandboxLease, error) {
	limit = NormalizeConsoleTargetLimit(limit)
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make([]model.SandboxLease, 0)
	for _, l := range m.leases {
		if !inStates(l.State, ConsoleTargetStates) || strings.TrimSpace(l.RuntimeID) == "" {
			continue
		}
		out = append(out, cloneLease(l))
	}
	sort.SliceStable(out, func(i, j int) bool {
		if !out[i].CreatedAt.Equal(out[j].CreatedAt) {
			return out[i].CreatedAt.After(out[j].CreatedAt)
		}
		return out[i].ID < out[j].ID
	})
	if len(out) > limit {
		out = out[:limit]
	}
	return out, nil
}

func (m *Memory) ListLeasesByState(_ context.Context, states []string, limit int) ([]model.SandboxLease, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make([]model.SandboxLease, 0)
	for _, l := range m.leases {
		if inStates(l.State, states) {
			out = append(out, cloneLease(l))
		}
	}
	sort.SliceStable(out, func(i, j int) bool {
		if !out[i].CreatedAt.Equal(out[j].CreatedAt) {
			return out[i].CreatedAt.After(out[j].CreatedAt)
		}
		return out[i].ID < out[j].ID
	})
	return truncateLeases(out, limit), nil
}

func (m *Memory) ListReleasing(ctx context.Context, limit int) ([]model.SandboxLease, error) {
	return m.ListLeasesByState(ctx, []string{model.LeaseStateReleasing}, limit)
}

func (m *Memory) ListLeasesByUID(_ context.Context, uid int64, limit int) ([]model.SandboxLease, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make([]model.SandboxLease, 0)
	for _, l := range m.leases {
		if l.UID == uid {
			out = append(out, cloneLease(l))
		}
	}
	sort.SliceStable(out, func(i, j int) bool {
		if !out[i].CreatedAt.Equal(out[j].CreatedAt) {
			return out[i].CreatedAt.After(out[j].CreatedAt)
		}
		return out[i].ID < out[j].ID
	})
	return truncateLeases(out, limit), nil
}

func truncateLeases(rows []model.SandboxLease, limit int) []model.SandboxLease {
	limit = clampLimit(limit)
	if len(rows) > limit {
		return rows[:limit]
	}
	return rows
}

// ── executions ───────────────────────────────────────────────────────

func (m *Memory) CreateExecution(_ context.Context, exec *model.SandboxExecution) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, ok := m.executions[exec.ID]; ok {
		return ErrDuplicate
	}
	m.executions[exec.ID] = cloneExecution(*exec)
	return nil
}

func (m *Memory) GetExecution(_ context.Context, id string) (*model.SandboxExecution, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	e, ok := m.executions[id]
	if !ok {
		return nil, ErrNotFound
	}
	out := cloneExecution(e)
	return &out, nil
}

func (m *Memory) SetLease(_ context.Context, id, leaseID string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	e, ok := m.executions[id]
	if !ok {
		return ErrNotFound
	}
	e.LeaseID = leaseID
	m.executions[id] = e
	return nil
}

func (m *Memory) MarkRunning(_ context.Context, id string, startedAt, deadlineAt time.Time) (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	e, ok := m.executions[id]
	if !ok || e.Status != model.ExecStatusQueued {
		return false, nil
	}
	e.Status = model.ExecStatusRunning
	e.StartedAt = timePtrCopy(&startedAt)
	e.DeadlineAt = timePtrCopy(&deadlineAt)
	m.executions[id] = e
	return true, nil
}

func (m *Memory) Finish(_ context.Context, id string, fin Finish) (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	e, ok := m.executions[id]
	if !ok || !inStates(e.Status, model.ExecActiveStates) {
		return false, nil
	}
	e.Status = fin.Status
	e.ExitCode = intPtrCopy(fin.ExitCode)
	e.StdoutBytes = fin.StdoutBytes
	e.StderrBytes = fin.StderrBytes
	e.StdoutPreview = fin.StdoutPreview
	e.StderrPreview = fin.StderrPreview
	e.StdoutFull = fin.StdoutFull
	e.StderrFull = fin.StderrFull
	e.ArtifactPrefix = fin.ArtifactPrefix
	e.ErrorCode = fin.ErrorCode
	finished := fin.FinishedAt
	e.FinishedAt = timePtrCopy(&finished)
	m.executions[id] = e
	return true, nil
}

func (m *Memory) UpdateOutput(_ context.Context, id string, fin Finish) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	e, ok := m.executions[id]
	if !ok {
		return ErrNotFound
	}
	e.StdoutBytes = fin.StdoutBytes
	e.StderrBytes = fin.StderrBytes
	e.StdoutPreview = fin.StdoutPreview
	e.StderrPreview = fin.StderrPreview
	e.StdoutFull = fin.StdoutFull
	e.StderrFull = fin.StderrFull
	m.executions[id] = e
	return nil
}

func (m *Memory) Cancel(_ context.Context, id, errorCode string, finishedAt time.Time) (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	e, ok := m.executions[id]
	if !ok || !inStates(e.Status, model.ExecActiveStates) {
		return false, nil
	}
	e.Status = model.ExecStatusCanceled
	e.ErrorCode = errorCode
	finished := finishedAt
	e.FinishedAt = timePtrCopy(&finished)
	m.executions[id] = e
	return true, nil
}

func (m *Memory) ListTimedOut(_ context.Context, now time.Time, limit int) ([]model.SandboxExecution, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make([]model.SandboxExecution, 0)
	for _, e := range m.executions {
		if e.Status == model.ExecStatusRunning && e.DeadlineAt != nil && !e.DeadlineAt.After(now) {
			out = append(out, cloneExecution(e))
		}
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].DeadlineAt.Before(*out[j].DeadlineAt) })
	return truncateExecutions(out, limit), nil
}

func (m *Memory) ListExecutionsByLease(_ context.Context, leaseID string) ([]model.SandboxExecution, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make([]model.SandboxExecution, 0)
	for _, e := range m.executions {
		if e.LeaseID == leaseID {
			out = append(out, cloneExecution(e))
		}
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].CreatedAt.Before(out[j].CreatedAt) })
	return out, nil
}

func (m *Memory) ListExecutionsByUID(_ context.Context, uid int64, limit int) ([]model.SandboxExecution, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make([]model.SandboxExecution, 0)
	for _, e := range m.executions {
		if e.UID == uid {
			out = append(out, cloneExecution(e))
		}
	}
	sort.SliceStable(out, func(i, j int) bool {
		if !out[i].CreatedAt.Equal(out[j].CreatedAt) {
			return out[i].CreatedAt.After(out[j].CreatedAt)
		}
		return out[i].ID < out[j].ID
	})
	return truncateExecutions(out, limit), nil
}

func (m *Memory) CountActiveExecutionsByUID(_ context.Context, uid int64) (int64, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	var n int64
	for _, e := range m.executions {
		if e.UID == uid && inStates(e.Status, model.ExecActiveStates) {
			n++
		}
	}
	return n, nil
}

func truncateExecutions(rows []model.SandboxExecution, limit int) []model.SandboxExecution {
	limit = clampLimit(limit)
	if len(rows) > limit {
		return rows[:limit]
	}
	return rows
}

// ── artifacts ────────────────────────────────────────────────────────

func (m *Memory) CreateArtifacts(_ context.Context, artifacts []model.SandboxArtifact) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, a := range artifacts {
		m.artifacts = append(m.artifacts, a)
	}
	return nil
}

func (m *Memory) ListArtifactsByExecution(_ context.Context, executionID string) ([]model.SandboxArtifact, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make([]model.SandboxArtifact, 0)
	for _, a := range m.artifacts {
		if a.ExecutionID == executionID {
			out = append(out, a)
		}
	}
	sort.SliceStable(out, func(i, j int) bool {
		if !out[i].CreatedAt.Equal(out[j].CreatedAt) {
			return out[i].CreatedAt.Before(out[j].CreatedAt)
		}
		return out[i].ID < out[j].ID
	})
	return out, nil
}

// ── usage ────────────────────────────────────────────────────────────

func (m *Memory) IncrementUsage(_ context.Context, uid int64, day string, delta UsageDelta) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	key := usageKey(uid, day)
	row, ok := m.usage[key]
	if !ok {
		row = model.SandboxUsageDaily{UID: uid, Day: day}
	}
	row.Executions += delta.Executions
	row.CPUMillis += delta.CPUMillis
	row.ArtifactBytes += delta.ArtifactBytes
	row.LeasesCreated += delta.LeasesCreated
	row.UpdatedAt = time.Now().UTC()
	m.usage[key] = row
	return nil
}

func (m *Memory) GetUsage(_ context.Context, uid int64, day string) (model.SandboxUsageDaily, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	if row, ok := m.usage[usageKey(uid, day)]; ok {
		return row, nil
	}
	return model.SandboxUsageDaily{UID: uid, Day: day}, nil
}

// ── audit ────────────────────────────────────────────────────────────

func (m *Memory) InsertAudit(_ context.Context, audit *model.SandboxAudit) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.audits = append(m.audits, *audit)
	return nil
}

func (m *Memory) ListAuditByExecution(_ context.Context, executionID string) ([]model.SandboxAudit, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make([]model.SandboxAudit, 0)
	for _, a := range m.audits {
		if a.ExecutionID == executionID {
			out = append(out, a)
		}
	}
	sort.SliceStable(out, func(i, j int) bool {
		if !out[i].CreatedAt.Equal(out[j].CreatedAt) {
			return out[i].CreatedAt.Before(out[j].CreatedAt)
		}
		return out[i].ID < out[j].ID
	})
	return out, nil
}

func (m *Memory) ListAuditByUID(_ context.Context, uid int64, limit int) ([]model.SandboxAudit, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make([]model.SandboxAudit, 0)
	for _, a := range m.audits {
		if a.UID == uid {
			out = append(out, a)
		}
	}
	sort.SliceStable(out, func(i, j int) bool {
		if !out[i].CreatedAt.Equal(out[j].CreatedAt) {
			return out[i].CreatedAt.After(out[j].CreatedAt)
		}
		return out[i].ID > out[j].ID
	})
	limit = clampLimit(limit)
	if len(out) > limit {
		return out[:limit], nil
	}
	return out, nil
}

// ── admin queries ──────────────────────────────────

func (m *Memory) ListLeasesFiltered(_ context.Context, filter LeaseFilter) ([]model.SandboxLease, int64, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make([]model.SandboxLease, 0)
	for _, l := range m.leases {
		if filter.UID != nil && l.UID != *filter.UID {
			continue
		}
		if len(filter.States) > 0 && !inStates(l.State, filter.States) {
			continue
		}
		out = append(out, cloneLease(l))
	}
	sort.SliceStable(out, func(i, j int) bool {
		if !out[i].CreatedAt.Equal(out[j].CreatedAt) {
			return out[i].CreatedAt.After(out[j].CreatedAt)
		}
		return out[i].ID > out[j].ID
	})
	page, pageSize := NormalizePagination(filter.Page, filter.PageSize)
	return paginateLeases(out, page, pageSize), int64(len(out)), nil
}

func (m *Memory) CountLeasesByState(_ context.Context) (map[string]int64, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make(map[string]int64)
	for _, l := range m.leases {
		out[l.State]++
	}
	return out, nil
}

func (m *Memory) ListExecutionsFiltered(_ context.Context, filter ExecutionFilter) ([]model.SandboxExecution, int64, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make([]model.SandboxExecution, 0)
	for _, e := range m.executions {
		if filter.UID != nil && e.UID != *filter.UID {
			continue
		}
		if filter.ProjectID != "" && e.ProjectID != filter.ProjectID {
			continue
		}
		if len(filter.Statuses) > 0 && !inStates(e.Status, filter.Statuses) {
			continue
		}
		if filter.From != nil && e.CreatedAt.Before(*filter.From) {
			continue
		}
		if filter.To != nil && e.CreatedAt.After(*filter.To) {
			continue
		}
		out = append(out, cloneExecution(e))
	}
	sort.SliceStable(out, func(i, j int) bool {
		if !out[i].CreatedAt.Equal(out[j].CreatedAt) {
			return out[i].CreatedAt.After(out[j].CreatedAt)
		}
		return out[i].ID > out[j].ID
	})
	page, pageSize := NormalizePagination(filter.Page, filter.PageSize)
	return paginateExecutions(out, page, pageSize), int64(len(out)), nil
}

func (m *Memory) CountExecutionsByStatus(_ context.Context) (map[string]int64, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make(map[string]int64)
	for _, e := range m.executions {
		out[e.Status]++
	}
	return out, nil
}

func (m *Memory) CountExecutionsSince(_ context.Context, since time.Time) (int64, int64, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	var total, failures int64
	for _, e := range m.executions {
		if e.CreatedAt.Before(since) {
			continue
		}
		total++
		if e.Status == model.ExecStatusFailed || e.Status == model.ExecStatusTimeout {
			failures++
		}
	}
	return total, failures, nil
}

func (m *Memory) ListAuditFiltered(_ context.Context, filter AuditFilter) ([]model.SandboxAudit, int64, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make([]model.SandboxAudit, 0)
	for _, a := range m.audits {
		if filter.UID != nil && a.UID != *filter.UID {
			continue
		}
		if filter.Action != "" && a.Action != filter.Action {
			continue
		}
		if filter.From != nil && a.CreatedAt.Before(*filter.From) {
			continue
		}
		if filter.To != nil && a.CreatedAt.After(*filter.To) {
			continue
		}
		out = append(out, a)
	}
	sort.SliceStable(out, func(i, j int) bool {
		if !out[i].CreatedAt.Equal(out[j].CreatedAt) {
			return out[i].CreatedAt.After(out[j].CreatedAt)
		}
		return out[i].ID > out[j].ID
	})
	page, pageSize := NormalizePagination(filter.Page, filter.PageSize)
	start := PageOffset(page, pageSize)
	if start > len(out) {
		return []model.SandboxAudit{}, int64(len(out)), nil
	}
	end := start + pageSize
	if end > len(out) {
		end = len(out)
	}
	return append([]model.SandboxAudit(nil), out[start:end]...), int64(len(out)), nil
}

func (m *Memory) StatsByExecutionIDs(_ context.Context, ids []string) (map[string]ArtifactStat, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	wanted := make(map[string]struct{}, len(ids))
	for _, id := range ids {
		wanted[id] = struct{}{}
	}
	out := make(map[string]ArtifactStat, len(ids))
	for _, a := range m.artifacts {
		if _, ok := wanted[a.ExecutionID]; !ok {
			continue
		}
		stat := out[a.ExecutionID]
		stat.Count++
		stat.Bytes += a.SizeBytes
		out[a.ExecutionID] = stat
	}
	return out, nil
}

func paginateLeases(rows []model.SandboxLease, page, pageSize int) []model.SandboxLease {
	start := PageOffset(page, pageSize)
	if start > len(rows) {
		return []model.SandboxLease{}
	}
	end := start + pageSize
	if end > len(rows) {
		end = len(rows)
	}
	return rows[start:end]
}

func paginateExecutions(rows []model.SandboxExecution, page, pageSize int) []model.SandboxExecution {
	start := PageOffset(page, pageSize)
	if start > len(rows) {
		return []model.SandboxExecution{}
	}
	end := start + pageSize
	if end > len(rows) {
		end = len(rows)
	}
	return rows[start:end]
}

// ── artifacts (lifecycle) ────────────────────────────────────────────

func cloneArtifact(a model.SandboxArtifact) model.SandboxArtifact {
	a.ExpiresAt = timePtrCopy(a.ExpiresAt)
	a.LastAccessAt = timePtrCopy(a.LastAccessAt)
	return a
}

func (m *Memory) GetArtifact(_ context.Context, id string) (*model.SandboxArtifact, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	for _, a := range m.artifacts {
		if a.ID == id {
			out := cloneArtifact(a)
			return &out, nil
		}
	}
	return nil, ErrNotFound
}

func (m *Memory) ListArtifactsByUID(_ context.Context, uid int64, order string, limit int) ([]model.SandboxArtifact, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make([]model.SandboxArtifact, 0)
	for _, a := range m.artifacts {
		if a.UID == uid {
			out = append(out, cloneArtifact(a))
		}
	}
	sortArtifacts(out, order)
	limit = clampLimit(limit)
	if len(out) > limit {
		out = out[:limit]
	}
	return out, nil
}

func (m *Memory) SumArtifactBytesByUID(_ context.Context, uid int64) (int64, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	var total int64
	for _, a := range m.artifacts {
		if a.UID == uid {
			total += a.SizeBytes
		}
	}
	return total, nil
}

func (m *Memory) DeleteArtifacts(_ context.Context, ids []string) (int64, error) {
	if len(ids) == 0 {
		return 0, nil
	}
	wanted := make(map[string]struct{}, len(ids))
	for _, id := range ids {
		wanted[id] = struct{}{}
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	kept := make([]model.SandboxArtifact, 0, len(m.artifacts))
	var deleted int64
	for _, a := range m.artifacts {
		if _, ok := wanted[a.ID]; ok {
			deleted++
			continue
		}
		kept = append(kept, a)
	}
	m.artifacts = kept
	return deleted, nil
}

func (m *Memory) TouchArtifactAccess(_ context.Context, ids []string, at time.Time) error {
	if len(ids) == 0 {
		return nil
	}
	wanted := make(map[string]struct{}, len(ids))
	for _, id := range ids {
		wanted[id] = struct{}{}
	}
	stamp := at.UTC()
	m.mu.Lock()
	defer m.mu.Unlock()
	for i := range m.artifacts {
		if _, ok := wanted[m.artifacts[i].ID]; ok {
			m.artifacts[i].LastAccessAt = timePtrCopy(&stamp)
		}
	}
	return nil
}

func (m *Memory) ListArtifactsMissingExpiry(_ context.Context, limit int) ([]model.SandboxArtifact, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make([]model.SandboxArtifact, 0)
	for _, a := range m.artifacts {
		if a.ExpiresAt != nil {
			continue
		}
		out = append(out, cloneArtifact(a))
	}
	sort.SliceStable(out, func(i, j int) bool {
		if out[i].CreatedAt.IsZero() || out[j].CreatedAt.IsZero() {
			return out[i].CreatedAt.IsZero()
		}
		return out[i].CreatedAt.Before(out[j].CreatedAt)
	})
	if len(out) > limit {
		out = out[:limit]
	}
	return out, nil
}

func (m *Memory) SetArtifactExpiry(_ context.Context, id string, expiresAt time.Time) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	for i := range m.artifacts {
		if m.artifacts[i].ID == id && m.artifacts[i].ExpiresAt == nil {
			expires := expiresAt
			m.artifacts[i].ExpiresAt = &expires
			return nil
		}
	}
	return nil
}

func (m *Memory) ListExpiredArtifacts(_ context.Context, now time.Time, limit int) ([]model.SandboxArtifact, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make([]model.SandboxArtifact, 0)
	for _, a := range m.artifacts {
		if a.Pinned || a.ExpiresAt == nil || a.ExpiresAt.After(now) {
			continue
		}
		out = append(out, cloneArtifact(a))
	}
	sort.SliceStable(out, func(i, j int) bool {
		if out[i].ExpiresAt == nil || out[j].ExpiresAt == nil {
			return out[i].ExpiresAt == nil
		}
		return out[i].ExpiresAt.Before(*out[j].ExpiresAt)
	})
	limit = clampLimit(limit)
	if len(out) > limit {
		out = out[:limit]
	}
	return out, nil
}

func (m *Memory) ListArtifactUsageByUID(_ context.Context) ([]ArtifactUsage, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	agg := make(map[int64]ArtifactUsage)
	for _, a := range m.artifacts {
		row := agg[a.UID]
		row.UID = a.UID
		row.Count++
		row.Bytes += a.SizeBytes
		agg[a.UID] = row
	}
	out := make([]ArtifactUsage, 0, len(agg))
	for _, row := range agg {
		out = append(out, row)
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].UID < out[j].UID })
	return out, nil
}

func (m *Memory) ListArtifactObjectKeys(_ context.Context, limit int) ([]ArtifactObjectRow, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make([]ArtifactObjectRow, 0, len(m.artifacts))
	for _, a := range m.artifacts {
		out = append(out, ArtifactObjectRow{ID: a.ID, UID: a.UID, ObjectKey: a.ObjectKey, SizeBytes: a.SizeBytes})
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	limit = clampLimit(limit)
	if len(out) > limit {
		out = out[:limit]
	}
	return out, nil
}

func (m *Memory) ListArtifactsFiltered(_ context.Context, filter ArtifactFilter) ([]model.SandboxArtifact, int64, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make([]model.SandboxArtifact, 0)
	for _, a := range m.artifacts {
		if filter.UID != nil && a.UID != *filter.UID {
			continue
		}
		if filter.Before != nil && a.CreatedAt.After(*filter.Before) {
			continue
		}
		out = append(out, cloneArtifact(a))
	}
	sortArtifacts(out, filter.Sort)
	page, pageSize := NormalizePagination(filter.Page, filter.PageSize)
	start := PageOffset(page, pageSize)
	if start > len(out) {
		return []model.SandboxArtifact{}, int64(len(out)), nil
	}
	end := start + pageSize
	if end > len(out) {
		end = len(out)
	}
	return out[start:end], int64(len(out)), nil
}

func (m *Memory) ArtifactStorageStats(_ context.Context, now time.Time) (ArtifactStats, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	var stats ArtifactStats
	soon := now.Add(7 * 24 * time.Hour)
	for _, a := range m.artifacts {
		stats.Count++
		stats.Bytes += a.SizeBytes
		if a.Pinned {
			stats.Pinned++
		}
		if a.ExpiresAt != nil && a.ExpiresAt.After(now) && !a.ExpiresAt.After(soon) {
			stats.ExpiringSoon++
		}
	}
	return stats, nil
}

// sortArtifacts applies the shared ordering keys to a slice in place.
func sortArtifacts(rows []model.SandboxArtifact, order string) {
	switch order {
	case ArtifactOrderSizeDesc:
		sort.SliceStable(rows, func(i, j int) bool { return rows[i].SizeBytes > rows[j].SizeBytes })
	case ArtifactOrderExpiresAsc:
		sort.SliceStable(rows, func(i, j int) bool {
			if rows[i].ExpiresAt == nil || rows[j].ExpiresAt == nil {
				return rows[j].ExpiresAt == nil && rows[i].ExpiresAt != nil
			}
			return rows[i].ExpiresAt.Before(*rows[j].ExpiresAt)
		})
	case ArtifactOrderLRUAsc:
		sort.SliceStable(rows, func(i, j int) bool {
			if rows[i].LastAccessAt == nil || rows[j].LastAccessAt == nil {
				return rows[i].LastAccessAt == nil && rows[j].LastAccessAt != nil
			}
			return rows[i].LastAccessAt.Before(*rows[j].LastAccessAt)
		})
	default:
		sort.SliceStable(rows, func(i, j int) bool {
			if !rows[i].CreatedAt.Equal(rows[j].CreatedAt) {
				return rows[i].CreatedAt.After(rows[j].CreatedAt)
			}
			return rows[i].ID > rows[j].ID
		})
	}
}

// ── workspaces ───────────────────────────────────────────────────────

func cloneWorkspace(w model.SandboxWorkspace) model.SandboxWorkspace {
	w.LastAccessAt = timePtrCopy(w.LastAccessAt)
	w.LastWriteAt = timePtrCopy(w.LastWriteAt)
	w.ExpiresAt = timePtrCopy(w.ExpiresAt)
	return w
}

func (m *Memory) GetWorkspace(_ context.Context, uid int64) (*model.SandboxWorkspace, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	w, ok := m.workspaces[uid]
	if !ok {
		return nil, ErrNotFound
	}
	out := cloneWorkspace(w)
	return &out, nil
}

func (m *Memory) SaveWorkspace(_ context.Context, workspace *model.SandboxWorkspace) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.workspaces[workspace.UID] = cloneWorkspace(*workspace)
	return nil
}

func (m *Memory) TouchWorkspaceAccess(_ context.Context, uid int64, at, expiresAt time.Time) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	w, ok := m.workspaces[uid]
	if !ok {
		return ErrNotFound
	}
	access := at.UTC()
	expires := expiresAt.UTC()
	w.LastAccessAt = &access
	w.ExpiresAt = &expires
	w.UpdatedAt = access
	m.workspaces[uid] = w
	return nil
}

func (m *Memory) UpdateWorkspaceUsage(_ context.Context, uid, usedBytes int64, lastWriteAt time.Time, state string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	w, ok := m.workspaces[uid]
	if !ok {
		return ErrNotFound
	}
	stamp := lastWriteAt.UTC()
	w.UsedBytes = usedBytes
	w.LastWriteAt = &stamp
	w.LastAccessAt = &stamp
	w.UpdatedAt = stamp
	if state != "" {
		w.State = state
	}
	m.workspaces[uid] = w
	return nil
}

func (m *Memory) SetWorkspaceState(_ context.Context, uid int64, state string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	w, ok := m.workspaces[uid]
	if !ok {
		return ErrNotFound
	}
	w.State = state
	w.UpdatedAt = time.Now().UTC()
	m.workspaces[uid] = w
	return nil
}

func (m *Memory) ListExpiredWorkspaces(_ context.Context, now time.Time, limit int) ([]model.SandboxWorkspace, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make([]model.SandboxWorkspace, 0)
	for _, w := range m.workspaces {
		if w.Pinned || w.ExpiresAt == nil || w.ExpiresAt.After(now) {
			continue
		}
		out = append(out, cloneWorkspace(w))
	}
	sort.SliceStable(out, func(i, j int) bool {
		if out[i].ExpiresAt == nil || out[j].ExpiresAt == nil {
			return out[i].ExpiresAt == nil
		}
		return out[i].ExpiresAt.Before(*out[j].ExpiresAt)
	})
	limit = clampLimit(limit)
	if len(out) > limit {
		out = out[:limit]
	}
	return out, nil
}

func (m *Memory) ListOverQuotaWorkspaceCandidates(_ context.Context, minBytes int64, limit int) ([]model.SandboxWorkspace, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make([]model.SandboxWorkspace, 0)
	for _, w := range m.workspaces {
		if w.Pinned || w.UsedBytes <= minBytes {
			continue
		}
		out = append(out, cloneWorkspace(w))
	}
	sort.SliceStable(out, func(i, j int) bool {
		if out[i].LastAccessAt == nil || out[j].LastAccessAt == nil {
			return out[i].LastAccessAt == nil && out[j].LastAccessAt != nil
		}
		return out[i].LastAccessAt.Before(*out[j].LastAccessAt)
	})
	limit = clampLimit(limit)
	if len(out) > limit {
		out = out[:limit]
	}
	return out, nil
}

func (m *Memory) ListWorkspacesFiltered(_ context.Context, filter WorkspaceFilter) ([]model.SandboxWorkspace, int64, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make([]model.SandboxWorkspace, 0)
	for _, w := range m.workspaces {
		if filter.State != "" && w.State != filter.State {
			continue
		}
		out = append(out, cloneWorkspace(w))
	}
	switch filter.Sort {
	case "last_access_at":
		sort.SliceStable(out, func(i, j int) bool {
			if out[i].LastAccessAt == nil || out[j].LastAccessAt == nil {
				return out[i].LastAccessAt == nil && out[j].LastAccessAt != nil
			}
			return out[i].LastAccessAt.Before(*out[j].LastAccessAt)
		})
	case "expires_at":
		sort.SliceStable(out, func(i, j int) bool {
			if out[i].ExpiresAt == nil || out[j].ExpiresAt == nil {
				return out[j].ExpiresAt == nil && out[i].ExpiresAt != nil
			}
			return out[i].ExpiresAt.Before(*out[j].ExpiresAt)
		})
	default:
		sort.SliceStable(out, func(i, j int) bool {
			if out[i].UsedBytes != out[j].UsedBytes {
				return out[i].UsedBytes > out[j].UsedBytes
			}
			return out[i].UID < out[j].UID
		})
	}
	page, pageSize := NormalizePagination(filter.Page, filter.PageSize)
	start := PageOffset(page, pageSize)
	if start > len(out) {
		return []model.SandboxWorkspace{}, int64(len(out)), nil
	}
	end := start + pageSize
	if end > len(out) {
		end = len(out)
	}
	return out[start:end], int64(len(out)), nil
}

func (m *Memory) WorkspaceStats(_ context.Context, now time.Time) (WorkspaceStats, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	var stats WorkspaceStats
	soon := now.Add(7 * 24 * time.Hour)
	for _, w := range m.workspaces {
		stats.Count++
		stats.UsedBytes += w.UsedBytes
		if w.Pinned {
			stats.Pinned++
		}
		if w.State == model.WorkspaceStateCleanupPending {
			stats.CleanupPending++
		}
		if w.ExpiresAt != nil && w.ExpiresAt.After(now) && !w.ExpiresAt.After(soon) {
			stats.ExpiringSoon++
		}
	}
	return stats, nil
}

func (m *Memory) Extend(_ context.Context, id string, now, expiresAt time.Time) (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	l, ok := m.leases[id]
	if !ok || !inStates(l.State, model.LeaseReusableStates) {
		return false, nil
	}
	l.LastUsedAt = now
	l.ExpiresAt = expiresAt
	m.leases[id] = l
	return true, nil
}

// clampLimit matches the production repository pagination bounds.
func clampLimit(limit int) int {
	if limit <= 0 {
		return 100
	}
	if limit > 500 {
		return 500
	}
	return limit
}
