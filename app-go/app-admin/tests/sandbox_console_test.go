package tests

// Sandbox ops terminal proxy tests (运维终端): the admin-only role gate (viewer
// 403 without any upstream call), verbatim pass-through, body validation, the
// upstream {detail} mapping and the sandbox.console.exec ledger row.

import (
	"net/http"
	"strings"
	"testing"

	"app-admin/internal/integration/sandbox"
	"app-admin/internal/service"
)

func TestSandboxConsoleViewerGets403WithoutUpstream(t *testing.T) {
	up := newSandboxUpstream(t, http.StatusOK, `{"items":[]}`)
	svc, rows := wiredSandbox(t, up)
	env := sandboxTestEngine(t, svc)

	rec := doRequest(env, http.MethodGet, "/api/sandbox/console/targets", "viewer", "")
	if rec.Code != http.StatusForbidden {
		t.Fatalf("viewer console targets = %d, want 403 (body=%s)", rec.Code, rec.Body.String())
	}
	if rec.Body.String() != `{"detail":"admin role required"}` {
		t.Fatalf("viewer body must be detail-shaped, got %s", rec.Body.String())
	}

	rec = doRequest(env, http.MethodPost, "/api/sandbox/console/exec", "viewer",
		`{"lease_id":"l-1","command":"ls -la"}`)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("viewer console exec = %d, want 403 (body=%s)", rec.Code, rec.Body.String())
	}
	if calls := up.recorded(); len(calls) != 0 {
		t.Fatalf("a rejected viewer must never reach upstream: %+v", calls)
	}
	if len(*rows) != 0 {
		t.Fatalf("a rejected role must not write an audit row: %+v", *rows)
	}
}

func TestSandboxConsoleTargetsPassThrough(t *testing.T) {
	payload := `{"items":[{"lease_id":"l-1","uid":7,"state":"ready","runtime_id":"sbx-1"}]}`
	up := newSandboxUpstream(t, http.StatusOK, payload)
	svc, _ := wiredSandbox(t, up)
	env := sandboxTestEngine(t, svc)

	rec := doRequest(env, http.MethodGet, "/api/sandbox/console/targets", "admin", "")
	if rec.Code != http.StatusOK {
		t.Fatalf("admin console targets = %d, want 200 (body=%s)", rec.Code, rec.Body.String())
	}
	if rec.Body.String() != payload {
		t.Fatalf("upstream body must be passed through byte for byte, got %s", rec.Body.String())
	}
	calls := up.recorded()
	if len(calls) != 1 || calls[0].Method != http.MethodGet || calls[0].Path != "/internal/admin/console/targets" {
		t.Fatalf("targets must proxy to GET /internal/admin/console/targets, got %+v", calls)
	}
	if calls[0].Token != "s3cret-token" {
		t.Fatalf("X-Admin-Token = %q", calls[0].Token)
	}
}

func TestSandboxConsoleExecPassThroughAndAudit(t *testing.T) {
	payload := `{"lease_id":"l-1","runtime_id":"sbx-1","command":"ls -la","stdout":"total 0\n","stderr":"","exit_code":0,"timed_out":false,"duration_ms":12,"truncated":false}`
	up := newSandboxUpstream(t, http.StatusOK, payload)
	svc, rows := wiredSandbox(t, up)
	env := sandboxTestEngine(t, svc)

	rec := doRequest(env, http.MethodPost, "/api/sandbox/console/exec", "admin",
		`{"lease_id":" l-1 ","command":" ls -la ","cwd":" /tmp ","timeout_seconds":10}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("admin console exec = %d, want 200 (body=%s)", rec.Code, rec.Body.String())
	}
	if rec.Body.String() != payload {
		t.Fatalf("upstream body must be passed through, got %s", rec.Body.String())
	}

	calls := up.recorded()
	if len(calls) != 1 {
		t.Fatalf("console exec upstream calls = %d, want 1", len(calls))
	}
	call := calls[0]
	if call.Method != http.MethodPost || call.Path != "/internal/admin/console/exec" {
		t.Fatalf("console exec must proxy to POST /internal/admin/console/exec, got %s %s", call.Method, call.Path)
	}
	// lease_id / command are trimmed before forwarding; the timeout is forwarded.
	for _, want := range []string{`"lease_id":"l-1"`, `"command":"ls -la"`, `"cwd":"/tmp"`, `"timeout_seconds":10`} {
		if !strings.Contains(call.Body, want) {
			t.Fatalf("upstream body = %s, want substring %s", call.Body, want)
		}
	}
	if call.Token != "s3cret-token" || call.RequestID == "" {
		t.Fatalf("upstream call must carry token + request id, got %+v", call)
	}

	if len(*rows) != 1 {
		t.Fatalf("console exec must write exactly one ledger row, got %+v", *rows)
	}
	row := (*rows)[0]
	if row.Action != "sandbox.console.exec" || row.TargetType != "sandbox_lease" || row.TargetID != "l-1" {
		t.Fatalf("ledger row = %+v", row)
	}
	if row.Admin != "admin" {
		t.Fatalf("ledger admin = %q", row.Admin)
	}
	if !strings.Contains(row.Detail, "cmd=ls -la") || !strings.Contains(row.Detail, "timeout=10s") {
		t.Fatalf("ledger detail = %q", row.Detail)
	}
}

func TestSandboxConsoleExecValidation(t *testing.T) {
	up := newSandboxUpstream(t, http.StatusOK, `{"ok":true}`)
	svc, rows := wiredSandbox(t, up)
	env := sandboxTestEngine(t, svc)

	longCommand := strings.Repeat("x", 8193)
	cases := []struct {
		name string
		body string
	}{
		{"malformed json", `not-json`},
		{"missing lease", `{"command":"ls"}`},
		{"empty command", `{"lease_id":"l-1","command":"   "}`},
		{"oversized command", `{"lease_id":"l-1","command":"` + longCommand + `"}`},
		{"timeout too large", `{"lease_id":"l-1","command":"ls","timeout_seconds":31}`},
		{"negative timeout", `{"lease_id":"l-1","command":"ls","timeout_seconds":-1}`},
	}
	for _, tc := range cases {
		rec := doRequest(env, http.MethodPost, "/api/sandbox/console/exec", "admin", tc.body)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("%s = %d, want 400 (body=%s)", tc.name, rec.Code, rec.Body.String())
		}
	}
	if calls := up.recorded(); len(calls) != 0 {
		t.Fatalf("invalid bodies must not reach upstream: %+v", calls)
	}
	if len(*rows) != 0 {
		t.Fatalf("invalid bodies must not write an audit row: %+v", *rows)
	}
}

func TestSandboxConsoleExecAllowsShellMetacharacters(t *testing.T) {
	up := newSandboxUpstream(t, http.StatusOK, `{"exit_code":0}`)
	svc, _ := wiredSandbox(t, up)
	env := sandboxTestEngine(t, svc)

	// Multi-line commands / pipes / redirections are the whole point of a shell
	// terminal: the proxy must not apply package-spec style control-char checks.
	rec := doRequest(env, http.MethodPost, "/api/sandbox/console/exec", "admin",
		`{"lease_id":"l-1","command":"echo a && echo b\nls -la | head -5"}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("shell metacharacters must be allowed, got %d body=%s", rec.Code, rec.Body.String())
	}
	if calls := up.recorded(); len(calls) != 1 {
		t.Fatalf("expected one upstream call, got %+v", calls)
	}
}

func TestSandboxConsoleErrorMapping(t *testing.T) {
	cases := []struct {
		name       string
		status     int
		body       string
		wantStatus int
		wantDetail string
	}{
		{"unknown lease 404", http.StatusNotFound, `{"detail":"租约不存在"}`, http.StatusNotFound, "租约不存在"},
		{"not connectable 409", http.StatusConflict, `{"detail":"租约当前不可连接"}`, http.StatusConflict, "租约当前不可连接"},
		{"upstream 5xx", http.StatusBadGateway, `{"detail":"内部错误"}`, http.StatusBadGateway, "sandbox 服务不可用"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			up := newSandboxUpstream(t, tc.status, tc.body)
			svc, _ := wiredSandbox(t, up)
			env := sandboxTestEngine(t, svc)
			rec := doRequest(env, http.MethodPost, "/api/sandbox/console/exec", "admin",
				`{"lease_id":"l-1","command":"ls"}`)
			if rec.Code != tc.wantStatus {
				t.Fatalf("%s = %d, want %d (body=%s)", tc.name, rec.Code, tc.wantStatus, rec.Body.String())
			}
			if !strings.Contains(rec.Body.String(), tc.wantDetail) {
				t.Fatalf("%s body = %s, want %q", tc.name, rec.Body.String(), tc.wantDetail)
			}
		})
	}
}

func TestSandboxConsoleDisabledWhenNotConfigured(t *testing.T) {
	svc := service.NewSandboxService(sandbox.NewClient("", ""))
	env := sandboxTestEngine(t, svc)
	rec := doRequest(env, http.MethodGet, "/api/sandbox/console/targets", "admin", "")
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("unconfigured console targets = %d, want 503 (body=%s)", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), "sandbox 管理未配置") {
		t.Fatalf("unconfigured detail = %s", rec.Body.String())
	}
}
