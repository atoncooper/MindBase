// Package keyauth validates admin-managed MCP API keys through app-admin's
// internal verification endpoint and caches the result for a short TTL.
//
// Security properties:
//   - the raw key never leaves this process; only its SHA-256 hex digest is sent;
//   - cached positive results expire after CacheTTL, bounding revocation delay;
//   - once a cache entry expires, a verification failure is a hard error (fail closed)
//     rather than reusing stale authorization.
package keyauth

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"
)

// CallerType identifies the kind of credential and which user-binding rule applies.
type CallerType string

const (
	CallerService  CallerType = "service"
	CallerExternal CallerType = "external"
	// CallerThirdParty is an admin-issued external service credential that names
	// the acting user per request via X-Uid (same trust model as service keys).
	CallerThirdParty CallerType = "third_party"
)

// ErrUnavailable marks a verification dependency failure (network, timeout, 5xx,
// misconfigured internal credential). Callers must deny the request.
var ErrUnavailable = errors.New("key verification unavailable")

// KeyInfo is the authorization result for one raw key.
type KeyInfo struct {
	Valid        bool
	KeyID        string
	CallerType   CallerType
	CallerName   string
	AllowedTools []string
	BoundUID     *int64
	ExpiresAt    *time.Time
	LastUsedAt   *time.Time
	Reason       string
}

// Config configures the HTTP verifier.
type Config struct {
	BaseURL          string
	InternalKey      string
	Timeout          time.Duration
	CacheTTL         time.Duration
	NegativeCacheTTL time.Duration
	MaxEntries       int
	HTTPClient       *http.Client
	Now              func() time.Time
}

type cacheEntry struct {
	info      KeyInfo
	expiresAt time.Time
}

// HTTPVerifier calls POST {BaseURL}/internal/mcp-keys/verify with the key digest.
type HTTPVerifier struct {
	baseURL          string
	internalKey      string
	timeout          time.Duration
	cacheTTL         time.Duration
	negativeCacheTTL time.Duration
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
		// The verification endpoint is internal; never route the digest through an
		// environment HTTP proxy (which could be user-influenced in some setups).
		transport := http.DefaultTransport.(*http.Transport).Clone()
		transport.Proxy = nil
		client = &http.Client{Timeout: timeout, Transport: transport}
	}
	now := cfg.Now
	if now == nil {
		now = time.Now
	}
	return &HTTPVerifier{
		baseURL:          strings.TrimRight(strings.TrimSpace(cfg.BaseURL), "/"),
		internalKey:      strings.TrimSpace(cfg.InternalKey),
		timeout:          timeout,
		cacheTTL:         cacheTTL,
		negativeCacheTTL: negativeTTL,
		maxEntries:       maxEntries,
		client:           client,
		now:              now,
		cache:            make(map[string]cacheEntry),
	}
}

// Enabled reports whether a verification endpoint and internal credential are configured.
func (v *HTTPVerifier) Enabled() bool {
	return v != nil && v.baseURL != "" && v.internalKey != ""
}

// Verify returns cached authorization when fresh, otherwise asks app-admin.
func (v *HTTPVerifier) Verify(ctx context.Context, rawKey string) (KeyInfo, error) {
	if !v.Enabled() {
		return KeyInfo{}, fmt.Errorf("%w: key verification is not configured", ErrUnavailable)
	}
	rawKey = strings.TrimSpace(rawKey)
	if rawKey == "" {
		return KeyInfo{Valid: false, Reason: "not_found"}, nil
	}
	sum := sha256.Sum256([]byte(rawKey))
	digest := hex.EncodeToString(sum[:])
	now := v.now()
	if cached, ok := v.lookup(digest, now); ok {
		return cached, nil
	}
	info, err := v.fetch(ctx, digest)
	if err != nil {
		return KeyInfo{}, err
	}
	ttl := v.cacheTTL
	if !info.Valid {
		ttl = v.negativeCacheTTL
	}
	v.store(digest, info, now.Add(ttl))
	return info, nil
}

func (v *HTTPVerifier) lookup(digest string, now time.Time) (KeyInfo, bool) {
	v.mu.Lock()
	defer v.mu.Unlock()
	entry, ok := v.cache[digest]
	if !ok {
		return KeyInfo{}, false
	}
	if !now.Before(entry.expiresAt) {
		delete(v.cache, digest)
		return KeyInfo{}, false
	}
	return entry.info, true
}

func (v *HTTPVerifier) store(digest string, info KeyInfo, expiresAt time.Time) {
	v.mu.Lock()
	defer v.mu.Unlock()
	if len(v.cache) >= v.maxEntries {
		// Drop expired entries first; if still full, evict an arbitrary entry.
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

type verifyResponse struct {
	Valid        bool            `json:"valid"`
	KeyID        string          `json:"keyId"`
	CallerType   string          `json:"callerType"`
	CallerName   string          `json:"callerName"`
	AllowedTools []string        `json:"allowedTools"`
	BoundUID     json.RawMessage `json:"boundUid"`
	ExpiresAt    *string         `json:"expiresAt"`
	LastUsedAt   *string         `json:"lastUsedAt"`
	Reason       string          `json:"reason"`
}

func (v *HTTPVerifier) fetch(ctx context.Context, digest string) (KeyInfo, error) {
	body, err := json.Marshal(map[string]string{"digest": digest})
	if err != nil {
		return KeyInfo{}, fmt.Errorf("%w: encode request: %v", ErrUnavailable, err)
	}
	callCtx, cancel := context.WithTimeout(ctx, v.timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(callCtx, http.MethodPost, v.baseURL+"/internal/mcp-keys/verify", bytes.NewReader(body))
	if err != nil {
		return KeyInfo{}, fmt.Errorf("%w: build request: %v", ErrUnavailable, err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Internal-Key", v.internalKey)
	resp, err := v.client.Do(req)
	if err != nil {
		return KeyInfo{}, fmt.Errorf("%w: request failed: %v", ErrUnavailable, err)
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 64<<10))
	if err != nil {
		return KeyInfo{}, fmt.Errorf("%w: read response: %v", ErrUnavailable, err)
	}
	if resp.StatusCode != http.StatusOK {
		return KeyInfo{}, fmt.Errorf("%w: verifier returned HTTP %d", ErrUnavailable, resp.StatusCode)
	}
	var payload verifyResponse
	if err := json.Unmarshal(raw, &payload); err != nil {
		return KeyInfo{}, fmt.Errorf("%w: invalid verifier response", ErrUnavailable)
	}
	info := KeyInfo{
		Valid:        payload.Valid,
		KeyID:        payload.KeyID,
		CallerType:   CallerType(payload.CallerType),
		CallerName:   payload.CallerName,
		AllowedTools: payload.AllowedTools,
		Reason:       payload.Reason,
	}
	if info.Valid && (info.KeyID == "" || info.CallerType == "") {
		return KeyInfo{}, fmt.Errorf("%w: verifier response missing key identity", ErrUnavailable)
	}
	if len(payload.BoundUID) > 0 && string(payload.BoundUID) != "null" {
		if uid, ok := parseBoundUID(payload.BoundUID); ok {
			info.BoundUID = &uid
		}
	}
	if payload.ExpiresAt != nil {
		if t, err := time.Parse(time.RFC3339, *payload.ExpiresAt); err == nil {
			info.ExpiresAt = &t
		}
	}
	if payload.LastUsedAt != nil {
		if t, err := time.Parse(time.RFC3339, *payload.LastUsedAt); err == nil {
			info.LastUsedAt = &t
		}
	}
	return info, nil
}

func parseBoundUID(raw json.RawMessage) (int64, bool) {
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" || trimmed == "null" {
		return 0, false
	}
	if len(trimmed) > 1 && trimmed[0] == '"' {
		var s string
		if err := json.Unmarshal(raw, &s); err != nil {
			return 0, false
		}
		uid, err := strconv.ParseInt(strings.TrimSpace(s), 10, 64)
		if err != nil || uid <= 0 {
			return 0, false
		}
		return uid, true
	}
	uid, err := strconv.ParseInt(trimmed, 10, 64)
	if err != nil || uid <= 0 {
		return 0, false
	}
	return uid, true
}
