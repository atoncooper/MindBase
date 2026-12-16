package config

import (
	"os"
	"strconv"
	"strings"
	"time"
)

// KeyServiceConfig configures dynamic MCP API key verification through
// app-admin's internal endpoint (/internal/mcp-keys/verify).
//
// The raw caller key stays in this process: only its SHA-256 digest is sent.
// APIKey is the shared X-Internal-Key secret (MCP_KEY_VERIFY_KEY). When URL or
// APIKey is empty the verifier is disabled and only legacy static credentials
// are accepted; this keeps old deployments booting during migration.
const (
	DefaultKeyServiceURL         = "https://app-admin-api:8016"
	DefaultKeyServiceCacheTTL    = 15 * time.Second
	DefaultKeyServiceNegativeTTL = 5 * time.Second
	DefaultKeyServiceTimeout     = 2 * time.Second
)

// KeyServiceConfig is the runtime key-verification client configuration.
type KeyServiceConfig struct {
	URL              string
	APIKey           string
	CacheTTL         time.Duration
	NegativeCacheTTL time.Duration
	Timeout          time.Duration
}

// Enabled reports whether dynamic key verification is configured.
func (k KeyServiceConfig) Enabled() bool {
	return strings.TrimSpace(k.URL) != "" && strings.TrimSpace(k.APIKey) != ""
}

// envMillisOr parses a positive millisecond duration; unset/invalid values fall back.
func envMillisOr(key string, fallback time.Duration) time.Duration {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n > 0 {
			return time.Duration(n) * time.Millisecond
		}
	}
	return fallback
}
