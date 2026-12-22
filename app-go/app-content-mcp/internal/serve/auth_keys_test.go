package serve

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"app-content-mcp/internal/identity"
	"app-content-mcp/internal/keyauth"
)

type fakeKeyVerifier struct {
	enabled bool
	info    keyauth.KeyInfo
	err     error
	calls   int
	lastRaw string
}

func (f *fakeKeyVerifier) Enabled() bool { return f.enabled }

func (f *fakeKeyVerifier) Verify(_ context.Context, rawKey string) (keyauth.KeyInfo, error) {
	f.calls++
	f.lastRaw = rawKey
	return f.info, f.err
}

func probeAuth(t *testing.T, h http.Handler, headers map[string]string) (int, string) {
	t.Helper()
	req := httptest.NewRequest(http.MethodPost, "/mcp", strings.NewReader("{}"))
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec.Code, rec.Body.String()
}

func TestAuthWithKeysDynamicServiceAndExternal(t *testing.T) {
	allowed := []string{"list_notes", "get_note"}
	serviceKey := "mcm_dynamic_service"
	externalKey := "mcm_dynamic_external"
	v := &fakeKeyVerifier{enabled: true}
	var (
		auth identity.Auth
		got  bool
	)
	h := AuthWithKeys("", "", nil, v)(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		auth, got = identity.AuthFromContext(r.Context())
		if !got {
			t.Error("missing auth context")
		}
		if !identity.ToolAllowed(r.Context(), "list_notes") || identity.ToolAllowed(r.Context(), "delete_board") {
			t.Errorf("tool allowlist not enforced for %+v", auth)
		}
		w.WriteHeader(http.StatusOK)
	}))

	// Dynamic service key: caller picks X-Uid; allowlist comes from the key.
	v.info = keyauth.KeyInfo{Valid: true, KeyID: "mcpk_svc", CallerType: keyauth.CallerService, CallerName: "app-ts", AllowedTools: allowed}
	code, body := probeAuth(t, h, map[string]string{"apikey": serviceKey, "X-Uid": "42"})
	if code != http.StatusOK || !got {
		t.Fatalf("service key: code=%d body=%s", code, body)
	}
	if v.lastRaw != serviceKey {
		t.Fatalf("verifier saw %q", v.lastRaw)
	}
	if auth.Mode != identity.ModeService || auth.UID != 42 || !auth.Restricted || auth.KeyID != "mcpk_svc" || auth.CallerType != "service" {
		t.Fatalf("unexpected service auth: %+v", auth)
	}
	if strings.Contains(body, serviceKey) {
		t.Fatal("response leaked raw key")
	}

	// Dynamic external key: bound UID wins over a caller-supplied X-Uid.
	v.info = keyauth.KeyInfo{Valid: true, KeyID: "mcpk_ext", CallerType: keyauth.CallerExternal, CallerName: "cli", AllowedTools: allowed, BoundUID: ptrInt64(77)}
	code, body = probeAuth(t, h, map[string]string{"Authorization": "Bearer " + externalKey, "X-Uid": "999"})
	if code != http.StatusOK || !got {
		t.Fatalf("external key: code=%d body=%s", code, body)
	}
	if v.lastRaw != externalKey || auth.Mode != identity.ModeBearer || auth.UID != 77 || !auth.Restricted {
		t.Fatalf("unexpected external auth: %+v lastRaw=%q", auth, v.lastRaw)
	}

	// Cross-type presentation is rejected: external keys cannot use service mode.
	v.info = keyauth.KeyInfo{Valid: true, KeyID: "mcpk_ext", CallerType: keyauth.CallerExternal, BoundUID: ptrInt64(77)}
	code, body = probeAuth(t, h, map[string]string{"apikey": externalKey, "X-Uid": "42"})
	if code != http.StatusUnauthorized || strings.Contains(body, externalKey) {
		t.Fatalf("external key via apikey: code=%d body=%s", code, body)
	}
	v.info = keyauth.KeyInfo{Valid: true, KeyID: "mcpk_svc", CallerType: keyauth.CallerService, AllowedTools: allowed}
	code, _ = probeAuth(t, h, map[string]string{"Authorization": "Bearer " + serviceKey})
	if code != http.StatusUnauthorized {
		t.Fatalf("service key via bearer: code=%d", code)
	}
	// External keys must carry a bound uid.
	v.info = keyauth.KeyInfo{Valid: true, KeyID: "mcpk_ext", CallerType: keyauth.CallerExternal, AllowedTools: allowed}
	code, _ = probeAuth(t, h, map[string]string{"Authorization": "Bearer " + externalKey})
	if code != http.StatusUnauthorized {
		t.Fatalf("external key without bound uid: code=%d", code)
	}
}

func TestAuthWithKeysFailClosedAndLegacyFallback(t *testing.T) {
	v := &fakeKeyVerifier{enabled: true}
	h := AuthWithKeys("legacy-bearer", "legacy-service", nil, v)(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))

	// Verifier outage: dynamic keys fail closed with 503.
	v.err = errors.New("app-admin unreachable")
	code, body := probeAuth(t, h, map[string]string{"apikey": "mcm_key", "X-Uid": "42"})
	if code != http.StatusServiceUnavailable || strings.Contains(body, "mcm_key") {
		t.Fatalf("outage service key: code=%d body=%s", code, body)
	}
	code, _ = probeAuth(t, h, map[string]string{"Authorization": "Bearer mcm_key"})
	if code != http.StatusServiceUnavailable {
		t.Fatalf("outage bearer key: code=%d", code)
	}
	// Legacy static credentials keep working during the same outage.
	code, _ = probeAuth(t, h, map[string]string{"apikey": "legacy-service", "X-Uid": "42"})
	if code != http.StatusOK {
		t.Fatalf("legacy service key during outage: code=%d", code)
	}
	code, _ = probeAuth(t, h, map[string]string{"Authorization": "Bearer legacy-bearer"})
	if code != http.StatusOK {
		t.Fatalf("legacy bearer during outage: code=%d", code)
	}

	// Invalid dynamic keys are 401 with no raw-key echo.
	v.err = nil
	v.info = keyauth.KeyInfo{Valid: false, Reason: "revoked"}
	code, body = probeAuth(t, h, map[string]string{"Authorization": "Bearer mcm_revoked"})
	if code != http.StatusUnauthorized || strings.Contains(body, "mcm_revoked") {
		t.Fatalf("revoked key: code=%d body=%s", code, body)
	}
	// Browser Origin checks still apply to dynamic credentials.
	v.info = keyauth.KeyInfo{Valid: true, KeyID: "mcpk_ext", CallerType: keyauth.CallerExternal, BoundUID: ptrInt64(7), AllowedTools: []string{"list_notes"}}
	code, _ = probeAuth(t, h, map[string]string{"Authorization": "Bearer mcm_ext", "Origin": "https://evil.example"})
	if code != http.StatusForbidden {
		t.Fatalf("evil origin with dynamic key: code=%d", code)
	}
}

func ptrInt64(v int64) *int64 { return &v }

// TestAuthWithKeysThirdPartyCaller covers the new third_party key type: it can
// authenticate through either the apikey (service-style) or Bearer header and
// must name the acting uid in X-Uid on every request. Per-key allowlists still
// apply, and the key's expiry is carried into the auth context.
func TestAuthWithKeysThirdPartyCaller(t *testing.T) {
	allowed := []string{"list_notes", "get_note"}
	expiry := time.Unix(1_900_000_000, 0).UTC()
	v := &fakeKeyVerifier{enabled: true, info: keyauth.KeyInfo{
		Valid: true, KeyID: "mcpk_tp", CallerType: keyauth.CallerThirdParty, CallerName: "partner-acme",
		AllowedTools: allowed, ExpiresAt: &expiry,
	}}
	var (
		auth identity.Auth
		got  bool
	)
	h := AuthWithKeys("", "", nil, v)(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		auth, got = identity.AuthFromContext(r.Context())
		if got && (!identity.ToolAllowed(r.Context(), "list_notes") || identity.ToolAllowed(r.Context(), "delete_board")) {
			t.Errorf("third_party allowlist not enforced for %+v", auth)
		}
		w.WriteHeader(http.StatusOK)
	}))

	// apikey header (service-style): ModeService + X-Uid wins.
	code, body := probeAuth(t, h, map[string]string{"apikey": "mcm_tp", "X-Uid": "42"})
	if code != http.StatusOK || !got {
		t.Fatalf("third_party via apikey: code=%d body=%s", code, body)
	}
	if auth.Mode != identity.ModeService || auth.UID != 42 || auth.CallerType != "third_party" || auth.KeyID != "mcpk_tp" || !auth.Restricted {
		t.Fatalf("unexpected third_party apikey auth: %+v", auth)
	}
	if auth.ExpiresAt == nil || !auth.ExpiresAt.Equal(expiry) || auth.CallerName != "partner-acme" {
		t.Fatalf("third_party metadata missing: %+v", auth)
	}

	// Bearer header: ModeBearer + the request X-Uid (not a boundUid).
	code, body = probeAuth(t, h, map[string]string{"Authorization": "Bearer mcm_tp", "X-Uid": "43"})
	if code != http.StatusOK || !got {
		t.Fatalf("third_party via bearer: code=%d body=%s", code, body)
	}
	if auth.Mode != identity.ModeBearer || auth.UID != 43 || auth.CallerType != "third_party" || auth.KeyID != "mcpk_tp" || !auth.Restricted {
		t.Fatalf("unexpected third_party bearer auth: %+v", auth)
	}

	// X-Uid is mandatory on both presentation paths.
	for _, headers := range []map[string]string{
		{"apikey": "mcm_tp"},
		{"Authorization": "Bearer mcm_tp"},
		{"apikey": "mcm_tp", "X-Uid": "0"},
		{"Authorization": "Bearer mcm_tp", "X-Uid": "abc"},
		{"Authorization": "Bearer mcm_tp", "X-Uid": "-7"},
	} {
		code, _ = probeAuth(t, h, headers)
		if code != http.StatusUnauthorized {
			t.Fatalf("third_party headers %v: code=%d, want 401", headers, code)
		}
	}

	// Invalid / revoked third_party keys still speak the generic 401.
	v.info = keyauth.KeyInfo{Valid: false, Reason: "revoked"}
	code, body = probeAuth(t, h, map[string]string{"Authorization": "Bearer mcm_tp", "X-Uid": "42"})
	if code != http.StatusUnauthorized || strings.Contains(body, "mcm_tp") {
		t.Fatalf("revoked third_party: code=%d body=%s", code, body)
	}

	// Existing cross-type rules remain: external keys cannot use apikey, and
	// service keys cannot use Bearer; a third_party key does not change that.
	v.info = keyauth.KeyInfo{Valid: true, KeyID: "mcpk_ext", CallerType: keyauth.CallerExternal, BoundUID: ptrInt64(77)}
	code, _ = probeAuth(t, h, map[string]string{"apikey": "mcm_ext", "X-Uid": "42"})
	if code != http.StatusUnauthorized {
		t.Fatalf("external key via apikey: code=%d", code)
	}
	v.info = keyauth.KeyInfo{Valid: true, KeyID: "mcpk_svc", CallerType: keyauth.CallerService, AllowedTools: allowed}
	code, _ = probeAuth(t, h, map[string]string{"Authorization": "Bearer mcm_svc", "X-Uid": "42"})
	if code != http.StatusUnauthorized {
		t.Fatalf("service key via bearer: code=%d", code)
	}
}

func TestPublicKeyBoundary(t *testing.T) {
	v := &fakeKeyVerifier{enabled: true}
	h := AuthWithKeys("", "static", nil, v)(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		auth, ok := identity.AuthFromContext(r.Context())
		if !ok || auth.UID != 42 {
			t.Errorf("wrong public identity: %+v", auth)
		}
		w.WriteHeader(http.StatusOK)
	}))
	for _, tc := range []struct {
		header, credential, caller string
		want                       int
	}{
		{"apikey", "static", "service", 401},
		{"apikey", "dynamic", "service", 401},
		{"Authorization", "Bearer dynamic", "service", 401},
		{"Authorization", "Bearer dynamic", "third_party", 401},
		{"Authorization", "Bearer dynamic", "external", 200},
	} {
		v.info = keyauth.KeyInfo{Valid: true, CallerType: keyauth.CallerType(tc.caller), CallerName: "personal", BoundUID: ptrInt64(42)}
		code, _ := probeAuth(t, h, map[string]string{"X-MCP-Public": "1", "X-Uid": "99", tc.header: tc.credential})
		if code != tc.want {
			t.Errorf("%s %s: status %d", tc.header, tc.caller, code)
		}
	}
}

func TestDynamicKeysNeverMatchStaticConfig(t *testing.T) {
	v := &fakeKeyVerifier{enabled: true, info: keyauth.KeyInfo{Valid: false}}
	h := AuthWithKeys("mcm_personal", "mcm_service", nil, v)(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Error("revoked dynamic credential accepted as static")
	}))
	for _, headers := range []map[string]string{
		{"apikey": "mcm_service", "X-Uid": "42"},
		{"Authorization": "Bearer mcm_personal"},
	} {
		code, _ := probeAuth(t, h, headers)
		if code != http.StatusUnauthorized {
			t.Errorf("status %d", code)
		}
	}
}
