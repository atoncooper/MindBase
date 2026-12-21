package tests

// OAuth 2.1 Resource Server tests for app-content-mcp: RFC 9728 protected
// resource metadata, OAuth Bearer access tokens alongside the API Key paths,
// WWW-Authenticate challenges, UID semantics, fail-closed introspection and
// config gating. The serve.OAuthVerifier interface is faked for most HTTP
// tests; one end-to-end test uses the real oauthverify.HTTPVerifier against a
// fake introspection endpoint, and the verifier itself is unit-tested in
// internal/oauthverify.

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"app-content-mcp/internal/bootstrap"
	"app-content-mcp/internal/config"
	"app-content-mcp/internal/keyauth"
	"app-content-mcp/internal/metrics"
	"app-content-mcp/internal/oauthverify"
	"app-content-mcp/internal/serve"
)

// testOAuthVerifier is a fake serve.OAuthVerifier. Tests set info/err and may
// inspect calls/lastRaw to prove the OAuth branch (and only it) was taken.
type testOAuthVerifier struct {
	enabled bool
	info    oauthverify.TokenInfo
	err     error
	calls   int
	lastRaw string
}

func (v *testOAuthVerifier) Enabled() bool { return v.enabled }

func (v *testOAuthVerifier) Verify(_ context.Context, rawToken string) (oauthverify.TokenInfo, error) {
	v.calls++
	v.lastRaw = rawToken
	return v.info, v.err
}

func oauthTestConfig() config.OAuthConfig {
	return config.OAuthConfig{
		Issuer:              "https://issuer.test",
		ResourceURL:         "https://mcp.test/mindbase/api/v1/mcp",
		ResourceMetadataURL: "https://mcp.test/.well-known/oauth-protected-resource",
		IntrospectionURL:    "http://127.0.0.1:1/oauth/introspect",
		ClientID:            "mcp-resource-server",
		ClientSecret:        "oauth-test-client-secret",
		CacheTTL:            15 * time.Second,
		NegativeCacheTTL:    5 * time.Second,
		Timeout:             2 * time.Second,
	}
}

func validOAuthInfo() oauthverify.TokenInfo {
	return oauthverify.TokenInfo{
		Valid:        true,
		UID:          42,
		Subject:      "42",
		ClientID:     "partner-acme",
		ClientName:   "Partner Acme",
		JTI:          "mbo_tok_abc",
		GrantType:    "authorization_code",
		ExpiresAt:    time.Now().Add(time.Hour).UTC().Truncate(time.Second),
		AllowedTools: []string{"list_notes", "list_boards"},
	}
}

// oauthHandlerConfig is handlerTestConfig without static credentials, with OAuth
// enabled and with generous rate limits so multi-request tests never hit 429.
func oauthHandlerConfig() *config.Config {
	cfg := handlerTestConfig(metrics.New())
	cfg.Server.AuthToken = ""
	cfg.Server.ServiceAPIKey = ""
	cfg.Server.RateLimitRPS = 1000
	cfg.Server.RateLimitBurst = 1000
	cfg.OAuth = oauthTestConfig()
	return cfg
}

func startOAuthServerFull(t *testing.T, cfg *config.Config, keyVerifier serve.KeyVerifier, oauthVerifier serve.OAuthVerifier) *httptest.Server {
	t.Helper()
	ts := httptest.NewServer(serve.NewHandlerWithVerifier(cfg, bootstrap.NewServer(cfg), keyVerifier, oauthVerifier))
	t.Cleanup(ts.Close)
	return ts
}

func startOAuthServer(t *testing.T, cfg *config.Config, oauthVerifier serve.OAuthVerifier) *httptest.Server {
	t.Helper()
	return startOAuthServerFull(t, cfg, nil, oauthVerifier)
}

func oauthPostMCP(t *testing.T, baseURL string, headers map[string]string) (*http.Response, string) {
	t.Helper()
	req, err := http.NewRequest(http.MethodPost, baseURL+"/mcp", strings.NewReader("{}"))
	if err != nil {
		t.Fatalf("new /mcp request: %v", err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json, text/event-stream")
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("POST /mcp: %v", err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	return resp, string(raw)
}

type protectedResourceDoc struct {
	Resource               string   `json:"resource"`
	AuthorizationServers   []string `json:"authorization_servers"`
	ScopesSupported        []string `json:"scopes_supported"`
	BearerMethodsSupported []string `json:"bearer_methods_supported"`
}

func TestOAuthProtectedResourceMetadata(t *testing.T) {
	cfg := oauthHandlerConfig()
	ts := startOAuthServer(t, cfg, &testOAuthVerifier{enabled: true})

	// Root and every path-form discovery URL return the same public document;
	// no credential and no Origin check apply.
	paths := []string{
		"/.well-known/oauth-protected-resource",
		"/.well-known/oauth-protected-resource/",
		"/.well-known/oauth-protected-resource/mindbase/api/v1/mcp",
		"/.well-known/oauth-protected-resource/some/other/path",
	}
	wantScopes := make([]string, 0, len(wantTools))
	for _, name := range wantTools {
		wantScopes = append(wantScopes, "mcp:tool:"+name)
	}
	for _, path := range paths {
		req, err := http.NewRequest(http.MethodGet, ts.URL+path, nil)
		if err != nil {
			t.Fatalf("new metadata request: %v", err)
		}
		// A browser-like Origin must not block the public discovery document.
		req.Header.Set("Origin", "https://evil.example")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("GET %s: %v", path, err)
		}
		raw, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("GET %s = %d %s, want 200", path, resp.StatusCode, raw)
		}
		if ct := resp.Header.Get("Content-Type"); !strings.HasPrefix(ct, "application/json") {
			t.Fatalf("GET %s Content-Type = %q, want application/json", path, ct)
		}
		if resp.Header.Get("X-Request-Id") == "" {
			t.Errorf("GET %s missing X-Request-Id (outer RequestID chain must wrap metadata)", path)
		}
		var doc protectedResourceDoc
		if err := json.Unmarshal(raw, &doc); err != nil {
			t.Fatalf("decode metadata %s: %v (body=%s)", path, err, raw)
		}
		if doc.Resource != cfg.OAuth.ResourceURL {
			t.Errorf("resource = %q, want %q", doc.Resource, cfg.OAuth.ResourceURL)
		}
		if len(doc.AuthorizationServers) != 1 || doc.AuthorizationServers[0] != cfg.OAuth.Issuer {
			t.Errorf("authorization_servers = %v, want [%s]", doc.AuthorizationServers, cfg.OAuth.Issuer)
		}
		if len(doc.BearerMethodsSupported) != 1 || doc.BearerMethodsSupported[0] != "header" {
			t.Errorf("bearer_methods_supported = %v, want [header]", doc.BearerMethodsSupported)
		}
		if len(doc.ScopesSupported) != len(wantScopes) {
			t.Fatalf("scopes_supported = %v, want 12 tool scopes", doc.ScopesSupported)
		}
		for i := range wantScopes {
			if doc.ScopesSupported[i] != wantScopes[i] {
				t.Errorf("scopes_supported[%d] = %q, want %q", i, doc.ScopesSupported[i], wantScopes[i])
			}
		}
		if strings.Contains(string(raw), "client_secret") || strings.Contains(string(raw), cfg.OAuth.ClientSecret) {
			t.Errorf("metadata leaked OAuth credentials: %s", raw)
		}
	}

	// Non-GET methods answer 405 with Allow: GET.
	for _, method := range []string{http.MethodPost, http.MethodPut, http.MethodDelete} {
		req, _ := http.NewRequest(method, ts.URL+"/.well-known/oauth-protected-resource", nil)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("%s metadata: %v", method, err)
		}
		raw, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		if resp.StatusCode != http.StatusMethodNotAllowed || resp.Header.Get("Allow") != http.MethodGet {
			t.Errorf("%s metadata = %d allow=%q body=%s, want 405 with Allow: GET", method, resp.StatusCode, resp.Header.Get("Allow"), raw)
		}
	}

	// OAuth disabled (empty client secret) -> the discovery route is 404.
	cfgOff := oauthHandlerConfig()
	cfgOff.OAuth.ClientSecret = ""
	tsOff := startOAuthServer(t, cfgOff, &testOAuthVerifier{enabled: true})
	for _, path := range []string{"/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mindbase/api/v1/mcp"} {
		resp, err := http.Get(tsOff.URL + path)
		if err != nil {
			t.Fatalf("GET disabled metadata %s: %v", path, err)
		}
		raw, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		if resp.StatusCode != http.StatusNotFound {
			t.Errorf("disabled GET %s = %d %s, want 404", path, resp.StatusCode, raw)
		}
	}
}

// TestOAuthTokenFiltersToolsAndDeniesOthers drives the full MCP protocol with
// an OAuth Bearer token: tools/list is filtered to the scope allowlist and an
// out-of-scope tools/call is rejected. Audit logs carry caller/key_id and never
// the raw token.
func TestOAuthTokenFiltersToolsAndDeniesOthers(t *testing.T) {
	buf := captureSlog(t)
	v := &testOAuthVerifier{enabled: true, info: validOAuthInfo()}
	ts := startOAuthServer(t, oauthHandlerConfig(), v)
	const rawToken = "mbo_at_scope_filter_token"
	c := newKeyAuthClient(t, ts, map[string]string{"Authorization": "Bearer " + rawToken, "X-Uid": "999"})

	if v.calls == 0 || v.lastRaw != rawToken {
		t.Fatalf("verifier calls=%d lastRaw=%q, want raw OAuth token passed once", v.calls, v.lastRaw)
	}
	names := listedToolNames(t, c)
	if len(names) != 2 || names[0] != "list_boards" || names[1] != "list_notes" {
		t.Fatalf("tools/list = %v, want only the two allowed tools", names)
	}

	res, err := callTool(t, c, context.Background(), "delete_board", map[string]any{"board_uuid": "00000000-0000-0000-0000-000000000000"})
	if err != nil {
		t.Fatalf("denied call transport error: %v", err)
	}
	if res == nil || !res.IsError || !strings.Contains(toolResultText(t, res, nil), "无权调用工具 delete_board") {
		t.Fatalf("out-of-scope tool must be denied by the OAuth allowlist: %+v", res)
	}

	// An in-scope tool reaches its handler (upstream is unreachable, so it fails
	// on the upstream call rather than on authorization).
	res, err = callTool(t, c, context.Background(), "list_notes", map[string]any{})
	if err != nil {
		t.Fatalf("allowed call transport error: %v", err)
	}
	if res == nil || !res.IsError {
		t.Fatalf("allowed tool should fail on unreachable upstream, got %+v", res)
	}
	if strings.Contains(toolResultText(t, res, nil), "无权调用工具") {
		t.Fatalf("allowed tool was denied by the allowlist: %+v", res)
	}

	out := buf.String()
	if !strings.Contains(out, "caller=") || !strings.Contains(out, "Partner Acme") || !strings.Contains(out, "key_id=mbo_tok_abc") {
		t.Errorf("audit log missing caller/key_id: %s", out)
	}
	if strings.Contains(out, rawToken) {
		t.Errorf("logs leaked the raw OAuth token: %s", out)
	}
}

// TestOAuthUIDResolutionAndVerifyEndpoint pins the UID rules: an authorization
// code token with uid>0 wins and ignores X-Uid; a client_credentials token
// without uid must name the acting user via a positive X-Uid. It also covers
// POST /mcp/keys/verify for OAuth tokens.
func TestOAuthUIDResolutionAndVerifyEndpoint(t *testing.T) {
	v := &testOAuthVerifier{enabled: true, info: validOAuthInfo()}
	ts := startOAuthServer(t, oauthHandlerConfig(), v)
	info := v.info

	// uid>0: works without X-Uid and ignores conflicting/invalid X-Uid values.
	for _, headers := range []map[string]string{
		{"Authorization": "Bearer mbo_at_authcode"},
		{"Authorization": "Bearer mbo_at_authcode", "X-Uid": "999"},
		{"Authorization": "Bearer mbo_at_authcode", "X-Uid": "abc"},
		{"Authorization": "Bearer mbo_at_authcode", "X-Uid": "0"},
	} {
		code, _, raw := verifyKeyRequest(t, http.MethodPost, ts.URL, headers)
		if code != http.StatusOK {
			t.Fatalf("uid>0 verify headers %v: status=%d body=%s, want 200", headers, code, raw)
		}
		got := decodeVerifyKey(t, raw)
		if !got.Valid || got.AuthMode != "bearer" || got.CallerType != "oauth" || got.CallerName != "Partner Acme" ||
			got.KeyID != "mbo_tok_abc" || got.UID != 42 || !got.Restricted {
			t.Fatalf("oauth verify payload: %+v", got)
		}
		if len(got.AllowedTools) != 2 || got.AllowedTools[0] != "list_notes" || got.AllowedTools[1] != "list_boards" {
			t.Fatalf("oauth allowedTools = %v", got.AllowedTools)
		}
		if got.ExpiresAt == nil || *got.ExpiresAt != info.ExpiresAt.UTC().Format(time.RFC3339) {
			t.Fatalf("oauth expiresAt = %v, want %s", got.ExpiresAt, info.ExpiresAt.UTC().Format(time.RFC3339))
		}
		if strings.Contains(raw, "mbo_at_authcode") {
			t.Fatalf("verify response leaked the raw token: %s", raw)
		}
	}

	// client_credentials without uid: X-Uid is mandatory and selects the uid;
	// callerName falls back to client_id when client_name is absent.
	info.UID = 0
	info.Subject = "svc-client"
	info.ClientID = "svc-client"
	info.ClientName = ""
	info.AllowedTools = []string{}
	v.info = info
	metadataURL := "https://mcp.test/.well-known/oauth-protected-resource"
	for _, headers := range []map[string]string{
		{"Authorization": "Bearer mbo_at_client_credentials"},
		{"Authorization": "Bearer mbo_at_client_credentials", "X-Uid": "0"},
		{"Authorization": "Bearer mbo_at_client_credentials", "X-Uid": "-3"},
		{"Authorization": "Bearer mbo_at_client_credentials", "X-Uid": "abc"},
	} {
		code, hdr, raw := verifyKeyRequest(t, http.MethodPost, ts.URL, headers)
		if code != http.StatusUnauthorized || !strings.Contains(raw, "X-Uid") {
			t.Fatalf("no-uid token headers %v: status=%d body=%s, want 401 mentioning X-Uid", headers, code, raw)
		}
		if got := hdr.Get("WWW-Authenticate"); !strings.Contains(got, `resource_metadata="`+metadataURL+`"`) {
			t.Fatalf("no-uid token WWW-Authenticate = %q, want resource_metadata", got)
		}
	}
	code, _, raw := verifyKeyRequest(t, http.MethodPost, ts.URL, map[string]string{
		"Authorization": "Bearer mbo_at_client_credentials", "X-Uid": "77",
	})
	if code != http.StatusOK {
		t.Fatalf("no-uid token with X-Uid: status=%d body=%s, want 200", code, raw)
	}
	got := decodeVerifyKey(t, raw)
	if !got.Valid || got.CallerType != "oauth" || got.UID != 77 || got.CallerName != "svc-client" || !got.Restricted {
		t.Fatalf("no-uid oauth verify payload: %+v", got)
	}
	if got.AllowedTools == nil || len(got.AllowedTools) != 0 {
		t.Fatalf("empty-scope allowedTools = %#v, want non-nil empty list", got.AllowedTools)
	}
}

// TestOAuthEmptyScopeTokenCanHandshakeButHasNoTools pins the least-privilege
// edge: a valid token with no tool scopes still completes MCP discovery but
// sees an empty tools/list and is denied every tools/call.
func TestOAuthEmptyScopeTokenCanHandshakeButHasNoTools(t *testing.T) {
	info := validOAuthInfo()
	info.AllowedTools = []string{}
	v := &testOAuthVerifier{enabled: true, info: info}
	ts := startOAuthServer(t, oauthHandlerConfig(), v)
	c := newKeyAuthClient(t, ts, map[string]string{"Authorization": "Bearer mbo_at_empty_scope"})
	if names := listedToolNames(t, c); len(names) != 0 {
		t.Fatalf("tools/list = %v, want none for an empty-scope token", names)
	}
	res, err := callTool(t, c, context.Background(), "list_notes", map[string]any{})
	if err != nil {
		t.Fatalf("denied call transport error: %v", err)
	}
	if res == nil || !res.IsError || !strings.Contains(toolResultText(t, res, nil), "无权调用工具 list_notes") {
		t.Fatalf("empty-scope token must be denied every tool: %+v", res)
	}
}

// TestOAuthInvalidTokenAndMissingCredentialChallenges pins the 401 contract:
// OAuth-enabled responses carry resource_metadata (and error="invalid_token"
// for rejected tokens); missing credentials carry resource_metadata without
// error. Raw tokens never appear in bodies or logs.
func TestOAuthInvalidTokenAndMissingCredentialChallenges(t *testing.T) {
	buf := captureSlog(t)
	v := &testOAuthVerifier{enabled: true, info: oauthverify.TokenInfo{Valid: false, Reason: "token_expired"}}
	cfg := oauthHandlerConfig()
	ts := startOAuthServer(t, cfg, v)
	metadataURL := cfg.OAuth.ResourceMetadataURL
	const rawToken = "mbo_at_expired_or_revoked_secret"

	resp, body := oauthPostMCP(t, ts.URL, map[string]string{"Authorization": "Bearer " + rawToken})
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("invalid oauth token status = %d body=%s, want 401", resp.StatusCode, body)
	}
	if !strings.Contains(body, `"detail":"invalid bearer token"`) {
		t.Errorf("invalid oauth token body = %s", body)
	}
	wantChallenge := `Bearer resource_metadata="` + metadataURL + `", error="invalid_token"`
	if got := resp.Header.Get("WWW-Authenticate"); got != wantChallenge {
		t.Errorf("WWW-Authenticate = %q, want %q", got, wantChallenge)
	}
	if strings.Contains(body, rawToken) {
		t.Errorf("401 body leaked the raw token: %s", body)
	}
	if v.calls != 1 || v.lastRaw != rawToken {
		t.Errorf("verifier calls=%d lastRaw=%q, want one call with the token", v.calls, v.lastRaw)
	}

	// Missing credentials: resource_metadata challenge without error.
	resp, body = oauthPostMCP(t, ts.URL, nil)
	if resp.StatusCode != http.StatusUnauthorized || !strings.Contains(body, "missing bearer token") {
		t.Fatalf("missing credential = %d %s, want 401 missing bearer token", resp.StatusCode, body)
	}
	if got, want := resp.Header.Get("WWW-Authenticate"), `Bearer resource_metadata="`+metadataURL+`"`; got != want {
		t.Errorf("missing credential WWW-Authenticate = %q, want %q", got, want)
	}

	// A malformed Authorization header is an invalid bearer credential.
	resp, _ = oauthPostMCP(t, ts.URL, map[string]string{"Authorization": "Basic dXNlcjpwYXNz"})
	if resp.StatusCode != http.StatusUnauthorized || !strings.Contains(resp.Header.Get("WWW-Authenticate"), `error="invalid_token"`) {
		t.Errorf("Basic auth header = %d challenge=%q, want 401 invalid_token challenge", resp.StatusCode, resp.Header.Get("WWW-Authenticate"))
	}

	out := buf.String()
	if strings.Contains(out, rawToken) {
		t.Errorf("logs leaked the raw OAuth token: %s", out)
	}
	if !strings.Contains(out, "token_expired") {
		t.Errorf("rejection log missing the reason: %s", out)
	}
}

// TestOAuthIntrospectionOutageFailClosed proves a dependency failure answers
// 503 for OAuth tokens while every API Key path keeps working.
func TestOAuthIntrospectionOutageFailClosed(t *testing.T) {
	cfg := oauthHandlerConfig()
	cfg.Server.AuthToken = "static-bearer-during-outage"
	cfg.Server.ServiceAPIKey = "static-service-during-outage"
	v := &testOAuthVerifier{enabled: true, err: errors.New("app-user unreachable")}
	ts := startOAuthServer(t, cfg, v)
	const rawToken = "mbo_at_outage_token"

	resp, body := oauthPostMCP(t, ts.URL, map[string]string{"Authorization": "Bearer " + rawToken, "X-Uid": "42"})
	if resp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("introspection outage status = %d body=%s, want 503", resp.StatusCode, body)
	}
	if !strings.Contains(body, "unavailable") {
		t.Errorf("outage body = %s, want unavailable detail", body)
	}
	if strings.Contains(body, rawToken) {
		t.Errorf("outage body leaked the raw token: %s", body)
	}
	if v.calls != 1 {
		t.Errorf("verifier calls = %d, want 1", v.calls)
	}

	// /mcp/keys/verify shares the same fail-closed contract.
	code, _, raw := verifyKeyRequest(t, http.MethodPost, ts.URL, map[string]string{"Authorization": "Bearer " + rawToken, "X-Uid": "42"})
	if code != http.StatusServiceUnavailable {
		t.Fatalf("outage verify status = %d body=%s, want 503", code, raw)
	}

	// Static API Key credentials keep working during the OAuth outage.
	code, _, raw = verifyKeyRequest(t, http.MethodPost, ts.URL, map[string]string{"Authorization": "Bearer static-bearer-during-outage"})
	if code != http.StatusOK {
		t.Fatalf("static bearer during OAuth outage = %d %s, want 200", code, raw)
	}
	if got := decodeVerifyKey(t, raw); got.CallerType != "static-bearer" || got.AuthMode != "bearer" {
		t.Fatalf("static bearer during outage payload: %+v", got)
	}
	code, _, raw = verifyKeyRequest(t, http.MethodPost, ts.URL, map[string]string{"apikey": "static-service-during-outage", "X-Uid": "42"})
	if code != http.StatusOK {
		t.Fatalf("static service key during OAuth outage = %d %s, want 200", code, raw)
	}
	if got := decodeVerifyKey(t, raw); got.CallerType != "static-service" || got.AuthMode != "service" {
		t.Fatalf("static service during outage payload: %+v", got)
	}
}

// TestOAuthEndToEndWithHTTPVerifier wires the real oauthverify.HTTPVerifier to
// a fake app-user introspection endpoint and exercises the complete path:
// Basic/form introspection, scope -> tools/list filtering, 401 for expired /
// wrong-audience / inactive tokens, and /mcp/keys/verify.
func TestOAuthEndToEndWithHTTPVerifier(t *testing.T) {
	const (
		issuer   = "https://issuer.e2e.test"
		resource = "https://mcp.e2e.test/mindbase/api/v1/mcp"
		metadata = "https://mcp.e2e.test/.well-known/oauth-protected-resource"
		clientID = "mcp-resource-server"
		secret   = "e2e-oauth-secret-value"
	)
	now := time.Now()
	claimsFor := func(scope string, uid any, aud any, exp int64) map[string]any {
		m := map[string]any{
			"active":      true,
			"scope":       scope,
			"client_id":   "e2e-client",
			"client_name": "E2E Client",
			"sub":         "42",
			"aud":         aud,
			"iss":         issuer,
			"exp":         exp,
			"iat":         now.Add(-time.Minute).Unix(),
			"nbf":         now.Add(-time.Minute).Unix(),
			"jti":         "mbo_tok_e2e",
			"token_type":  "Bearer",
			"grant_type":  "authorization_code",
		}
		if uid != nil {
			m["uid"] = uid
		}
		return m
	}
	introspect := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/oauth/introspect" {
			http.Error(w, "not found", http.StatusNotFound)
			return
		}
		user, pass, ok := r.BasicAuth()
		if !ok || user != url.QueryEscape(clientID) || pass != url.QueryEscape(secret) {
			http.Error(w, "bad client", http.StatusUnauthorized)
			return
		}
		if err := r.ParseForm(); err != nil {
			http.Error(w, "bad form", http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		var payload any
		switch r.PostForm.Get("token") {
		case "mbo_at_e2e_good":
			payload = claimsFor("mcp:tool:list_notes mcp:tool:list_boards openid", 42, resource, now.Add(time.Hour).Unix())
		case "mbo_at_e2e_expired":
			payload = claimsFor("mcp:tool:list_notes", 42, resource, now.Add(-time.Minute).Unix())
		case "mbo_at_e2e_wrong_aud":
			payload = claimsFor("mcp:tool:list_notes", 42, "https://other.example/mcp", now.Add(time.Hour).Unix())
		case "mbo_at_e2e_string_uid":
			payload = claimsFor("mcp:tool:get_note", "77", []any{"https://other.example", resource}, now.Add(time.Hour).Unix())
		default:
			payload = map[string]any{"active": false}
		}
		_ = json.NewEncoder(w).Encode(payload)
	}))
	t.Cleanup(introspect.Close)

	cfg := oauthHandlerConfig()
	cfg.OAuth = config.OAuthConfig{
		Issuer:              issuer,
		ResourceURL:         resource,
		ResourceMetadataURL: metadata,
		IntrospectionURL:    introspect.URL + "/oauth/introspect",
		ClientID:            clientID,
		ClientSecret:        secret,
		CacheTTL:            15 * time.Second,
		NegativeCacheTTL:    5 * time.Second,
		Timeout:             2 * time.Second,
	}
	verifier := oauthverify.NewHTTPVerifier(oauthverify.Config{
		Issuer:           cfg.OAuth.Issuer,
		ResourceURL:      cfg.OAuth.ResourceURL,
		IntrospectionURL: cfg.OAuth.IntrospectionURL,
		ClientID:         cfg.OAuth.ClientID,
		ClientSecret:     cfg.OAuth.ClientSecret,
		CacheTTL:         cfg.OAuth.CacheTTL,
		NegativeCacheTTL: cfg.OAuth.NegativeCacheTTL,
		Timeout:          cfg.OAuth.Timeout,
	})
	ts := startOAuthServer(t, cfg, verifier)

	// Discovery advertises the configured resource.
	resp, err := http.Get(ts.URL + "/.well-known/oauth-protected-resource")
	if err != nil {
		t.Fatalf("GET metadata: %v", err)
	}
	var doc protectedResourceDoc
	_ = json.NewDecoder(resp.Body).Decode(&doc)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || doc.Resource != resource || len(doc.AuthorizationServers) != 1 || doc.AuthorizationServers[0] != issuer {
		t.Fatalf("metadata = %d %+v", resp.StatusCode, doc)
	}

	// Real token through the real verifier: scope filters the tool surface.
	c := newKeyAuthClient(t, ts, map[string]string{"Authorization": "Bearer mbo_at_e2e_good", "X-Uid": "999"})
	names := listedToolNames(t, c)
	if len(names) != 2 || names[0] != "list_boards" || names[1] != "list_notes" {
		t.Fatalf("e2e tools/list = %v, want [list_boards list_notes]", names)
	}
	res, err := callTool(t, c, context.Background(), "delete_board", map[string]any{"board_uuid": "00000000-0000-0000-0000-000000000000"})
	if err != nil || res == nil || !res.IsError || !strings.Contains(toolResultText(t, res, nil), "无权调用工具 delete_board") {
		t.Fatalf("e2e out-of-scope call must be denied: res=%+v err=%v", res, err)
	}

	code, _, raw := verifyKeyRequest(t, http.MethodPost, ts.URL, map[string]string{"Authorization": "Bearer mbo_at_e2e_good", "X-Uid": "999"})
	if code != http.StatusOK {
		t.Fatalf("e2e verify = %d %s, want 200", code, raw)
	}
	got := decodeVerifyKey(t, raw)
	if !got.Valid || got.CallerType != "oauth" || got.AuthMode != "bearer" || got.UID != 42 || got.KeyID != "mbo_tok_e2e" || got.CallerName != "E2E Client" || !got.Restricted {
		t.Fatalf("e2e verify payload: %+v", got)
	}
	if len(got.AllowedTools) != 2 || got.AllowedTools[0] != "list_notes" || got.AllowedTools[1] != "list_boards" {
		t.Fatalf("e2e allowedTools = %v", got.AllowedTools)
	}

	// String uid + array aud from the introspection response still work.
	code, _, raw = verifyKeyRequest(t, http.MethodPost, ts.URL, map[string]string{"Authorization": "Bearer mbo_at_e2e_string_uid"})
	if code != http.StatusOK {
		t.Fatalf("e2e string-uid verify = %d %s, want 200", code, raw)
	}
	if got := decodeVerifyKey(t, raw); got.UID != 77 || len(got.AllowedTools) != 1 || got.AllowedTools[0] != "get_note" {
		t.Fatalf("e2e string-uid payload: %+v", got)
	}

	// Expired, wrong-audience and inactive tokens are 401 + invalid_token challenge.
	for _, token := range []string{"mbo_at_e2e_expired", "mbo_at_e2e_wrong_aud", "mbo_at_e2e_unknown"} {
		resp, body := oauthPostMCP(t, ts.URL, map[string]string{"Authorization": "Bearer " + token})
		if resp.StatusCode != http.StatusUnauthorized {
			t.Fatalf("%s status = %d body=%s, want 401", token, resp.StatusCode, body)
		}
		challenge := resp.Header.Get("WWW-Authenticate")
		if !strings.Contains(challenge, `resource_metadata="`+metadata+`"`) || !strings.Contains(challenge, `error="invalid_token"`) {
			t.Fatalf("%s WWW-Authenticate = %q, want resource_metadata + invalid_token", token, challenge)
		}
	}
}

// TestOAuthCoexistsWithAPIKeyPaths proves OAuth sits alongside static and
// dynamic API Key credentials in the same handler.
func TestOAuthCoexistsWithAPIKeyPaths(t *testing.T) {
	cfg := oauthHandlerConfig()
	cfg.Server.AuthToken = "static-bearer-coexist"
	cfg.Server.ServiceAPIKey = "static-service-coexist"
	cfg.KeyService = config.KeyServiceConfig{URL: "http://127.0.0.1:1", APIKey: "test"}
	keyVerifier := &testKeyVerifier{enabled: true, info: keyauth.KeyInfo{
		Valid: true, KeyID: "mcpk_svc", CallerType: keyauth.CallerService, CallerName: "app-ts",
		AllowedTools: []string{"list_notes"},
	}}
	oauthVerifier := &testOAuthVerifier{enabled: true, info: validOAuthInfo()}
	ts := startOAuthServerFull(t, cfg, keyVerifier, oauthVerifier)

	// OAuth token -> oauth path.
	code, _, raw := verifyKeyRequest(t, http.MethodPost, ts.URL, map[string]string{"Authorization": "Bearer mbo_at_coexist"})
	if code != http.StatusOK {
		t.Fatalf("oauth verify = %d %s", code, raw)
	}
	if got := decodeVerifyKey(t, raw); got.CallerType != "oauth" || got.KeyID != "mbo_tok_abc" {
		t.Fatalf("oauth payload: %+v", got)
	}

	// Dynamic API key (apikey header) -> existing key verifier.
	code, _, raw = verifyKeyRequest(t, http.MethodPost, ts.URL, map[string]string{"apikey": "mcm_dynamic", "X-Uid": "42"})
	if code != http.StatusOK {
		t.Fatalf("dynamic service verify = %d %s", code, raw)
	}
	if got := decodeVerifyKey(t, raw); got.CallerType != "service" || got.KeyID != "mcpk_svc" {
		t.Fatalf("dynamic service payload: %+v", got)
	}

	// A non-mbo_at_ Bearer value still goes to the dynamic key verifier.
	keyVerifier.info = keyauth.KeyInfo{
		Valid: true, KeyID: "mcpk_ext", CallerType: keyauth.CallerExternal, CallerName: "cli",
		AllowedTools: []string{"list_notes"}, BoundUID: int64Ptr(77),
	}
	code, _, raw = verifyKeyRequest(t, http.MethodPost, ts.URL, map[string]string{"Authorization": "Bearer mcm_dynamic"})
	if code != http.StatusOK {
		t.Fatalf("dynamic bearer verify = %d %s", code, raw)
	}
	if got := decodeVerifyKey(t, raw); got.CallerType != "external" || got.KeyID != "mcpk_ext" || got.UID != 77 {
		t.Fatalf("dynamic bearer payload: %+v", got)
	}

	// Legacy static credentials are untouched.
	code, _, raw = verifyKeyRequest(t, http.MethodPost, ts.URL, map[string]string{"Authorization": "Bearer static-bearer-coexist"})
	if code != http.StatusOK {
		t.Fatalf("static bearer verify = %d %s", code, raw)
	}
	if got := decodeVerifyKey(t, raw); got.CallerType != "static-bearer" {
		t.Fatalf("static bearer payload: %+v", got)
	}
	code, _, raw = verifyKeyRequest(t, http.MethodPost, ts.URL, map[string]string{"apikey": "static-service-coexist", "X-Uid": "43"})
	if code != http.StatusOK {
		t.Fatalf("static service verify = %d %s", code, raw)
	}
	if got := decodeVerifyKey(t, raw); got.CallerType != "static-service" || got.UID != 43 {
		t.Fatalf("static service payload: %+v", got)
	}
}

// TestOAuthDisabledKeepsLegacyBehavior proves that an empty client secret turns
// OAuth off even if a verifier is injected: no metadata route, no introspection,
// no resource_metadata challenge, and all legacy API Key paths work unchanged.
func TestOAuthDisabledKeepsLegacyBehavior(t *testing.T) {
	cfg := handlerTestConfig(metrics.New())
	cfg.Server.ServiceAPIKey = "svc-disabled-test"
	cfg.OAuth = oauthTestConfig()
	cfg.OAuth.ClientSecret = "" // missing secret = OAuth disabled
	if cfg.OAuth.Enabled() {
		t.Fatal("OAuthConfig.Enabled() must be false without a client secret")
	}
	v := &testOAuthVerifier{enabled: true, info: validOAuthInfo()}
	ts := startOAuthServer(t, cfg, v)

	resp, err := http.Get(ts.URL + "/.well-known/oauth-protected-resource")
	if err != nil {
		t.Fatalf("GET disabled metadata: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("disabled metadata status = %d, want 404", resp.StatusCode)
	}

	// Missing credential keeps the legacy realm challenge.
	resp, body := oauthPostMCP(t, ts.URL, nil)
	if resp.StatusCode != http.StatusUnauthorized || !strings.Contains(body, "missing bearer token") {
		t.Fatalf("missing credential = %d %s", resp.StatusCode, body)
	}
	if got := resp.Header.Get("WWW-Authenticate"); got != `Bearer realm="app-content-mcp"` {
		t.Fatalf("legacy WWW-Authenticate = %q, want legacy realm", got)
	}

	// An mbo_at_ token is not introspected and answers the legacy 401.
	resp, body = oauthPostMCP(t, ts.URL, map[string]string{"Authorization": "Bearer mbo_at_disabled"})
	if resp.StatusCode != http.StatusUnauthorized || !strings.Contains(body, "invalid bearer token") {
		t.Fatalf("disabled OAuth token = %d %s, want 401 invalid bearer token", resp.StatusCode, body)
	}
	if v.calls != 0 {
		t.Fatalf("OAuth verifier was called %d times while disabled, want 0", v.calls)
	}
	if got := resp.Header.Get("WWW-Authenticate"); got != "" {
		t.Fatalf("disabled OAuth 401 WWW-Authenticate = %q, want none (legacy behavior)", got)
	}

	// Legacy static bearer + service key still authenticate.
	code, _, raw := verifyKeyRequest(t, http.MethodPost, ts.URL, map[string]string{"Authorization": "Bearer " + handlerTestToken})
	if code != http.StatusOK {
		t.Fatalf("static bearer verify = %d %s", code, raw)
	}
	if got := decodeVerifyKey(t, raw); got.CallerType != "static-bearer" || got.UID != 42 {
		t.Fatalf("static bearer payload: %+v", got)
	}
	code, _, raw = verifyKeyRequest(t, http.MethodPost, ts.URL, map[string]string{"apikey": "svc-disabled-test", "X-Uid": "43"})
	if code != http.StatusOK {
		t.Fatalf("static service verify = %d %s", code, raw)
	}
	if got := decodeVerifyKey(t, raw); got.CallerType != "static-service" || got.UID != 43 {
		t.Fatalf("static service payload: %+v", got)
	}
}

// ---------------------------------------------------------------------------
// Config tests (OAuth env loading, validation, fail-closed gate, warn logs)
// ---------------------------------------------------------------------------

var oauthEnvKeys = []string{
	"CONTENTMCP__OAUTH__ISSUER",
	"CONTENTMCP__OAUTH__RESOURCE_URL",
	"CONTENTMCP__OAUTH__RESOURCE_METADATA_URL",
	"CONTENTMCP__OAUTH__INTROSPECTION_URL",
	"CONTENTMCP__OAUTH__CLIENT_ID",
	"CONTENTMCP__OAUTH__CLIENT_SECRET",
	"CONTENTMCP__OAUTH__CACHE_TTL_SECONDS",
	"CONTENTMCP__OAUTH__NEGATIVE_CACHE_TTL_SECONDS",
	"CONTENTMCP__OAUTH__TIMEOUT_MS",
}

func clearOAuthEnv(t *testing.T) {
	t.Helper()
	for _, key := range oauthEnvKeys {
		t.Setenv(key, "")
	}
}

func TestOAuthConfigLoadDefaultsAndOverrides(t *testing.T) {
	clearHardeningEnv(t)
	clearOAuthEnv(t)
	t.Setenv("CONTENTMCP__KEYSERVICE__API_KEY", "")
	t.Setenv("CONTENTMCP__KEYSERVICE__URL", "")
	t.Setenv("CONTENTMCP__UPSTREAM__UID", "")

	cfg, err := config.Load()
	if err != nil {
		t.Fatalf("Load defaults: %v", err)
	}
	o := cfg.OAuth
	if o.Issuer != "https://localhost" || o.ResourceURL != "https://localhost/mindbase/api/v1/mcp" ||
		o.ResourceMetadataURL != "https://localhost/.well-known/oauth-protected-resource" ||
		o.IntrospectionURL != "https://app-user:8006/oauth/introspect" ||
		o.ClientID != "mcp-resource-server" || o.ClientSecret != "" {
		t.Fatalf("OAuth defaults = %+v", o)
	}
	if o.CacheTTL != 15*time.Second || o.NegativeCacheTTL != 5*time.Second || o.Timeout != 2*time.Second {
		t.Fatalf("OAuth default durations = cache %v negative %v timeout %v", o.CacheTTL, o.NegativeCacheTTL, o.Timeout)
	}
	if o.Enabled() {
		t.Fatal("OAuth must be disabled by default (empty client secret)")
	}

	const secret = "super-secret-oauth-resource-server-value"
	for key, val := range map[string]string{
		"CONTENTMCP__OAUTH__ISSUER":                     "https://as.example",
		"CONTENTMCP__OAUTH__RESOURCE_URL":               "https://mcp.example/mindbase/api/v1/mcp",
		"CONTENTMCP__OAUTH__RESOURCE_METADATA_URL":      "https://mcp.example/.well-known/oauth-protected-resource",
		"CONTENTMCP__OAUTH__INTROSPECTION_URL":          "http://app-user:8006/oauth/introspect",
		"CONTENTMCP__OAUTH__CLIENT_ID":                  "rs-client",
		"CONTENTMCP__OAUTH__CLIENT_SECRET":              secret,
		"CONTENTMCP__OAUTH__CACHE_TTL_SECONDS":          "30",
		"CONTENTMCP__OAUTH__NEGATIVE_CACHE_TTL_SECONDS": "7",
		"CONTENTMCP__OAUTH__TIMEOUT_MS":                 "750",
	} {
		t.Setenv(key, val)
	}
	cfg, err = config.Load()
	if err != nil {
		t.Fatalf("Load OAuth overrides: %v", err)
	}
	o = cfg.OAuth
	if !o.Enabled() {
		t.Fatalf("OAuth should be enabled with a complete config: %+v", o)
	}
	if o.Issuer != "https://as.example" || o.ResourceURL != "https://mcp.example/mindbase/api/v1/mcp" ||
		o.ResourceMetadataURL != "https://mcp.example/.well-known/oauth-protected-resource" ||
		o.IntrospectionURL != "http://app-user:8006/oauth/introspect" ||
		o.ClientID != "rs-client" || o.ClientSecret != secret {
		t.Fatalf("OAuth overrides = %+v", o)
	}
	if o.CacheTTL != 30*time.Second || o.NegativeCacheTTL != 7*time.Second || o.Timeout != 750*time.Millisecond {
		t.Fatalf("OAuth override durations = cache %v negative %v timeout %v", o.CacheTTL, o.NegativeCacheTTL, o.Timeout)
	}

	// WarnMissing reports OAuth state without ever printing the secret.
	var buf strings.Builder
	log := slog.New(slog.NewTextHandler(&buf, &slog.HandlerOptions{Level: slog.LevelDebug}))
	cfg.WarnMissing(log)
	out := buf.String()
	if !strings.Contains(out, "MCP OAuth 2.1 token introspection enabled") {
		t.Errorf("WarnMissing missing OAuth-enabled line: %s", out)
	}
	if strings.Contains(out, secret) {
		t.Errorf("WarnMissing leaked the OAuth client secret: %s", out)
	}

	// Empty secret again: OAuth disabled and the warning says so.
	t.Setenv("CONTENTMCP__OAUTH__CLIENT_SECRET", "")
	cfg, err = config.Load()
	if err != nil {
		t.Fatalf("Load disabled OAuth: %v", err)
	}
	if cfg.OAuth.Enabled() {
		t.Fatal("OAuth must be disabled when the client secret is empty")
	}
	buf.Reset()
	cfg.WarnMissing(log)
	out = buf.String()
	if !strings.Contains(out, "MCP OAuth token introspection disabled") {
		t.Errorf("WarnMissing missing OAuth-disabled line: %s", out)
	}
	if strings.Contains(out, secret) {
		t.Errorf("WarnMissing leaked a secret value: %s", out)
	}
}

func TestOAuthConfigEnabledGates(t *testing.T) {
	base := config.OAuthConfig{
		Issuer:              "https://as.example",
		ResourceURL:         "https://mcp.example/mcp",
		ResourceMetadataURL: "https://mcp.example/.well-known/oauth-protected-resource",
		IntrospectionURL:    "http://app-user:8006/oauth/introspect",
		ClientID:            "rs-client",
		ClientSecret:        "rs-secret",
	}
	if !base.Enabled() {
		t.Fatal("complete OAuthConfig must be enabled")
	}
	for name, mutate := range map[string]func(*config.OAuthConfig){
		"issuer":            func(c *config.OAuthConfig) { c.Issuer = "" },
		"resource URL":      func(c *config.OAuthConfig) { c.ResourceURL = "" },
		"introspection URL": func(c *config.OAuthConfig) { c.IntrospectionURL = "" },
		"client id":         func(c *config.OAuthConfig) { c.ClientID = "" },
		"client secret":     func(c *config.OAuthConfig) { c.ClientSecret = "" },
	} {
		c := base
		mutate(&c)
		if c.Enabled() {
			t.Errorf("OAuthConfig missing %s must be disabled", name)
		}
	}
	// The metadata URL has a documented default; an empty value falls back to it
	// and does not by itself disable OAuth token validation.
	c := base
	c.ResourceMetadataURL = ""
	if !c.Enabled() {
		t.Error("empty ResourceMetadataURL must not disable OAuth (default fallback)")
	}
	if (config.OAuthConfig{}).Enabled() {
		t.Error("zero OAuthConfig must be disabled")
	}
}

func TestOAuthConfigHTTPFailClosedGate(t *testing.T) {
	clearHardeningEnv(t)
	clearOAuthEnv(t)
	t.Setenv("CONTENTMCP__KEYSERVICE__API_KEY", "")
	t.Setenv("CONTENTMCP__KEYSERVICE__URL", "")
	t.Setenv("CONTENTMCP__UPSTREAM__UID", "")
	t.Setenv("CONTENTMCP__SERVER__TRANSPORT", "http")

	// No static token, no service key, no dynamic keys, no OAuth secret: refuse
	// to start the mutating HTTP endpoint.
	_, err := config.Load()
	if err == nil {
		t.Fatal("http without any credential must fail closed")
	}
	if !strings.Contains(err.Error(), "CONTENTMCP__OAUTH__CLIENT_SECRET") || !strings.Contains(err.Error(), "AUTH_TOKEN") {
		t.Fatalf("fail-closed error should mention OAuth and legacy credentials: %v", err)
	}

	// An OAuth client secret alone is a valid credential mode for HTTP.
	t.Setenv("CONTENTMCP__OAUTH__CLIENT_SECRET", "oauth-only-http-secret")
	cfg, err := config.Load()
	if err != nil {
		t.Fatalf("http with OAuth secret must boot: %v", err)
	}
	if !cfg.OAuth.Enabled() {
		t.Fatal("OAuth should be enabled with the client secret set")
	}

	// Present-but-invalid OAuth URLs fail hard at startup.
	t.Setenv("CONTENTMCP__OAUTH__INTROSPECTION_URL", "not-a-url")
	if _, err := config.Load(); err == nil || !strings.Contains(err.Error(), "CONTENTMCP__OAUTH__INTROSPECTION_URL") {
		t.Fatalf("invalid introspection URL must fail Load with the env name, got %v", err)
	}
	t.Setenv("CONTENTMCP__OAUTH__INTROSPECTION_URL", "http://app-user:8006/oauth/introspect")
	t.Setenv("CONTENTMCP__OAUTH__ISSUER", "ftp://issuer.example")
	if _, err := config.Load(); err == nil || !strings.Contains(err.Error(), "CONTENTMCP__OAUTH__ISSUER") {
		t.Fatalf("non-http issuer must fail Load with the env name, got %v", err)
	}
}
