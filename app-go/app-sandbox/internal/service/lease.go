package service

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"sort"
	"strconv"
	"strings"
	"time"

	"app-sandbox/internal/config"
	"app-sandbox/internal/infra/metrics"
	"app-sandbox/internal/model"
	"app-sandbox/internal/repo"
	"app-sandbox/internal/runtime"

	"github.com/google/uuid"
)

// ExecutionCanceler is implemented by ExecutionService. LeaseManager uses it to
// stop in-flight executions before a sandbox is reclaimed, without importing the
// execution service (no dependency cycle).
type ExecutionCanceler interface {
	CancelByLease(ctx context.Context, leaseID, reason, requestID string) int
}

// SpecHash is the backward-compatible deterministic sandbox identity: only
// same-image/same-resource requests may reuse a sandbox.
func SpecHash(image, cpu, memory, networkPolicy string) string {
	return SpecHashWithLayers(image, cpu, memory, networkPolicy, nil, "")
}

// SpecHashWithLayers extends the identity with the mounted volumes and the
// active package-layer manifest. Reusing a lease across a workspace or layer
// version would silently mount the wrong persistent state, so both are part of
// the hash; an empty volume list / layer keeps the legacy hash.
func SpecHashWithLayers(image, cpu, memory, networkPolicy string, volumes []runtime.VolumeMount, packageLayer string) string {
	parts := []string{image, cpu, memory, networkPolicy, volumeIdentity(volumes), packageLayer}
	sum := sha256.Sum256([]byte(strings.Join(parts, "|")))
	return hex.EncodeToString(sum[:])
}

// volumeIdentity is the stable serialization of the mount set.
func volumeIdentity(volumes []runtime.VolumeMount) string {
	if len(volumes) == 0 {
		return ""
	}
	parts := make([]string, 0, len(volumes))
	for _, volume := range volumes {
		parts = append(parts, strings.Join([]string{
			volume.Name, volume.ClaimName, volume.SubPath, volume.MountPath,
			strconv.FormatBool(volume.ReadOnly),
		}, ":"))
	}
	return strings.Join(parts, ",")
}

// packageIndexDenyTargets are the package-index FQDNs denied to user sandboxes
// when pipGuard.blockPackageIndexEgress is on (builder sandboxes are exempt).
var packageIndexDenyTargets = []string{"pypi.org", "files.pythonhosted.org", "registry.npmjs.org"}

// networkPolicyOf builds the request policy from config; the hash includes the
// full rule set so a policy change never reuses an old sandbox.
func networkPolicyOf(cfg *config.Config) (*runtime.NetworkPolicy, string) {
	rules := make([]runtime.EgressRule, 0, len(cfg.Network.EgressAllow)+len(packageIndexDenyTargets))
	for _, target := range cfg.Network.EgressAllow {
		if target = strings.TrimSpace(target); target != "" {
			rules = append(rules, runtime.EgressRule{Action: "allow", Target: target})
		}
	}
	if cfg.PipGuard.Enabled && cfg.PipGuard.BlockPackageIndexEgress {
		for _, target := range packageIndexDenyTargets {
			rules = append(rules, runtime.EgressRule{Action: "deny", Target: target})
		}
	}
	action := cfg.Network.EgressDefaultAction
	if action == "" {
		action = "deny"
	}
	hashParts := make([]string, 0, len(rules)+1)
	hashParts = append(hashParts, action)
	for _, rule := range rules {
		hashParts = append(hashParts, rule.Action+":"+rule.Target)
	}
	return &runtime.NetworkPolicy{Egress: rules, DefaultAction: action}, strings.Join(hashParts, "|")
}

// PackageLayerProvider reports the active read-only package layer subPath
// (v-<buildId>). The package service implements it; nil keeps the legacy
// static config fallback so tests and disabled deployments are unchanged.
type PackageLayerProvider interface {
	ActivePackageLayer(ctx context.Context) (subPath string, ok bool)
}

// packageLayerSubPath resolves the active layer subPath: the live manifest
// when a provider is wired, otherwise the legacy static config fallback.
func (m *LeaseManager) packageLayerSubPath(ctx context.Context) (string, bool) {
	if m.layers != nil {
		return m.layers.ActivePackageLayer(ctx)
	}
	if sub := strings.TrimSpace(m.cfg.Packages.ActiveSubPath); sub != "" {
		return sub, true
	}
	return "", false
}

// packageLayerMountingEnabled gates the read-only mount (packages.enabled and
// runtime.volumes.packageLayer must both be on).
func (m *LeaseManager) packageLayerMountingEnabled() bool {
	return m.cfg.Packages.Enabled && m.cfg.Runtime.Volumes.PackageLayer &&
		strings.TrimSpace(m.cfg.Packages.LayerVolume) != ""
}

func (m *LeaseManager) packageLayerVolume(subPath string) runtime.VolumeMount {
	return runtime.VolumeMount{
		Name:      "packages",
		ClaimName: m.cfg.Packages.LayerVolume,
		SubPath:   subPath,
		MountPath: m.cfg.PackageLayerMountPath(),
		ReadOnly:  true,
	}
}

// packageLayerIdentity is the manifest/version component of the lease identity.
func (m *LeaseManager) packageLayerIdentity(subPath string) string {
	volume := strings.TrimSpace(m.cfg.Packages.LayerVolume)
	if volume == "" && subPath == "" {
		return ""
	}
	return volume + "@" + subPath
}

// LeaseRequest is one acquisition attempt for the (uid, project, purpose, spec)
// identity.
type LeaseRequest struct {
	UID       int64
	ProjectID string
	Purpose   string
	RequestID string
}

// LeaseManager owns the lease lifecycle: reuse an unexpired ready/idle lease
// with the same identity, otherwise create one (bounded by the tier concurrency
// quota and the hard lease.maxPerUid ceiling), and reclaim leases on expiry or
// demand.
type LeaseManager struct {
	cfg       *config.Config
	rt        runtime.Runtime
	leases    repo.LeaseRepo
	usage     repo.UsageRepo
	audit     repo.AuditRepo
	quota     *QuotaService
	metrics   *metrics.Metrics
	canceler  ExecutionCanceler
	workspace *WorkspaceManager
	layers    PackageLayerProvider
	Now       func() time.Time
}

// NewLeaseManager wires the manager.
func NewLeaseManager(
	cfg *config.Config,
	rt runtime.Runtime,
	leases repo.LeaseRepo,
	usage repo.UsageRepo,
	audit repo.AuditRepo,
	quota *QuotaService,
	m *metrics.Metrics,
) *LeaseManager {
	return &LeaseManager{cfg: cfg, rt: rt, leases: leases, usage: usage, audit: audit, quota: quota, metrics: m, Now: time.Now}
}

// SetCanceler wires the execution canceller (main does this after constructing
// the execution service).
func (m *LeaseManager) SetCanceler(c ExecutionCanceler) { m.canceler = c }

// SetWorkspaceManager wires the per-uid workspace volume (nil = legacy
// ephemeral sandbox). The mount is created before runtime.Create and the
// directory bootstrap runs before the lease is handed out.
func (m *LeaseManager) SetWorkspaceManager(w *WorkspaceManager) { m.workspace = w }

// SetPackageLayerProvider wires the active package-layer lookup so user
// sandboxes mount the current layer read-only (nil = config fallback only).
func (m *LeaseManager) SetPackageLayerProvider(p PackageLayerProvider) { m.layers = p }

// specIdentity computes the lease identity for one uid: mounts (workspace +
// read-only package layer), the layer manifest version and the injected env.
// Package-build sandboxes never mount user state (they are created directly by
// the package service, but the purpose guard keeps that invariant explicit).
func (m *LeaseManager) specIdentity(ctx context.Context, uid int64, purpose string) (string, []runtime.VolumeMount, map[string]string) {
	_, policyHash := networkPolicyOf(m.cfg)
	var volumes []runtime.VolumeMount
	var env map[string]string
	layerSubPath := ""
	if purpose != PurposePackageBuild {
		if m.workspace != nil {
			volumes = m.workspace.Volumes(uid)
		}
		if sub, ok := m.packageLayerSubPath(ctx); ok {
			layerSubPath = sub
			if m.packageLayerMountingEnabled() {
				volumes = append(volumes, m.packageLayerVolume(sub))
				env = map[string]string{"PYTHONPATH": m.cfg.PackageLayerMountPath()}
			}
		}
	}
	hash := SpecHashWithLayers(m.cfg.Runtime.Image, m.cfg.Runtime.Resources.CPU, m.cfg.Runtime.Resources.Memory, policyHash, volumes, m.packageLayerIdentity(layerSubPath))
	return hash, volumes, env
}

// Get loads one lease.
func (m *LeaseManager) Get(ctx context.Context, id string) (*model.SandboxLease, error) {
	return m.leases.GetLease(ctx, id)
}

// ListByUID lists a user's leases (admin/diagnostics).
func (m *LeaseManager) ListByUID(ctx context.Context, uid int64, limit int) ([]model.SandboxLease, error) {
	return m.leases.ListLeasesByUID(ctx, uid, limit)
}

// Acquire returns a lease that is ready for execution: a reused ready/idle lease
// (TTL renewed) or a freshly created one. Concurrency limit -> *QuotaExceededError
// with kind sandbox_concurrent.
func (m *LeaseManager) Acquire(ctx context.Context, req LeaseRequest) (*model.SandboxLease, error) {
	now := m.Now()
	policy, _ := networkPolicyOf(m.cfg)
	specHash, volumes, env := m.specIdentity(ctx, req.UID, req.Purpose)
	ttl := m.cfg.LeaseTTL()

	// The per-uid workspace row is created/touched before any runtime work so
	// the TTL sweeper never sees an unregistered volume.
	if m.workspace != nil {
		if _, werr := m.workspace.Ensure(ctx, req.UID); werr != nil {
			slog.Warn("[LEASE] workspace ensure failed", "uid", req.UID, "err", werr)
		}
	}

	// 1) Reuse: the cheapest path (no runtime create, no cold start).
	leased, err := m.leases.FindReusable(ctx, req.UID, req.ProjectID, req.Purpose, specHash, now)
	if err == nil {
		renewed, rerr := m.leases.Renew(ctx, leased.ID, now, now.Add(ttl))
		if rerr == nil && renewed {
			leased.LastUsedAt = now
			leased.ExpiresAt = now.Add(ttl)
			if m.workspace != nil {
				m.workspace.Touch(ctx, req.UID)
			}
			// Extend the runtime sandbox too: its creation-time expiration is fixed,
			// while the DB lease is renewed on every reuse.
			if leased.RuntimeID != "" {
				if rerr := m.rt.Renew(ctx, leased.RuntimeID, now.Add(ttl+5*time.Minute)); rerr != nil {
					slog.Warn("[LEASE] runtime renew on reuse failed", "lease", leased.ID, "err", rerr)
				}
			}
			m.metrics.Inc("sandbox_lease_operations_total", map[string]string{"action": "reuse"})
			m.auditLease(ctx, "agent", model.AuditLeaseReuse, leased, req, "reused", "")
			return leased, nil
		}
	} else if !errors.Is(err, repo.ErrNotFound) {
		return nil, err
	}

	// 2) Concurrency quota: tier limit capped by lease.maxPerUid.
	limit, tier := int64(m.cfg.Lease.MaxPerUID), TierFree
	if m.quota != nil {
		limit, tier = m.quota.ConcurrentLimit(ctx, req.UID)
	}
	active, err := m.leases.CountActiveByUID(ctx, req.UID, now)
	if err != nil {
		return nil, err
	}
	// With idle keep-alive on, old idle sandboxes can occupy the whole quota.
	// Keep them warm normally, but when a NEW spec is requested and the cap is
	// hit, evict the oldest idle row(s) so the user is never locked out by a
	// sandbox they cannot use (different project/purpose/package layer).
	if active >= limit && m.cfg.Lease.KeepIdle {
		if evicted := m.evictOldestIdle(ctx, req.UID, active-limit+1); evicted > 0 {
			if recounted, cerr := m.leases.CountActiveByUID(ctx, req.UID, now); cerr == nil {
				active = recounted
			}
		}
	}
	if active >= limit {
		m.metrics.Inc("sandbox_quota_denied_total", map[string]string{"kind": config.QuotaConcurrent})
		return nil, &QuotaExceededError{
			Kind:    config.QuotaConcurrent,
			Tier:    string(tier),
			Limit:   limit,
			Used:    active,
			ResetAt: m.resetAt(now),
		}
	}

	// 3) Create: persist the creating row first so concurrent acquisitions of the
	// same identity count against the quota while the runtime works.
	lease := &model.SandboxLease{
		ID:         uuid.NewString(),
		UID:        req.UID,
		ProjectID:  req.ProjectID,
		Purpose:    req.Purpose,
		Runtime:    m.rt.Name(),
		SpecHash:   specHash,
		State:      model.LeaseStateCreating,
		CreatedAt:  now,
		ExpiresAt:  now.Add(ttl),
		LastUsedAt: now,
	}
	if err := m.leases.CreateLease(ctx, lease); err != nil {
		return nil, err
	}
	createCtx, cancel := context.WithTimeout(ctx, m.cfg.CreateTimeout())
	defer cancel()
	sandbox, err := m.rt.Create(createCtx, runtime.CreateSpec{
		UID:       req.UID,
		ProjectID: req.ProjectID,
		Purpose:   req.Purpose,
		SpecHash:  specHash,
		Image:     m.cfg.Runtime.Image,
		CPU:       m.cfg.Runtime.Resources.CPU,
		Memory:    m.cfg.Runtime.Resources.Memory,
		// Ask the backend for a lifetime slightly longer than the lease so a
		// reclaim race never kills a busy sandbox before the sweeper releases it.
		Timeout:       ttl + 5*time.Minute,
		NetworkPolicy: policy,
		Volumes:       volumes,
		Env:           env,
	})
	if err != nil {
		_, _ = m.leases.SetState(context.WithoutCancel(ctx), lease.ID, []string{model.LeaseStateCreating}, model.LeaseStateFailed)
		m.metrics.Inc("sandbox_lease_operations_total", map[string]string{"action": "fail"})
		m.auditLease(ctx, "agent", model.AuditLeaseCreate, lease, req, "failed", err.Error())
		return nil, fmt.Errorf("runtime create: %w", err)
	}
	ready := now.Add(ttl)
	ok, err := m.leases.MarkReady(context.WithoutCancel(ctx), lease.ID, sandbox.ID, now, ready)
	if err != nil {
		return nil, err
	}
	if !ok {
		// Sweeper failed the creating row meanwhile; clean the runtime resource.
		_ = m.rt.Delete(context.WithoutCancel(ctx), sandbox.ID)
		return nil, fmt.Errorf("lease %s left creating state before it became ready", lease.ID)
	}
	lease.RuntimeID = sandbox.ID
	lease.State = model.LeaseStateReady
	lease.ExpiresAt = ready
	// Directory bootstrap runs before the first execution so /workspace/code,
	// /workspace/analysis/outputs, /workspace/home and the /code + /output
	// symlinks already exist. Failure is tolerated (documented layout is
	// created again by the tooling that needs it).
	if m.workspace != nil {
		initCtx, initCancel := context.WithTimeout(context.WithoutCancel(ctx), m.cfg.WorkspaceInitTimeout()+5*time.Second)
		if ierr := m.workspace.Init(initCtx, req.UID, sandbox.ID); ierr != nil {
			slog.Warn("[LEASE] workspace init failed (tolerated)", "uid", req.UID, "lease", lease.ID, "err", ierr)
		}
		initCancel()
	}
	m.metrics.Inc("sandbox_lease_operations_total", map[string]string{"action": "create"})
	m.auditLease(ctx, "agent", model.AuditLeaseCreate, lease, req, "ready", "")
	if m.usage != nil {
		day := now.In(m.quotaLocation()).Format("2006-01-02")
		bg, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
		defer cancel()
		if err := m.usage.IncrementUsage(bg, req.UID, day, repo.UsageDelta{LeasesCreated: 1}); err != nil {
			// Best effort: quota accounting must not fail an otherwise healthy lease.
			_ = err
		}
	}
	return lease, nil
}

// Release reclaims a lease on the system/user path (sweeper, runtime_missing,
// legacy internal endpoint).
func (m *LeaseManager) Release(ctx context.Context, leaseID, reason, requestID string) (*model.SandboxLease, error) {
	return m.release(ctx, leaseID, reason, requestID, "system")
}

// ReleaseByAdmin is the internal admin API path: same lifecycle, but the audit
// row records actor=admin with the admin request id.
func (m *LeaseManager) ReleaseByAdmin(ctx context.Context, leaseID, requestID string) (*model.SandboxLease, error) {
	return m.release(ctx, leaseID, "admin_release", requestID, "admin")
}

// release cancels in-flight executions, deletes the runtime sandbox and marks the
// lease terminated. Idempotent: an already finished lease is returned untouched.
// A runtime delete failure leaves the lease in "releasing" so the sweeper retries.
func (m *LeaseManager) release(ctx context.Context, leaseID, reason, requestID, actor string) (*model.SandboxLease, error) {
	lease, err := m.leases.GetLease(ctx, leaseID)
	if err != nil {
		return nil, err
	}
	if isTerminalLease(lease.State) {
		return lease, nil
	}
	ok, err := m.leases.SetState(ctx, leaseID, model.LeaseActiveStates, model.LeaseStateReleasing)
	if err != nil {
		return nil, err
	}
	if !ok {
		// Someone else already moved it (sweeper/release race): report the truth.
		return m.leases.GetLease(ctx, leaseID)
	}
	lease.State = model.LeaseStateReleasing
	if m.canceler != nil {
		m.canceler.CancelByLease(ctx, leaseID, reason, requestID)
	}
	if lease.RuntimeID != "" && m.rt != nil {
		if derr := m.rt.Delete(ctx, lease.RuntimeID); derr != nil && !errors.Is(derr, runtime.ErrNotFound) {
			m.auditLease(ctx, actor, model.AuditLeaseRelease, lease, LeaseRequest{UID: lease.UID, ProjectID: lease.ProjectID, RequestID: requestID}, "delete_failed", derr.Error())
			return lease, fmt.Errorf("runtime delete: %w", derr)
		}
	}
	_, _ = m.leases.SetState(ctx, leaseID, []string{model.LeaseStateReleasing}, model.LeaseStateTerminated)
	lease.State = model.LeaseStateTerminated
	m.metrics.Inc("sandbox_lease_operations_total", map[string]string{"action": "release"})
	m.auditLease(ctx, actor, model.AuditLeaseRelease, lease, LeaseRequest{UID: lease.UID, ProjectID: lease.ProjectID, RequestID: requestID}, reason, "")
	return lease, nil
}

// MarkFailed moves an active lease to the failed terminal state (sweeper:
// stuck creating / vanished runtime resource).
func (m *LeaseManager) MarkFailed(ctx context.Context, leaseID, reason, requestID string) (*model.SandboxLease, error) {
	lease, err := m.leases.GetLease(ctx, leaseID)
	if err != nil {
		return nil, err
	}
	if isTerminalLease(lease.State) {
		return lease, nil
	}
	ok, err := m.leases.SetState(ctx, leaseID, model.LeaseActiveStates, model.LeaseStateFailed)
	if err != nil {
		return nil, err
	}
	if !ok {
		return m.leases.GetLease(ctx, leaseID)
	}
	lease.State = model.LeaseStateFailed
	m.auditLease(ctx, "system", model.AuditLeaseRelease, lease, LeaseRequest{UID: lease.UID, ProjectID: lease.ProjectID, RequestID: requestID}, "failed:"+reason, "")
	return lease, nil
}

// RetryRelease finishes a lease left in releasing by a failed runtime delete.
func (m *LeaseManager) RetryRelease(ctx context.Context, leaseID, reason, requestID string) (*model.SandboxLease, error) {
	lease, err := m.leases.GetLease(ctx, leaseID)
	if err != nil {
		return nil, err
	}
	if lease.State != model.LeaseStateReleasing {
		return lease, nil
	}
	if lease.RuntimeID != "" && m.rt != nil {
		if derr := m.rt.Delete(ctx, lease.RuntimeID); derr != nil && !errors.Is(derr, runtime.ErrNotFound) {
			m.auditLease(ctx, "system", model.AuditLeaseRelease, lease, LeaseRequest{UID: lease.UID, ProjectID: lease.ProjectID, RequestID: requestID}, "delete_failed", derr.Error())
			return lease, fmt.Errorf("runtime delete: %w", derr)
		}
	}
	m.leases.SetState(ctx, leaseID, []string{model.LeaseStateReleasing}, model.LeaseStateTerminated)
	lease.State = model.LeaseStateTerminated
	m.metrics.Inc("sandbox_lease_operations_total", map[string]string{"action": "release"})
	m.auditLease(ctx, "system", model.AuditLeaseRelease, lease, LeaseRequest{UID: lease.UID, ProjectID: lease.ProjectID, RequestID: requestID}, reason, "")
	return lease, nil
}

// ResolveSandbox returns the reusable runtime sandbox id for (uid, project,
// purpose). File tools use it to read/write a workspace without creating one.
func (m *LeaseManager) ResolveSandbox(ctx context.Context, uid int64, projectID, purpose string) (string, error) {
	specHash, _, _ := m.specIdentity(ctx, uid, purpose)
	lease, err := m.leases.FindReusable(ctx, uid, projectID, purpose, specHash, m.Now())
	if err != nil {
		return "", err
	}
	if lease.RuntimeID == "" {
		return "", repo.ErrNotFound
	}
	return lease.RuntimeID, nil
}

// ListByStates lists leases in the given states (internal admin endpoint).
func (m *LeaseManager) ListByStates(ctx context.Context, states []string, limit int) ([]model.SandboxLease, error) {
	return m.leases.ListLeasesByState(ctx, states, limit)
}

// Renew extends a lease TTL after a successful execution and renews the
// runtime sandbox expiration so a warm sandbox never dies while its DB lease
// is still valid.
func (m *LeaseManager) Renew(ctx context.Context, leaseID, sandboxID string) error {
	now := m.Now()
	ttl := m.cfg.LeaseTTL()
	_, err := m.leases.MarkIdle(ctx, leaseID, now, now.Add(ttl))
	if err != nil {
		return err
	}
	if sandboxID != "" {
		if rerr := m.rt.Renew(ctx, sandboxID, now.Add(ttl+5*time.Minute)); rerr != nil {
			slog.Warn("[LEASE] runtime renew failed", "lease", leaseID, "err", rerr)
		}
	}
	return nil
}

// MarkBusy claims a lease for one execution (ready/idle -> busy).
func (m *LeaseManager) MarkBusy(ctx context.Context, leaseID string) (bool, error) {
	return m.leases.ClaimForExec(ctx, leaseID, m.Now())
}

func (m *LeaseManager) quotaLocation() *time.Location {
	if loc, err := time.LoadLocation(m.cfg.Timezone); err == nil {
		return loc
	}
	return time.UTC
}

func (m *LeaseManager) resetAt(now time.Time) time.Time {
	local := now.In(m.quotaLocation())
	return time.Date(local.Year(), local.Month(), local.Day()+1, 0, 0, 0, 0, m.quotaLocation())
}

func (m *LeaseManager) auditLease(ctx context.Context, actor, action string, lease *model.SandboxLease, req LeaseRequest, outcome, detail string) {
	if m.audit == nil {
		return
	}
	row := &model.SandboxAudit{
		ID:        uuid.NewString(),
		UID:       lease.UID,
		Action:    action,
		LeaseID:   lease.ID,
		ProjectID: lease.ProjectID,
		Image:     m.cfg.Runtime.Image,
		Outcome:   outcome,
		Detail:    truncateDetail(detail),
		RequestID: req.RequestID,
		Actor:     actor,
		CreatedAt: m.Now(),
	}
	bg, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	if err := m.audit.InsertAudit(bg, row); err != nil {
		_ = err // audit is best-effort; never fail the request on an audit write
	}
}

// truncateDetail bounds free-form detail strings to the audit column width.
func truncateDetail(s string) string {
	const max = 512
	if len(s) <= max {
		return s
	}
	return s[:max]
}

// evictOldestIdle releases up to need ready/idle leases owned by uid, oldest
// last-used first. It is only used when idle keep-alive fills the concurrency
// cap and the caller needs a different sandbox spec. Busy/creating leases are
// never touched.
func (m *LeaseManager) evictOldestIdle(ctx context.Context, uid int64, need int64) int64 {
	if need <= 0 {
		return 0
	}
	rows, err := m.leases.ListLeasesByUID(ctx, uid, 100)
	if err != nil {
		slog.Warn("[LEASE] idle eviction list failed", "uid", uid, "err", err)
		return 0
	}
	idle := make([]model.SandboxLease, 0, len(rows))
	for _, row := range rows {
		if row.State == model.LeaseStateReady || row.State == model.LeaseStateIdle {
			idle = append(idle, row)
		}
	}
	sort.SliceStable(idle, func(i, j int) bool {
		return idle[i].LastUsedAt.Before(idle[j].LastUsedAt)
	})
	var evicted int64
	for _, row := range idle {
		if evicted >= need {
			break
		}
		if _, rerr := m.Release(ctx, row.ID, "idle_evict", ""); rerr != nil {
			slog.Warn("[LEASE] idle eviction release failed", "uid", uid, "lease", row.ID, "err", rerr)
			continue
		}
		evicted++
		m.metrics.Inc("sandbox_lease_operations_total", map[string]string{"action": "idle_evict"})
	}
	return evicted
}
