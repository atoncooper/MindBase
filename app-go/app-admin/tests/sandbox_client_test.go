package tests

// Black-box tests for the app-sandbox admin-plane client that now lives in
// app-admin/internal/integration/sandbox. The httptest upstream pins the wire
// contract: /internal/admin prefix, X-Admin-Token header, query/body
// pass-through, empty 2xx bodies, 4xx {detail} echo, 5xx/401/403/transport/
// malformed-payload folding into ErrUnavailable, and path escaping.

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

	"app-admin/internal/integration/sandbox"
)

// sandboxClientCall is one request the fake app-sandbox admin API received.
type sandboxClientCall struct {
	Method      string
	Path        string
	RequestURI  string
	RawQuery    string
	Body        string
	Token       string
	RequestID   string
	Accept      string
	ContentType string
}

// newSandboxAdminUpstream starts a fake app-sandbox /internal/admin API with
// one canned status/body and records every call.
func newSandboxAdminUpstream(t *testing.T, status int, body string) (*httptest.Server, func() []sandboxClientCall) {
	t.Helper()
	var mu sync.Mutex
	var calls []sandboxClientCall
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		mu.Lock()
		calls = append(calls, sandboxClientCall{
			Method:      r.Method,
			Path:        r.URL.Path,
			RequestURI:  r.RequestURI,
			RawQuery:    r.URL.RawQuery,
			Body:        string(raw),
			Token:       r.Header.Get("X-Admin-Token"),
			RequestID:   r.Header.Get("X-Request-Id"),
			Accept:      r.Header.Get("Accept"),
			ContentType: r.Header.Get("Content-Type"),
		})
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_, _ = w.Write([]byte(body))
	}))
	t.Cleanup(srv.Close)
	return srv, func() []sandboxClientCall {
		mu.Lock()
		defer mu.Unlock()
		return append([]sandboxClientCall(nil), calls...)
	}
}

func TestSandboxClientEnabled(t *testing.T) {
	cases := []struct {
		base, token string
		want        bool
	}{
		{"http://app-sandbox:8017", "t", true},
		{"", "t", false},
		{"http://app-sandbox:8017", "", false},
		{"", "", false},
	}
	for _, tc := range cases {
		if got := sandbox.NewClient(tc.base, tc.token).Enabled(); got != tc.want {
			t.Fatalf("NewClient(%q,%q).Enabled() = %v, want %v", tc.base, tc.token, got, tc.want)
		}
	}
	if (*sandbox.Client)(nil).Enabled() {
		t.Fatal("nil client must not be enabled")
	}
	// Disabled client: every call answers ErrNotConfigured (the router maps it
	// to 503 "sandbox 管理未配置").
	if _, err := sandbox.NewClient("", "").Overview(t.Context()); !errors.Is(err, sandbox.ErrNotConfigured) {
		t.Fatalf("disabled client must answer ErrNotConfigured, got %v", err)
	}
}

func TestSandboxClientReadsRequestShape(t *testing.T) {
	srv, calls := newSandboxAdminUpstream(t, http.StatusOK, `{"items":[],"total":0}`)
	client := sandbox.NewClient(srv.URL+"/", " s3cret ")

	body, err := client.Overview(t.Context())
	if err != nil {
		t.Fatalf("Overview: %v", err)
	}
	if string(body) != `{"items":[],"total":0}` {
		t.Fatalf("2xx JSON body must pass through verbatim, got %s", body)
	}
	query := url.Values{"uid": {"42"}, "status": {"failed"}, "page": {"2"}, "pageSize": {"50"}}
	if _, err := client.Executions(t.Context(), query); err != nil {
		t.Fatalf("Executions: %v", err)
	}
	if _, err := client.Execution(t.Context(), "../escape me"); err != nil {
		t.Fatalf("Execution: %v", err)
	}

	got := calls()
	if len(got) != 3 {
		t.Fatalf("expected 3 upstream calls, got %d: %+v", len(got), got)
	}
	if got[0].Method != http.MethodGet || got[0].Path != "/internal/admin/overview" {
		t.Fatalf("overview path: %s %s", got[0].Method, got[0].Path)
	}
	if got[1].Method != http.MethodGet || got[1].Path != "/internal/admin/executions" {
		t.Fatalf("executions path: %s %s", got[1].Method, got[1].Path)
	}
	parsed, err := url.ParseQuery(got[1].RawQuery)
	if err != nil {
		t.Fatalf("parse upstream query: %v", err)
	}
	for key, want := range query {
		if parsed.Get(key) != want[0] {
			t.Fatalf("query %s: want %q got %q", key, want[0], parsed.Get(key))
		}
	}
	// Opaque ids are path-escaped, never interpreted as path segments: the wire
	// RequestURI keeps %2F/%20 escaped so a "../" id cannot traverse.
	if !strings.Contains(got[2].RequestURI, "..%2Fescape%20me") {
		t.Fatalf("id must be path-escaped on the wire, got RequestURI %q", got[2].RequestURI)
	}
	for _, call := range got {
		if call.Token != "s3cret" {
			t.Fatalf("X-Admin-Token must carry the trimmed token, got %q", call.Token)
		}
		if call.Accept != "application/json" {
			t.Fatalf("Accept header: %q", call.Accept)
		}
		if call.RequestID == "" {
			t.Fatal("every upstream call must carry an X-Request-Id correlation id")
		}
	}
}

func TestSandboxClientWriteBodies(t *testing.T) {
	srv, calls := newSandboxAdminUpstream(t, http.StatusOK, `{"jobId":"j1"}`)
	client := sandbox.NewClient(srv.URL, "t")

	if _, err := client.ResolvePackages(t.Context(), []string{"requests==2.32.3", "numpy"}, "3.12"); err != nil {
		t.Fatalf("ResolvePackages: %v", err)
	}
	if _, err := client.InstallPackages(t.Context(), []string{"pandas"}, "analysis stack"); err != nil {
		t.Fatalf("InstallPackages: %v", err)
	}
	if _, err := client.RollbackPackages(t.Context(), "build-prev"); err != nil {
		t.Fatalf("RollbackPackages: %v", err)
	}
	uid := int64(42)
	if _, err := client.PurgeArtifacts(t.Context(), sandbox.ArtifactPurge{UID: &uid, Before: "2026-01-01"}); err != nil {
		t.Fatalf("PurgeArtifacts: %v", err)
	}
	if _, err := client.CancelExecution(t.Context(), "e-1"); err != nil {
		t.Fatalf("CancelExecution: %v", err)
	}
	if _, err := client.ReleaseLease(t.Context(), "l-1"); err != nil {
		t.Fatalf("ReleaseLease: %v", err)
	}

	got := calls()
	if len(got) != 6 {
		t.Fatalf("expected 6 upstream calls, got %d: %+v", len(got), got)
	}
	type resolveBody struct {
		Specs  []string `json:"specs"`
		Python string   `json:"python"`
	}
	var resolve resolveBody
	if err := json.Unmarshal([]byte(got[0].Body), &resolve); err != nil {
		t.Fatalf("resolve body JSON: %v (%s)", err, got[0].Body)
	}
	if got[0].Path != "/internal/admin/packages/resolve" || got[0].Method != http.MethodPost ||
		strings.Join(resolve.Specs, "|") != "requests==2.32.3|numpy" || resolve.Python != "3.12" {
		t.Fatalf("resolve request: %+v body=%s", got[0], got[0].Body)
	}
	if got[0].ContentType != "application/json" {
		t.Fatalf("POST body must set Content-Type: %q", got[0].ContentType)
	}
	if got[1].Path != "/internal/admin/packages/install" {
		t.Fatalf("install path: %s", got[1].Path)
	}
	if got[2].Path != "/internal/admin/packages/rollback" || got[2].Body != `{"buildId":"build-prev"}` {
		t.Fatalf("rollback body: %s %s", got[2].Path, got[2].Body)
	}
	if got[3].Path != "/internal/admin/storage/artifacts/purge" ||
		!strings.Contains(got[3].Body, `"uid":42`) || !strings.Contains(got[3].Body, `"before":"2026-01-01"`) {
		t.Fatalf("artifact purge body: %s %s", got[3].Path, got[3].Body)
	}
	if got[4].Method != http.MethodPost || got[4].Path != "/internal/admin/executions/e-1/cancel" {
		t.Fatalf("cancel request: %+v", got[4])
	}
	if got[5].Method != http.MethodDelete || got[5].Path != "/internal/admin/leases/l-1" {
		t.Fatalf("release request: %+v", got[5])
	}
}

func TestSandboxClientEmpty2xxBody(t *testing.T) {
	srv, _ := newSandboxAdminUpstream(t, http.StatusNoContent, "")
	body, err := sandbox.NewClient(srv.URL, "t").CancelExecution(t.Context(), "e-1")
	if err != nil {
		t.Fatalf("empty 2xx must be a success: %v", err)
	}
	if body != nil {
		t.Fatalf("empty 2xx must return nil body, got %s", body)
	}
}

func TestSandboxClientUpstream4xxDetailEcho(t *testing.T) {
	cases := []struct {
		status int
		body   string
		detail string
	}{
		{http.StatusNotFound, `{"detail":"执行记录不存在"}`, "执行记录不存在"},
		{http.StatusBadRequest, `{"detail":"status 取值无效"}`, "status 取值无效"},
		// Non-JSON 4xx bodies never leak upstream HTML/text into the console.
		{http.StatusConflict, "<html>proxy error</html>", "sandbox 上游拒绝请求（HTTP 409）"},
	}
	for _, tc := range cases {
		srv, _ := newSandboxAdminUpstream(t, tc.status, tc.body)
		_, err := sandbox.NewClient(srv.URL, "t").Overview(t.Context())
		var upstream *sandbox.UpstreamError
		if !errors.As(err, &upstream) {
			t.Fatalf("upstream %d must surface as *sandbox.UpstreamError, got %T %v", tc.status, err, err)
		}
		if upstream.Status != tc.status || upstream.Detail != tc.detail {
			t.Fatalf("upstream %d error shape: %+v", tc.status, upstream)
		}
	}
}

func TestSandboxClientAuthFailureFoldsIntoUnavailable(t *testing.T) {
	// 401/403 means OUR admin token is wrong; it must never reach the SPA as a
	// 401 (which would log the operator out), so the client folds it into
	// ErrUnavailable for the router's opaque 502.
	for _, status := range []int{http.StatusUnauthorized, http.StatusForbidden} {
		srv, _ := newSandboxAdminUpstream(t, status, `{"detail":"无效的 Admin Token"}`)
		_, err := sandbox.NewClient(srv.URL, "t").Overview(t.Context())
		if !errors.Is(err, sandbox.ErrUnavailable) {
			t.Fatalf("upstream %d must fold into ErrUnavailable, got %v", status, err)
		}
		var upstream *sandbox.UpstreamError
		if errors.As(err, &upstream) {
			t.Fatalf("upstream %d must not surface as UpstreamError", status)
		}
	}
}

func TestSandboxClientUpstreamFailureFolds(t *testing.T) {
	// 5xx, malformed 2xx JSON and transport failures all fold into
	// ErrUnavailable (the router answers an opaque 502).
	for _, tc := range []struct {
		status int
		body   string
	}{
		{http.StatusInternalServerError, `{"detail":"db down"}`},
		{http.StatusGatewayTimeout, `{"detail":"db down"}`},
		{http.StatusOK, "<html>gateway</html>"},
	} {
		srv, _ := newSandboxAdminUpstream(t, tc.status, tc.body)
		_, err := sandbox.NewClient(srv.URL, "t").Overview(t.Context())
		if !errors.Is(err, sandbox.ErrUnavailable) {
			t.Fatalf("status %d body %q must fold into ErrUnavailable, got %v", tc.status, tc.body, err)
		}
	}

	dead, _ := newSandboxAdminUpstream(t, http.StatusOK, "{}")
	deadURL := dead.URL
	dead.Close()
	if _, err := sandbox.NewClient(deadURL, "t").Overview(t.Context()); !errors.Is(err, sandbox.ErrUnavailable) {
		t.Fatalf("unreachable upstream must fold into ErrUnavailable, got %v", err)
	}
}
