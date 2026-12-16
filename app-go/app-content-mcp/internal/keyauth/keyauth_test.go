package keyauth

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type fakeClock struct {
	mu  sync.Mutex
	now time.Time
}

func (c *fakeClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.now
}

func (c *fakeClock) Advance(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.now = c.now.Add(d)
}

func TestVerifySendsOnlyDigestAndCachesUntilTTL(t *testing.T) {
	var calls atomic.Int32
	var lastHeader string
	var lastDigest string
	var lastRawBody string
	var revoked atomic.Bool
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if r.URL.Path != "/internal/mcp-keys/verify" {
			t.Errorf("unexpected path %s", r.URL.Path)
		}
		lastHeader = r.Header.Get("X-Internal-Key")
		var body map[string]string
		_ = json.NewDecoder(r.Body).Decode(&body)
		lastDigest = body["digest"]
		raw, _ := json.Marshal(body)
		lastRawBody = string(raw)
		w.Header().Set("Content-Type", "application/json")
		if revoked.Load() {
			_, _ = w.Write([]byte(`{"valid":false,"reason":"revoked"}`))
			return
		}
		_, _ = w.Write([]byte(`{"valid":true,"keyId":"mcpk_1","callerType":"service","callerName":"app-ts","allowedTools":["list_notes"],"boundUid":null,"expiresAt":null,"lastUsedAt":"2026-12-16T07:00:00Z"}`))
	}))
	defer srv.Close()

	clock := &fakeClock{now: time.Unix(1_800_000_000, 0)}
	v := NewHTTPVerifier(Config{BaseURL: srv.URL, InternalKey: "verify-secret", CacheTTL: 15 * time.Second, NegativeCacheTTL: 5 * time.Second, Now: clock.Now})
	if !v.Enabled() {
		t.Fatal("verifier should be enabled")
	}
	rawKey := "mcm_test-secret-key"
	info, err := v.Verify(context.Background(), rawKey)
	if err != nil {
		t.Fatalf("verify: %v", err)
	}
	if !info.Valid || info.KeyID != "mcpk_1" || info.CallerType != CallerService || info.CallerName != "app-ts" {
		t.Fatalf("unexpected info: %+v", info)
	}
	if len(info.AllowedTools) != 1 || info.AllowedTools[0] != "list_notes" {
		t.Fatalf("unexpected tools: %+v", info.AllowedTools)
	}
	if lastHeader != "verify-secret" {
		t.Fatalf("missing internal key header: %q", lastHeader)
	}
	sum := sha256.Sum256([]byte(rawKey))
	if lastDigest != hex.EncodeToString(sum[:]) {
		t.Fatalf("digest mismatch: %q", lastDigest)
	}
	if lastRawBody == "" || bytesContains(lastRawBody, rawKey) {
		t.Fatalf("raw key must never be sent: %s", lastRawBody)
	}
	if calls.Load() != 1 {
		t.Fatalf("expected 1 call, got %d", calls.Load())
	}

	// Within TTL the cached result is reused even if the server would now revoke it.
	revoked.Store(true)
	info2, err := v.Verify(context.Background(), rawKey)
	if err != nil || !info2.Valid {
		t.Fatalf("cached positive result should be reused within TTL: %+v err=%v", info2, err)
	}
	if calls.Load() != 1 {
		t.Fatalf("expected cache hit, got %d calls", calls.Load())
	}

	// After TTL, revocation is observed within the configured maximum delay.
	clock.Advance(16 * time.Second)
	info3, err := v.Verify(context.Background(), rawKey)
	if err != nil {
		t.Fatalf("verify after TTL: %v", err)
	}
	if info3.Valid || info3.Reason != "revoked" {
		t.Fatalf("expected revoked after TTL: %+v", info3)
	}
	if calls.Load() != 2 {
		t.Fatalf("expected revalidation, got %d calls", calls.Load())
	}
}

func TestFailClosedAfterCacheExpiry(t *testing.T) {
	var failing atomic.Bool
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if failing.Load() {
			http.Error(w, "down", http.StatusServiceUnavailable)
			return
		}
		_, _ = w.Write([]byte(`{"valid":true,"keyId":"mcpk_1","callerType":"external","callerName":"cli","allowedTools":["list_boards"],"boundUid":"42"}`))
	}))
	defer srv.Close()
	clock := &fakeClock{now: time.Unix(1_800_000_000, 0)}
	v := NewHTTPVerifier(Config{BaseURL: srv.URL, InternalKey: "verify-secret", CacheTTL: 10 * time.Second, Now: clock.Now})
	info, err := v.Verify(context.Background(), "mcm_key")
	if err != nil || !info.Valid || info.BoundUID == nil || *info.BoundUID != 42 {
		t.Fatalf("initial verify failed: %+v err=%v", info, err)
	}
	// Server outage within TTL still uses the cached positive result (bounded revocation delay).
	failing.Store(true)
	clock.Advance(5 * time.Second)
	if info, err := v.Verify(context.Background(), "mcm_key"); err != nil || !info.Valid {
		t.Fatalf("expected cached positive during outage within TTL: %+v err=%v", info, err)
	}
	// Once the cache expires, an unavailable dependency must deny (fail closed).
	clock.Advance(6 * time.Second)
	_, err = v.Verify(context.Background(), "mcm_key")
	if !errors.Is(err, ErrUnavailable) {
		t.Fatalf("expected ErrUnavailable after TTL, got %v", err)
	}
}

func TestNegativeCacheAndInvalidCredentials(t *testing.T) {
	var calls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if r.Header.Get("X-Internal-Key") != "verify-secret" {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		_, _ = w.Write([]byte(`{"valid":false,"reason":"not_found"}`))
	}))
	defer srv.Close()
	clock := &fakeClock{now: time.Unix(1_800_000_000, 0)}
	v := NewHTTPVerifier(Config{BaseURL: srv.URL, InternalKey: "verify-secret", CacheTTL: 15 * time.Second, NegativeCacheTTL: 5 * time.Second, Now: clock.Now})
	info, err := v.Verify(context.Background(), "mcm_unknown")
	if err != nil || info.Valid || info.Reason != "not_found" {
		t.Fatalf("expected invalid not_found: %+v err=%v", info, err)
	}
	if _, err := v.Verify(context.Background(), "mcm_unknown"); err != nil {
		t.Fatalf("negative cache hit failed: %v", err)
	}
	if calls.Load() != 1 {
		t.Fatalf("expected negative cache hit, got %d calls", calls.Load())
	}
	clock.Advance(6 * time.Second)
	if _, err := v.Verify(context.Background(), "mcm_unknown"); err != nil {
		t.Fatalf("revised check failed: %v", err)
	}
	if calls.Load() != 2 {
		t.Fatalf("expected negative cache expiry to revalidate, got %d calls", calls.Load())
	}

	// Wrong internal credential is a dependency failure, never "invalid key".
	bad := NewHTTPVerifier(Config{BaseURL: srv.URL, InternalKey: "wrong", Now: clock.Now})
	if _, err := bad.Verify(context.Background(), "mcm_unknown"); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("expected ErrUnavailable for 401 verifier response, got %v", err)
	}
	// Disabled verifier fails closed.
	disabled := NewHTTPVerifier(Config{})
	if disabled.Enabled() {
		t.Fatal("empty config must be disabled")
	}
	if _, err := disabled.Verify(context.Background(), "mcm_any"); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("disabled verifier must fail closed: %v", err)
	}
}

func bytesContains(haystack, needle string) bool {
	for i := 0; i+len(needle) <= len(haystack); i++ {
		if haystack[i:i+len(needle)] == needle {
			return true
		}
	}
	return false
}
