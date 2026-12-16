package service

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strconv"
	"strings"
	"time"

	"app-sandbox/internal/model"
	"app-sandbox/internal/repo"
	"app-sandbox/internal/runtime"

	"github.com/google/uuid"
)

// Admin ops terminal (运维终端): the operator picks a live lease and runs one
// shell command at a time inside its runtime sandbox. There is no PTY — the
// browser sends one command per request and renders the captured output.
//
// Contract (app-go/app-sandbox/README.md):
//   - only active leases with a persisted runtime sandbox id are connectable;
//   - command is trimmed to 1..8192 bytes, timeout defaults to 15s (1..30s);
//   - stdout/stderr are capped at 64 KiB each (Truncated reports a cut);
//   - every execution appends a best-effort sandbox_audit row (action
//     console.exec, actor=admin); an audit failure never fails the command.
const (
	consoleCommandMaxBytes       = 8192
	consoleCommandAuditMaxBytes  = 300
	consoleOutputMaxBytes        = 64 << 10
	consoleDefaultTimeoutSeconds = 15
	consoleMaxTimeoutSeconds     = 30
)

// consoleConnectableStates mirrors repo.ConsoleTargetStates as a set for the
// exec path (the target list is SQL/memory-filtered).
var consoleConnectableStates = map[string]bool{
	model.LeaseStateReady: true,
	model.LeaseStateIdle:  true,
	model.LeaseStateBusy:  true,
}

// ConsoleTargets lists the leases the ops terminal can connect to (active,
// non-empty runtime id, newest first). limit is clamped to 1..100 (default 50).
func (s *AdminService) ConsoleTargets(ctx context.Context, limit int) ([]ConsoleTarget, error) {
	rows, err := s.queries.ListConsoleTargets(ctx, repo.NormalizeConsoleTargetLimit(limit))
	if err != nil {
		return nil, err
	}
	targets := make([]ConsoleTarget, 0, len(rows))
	for _, row := range rows {
		targets = append(targets, ConsoleTarget{
			LeaseID:    row.ID,
			UID:        row.UID,
			ProjectID:  row.ProjectID,
			Purpose:    row.Purpose,
			State:      row.State,
			RuntimeID:  row.RuntimeID,
			CreatedAt:  row.CreatedAt,
			ExpiresAt:  row.ExpiresAt,
			LastUsedAt: row.LastUsedAt,
		})
	}
	return targets, nil
}

// ConsoleExec runs one shell command (language "bash") inside the lease's
// runtime sandbox. A timed-out command is a successful result with TimedOut set;
// a runtime failure maps to ErrRuntimeUnavailable (502) after best-effort audit.
func (s *AdminService) ConsoleExec(ctx context.Context, leaseID, command, cwd string, timeoutSeconds int) (*ConsoleExecResult, error) {
	leaseID = strings.TrimSpace(leaseID)
	if leaseID == "" {
		return nil, errValidation("lease_id 不能为空")
	}
	command = strings.TrimSpace(command)
	if command == "" {
		return nil, errValidation("command 不能为空")
	}
	if len(command) > consoleCommandMaxBytes {
		return nil, errValidation("command 不能超过 8192 字节")
	}
	cwd = strings.TrimSpace(cwd)
	if cwd == "" {
		cwd = "/workspace"
	}
	if !strings.HasPrefix(cwd, "/") || len(cwd) > 512 || strings.ContainsAny(cwd, "\r\n\x00") {
		return nil, errValidation("cwd 必须是以 / 开头的绝对路径（≤512 字符）")
	}
	if timeoutSeconds == 0 {
		timeoutSeconds = consoleDefaultTimeoutSeconds
	}
	if timeoutSeconds < 1 || timeoutSeconds > consoleMaxTimeoutSeconds {
		return nil, errValidation("timeout_seconds 必须是 1..30 的整数")
	}
	// Nil-safe: a deployment without a wired runtime answers 502 instead of
	// panicking (AdminService is constructed by every test harness).
	if s.rt == nil {
		return nil, ErrRuntimeUnavailable
	}
	if s.leases == nil {
		return nil, ErrRuntimeUnavailable
	}
	lease, err := s.leases.GetLease(ctx, leaseID)
	if err != nil {
		if errors.Is(err, repo.ErrNotFound) {
			return nil, ErrNotFound
		}
		return nil, err
	}
	if !consoleConnectableStates[lease.State] {
		return nil, ErrConflict
	}
	runtimeID := strings.TrimSpace(lease.RuntimeID)
	if runtimeID == "" {
		return nil, ErrConflict
	}

	timeout := time.Duration(timeoutSeconds) * time.Second
	started := s.now()
	// Run through a small shell preamble: common shell aliases (ll/la/l), cd to
	// the terminal's virtual cwd, and a PWD marker so cwd persists between
	// one-shot execs. The final exit preserves the command's status.
	result, execErr := s.rt.Exec(ctx, runtime.ExecRequest{
		SandboxID: runtimeID,
		Language:  "bash",
		Code:      consoleCommandScript(cwd, command),
		Timeout:   timeout,
	})
	elapsed := s.now().Sub(started)
	timedOut := errors.Is(execErr, runtime.ErrTimeout) ||
		errors.Is(execErr, context.DeadlineExceeded) ||
		(result != nil && result.TimedOut)
	// execd currently ends the SSE stream without execution_complete for
	// non-zero exits (e.g. command-not-found). The captured stdout/stderr is
	// still valid, so render it as a normal result with an unknown-exit marker
	// instead of failing the whole console request with 502.
	incomplete := execErr != nil && !timedOut && result != nil

	out := &ConsoleExecResult{
		LeaseID:    lease.ID,
		RuntimeID:  runtimeID,
		Command:    command,
		Cwd:        cwd,
		ExitCode:   -1, // unknown when the runtime returned no result
		Incomplete: incomplete,
		TimedOut:   timedOut,
		DurationMS: elapsed.Milliseconds(),
	}
	if result != nil {
		stdout, nextCwd := splitConsoleCwd(result.Stdout, cwd)
		out.Cwd = nextCwd
		if !incomplete {
			out.ExitCode = result.ExitCode
		}
		stderr := result.Stderr
		if incomplete && result.ExitCode > 0 {
			// execd reports the exit code through its error event (the adapter
			// also appends that bare number to stderr). Use it and remove the
			// duplicated line so the terminal shows "exit 127" cleanly.
			out.ExitCode = result.ExitCode
			stderr = stripTrailingExitCode(stderr, result.ExitCode)
		}
		var stdoutCut, stderrCut bool
		out.Stdout, stdoutCut = capConsoleOutput(stdout)
		out.Stderr, stderrCut = capConsoleOutput(stderr)
		// The adapter may already have bounded its capture while reporting the
		// true stream size; either way the browser sees a cut stream.
		out.Truncated = stdoutCut || stderrCut ||
			result.StdoutBytes > int64(len(result.Stdout)) ||
			result.StderrBytes > int64(len(result.Stderr))
	}

	outcome := "success"
	switch {
	case timedOut:
		outcome = "timeout"
	case incomplete:
		outcome = "incomplete"
	case execErr != nil:
		outcome = "failed"
	}
	s.auditConsoleExec(ctx, lease, out, outcome)

	if execErr != nil && !timedOut && !incomplete {
		slog.Error("[CONSOLE] runtime exec failed", "lease", lease.ID, "runtime", runtimeID, "err", execErr)
		return nil, ErrRuntimeUnavailable
	}
	return out, nil
}

// consoleCwdMarker is emitted after the user command so the console can keep a
// persistent cwd between one-shot execs.
const consoleCwdMarker = "__MB_CONSOLE_CWD__"

// consoleCommandScript builds the bash script executed inside the sandbox.
func consoleCommandScript(cwd, command string) string {
	return strings.Join([]string{
		"builtin shopt -s expand_aliases 2>/dev/null || true",
		"alias ll='ls -laF' 2>/dev/null || true",
		"alias la='ls -A' 2>/dev/null || true",
		"alias l='ls -CF' 2>/dev/null || true",
		"cd " + shellQuotePath(cwd) + " 2>/dev/null || cd /workspace",
		command,
		"__mb_console_status=$?",
		"printf '\n" + consoleCwdMarker + "%s\n' \"$PWD\"",
		"exit $__mb_console_status",
	}, "\n")
}

// splitConsoleCwd removes the trailing cwd marker from stdout and returns the
// resulting directory (falling back when a command exited before the marker).
func splitConsoleCwd(stdout, fallback string) (string, string) {
	idx := strings.LastIndex(stdout, consoleCwdMarker)
	if idx < 0 {
		return stdout, fallback
	}
	rest := stdout[idx+len(consoleCwdMarker):]
	if nl := strings.IndexByte(rest, '\n'); nl >= 0 {
		rest = rest[:nl]
	}
	cwd := strings.TrimSpace(rest)
	if !strings.HasPrefix(cwd, "/") {
		cwd = fallback
	}
	return strings.TrimRight(stdout[:idx], "\n"), cwd
}

// capConsoleOutput cuts one captured stream to consoleOutputMaxBytes on a UTF-8
// boundary and reports whether it was cut.
func capConsoleOutput(text string) (string, bool) {
	if len(text) <= consoleOutputMaxBytes {
		return text, false
	}
	return truncateText(text, consoleOutputMaxBytes), true
}

// auditConsoleExec appends the console.exec audit row (best effort: the command
// already ran, so an audit write failure only logs).
func (s *AdminService) auditConsoleExec(ctx context.Context, lease *model.SandboxLease, result *ConsoleExecResult, outcome string) {
	if s.audit == nil {
		return
	}
	exitCode := result.ExitCode
	image := ""
	if s.cfg != nil {
		image = s.cfg.Runtime.Image
	}
	detail := fmt.Sprintf("runtime=%s exit=%d cmd=%s",
		result.RuntimeID, exitCode, truncateText(result.Command, consoleCommandAuditMaxBytes))
	row := &model.SandboxAudit{
		ID:         uuid.NewString(),
		UID:        lease.UID,
		Action:     model.AuditConsoleExec,
		LeaseID:    lease.ID,
		ProjectID:  lease.ProjectID,
		Image:      image,
		Outcome:    outcome,
		DurationMS: result.DurationMS,
		ExitCode:   &exitCode,
		Detail:     truncateText(detail, 512),
		Actor:      "admin",
		CreatedAt:  s.now(),
	}
	bg, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	if err := s.audit.InsertAudit(bg, row); err != nil {
		slog.Warn("[CONSOLE] audit insert failed", "lease", lease.ID, "err", err)
	}
}

// stripTrailingExitCode removes the bare exit-code line execd appends to stderr
// on its error event (e.g. "bash: x: command not found\n127\n").
func stripTrailingExitCode(stderr string, exitCode int) string {
	trimmed := strings.TrimRight(stderr, "\n")
	if trimmed == "" {
		return stderr
	}
	lines := strings.Split(trimmed, "\n")
	last := strings.TrimSpace(lines[len(lines)-1])
	if last != strconv.Itoa(exitCode) {
		return stderr
	}
	return strings.Join(lines[:len(lines)-1], "\n")
}
