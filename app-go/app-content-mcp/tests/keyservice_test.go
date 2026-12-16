package tests

import (
	"bytes"
	"log/slog"
	"strings"
	"testing"
	"time"

	"app-content-mcp/internal/config"
)

var keyServiceEnvKeys = []string{
	"CONTENTMCP__KEYSERVICE__URL",
	"CONTENTMCP__KEYSERVICE__API_KEY",
	"CONTENTMCP__KEYSERVICE__CACHE_TTL_SECONDS",
	"CONTENTMCP__KEYSERVICE__NEGATIVE_CACHE_TTL_SECONDS",
	"CONTENTMCP__KEYSERVICE__TIMEOUT_MS",
	"CONTENTMCP__SERVER__TRANSPORT",
	"CONTENTMCP__SERVER__AUTH_TOKEN",
	"CONTENTMCP__SERVER__SERVICE_API_KEY",
	"CONTENTMCP__UPSTREAM__UID",
}

func clearKeyServiceEnv(t *testing.T) {
	t.Helper()
	for _, key := range keyServiceEnvKeys {
		t.Setenv(key, "")
	}
}

func TestLoadKeyServiceDefaults(t *testing.T) {
	clearKeyServiceEnv(t)
	cfg, err := config.Load()
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	ks := cfg.KeyService
	if ks.URL != config.DefaultKeyServiceURL {
		t.Errorf("URL = %q, want %q", ks.URL, config.DefaultKeyServiceURL)
	}
	if ks.Enabled() {
		t.Error("key service must be disabled without API key")
	}
	if ks.CacheTTL != 15*time.Second || ks.NegativeCacheTTL != 5*time.Second || ks.Timeout != 2*time.Second {
		t.Errorf("durations = cache %v negative %v timeout %v", ks.CacheTTL, ks.NegativeCacheTTL, ks.Timeout)
	}
}

func TestLoadKeyServiceOverridesAndDynamicOnlyHTTP(t *testing.T) {
	clearKeyServiceEnv(t)
	t.Setenv("CONTENTMCP__SERVER__TRANSPORT", "http")
	t.Setenv("CONTENTMCP__KEYSERVICE__URL", "https://admin.internal:8443/")
	t.Setenv("CONTENTMCP__KEYSERVICE__API_KEY", "verify-secret")
	t.Setenv("CONTENTMCP__KEYSERVICE__CACHE_TTL_SECONDS", "7")
	t.Setenv("CONTENTMCP__KEYSERVICE__NEGATIVE_CACHE_TTL_SECONDS", "3")
	t.Setenv("CONTENTMCP__KEYSERVICE__TIMEOUT_MS", "1500")
	cfg, err := config.Load()
	if err != nil {
		t.Fatalf("Load with keyservice-only auth: %v", err)
	}
	if !cfg.KeyService.Enabled() {
		t.Fatal("key service should be enabled")
	}
	if cfg.ServiceKeySet() || cfg.AuthTokenSet() {
		t.Error("legacy static credentials should stay disabled")
	}
	ks := cfg.KeyService
	if ks.URL != "https://admin.internal:8443/" || ks.APIKey != "verify-secret" ||
		ks.CacheTTL != 7*time.Second || ks.NegativeCacheTTL != 3*time.Second || ks.Timeout != 1500*time.Millisecond {
		t.Errorf("overrides not applied: %+v", ks)
	}
}

func TestWarnMissingKeyServiceLogsNoSecret(t *testing.T) {
	clearKeyServiceEnv(t)
	const secret = "verify-secret-value"
	t.Setenv("CONTENTMCP__KEYSERVICE__API_KEY", secret)
	cfg, err := config.Load()
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	var buf bytes.Buffer
	log := slog.New(slog.NewTextHandler(&buf, &slog.HandlerOptions{Level: slog.LevelDebug}))
	cfg.WarnMissing(log)
	out := buf.String()
	if !strings.Contains(out, "dynamic MCP API key verification enabled") {
		t.Errorf("missing enabled log: %s", out)
	}
	if strings.Contains(out, secret) {
		t.Errorf("log leaked verify secret: %s", out)
	}

	clearKeyServiceEnv(t)
	cfg2, err := config.Load()
	if err != nil {
		t.Fatalf("Load disabled: %v", err)
	}
	buf.Reset()
	cfg2.WarnMissing(log)
	if !strings.Contains(buf.String(), "dynamic MCP API key verification disabled") {
		t.Errorf("missing disabled log: %s", buf.String())
	}
}
