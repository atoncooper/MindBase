// Smart-sandbox admin proxy tests: dependency management (/packages*) and
// storage (/storage*) endpoints added by the smart-sandbox plan
// (docs/smart-sandbox.md §4/§5).
//
// The fake upstream is scripted per METHOD+path so one engine can serve the
// package/storage read views, the job POST responses and an upstream rejection
// at the same time. Everything stays httptest + in-memory: no MySQL, no real
// app-sandbox. The viewer/admin split, the {detail} mapping and the audit ledger
// are asserted here because they are app-admin's own contract — the JSON view
// shapes are passed through untouched and are the control plane's contract.
package router

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"

	"app-admin/internal/sandbox"
	"app-admin/internal/service"
)

// ── scripted fake app-sandbox ────────────────────────────────────────

type scriptedReply struct {
	status int
	body   string
}

type scriptedCall struct {
	Method   string
	Path     string
	RawQuery string
	Body     string
	Token    string
}

type scriptedUpstream struct {
	mu       sync.Mutex
	replies  map[string]scriptedReply
	calls    []scriptedCall
	server   *httptest.Server
	fallback scriptedReply
}

func newScriptedUpstream(t *testing.T, fallback scriptedReply, replies map[string]scriptedReply) *scriptedUpstream {
	t.Helper()
	u := &scriptedUpstream{replies: replies, fallback: fallback}
	u.server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		key := r.Method + " " + r.URL.Path
		u.mu.Lock()
		u.calls = append(u.calls, scriptedCall{
			Method: r.Method, Path: r.URL.Path, RawQuery: r.URL.RawQuery,
			Body: string(raw), Token: r.Header.Get("X-Admin-Token"),
		})
		reply, ok := u.replies[key]
		if !ok {
			reply = u.fallback
		}
		u.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(reply.status)
		_, _ = w.Write([]byte(reply.body))
	}))
	t.Cleanup(u.server.Close)
	return u
}

func (u *scriptedUpstream) recorded() []scriptedCall {
	u.mu.Lock()
	defer u.mu.Unlock()
	return append([]scriptedCall(nil), u.calls...)
}

func wiredScripted(t *testing.T, up *scriptedUpstream) (*service.SandboxService, *[]auditRow) {
	t.Helper()
	rows, audit := newAuditRecorder()
	return service.NewSandboxServiceWithAudit(sandbox.NewClient(up.server.URL, "s3cret-token"), audit), rows
}

// ── authz: viewer reads, admin writes ────────────────────────────────

// All new read routes are viewer-visible; every new mutation is the admin red
// line (403, no upstream call, no audit row).
func TestSmartSandboxViewerCanReadButNotWrite(t *testing.T) {
	up := newScriptedUpstream(t, scriptedReply{status: http.StatusOK, body: `{"items":[]}`}, nil)
	svc, rows := wiredScripted(t, up)
	e := sandboxTestEngine(svc)

	reads := []string{
		"/api/sandbox/packages",
		"/api/sandbox/packages/events?limit=10",
		"/api/sandbox/packages/jobs?limit=10",
		"/api/sandbox/packages/jobs/job-1",
		"/api/sandbox/storage/overview",
		"/api/sandbox/storage/workspaces?limit=10",
		"/api/sandbox/storage/artifacts?uid=42&limit=10",
	}
	for _, path := range reads {
		if rec := doRequest(e, http.MethodGet, path, "viewer", ""); rec.Code != http.StatusOK {
			t.Fatalf("viewer must read %s, got %d body=%s", path, rec.Code, rec.Body.String())
		}
	}

	writes := []struct {
		path string
		body string
	}{
		{"/api/sandbox/packages/resolve", `{"specs":["requests==2.32.3"]}`},
		{"/api/sandbox/packages/install", `{"specs":["requests==2.32.3"]}`},
		{"/api/sandbox/packages/rollback", `{"buildId":"b1"}`},
		{"/api/sandbox/storage/workspaces/42/purge", `{"reason":"cleanup"}`},
		{"/api/sandbox/storage/artifacts/purge", `{"uid":42}`},
	}
	for _, w := range writes {
		rec := doRequest(e, http.MethodPost, w.path, "viewer", w.body)
		if rec.Code != http.StatusForbidden || rec.Body.String() != `{"detail":"admin role required"}` {
			t.Fatalf("viewer %s must be 403 detail-shaped, got %d %s", w.path, rec.Code, rec.Body.String())
		}
	}

	if calls := up.recorded(); len(calls) != len(reads) {
		t.Fatalf("only viewer reads may reach upstream, got %d calls: %+v", len(calls), calls)
	}
	if len(*rows) != 0 {
		t.Fatalf("rejected role must not write an audit row: %+v", *rows)
	}
}

// ── writes: proxy shape + audit ──────────────────────────────────────

func TestSmartSandboxAdminPackageWritesProxyAndAudit(t *testing.T) {
	up := newScriptedUpstream(t, scriptedReply{status: http.StatusOK, body: `{"job_id":"job-7"}`}, map[string]scriptedReply{
		"POST /internal/admin/packages/rollback": {status: http.StatusNoContent, body: ""},
		"POST /internal/admin/packages/install":  {status: http.StatusOK, body: `{"job_id":"job-8"}`},
	})
	svc, rows := wiredScripted(t, up)
	e := sandboxTestEngine(svc)

	// resolve: specs + pinned python reach the resolver, job id is audited.
	rec := doRequest(e, http.MethodPost, "/api/sandbox/packages/resolve", "admin",
		`{"specs":["requests==2.32.3"," numpy>=1.26 "],"python":"3.12"}`)
	if rec.Code != http.StatusOK || rec.Body.String() != `{"job_id":"job-7"}` {
		t.Fatalf("resolve must proxy the upstream job view, got %d %s", rec.Code, rec.Body.String())
	}

	// install: note is ledger-only (not forwarded), specs are.
	rec = doRequest(e, http.MethodPost, "/api/sandbox/packages/install", "admin",
		`{"specs":["pandas==2.2.3"],"note":"analysis stack"}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("install must pass, got %d body=%s", rec.Code, rec.Body.String())
	}

	// rollback: camelCase buildId is forwarded verbatim and an empty 204 body
	// becomes the console {ok:true} shape.
	rec = doRequest(e, http.MethodPost, "/api/sandbox/packages/rollback", "admin",
		`{"buildId":"build-prev","reason":"bad layer"}`)
	if rec.Code != http.StatusOK || rec.Body.String() != `{"ok":true}` {
		t.Fatalf("rollback empty 2xx must map to {ok:true}, got %d %s", rec.Code, rec.Body.String())
	}

	calls := up.recorded()
	if len(calls) != 3 {
		t.Fatalf("expected 3 upstream calls, got %d: %+v", len(calls), calls)
	}
	if calls[0].Path != "/internal/admin/packages/resolve" || calls[0].Method != http.MethodPost {
		t.Fatalf("resolve must proxy to POST /internal/admin/packages/resolve, got %s %s", calls[0].Method, calls[0].Path)
	}
	var resolveBody struct {
		Specs  []string `json:"specs"`
		Python string   `json:"python"`
	}
	if err := json.Unmarshal([]byte(calls[0].Body), &resolveBody); err != nil {
		t.Fatalf("resolve body must be JSON: %v (%s)", err, calls[0].Body)
	}
	if strings.Join(resolveBody.Specs, "|") != "requests==2.32.3|numpy>=1.26" || resolveBody.Python != "3.12" {
		t.Fatalf("resolve body must carry trimmed specs + python, got %s", calls[0].Body)
	}
	var installBody struct {
		Specs []string `json:"specs"`
		Note  string   `json:"note,omitempty"`
	}
	if err := json.Unmarshal([]byte(calls[1].Body), &installBody); err != nil {
		t.Fatalf("install body must be JSON: %v (%s)", err, calls[1].Body)
	}
	if strings.Join(installBody.Specs, "|") != "pandas==2.2.3" || installBody.Note != "analysis stack" {
		t.Fatalf("install body must carry specs + note per the upstream contract, got %s", calls[1].Body)
	}
	if calls[1].Path != "/internal/admin/packages/install" {
		t.Fatalf("install must proxy to /internal/admin/packages/install, got %s", calls[1].Path)
	}
	if calls[2].Path != "/internal/admin/packages/rollback" || calls[2].Body != `{"buildId":"build-prev"}` {
		t.Fatalf("rollback must forward {buildId}, got %s %s", calls[2].Path, calls[2].Body)
	}
	for _, call := range calls {
		if call.Token != "s3cret-token" {
			t.Fatalf("X-Admin-Token must carry the configured secret, got %q", call.Token)
		}
	}

	if len(*rows) != 3 {
		t.Fatalf("all three writes must be audited, got %+v", *rows)
	}
	resolveRow, installRow, rollbackRow := (*rows)[0], (*rows)[1], (*rows)[2]
	if resolveRow.Action != "sandbox.package.resolve" || resolveRow.TargetType != "sandbox_package_build" ||
		resolveRow.TargetID != "job-7" || resolveRow.Admin != "ops-admin" {
		t.Fatalf("unexpected resolve audit row: %+v", resolveRow)
	}
	if !strings.Contains(resolveRow.Detail, "requests==2.32.3") {
		t.Fatalf("resolve audit detail must record the requested specs, got %q", resolveRow.Detail)
	}
	if installRow.Action != "sandbox.package.install" || installRow.TargetID != "job-8" ||
		!strings.Contains(installRow.Detail, "note=analysis stack") {
		t.Fatalf("unexpected install audit row: %+v", installRow)
	}
	if rollbackRow.Action != "sandbox.package.rollback" || rollbackRow.TargetID != "build-prev" ||
		!strings.Contains(rollbackRow.Detail, "reason=bad layer") {
		t.Fatalf("unexpected rollback audit row: %+v", rollbackRow)
	}
}

func TestSmartSandboxAdminStorageWritesProxyAndAudit(t *testing.T) {
	up := newScriptedUpstream(t, scriptedReply{status: http.StatusOK, body: `{"deleted":3}`}, map[string]scriptedReply{
		"POST /internal/admin/storage/workspaces/42/purge": {status: http.StatusNoContent, body: ""},
	})
	svc, rows := wiredScripted(t, up)
	e := sandboxTestEngine(svc)

	rec := doRequest(e, http.MethodPost, "/api/sandbox/storage/workspaces/42/purge", "admin", `{"reason":"quota reclaim"}`)
	if rec.Code != http.StatusOK || rec.Body.String() != `{"ok":true}` {
		t.Fatalf("workspace purge must map 204 to {ok:true}, got %d %s", rec.Code, rec.Body.String())
	}

	rec = doRequest(e, http.MethodPost, "/api/sandbox/storage/artifacts/purge", "admin",
		`{"uid":42,"before":"2026-01-01T00:00:00Z","reason":"expired"}`)
	if rec.Code != http.StatusOK || rec.Body.String() != `{"deleted":3}` {
		t.Fatalf("artifact purge must proxy the deleted count, got %d %s", rec.Code, rec.Body.String())
	}

	// before also accepts a plain date (YYYY-MM-DD) per the upstream contract.
	rec = doRequest(e, http.MethodPost, "/api/sandbox/storage/artifacts/purge", "admin", `{"before":"2026-01-01"}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("date-only before must be accepted, got %d %s", rec.Code, rec.Body.String())
	}

	calls := up.recorded()
	if len(calls) != 3 {
		t.Fatalf("expected 3 upstream calls, got %d: %+v", len(calls), calls)
	}
	if calls[0].Path != "/internal/admin/storage/workspaces/42/purge" || calls[0].Body != "" {
		t.Fatalf("workspace purge must be a bodyless POST, got %s body=%q", calls[0].Path, calls[0].Body)
	}
	if calls[1].Path != "/internal/admin/storage/artifacts/purge" {
		t.Fatalf("artifact purge must proxy to /internal/admin/storage/artifacts/purge, got %s", calls[1].Path)
	}
	var purgeBody map[string]any
	if err := json.Unmarshal([]byte(calls[1].Body), &purgeBody); err != nil {
		t.Fatalf("artifact purge body must be JSON: %v (%s)", err, calls[1].Body)
	}
	if purgeBody["uid"] != float64(42) || purgeBody["before"] != "2026-01-01T00:00:00Z" {
		t.Fatalf("artifact purge must forward uid+before only, got %s", calls[1].Body)
	}
	if purgeBody["reason"] != nil {
		t.Fatalf("artifact purge reason is ledger-only and must not be forwarded, got %s", calls[1].Body)
	}

	var datePurgeBody map[string]any
	if err := json.Unmarshal([]byte(calls[2].Body), &datePurgeBody); err != nil {
		t.Fatalf("date purge body must be JSON: %v (%s)", err, calls[2].Body)
	}
	if datePurgeBody["before"] != "2026-01-01" || datePurgeBody["uid"] != nil {
		t.Fatalf("date purge must forward before only, got %s", calls[2].Body)
	}

	if len(*rows) != 3 {
		t.Fatalf("all storage writes must be audited, got %+v", *rows)
	}
	if row := (*rows)[0]; row.Action != "sandbox.storage.workspace.purge" ||
		row.TargetType != "sandbox_workspace" || row.TargetID != "42" ||
		!strings.Contains(row.Detail, "reason=quota reclaim") {
		t.Fatalf("unexpected workspace purge audit row: %+v", row)
	}
	if row := (*rows)[1]; row.Action != "sandbox.storage.artifact.purge" ||
		row.TargetType != "sandbox_artifacts" || row.TargetID != "42" ||
		!strings.Contains(row.Detail, "before=2026-01-01T00:00:00Z") {
		t.Fatalf("unexpected artifact purge audit row: %+v", row)
	}
	if row := (*rows)[2]; row.Action != "sandbox.storage.artifact.purge" || row.TargetID != "all" ||
		!strings.Contains(row.Detail, "before=2026-01-01") {
		t.Fatalf("unexpected date-only purge audit row: %+v", row)
	}
}

// A ledger failure must fail the write: an unaudited admin action is not
// acceptable (the operator sees 500 and must re-read upstream state).
func TestSmartSandboxAuditFailureFailsWrite(t *testing.T) {
	up := newScriptedUpstream(t, scriptedReply{status: http.StatusOK, body: `{"job_id":"j1"}`}, nil)
	svc := service.NewSandboxServiceWithAudit(
		sandbox.NewClient(up.server.URL, "s3cret-token"),
		func(string, string, string, string, string) error { return errors.New("audit table down") },
	)
	e := sandboxTestEngine(svc)

	rec := doRequest(e, http.MethodPost, "/api/sandbox/packages/install", "admin", `{"specs":["requests"]}`)
	if rec.Code != http.StatusInternalServerError || rec.Body.String() != `{"detail":"internal error"}` {
		t.Fatalf("audit failure must surface as an opaque 500, got %d %s", rec.Code, rec.Body.String())
	}
}

// ── validation: only what the proxy must parse is rejected locally ───

func TestSmartSandboxPackageSpecValidation(t *testing.T) {
	up := newScriptedUpstream(t, scriptedReply{status: http.StatusOK, body: `{"job_id":"j1"}`}, nil)
	svc, rows := wiredScripted(t, up)
	e := sandboxTestEngine(svc)

	bad := []struct {
		name, path, body string
	}{
		{"empty specs", "/api/sandbox/packages/install", `{"specs":[]}`},
		{"blank specs", "/api/sandbox/packages/install", `{"specs":["  "]}`},
		{"not json", "/api/sandbox/packages/resolve", `specs=requests`},
		{"option injection", "/api/sandbox/packages/install", `{"specs":["--index-url=http://evil"]}`},
		{"newline injection", "/api/sandbox/packages/install", `{"specs":["requests\nrm -rf /"]}`},
		{"over-long spec", "/api/sandbox/packages/install", `{"specs":["` + strings.Repeat("a", 201) + `"]}`},
		{"too many specs", "/api/sandbox/packages/resolve", `{"specs":[` + strings.TrimSuffix(strings.Repeat(`"x",`, 21), ",") + `]}`},
		{"bad python", "/api/sandbox/packages/resolve", `{"specs":["requests"],"python":"3.12; rm -rf /"}`},
		{"rollback missing buildId", "/api/sandbox/packages/rollback", `{"buildId":""}`},
		{"bad workspace uid", "/api/sandbox/storage/workspaces/abc/purge", "{}"},
		{"zero workspace uid", "/api/sandbox/storage/workspaces/0/purge", "{}"},
		{"bad purge uid", "/api/sandbox/storage/artifacts/purge", `{"uid":-1}`},
		{"bad purge before", "/api/sandbox/storage/artifacts/purge", `{"before":"yesterday"}`},
	}
	for _, tc := range bad {
		rec := doRequest(e, http.MethodPost, tc.path, "admin", tc.body)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("%s: expected 400, got %d body=%s", tc.name, rec.Code, rec.Body.String())
		}
		if !strings.Contains(rec.Body.String(), `"detail"`) {
			t.Fatalf("%s: errors must stay {detail}-shaped, got %s", tc.name, rec.Body.String())
		}
	}

	// Bad read filters are rejected before any upstream call as well.
	for _, path := range []string{
		"/api/sandbox/packages/events?limit=0",
		"/api/sandbox/packages/jobs?limit=abc",
		"/api/sandbox/storage/workspaces?limit=1000",
		"/api/sandbox/storage/artifacts?uid=abc",
		"/api/sandbox/packages/jobs/" + strings.Repeat("x", 65),
	} {
		rec := doRequest(e, http.MethodGet, path, "viewer", "")
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("%s must be rejected with 400, got %d body=%s", path, rec.Code, rec.Body.String())
		}
	}

	if calls := up.recorded(); len(calls) != 0 {
		t.Fatalf("locally rejected requests must never reach upstream, got %+v", calls)
	}
	if len(*rows) != 0 {
		t.Fatalf("rejected writes must not be audited, got %+v", *rows)
	}
}

// ── reads: query whitelist + byte-for-byte pass-through ──────────────

func TestSmartSandboxReadsPassThroughBodyAndQuery(t *testing.T) {
	payload := `{"items":[{"name":"numpy","count":7}],"total":1}`
	up := newScriptedUpstream(t, scriptedReply{status: http.StatusOK, body: payload}, nil)
	svc, _ := wiredScripted(t, up)
	e := sandboxTestEngine(svc)

	cases := []struct {
		path    string
		upPath  string
		allowed map[string]string
		ignored []string
	}{
		{
			path:    "/api/sandbox/packages/events?limit=10&source=import_error",
			upPath:  "/internal/admin/packages/events",
			allowed: map[string]string{"limit": "10", "source": "import_error"},
		},
		{
			path:    "/api/sandbox/packages/jobs?limit=5&page=2",
			upPath:  "/internal/admin/packages/jobs",
			allowed: map[string]string{"limit": "5"},
			ignored: []string{"page"},
		},
		{
			path:    "/api/sandbox/storage/workspaces?limit=20&sort=used_bytes&state=cleanup_pending",
			upPath:  "/internal/admin/storage/workspaces",
			allowed: map[string]string{"limit": "20", "sort": "used_bytes", "state": "cleanup_pending"},
		},
		{
			path:    "/api/sandbox/storage/artifacts?uid=42&limit=50&sort=size_bytes",
			upPath:  "/internal/admin/storage/artifacts",
			allowed: map[string]string{"uid": "42", "limit": "50", "sort": "size_bytes"},
		},
	}
	for _, tc := range cases {
		rec := doRequest(e, http.MethodGet, tc.path, "viewer", "")
		if rec.Code != http.StatusOK || rec.Body.String() != payload {
			t.Fatalf("%s must proxy aggregate body verbatim, got %d %s", tc.path, rec.Code, rec.Body.String())
		}
		calls := up.recorded()
		call := calls[len(calls)-1]
		if call.Path != tc.upPath {
			t.Fatalf("%s must proxy to %s, got %s", tc.path, tc.upPath, call.Path)
		}
		for key, want := range tc.allowed {
			if got := queryValue(call.RawQuery, key); got != want {
				t.Fatalf("%s: filter %s must be forwarded, want %q got %q", tc.path, key, want, got)
			}
		}
		for _, key := range tc.ignored {
			if got := queryValue(call.RawQuery, key); got != "" {
				t.Fatalf("%s: non-whitelisted param %s must not leak upstream, got %q", tc.path, key, got)
			}
		}
	}

	// The no-filter reads forward no query at all (upstream defaults apply).
	for _, tc := range []struct{ path, upPath string }{
		{"/api/sandbox/packages", "/internal/admin/packages"},
		{"/api/sandbox/storage/overview", "/internal/admin/storage/overview"},
	} {
		rec := doRequest(e, http.MethodGet, tc.path, "viewer", "")
		if rec.Code != http.StatusOK {
			t.Fatalf("%s must pass, got %d body=%s", tc.path, rec.Code, rec.Body.String())
		}
		calls := up.recorded()
		call := calls[len(calls)-1]
		if call.Path != tc.upPath || call.RawQuery != "" {
			t.Fatalf("%s must proxy to %s without a query, got %s?%s", tc.path, tc.upPath, call.Path, call.RawQuery)
		}
	}
}

// ── upstream error mapping ───────────────────────────────────────────

// Upstream 4xx is echoed verbatim (status + detail): the console must show the
// control plane's precise reason (e.g. unknown build, artifact purge without a
// filter) and no audit row may be written for a rejected write.
func TestSmartSandboxUpstream4xxPassthrough(t *testing.T) {
	cases := []struct {
		method, path string
		role, body   string
		status       int
		detail       string
	}{
		{http.MethodPost, "/api/sandbox/packages/rollback", "admin", `{"buildId":"ghost"}`, http.StatusNotFound, "构建记录不存在"},
		{http.MethodPost, "/api/sandbox/storage/artifacts/purge", "admin", `{}`, http.StatusBadRequest, "必须指定 uid 或 before"},
		{http.MethodGet, "/api/sandbox/packages/jobs/unknown", "viewer", "", http.StatusNotFound, "任务不存在"},
	}
	for _, tc := range cases {
		up := newScriptedUpstream(t, scriptedReply{status: tc.status,
			body: `{"detail":"` + tc.detail + `"}`}, nil)
		svc, rows := wiredScripted(t, up)
		e := sandboxTestEngine(svc)

		rec := doRequest(e, tc.method, tc.path, tc.role, tc.body)
		if rec.Code != tc.status || rec.Body.String() != `{"detail":"`+tc.detail+`"}` {
			t.Fatalf("%s %s: upstream %d must be echoed, got %d %s", tc.method, tc.path, tc.status, rec.Code, rec.Body.String())
		}
		if len(*rows) != 0 {
			t.Fatalf("a failed write must not be audited: %+v", *rows)
		}
	}
}

// 5xx / unreachable / malformed body collapse into an opaque 502.
func TestSmartSandboxUpstreamFailureReturns502(t *testing.T) {
	up := newScriptedUpstream(t, scriptedReply{status: http.StatusServiceUnavailable, body: `{"detail":"db down"}`}, nil)
	svc, _ := wiredScripted(t, up)
	e := sandboxTestEngine(svc)
	for _, path := range []string{"/api/sandbox/packages", "/api/sandbox/storage/overview"} {
		rec := doRequest(e, http.MethodGet, path, "viewer", "")
		if rec.Code != http.StatusBadGateway || rec.Body.String() != `{"detail":"sandbox 服务不可用"}` {
			t.Fatalf("%s: upstream 5xx must map to 502, got %d %s", path, rec.Code, rec.Body.String())
		}
	}

	// Malformed 2xx payload must never reach the SPA.
	bad := newScriptedUpstream(t, scriptedReply{status: http.StatusOK, body: "<html>gateway</html>"}, nil)
	badSvc, _ := wiredScripted(t, bad)
	badEngine := sandboxTestEngine(badSvc)
	if rec := doRequest(badEngine, http.MethodGet, "/api/sandbox/packages", "viewer", ""); rec.Code != http.StatusBadGateway {
		t.Fatalf("malformed upstream JSON must map to 502, got %d %s", rec.Code, rec.Body.String())
	}
}

// The package/storage plane is optional upstream too: an app-sandbox build
// without these routes answers 404, which must surface as a precise upstream
// 404 (the SPA degrades to "功能未启用") and never as a 401/500.
func TestSmartSandboxUnimplementedUpstreamIsEchoed404(t *testing.T) {
	up := newScriptedUpstream(t, scriptedReply{status: http.StatusNotFound,
		body: `{"detail":"404 page not found"}`}, nil)
	svc, _ := wiredScripted(t, up)
	e := sandboxTestEngine(svc)

	for _, path := range []string{"/api/sandbox/packages", "/api/sandbox/storage/overview"} {
		rec := doRequest(e, http.MethodGet, path, "viewer", "")
		if rec.Code != http.StatusNotFound {
			t.Fatalf("%s: unimplemented upstream must surface as 404, got %d %s", path, rec.Code, rec.Body.String())
		}
	}
}

// queryValue returns a single query param from a RawQuery string.
func queryValue(rawQuery, key string) string {
	values, err := url.ParseQuery(rawQuery)
	if err != nil {
		return ""
	}
	return values.Get(key)
}
