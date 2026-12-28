// Sandbox service: the console proxy's thin layer between the router and the
// app-sandbox client.
//
// Reads are pure pass-through — the control plane owns filters, pagination and
// view shapes, and app-admin must not develop a second query semantics. The two
// writes (cancel an execution, force-release a lease) are audited in app-admin
// AFTER the control plane confirms them: the ledger records what actually
// happened, app-sandbox writes its own audit row for the same action, and a
// failed app-admin audit surfaces as an error instead of a silent gap (an
// untraceable admin write is unacceptable — same rule as the moderation ledger).
package service

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"strconv"
	"strings"

	"app-admin/internal/integration/sandbox"
	"app-admin/internal/repo"
)

// Audit actions for sandbox writes — dotted domain names, so the shared ledger
// can be filtered by domain (the console /audit page shows them like any other
// admin action).
const (
	AuditSandboxExecutionCancel = "sandbox.execution.cancel"
	AuditSandboxLeaseRelease    = "sandbox.lease.release"
	// Smart-sandbox supply chain / storage writes (app-go/app-sandbox/README.md).
	AuditSandboxPackageResolve  = "sandbox.package.resolve"
	AuditSandboxPackageInstall  = "sandbox.package.install"
	AuditSandboxPackageRollback = "sandbox.package.rollback"
	AuditSandboxWorkspacePurge  = "sandbox.storage.workspace.purge"
	AuditSandboxArtifactPurge   = "sandbox.storage.artifact.purge"
	// Ops terminal: one shell command executed inside a live lease.
	AuditSandboxConsoleExec = "sandbox.console.exec"
)

// Ledger target_type values for sandbox writes.
const (
	sandboxTargetExecution    = "sandbox_execution"
	sandboxTargetLease        = "sandbox_lease"
	sandboxTargetPackageBuild = "sandbox_package_build"
	sandboxTargetWorkspace    = "sandbox_workspace"
	sandboxTargetArtifacts    = "sandbox_artifacts"
)

// AuditRecorder appends one admin_audit row. Injectable so the router tests can
// exercise the write path without MySQL; production wiring is repo.RecordAudit.
type AuditRecorder func(adminName, action, targetType, targetID, detail string) error

// SandboxService proxies the sandbox console plane.
type SandboxService struct {
	client          *sandbox.Client
	audit           AuditRecorder
	productionAudit bool
}

// NewSandboxService wires the production audit recorder.
func NewSandboxService(client *sandbox.Client) *SandboxService {
	return &SandboxService{client: client, audit: repo.RecordAudit, productionAudit: true}
}

func withAuditIP(ip string) AuditRecorder {
	return func(adminName, action, targetType, targetID, detail string) error {
		return repo.RecordAuditWithIP(ip, adminName, action, targetType, targetID, detail)
	}
}

// WithAuditIP creates a request-scoped copy; the shared service is never mutated.
func (s *SandboxService) WithAuditIP(ip string) *SandboxService {
	copy := *s
	if s.productionAudit {
		copy.audit = withAuditIP(ip)
	}
	return &copy
}

// NewSandboxServiceWithAudit is the test seam: unit tests have no MySQL, so they
// inject a recording audit function instead of the ledger writer. Production
// wiring must use NewSandboxService.
func NewSandboxServiceWithAudit(client *sandbox.Client, audit AuditRecorder) *SandboxService {
	return &SandboxService{client: client, audit: audit}
}

// Enabled reports whether the proxy is wired; false makes the router answer 503
// for every /api/sandbox/* route.
func (s *SandboxService) Enabled() bool { return s != nil && s.client.Enabled() }

// Overview returns the control-plane dashboard counters.
func (s *SandboxService) Overview(ctx context.Context) (json.RawMessage, error) {
	return s.client.Overview(ctx)
}

// Executions returns one page of execution records (filters are forwarded, see
// the router).
func (s *SandboxService) Executions(ctx context.Context, query url.Values) (json.RawMessage, error) {
	return s.client.Executions(ctx, query)
}

// Execution returns one execution's detail view.
func (s *SandboxService) Execution(ctx context.Context, id string) (json.RawMessage, error) {
	return s.client.Execution(ctx, id)
}

// CancelExecution cancels a queued/running execution and audits the operator
// action. The reason is optional (console confirm dialog) and only feeds the
// ledger: the upstream cancel carries no body by contract.
func (s *SandboxService) CancelExecution(ctx context.Context, adminName, id, reason string) (json.RawMessage, error) {
	body, err := s.client.CancelExecution(ctx, id)
	if err != nil {
		return nil, err
	}
	if err := s.record(adminName, AuditSandboxExecutionCancel, sandboxTargetExecution, id,
		fmt.Sprintf("execution_id=%s result=ok reason=%s", id, reasonOrNone(reason))); err != nil {
		return nil, err
	}
	return body, nil
}

// Leases returns one page of live/terminated leases.
func (s *SandboxService) Leases(ctx context.Context, query url.Values) (json.RawMessage, error) {
	return s.client.Leases(ctx, query)
}

// ReleaseLease force-releases a lease (cancel in-flight execution, delete the
// runtime sandbox) and audits the operator action.
func (s *SandboxService) ReleaseLease(ctx context.Context, adminName, id, reason string) (json.RawMessage, error) {
	body, err := s.client.ReleaseLease(ctx, id)
	if err != nil {
		return nil, err
	}
	if err := s.record(adminName, AuditSandboxLeaseRelease, sandboxTargetLease, id,
		fmt.Sprintf("lease_id=%s result=ok reason=%s", id, reasonOrNone(reason))); err != nil {
		return nil, err
	}
	return body, nil
}

// ── ops terminal (运维终端) ─────────────────────────────────────────

// ConsoleTargets returns the control plane's connectable live leases (active
// state + persisted runtime sandbox id). Pure pass-through: the control plane
// owns the filter and limit semantics.
func (s *SandboxService) ConsoleTargets(ctx context.Context) (json.RawMessage, error) {
	return s.client.ConsoleTargets(ctx)
}

// ConsoleExec runs one shell command inside a live sandbox and audits the
// operator action after the control plane confirms it. stdout/stderr stay out of
// the ledger; only the (truncated) command, the target lease and the timeout are
// recorded — the upstream sandbox_audit carries the exit code too.
func (s *SandboxService) ConsoleExec(ctx context.Context, adminName, leaseID, command, cwd string, timeoutSeconds int) (json.RawMessage, error) {
	body, err := s.client.ConsoleExec(ctx, leaseID, command, cwd, timeoutSeconds)
	if err != nil {
		return nil, err
	}
	timeoutText := "default"
	if timeoutSeconds > 0 {
		timeoutText = strconv.Itoa(timeoutSeconds) + "s"
	}
	if err := s.record(adminName, AuditSandboxConsoleExec, sandboxTargetLease, leaseID,
		fmt.Sprintf("lease_id=%s timeout=%s cmd=%s", leaseID, timeoutText,
			truncateRunes(strings.TrimSpace(command), 300))); err != nil {
		return nil, err
	}
	return body, nil
}

// ── package layer (依赖管理) ─────────────────────────────────────────

// Packages returns the active package layer manifest + installed packages.
func (s *SandboxService) Packages(ctx context.Context) (json.RawMessage, error) {
	return s.client.Packages(ctx)
}

// PackageEvents returns the missing-dependency leaderboard (filters forwarded).
func (s *SandboxService) PackageEvents(ctx context.Context, query url.Values) (json.RawMessage, error) {
	return s.client.PackageEvents(ctx, query)
}

// ResolvePackages starts a dry-run dependency resolution and audits the
// operator action once the control plane accepts the job. A rejected request is
// never audited (the ledger records what happened, not what was attempted).
func (s *SandboxService) ResolvePackages(ctx context.Context, adminName string, specs []string, python string) (json.RawMessage, error) {
	body, err := s.client.ResolvePackages(ctx, specs, python)
	if err != nil {
		return nil, err
	}
	jobID := sandboxJobID(body)
	if err := s.record(adminName, AuditSandboxPackageResolve, sandboxTargetPackageBuild, jobID,
		fmt.Sprintf("kind=resolve job_id=%s specs=%s", jobID, specsSummary(specs))); err != nil {
		return nil, err
	}
	return body, nil
}

// InstallPackages builds/activates a new package layer and audits the operator
// action (the new layer becomes live for every new lease).
func (s *SandboxService) InstallPackages(ctx context.Context, adminName string, specs []string, note string) (json.RawMessage, error) {
	body, err := s.client.InstallPackages(ctx, specs, note)
	if err != nil {
		return nil, err
	}
	jobID := sandboxJobID(body)
	if err := s.record(adminName, AuditSandboxPackageInstall, sandboxTargetPackageBuild, jobID,
		fmt.Sprintf("kind=install job_id=%s note=%s specs=%s", jobID, reasonOrNone(note), specsSummary(specs))); err != nil {
		return nil, err
	}
	return body, nil
}

// PackageJob returns one build job's status/stage/resolved tree/log.
func (s *SandboxService) PackageJob(ctx context.Context, id string) (json.RawMessage, error) {
	return s.client.PackageJob(ctx, id)
}

// PackageJobs returns the most recent build jobs.
func (s *SandboxService) PackageJobs(ctx context.Context, query url.Values) (json.RawMessage, error) {
	return s.client.PackageJobs(ctx, query)
}

// PackageSearch searches the PyPI project index for the console install dialog.
// q/limit are forwarded untouched: app-sandbox owns the validation window and
// its Chinese 400 {detail} is the single authority.
func (s *SandboxService) PackageSearch(ctx context.Context, query url.Values) (json.RawMessage, error) {
	return s.client.PackageSearch(ctx, query)
}

// PackageVersions lists the installable releases of one distribution.
func (s *SandboxService) PackageVersions(ctx context.Context, name string) (json.RawMessage, error) {
	return s.client.PackageVersions(ctx, name)
}

// RollbackPackages re-activates a historical build and audits the action.
func (s *SandboxService) RollbackPackages(ctx context.Context, adminName, buildID, reason string) (json.RawMessage, error) {
	body, err := s.client.RollbackPackages(ctx, buildID)
	if err != nil {
		return nil, err
	}
	if err := s.record(adminName, AuditSandboxPackageRollback, sandboxTargetPackageBuild, buildID,
		fmt.Sprintf("build_id=%s result=ok reason=%s", buildID, reasonOrNone(reason))); err != nil {
		return nil, err
	}
	return body, nil
}

// ── storage (存储管理) ───────────────────────────────────────────────

// StorageOverview returns workspace + artifact totals, per-tier quota and TTL.
func (s *SandboxService) StorageOverview(ctx context.Context) (json.RawMessage, error) {
	return s.client.StorageOverview(ctx)
}

// StorageWorkspaces returns per-uid workspace usage (filters forwarded).
func (s *SandboxService) StorageWorkspaces(ctx context.Context, query url.Values) (json.RawMessage, error) {
	return s.client.StorageWorkspaces(ctx, query)
}

// PurgeWorkspace empties one uid's persistent workspace and audits the action.
func (s *SandboxService) PurgeWorkspace(ctx context.Context, adminName string, uid int64, reason string) (json.RawMessage, error) {
	body, err := s.client.PurgeWorkspace(ctx, uid)
	if err != nil {
		return nil, err
	}
	if err := s.record(adminName, AuditSandboxWorkspacePurge, sandboxTargetWorkspace, strconv.FormatInt(uid, 10),
		fmt.Sprintf("uid=%d result=ok reason=%s", uid, reasonOrNone(reason))); err != nil {
		return nil, err
	}
	return body, nil
}

// StorageArtifacts returns artifact totals plus the matching detail rows.
func (s *SandboxService) StorageArtifacts(ctx context.Context, query url.Values) (json.RawMessage, error) {
	return s.client.StorageArtifacts(ctx, query)
}

// PurgeArtifacts conditionally deletes artifacts and audits the filters used
// (the deleted count is in the proxied response).
func (s *SandboxService) PurgeArtifacts(ctx context.Context, adminName string, uid *int64, before, reason string) (json.RawMessage, error) {
	body, err := s.client.PurgeArtifacts(ctx, sandbox.ArtifactPurge{UID: uid, Before: before})
	if err != nil {
		return nil, err
	}
	uidText := "all"
	if uid != nil {
		uidText = strconv.FormatInt(*uid, 10)
	}
	if err := s.record(adminName, AuditSandboxArtifactPurge, sandboxTargetArtifacts, uidText,
		fmt.Sprintf("uid=%s before=%s result=ok reason=%s", uidText, beforeOrAll(before), reasonOrNone(reason))); err != nil {
		return nil, err
	}
	return body, nil
}

// Quota returns one user's daily usage plus tier limits.
func (s *SandboxService) Quota(ctx context.Context, query url.Values) (json.RawMessage, error) {
	return s.client.Quota(ctx, query)
}

// AuditLog searches the control-plane audit trail.
func (s *SandboxService) AuditLog(ctx context.Context, query url.Values) (json.RawMessage, error) {
	return s.client.AuditLog(ctx, query)
}

// RuntimeConfig returns the read-only runtime summary.
func (s *SandboxService) RuntimeConfig(ctx context.Context) (json.RawMessage, error) {
	return s.client.RuntimeConfig(ctx)
}

// record appends the ledger row for a confirmed write. A missing recorder is a
// wiring bug, not a no-op: silently skipping would make the write untraceable.
func (s *SandboxService) record(adminName, action, targetType, targetID, detail string) error {
	if s.audit == nil {
		return errors.New("sandbox audit recorder is not configured")
	}
	if err := s.audit(adminName, action, targetType, targetID, detail); err != nil {
		return fmt.Errorf("audit %s: %w", action, err)
	}
	return nil
}

// sandboxJobID tolerantly extracts the build-job id from the upstream POST
// response ({"job_id"} per the snake_case contract; "jobId" accepted so a
// camelCase upstream revision does not blank the ledger target).
func sandboxJobID(body json.RawMessage) string {
	if len(body) == 0 {
		return ""
	}
	var envelope map[string]any
	if err := json.Unmarshal(body, &envelope); err != nil {
		return ""
	}
	for _, key := range []string{"job_id", "jobId"} {
		if value, ok := envelope[key].(string); ok && strings.TrimSpace(value) != "" {
			return strings.TrimSpace(value)
		}
	}
	return ""
}

// specsSummary renders the requested package specs for the ledger: one line,
// bounded so a long list cannot bloat the audit row.
func specsSummary(specs []string) string {
	return truncateRunes(strings.Join(specs, ","), 300)
}

// beforeOrAll renders an absent purge cutoff explicitly.
func beforeOrAll(before string) string {
	before = strings.TrimSpace(before)
	if before == "" {
		return "(no cutoff)"
	}
	return before
}

// reasonOrNone renders an absent console reason so the ledger detail stays
// parseable ("reason=" with nothing behind it reads like a truncation bug).
func reasonOrNone(reason string) string {
	reason = strings.TrimSpace(reason)
	if reason == "" {
		return "(no reason given)"
	}
	return truncateRunes(reason, 200)
}
