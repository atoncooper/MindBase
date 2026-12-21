// Package oauthverify validates opaque OAuth 2.1 access tokens (mbo_at_...)
// for the app-content-mcp Resource Server by calling app-user's RFC 7662
// introspection endpoint.
//
// Security properties:
//   - the raw token is sent only in the introspection form body (never logged,
//     never used as a cache key); cache keys are SHA-256 hex digests;
//   - active=true responses must carry iss == configured issuer, an aud
//     containing the configured resource URL, and a future exp; otherwise the
//     token is invalid (401);
//   - network errors, non-200 responses and malformed bodies are dependency
//     failures (ErrUnavailable -> 503 fail closed) and are never cached;
//   - positive results are cached for at most CacheTTL and never past the
//     token's own exp; invalid results are cached for NegativeCacheTTL.
package oauthverify

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"
)

// TokenPrefix is the opaque access-token prefix issued by app-user. Only
// Bearer credentials with this prefix are routed to OAuth introspection;
// every other Bearer value keeps using the dynamic API key verifier.
const TokenPrefix = "mbo_at_"

// ErrUnavailable marks an introspection dependency failure (network, timeout,
// non-200, malformed response). Callers must deny the request (503 fail closed).
var ErrUnavailable = errors.New("oauth token introspection unavailable")

// clockSkew is the only tolerance applied: a small allowance for nbf when the
// AS and RS clocks are a few seconds apart. exp is enforced strictly (exp > now)
// so an expired token is never accepted from cache or from the wire.
const clockSkew = 5 * time.Second

// Config configures the HTTP verifier.
type Config struct {
	Issuer           string
	ResourceURL      string
	IntrospectionURL string
	ClientID         string
	ClientSecret     string
	CacheTTL         time.Duration
	NegativeCacheTTL time.Duration
	Timeout          time.Duration
	MaxEntries       int
	HTTPClient       *http.Client
	Now              func() time.Time
}

// TokenInfo is the authorization result for one access token. Valid is true
// only when the token is active and passed iss/aud/exp validation.
type TokenInfo struct {
	Valid        bool
	UID          int64 // acting uid from the introspection `uid` field; 0 means the caller must supply X-Uid
	Subject      string
	ClientID     string
	ClientName   string
	Scope        string
	AllowedTools []string
	JTI          string
	Issuer       string
	Audience     []string
	TokenType    string
	GrantType    string
	ExpiresAt    time.Time
	IssuedAt     time.Time
	NotBefore    time.Time
	Reason       string // set when Valid is false (audit/debug only; never contains the token)
}

type cacheEntry struct {
	info      TokenInfo
	expiresAt time.Time
}

// HTTPVerifier calls POST {IntrospectionURL} with the token and an RFC 7662
// response is validated and cached. It implements serve.OAuthVerifier.
type HTTPVerifier struct {
	issuer           string
	resourceURL      string
	introspectionURL string
	clientID         string
	clientSecret     string
	cacheTTL         time.Duration
	negativeCacheTTL time.Duration
	timeout          time.Duration
	maxEntries       int
	client           *http.Client
	now              func() time.Time

	mu    sync.Mutex
	cache map[string]cacheEntry
}

// NewHTTPVerifier builds a verifier with safe defaults.
func NewHTTPVerifier(cfg Config) *HTTPVerifier {
	timeout := cfg.Timeout
	if timeout <= 0 {
		timeout = 2 * time.Second
	}
	cacheTTL := cfg.CacheTTL
	if cacheTTL <= 0 {
		cacheTTL = 15 * time.Second
	}
	negativeTTL := cfg.NegativeCacheTTL
	if negativeTTL <= 0 {
		negativeTTL = 5 * time.Second
	}
	if negativeTTL > cacheTTL {
		negativeTTL = cacheTTL
	}
	maxEntries := cfg.MaxEntries
	if maxEntries <= 0 {
		maxEntries = 1024
	}
	client := cfg.HTTPClient
	if client == nil {
		// The introspection endpoint is internal; never route the token through
		// an environment HTTP proxy (which could be user-influenced).
		transport := http.DefaultTransport.(*http.Transport).Clone()
		transport.Proxy = nil
		client = &http.Client{Timeout: timeout, Transport: transport}
	}
	now := cfg.Now
	if now == nil {
		now = time.Now
	}
	return &HTTPVerifier{
		issuer:           strings.TrimRight(strings.TrimSpace(cfg.Issuer), "/"),
		resourceURL:      strings.TrimSpace(cfg.ResourceURL),
		introspectionURL: strings.TrimSpace(cfg.IntrospectionURL),
		clientID:         strings.TrimSpace(cfg.ClientID),
		clientSecret:     strings.TrimSpace(cfg.ClientSecret),
		cacheTTL:         cacheTTL,
		negativeCacheTTL: negativeTTL,
		timeout:          timeout,
		maxEntries:       maxEntries,
		client:           client,
		now:              now,
		cache:            make(map[string]cacheEntry),
	}
}

// Enabled reports whether every credential-bearing OAuth setting is present.
func (v *HTTPVerifier) Enabled() bool {
	return v != nil && v.issuer != "" && v.resourceURL != "" && v.introspectionURL != "" && v.clientID != "" && v.clientSecret != ""
}

// Verify returns a cached introspection result when fresh, otherwise asks the
// authorization server. Invalid tokens are a (cached) result with Valid=false
// and a nil error; dependency failures return an error wrapping ErrUnavailable.
func (v *HTTPVerifier) Verify(ctx context.Context, rawToken string) (TokenInfo, error) {
	if !v.Enabled() {
		return TokenInfo{}, fmt.Errorf("%w: oauth introspection is not configured", ErrUnavailable)
	}
	rawToken = strings.TrimSpace(rawToken)
	if rawToken == "" {
		return TokenInfo{Valid: false, Reason: "empty_token"}, nil
	}
	digest := tokenDigest(rawToken)
	if cached, ok := v.lookup(digest, v.now()); ok {
		return cached, nil
	}
	info, err := v.fetch(ctx, rawToken)
	if err != nil {
		return TokenInfo{}, err
	}
	now := v.now()
	ttl := v.cacheTTL
	if !info.Valid {
		ttl = v.negativeCacheTTL
	} else if !info.ExpiresAt.IsZero() {
		// Never serve a cached positive result past the token's own exp.
		if remaining := info.ExpiresAt.Sub(now); remaining < ttl {
			ttl = remaining
		}
	}
	if ttl > 0 {
		v.store(digest, info, now.Add(ttl))
	}
	return info, nil
}

// tokenDigest is the only token-derived value kept in memory or logs: the
// SHA-256 hex digest. Raw tokens are never stored as cache keys.
func tokenDigest(rawToken string) string {
	sum := sha256.Sum256([]byte(rawToken))
	return hex.EncodeToString(sum[:])
}

func (v *HTTPVerifier) lookup(digest string, now time.Time) (TokenInfo, bool) {
	v.mu.Lock()
	defer v.mu.Unlock()
	entry, ok := v.cache[digest]
	if !ok {
		return TokenInfo{}, false
	}
	if !now.Before(entry.expiresAt) {
		delete(v.cache, digest)
		return TokenInfo{}, false
	}
	return entry.info, true
}

func (v *HTTPVerifier) store(digest string, info TokenInfo, expiresAt time.Time) {
	v.mu.Lock()
	defer v.mu.Unlock()
	if len(v.cache) >= v.maxEntries {
		// Drop expired entries first; if still full, evict arbitrary entries.
		now := v.now()
		for key, entry := range v.cache {
			if !now.Before(entry.expiresAt) {
				delete(v.cache, key)
			}
		}
		for key := range v.cache {
			if len(v.cache) < v.maxEntries {
				break
			}
			delete(v.cache, key)
		}
	}
	v.cache[digest] = cacheEntry{info: info, expiresAt: expiresAt}
}

// introspectionResponse is the subset of the RFC 7662 response the Resource
// Server consumes. Numbers and uid are kept as raw JSON so int64 uids are
// parsed exactly (never through float64).
type introspectionResponse struct {
	Active     bool            `json:"active"`
	Scope      json.RawMessage `json:"scope"`
	ClientID   string          `json:"client_id"`
	ClientName string          `json:"client_name"`
	Sub        json.RawMessage `json:"sub"`
	UID        json.RawMessage `json:"uid"`
	Aud        json.RawMessage `json:"aud"`
	Iss        string          `json:"iss"`
	Exp        json.RawMessage `json:"exp"`
	Iat        json.RawMessage `json:"iat"`
	Nbf        json.RawMessage `json:"nbf"`
	JTI        string          `json:"jti"`
	TokenType  string          `json:"token_type"`
	GrantType  string          `json:"grant_type"`
}

func (v *HTTPVerifier) fetch(ctx context.Context, rawToken string) (TokenInfo, error) {
	form := url.Values{}
	form.Set("token", rawToken)
	form.Set("token_type_hint", "access_token")
	callCtx, cancel := context.WithTimeout(ctx, v.timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(callCtx, http.MethodPost, v.introspectionURL, strings.NewReader(form.Encode()))
	if err != nil {
		return TokenInfo{}, fmt.Errorf("%w: build request: %v", ErrUnavailable, err)
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.Header.Set("Accept", "application/json")
	// RFC 6749 section 2.3.1: client_id/client_secret are form-urlencoded before
	// being placed in the HTTP Basic credentials.
	req.SetBasicAuth(url.QueryEscape(v.clientID), url.QueryEscape(v.clientSecret))
	resp, err := v.client.Do(req)
	if err != nil {
		return TokenInfo{}, fmt.Errorf("%w: request failed: %v", ErrUnavailable, err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 64<<10))
	if err != nil {
		return TokenInfo{}, fmt.Errorf("%w: read response: %v", ErrUnavailable, err)
	}
	if resp.StatusCode != http.StatusOK {
		return TokenInfo{}, fmt.Errorf("%w: introspection returned HTTP %d", ErrUnavailable, resp.StatusCode)
	}
	return v.evaluate(body)
}

// evaluate parses and validates one RFC 7662 response body. A malformed body
// is a dependency failure (ErrUnavailable); a well-formed inactive or
// out-of-policy token is an invalid result (Valid=false, nil error).
func (v *HTTPVerifier) evaluate(body []byte) (TokenInfo, error) {
	var payload introspectionResponse
	if err := json.Unmarshal(body, &payload); err != nil {
		return TokenInfo{}, fmt.Errorf("%w: invalid introspection response", ErrUnavailable)
	}
	if !payload.Active {
		return TokenInfo{Valid: false, Reason: "inactive"}, nil
	}
	scope, err := parseScope(payload.Scope)
	if err != nil {
		return TokenInfo{}, fmt.Errorf("%w: invalid scope in introspection response", ErrUnavailable)
	}
	audience, err := parseAudience(payload.Aud)
	if err != nil {
		return TokenInfo{}, fmt.Errorf("%w: invalid aud in introspection response", ErrUnavailable)
	}
	uid, _, err := parseUID(payload.UID)
	if err != nil {
		return TokenInfo{}, fmt.Errorf("%w: invalid uid in introspection response", ErrUnavailable)
	}
	subject, err := parseStringOrNumber(payload.Sub)
	if err != nil {
		return TokenInfo{}, fmt.Errorf("%w: invalid sub in introspection response", ErrUnavailable)
	}
	exp, hasExp, err := parseUnixSeconds(payload.Exp)
	if err != nil {
		return TokenInfo{}, fmt.Errorf("%w: invalid exp in introspection response", ErrUnavailable)
	}
	iat, hasIat, err := parseUnixSeconds(payload.Iat)
	if err != nil {
		return TokenInfo{}, fmt.Errorf("%w: invalid iat in introspection response", ErrUnavailable)
	}
	nbf, hasNbf, err := parseUnixSeconds(payload.Nbf)
	if err != nil {
		return TokenInfo{}, fmt.Errorf("%w: invalid nbf in introspection response", ErrUnavailable)
	}
	info := TokenInfo{
		UID:          uid,
		Subject:      subject,
		ClientID:     payload.ClientID,
		ClientName:   payload.ClientName,
		Scope:        scope,
		AllowedTools: ToolsFromScope(scope),
		JTI:          payload.JTI,
		Issuer:       payload.Iss,
		Audience:     audience,
		TokenType:    payload.TokenType,
		GrantType:    payload.GrantType,
	}
	if hasExp {
		info.ExpiresAt = time.Unix(exp, 0).UTC()
	}
	if hasIat {
		info.IssuedAt = time.Unix(iat, 0).UTC()
	}
	if hasNbf {
		info.NotBefore = time.Unix(nbf, 0).UTC()
	}
	now := v.now()
	switch {
	case strings.TrimSpace(info.Issuer) != v.issuer:
		info.Reason = "issuer_mismatch"
		return info, nil
	case !audienceContains(audience, v.resourceURL):
		info.Reason = "audience_mismatch"
		return info, nil
	case !hasExp:
		info.Reason = "missing_exp"
		return info, nil
	case !now.Before(info.ExpiresAt):
		info.Reason = "token_expired"
		return info, nil
	case hasNbf && info.NotBefore.After(now.Add(clockSkew)):
		info.Reason = "token_not_yet_valid"
		return info, nil
	}
	info.Valid = true
	return info, nil
}

// ToolsFromScope maps `mcp:tool:<name>` scopes to tool allowlist entries in
// scope order, dropping duplicates. Unknown scopes (not starting with
// `mcp:tool:` or with an empty tool name) are ignored.
func ToolsFromScope(scope string) []string {
	const prefix = "mcp:tool:"
	out := make([]string, 0)
	seen := make(map[string]bool)
	for _, field := range strings.Fields(scope) {
		if !strings.HasPrefix(field, prefix) {
			continue
		}
		name := strings.TrimSpace(strings.TrimPrefix(field, prefix))
		if name == "" || seen[name] {
			continue
		}
		seen[name] = true
		out = append(out, name)
	}
	return out
}

func audienceContains(audience []string, resource string) bool {
	for _, aud := range audience {
		if aud == resource {
			return true
		}
	}
	return false
}

func parseScope(raw json.RawMessage) (string, error) {
	t := bytes.TrimSpace(raw)
	if len(t) == 0 || bytes.Equal(t, []byte("null")) {
		return "", nil
	}
	if t[0] == '"' {
		var s string
		if err := json.Unmarshal(t, &s); err != nil {
			return "", err
		}
		return s, nil
	}
	if t[0] == '[' {
		var parts []string
		if err := json.Unmarshal(t, &parts); err != nil {
			return "", err
		}
		return strings.Join(parts, " "), nil
	}
	return "", fmt.Errorf("unexpected scope JSON type")
}

func parseAudience(raw json.RawMessage) ([]string, error) {
	t := bytes.TrimSpace(raw)
	if len(t) == 0 || bytes.Equal(t, []byte("null")) {
		return nil, nil
	}
	if t[0] == '"' {
		var s string
		if err := json.Unmarshal(t, &s); err != nil {
			return nil, err
		}
		return []string{s}, nil
	}
	if t[0] == '[' {
		var arr []string
		if err := json.Unmarshal(t, &arr); err != nil {
			return nil, err
		}
		return arr, nil
	}
	return nil, fmt.Errorf("unexpected aud JSON type")
}

// parseUID accepts a JSON integer or a numeric string. It parses the raw
// digits as int64 so uids above 2^53 keep full precision. A missing/null/zero
// uid means "no acting uid" (client_credentials without bound_uid).
func parseUID(raw json.RawMessage) (int64, bool, error) {
	t := bytes.TrimSpace(raw)
	if len(t) == 0 || bytes.Equal(t, []byte("null")) {
		return 0, false, nil
	}
	s := string(t)
	if t[0] == '"' {
		var str string
		if err := json.Unmarshal(t, &str); err != nil {
			return 0, false, err
		}
		s = strings.TrimSpace(str)
		if s == "" {
			return 0, false, nil
		}
	}
	n, err := strconv.ParseInt(s, 10, 64)
	if err != nil {
		return 0, false, fmt.Errorf("uid is not an int64")
	}
	if n < 0 {
		return 0, false, fmt.Errorf("uid is negative")
	}
	if n == 0 {
		return 0, false, nil
	}
	return n, true, nil
}

// parseStringOrNumber reads a string claim that some servers emit as a JSON
// number (e.g. sub), returning its textual value.
func parseStringOrNumber(raw json.RawMessage) (string, error) {
	t := bytes.TrimSpace(raw)
	if len(t) == 0 || bytes.Equal(t, []byte("null")) {
		return "", nil
	}
	if t[0] == '"' {
		var s string
		if err := json.Unmarshal(t, &s); err != nil {
			return "", err
		}
		return s, nil
	}
	var n json.Number
	if err := json.Unmarshal(t, &n); err != nil {
		return "", err
	}
	return n.String(), nil
}

// parseUnixSeconds parses a numeric-date claim (integer seconds, optionally a
// JSON string). It reports has=false for missing/null/empty values.
func parseUnixSeconds(raw json.RawMessage) (int64, bool, error) {
	t := bytes.TrimSpace(raw)
	if len(t) == 0 || bytes.Equal(t, []byte("null")) {
		return 0, false, nil
	}
	s := string(t)
	if t[0] == '"' {
		var str string
		if err := json.Unmarshal(t, &str); err != nil {
			return 0, false, err
		}
		s = strings.TrimSpace(str)
		if s == "" {
			return 0, false, nil
		}
	}
	if n, err := strconv.ParseInt(s, 10, 64); err == nil {
		return n, true, nil
	}
	f, err := strconv.ParseFloat(s, 64)
	if err != nil || math.IsNaN(f) || math.IsInf(f, 0) {
		return 0, false, fmt.Errorf("invalid unix timestamp")
	}
	return int64(f), true, nil
}
