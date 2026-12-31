package service

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"time"

	"app-sandbox/internal/model"
	"app-sandbox/internal/repo"
	"app-sandbox/internal/runtime"

	"github.com/google/uuid"
)

// run is the worker: it upgrades the lease, executes the code, collects
// artifacts and persists the terminal state (even when the caller canceled).
func (s *ExecutionService) run(exec *model.SandboxExecution, req CreateRequest, timeout time.Duration, release func()) {
	defer s.wg.Done()
	defer release()
	defer s.active.Add(-1)
	defer s.unregisterInflight(exec.ID)
	// A panic in the worker must not take down the whole control plane: fail the
	// execution, publish a terminal event and let the sweeper/lease bookkeeping
	// catch up. (Runtime/adapter bugs are otherwise process-fatal.)
	defer func() {
		if recovered := recover(); recovered != nil {
			slog.Error("[EXEC] worker panic", "execution", exec.ID, "panic", recovered)
			dbCtx, cancel := context.WithTimeout(context.WithoutCancel(s.baseCtx), 5*time.Second)
			defer cancel()
			if _, err := s.executions.Finish(dbCtx, exec.ID, repo.Finish{
				Status:     model.ExecStatusFailed,
				ErrorCode:  "internal_error",
				FinishedAt: s.now(),
			}); err != nil {
				slog.Error("[EXEC] persist panic state failed", "execution", exec.ID, "err", err)
			}
			// The worker died mid-flight: reclaim its lease so the sandbox does not
			// stay "busy" until the TTL sweeper notices.
			if exec.LeaseID != "" {
				releaseCtx, releaseCancel := context.WithTimeout(context.WithoutCancel(s.baseCtx), 5*time.Second)
				if _, err := s.leases.Release(releaseCtx, exec.LeaseID, "worker_panic", req.RequestID); err != nil {
					slog.Warn("[EXEC] lease release after panic failed", "lease", exec.LeaseID, "err", err)
				}
				releaseCancel()
			}
			if s.metrics != nil {
				s.metrics.Inc("sandbox_executions_total", map[string]string{"status": model.ExecStatusFailed})
			}
			s.publishDone(exec.ID, model.ExecStatusFailed, "internal_error")
		}
	}()

	runCtx, cancel := context.WithCancel(s.baseCtx)
	defer cancel()
	s.registerInflight(exec.ID, cancel)

	started := s.now()
	deadline := started.Add(timeout)
	ok, err := s.executions.MarkRunning(runCtx, exec.ID, started, deadline)
	if err != nil {
		slog.Error("[EXEC] mark running failed", "execution", exec.ID, "err", err)
		return
	}
	if !ok {
		// Canceled or swept between create and start; the terminal row exists.
		return
	}
	exec.Status = model.ExecStatusRunning
	exec.StartedAt = &started
	exec.DeadlineAt = &deadline
	s.auditExec(exec, req, "agent", model.AuditExecutionStart, "running", "", 0, nil)
	s.publishStatus(exec)

	lease, leaseErr := s.leases.Acquire(runCtx, LeaseRequest{
		UID:       exec.UID,
		ProjectID: exec.ProjectID,
		Purpose:   exec.Purpose,
		RequestID: req.RequestID,
	})
	if leaseErr != nil {
		code := "lease_error"
		var quotaErr *QuotaExceededError
		if errors.As(leaseErr, &quotaErr) {
			code = "concurrency_limit"
		}
		s.finishFailure(exec, req, started, code, leaseErr.Error())
		return
	}
	exec.LeaseID = lease.ID
	if err := s.executions.SetLease(runCtx, exec.ID, lease.ID); err != nil {
		slog.Warn("[EXEC] persist lease id failed", "execution", exec.ID, "err", err)
	}
	claimed, claimErr := s.leases.MarkBusy(runCtx, lease.ID)
	if claimErr != nil || !claimed {
		s.finishFailure(exec, req, started, "lease_busy", "lease could not be claimed for execution")
		_, _ = s.leases.Release(context.WithoutCancel(runCtx), lease.ID, "claim_failed", req.RequestID)
		return
	}

	// Dependency telemetry: scan the submitted code before the run and the
	// stderr + shim log after it. Best effort by contract (never fails a run).
	outputRoot, outputGlobs := s.outputScope(req)
	var before map[string]string
	if s.artifactStore != nil {
		var snapshotErr error
		before, snapshotErr = s.artifactStore.Snapshot(runCtx, lease.RuntimeID, outputGlobs)
		if snapshotErr != nil {
			slog.Warn("[EXEC] artifact snapshot failed; skipping collection", "execution", exec.ID, "err", snapshotErr)
		}
	}
	s.pipGuard.BeforeExecution(runCtx, exec, req.Language, req.Code)
	result, execErr := s.execute(runCtx, lease, req, timeout, outputRoot)
	finished := s.now()
	s.pipGuard.AfterExecution(runCtx, exec, lease.RuntimeID, result)

	status := model.ExecStatusSucceeded
	errorCode := ""
	detail := ""
	var exitCode *int
	var stdout, stderr string
	// Preserve partial output captured before a timeout/cancel/error.
	if result != nil {
		stdout, stderr = result.Stdout, result.Stderr
	}
	switch {
	case execErr != nil:
		timedOut := errors.Is(execErr, context.DeadlineExceeded) ||
			errors.Is(execErr, runtime.ErrTimeout) ||
			(result != nil && result.TimedOut)
		switch {
		case timedOut:
			status, errorCode = model.ExecStatusTimeout, "execution_timeout"
		case errors.Is(execErr, context.Canceled):
			status, errorCode = model.ExecStatusCanceled, "canceled"
		case errors.Is(execErr, runtime.ErrNotFound):
			status, errorCode = model.ExecStatusFailed, "runtime_missing"
		default:
			status, errorCode = model.ExecStatusFailed, "exec_error"
			detail = execErr.Error()
			slog.Error("[EXEC] runtime error", "execution", exec.ID, "language", req.Language, "err", execErr)
		}
	case result != nil:
		exitCode = &result.ExitCode
		if result.TimedOut {
			status, errorCode = model.ExecStatusTimeout, "execution_timeout"
		} else if result.ExitCode != 0 {
			status, errorCode = model.ExecStatusFailed, "nonzero_exit"
		}
	default:
		status, errorCode = model.ExecStatusFailed, "no_result"
	}

	dbCtx, dbCancel := context.WithTimeout(context.WithoutCancel(s.baseCtx), 10*time.Second)
	defer dbCancel()

	// Artifacts: only when the runtime actually produced a result.
	artifactRows, _ := s.collectArtifacts(runCtx, dbCtx, exec, lease, req, result, outputGlobs, before)

	// Workspace usage: measure the persistent volume after the execution. This is
	// the standing per-uid quota input (and the admin storage usage view).
	if s.workspace != nil && lease.RuntimeID != "" && errorCode != "runtime_missing" && result != nil {
		measureCtx, measureCancel := context.WithTimeout(context.WithoutCancel(s.baseCtx), 30*time.Second)
		s.workspace.AfterExecution(measureCtx, exec.UID, lease.RuntimeID)
		measureCancel()
	}

	preview := s.cfg.Execution.PreviewBytes
	if preview <= 0 {
		preview = 4096
	}
	stdoutBytes, stderrBytes := int64(len(stdout)), int64(len(stderr))
	if result != nil {
		if result.StdoutBytes > 0 {
			stdoutBytes = result.StdoutBytes
		}
		if result.StderrBytes > 0 {
			stderrBytes = result.StderrBytes
		}
	}
	fin := repo.Finish{
		Status:         status,
		ExitCode:       exitCode,
		StdoutBytes:    stdoutBytes,
		StderrBytes:    stderrBytes,
		StdoutPreview:  truncateText(stdout, preview),
		StderrPreview:  truncateText(stderr, preview),
		StdoutFull:     stdout,
		StderrFull:     stderr,
		ArtifactPrefix: exec.ArtifactPrefix,
		ErrorCode:      errorCode,
		FinishedAt:     finished,
	}
	accepted, finishErr := s.executions.Finish(dbCtx, exec.ID, fin)
	if finishErr != nil {
		slog.Error("[EXEC] persist terminal state failed", "execution", exec.ID, "err", finishErr)
	}
	// A user cancel / timeout sweeper may have moved the row to terminal first;
	// still persist captured output so the paged output API can serve it.
	if !accepted && result != nil {
		if err := s.executions.UpdateOutput(dbCtx, exec.ID, fin); err != nil {
			slog.Warn("[EXEC] persist output after terminal race failed", "execution", exec.ID, "err", err)
		}
	}

	// Lease bookkeeping: a vanished runtime resource must be reclaimed, a healthy
	// one goes back to idle with a renewed TTL for the next execution.
	if errorCode == "runtime_missing" {
		_, _ = s.leases.Release(dbCtx, lease.ID, "runtime_missing", req.RequestID)
	} else {
		if err := s.leases.Renew(dbCtx, lease.ID, lease.RuntimeID); err != nil {
			slog.Warn("[EXEC] lease renew failed", "lease", lease.ID, "err", err)
		}
	}

	if result != nil {
		elapsed := finished.Sub(started)
		cpuMillis := int64(elapsed.Milliseconds()) * s.cfg.CPUMilli() / 1000
		s.incrementUsage(dbCtx, exec.UID, finished, repo.UsageDelta{CPUMillis: cpuMillis})
	}
	if accepted {
		exec.Status = status
		exec.ExitCode = exitCode
		exec.ErrorCode = errorCode
		exec.StartedAt = &started
		exec.FinishedAt = &finished
		exec.StdoutBytes = fin.StdoutBytes
		exec.StderrBytes = fin.StderrBytes
		exec.StdoutPreview = fin.StdoutPreview
		exec.StderrPreview = fin.StderrPreview
		exec.LeaseID = lease.ID
		s.metrics.Inc("sandbox_executions_total", map[string]string{"status": status})
	}
	elapsedMS := finished.Sub(started).Milliseconds()
	s.auditExec(exec, req, "agent", model.AuditExecutionFinish, status, detail, elapsedMS, exitCode)
	s.publishStatus(exec)
	s.publishStream(exec.ID, stdout, stderr, preview)
	s.publishArtifacts(exec.ID, artifactRows)
	s.publishDone(exec.ID, status, errorCode)
}

func (s *ExecutionService) execute(ctx context.Context, lease *model.SandboxLease, req CreateRequest, timeout time.Duration, outputRoot string) (*runtime.ExecResult, error) {
	execCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	return s.rt.Exec(execCtx, runtime.ExecRequest{
		SandboxID:  lease.RuntimeID,
		Language:   req.Language,
		Code:       req.Code,
		Files:      req.Files,
		Timeout:    timeout,
		OutputRoot: outputRoot,
	})
}

// collectArtifacts lists declared outputs, enforces size/quota limits, persists
// the metadata rows and returns them. Best effort: artifact problems never turn a
// successful execution into a failure.
func (s *ExecutionService) collectArtifacts(collectCtx, dbCtx context.Context, exec *model.SandboxExecution, lease *model.SandboxLease, req CreateRequest, result *runtime.ExecResult, globs []string, before map[string]string) ([]model.SandboxArtifact, int64) {
	if s.artifactStore == nil || result == nil || before == nil {
		return nil, 0
	}
	candidates, err := s.artifactStore.Collect(collectCtx, lease.RuntimeID, globs, exec.ArtifactPrefix, before)
	if err != nil {
		slog.Warn("[EXEC] artifact collect failed", "execution", exec.ID, "err", err)
		return nil, 0
	}
	var total int64
	kept := make([]ArtifactCandidate, 0, len(candidates))
	skipped := make([]ArtifactCandidate, 0)
	for _, cand := range candidates {
		if lim := s.cfg.Artifacts.MaxFileBytes; lim > 0 && cand.SizeBytes > lim {
			skipped = append(skipped, cand)
			continue
		}
		if lim := s.cfg.Artifacts.MaxTotalBytes; lim > 0 && total+cand.SizeBytes > lim {
			skipped = append(skipped, cand)
			continue
		}
		total += cand.SizeBytes
		kept = append(kept, cand)
	}
	if len(kept) == 0 {
		s.discardArtifacts(exec, skipped)
		return nil, 0
	}
	// Daily artifact quota (legacy path) — kept for the existing daily ledger.
	if err := s.quota.CheckArtifact(dbCtx, exec.UID, total); err != nil {
		if s.metrics != nil {
			s.metrics.Inc("sandbox_quota_denied_total", map[string]string{"kind": quotaKindOf(err)})
		}
		s.auditExec(exec, req, "agent", model.AuditArtifactDeny, "quota_exceeded", err.Error(), 0, nil)
		s.discardArtifacts(exec, kept)
		return nil, 0
	}
	// Standing per-uid artifact quota: LRU-prune unpinned rows first; when that
	// is not enough keep only the artifacts that fit. The execution itself always
	// succeeds — skipping storage is logged and audited, never surfaced as a
	// failure.
	allowance := int64(-1)
	now := s.now()
	if s.lifecycle != nil {
		remaining, pruned, qerr := s.lifecycle.CheckAndPrune(dbCtx, exec.UID, total)
		if qerr != nil {
			slog.Warn("[EXEC] artifact quota check failed, storing", "execution", exec.ID, "err", qerr)
		} else {
			allowance = remaining
			if pruned > 0 {
				slog.Info("[EXEC] pruned artifacts to make room", "uid", exec.UID, "pruned", pruned)
			}
		}
	}
	storable := make([]ArtifactCandidate, 0, len(kept))
	var stored int64
	for _, cand := range kept {
		if allowance >= 0 && stored+cand.SizeBytes > allowance {
			skipped = append(skipped, cand)
			continue
		}
		stored += cand.SizeBytes
		storable = append(storable, cand)
	}
	if len(storable) < len(kept) {
		slog.Warn("[EXEC] artifact storage quota skipped files",
			"execution", exec.ID, "uid", exec.UID, "kept", len(storable), "skipped", len(kept)-len(storable), "allowance", allowance)
		s.auditExec(exec, req, "agent", model.AuditArtifactDeny, "storage_quota_skipped",
			fmt.Sprintf("stored=%d skipped=%d allowance=%d", len(storable), len(kept)-len(storable), allowance), 0, nil)
	}
	// Objects uploaded during collection but not stored must not become orphans.
	s.discardArtifacts(exec, skipped)
	kept = storable
	total = stored
	if len(kept) == 0 {
		return nil, 0
	}
	rows := make([]model.SandboxArtifact, 0, len(kept))
	for _, cand := range kept {
		row := model.SandboxArtifact{
			ID:          uuid.NewString(),
			ExecutionID: exec.ID,
			UID:         exec.UID,
			Name:        cand.Name,
			ObjectKey:   s.artifactObjectKey(exec, cand),
			SizeBytes:   cand.SizeBytes,
			SHA256:      cand.SHA256,
			ContentType: cand.ContentType,
			CreatedAt:   now,
		}
		if s.lifecycle != nil {
			row.ExpiresAt = s.lifecycle.ExpiresAt(dbCtx, exec.UID)
		}
		rows = append(rows, row)
	}
	if err := s.artifacts.CreateArtifacts(dbCtx, rows); err != nil {
		slog.Error("[EXEC] persist artifacts failed", "execution", exec.ID, "err", err)
		return nil, 0
	}
	s.incrementUsage(dbCtx, exec.UID, now, repo.UsageDelta{ArtifactBytes: total})
	s.auditExec(exec, req, "agent", model.AuditArtifactUpload, "uploaded", "", 0, nil)
	return rows, total
}

// artifactObjectKey is the contract key layout
// sandbox/{uid}/{yyyy}/{mm}/{executionId}/{sha16}-{name}.
func (s *ExecutionService) artifactObjectKey(exec *model.SandboxExecution, cand ArtifactCandidate) string {
	if cand.ObjectKey != "" {
		return cand.ObjectKey
	}
	return artifactObjectKey(exec.ArtifactPrefix, cand.SHA256, cand.Name)
}

// discardArtifacts deletes objects that were uploaded during collection but not
// persisted as rows (over-cap / over-quota files). Best effort.
func (s *ExecutionService) discardArtifacts(exec *model.SandboxExecution, candidates []ArtifactCandidate) {
	if s.artifactStore == nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(s.baseCtx), 10*time.Second)
	defer cancel()
	for _, cand := range candidates {
		key := cand.ObjectKey
		if key == "" {
			key = s.artifactObjectKey(exec, cand)
		}
		if err := s.artifactStore.Delete(ctx, key); err != nil {
			slog.Warn("[EXEC] discard unwritten artifact failed", "key", key, "err", err)
		}
	}
}
