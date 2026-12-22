package tests

import (
	"bytes"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"app-user/internal/config"
	settingsrouter "app-user/internal/router/settings"
	settingsservice "app-user/internal/service/settings"
)

// ── fake app-admin for /internal/mcp-keys/user/{uid} ─────────────────

type mcpUKAdminCall struct {
	Method   string
	Path     string
	RawQuery string
	Header   http.Header
	Body     []byte
}

type mcpUKFakeAdmin struct {
	mu    sync.Mutex
	calls []mcpUKAdminCall
	srv   *httptest.Server
}

func newMCPUKFakeAdmin(t *testing.T, respond func(w http.ResponseWriter, r *http.Request, body []byte)) *mcpUKFakeAdmin {
	t.Helper()
	f := &mcpUKFakeAdmin{}
	f.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		f.mu.Lock()
		f.calls = append(f.calls, mcpUKAdminCall{
			Method: r.Method, Path: r.URL.Path, RawQuery: r.URL.RawQuery,
			Header: r.Header.Clone(), Body: append([]byte(nil), body...),
		})
		f.mu.Unlock()
		if respond != nil {
			respond(w, r, body)
		}
	}))
	t.Cleanup(f.srv.Close)
	return f
}

func (f *mcpUKFakeAdmin) snapshot() []mcpUKAdminCall {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make([]mcpUKAdminCall, len(f.calls))
	copy(out, f.calls)
	return out
}

func (f *mcpUKFakeAdmin) count() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.calls)
}

func newMCPUKEngine(baseURL, adminKey string, timeoutMs int) http.Handler {
	return settingsrouter.New(settingsrouter.Deps{
		Cfg: &config.SettingsConfig{},
		UserMCPKeys: settingsservice.NewUserMCPKeysService(config.UserMCPKeysConfig{
			AdminBaseURL: baseURL,
			AdminKey:     adminKey,
			TimeoutMs:    timeoutMs,
		}),
	})
}

func mcpUKRequest(e http.Handler, method, path, uid, body string) *httptest.ResponseRecorder {
	var reader io.Reader
	if body != "" {
		reader = strings.NewReader(body)
	}
	req := httptest.NewRequest(method, path, reader)
	if uid != "" {
		req.Header.Set("X-Uid", uid)
	}
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	w := httptest.NewRecorder()
	e.ServeHTTP(w, req)
	return w
}

func mcpUKJSONEqual(t *testing.T, got []byte, want string) {
	t.Helper()
	var g, w any
	if err := json.Unmarshal(got, &g); err != nil {
		t.Fatalf("got is not JSON: %v (%q)", err, got)
	}
	if err := json.Unmarshal([]byte(want), &w); err != nil {
		t.Fatalf("want is not JSON: %v (%q)", err, want)
	}
	if !reflect.DeepEqual(g, w) {
		t.Fatalf("JSON mismatch:\n got: %s\nwant: %s", got, want)
	}
}

func mcpUKDetail(t *testing.T, body []byte) string {
	t.Helper()
	var obj struct {
		Detail string `json:"detail"`
	}
	if err := json.Unmarshal(body, &obj); err != nil {
		t.Fatalf("response is not JSON: %v (%q)", err, body)
	}
	return obj.Detail
}

// TestUserMCPKeysProxyContract pins all five routes end-to-end: method, path,
// X-Internal-Key, forwarded body, upstream status/body passthrough, and
// Cache-Control: no-store (including the create/rotate one-time secrets).
func TestUserMCPKeysProxyContract(t *testing.T) {
	const (
		listBody   = `{"items":[{"keyId":"mcpk_abc","name":"laptop","boundUid":"42","status":"active","allowedTools":["note_list"]}]}`
		createBody = `{"key":{"keyId":"mcpk_new","name":"laptop"},"secret":"mcm_create_secret_123"}`
		patchBody  = `{"key":{"keyId":"mcpk_abc","name":"renamed"}}`
		rotateBody = `{"key":{"keyId":"mcpk_newer"},"secret":"mcm_rotate_secret_456","oldKey":{"keyId":"mcpk_abc"}}`
		revokeBody = `{"key":{"keyId":"mcpk_abc","status":"revoked"}}`
	)
	fake := newMCPUKFakeAdmin(t, func(w http.ResponseWriter, r *http.Request, _ []byte) {
		w.Header().Set("Content-Type", "application/json")
		switch r.Method + " " + r.URL.Path {
		case "GET /internal/mcp-keys/user/42":
			_, _ = io.WriteString(w, listBody)
		case "POST /internal/mcp-keys/user/42":
			w.WriteHeader(http.StatusCreated)
			_, _ = io.WriteString(w, createBody)
		case "PATCH /internal/mcp-keys/user/42/mcpk_abc":
			_, _ = io.WriteString(w, patchBody)
		case "POST /internal/mcp-keys/user/42/mcpk_abc/rotate":
			_, _ = io.WriteString(w, rotateBody)
		case "POST /internal/mcp-keys/user/42/mcpk_abc/revoke":
			_, _ = io.WriteString(w, revokeBody)
		default:
			w.WriteHeader(http.StatusInternalServerError)
			_, _ = io.WriteString(w, `{"detail":"unexpected fake-admin call"}`)
		}
	})
	// Trailing slash on the configured base URL must be tolerated.
	e := newMCPUKEngine(fake.srv.URL+"/", "svc-admin-key", 2000)

	cases := []struct {
		name, method, path, body string
		wantStatus               int
		wantBody                 string
	}{
		{"list", http.MethodGet, "/settings/mcp/api-keys", "", http.StatusOK, listBody},
		{"create", http.MethodPost, "/settings/mcp/api-keys", `{"name":"laptop","allowedTools":["note_list"],"expiresAt":"2027-01-02T00:00:00Z"}`, http.StatusCreated, createBody},
		{"patch", http.MethodPatch, "/settings/mcp/api-keys/mcpk_abc", `{"name":"renamed"}`, http.StatusOK, patchBody},
		{"rotate", http.MethodPost, "/settings/mcp/api-keys/mcpk_abc/rotate", `{"graceSeconds":120}`, http.StatusOK, rotateBody},
		{"revoke", http.MethodPost, "/settings/mcp/api-keys/mcpk_abc/revoke", `{"reason":"lost laptop"}`, http.StatusOK, revokeBody},
	}
	for _, tc := range cases {
		w := mcpUKRequest(e, tc.method, tc.path, "42", tc.body)
		if w.Code != tc.wantStatus {
			t.Fatalf("%s: status = %d, want %d (body %s)", tc.name, w.Code, tc.wantStatus, w.Body.String())
		}
		if w.Body.String() != tc.wantBody {
			t.Fatalf("%s: body = %s, want %s", tc.name, w.Body.String(), tc.wantBody)
		}
		if cc := w.Header().Get("Cache-Control"); !strings.Contains(cc, "no-store") {
			t.Errorf("%s: Cache-Control = %q, want no-store", tc.name, cc)
		}
		if ct := w.Header().Get("Content-Type"); !strings.Contains(ct, "application/json") {
			t.Errorf("%s: Content-Type = %q, want application/json", tc.name, ct)
		}
	}

	calls := fake.snapshot()
	if len(calls) != len(cases) {
		t.Fatalf("fake admin saw %d calls, want %d", len(calls), len(cases))
	}
	wantCalls := []struct{ method, path, body string }{
		{http.MethodGet, "/internal/mcp-keys/user/42", ""},
		{http.MethodPost, "/internal/mcp-keys/user/42", `{"allowedTools":["note_list"],"expiresAt":"2027-01-02T00:00:00Z","name":"laptop"}`},
		{http.MethodPatch, "/internal/mcp-keys/user/42/mcpk_abc", `{"name":"renamed"}`},
		{http.MethodPost, "/internal/mcp-keys/user/42/mcpk_abc/rotate", `{"graceSeconds":120}`},
		{http.MethodPost, "/internal/mcp-keys/user/42/mcpk_abc/revoke", `{"reason":"lost laptop"}`},
	}
	for i, want := range wantCalls {
		got := calls[i]
		if got.Method != want.method || got.Path != want.path {
			t.Errorf("call %d = %s %s, want %s %s", i, got.Method, got.Path, want.method, want.path)
		}
		if got.RawQuery != "" {
			t.Errorf("call %d unexpectedly forwarded query %q", i, got.RawQuery)
		}
		if got.Header.Get("X-Internal-Key") != "svc-admin-key" {
			t.Errorf("call %d X-Internal-Key = %q, want svc-admin-key", i, got.Header.Get("X-Internal-Key"))
		}
		if want.body == "" {
			if len(got.Body) != 0 {
				t.Errorf("call %d body = %q, want empty", i, got.Body)
			}
			continue
		}
		if ct := got.Header.Get("Content-Type"); !strings.HasPrefix(ct, "application/json") {
			t.Errorf("call %d Content-Type = %q, want application/json", i, ct)
		}
		mcpUKJSONEqual(t, got.Body, want.body)
	}
}

// TestUserMCPKeysUIDFromHeaderOnly proves the upstream path always uses the
// gateway X-Uid; uid/ownerUid/boundUid in query/body are ignored. Missing or
// invalid X-Uid is 401 and never reaches app-admin.
func TestUserMCPKeysUIDFromHeaderOnly(t *testing.T) {
	fake := newMCPUKFakeAdmin(t, func(w http.ResponseWriter, r *http.Request, _ []byte) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet:
			_, _ = io.WriteString(w, `{"items":[]}`)
		case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/rotate"):
			_, _ = io.WriteString(w, `{"key":{"keyId":"mcpk_2"},"secret":"mcm_rot","oldKey":{"keyId":"mcpk_1"}}`)
		case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/revoke"):
			_, _ = io.WriteString(w, `{"key":{"keyId":"mcpk_1"}}`)
		case r.Method == http.MethodPost:
			w.WriteHeader(http.StatusCreated)
			_, _ = io.WriteString(w, `{"key":{"keyId":"mcpk_1"},"secret":"mcm_once"}`)
		default:
			_, _ = io.WriteString(w, `{"key":{"keyId":"mcpk_1"}}`)
		}
	})
	e := newMCPUKEngine(fake.srv.URL, "svc-admin-key", 2000)

	reqs := []struct{ method, path, body string }{
		{http.MethodGet, "/settings/mcp/api-keys?uid=999&ownerUid=999&boundUid=999", ""},
		{http.MethodPost, "/settings/mcp/api-keys?uid=999", `{"uid":999,"ownerUid":"999","boundUid":"999","name":"mine"}`},
		{http.MethodPatch, "/settings/mcp/api-keys/mcpk_1?uid=999", `{"name":"renamed","uid":999,"ownerUid":"999"}`},
		{http.MethodPost, "/settings/mcp/api-keys/mcpk_1/rotate?uid=999", `{"uid":999,"ownerUid":"999"}`},
		{http.MethodPost, "/settings/mcp/api-keys/mcpk_1/revoke?uid=999", `{"uid":999,"ownerUid":"999","reason":"x"}`},
	}
	for _, r := range reqs {
		w := mcpUKRequest(e, r.method, r.path, "7", r.body)
		if w.Code < 200 || w.Code >= 300 {
			t.Fatalf("%s %s = %d, want 2xx (body %s)", r.method, r.path, w.Code, w.Body.String())
		}
	}
	for i, call := range fake.snapshot() {
		if call.Path != "/internal/mcp-keys/user/7" && !strings.HasPrefix(call.Path, "/internal/mcp-keys/user/7/") {
			t.Errorf("call %d path = %q, want uid 7 from X-Uid only", i, call.Path)
		}
		if strings.Contains(call.Path, "999") {
			t.Errorf("call %d leaked uid 999 into path %q", i, call.Path)
		}
	}

	before := fake.count()
	badUIDs := []string{"", "abc", "0", "-3", "7.5", "  "}
	paths := []struct{ method, path, body string }{
		{http.MethodGet, "/settings/mcp/api-keys", ""},
		{http.MethodPost, "/settings/mcp/api-keys", `{"name":"x"}`},
		{http.MethodPatch, "/settings/mcp/api-keys/mcpk_1", `{"name":"x"}`},
		{http.MethodPost, "/settings/mcp/api-keys/mcpk_1/rotate", `{}`},
		{http.MethodPost, "/settings/mcp/api-keys/mcpk_1/revoke", `{}`},
	}
	for _, uid := range badUIDs {
		for _, p := range paths {
			w := mcpUKRequest(e, p.method, p.path, uid, p.body)
			if w.Code != http.StatusUnauthorized {
				t.Errorf("X-Uid %q %s %s = %d, want 401 (body %s)", uid, p.method, p.path, w.Code, w.Body.String())
			}
			if mcpUKDetail(t, w.Body.Bytes()) == "" {
				t.Errorf("X-Uid %q %s %s: empty detail", uid, p.method, p.path)
			}
		}
	}
	if got := fake.count(); got != before {
		t.Fatalf("invalid X-Uid reached app-admin %d times", got-before)
	}
}

// TestUserMCPKeysBodyWhitelist proves only the documented fields reach
// app-admin; privilege fields (callerType/boundUid/ownerUid/uid/status/...)
// and arbitrary unknown fields are dropped, and malformed JSON is a local 400.
func TestUserMCPKeysBodyWhitelist(t *testing.T) {
	fake := newMCPUKFakeAdmin(t, func(w http.ResponseWriter, r *http.Request, _ []byte) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/rotate"):
			_, _ = io.WriteString(w, `{"key":{},"secret":"mcm_r","oldKey":{}}`)
		case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/revoke"):
			_, _ = io.WriteString(w, `{"key":{}}`)
		case r.Method == http.MethodPost:
			w.WriteHeader(http.StatusCreated)
			_, _ = io.WriteString(w, `{"key":{},"secret":"mcm_c"}`)
		default:
			_, _ = io.WriteString(w, `{"key":{}}`)
		}
	})
	e := newMCPUKEngine(fake.srv.URL, "svc-admin-key", 2000)

	cases := []struct {
		name, method, path, body string
		wantStatus               int
		wantForward              string
	}{
		{
			"create drops privilege fields",
			http.MethodPost, "/settings/mcp/api-keys",
			`{"name":"laptop","allowedTools":["note_list","board_list"],"expiresAt":"2027-01-02T00:00:00Z","callerType":"service","callerName":"svc","boundUid":"999","ownerUid":"999","uid":999,"status":"active","keyId":"mcpk_injected","secret":"mcm_injected","createdBy":"someone","unknown":true}`,
			http.StatusCreated,
			`{"name":"laptop","allowedTools":["note_list","board_list"],"expiresAt":"2027-01-02T00:00:00Z"}`,
		},
		{
			"patch keeps allowed fields and null expiry",
			http.MethodPatch, "/settings/mcp/api-keys/mcpk_abc",
			`{"name":"n","allowedTools":[],"expiresAt":null,"callerType":"service","boundUid":"999","ownerUid":"999","uid":999}`,
			http.StatusOK,
			`{"name":"n","allowedTools":[],"expiresAt":null}`,
		},
		{
			"patch only forwards present fields",
			http.MethodPatch, "/settings/mcp/api-keys/mcpk_abc",
			`{"name":"only","boundUid":"999","ownerUid":"999"}`,
			http.StatusOK,
			`{"name":"only"}`,
		},
		{
			"rotate only forwards graceSeconds",
			http.MethodPost, "/settings/mcp/api-keys/mcpk_abc/rotate",
			`{"graceSeconds":45,"callerType":"service","boundUid":"999","ownerUid":"999","uid":999,"name":"x"}`,
			http.StatusOK,
			`{"graceSeconds":45}`,
		},
		{
			"rotate without body sends empty object",
			http.MethodPost, "/settings/mcp/api-keys/mcpk_abc/rotate", "",
			http.StatusOK, `{}`,
		},
		{
			"rotate null body sends empty object",
			http.MethodPost, "/settings/mcp/api-keys/mcpk_abc/rotate", "null",
			http.StatusOK, `{}`,
		},
		{
			"revoke only forwards reason",
			http.MethodPost, "/settings/mcp/api-keys/mcpk_abc/revoke",
			`{"reason":"compromised","callerType":"service","boundUid":"999","ownerUid":"999","uid":999}`,
			http.StatusOK, `{"reason":"compromised"}`,
		},
		{
			"revoke without body sends empty object",
			http.MethodPost, "/settings/mcp/api-keys/mcpk_abc/revoke", "",
			http.StatusOK, `{}`,
		},
	}
	for i, tc := range cases {
		w := mcpUKRequest(e, tc.method, tc.path, "42", tc.body)
		if w.Code != tc.wantStatus {
			t.Fatalf("%s: status = %d, want %d (body %s)", tc.name, w.Code, tc.wantStatus, w.Body.String())
		}
		calls := fake.snapshot()
		if len(calls) != i+1 {
			t.Fatalf("%s: got %d calls, want %d", tc.name, len(calls), i+1)
		}
		mcpUKJSONEqual(t, calls[i].Body, tc.wantForward)
	}

	before := fake.count()
	badBodies := []string{"{", "[]", `"x"`, "123", "true", "null"}
	for _, body := range badBodies {
		for _, p := range []struct{ method, path string }{
			{http.MethodPost, "/settings/mcp/api-keys"},
			{http.MethodPatch, "/settings/mcp/api-keys/mcpk_abc"},
		} {
			w := mcpUKRequest(e, p.method, p.path, "42", body)
			if w.Code != http.StatusBadRequest {
				t.Errorf("%s %s body %q = %d, want 400 (body %s)", p.method, p.path, body, w.Code, w.Body.String())
			}
		}
	}
	for _, body := range []string{"{", "[]", `"x"`, "123", "true"} {
		for _, path := range []string{"/settings/mcp/api-keys/mcpk_abc/rotate", "/settings/mcp/api-keys/mcpk_abc/revoke"} {
			w := mcpUKRequest(e, http.MethodPost, path, "42", body)
			if w.Code != http.StatusBadRequest {
				t.Errorf("POST %s body %q = %d, want 400 (body %s)", path, body, w.Code, w.Body.String())
			}
		}
	}
	if got := fake.count(); got != before {
		t.Fatalf("malformed JSON reached app-admin %d times", got-before)
	}
}

// TestUserMCPKeysUpstreamErrorsPassthrough pins the pass-through contract for
// app-admin 4xx/503 errors: the HTTP status and {"detail"} reach the caller.
func TestUserMCPKeysUpstreamErrorsPassthrough(t *testing.T) {
	cases := []struct {
		name, method, path, body string
		status                   int
		detail                   string
	}{
		{"create validation 400", http.MethodPost, "/settings/mcp/api-keys", `{"name":""}`, http.StatusBadRequest, "name is required"},
		// Upstream 401 means the app-user<->app-admin management credential is
		// wrong, not that the user's session expired; map it to 503 so the
		// browser does not clear the user's session.
		{"list internal auth failure 401", http.MethodGet, "/settings/mcp/api-keys", "", http.StatusServiceUnavailable, "MCP 个人访问密钥服务认证失败，请检查服务端配置"},
		{"patch forbidden 403", http.MethodPatch, "/settings/mcp/api-keys/mcpk_abc", `{"name":"x"}`, http.StatusForbidden, "forbidden"},
		{"list not found 404", http.MethodGet, "/settings/mcp/api-keys", "", http.StatusNotFound, "MCP API key not found"},
		{"revoke conflict 409", http.MethodPost, "/settings/mcp/api-keys/mcpk_abc/revoke", `{}`, http.StatusConflict, "MCP API key is already revoked"},
		{"rotate unavailable 503", http.MethodPost, "/settings/mcp/api-keys/mcpk_abc/rotate", `{}`, http.StatusServiceUnavailable, "MCP key rotation temporarily unavailable"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			fake := newMCPUKFakeAdmin(t, func(w http.ResponseWriter, r *http.Request, _ []byte) {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(tc.status)
				_ = json.NewEncoder(w).Encode(map[string]string{"detail": tc.detail})
			})
			e := newMCPUKEngine(fake.srv.URL, "svc-admin-key", 2000)
			w := mcpUKRequest(e, tc.method, tc.path, "42", tc.body)
			if w.Code != tc.status {
				t.Fatalf("status = %d, want %d (body %s)", w.Code, tc.status, w.Body.String())
			}
			if got := mcpUKDetail(t, w.Body.Bytes()); got != tc.detail {
				t.Fatalf("detail = %q, want %q", got, tc.detail)
			}
			if cc := w.Header().Get("Cache-Control"); !strings.Contains(cc, "no-store") {
				t.Errorf("Cache-Control = %q, want no-store on error", cc)
			}
			if fake.count() != 1 {
				t.Errorf("app-admin calls = %d, want 1", fake.count())
			}
		})
	}
}

// TestUserMCPKeysUpstreamMalformedResponses pins the 503 mapping for non-JSON
// errors, non-JSON/unexpected success bodies and unexpected 5xx details.
func TestUserMCPKeysUpstreamMalformedResponses(t *testing.T) {
	unavailable := settingsservice.ErrUserMCPKeysUnavailable.Error()
	cases := []struct {
		name       string
		status     int
		body       string
		wantStatus int
		wantDetail string
	}{
		{"json object without detail falls back by status", 404, `{}`, 404, "MCP 个人访问密钥不存在"},
		{"non-string detail falls back", 400, `{"detail":123}`, 400, "请求参数不合法"},
		{"html 502 becomes 503", 502, `<html>bad gateway</html>`, 503, unavailable},
		{"html 503 becomes 503 chinese", 503, `<html>unavailable</html>`, 503, unavailable},
		{"500 detail is not exposed", 500, `{"detail":"internal stack mcm_leaked"}`, 503, unavailable},
		{"200 non-json success becomes 503", 200, `not json`, 503, unavailable},
		{"200 json array success becomes 503", 200, `[]`, 503, unavailable},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			fake := newMCPUKFakeAdmin(t, func(w http.ResponseWriter, r *http.Request, _ []byte) {
				w.WriteHeader(tc.status)
				_, _ = io.WriteString(w, tc.body)
			})
			e := newMCPUKEngine(fake.srv.URL, "svc-admin-key", 2000)
			w := mcpUKRequest(e, http.MethodGet, "/settings/mcp/api-keys", "42", "")
			if w.Code != tc.wantStatus {
				t.Fatalf("status = %d, want %d (body %s)", w.Code, tc.wantStatus, w.Body.String())
			}
			if got := mcpUKDetail(t, w.Body.Bytes()); got != tc.wantDetail {
				t.Fatalf("detail = %q, want %q", got, tc.wantDetail)
			}
			if strings.Contains(w.Body.String(), "mcm_leaked") {
				t.Errorf("upstream 500 detail leaked to caller: %s", w.Body.String())
			}
		})
	}
}

// TestUserMCPKeysDisabled pins the fail-closed 503 when admin_key or the base
// URL is empty (or the service is not wired): all five routes answer the
// recognizable Chinese detail and app-admin is never contacted.
func TestUserMCPKeysDisabled(t *testing.T) {
	fake := newMCPUKFakeAdmin(t, func(w http.ResponseWriter, r *http.Request, _ []byte) {
		t.Errorf("disabled feature must not call app-admin: %s %s", r.Method, r.URL.Path)
		w.WriteHeader(http.StatusInternalServerError)
	})
	engines := []struct {
		name string
		h    http.Handler
	}{
		{"empty admin key", newMCPUKEngine(fake.srv.URL, "", 2000)},
		{"whitespace admin key", newMCPUKEngine(fake.srv.URL, "   ", 2000)},
		{"empty base url", newMCPUKEngine("", "svc-admin-key", 2000)},
		{"no service wired", settingsrouter.New(settingsrouter.Deps{Cfg: &config.SettingsConfig{}})},
	}
	reqs := []struct{ method, path, body string }{
		{http.MethodGet, "/settings/mcp/api-keys", ""},
		{http.MethodPost, "/settings/mcp/api-keys", `{"name":"x"}`},
		{http.MethodPatch, "/settings/mcp/api-keys/mcpk_abc", `{"name":"x"}`},
		{http.MethodPost, "/settings/mcp/api-keys/mcpk_abc/rotate", `{}`},
		{http.MethodPost, "/settings/mcp/api-keys/mcpk_abc/revoke", `{}`},
	}
	for _, eng := range engines {
		for _, r := range reqs {
			w := mcpUKRequest(eng.h, r.method, r.path, "42", r.body)
			if w.Code != http.StatusServiceUnavailable {
				t.Errorf("%s: %s %s = %d, want 503 (body %s)", eng.name, r.method, r.path, w.Code, w.Body.String())
				continue
			}
			if got := mcpUKDetail(t, w.Body.Bytes()); got != "MCP 个人访问密钥功能未启用" {
				t.Errorf("%s: %s %s detail = %q, want disabled detail", eng.name, r.method, r.path, got)
			}
		}
	}
	if fake.count() != 0 {
		t.Fatalf("disabled feature called app-admin %d times", fake.count())
	}
}

// TestUserMCPKeysKeyIDValidation pins the keyId character allow-list: only
// [A-Za-z0-9_.-] (and not "." / ".." / overlong) may become a URL segment.
func TestUserMCPKeysKeyIDValidation(t *testing.T) {
	fake := newMCPUKFakeAdmin(t, func(w http.ResponseWriter, r *http.Request, _ []byte) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case strings.HasSuffix(r.URL.Path, "/rotate"):
			_, _ = io.WriteString(w, `{"key":{"keyId":"mcpk_v"},"secret":"mcm_s","oldKey":{}}`)
		case strings.HasSuffix(r.URL.Path, "/revoke"):
			_, _ = io.WriteString(w, `{"key":{"keyId":"mcpk_v"}}`)
		default:
			_, _ = io.WriteString(w, `{"key":{"keyId":"mcpk_v"}}`)
		}
	})
	e := newMCPUKEngine(fake.srv.URL, "svc-admin-key", 2000)

	badIDs := []string{"bad$id", "bad id", "bad;id", "bad:id", "bad*id", "bad?id", "bad#id", ".", "..", strings.Repeat("a", 129), "mcpk_abc/def"}
	for _, id := range badIDs {
		rawSlash := id == "mcpk_abc/def"
		for _, op := range []struct{ method, suffix, body string }{
			{http.MethodPatch, "", `{"name":"x"}`},
			{http.MethodPost, "/rotate", `{}`},
			{http.MethodPost, "/revoke", `{}`},
		} {
			path := "/settings/mcp/api-keys/" + url.PathEscape(id) + op.suffix
			if rawSlash {
				path = "/settings/mcp/api-keys/" + id + op.suffix
			}
			w := mcpUKRequest(e, op.method, path, "42", op.body)
			if rawSlash {
				if w.Code != http.StatusNotFound && w.Code != http.StatusBadRequest {
					t.Errorf("keyId %q %s: status = %d, want 400/404", id, op.method, w.Code)
				}
				continue
			}
			if w.Code != http.StatusBadRequest {
				t.Errorf("keyId %q %s: status = %d, want 400 (body %s)", id, op.method, w.Code, w.Body.String())
			}
		}
	}
	if fake.count() != 0 {
		t.Fatalf("invalid keyId reached app-admin %d times", fake.count())
	}

	for _, id := range []string{"mcpk_A.b-1", "ABC_123-xyz.9"} {
		w := mcpUKRequest(e, http.MethodPatch, "/settings/mcp/api-keys/"+id, "42", `{"name":"ok"}`)
		if w.Code != http.StatusOK {
			t.Fatalf("valid keyId %q: status = %d, want 200 (body %s)", id, w.Code, w.Body.String())
		}
	}
	calls := fake.snapshot()
	if len(calls) != 2 || calls[0].Path != "/internal/mcp-keys/user/42/mcpk_A.b-1" || calls[1].Path != "/internal/mcp-keys/user/42/ABC_123-xyz.9" {
		t.Fatalf("valid keyId calls = %+v", calls)
	}
}

// TestUserMCPKeysUpstreamUnavailable pins the 503 Chinese detail for network
// failures, timeouts and an unusable admin base URL.
func TestUserMCPKeysUpstreamUnavailable(t *testing.T) {
	unavailable := settingsservice.ErrUserMCPKeysUnavailable.Error()

	t.Run("network error to 503", func(t *testing.T) {
		dead := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {}))
		base := dead.URL
		dead.Close()
		e := newMCPUKEngine(base, "svc-admin-key", 2000)
		w := mcpUKRequest(e, http.MethodGet, "/settings/mcp/api-keys", "42", "")
		if w.Code != http.StatusServiceUnavailable {
			t.Fatalf("status = %d, want 503 (body %s)", w.Code, w.Body.String())
		}
		if got := mcpUKDetail(t, w.Body.Bytes()); got != unavailable {
			t.Fatalf("detail = %q, want %q", got, unavailable)
		}
	})

	t.Run("timeout to 503", func(t *testing.T) {
		fake := newMCPUKFakeAdmin(t, func(w http.ResponseWriter, r *http.Request, _ []byte) {
			time.Sleep(300 * time.Millisecond)
			w.WriteHeader(http.StatusOK)
			_, _ = io.WriteString(w, `{"items":[]}`)
		})
		e := newMCPUKEngine(fake.srv.URL, "svc-admin-key", 50)
		start := time.Now()
		w := mcpUKRequest(e, http.MethodGet, "/settings/mcp/api-keys", "42", "")
		if w.Code != http.StatusServiceUnavailable {
			t.Fatalf("status = %d, want 503 (body %s)", w.Code, w.Body.String())
		}
		if got := mcpUKDetail(t, w.Body.Bytes()); got != unavailable {
			t.Fatalf("detail = %q, want %q", got, unavailable)
		}
		if elapsed := time.Since(start); elapsed > 2*time.Second {
			t.Fatalf("timeout path took %s, want < 2s", elapsed)
		}
	})

	t.Run("bad base url to 503", func(t *testing.T) {
		e := newMCPUKEngine("://not-a-url", "svc-admin-key", 1000)
		w := mcpUKRequest(e, http.MethodGet, "/settings/mcp/api-keys", "42", "")
		if w.Code != http.StatusServiceUnavailable {
			t.Fatalf("status = %d, want 503 (body %s)", w.Code, w.Body.String())
		}
		if got := mcpUKDetail(t, w.Body.Bytes()); got != unavailable {
			t.Fatalf("detail = %q, want %q", got, unavailable)
		}
	})
}

// TestUserMCPKeysSecretsNeverLogged guards the logging constraint: neither the
// admin internal key nor a one-time raw secret may appear in application logs
// on success or failure paths.
func TestUserMCPKeysSecretsNeverLogged(t *testing.T) {
	var buf bytes.Buffer
	old := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&buf, nil)))
	t.Cleanup(func() { slog.SetDefault(old) })

	fake := newMCPUKFakeAdmin(t, func(w http.ResponseWriter, r *http.Request, _ []byte) {
		w.Header().Set("Content-Type", "application/json")
		if r.Method == http.MethodPost {
			w.WriteHeader(http.StatusCreated)
			_, _ = io.WriteString(w, `{"key":{"keyId":"mcpk_1"},"secret":"mcm_super_secret_value"}`)
			return
		}
		_, _ = io.WriteString(w, `{"items":[]}`)
	})
	e := newMCPUKEngine(fake.srv.URL, "svc-admin-key", 2000)
	w := mcpUKRequest(e, http.MethodPost, "/settings/mcp/api-keys", "42", `{"name":"laptop"}`)
	if w.Code != http.StatusCreated {
		t.Fatalf("create status = %d, want 201 (body %s)", w.Code, w.Body.String())
	}
	if !strings.Contains(w.Body.String(), "mcm_super_secret_value") {
		t.Fatalf("create response must carry the one-time secret")
	}

	failFake := newMCPUKFakeAdmin(t, func(w http.ResponseWriter, r *http.Request, _ []byte) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusServiceUnavailable)
		_, _ = io.WriteString(w, `{"detail":"token mcm_super_secret_value svc-admin-key"}`)
	})
	failEngine := newMCPUKEngine(failFake.srv.URL, "svc-admin-key", 2000)
	w = mcpUKRequest(failEngine, http.MethodGet, "/settings/mcp/api-keys", "42", "")
	if w.Code != http.StatusServiceUnavailable {
		t.Fatalf("upstream 503 status = %d, want 503 (body %s)", w.Code, w.Body.String())
	}

	logs := buf.String()
	for _, secret := range []string{"svc-admin-key", "mcm_super_secret_value", "X-Internal-Key"} {
		if strings.Contains(logs, secret) {
			t.Errorf("logs leaked %q:\n%s", secret, logs)
		}
	}
}

// TestUserMCPKeysConfig pins the settings.user_mcp_keys defaults and the three
// APPSETTINGS__USER_MCP_KEYS__* environment overrides.
func TestUserMCPKeysConfig(t *testing.T) {
	for _, env := range []string{
		"APPSETTINGS__USER_MCP_KEYS__ADMIN_BASE_URL",
		"APPSETTINGS__USER_MCP_KEYS__ADMIN_KEY",
		"APPSETTINGS__USER_MCP_KEYS__TIMEOUT_MS",
	} {
		t.Setenv(env, "")
	}
	cfg, err := config.Load()
	if err != nil {
		t.Fatalf("load config: %v", err)
	}
	got := cfg.Settings.UserMCPKeys
	if got.AdminBaseURL != "https://app-admin-api:8016" {
		t.Errorf("default admin_base_url = %q, want https://app-admin-api:8016 (compose TLS default)", got.AdminBaseURL)
	}
	if got.AdminKey != "" {
		t.Errorf("default admin_key = %q, want empty", got.AdminKey)
	}
	if got.TimeoutMs != 5000 {
		t.Errorf("default timeout_ms = %d, want 5000", got.TimeoutMs)
	}

	t.Setenv("APPSETTINGS__USER_MCP_KEYS__ADMIN_BASE_URL", "http://admin.test:9000/")
	t.Setenv("APPSETTINGS__USER_MCP_KEYS__ADMIN_KEY", "svc-admin-key")
	t.Setenv("APPSETTINGS__USER_MCP_KEYS__TIMEOUT_MS", "1234")
	cfg, err = config.Load()
	if err != nil {
		t.Fatalf("load config with env: %v", err)
	}
	got = cfg.Settings.UserMCPKeys
	if got.AdminBaseURL != "http://admin.test:9000/" {
		t.Errorf("env admin_base_url = %q", got.AdminBaseURL)
	}
	if got.AdminKey != "svc-admin-key" {
		t.Errorf("env admin_key = %q", got.AdminKey)
	}
	if got.TimeoutMs != 1234 {
		t.Errorf("env timeout_ms = %d, want 1234", got.TimeoutMs)
	}
}
