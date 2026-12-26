package service

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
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

// ErrWorkspaceBusy means a purge was refused because the uid still has an
// active lease or execution (never reclaim a workspace being used).
var ErrWorkspaceBusy = errors.New("workspace busy: active lease or execution")

// WorkspaceSweepReport summarizes one workspace TTL/LRU pass.
type WorkspaceSweepReport struct {
	Expired   int `json:"expired"`
	OverQuota int `json:"overQuota"`
	Skipped   int `json:"skipped"`
	Failed    int `json:"failed"`
}

// workspaceInitScript builds the documented layout bootstrap. It is idempotent
// and tolerates read-only roots (the symlinks are best effort), so a repeated
// init after a crash is harmless.
func workspaceInitScript(mountPath string) string {
	mount := strings.TrimRight(mountPath, "/")
	code := shellQuotePath(mount + "/code")
	outputs := shellQuotePath(mount + "/analysis/outputs")
	home := shellQuotePath(mount + "/home")
	return "set +e\n" +
		"mkdir -p " + code + " " + outputs + " " + home + " 2>/dev/null\n" +
		"[ -e /code ] || ln -s " + code + " /code 2>/dev/null\n" +
		"[ -e /output ] || ln -s " + outputs + " /output 2>/dev/null\ntrue"
}

// WorkspaceManager owns the per-uid persistent workspace volume: mount spec,
// one-time directory init, access/TTL bookkeeping, size measurement, tier
// storage quota and the purge path used by the sweeper and the admin API.
type WorkspaceManager struct {
	cfg        *config.Config
	rt         runtime.Runtime
	workspaces repo.WorkspaceRepo
	leases     repo.LeaseRepo
	executions repo.ExecutionRepo
	audit      repo.AuditRepo
	quota      *QuotaService
	metrics    *metrics.Metrics
	Now        func() time.Time
}

// NewWorkspaceManager wires the workspace manager.
func NewWorkspaceManager(
	cfg *config.Config,
	rt runtime.Runtime,
	workspaces repo.WorkspaceRepo,
	leases repo.LeaseRepo,
	executions repo.ExecutionRepo,
	audit repo.AuditRepo,
	quota *QuotaService,
	m *metrics.Metrics,
) *WorkspaceManager {
	return &WorkspaceManager{
		cfg: cfg, rt: rt, workspaces: workspaces, leases: leases,
		executions: executions, audit: audit, quota: quota, metrics: m,
		Now: time.Now,
	}
}

// Enabled reports whether per-uid workspace persistence is configured.
func (w *WorkspaceManager) Enabled() bool { return w != nil && w.cfg.Workspace.Enabled }

// Volume is the mount spec of one uid's workspace volume.
func (w *WorkspaceManager) Volume(uid int64) runtime.VolumeMount {
	return runtime.VolumeMount{
		Name:      "workspace",
		ClaimName: w.cfg.WorkspaceVolumeName(uid),
		MountPath: w.cfg.WorkspaceMountPath(),
		ReadOnly:  false,
	}
}

// Volumes returns the mounts to pass to runtime.Create (nil when disabled).
func (w *WorkspaceManager) Volumes(uid int64) []runtime.VolumeMount {
	if !w.Enabled() {
		return nil
	}
	return []runtime.VolumeMount{w.Volume(uid)}
}

// Ensure creates the workspace row on first use and records an access. It never
// resets measured usage of an existing row.
func (w *WorkspaceManager) Ensure(ctx context.Context, uid int64) (*model.SandboxWorkspace, error) {
	if !w.Enabled() {
		return nil, nil
	}
	now := w.Now()
	expires := now.Add(w.cfg.WorkspaceTTL())
	row, err := w.workspaces.GetWorkspace(ctx, uid)
	switch {
	case errors.Is(err, repo.ErrNotFound):
		row = &model.SandboxWorkspace{
			UID:          uid,
			VolumeName:   w.cfg.WorkspaceVolumeName(uid),
			Backend:      w.cfg.Workspace.Backend,
			State:        model.WorkspaceStateActive,
			LastAccessAt: &now,
			ExpiresAt:    &expires,
			CreatedAt:    now,
			UpdatedAt:    now,
		}
		if err := w.workspaces.SaveWorkspace(ctx, row); err != nil {
			return nil, err
		}
		w.count("create", "ok")
		return row, nil
	case err != nil:
		return nil, err
	}
	if err := w.workspaces.TouchWorkspaceAccess(ctx, uid, now, expires); err != nil {
		return nil, err
	}
	row.LastAccessAt = &now
	row.ExpiresAt = &expires
	return row, nil
}

// Touch records an access (lease acquire / execution start / artifact read).
func (w *WorkspaceManager) Touch(ctx context.Context, uid int64) {
	if !w.Enabled() {
		return
	}
	now := w.Now()
	if err := w.workspaces.TouchWorkspaceAccess(ctx, uid, now, now.Add(w.cfg.WorkspaceTTL())); err != nil && !errors.Is(err, repo.ErrNotFound) {
		slog.Warn("[WORKSPACE] touch access failed", "uid", uid, "err", err)
	}
}

// Init ensures the directory layout exists inside a freshly created sandbox.
// Failure is tolerated (the caller keeps the lease): a missing directory makes
// an execution fail honestly instead of preventing the sandbox from starting.
func (w *WorkspaceManager) Init(ctx context.Context, uid int64, sandboxID string) error {
	if !w.Enabled() || strings.TrimSpace(sandboxID) == "" {
		return nil
	}
	script := workspaceInitScript(w.cfg.WorkspaceMountPath())
	execCtx, cancel := context.WithTimeout(ctx, w.cfg.WorkspaceInitTimeout())
	defer cancel()
	if _, err := w.rt.Exec(execCtx, runtime.ExecRequest{
		SandboxID: sandboxID,
		Language:  "sh",
		Code:      script,
		Timeout:   w.cfg.WorkspaceInitTimeout(),
	}); err != nil {
		slog.Warn("[WORKSPACE] init exec failed (tolerated)", "uid", uid, "sandbox", sandboxID, "err", err)
		w.auditAction(ctx, "system", model.AuditWorkspaceInit, uid, "failed", err.Error(), "")
		return err
	}
	w.auditAction(ctx, "system", model.AuditWorkspaceInit, uid, "ok", w.cfg.WorkspaceMountPath(), "")
	return nil
}

// Measure returns the workspace size in bytes through the sandbox shell. It
// falls back from GNU `du -sb` to POSIX `du -sk`; unparseable output is an
// error (callers keep the previous measurement).
func (w *WorkspaceManager) Measure(ctx context.Context, sandboxID string) (int64, error) {
	if strings.TrimSpace(sandboxID) == "" {
		return 0, errors.New("workspace measure: empty sandbox id")
	}
	mount := shellQuotePath(strings.TrimRight(w.cfg.WorkspaceMountPath(), "/"))
	execCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	if bytes, err := w.measureWith(execCtx, sandboxID, "du -sb "+mount+" 2>/dev/null | head -n 1", 1); err == nil {
		return bytes, nil
	}
	if kb, err := w.measureWith(execCtx, sandboxID, "du -sk "+mount+" 2>/dev/null | head -n 1", 1024); err == nil {
		return kb, nil
	} else {
		return 0, err
	}
}

func (w *WorkspaceManager) measureWith(ctx context.Context, sandboxID, command string, multiplier int64) (int64, error) {
	result, err := w.rt.Exec(ctx, runtime.ExecRequest{
		SandboxID: sandboxID,
		Language:  "sh",
		Code:      command,
		Timeout:   10 * time.Second,
	})
	if err != nil {
		return 0, err
	}
	value, ok := parseDuBytes(result.Stdout)
	if !ok {
		return 0, fmt.Errorf("workspace measure: unparseable du output %q", truncateText(result.Stdout, 64))
	}
	if multiplier > 1 {
		if value > (1<<62)/multiplier {
			return 0, errors.New("workspace measure: size overflow")
		}
		value *= multiplier
	}
	return value, nil
}

// parseDuBytes reads the first integer of a `du` output line ("1234	/workspace").
func parseDuBytes(stdout string) (int64, bool) {
	for _, line := range strings.Split(stdout, "\n") {
		fields := strings.Fields(line)
		if len(fields) == 0 {
			continue
		}
		value, err := strconv.ParseInt(fields[0], 10, 64)
		if err != nil || value < 0 {
			continue
		}
		return value, true
	}
	return 0, false
}

// AfterExecution refreshes last_write/last_access and the measured workspace
// size. Measurement failures keep the previous value.
func (w *WorkspaceManager) AfterExecution(ctx context.Context, uid int64, sandboxID string) {
	if !w.Enabled() {
		return
	}
	used, err := w.Measure(ctx, sandboxID)
	if err != nil {
		slog.Warn("[WORKSPACE] measure failed", "uid", uid, "sandbox", sandboxID, "err", err)
		w.Touch(ctx, uid)
		return
	}
	now := w.Now()
	if err := w.workspaces.UpdateWorkspaceUsage(ctx, uid, used, now, model.WorkspaceStateActive); err != nil {
		slog.Warn("[WORKSPACE] persist usage failed", "uid", uid, "err", err)
	}
}

// CheckQuota rejects an execution when the uid's measured workspace already
// exceeds its tier cap. It runs before any container is created.
func (w *WorkspaceManager) CheckQuota(ctx context.Context, uid int64) error {
	if !w.Enabled() {
		return nil
	}
	row, err := w.workspaces.GetWorkspace(ctx, uid)
	if errors.Is(err, repo.ErrNotFound) {
		return nil
	}
	if err != nil {
		slog.Warn("[WORKSPACE] quota read failed, allowing execution", "uid", uid, "err", err)
		return nil
	}
	tier := TierFree
	if w.quota != nil {
		tier = w.quota.TierFor(ctx, uid)
	}
	limit := w.workspaceQuotaBytes(tier)
	if limit <= 0 || row.UsedBytes <= limit {
		return nil
	}
	if w.metrics != nil {
		w.metrics.Inc("sandbox_quota_denied_total", map[string]string{"kind": config.QuotaWorkspaceBytes})
	}
	detail := fmt.Sprintf("工作区已使用 %s，超过当前档位（%s）配额 %s，请清理 /workspace 后重试",
		humanBytes(row.UsedBytes), tier, humanBytes(limit))
	w.auditAction(ctx, "agent", model.AuditExecutionDeny, uid, "workspace_quota_exceeded", detail, "")
	return &QuotaExceededError{
		Kind:    config.QuotaWorkspaceBytes,
		Tier:    string(tier),
		Limit:   limit,
		Used:    row.UsedBytes,
		ResetAt: w.Now().Add(24 * time.Hour),
		Message: detail,
	}
}

// Usage returns the uid's workspace row (ErrNotFound when it never existed).
func (w *WorkspaceManager) Usage(ctx context.Context, uid int64) (*model.SandboxWorkspace, error) {
	return w.workspaces.GetWorkspace(ctx, uid)
}

// Purge removes the workspace contents through a short-lived helper sandbox that
// mounts the same volume. It refuses while an active lease/execution exists.
func (w *WorkspaceManager) Purge(ctx context.Context, uid int64, actor, requestID string) (int64, error) {
	row, err := w.workspaces.GetWorkspace(ctx, uid)
	if err != nil {
		return 0, err
	}
	busy, err := w.busy(ctx, uid)
	if err != nil {
		return 0, err
	}
	if busy {
		return 0, ErrWorkspaceBusy
	}
	if err := w.workspaces.SetWorkspaceState(ctx, uid, model.WorkspaceStateCleanupPending); err != nil {
		return 0, err
	}
	if err := w.purgeContents(ctx, uid); err != nil {
		_ = w.workspaces.SetWorkspaceState(context.WithoutCancel(ctx), uid, model.WorkspaceStateFailed)
		w.auditAction(ctx, actor, model.AuditStorageWorkspacePurge, uid, "failed", err.Error(), requestID)
		w.count("purge", "failed")
		return 0, err
	}
	now := w.Now()
	if err := w.workspaces.UpdateWorkspaceUsage(ctx, uid, 0, now, model.WorkspaceStateEmpty); err != nil {
		return 0, err
	}
	w.auditAction(ctx, actor, model.AuditStorageWorkspacePurge, uid, "purged", fmt.Sprintf("freed=%d", row.UsedBytes), requestID)
	w.count("purge", "ok")
	return row.UsedBytes, nil
}

// purgeContents mounts the volume in a helper sandbox and removes every entry at
// the workspace root, then recreates the documented directories.
func (w *WorkspaceManager) purgeContents(ctx context.Context, uid int64) error {
	volume := w.Volume(uid)
	mount := strings.TrimRight(volume.MountPath, "/")
	specHash := sha256.Sum256([]byte(fmt.Sprintf("workspace-purge|%d|%s", uid, volume.ClaimName)))
	createCtx, cancel := context.WithTimeout(ctx, w.cfg.CreateTimeout())
	defer cancel()
	helper, err := w.rt.Create(createCtx, runtime.CreateSpec{
		UID:      uid,
		Purpose:  "storage",
		SpecHash: hex.EncodeToString(specHash[:]),
		Image:    w.cfg.Runtime.Image,
		CPU:      w.cfg.Runtime.Resources.CPU,
		Memory:   w.cfg.Runtime.Resources.Memory,
		Timeout:  10 * time.Minute,
		Volumes:  []runtime.VolumeMount{volume},
		NetworkPolicy: &runtime.NetworkPolicy{
			DefaultAction: "deny",
		},
	})
	if err != nil {
		return fmt.Errorf("create purge helper: %w", err)
	}
	defer func() {
		if derr := w.rt.Delete(context.WithoutCancel(ctx), helper.ID); derr != nil && !errors.Is(derr, runtime.ErrNotFound) {
			slog.Warn("[WORKSPACE] purge helper delete failed", "uid", uid, "sandbox", helper.ID, "err", derr)
		}
	}()
	script := "set +e\nfind " + shellQuotePath(mount) + " -mindepth 1 -maxdepth 1 -exec rm -rf {} + 2>/dev/null\n" +
		"mkdir -p " + shellQuotePath(mount+"/code") + " " + shellQuotePath(mount+"/analysis/outputs") + " " + shellQuotePath(mount+"/home") + " 2>/dev/null\ntrue"
	execCtx, execCancel := context.WithTimeout(ctx, 2*time.Minute)
	defer execCancel()
	if _, err := w.rt.Exec(execCtx, runtime.ExecRequest{
		SandboxID: helper.ID,
		Language:  "sh",
		Code:      script,
		Timeout:   2 * time.Minute,
	}); err != nil && !errors.Is(err, runtime.ErrNotFound) {
		return fmt.Errorf("purge workspace contents: %w", err)
	}
	return nil
}

// Sweep purges expired workspaces and least-recently-used workspaces over their
// tier quota. It never touches a workspace with an active lease/execution.
func (w *WorkspaceManager) Sweep(ctx context.Context, now time.Time) (WorkspaceSweepReport, error) {
	report := WorkspaceSweepReport{}
	if !w.Enabled() {
		return report, nil
	}
	expired, err := w.workspaces.ListExpiredWorkspaces(ctx, now, 100)
	if err != nil {
		return report, err
	}
	for _, row := range expired {
		ok, ferr := w.sweepOne(ctx, row.UID, "expired")
		switch {
		case ferr != nil:
			report.Failed++
			slog.Warn("[WORKSPACE] expired purge failed", "uid", row.UID, "err", ferr)
		case ok:
			report.Expired++
		default:
			report.Skipped++
		}
	}
	minQuota := w.smallestQuota()
	if minQuota > 0 {
		candidates, cerr := w.workspaces.ListOverQuotaWorkspaceCandidates(ctx, minQuota, 100)
		if cerr != nil {
			return report, cerr
		}
		for _, row := range candidates {
			tier := TierFree
			if w.quota != nil {
				tier = w.quota.TierFor(ctx, row.UID)
			}
			limit := w.workspaceQuotaBytes(tier)
			if limit <= 0 || row.UsedBytes <= limit {
				continue
			}
			ok, ferr := w.sweepOne(ctx, row.UID, "over_quota")
			switch {
			case ferr != nil:
				report.Failed++
				slog.Warn("[WORKSPACE] over-quota purge failed", "uid", row.UID, "err", ferr)
			case ok:
				report.OverQuota++
			default:
				report.Skipped++
			}
		}
	}
	return report, nil
}

// sweepOne purges one uid; false without error means "busy, skipped".
func (w *WorkspaceManager) sweepOne(ctx context.Context, uid int64, reason string) (bool, error) {
	busy, err := w.busy(ctx, uid)
	if err != nil {
		return false, err
	}
	if busy {
		return false, nil
	}
	if _, err := w.Purge(ctx, uid, "system", "sweeper"); err != nil {
		return false, err
	}
	if w.metrics != nil {
		w.metrics.Inc("sandbox_workspace_purged_total", map[string]string{"reason": reason})
	}
	if reason == "expired" {
		w.auditAction(ctx, "system", model.AuditStorageWorkspaceSweep, uid, "purged", "expired", "sweeper")
	}
	return true, nil
}

// busy reports whether the uid has an active lease or execution.
func (w *WorkspaceManager) busy(ctx context.Context, uid int64) (bool, error) {
	if w.executions != nil {
		active, err := w.executions.CountActiveExecutionsByUID(ctx, uid)
		if err != nil {
			return false, err
		}
		if active > 0 {
			return true, nil
		}
	}
	if w.leases != nil {
		rows, err := w.leases.ListLeasesByUID(ctx, uid, 100)
		if err != nil {
			return false, err
		}
		for _, lease := range rows {
			for _, state := range model.LeaseActiveStates {
				if lease.State == state {
					return true, nil
				}
			}
		}
	}
	return false, nil
}

// smallestQuota is the lowest positive configured tier cap (the over-quota
// candidate threshold); 0 when every tier is unlimited.
func (w *WorkspaceManager) smallestQuota() int64 {
	var min int64
	for _, raw := range []int64{
		w.workspaceQuotaBytes(TierFree),
		w.workspaceQuotaBytes(TierVIP),
		w.workspaceQuotaBytes(TierSVIP),
		w.workspaceQuotaBytes(TierPROMAX),
	} {
		if raw > 0 && (min == 0 || raw < min) {
			min = raw
		}
	}
	return min
}

// workspaceQuotaBytes resolves the standing workspace quota from the admin
// catalog when available, falling back to the YAML map.
func (w *WorkspaceManager) workspaceQuotaBytes(tier Tier) int64 {
	if w.quota != nil {
		return w.quota.WorkspaceQuotaBytes(string(tier))
	}
	return w.cfg.WorkspaceQuotaBytes(string(tier))
}

// PurgeForAdmin is the admin API path (actor=admin, admin request id).
func (w *WorkspaceManager) PurgeForAdmin(ctx context.Context, uid int64, requestID string) (int64, error) {
	return w.Purge(ctx, uid, "admin", requestID)
}

func (w *WorkspaceManager) auditAction(ctx context.Context, actor, action string, uid int64, outcome, detail, requestID string) {
	if w.audit == nil {
		return
	}
	row := &model.SandboxAudit{
		ID:        uuid.NewString(),
		UID:       uid,
		Action:    action,
		Outcome:   outcome,
		Detail:    truncateDetail(detail),
		RequestID: requestID,
		Actor:     actor,
		CreatedAt: w.Now(),
	}
	bg, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	if err := w.audit.InsertAudit(bg, row); err != nil {
		_ = err
	}
}

func (w *WorkspaceManager) count(action, outcome string) {
	if w.metrics != nil {
		w.metrics.Inc("sandbox_workspace_operations_total", map[string]string{"action": action, "outcome": outcome})
	}
}

// humanBytes renders a byte count in the units used by the Chinese error copy.
func humanBytes(bytes int64) string {
	const (
		kib = 1024
		mib = 1024 * kib
		gib = 1024 * mib
	)
	switch {
	case bytes >= gib:
		return fmt.Sprintf("%.1f GiB", float64(bytes)/float64(gib))
	case bytes >= mib:
		return fmt.Sprintf("%.1f MiB", float64(bytes)/float64(mib))
	case bytes >= kib:
		return fmt.Sprintf("%.1f KiB", float64(bytes)/float64(kib))
	default:
		return fmt.Sprintf("%d B", bytes)
	}
}
