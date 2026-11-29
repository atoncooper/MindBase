package tests

// Sandbox console proxy harness (migrated from the former inline
// internal/router sandbox tests). The tests exercise the real Gin engine and
// the real DB-backed session gate: setupTestDBs seeds the SQLite admin_* tables,
// the console admin and a viewer account are logged in through POST /api/login,
// and the fake app-sandbox upstream is an httptest server. No MySQL and no real
// app-sandbox are involved.

import (
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"sync"
	"testing"

	"app-admin/internal/config"
	"app-admin/internal/integration/sandbox"
	"app-admin/internal/repo"
	"app-admin/internal/router"
	"app-admin/internal/service"

	"github.com/gin-gonic/gin"
)

// ── console env (real sessions) ──────────────────────────────────────

// sandboxEnv is one fully wired console: SQLite admin_* tables, seeded
// admin+viewer sessions and the sandbox service under test.
type sandboxEnv struct {
	engine *gin.Engine
	admin  map[string]string
	viewer map[string]string
}

// sandboxTestEngine builds a console with ONLY the sandbox plane wired, plus
// real admin/viewer sessions (the former inline harness injected identities via
// a header; the black-box suite goes through the production session gate).
func sandboxTestEngine(t *testing.T, svc *service.SandboxService) *sandboxEnv {
	t.Helper()
	setupTestDBs(t)
	if err := repo.EnsureSeedAdmin("admin", "app-admin"); err != nil {
		t.Fatalf("seed admin: %v", err)
	}
	if _, err := repo.CreateAdminUser("viewer", "Viewer-Pass-123", repo.RoleViewer); err != nil {
		t.Fatalf("seed viewer: %v", err)
	}
	e := router.New(&config.Config{}, router.Deps{
		Auth:    service.NewAuthService(0),
		Console: service.NewConsoleUserService(),
		Sandbox: svc,
	})
	return &sandboxEnv{
		engine: e,
		admin:  loginAs(t, e, "admin", "app-admin"),
		viewer: loginAs(t, e, "viewer", "Viewer-Pass-123"),
	}
}

// newSandboxTestEnv is the readable alias used by the router guard test.
func newSandboxTestEnv(t *testing.T, svc *service.SandboxService) *sandboxEnv {
	t.Helper()
	return sandboxTestEngine(t, svc)
}

// do writes one console request with the given role ("" = anonymous, i.e. no
// session cookie). Unsafe methods carry a same-origin Origin header because the
// browser CSRF gate runs before the session gate (the real SPA always sends it).
func (env *sandboxEnv) do(role, method, path, body string) *httptest.ResponseRecorder {
	var headers map[string]string
	switch role {
	case "admin":
		headers = env.admin
	case "viewer":
		headers = env.viewer
	}
	return apiDo(env.engine, method, path, body, headers)
}

// doRequest keeps the migrated test bodies unchanged: role "" leaves the
// request anonymous.
func doRequest(env *sandboxEnv, method, path, role, body string) *httptest.ResponseRecorder {
	return env.do(role, method, path, body)
}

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

// ── single-reply fake app-sandbox ────────────────────────────────────

// upstreamCall is one request the fake app-sandbox received.
type upstreamCall struct {
	Method    string
	Path      string
	RawQuery  string
	Body      string
	Token     string
	RequestID string
}

// sandboxUpstream is a fake app-sandbox admin API: it records every call and
// answers with one canned status/body.
type sandboxUpstream struct {
	mu     sync.Mutex
	calls  []upstreamCall
	status int
	body   string
	server *httptest.Server
}

func newSandboxUpstream(t *testing.T, status int, body string) *sandboxUpstream {
	t.Helper()
	u := &sandboxUpstream{status: status, body: body}
	u.server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		u.mu.Lock()
		u.calls = append(u.calls, upstreamCall{
			Method:    r.Method,
			Path:      r.URL.Path,
			RawQuery:  r.URL.RawQuery,
			Body:      string(raw),
			Token:     r.Header.Get("X-Admin-Token"),
			RequestID: r.Header.Get("X-Request-Id"),
		})
		status, body := u.status, u.body
		u.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_, _ = w.Write([]byte(body))
	}))
	t.Cleanup(u.server.Close)
	return u
}

func (u *sandboxUpstream) recorded() []upstreamCall {
	u.mu.Lock()
	defer u.mu.Unlock()
	return append([]upstreamCall(nil), u.calls...)
}

// ── ledger recorder ──────────────────────────────────────────────────

// auditRow is one ledger write captured by the fake recorder.
type auditRow struct {
	Admin, Action, TargetType, TargetID, Detail string
}

func newAuditRecorder() (*[]auditRow, service.AuditRecorder) {
	var mu sync.Mutex
	rows := []auditRow{}
	recorder := func(admin, action, targetType, targetID, detail string) error {
		mu.Lock()
		defer mu.Unlock()
		rows = append(rows, auditRow{admin, action, targetType, targetID, detail})
		return nil
	}
	return &rows, recorder
}

func wiredSandbox(t *testing.T, up *sandboxUpstream) (*service.SandboxService, *[]auditRow) {
	t.Helper()
	rows, audit := newAuditRecorder()
	return service.NewSandboxServiceWithAudit(sandbox.NewClient(up.server.URL, "s3cret-token"), audit), rows
}

func wiredScripted(t *testing.T, up *scriptedUpstream) (*service.SandboxService, *[]auditRow) {
	t.Helper()
	rows, audit := newAuditRecorder()
	return service.NewSandboxServiceWithAudit(sandbox.NewClient(up.server.URL, "s3cret-token"), audit), rows
}

// queryValue returns a single query param from a RawQuery string.
func queryValue(rawQuery, key string) string {
	values, err := url.ParseQuery(rawQuery)
	if err != nil {
		return ""
	}
	return values.Get(key)
}
