package oauthverify

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"
)

const (
	testIssuer       = "https://issuer.test"
	testResource     = "https://mcp.test/mindbase/api/v1/mcp"
	testClientID     = "mcp-resource-server"
	testClientSecret = "s3cr+t/=&? secret"
)

// fixedNow keeps exp/nbf assertions deterministic. 2027-01-15T08:00:00Z.
var fixedNow = time.Unix(1_800_000_000, 0).UTC()

func baseClaims() map[string]any {
	return map[string]any{
		"active":      true,
		"scope":       "mcp:tool:list_notes mcp:tool:get_note",
		"client_id":   "partner-acme",
		"client_name": "Partner Acme",
		"sub":         "42",
		"uid":         42,
		"aud":         testResource,
		"iss":         testIssuer,
		"exp":         fixedNow.Add(time.Hour).Unix(),
		"iat":         fixedNow.Unix(),
		"nbf":         fixedNow.Add(-time.Minute).Unix(),
		"jti":         "mbo_tok_abc",
		"token_type":  "Bearer",
		"grant_type":  "authorization_code",
	}
}

func writeJSON(w http.ResponseWriter, v any) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(v)
}

func startIntrospection(t *testing.T, claims map[string]any) (*httptest.Server, *HTTPVerifier) {
	t.Helper()
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, claims)
	}))
	t.Cleanup(ts.Close)
	v := NewHTTPVerifier(Config{
		Issuer:           testIssuer,
		ResourceURL:      testResource,
		IntrospectionURL: ts.URL + "/oauth/introspect",
		ClientID:         testClientID,
		ClientSecret:     testClientSecret,
		Now:              func() time.Time { return fixedNow },
	})
	return ts, v
}

// TestVerifyIntrospectionRequestAndResult pins the RFC 7662 wire format: form
// body with token + token_type_hint=access_token, HTTP Basic with RFC 6749
// form-urlencoded credentials, and the parsed TokenInfo including scope->tool
// mapping (order preserved, duplicates removed, unknown scopes ignored).
func TestVerifyIntrospectionRequestAndResult(t *testing.T) {
	const rawToken = "mbo_at_very_secret_token_value"
	exp := fixedNow.Add(time.Hour).Unix()
	iat := fixedNow.Unix()
	nbf := fixedNow.Add(-time.Minute).Unix()

	var calls int
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		if r.Method != http.MethodPost || r.URL.Path != "/oauth/introspect" {
			t.Errorf("introspection request = %s %s, want POST /oauth/introspect", r.Method, r.URL.Path)
		}
		if ct := r.Header.Get("Content-Type"); !strings.HasPrefix(ct, "application/x-www-form-urlencoded") {
			t.Errorf("Content-Type = %q, want application/x-www-form-urlencoded", ct)
		}
		if acc := r.Header.Get("Accept"); acc != "application/json" {
			t.Errorf("Accept = %q, want application/json", acc)
		}
		user, pass, ok := r.BasicAuth()
		if !ok {
			t.Errorf("missing HTTP Basic credentials")
		}
		// RFC 6749 section 2.3.1: credentials are form-urlencoded before Basic.
		if user != url.QueryEscape(testClientID) || pass != url.QueryEscape(testClientSecret) {
			t.Errorf("Basic credentials = %q/%q, want QueryEscape(%q)/QueryEscape(%q)", user, pass, testClientID, testClientSecret)
		}
		if u, _ := url.QueryUnescape(user); u != testClientID {
			t.Errorf("decoded basic user = %q, want %q", u, testClientID)
		}
		if p, _ := url.QueryUnescape(pass); p != testClientSecret {
			t.Errorf("decoded basic password = %q, want %q", p, testClientSecret)
		}
		if err := r.ParseForm(); err != nil {
			t.Errorf("ParseForm: %v", err)
		}
		if got := r.PostForm.Get("token"); got != rawToken {
			t.Errorf("form token = %q, want raw token", got)
		}
		if got := r.PostForm.Get("token_type_hint"); got != "access_token" {
			t.Errorf("token_type_hint = %q, want access_token", got)
		}
		writeJSON(w, map[string]any{
			"active":      true,
			"scope":       "mcp:tool:list_notes mcp:tool:get_note mcp:tool:list_notes openid mcp:other:thing mcp:tool:",
			"client_id":   "partner-acme",
			"client_name": "Partner Acme",
			"sub":         "42",
			"uid":         42,
			"aud":         []string{"https://other.example", testResource},
			"iss":         testIssuer,
			"exp":         exp,
			"iat":         iat,
			"nbf":         nbf,
			"jti":         "mbo_tok_abc",
			"token_type":  "Bearer",
			"grant_type":  "authorization_code",
		})
	}))
	t.Cleanup(ts.Close)
	v := NewHTTPVerifier(Config{
		Issuer:           testIssuer,
		ResourceURL:      testResource,
		IntrospectionURL: ts.URL + "/oauth/introspect",
		ClientID:         testClientID,
		ClientSecret:     testClientSecret,
		Now:              func() time.Time { return fixedNow },
	})

	info, err := v.Verify(t.Context(), rawToken)
	if err != nil {
		t.Fatalf("Verify: %v", err)
	}
	if !info.Valid {
		t.Fatalf("Valid = false (reason %q), want true", info.Reason)
	}
	if info.UID != 42 || info.Subject != "42" {
		t.Errorf("uid/sub = %d/%q, want 42/\"42\"", info.UID, info.Subject)
	}
	if info.ClientID != "partner-acme" || info.ClientName != "Partner Acme" {
		t.Errorf("client = %q/%q", info.ClientID, info.ClientName)
	}
	if info.JTI != "mbo_tok_abc" || info.TokenType != "Bearer" || info.GrantType != "authorization_code" {
		t.Errorf("jti/token_type/grant_type = %q/%q/%q", info.JTI, info.TokenType, info.GrantType)
	}
	if info.Issuer != testIssuer {
		t.Errorf("issuer = %q", info.Issuer)
	}
	if len(info.Audience) != 2 || info.Audience[0] != "https://other.example" || info.Audience[1] != testResource {
		t.Errorf("audience = %v", info.Audience)
	}
	if info.ExpiresAt.Unix() != exp || info.IssuedAt.Unix() != iat || info.NotBefore.Unix() != nbf {
		t.Errorf("times = exp %d iat %d nbf %d, want %d/%d/%d", info.ExpiresAt.Unix(), info.IssuedAt.Unix(), info.NotBefore.Unix(), exp, iat, nbf)
	}
	wantTools := []string{"list_notes", "get_note"}
	if len(info.AllowedTools) != len(wantTools) || info.AllowedTools[0] != wantTools[0] || info.AllowedTools[1] != wantTools[1] {
		t.Errorf("AllowedTools = %v, want %v (ordered, deduped, unknown scopes ignored)", info.AllowedTools, wantTools)
	}
	if calls != 1 {
		t.Fatalf("introspection calls = %d, want 1", calls)
	}

	// Second Verify is served from the short positive cache.
	info2, err := v.Verify(t.Context(), rawToken)
	if err != nil || !info2.Valid || calls != 1 {
		t.Fatalf("cached Verify = valid %v err %v calls %d, want cached valid / 1 call", info2.Valid, err, calls)
	}

	// The cache is keyed by SHA-256 hex, never by (or containing) the raw token.
	v.mu.Lock()
	defer v.mu.Unlock()
	if len(v.cache) != 1 {
		t.Fatalf("cache entries = %d, want 1", len(v.cache))
	}
	for key := range v.cache {
		if len(key) != 64 || strings.Contains(key, rawToken) {
			t.Errorf("cache key is not a SHA-256 hex digest: %q", key)
		}
		if key != tokenDigest(rawToken) {
			t.Errorf("cache key = %q, want sha256(token)", key)
		}
	}
}

// TestVerifyUIDAndAudienceShapes covers the compatibility rules: uid may be a
// JSON number or numeric string (int64 precision preserved above 2^53), and
// aud may be a string or an array of strings.
func TestVerifyUIDAndAudienceShapes(t *testing.T) {
	_, v := startIntrospection(t, func() map[string]any {
		c := baseClaims()
		c["uid"] = "9007199254740993" // 2^53 + 1: lost if decoded through float64
		c["sub"] = "9007199254740993"
		c["aud"] = testResource
		return c
	}())
	info, err := v.Verify(t.Context(), "mbo_at_precision")
	if err != nil || !info.Valid {
		t.Fatalf("string uid Verify = %+v, err %v", info, err)
	}
	if info.UID != 9007199254740993 {
		t.Fatalf("uid = %d, want 9007199254740993 (int64 precision)", info.UID)
	}

	_, v2 := startIntrospection(t, func() map[string]any {
		c := baseClaims()
		c["uid"] = int64(77)
		c["aud"] = []any{"https://other.example", testResource}
		return c
	}())
	info, err = v2.Verify(t.Context(), "mbo_at_number_uid")
	if err != nil || !info.Valid || info.UID != 77 {
		t.Fatalf("numeric uid + aud array Verify = %+v, err %v", info, err)
	}
}

// TestVerifyRejectsInvalidTokens covers every active=true policy check. Each
// rejection is an invalid result (Valid=false, nil error) cached with the short
// negative TTL; malformed responses are ErrUnavailable instead.
func TestVerifyRejectsInvalidTokens(t *testing.T) {
	nowUnix := fixedNow.Unix()
	cases := []struct {
		name       string
		mutate     func(c map[string]any)
		wantReason string
		wantErr    bool
	}{
		{"inactive", func(c map[string]any) { c["active"] = false }, "inactive", false},
		{"issuer mismatch", func(c map[string]any) { c["iss"] = "https://evil.example" }, "issuer_mismatch", false},
		{"audience string mismatch", func(c map[string]any) { c["aud"] = "https://other.example/mcp" }, "audience_mismatch", false},
		{"audience array missing resource", func(c map[string]any) { c["aud"] = []string{"https://a.example", "https://b.example"} }, "audience_mismatch", false},
		{"audience missing", func(c map[string]any) { delete(c, "aud") }, "audience_mismatch", false},
		{"expired", func(c map[string]any) { c["exp"] = nowUnix - 10 }, "token_expired", false},
		{"exp equals now", func(c map[string]any) { c["exp"] = nowUnix }, "token_expired", false},
		{"exp missing", func(c map[string]any) { delete(c, "exp") }, "missing_exp", false},
		{"nbf far future", func(c map[string]any) { c["nbf"] = nowUnix + 3600 }, "token_not_yet_valid", false},
		{"malformed uid", func(c map[string]any) { c["uid"] = "not-a-number" }, "", true},
		{"negative uid", func(c map[string]any) { c["uid"] = -5 }, "", true},
		{"malformed aud type", func(c map[string]any) { c["aud"] = 123 }, "", true},
		{"malformed exp type", func(c map[string]any) { c["exp"] = "tomorrow" }, "", true},
		{"malformed scope type", func(c map[string]any) { c["scope"] = 12 }, "", true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			claims := baseClaims()
			tc.mutate(claims)
			_, v := startIntrospection(t, claims)
			info, err := v.Verify(t.Context(), "mbo_at_case")
			if tc.wantErr {
				if !errors.Is(err, ErrUnavailable) {
					t.Fatalf("err = %v, want ErrUnavailable", err)
				}
				return
			}
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if info.Valid {
				t.Fatalf("Valid = true, want false")
			}
			if info.Reason != tc.wantReason {
				t.Fatalf("Reason = %q, want %q", info.Reason, tc.wantReason)
			}
			// Rejections are cached: the second Verify must not call the AS again.
			v.mu.Lock()
			entries := len(v.cache)
			v.mu.Unlock()
			if entries != 1 {
				t.Fatalf("negative cache entries = %d, want 1", entries)
			}
		})
	}
}

// TestVerifyNbfWithinSkewAccepted verifies the small nbf tolerance while exp
// stays strict.
func TestVerifyNbfWithinSkewAccepted(t *testing.T) {
	claims := baseClaims()
	claims["nbf"] = fixedNow.Add(3 * time.Second).Unix() // within 5s skew
	_, v := startIntrospection(t, claims)
	info, err := v.Verify(t.Context(), "mbo_at_nbf")
	if err != nil || !info.Valid {
		t.Fatalf("nbf within skew: info %+v err %v, want valid", info, err)
	}
}

// TestVerifyUnavailableOnDependencyFailures pins fail-closed behavior: non-200,
// malformed bodies and transport errors wrap ErrUnavailable and are not cached.
func TestVerifyUnavailableOnDependencyFailures(t *testing.T) {
	rawToken := "mbo_at_do_not_leak_me"
	cases := []struct {
		name    string
		handler http.HandlerFunc
	}{
		{"http 500", func(w http.ResponseWriter, _ *http.Request) { http.Error(w, "boom", http.StatusInternalServerError) }},
		{"http 401", func(w http.ResponseWriter, _ *http.Request) { http.Error(w, "bad client", http.StatusUnauthorized) }},
		{"http 400", func(w http.ResponseWriter, _ *http.Request) { http.Error(w, "bad request", http.StatusBadRequest) }},
		{"invalid json", func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte("{not json")) }},
		{"empty body", func(w http.ResponseWriter, _ *http.Request) {}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var calls int
			ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls++
				tc.handler(w, r)
			}))
			t.Cleanup(ts.Close)
			v := NewHTTPVerifier(Config{
				Issuer: testIssuer, ResourceURL: testResource,
				IntrospectionURL: ts.URL + "/oauth/introspect",
				ClientID:         testClientID, ClientSecret: testClientSecret,
				Now: func() time.Time { return fixedNow },
			})
			for i := 0; i < 2; i++ {
				info, err := v.Verify(t.Context(), rawToken)
				if !errors.Is(err, ErrUnavailable) {
					t.Fatalf("call %d: err = %v, want ErrUnavailable (info %+v)", i, err, info)
				}
				if strings.Contains(err.Error(), rawToken) {
					t.Fatalf("error leaked the raw token: %v", err)
				}
			}
			if calls != 2 {
				t.Fatalf("introspection calls = %d, want 2 (failures must not be cached)", calls)
			}
		})
	}

	t.Run("network error", func(t *testing.T) {
		ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {}))
		addr := ts.URL
		ts.Close()
		v := NewHTTPVerifier(Config{
			Issuer: testIssuer, ResourceURL: testResource,
			IntrospectionURL: addr + "/oauth/introspect",
			ClientID:         testClientID, ClientSecret: testClientSecret,
			Timeout: 500 * time.Millisecond,
			Now:     func() time.Time { return fixedNow },
		})
		if _, err := v.Verify(t.Context(), rawToken); !errors.Is(err, ErrUnavailable) {
			t.Fatalf("network error err = %v, want ErrUnavailable", err)
		}
	})

	t.Run("timeout", func(t *testing.T) {
		release := make(chan struct{})
		ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			select {
			case <-release:
			case <-r.Context().Done():
			}
		}))
		t.Cleanup(func() { close(release); ts.Close() })
		v := NewHTTPVerifier(Config{
			Issuer: testIssuer, ResourceURL: testResource,
			IntrospectionURL: ts.URL + "/oauth/introspect",
			ClientID:         testClientID, ClientSecret: testClientSecret,
			Timeout: 80 * time.Millisecond,
			Now:     func() time.Time { return fixedNow },
		})
		if _, err := v.Verify(t.Context(), rawToken); !errors.Is(err, ErrUnavailable) {
			t.Fatalf("timeout err = %v, want ErrUnavailable", err)
		}
	})
}

// TestVerifyCacheTTLsAndExpiryCap pins positive TTL, negative TTL, and the
// rule that a cached positive result never outlives the token exp.
func TestVerifyCacheTTLsAndExpiryCap(t *testing.T) {
	now := fixedNow
	var calls int
	var mode string
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		_ = r.ParseForm()
		switch r.PostForm.Get("token") {
		case "mbo_at_good":
			c := baseClaims()
			c["exp"] = now.Add(time.Hour).Unix()
			writeJSON(w, c)
		case "mbo_at_short":
			c := baseClaims()
			c["exp"] = fixedNow.Add(3 * time.Second).Unix()
			writeJSON(w, c)
		case "mbo_at_bad":
			if mode == "inactive" {
				writeJSON(w, map[string]any{"active": false})
				return
			}
			c := baseClaims()
			c["iss"] = "https://other-issuer.example"
			writeJSON(w, c)
		default:
			writeJSON(w, map[string]any{"active": false})
		}
	}))
	t.Cleanup(ts.Close)
	v := NewHTTPVerifier(Config{
		Issuer: testIssuer, ResourceURL: testResource,
		IntrospectionURL: ts.URL + "/oauth/introspect",
		ClientID:         testClientID, ClientSecret: testClientSecret,
		CacheTTL: 15 * time.Second, NegativeCacheTTL: 5 * time.Second,
		Now: func() time.Time { return now },
	})

	// Positive TTL: reused for < 15s, refreshed after.
	if info, err := v.Verify(t.Context(), "mbo_at_good"); err != nil || !info.Valid || calls != 1 {
		t.Fatalf("first good Verify = %+v err %v calls %d", info, err, calls)
	}
	now = now.Add(14 * time.Second)
	if info, err := v.Verify(t.Context(), "mbo_at_good"); err != nil || !info.Valid || calls != 1 {
		t.Fatalf("cached good Verify = %+v err %v calls %d, want cached", info, err, calls)
	}
	now = now.Add(2 * time.Second)
	if info, err := v.Verify(t.Context(), "mbo_at_good"); err != nil || !info.Valid || calls != 2 {
		t.Fatalf("expired cache good Verify = %+v err %v calls %d, want refresh", info, err, calls)
	}

	// Negative TTL: invalid result reused for < 5s, refreshed after.
	now = fixedNow
	calls = 0
	if info, err := v.Verify(t.Context(), "mbo_at_bad"); err != nil || info.Valid || calls != 1 {
		t.Fatalf("first bad Verify = %+v err %v calls %d", info, err, calls)
	}
	now = now.Add(4 * time.Second)
	if info, err := v.Verify(t.Context(), "mbo_at_bad"); err != nil || info.Valid || calls != 1 {
		t.Fatalf("cached bad Verify = %+v err %v calls %d, want cached", info, err, calls)
	}
	now = now.Add(2 * time.Second)
	if info, err := v.Verify(t.Context(), "mbo_at_bad"); err != nil || info.Valid || calls != 2 {
		t.Fatalf("expired negative cache Verify = %+v err %v calls %d, want refresh", info, err, calls)
	}

	// A positive cache entry is capped at the token exp (3s here, TTL is 15s).
	now = fixedNow
	calls = 0
	if info, err := v.Verify(t.Context(), "mbo_at_short"); err != nil || !info.Valid || calls != 1 {
		t.Fatalf("short token Verify = %+v err %v calls %d", info, err, calls)
	}
	now = fixedNow.Add(2 * time.Second)
	if info, err := v.Verify(t.Context(), "mbo_at_short"); err != nil || !info.Valid || calls != 1 {
		t.Fatalf("short token within exp should be cached: %+v err %v calls %d", info, err, calls)
	}
	now = fixedNow.Add(4 * time.Second) // past exp, still within CacheTTL
	if info, err := v.Verify(t.Context(), "mbo_at_short"); err != nil || info.Valid || calls != 2 {
		t.Fatalf("short token past exp = %+v err %v calls %d, want invalid + refresh", info, err, calls)
	}
}

func TestVerifyDisabledAndDefaults(t *testing.T) {
	var zero HTTPVerifier
	if zero.Enabled() {
		t.Fatal("zero verifier must not be enabled")
	}
	base := Config{Issuer: testIssuer, ResourceURL: testResource, IntrospectionURL: "http://127.0.0.1:1/oauth/introspect", ClientID: testClientID, ClientSecret: testClientSecret}
	if !NewHTTPVerifier(base).Enabled() {
		t.Fatal("complete config must be enabled")
	}
	for _, mutate := range []func(*Config){
		func(c *Config) { c.Issuer = "" },
		func(c *Config) { c.ResourceURL = "" },
		func(c *Config) { c.IntrospectionURL = "" },
		func(c *Config) { c.ClientID = "" },
		func(c *Config) { c.ClientSecret = "" },
	} {
		cfg := base
		mutate(&cfg)
		if NewHTTPVerifier(cfg).Enabled() {
			t.Fatalf("partial config must be disabled: %+v", cfg)
		}
	}
	v := NewHTTPVerifier(Config{})
	if _, err := v.Verify(t.Context(), "mbo_at_x"); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("disabled Verify err = %v, want ErrUnavailable", err)
	}

	def := NewHTTPVerifier(base)
	if def.timeout != 2*time.Second || def.cacheTTL != 15*time.Second || def.negativeCacheTTL != 5*time.Second || def.maxEntries != 1024 {
		t.Fatalf("defaults = timeout %v cache %v negative %v max %d", def.timeout, def.cacheTTL, def.negativeCacheTTL, def.maxEntries)
	}
	// The default client must not consult environment HTTP proxies.
	tr, ok := def.client.Transport.(*http.Transport)
	if !ok || tr.Proxy != nil {
		t.Fatalf("default introspection transport must disable proxy: %#v", def.client.Transport)
	}
	// Negative TTL is clamped to the positive TTL.
	clamped := NewHTTPVerifier(Config{Issuer: testIssuer, ResourceURL: testResource, IntrospectionURL: base.IntrospectionURL, ClientID: testClientID, ClientSecret: testClientSecret, CacheTTL: 3 * time.Second, NegativeCacheTTL: 30 * time.Second})
	if clamped.negativeCacheTTL != 3*time.Second {
		t.Fatalf("negativeCacheTTL = %v, want clamped to 3s", clamped.negativeCacheTTL)
	}
}

func TestVerifyEmptyTokenIsInvalidWithoutFetch(t *testing.T) {
	_, v := startIntrospection(t, baseClaims())
	info, err := v.Verify(t.Context(), "   ")
	if err != nil || info.Valid || info.Reason != "empty_token" {
		t.Fatalf("empty token = %+v err %v, want invalid empty_token", info, err)
	}
}

func TestToolsFromScope(t *testing.T) {
	cases := []struct {
		scope string
		want  []string
	}{
		{"", []string{}},
		{"openid profile email", []string{}},
		{"mcp:tool:list_notes", []string{"list_notes"}},
		{"mcp:tool:list_notes mcp:tool:get_note mcp:tool:list_notes", []string{"list_notes", "get_note"}},
		{"openid mcp:tool:update_board mcp:other:thing mcp:tool: mcp:tool:get_board", []string{"update_board", "get_board"}},
		{"  mcp:tool:save_quiz\tmcp:tool:save_grading  ", []string{"save_quiz", "save_grading"}},
	}
	for _, tc := range cases {
		got := ToolsFromScope(tc.scope)
		if len(got) != len(tc.want) {
			t.Fatalf("ToolsFromScope(%q) = %v, want %v", tc.scope, got, tc.want)
		}
		for i := range got {
			if got[i] != tc.want[i] {
				t.Fatalf("ToolsFromScope(%q) = %v, want %v", tc.scope, got, tc.want)
			}
		}
	}
}

func TestVerifyLargeInt64UIDNumber(t *testing.T) {
	// JSON number 9007199254740993 must not go through float64 (would become 9007199254740992).
	_, v := startIntrospection(t, func() map[string]any {
		c := baseClaims()
		c["uid"] = json.Number("9007199254740993")
		return c
	}())
	info, err := v.Verify(t.Context(), "mbo_at_big_number")
	if err != nil || !info.Valid || info.UID != 9007199254740993 {
		t.Fatalf("big numeric uid = %+v err %v, want 9007199254740993", info, err)
	}
}
