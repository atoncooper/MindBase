package tests

import (
	"bytes"
	"log/slog"
	"strings"
	"testing"
	"time"

	"app-content-mcp/internal/config"
)

func TestLoadDefaults(t *testing.T) {
	cfg, err := config.Load()
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if cfg.Upstream.BaseURL != "http://127.0.0.1:9080" {
		t.Errorf("BaseURL = %q", cfg.Upstream.BaseURL)
	}
	if cfg.Server.Transport != config.TransportStdio || cfg.Server.HTTPAddr != ":8019" {
		t.Errorf("server defaults = %+v", cfg.Server)
	}
	if cfg.APIKeySet() || cfg.UIDSet() {
		t.Errorf("credentials should be unset in a clean env: %+v", cfg.Upstream)
	}
}

func TestLoadInvalidUID(t *testing.T) {
	t.Setenv("CONTENTMCP__UPSTREAM__UID", "not-a-number")
	if _, err := config.Load(); err == nil || !strings.Contains(err.Error(), "CONTENTMCP__UPSTREAM__UID") {
		t.Errorf("want UID validation error, got %v", err)
	}
}

func TestLoadZeroUIDRejected(t *testing.T) {
	t.Setenv("CONTENTMCP__UPSTREAM__UID", "0")
	if _, err := config.Load(); err == nil {
		t.Error("uid 0 must be rejected")
	}
}

func TestLoadValidUID(t *testing.T) {
	t.Setenv("CONTENTMCP__UPSTREAM__UID", "12345")
	cfg, err := config.Load()
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if !cfg.UIDSet() || cfg.Upstream.UID != 12345 {
		t.Errorf("UID = %d, want 12345", cfg.Upstream.UID)
	}
}

func TestLoadInvalidTransport(t *testing.T) {
	t.Setenv("CONTENTMCP__SERVER__TRANSPORT", "grpc")
	if _, err := config.Load(); err == nil || !strings.Contains(err.Error(), "TRANSPORT") {
		t.Errorf("want transport validation error, got %v", err)
	}
}

func TestLoadHTTPFailsClosedWithoutToken(t *testing.T) {
	t.Setenv("CONTENTMCP__SERVER__TRANSPORT", "http")
	if _, err := config.Load(); err == nil || !strings.Contains(err.Error(), "AUTH_TOKEN") {
		t.Errorf("http without auth token must fail closed, got %v", err)
	}

	t.Setenv("CONTENTMCP__SERVER__AUTH_TOKEN", "tok")
	cfg, err := config.Load()
	if err != nil {
		t.Fatalf("http with auth token: %v", err)
	}
	if !cfg.AuthTokenSet() {
		t.Error("AuthTokenSet = false")
	}
	if cfg.Server.RateLimitRPS != 10 || cfg.Server.RateLimitBurst != 20 || cfg.Server.MaxInflight != 8 {
		t.Errorf("hardening defaults = %+v", cfg.Server)
	}
}

func TestLoadStdioNeedsNoToken(t *testing.T) {
	if _, err := config.Load(); err != nil {
		t.Fatalf("stdio without auth token must boot, got %v", err)
	}
}

func TestLoadAllowedOrigins(t *testing.T) {
	t.Setenv("CONTENTMCP__SERVER__ALLOWED_ORIGINS", "http://a:3000, https://b ,")
	cfg, err := config.Load()
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	got := cfg.Server.AllowedOrigins
	if len(got) != 2 || got[0] != "http://a:3000" || got[1] != "https://b" {
		t.Errorf("AllowedOrigins = %v", got)
	}
}

func TestBearerToolAllowed(t *testing.T) {
	cfg, err := config.Load()
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if !cfg.BearerToolAllowed("delete_board") {
		t.Error("empty allowlist must allow every tool")
	}
	t.Setenv("CONTENTMCP__SERVER__BEARER_ALLOWED_TOOLS", "list_boards, get_board")
	cfg, err = config.Load()
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if !cfg.BearerToolAllowed("list_boards") || !cfg.BearerToolAllowed("get_board") {
		t.Error("allowlisted tools must pass")
	}
	if cfg.BearerToolAllowed("delete_board") {
		t.Error("non-allowlisted tool must be denied")
	}
}

var hardeningEnvKeys = []string{
	"CONTENTMCP__UPSTREAM__API_KEY",
	"CONTENTMCP__SERVER__AUTH_TOKEN",
	"CONTENTMCP__SERVER__SERVICE_API_KEY",
	"CONTENTMCP__SERVER__READ_HEADER_TIMEOUT_SECONDS",
	"CONTENTMCP__SERVER__READ_TIMEOUT_SECONDS",
	"CONTENTMCP__SERVER__IDLE_TIMEOUT_SECONDS",
	"CONTENTMCP__SERVER__MAX_INFLIGHT",
	"CONTENTMCP__SERVER__MAX_INFLIGHT_PER_UID",
	"CONTENTMCP__SERVER__MAX_STREAM_INFLIGHT",
	"CONTENTMCP__SERVER__MAX_STREAM_INFLIGHT_PER_UID",
	"CONTENTMCP__SERVER__MAX_TOOLS_PER_PAGE",
}

func clearHardeningEnv(t *testing.T) {
	t.Helper()
	for _, key := range hardeningEnvKeys {
		t.Setenv(key, "")
	}
}

func TestLoadHardeningDefaults(t *testing.T) {
	clearHardeningEnv(t)
	cfg, err := config.Load()
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	s := cfg.Server
	if s.ReadHeaderTimeout != 10*time.Second || s.ReadTimeout != 30*time.Second || s.IdleTimeout != 120*time.Second {
		t.Errorf("timeouts = header %v read %v idle %v, want 10s/30s/120s", s.ReadHeaderTimeout, s.ReadTimeout, s.IdleTimeout)
	}
	if s.MaxInflight != 8 || s.MaxInflightPerUID != 4 {
		t.Errorf("tool inflight = %d/%d, want 8/4", s.MaxInflight, s.MaxInflightPerUID)
	}
	if s.MaxStreamInflight != 4 || s.MaxStreamInflightPerUID != 2 {
		t.Errorf("stream inflight = %d/%d, want 4/2", s.MaxStreamInflight, s.MaxStreamInflightPerUID)
	}
	if s.MaxToolsPerPage != 50 {
		t.Errorf("MaxToolsPerPage = %d, want 50", s.MaxToolsPerPage)
	}
}

func TestLoadHardeningOverrides(t *testing.T) {
	clearHardeningEnv(t)
	for key, val := range map[string]string{
		"CONTENTMCP__SERVER__READ_HEADER_TIMEOUT_SECONDS": "7",
		"CONTENTMCP__SERVER__READ_TIMEOUT_SECONDS":        "45",
		"CONTENTMCP__SERVER__IDLE_TIMEOUT_SECONDS":        "90",
		"CONTENTMCP__SERVER__MAX_INFLIGHT":                "6",
		"CONTENTMCP__SERVER__MAX_INFLIGHT_PER_UID":        "2",
		"CONTENTMCP__SERVER__MAX_STREAM_INFLIGHT":         "3",
		"CONTENTMCP__SERVER__MAX_STREAM_INFLIGHT_PER_UID": "1",
		"CONTENTMCP__SERVER__MAX_TOOLS_PER_PAGE":          "5",
	} {
		t.Setenv(key, val)
	}
	cfg, err := config.Load()
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	s := cfg.Server
	if s.ReadHeaderTimeout != 7*time.Second || s.ReadTimeout != 45*time.Second || s.IdleTimeout != 90*time.Second {
		t.Errorf("timeouts = header %v read %v idle %v, want 7s/45s/90s", s.ReadHeaderTimeout, s.ReadTimeout, s.IdleTimeout)
	}
	if s.MaxInflight != 6 || s.MaxInflightPerUID != 2 {
		t.Errorf("tool inflight = %d/%d, want 6/2", s.MaxInflight, s.MaxInflightPerUID)
	}
	if s.MaxStreamInflight != 3 || s.MaxStreamInflightPerUID != 1 {
		t.Errorf("stream inflight = %d/%d, want 3/1", s.MaxStreamInflight, s.MaxStreamInflightPerUID)
	}
	if s.MaxToolsPerPage != 5 {
		t.Errorf("MaxToolsPerPage = %d, want 5", s.MaxToolsPerPage)
	}
}

func TestLoadHardeningClampsAndIgnoresInvalid(t *testing.T) {
	clearHardeningEnv(t)
	t.Setenv("CONTENTMCP__SERVER__READ_TIMEOUT_SECONDS", "not-a-number")
	t.Setenv("CONTENTMCP__SERVER__MAX_INFLIGHT", "3")
	t.Setenv("CONTENTMCP__SERVER__MAX_INFLIGHT_PER_UID", "99")
	t.Setenv("CONTENTMCP__SERVER__MAX_STREAM_INFLIGHT", "0")
	t.Setenv("CONTENTMCP__SERVER__MAX_STREAM_INFLIGHT_PER_UID", "99")
	t.Setenv("CONTENTMCP__SERVER__MAX_TOOLS_PER_PAGE", "0")
	cfg, err := config.Load()
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	s := cfg.Server
	if s.ReadTimeout != 30*time.Second {
		t.Errorf("invalid read timeout fell back to %v, want 30s", s.ReadTimeout)
	}
	if s.MaxInflight != 3 || s.MaxInflightPerUID != 3 {
		t.Errorf("tool inflight clamp = %d/%d, want 3/3", s.MaxInflight, s.MaxInflightPerUID)
	}
	if s.MaxStreamInflight != 4 || s.MaxStreamInflightPerUID != 4 {
		t.Errorf("stream inflight default/clamp = %d/%d, want 4/4", s.MaxStreamInflight, s.MaxStreamInflightPerUID)
	}
	if s.MaxToolsPerPage != 50 {
		t.Errorf("invalid MaxToolsPerPage fell back to %d, want 50", s.MaxToolsPerPage)
	}
}

func TestServerConfigEffective(t *testing.T) {
	defaults := (config.ServerConfig{}).Effective()
	if defaults.ReadHeaderTimeout != config.DefaultReadHeaderTimeout ||
		defaults.ReadTimeout != config.DefaultReadTimeout ||
		defaults.IdleTimeout != config.DefaultIdleTimeout ||
		defaults.MaxBodyBytes != config.DefaultMaxBodyBytes ||
		defaults.MaxInflight != config.DefaultMaxInflight ||
		defaults.MaxInflightPerUID != config.DefaultMaxInflightPerUID ||
		defaults.MaxStreamInflight != config.DefaultMaxStreamInflight ||
		defaults.MaxStreamInflightPerUID != config.DefaultMaxStreamInflightPerUID ||
		defaults.MaxToolsPerPage != config.DefaultMaxToolsPerPage {
		t.Errorf("zero ServerConfig did not adopt defaults: %+v", defaults)
	}

	partial := (config.ServerConfig{
		MaxInflight:             2,
		MaxInflightPerUID:       9,
		MaxStreamInflight:       1,
		MaxStreamInflightPerUID: 5,
		ReadTimeout:             -1,
	}).Effective()
	if partial.MaxInflightPerUID != 2 {
		t.Errorf("MaxInflightPerUID = %d, want clamped to 2", partial.MaxInflightPerUID)
	}
	if partial.MaxStreamInflightPerUID != 1 {
		t.Errorf("MaxStreamInflightPerUID = %d, want clamped to 1", partial.MaxStreamInflightPerUID)
	}
	if partial.ReadTimeout != config.DefaultReadTimeout {
		t.Errorf("non-positive ReadTimeout = %v, want default", partial.ReadTimeout)
	}
}

func TestWarnMissingWarnsSharedServiceAndUpstreamKey(t *testing.T) {
	clearHardeningEnv(t)
	const secret = "shared-secret-key-123"
	t.Setenv("CONTENTMCP__UPSTREAM__API_KEY", secret)
	t.Setenv("CONTENTMCP__SERVER__SERVICE_API_KEY", secret)
	cfg, err := config.Load()
	if err != nil {
		t.Fatalf("Load: %v", err)
	}

	var buf bytes.Buffer
	log := slog.New(slog.NewTextHandler(&buf, &slog.HandlerOptions{Level: slog.LevelDebug}))
	cfg.WarnMissing(log)
	out := buf.String()
	if !strings.Contains(out, "inbound service key equals the upstream key") {
		t.Errorf("missing shared-key warning: %s", out)
	}
	if strings.Contains(out, secret) {
		t.Errorf("warning leaked the key value: %s", out)
	}

	// Distinct keys: the separation warning must not fire, and both values
	// remain absent from logs.
	t.Setenv("CONTENTMCP__SERVER__SERVICE_API_KEY", "dedicated-service-key-456")
	cfg2, err := config.Load()
	if err != nil {
		t.Fatalf("Load distinct keys: %v", err)
	}
	buf.Reset()
	cfg2.WarnMissing(log)
	out = buf.String()
	if strings.Contains(out, "inbound service key equals the upstream key") {
		t.Errorf("unexpected shared-key warning for distinct keys: %s", out)
	}
	if strings.Contains(out, secret) || strings.Contains(out, "dedicated-service-key-456") {
		t.Errorf("warning leaked key values: %s", out)
	}
}
