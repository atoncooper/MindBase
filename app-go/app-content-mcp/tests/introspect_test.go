package tests

// Tests for POST /mcp/keys/verify: credential self-introspection for internal
// services and third-party services. It shares the /mcp auth chain, so the
// credentials accepted are exactly the same ones that can call the MCP tools.

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"

	"app-content-mcp/internal/keyauth"
	"app-content-mcp/internal/metrics"
)

type verifyKeyBody struct {
	Valid        bool     `json:"valid"`
	AuthMode     string   `json:"authMode"`
	CallerType   string   `json:"callerType"`
	CallerName   string   `json:"callerName"`
	KeyID        string   `json:"keyId"`
	UID          int64    `json:"uid"`
	Restricted   bool     `json:"restricted"`
	AllowedTools []string `json:"allowedTools"`
	ExpiresAt    *string  `json:"expiresAt"`
}

func verifyKeyRequest(t *testing.T, httpMethod, baseURL string, headers map[string]string) (int, http.Header, string) {
	t.Helper()
	req, err := http.NewRequest(httpMethod, baseURL+"/mcp/keys/verify", nil)
	if err != nil {
		t.Fatalf("new verify request: %v", err)
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("verify request: %v", err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, resp.Header, string(raw)
}

func decodeVerifyKey(t *testing.T, raw string) verifyKeyBody {
	t.Helper()
	var out verifyKeyBody
	if err := json.Unmarshal([]byte(raw), &out); err != nil {
		t.Fatalf("decode verify response: %v (body=%s)", err, raw)
	}
	return out
}

func TestVerifyKeyEndpointStaticCredentials(t *testing.T) {
	cfg := handlerTestConfig(metrics.New())
	cfg.Server.ServiceAPIKey = "svc-introspect"
	ts := startMCPHTTP(t, cfg)

	// Static bearer: the acting uid falls back to the configured upstream uid.
	code, hdr, raw := verifyKeyRequest(t, http.MethodPost, ts.URL, map[string]string{
		"Authorization": "Bearer " + handlerTestToken,
	})
	if code != http.StatusOK {
		t.Fatalf("static bearer verify: status=%d body=%s", code, raw)
	}
	if ct := hdr.Get("Content-Type"); !strings.Contains(ct, "application/json") {
		t.Fatalf("verify content-type = %q", ct)
	}
	if cc := hdr.Get("Cache-Control"); cc != "no-store" {
		t.Fatalf("verify cache-control = %q, want no-store", cc)
	}
	got := decodeVerifyKey(t, raw)
	if !got.Valid || got.AuthMode != "bearer" || got.CallerType != "static-bearer" || got.UID != 42 || got.Restricted {
		t.Fatalf("static bearer payload: %+v", got)
	}
	if got.KeyID != "" || got.CallerName != "" || got.AllowedTools != nil || got.ExpiresAt != nil {
		t.Fatalf("static bearer should carry no dynamic-key metadata: %+v", got)
	}
	if strings.Contains(raw, handlerTestToken) {
		t.Fatalf("verify response leaked the bearer token: %s", raw)
	}

	// Static service credential: X-Uid is required and echoed as the acting uid.
	code, _, raw = verifyKeyRequest(t, http.MethodPost, ts.URL, map[string]string{
		"apikey": "svc-introspect", "X-Uid": "99",
	})
	if code != http.StatusOK {
		t.Fatalf("static service verify: status=%d body=%s", code, raw)
	}
	got = decodeVerifyKey(t, raw)
	if !got.Valid || got.AuthMode != "service" || got.CallerType != "static-service" || got.UID != 99 || got.Restricted {
		t.Fatalf("static service payload: %+v", got)
	}

	// No credential -> the same 401 envelope as /mcp.
	code, _, raw = verifyKeyRequest(t, http.MethodPost, ts.URL, nil)
	if code != http.StatusUnauthorized || !strings.Contains(raw, "missing bearer token") {
		t.Fatalf("unauthenticated verify: status=%d body=%s", code, raw)
	}

	// Auth runs before the method check: an unauthenticated GET is still 401.
	code, _, raw = verifyKeyRequest(t, http.MethodGet, ts.URL, nil)
	if code != http.StatusUnauthorized {
		t.Fatalf("unauthenticated GET verify: status=%d body=%s, want 401", code, raw)
	}

	// Only POST is accepted; a valid credential gets 405 with Allow: POST.
	code, hdr, _ = verifyKeyRequest(t, http.MethodGet, ts.URL, map[string]string{
		"Authorization": "Bearer " + handlerTestToken,
	})
	if code != http.StatusMethodNotAllowed || hdr.Get("Allow") != http.MethodPost {
		t.Fatalf("GET verify: status=%d allow=%q, want 405/Allow POST", code, hdr.Get("Allow"))
	}
}

func TestVerifyKeyEndpointDynamicCredentials(t *testing.T) {
	exp := time.Now().Add(24 * time.Hour).UTC().Truncate(time.Second)
	v := &testKeyVerifier{enabled: true, info: keyauth.KeyInfo{
		Valid: true, KeyID: "mcpk_tp_verify", CallerType: keyauth.CallerThirdParty, CallerName: "partner-acme",
		AllowedTools: []string{"list_notes", "get_note"}, ExpiresAt: &exp,
	}}
	ts := startKeyAuthHTTP(t, v)

	// third_party via Bearer: X-Uid selects the acting uid and is required.
	code, _, raw := verifyKeyRequest(t, http.MethodPost, ts.URL, map[string]string{
		"Authorization": "Bearer mcm_dynamic_third_party", "X-Uid": "55",
	})
	if code != http.StatusOK {
		t.Fatalf("third_party bearer verify: status=%d body=%s", code, raw)
	}
	got := decodeVerifyKey(t, raw)
	if !got.Valid || got.AuthMode != "bearer" || got.CallerType != "third_party" || got.CallerName != "partner-acme" || got.KeyID != "mcpk_tp_verify" || got.UID != 55 || !got.Restricted {
		t.Fatalf("third_party bearer payload: %+v", got)
	}
	if len(got.AllowedTools) != 2 || got.AllowedTools[0] != "list_notes" || got.AllowedTools[1] != "get_note" {
		t.Fatalf("third_party allowedTools: %+v", got.AllowedTools)
	}
	if got.ExpiresAt == nil || *got.ExpiresAt != exp.Format(time.RFC3339) {
		t.Fatalf("third_party expiresAt = %v, want %s", got.ExpiresAt, exp.Format(time.RFC3339))
	}
	if strings.Contains(raw, "mcm_dynamic_third_party") {
		t.Fatalf("verify response leaked the raw key: %s", raw)
	}

	// The same third_party key may also be presented as apikey + X-Uid.
	code, _, raw = verifyKeyRequest(t, http.MethodPost, ts.URL, map[string]string{
		"apikey": "mcm_dynamic_third_party", "X-Uid": "56",
	})
	if code != http.StatusOK {
		t.Fatalf("third_party apikey verify: status=%d body=%s", code, raw)
	}
	got = decodeVerifyKey(t, raw)
	if got.AuthMode != "service" || got.CallerType != "third_party" || got.UID != 56 || !got.Restricted {
		t.Fatalf("third_party apikey payload: %+v", got)
	}

	// A third_party key without X-Uid is not a valid verify request.
	code, _, raw = verifyKeyRequest(t, http.MethodPost, ts.URL, map[string]string{
		"Authorization": "Bearer mcm_dynamic_third_party",
	})
	if code != http.StatusUnauthorized || !strings.Contains(raw, "X-Uid") {
		t.Fatalf("third_party verify without X-Uid: status=%d body=%s", code, raw)
	}

	// External key: introspection reports the bound uid even if X-Uid differs.
	v.info = keyauth.KeyInfo{
		Valid: true, KeyID: "mcpk_ext_verify", CallerType: keyauth.CallerExternal, CallerName: "cli",
		AllowedTools: []string{"list_boards"}, BoundUID: int64Ptr(77),
	}
	code, _, raw = verifyKeyRequest(t, http.MethodPost, ts.URL, map[string]string{
		"Authorization": "Bearer mcm_dynamic_external", "X-Uid": "999",
	})
	if code != http.StatusOK {
		t.Fatalf("external verify: status=%d body=%s", code, raw)
	}
	got = decodeVerifyKey(t, raw)
	if !got.Valid || got.CallerType != "external" || got.UID != 77 || !got.Restricted || len(got.AllowedTools) != 1 || got.AllowedTools[0] != "list_boards" {
		t.Fatalf("external verify payload: %+v", got)
	}

	// Rejected and unavailable credentials follow the same status contract as /mcp.
	v.info = keyauth.KeyInfo{Valid: false, Reason: "revoked"}
	code, _, raw = verifyKeyRequest(t, http.MethodPost, ts.URL, map[string]string{
		"Authorization": "Bearer mcm_dynamic_third_party", "X-Uid": "55",
	})
	if code != http.StatusUnauthorized {
		t.Fatalf("revoked key verify: status=%d body=%s, want 401", code, raw)
	}
	v.err = errors.New("app-admin unreachable")
	code, _, raw = verifyKeyRequest(t, http.MethodPost, ts.URL, map[string]string{
		"Authorization": "Bearer mcm_dynamic_third_party", "X-Uid": "55",
	})
	if code != http.StatusServiceUnavailable {
		t.Fatalf("verifier outage verify: status=%d body=%s, want 503", code, raw)
	}
}

// The introspection endpoint rides the same mcpChain as /mcp: the global token
// bucket must throttle it with the same 429 + Retry-After behavior instead of
// letting unlimited unauthenticated/authenticated probes through.
func TestVerifyKeyEndpointSharesRateLimitChain(t *testing.T) {
	reg := metrics.New()
	cfg := handlerTestConfig(reg)
	cfg.Server.RateLimitRPS = 0.001
	cfg.Server.RateLimitBurst = 1
	ts := startMCPHTTP(t, cfg)
	headers := map[string]string{"Authorization": "Bearer " + handlerTestToken}

	code, _, raw := verifyKeyRequest(t, http.MethodPost, ts.URL, headers)
	if code != http.StatusOK {
		t.Fatalf("first verify = %d %s, want 200", code, raw)
	}
	code, hdr, raw := verifyKeyRequest(t, http.MethodPost, ts.URL, headers)
	if code != http.StatusTooManyRequests || hdr.Get("Retry-After") == "" {
		t.Fatalf("second verify = %d retry=%q body=%s, want 429 + Retry-After", code, hdr.Get("Retry-After"), raw)
	}
	requireMetricLine(t, reg.Render(), `contentmcp_responses_total{code="429"} 1`)
}
