package tests

// app-admin package search/version proxy tests: the install dialog's PyPI
// discovery endpoints (app-go/app-sandbox/README.md) are viewer-readable,
// forward only the whitelisted query params, pass the upstream body through
// byte for byte and preserve the control plane's 4xx {detail} / 5xx mapping.

import (
	"net/http"
	"net/url"
	"strings"
	"testing"

	"app-admin/internal/integration/sandbox"
)

// ── client: request shape ────────────────────────────────────────────

func TestSandboxClientPackageSearchAndVersions(t *testing.T) {
	srv, calls := newSandboxAdminUpstream(t, http.StatusOK,
		`{"items":[{"name":"numpy"}],"query":"num","total":1,"index_ready":true}`)
	client := sandbox.NewClient(srv.URL, "t")

	if _, err := client.PackageSearch(t.Context(), url.Values{"q": {"num"}, "limit": {"10"}}); err != nil {
		t.Fatalf("PackageSearch: %v", err)
	}
	if _, err := client.PackageVersions(t.Context(), " numpy "); err != nil {
		t.Fatalf("PackageVersions: %v", err)
	}

	got := calls()
	if len(got) != 2 {
		t.Fatalf("expected 2 upstream calls, got %d: %+v", len(got), got)
	}
	if got[0].Method != http.MethodGet || got[0].Path != "/internal/admin/packages/search" {
		t.Fatalf("search request = %s %s", got[0].Method, got[0].Path)
	}
	searchQuery, err := url.ParseQuery(got[0].RawQuery)
	if err != nil {
		t.Fatalf("parse search query: %v", err)
	}
	if searchQuery.Get("q") != "num" || searchQuery.Get("limit") != "10" {
		t.Fatalf("search query passthrough = %q", got[0].RawQuery)
	}
	if got[1].Method != http.MethodGet || got[1].Path != "/internal/admin/packages/versions" {
		t.Fatalf("versions request = %s %s", got[1].Method, got[1].Path)
	}
	versionQuery, err := url.ParseQuery(got[1].RawQuery)
	if err != nil {
		t.Fatalf("parse versions query: %v", err)
	}
	if versionQuery.Get("name") != "numpy" {
		t.Fatalf("versions name must be trimmed and forwarded, got %q", got[1].RawQuery)
	}
	for _, call := range got {
		if call.Token != "t" || call.Accept != "application/json" {
			t.Fatalf("unexpected headers: %+v", call)
		}
	}
}

// ── router: viewer reads + pass-through ──────────────────────────────

func TestSandboxPackageSearchRoutes(t *testing.T) {
	searchPayload := `{"items":[{"name":"numba"},{"name":"numpy"}],"query":"num","total":2,"index_ready":true}`
	versionsPayload := `{"name":"numpy","latest_version":"2.0.0","summary":"array computing","versions":["2.0.0","1.9.9"]}`
	up := newScriptedUpstream(t, scriptedReply{status: http.StatusOK, body: searchPayload}, map[string]scriptedReply{
		"GET /internal/admin/packages/versions": {status: http.StatusOK, body: versionsPayload},
	})
	svc, rows := wiredScripted(t, up)
	e := sandboxTestEngine(t, svc)

	rec := doRequest(e, http.MethodGet, "/api/sandbox/packages/search?q=num&limit=10", "viewer", "")
	if rec.Code != http.StatusOK || rec.Body.String() != searchPayload {
		t.Fatalf("viewer search = %d %s, want the upstream body verbatim", rec.Code, rec.Body.String())
	}
	rec = doRequest(e, http.MethodGet, "/api/sandbox/packages/versions?name=numpy", "viewer", "")
	if rec.Code != http.StatusOK || rec.Body.String() != versionsPayload {
		t.Fatalf("viewer versions = %d %s", rec.Code, rec.Body.String())
	}

	calls := up.recorded()
	if len(calls) != 2 {
		t.Fatalf("expected 2 upstream calls, got %+v", calls)
	}
	if calls[0].Path != "/internal/admin/packages/search" {
		t.Fatalf("search must proxy /internal/admin/packages/search, got %s", calls[0].Path)
	}
	if got := queryValue(calls[0].RawQuery, "q"); got != "num" {
		t.Fatalf("q must be forwarded, got %q", got)
	}
	if got := queryValue(calls[0].RawQuery, "limit"); got != "10" {
		t.Fatalf("limit must be forwarded, got %q", got)
	}
	if calls[1].Path != "/internal/admin/packages/versions" ||
		queryValue(calls[1].RawQuery, "name") != "numpy" {
		t.Fatalf("versions proxy = %s?%s", calls[1].Path, calls[1].RawQuery)
	}
	if len(*rows) != 0 {
		t.Fatalf("reads must not write an audit row: %+v", *rows)
	}
}

// Only q/limit are forwarded: unrelated query params never leak upstream (the
// control plane would otherwise silently ignore or misinterpret them).
func TestSandboxPackageSearchForwardsOnlyWhitelistedParams(t *testing.T) {
	up := newScriptedUpstream(t, scriptedReply{status: http.StatusOK, body: `{"items":[]}`}, nil)
	svc, _ := wiredScripted(t, up)
	e := sandboxTestEngine(t, svc)

	rec := doRequest(e, http.MethodGet,
		"/api/sandbox/packages/search?q=num&limit=5&page=2&sort=name", "viewer", "")
	if rec.Code != http.StatusOK {
		t.Fatalf("search = %d body=%s", rec.Code, rec.Body.String())
	}
	calls := up.recorded()
	if len(calls) != 1 {
		t.Fatalf("calls = %+v", calls)
	}
	if got := queryValue(calls[0].RawQuery, "page"); got != "" {
		t.Fatalf("non-whitelisted page leaked upstream: %q", got)
	}
	if got := queryValue(calls[0].RawQuery, "sort"); got != "" {
		t.Fatalf("non-whitelisted sort leaked upstream: %q", got)
	}
}

// ── upstream errors ──────────────────────────────────────────────────

// The control plane validates q/limit/name; its Chinese 400 is echoed verbatim
// so the dialog shows the exact reason (the proxy adds no second validation).
func TestSandboxPackageSearchUpstreamValidationEcho(t *testing.T) {
	cases := []struct {
		name, path, detail string
	}{
		{"short query", "/api/sandbox/packages/search?q=a", "q 必须是 2..64 字符的搜索关键词"},
		{"bad limit", "/api/sandbox/packages/search?q=num&limit=50", "limit 必须是 1..20 的整数"},
		{"bad name", "/api/sandbox/packages/versions?name=-numpy", "name 必须是合法包名"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			up := newScriptedUpstream(t, scriptedReply{
				status: http.StatusBadRequest,
				body:   `{"detail":"` + tc.detail + `"}`,
			}, nil)
			svc, _ := wiredScripted(t, up)
			e := sandboxTestEngine(t, svc)
			rec := doRequest(e, http.MethodGet, tc.path, "viewer", "")
			if rec.Code != http.StatusBadRequest || rec.Body.String() != `{"detail":"`+tc.detail+`"}` {
				t.Fatalf("upstream 400 must be echoed, got %d %s", rec.Code, rec.Body.String())
			}
		})
	}
}

// 5xx / unreachable upstream folds into the opaque 502 (the console shows
// "sandbox 服务不可用"; the cause stays in the service logs).
func TestSandboxPackageSearchUpstreamFailureIs502(t *testing.T) {
	up := newScriptedUpstream(t, scriptedReply{status: http.StatusServiceUnavailable, body: `{"detail":"index down"}`}, nil)
	svc, _ := wiredScripted(t, up)
	e := sandboxTestEngine(t, svc)

	for _, path := range []string{
		"/api/sandbox/packages/search?q=num",
		"/api/sandbox/packages/versions?name=numpy",
	} {
		rec := doRequest(e, http.MethodGet, path, "viewer", "")
		if rec.Code != http.StatusBadGateway || !strings.Contains(rec.Body.String(), "sandbox 服务不可用") {
			t.Fatalf("%s: upstream 5xx must map to 502, got %d %s", path, rec.Code, rec.Body.String())
		}
	}
}
