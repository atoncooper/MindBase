package tests

// Admin ops terminal (运维终端) tests: target filtering/limit, command execution
// through the fake runtime with 64 KiB output caps, timeout mapping, validation,
// unknown/inactive leases, the console.exec audit row and admin-token auth.

import (
	"app-sandbox/tests/testutil/fakeruntime"
	"app-sandbox/tests/testutil/memoryrepo"
	"context"
	"errors"
	"net/http"
	"strings"
	"testing"
	"time"

	"app-sandbox/internal/model"

	"app-sandbox/internal/runtime"
)

// seedConsoleLease inserts one lease with the given state and runtime sandbox
// id (the admin queries read the memory repo directly).
func seedConsoleLease(t *testing.T, store *memoryrepo.Memory, id, state, runtimeID string, createdAt time.Time) {
	t.Helper()
	lease := model.SandboxLease{
		ID:         id,
		UID:        501,
		ProjectID:  "proj-console",
		Purpose:    "agent",
		Runtime:    "fake",
		RuntimeID:  runtimeID,
		SpecHash:   "spec",
		State:      state,
		ExpiresAt:  time.Now().Add(time.Hour),
		LastUsedAt: createdAt,
		CreatedAt:  createdAt,
	}
	if err := store.CreateLease(context.Background(), &lease); err != nil {
		t.Fatalf("seed lease %s: %v", id, err)
	}
}

// seedConsoleSandbox creates one fake runtime sandbox and returns its id.
func seedConsoleSandbox(t *testing.T, h *harness) string {
	t.Helper()
	sb, err := h.rt.Create(context.Background(), runtime.CreateSpec{})
	if err != nil {
		t.Fatalf("create fake sandbox: %v", err)
	}
	return sb.ID
}

func consoleTargets(t *testing.T, h *harness, query string) ([]any, map[string]any) {
	t.Helper()
	rec := h.do(t, http.MethodGet, "/internal/admin/console/targets"+query, nil, adminHeaders())
	body := decode(t, rec)
	items, _ := body["items"].([]any)
	return items, body
}

// ── targets ───────────────────────────────────────────────────────────

func TestAdminConsoleTargetsFilteringAndLimit(t *testing.T) {
	h := newAdminHarness(t, fakeruntime.FakeOptions{Stdout: "ok"}, nil)
	now := time.Now()
	// Only ready/idle/busy rows with a runtime id are connectable.
	seedConsoleLease(t, h.store, "lease-ready-new", model.LeaseStateReady, "sbx-ready", now)
	seedConsoleLease(t, h.store, "lease-busy", model.LeaseStateBusy, "sbx-busy", now.Add(-time.Second))
	seedConsoleLease(t, h.store, "lease-idle", model.LeaseStateIdle, "sbx-idle", now.Add(-2*time.Second))
	seedConsoleLease(t, h.store, "lease-creating", model.LeaseStateCreating, "sbx-creating", now.Add(-3*time.Second))
	seedConsoleLease(t, h.store, "lease-no-runtime", model.LeaseStateReady, "", now.Add(-4*time.Second))
	seedConsoleLease(t, h.store, "lease-terminated", model.LeaseStateTerminated, "sbx-term", now.Add(-5*time.Second))

	items, body := consoleTargets(t, h, "")
	if len(items) != 3 {
		t.Fatalf("connectable targets = %d, want 3 (body=%v)", len(items), body)
	}
	// Newest first.
	wantOrder := []string{"lease-ready-new", "lease-busy", "lease-idle"}
	for i, want := range wantOrder {
		row, _ := items[i].(map[string]any)
		if row["lease_id"] != want {
			t.Fatalf("target[%d] lease_id = %v, want %s", i, row["lease_id"], want)
		}
		// snake_case contract used by app-admin / frontend-admin.
		for _, key := range []string{"lease_id", "uid", "project_id", "purpose", "state", "runtime_id", "created_at", "expires_at", "last_used_at"} {
			if _, ok := row[key]; !ok {
				t.Fatalf("target row missing key %q: %v", key, row)
			}
		}
		if row["runtime_id"] == "" {
			t.Fatalf("target row must carry a runtime_id: %v", row)
		}
	}

	// limit is honored (newest first) and clamped by validation at the edges.
	items, _ = consoleTargets(t, h, "?limit=2")
	if len(items) != 2 {
		t.Fatalf("limit=2 targets = %d, want 2", len(items))
	}
	if rec := h.do(t, http.MethodGet, "/internal/admin/console/targets?limit=101", nil, adminHeaders()); rec.Code != http.StatusBadRequest {
		t.Fatalf("limit=101 = %d, want 400 (body=%s)", rec.Code, rec.Body.String())
	}
	if rec := h.do(t, http.MethodGet, "/internal/admin/console/targets?limit=abc", nil, adminHeaders()); rec.Code != http.StatusBadRequest {
		t.Fatalf("limit=abc = %d, want 400 (body=%s)", rec.Code, rec.Body.String())
	}
}

// ── exec ──────────────────────────────────────────────────────────────

func TestAdminConsoleExecRunsCommandAndCapsOutput(t *testing.T) {
	h := newAdminHarness(t, fakeruntime.FakeOptions{Stdout: "ok"}, nil)
	sandboxID := seedConsoleSandbox(t, h)
	seedConsoleLease(t, h.store, "lease-exec", model.LeaseStateReady, sandboxID, time.Now())

	var got []runtime.ExecRequest
	h.rt.Configure(fakeruntime.FakeOptions{ExecFn: func(_ context.Context, req runtime.ExecRequest) (*runtime.ExecResult, error) {
		got = append(got, req)
		return &runtime.ExecResult{
			ExitCode:    0,
			Stdout:      strings.Repeat("a", 70<<10),
			Stderr:      "warn: something\n",
			StdoutBytes: int64(80 << 10),
			StderrBytes: int64(len("warn: something\n")),
		}, nil
	}})

	rec := h.do(t, http.MethodPost, "/internal/admin/console/exec", map[string]any{
		"lease_id":        "lease-exec",
		"command":         "  echo hi  ",
		"timeout_seconds": 5,
	}, adminHeaders())
	if rec.Code != http.StatusOK {
		t.Fatalf("console exec = %d body=%s", rec.Code, rec.Body.String())
	}
	body := decode(t, rec)
	if body["lease_id"] != "lease-exec" || body["runtime_id"] != sandboxID {
		t.Fatalf("exec metadata = %v", body)
	}
	if body["command"] != "echo hi" {
		t.Fatalf("command must be trimmed, got %v", body["command"])
	}
	stdout, _ := body["stdout"].(string)
	if len(stdout) != 64<<10 {
		t.Fatalf("stdout cap = %d bytes, want 65536", len(stdout))
	}
	if body["truncated"] != true {
		t.Fatalf("truncated = %v, want true", body["truncated"])
	}
	if body["exit_code"].(float64) != 0 || body["stderr"] != "warn: something\n" {
		t.Fatalf("exit/stderr = %v / %v", body["exit_code"], body["stderr"])
	}

	if len(got) != 1 {
		t.Fatalf("runtime exec calls = %d, want 1", len(got))
	}
	if got[0].SandboxID != sandboxID || got[0].Language != "bash" {
		t.Fatalf("runtime request = %+v", got[0])
	}
	if !strings.Contains(got[0].Code, "echo hi") || !strings.Contains(got[0].Code, "alias ll=") ||
		!strings.Contains(got[0].Code, "__MB_CONSOLE_CWD__") {
		t.Fatalf("runtime wrapper = %q", got[0].Code)
	}
	if got[0].Timeout != 5*time.Second {
		t.Fatalf("runtime timeout = %v, want 5s", got[0].Timeout)
	}

	// The console.exec audit row is the terminal's trail (actor=admin).
	audits, err := h.store.ListAuditByUID(context.Background(), 501, 50)
	if err != nil {
		t.Fatalf("list audits: %v", err)
	}
	var found *model.SandboxAudit
	for i := range audits {
		if audits[i].Action == model.AuditConsoleExec {
			found = &audits[i]
		}
	}
	if found == nil {
		t.Fatalf("console.exec audit row missing: %+v", audits)
	}
	if found.LeaseID != "lease-exec" || found.Actor != "admin" || found.ExitCode == nil || *found.ExitCode != 0 {
		t.Fatalf("audit row = %+v", found)
	}
	if !strings.HasPrefix(found.Detail, "runtime="+sandboxID+" exit=0 cmd=echo hi") {
		t.Fatalf("audit detail = %q", found.Detail)
	}
}

func TestAdminConsoleExecTimeoutAndDefaultTimeout(t *testing.T) {
	h := newAdminHarness(t, fakeruntime.FakeOptions{Stdout: "ok"}, nil)
	sandboxID := seedConsoleSandbox(t, h)
	seedConsoleLease(t, h.store, "lease-timeout", model.LeaseStateIdle, sandboxID, time.Now())

	var gotTimeout time.Duration
	h.rt.Configure(fakeruntime.FakeOptions{ExecFn: func(_ context.Context, req runtime.ExecRequest) (*runtime.ExecResult, error) {
		gotTimeout = req.Timeout
		return nil, runtime.ErrTimeout
	}})

	rec := h.do(t, http.MethodPost, "/internal/admin/console/exec", map[string]any{
		"lease_id": "lease-timeout",
		"command":  "sleep 60",
	}, adminHeaders())
	if rec.Code != http.StatusOK {
		t.Fatalf("timeout exec = %d body=%s", rec.Code, rec.Body.String())
	}
	body := decode(t, rec)
	if body["timed_out"] != true {
		t.Fatalf("timed_out = %v, want true", body["timed_out"])
	}
	if body["exit_code"].(float64) != -1 {
		t.Fatalf("timeout exit_code = %v, want -1", body["exit_code"])
	}
	if body["stdout"] != "" {
		t.Fatalf("timeout stdout = %q, want empty", body["stdout"])
	}
	// Omitted timeout_seconds defaults to 15s.
	if gotTimeout != 15*time.Second {
		t.Fatalf("default runtime timeout = %v, want 15s", gotTimeout)
	}
}

func TestAdminConsoleExecValidation(t *testing.T) {
	h := newAdminHarness(t, fakeruntime.FakeOptions{Stdout: "ok"}, nil)
	sandboxID := seedConsoleSandbox(t, h)
	seedConsoleLease(t, h.store, "lease-validation", model.LeaseStateReady, sandboxID, time.Now())

	cases := []struct {
		name string
		body map[string]any
		want string
	}{
		{"empty command", map[string]any{"lease_id": "lease-validation", "command": "   "}, "command"},
		{"oversized command", map[string]any{"lease_id": "lease-validation", "command": strings.Repeat("x", 8193)}, "8192"},
		{"timeout too large", map[string]any{"lease_id": "lease-validation", "command": "ls", "timeout_seconds": 31}, "timeout"},
		{"negative timeout", map[string]any{"lease_id": "lease-validation", "command": "ls", "timeout_seconds": -1}, "timeout"},
		{"missing lease", map[string]any{"command": "ls"}, "lease_id"},
	}
	for _, tc := range cases {
		rec := h.do(t, http.MethodPost, "/internal/admin/console/exec", tc.body, adminHeaders())
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("%s = %d, want 400 (body=%s)", tc.name, rec.Code, rec.Body.String())
		}
		if !strings.Contains(rec.Body.String(), tc.want) {
			t.Fatalf("%s detail = %s, want substring %q", tc.name, rec.Body.String(), tc.want)
		}
	}

	// Malformed JSON is a 400 too.
	rec := h.do(t, http.MethodPost, "/internal/admin/console/exec", "not-json", adminHeaders())
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("malformed body = %d, want 400", rec.Code)
	}
}

func TestAdminConsoleExecUnknownOrInactiveLease(t *testing.T) {
	h := newAdminHarness(t, fakeruntime.FakeOptions{Stdout: "ok"}, nil)
	sandboxID := seedConsoleSandbox(t, h)
	seedConsoleLease(t, h.store, "lease-terminated", model.LeaseStateTerminated, sandboxID, time.Now())
	seedConsoleLease(t, h.store, "lease-no-runtime", model.LeaseStateReady, "", time.Now())

	var calls []runtime.ExecRequest
	h.rt.Configure(fakeruntime.FakeOptions{ExecFn: func(_ context.Context, req runtime.ExecRequest) (*runtime.ExecResult, error) {
		calls = append(calls, req)
		return &runtime.ExecResult{}, nil
	}})

	// Unknown lease -> 404.
	rec := h.do(t, http.MethodPost, "/internal/admin/console/exec", map[string]any{
		"lease_id": "lease-missing", "command": "ls",
	}, adminHeaders())
	if rec.Code != http.StatusNotFound {
		t.Fatalf("unknown lease = %d, want 404 (body=%s)", rec.Code, rec.Body.String())
	}

	// Terminated lease -> 409 (never reaches the runtime).
	rec = h.do(t, http.MethodPost, "/internal/admin/console/exec", map[string]any{
		"lease_id": "lease-terminated", "command": "ls",
	}, adminHeaders())
	if rec.Code != http.StatusConflict {
		t.Fatalf("terminated lease = %d, want 409 (body=%s)", rec.Code, rec.Body.String())
	}

	// Active lease without a runtime id -> 409.
	rec = h.do(t, http.MethodPost, "/internal/admin/console/exec", map[string]any{
		"lease_id": "lease-no-runtime", "command": "ls",
	}, adminHeaders())
	if rec.Code != http.StatusConflict {
		t.Fatalf("runtime-less lease = %d, want 409 (body=%s)", rec.Code, rec.Body.String())
	}
	if len(calls) != 0 {
		t.Fatalf("rejected leases must not reach the runtime, got %+v", calls)
	}
}

func TestAdminConsoleRequiresAdminToken(t *testing.T) {
	h := newAdminHarness(t, fakeruntime.FakeOptions{Stdout: "ok"}, nil)
	for _, route := range []struct {
		method, path string
		body         any
	}{
		{http.MethodGet, "/internal/admin/console/targets", nil},
		{http.MethodPost, "/internal/admin/console/exec", map[string]any{"lease_id": "l", "command": "ls"}},
	} {
		for _, headers := range []map[string]string{
			nil,
			{"X-Admin-Token": "wrong-token"},
			authHeaders(1),
		} {
			if rec := h.do(t, route.method, route.path, route.body, headers); rec.Code != http.StatusUnauthorized {
				t.Fatalf("%s %s without valid admin token = %d, want 401 (headers=%v)", route.method, route.path, rec.Code, headers)
			}
		}
	}
}

// TestAdminConsoleExecIncompleteAndCwd covers the execd quirk where a non-zero
// exit ends the stream early: output must still be rendered (200, incomplete,
// exit unknown) and the trailing cwd marker must update the virtual cwd.
func TestAdminConsoleExecIncompleteAndCwd(t *testing.T) {
	h := newAdminHarness(t, fakeruntime.FakeOptions{Stdout: "ok"}, nil)
	sandboxID := seedConsoleSandbox(t, h)
	seedConsoleLease(t, h.store, "lease-incomplete", model.LeaseStateIdle, sandboxID, time.Now())

	var got runtime.ExecRequest
	h.rt.Configure(fakeruntime.FakeOptions{ExecFn: func(_ context.Context, req runtime.ExecRequest) (*runtime.ExecResult, error) {
		got = req
		return &runtime.ExecResult{
			ExitCode: 0,
			Stdout:   "hello\n\n__MB_CONSOLE_CWD__/tmp\n",
			Stderr:   "bash: ll: command not found\n",
		}, errors.New("execd stream ended without execution_complete")
	}})

	rec := h.do(t, http.MethodPost, "/internal/admin/console/exec", map[string]any{
		"lease_id": "lease-incomplete",
		"command":  "ll",
		"cwd":      "/workspace",
	}, adminHeaders())
	if rec.Code != http.StatusOK {
		t.Fatalf("incomplete exec = %d body=%s", rec.Code, rec.Body.String())
	}
	body := decode(t, rec)
	if body["incomplete"] != true {
		t.Fatalf("incomplete = %v, want true (body=%v)", body["incomplete"], body)
	}
	if body["exit_code"].(float64) != -1 {
		t.Fatalf("exit_code = %v, want -1 (unknown)", body["exit_code"])
	}
	if body["stdout"] != "hello" || body["cwd"] != "/tmp" {
		t.Fatalf("stdout/cwd = %v / %v", body["stdout"], body["cwd"])
	}
	if !strings.Contains(body["stderr"].(string), "command not found") {
		t.Fatalf("stderr = %v", body["stderr"])
	}
	if !strings.Contains(got.Code, "cd '/workspace'") || !strings.Contains(got.Code, "alias ll=") {
		t.Fatalf("wrapper = %q", got.Code)
	}
}
