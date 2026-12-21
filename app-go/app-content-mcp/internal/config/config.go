// Package config loads app-content-mcp settings.
//
// app-content-mcp is the consolidated MCP server for the content domain:
// board + note + quiz tools over ONE streamable-http endpoint. All three
// upstream clients speak to app-content through the APISIX key-auth internal
// routes (/internal/board/*, /internal/note/*, /internal/quiz/*) with the
// same consumer key and the acting X-Uid.
//
// Precedence: process environment overrides root-.env values (godotenv walks
// up from the working directory), matching the other Go services
// (e.g. app-content CONTENT__*). This server has only a
// handful of knobs, so defaults live in code instead of an embedded YAML.
//
// Env keys (double underscore nests):
//
//	CONTENTMCP__UPSTREAM__BASE_URL   APISIX gateway base (default http://127.0.0.1:9080)
//	CONTENTMCP__UPSTREAM__API_KEY    key-auth consumer key (secrets only, shared by all three domains)
//	CONTENTMCP__UPSTREAM__UID        fixed uid the server acts as in bearer mode
//	CONTENTMCP__SERVER__TRANSPORT    stdio (default) | http
//	CONTENTMCP__SERVER__HTTP_ADDR    listen addr for http transport (default :8019)
//	CONTENTMCP__SERVER__BEARER_ALLOWED_TOOLS  optional comma list restricting
//	                                which tools an external bearer token may call
//	                                (empty = all 12; legacy static credentials only;
//	                                admin-issued keys carry their own allowlist)
//	CONTENTMCP__SERVER__READ_HEADER_TIMEOUT_SECONDS  header read bound (default 10)
//	CONTENTMCP__SERVER__READ_TIMEOUT_SECONDS         full request/body read bound (default 30)
//	CONTENTMCP__SERVER__IDLE_TIMEOUT_SECONDS         keep-alive idle bound (default 120)
//	CONTENTMCP__SERVER__MAX_INFLIGHT                 global short-request cap (default 8)
//	CONTENTMCP__SERVER__MAX_INFLIGHT_PER_UID         per-uid short-request cap (default 4)
//	CONTENTMCP__SERVER__MAX_STREAM_INFLIGHT          global GET /mcp SSE cap (default 4)
//	CONTENTMCP__SERVER__MAX_STREAM_INFLIGHT_PER_UID  per-uid GET /mcp SSE cap (default 2)
//	CONTENTMCP__SERVER__MAX_TOOLS_PER_PAGE           tools/list page cap (default 50)
//	CONTENTMCP__KEYSERVICE__URL                      app-admin internal verify URL (default https://app-admin-api:8016)
//	CONTENTMCP__KEYSERVICE__API_KEY                  X-Internal-Key shared with app-admin; empty disables dynamic keys
//	CONTENTMCP__KEYSERVICE__CACHE_TTL_SECONDS        positive key cache TTL (default 15; bounds revocation delay)
//	CONTENTMCP__KEYSERVICE__NEGATIVE_CACHE_TTL_SECONDS  invalid-key cache TTL (default 5)
//	CONTENTMCP__KEYSERVICE__TIMEOUT_MS               verify request timeout (default 2000)
//	CONTENTMCP__OAUTH__ISSUER                        expected OAuth access-token issuer (default https://localhost)
//	CONTENTMCP__OAUTH__RESOURCE_URL                  expected token audience / PRM resource
//	CONTENTMCP__OAUTH__RESOURCE_METADATA_URL         RFC 9728 metadata URL advertised in WWW-Authenticate
//	CONTENTMCP__OAUTH__INTROSPECTION_URL             app-user RFC 7662 introspection endpoint
//	CONTENTMCP__OAUTH__CLIENT_ID                     introspection client id (default mcp-resource-server)
//	CONTENTMCP__OAUTH__CLIENT_SECRET                 introspection client secret; empty disables OAuth validation
//	CONTENTMCP__OAUTH__CACHE_TTL_SECONDS             positive introspection cache TTL (default 15)
//	CONTENTMCP__OAUTH__NEGATIVE_CACHE_TTL_SECONDS    invalid-token cache TTL (default 5)
//	CONTENTMCP__OAUTH__TIMEOUT_MS                    introspection request timeout (default 2000)
package config

import (
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"app-content-mcp/internal/logger"
	"app-content-mcp/internal/metrics"

	"github.com/joho/godotenv"
)

const (
	TransportStdio = "stdio"
	TransportHTTP  = "http"
)

// Defaults applied by Load and ServerConfig.Effective. Kept as named
// constants so the HTTP wiring, tests and documentation share one source.
const (
	DefaultReadHeaderTimeout       = 10 * time.Second
	DefaultReadTimeout             = 30 * time.Second
	DefaultIdleTimeout             = 120 * time.Second
	DefaultRateLimitRPS            = 10
	DefaultRateLimitBurst          = 20
	DefaultRateLimitPerUIDRPS      = 10
	DefaultRateLimitPerUIDBurst    = 20
	DefaultMaxBodyBytes            = int64(10 << 20)
	DefaultMaxInflight             = 8
	DefaultMaxInflightPerUID       = 4
	DefaultMaxStreamInflight       = 4
	DefaultMaxStreamInflightPerUID = 2
	DefaultMaxToolsPerPage         = 50
)

type Config struct {
	Upstream UpstreamConfig
	Server   ServerConfig
	Log      LogConfig
	// KeyService configures dynamic MCP API key verification (app-admin).
	// Disabled when URL or APIKey is empty; legacy static keys keep working.
	KeyService KeyServiceConfig
	// OAuth configures OAuth 2.1 access-token validation (app-user RFC 7662
	// introspection) for the public /mcp endpoint. Disabled when the client
	// secret (or any other credential-bearing field) is empty; API Keys keep
	// working. See docs/architecture/mcp-oauth.md.
	OAuth OAuthConfig
	// Metrics is the process-local registry exposed on /metrics and fed by
	// the serve and kit wrappers. main creates it and installs it before
	// bootstrap.NewServer; it is never read from env. nil disables recording.
	Metrics *metrics.Registry
}

type UpstreamConfig struct {
	// BaseURL is the APISIX gateway base; board/note/quiz calls go to
	// {BaseURL}/internal/{board,note,quiz}/* (key-auth routes).
	BaseURL string
	// APIKey is the APISIX key-auth consumer key sent as the apikey header
	// for every upstream call (one consumer key fronts all three routes).
	APIKey string
	// UID is the acting uid used in bearer mode (external MCP hosts). In
	// service mode (apikey + per-request X-Uid) the request uid wins.
	// Tools take no uid parameter, so the agent can never address another
	// user's data.
	UID int64
}

type ServerConfig struct {
	// Transport selects the MCP transport: stdio or http (streamable-http).
	Transport string
	// HTTPAddr is the listen address for the http transport.
	HTTPAddr string
	// AuthToken is the bearer token the http transport requires for
	// single-user (fixed-uid) MCP hosts. stdio does not use it. Either this
	// or ServiceAPIKey must be present in http mode (fail closed): the
	// endpoint mutates user content, so an unauthenticated listener must not
	// come up silently.
	AuthToken string
	// ServiceAPIKey enables service mode for trusted internal callers (the
	// app-ts backend): requests carrying `apikey: <ServiceAPIKey>` plus a
	// per-request `X-Uid` act as that uid. Value is the APISIX consumer key,
	// the same trust model as the board/note/quiz internal gateway routes.
	ServiceAPIKey string
	// AllowedOrigins is the Origin allowlist for browser-side clients. Empty
	// (default) rejects every request that carries an Origin header — MCP
	// hosts don't send one; browsers do (DNS rebinding defense, MCP spec).
	AllowedOrigins []string
	// RateLimitRPS / RateLimitBurst shape the process-wide /mcp token bucket.
	RateLimitRPS   float64
	RateLimitBurst int
	// RateLimitPerUIDRPS / RateLimitPerUIDBurst shape the per-identity bucket
	// applied AFTER auth (key = acting uid; bearer clients use the configured
	// fixed uid). The global bucket protects the process, the per-uid bucket
	// keeps one tenant from starving the others. 0 = disabled.
	RateLimitPerUIDRPS   float64
	RateLimitPerUIDBurst int
	// ReadHeaderTimeout bounds reading request headers; ReadTimeout bounds
	// reading the whole request including the body; IdleTimeout bounds
	// keep-alive idle connections. WriteTimeout is intentionally left unset
	// on the http.Server: GET /mcp is a long-lived SSE stream, so a
	// server-wide write deadline would abort it. The body read deadline is
	// enforced explicitly by serve.BodyReadDeadline as well.
	ReadHeaderTimeout time.Duration
	ReadTimeout       time.Duration
	IdleTimeout       time.Duration
	// MaxBodyBytes caps the /mcp request body (default 10MB: board documents
	// reach 8MB, note content 256KB, plus envelope headroom).
	MaxBodyBytes int64
	// MaxInflight caps concurrent short (non-stream) /mcp requests globally
	// (default 8; excess → 503). GET /mcp streams are capped separately by
	// MaxStreamInflight so long-lived listeners cannot starve tool calls.
	MaxInflight int
	// MaxInflightPerUID caps concurrent short /mcp requests for one acting
	// uid (default 4; clamped to MaxInflight). It applies AFTER auth so one
	// tenant's slow calls cannot occupy the whole global tool budget.
	MaxInflightPerUID int
	// MaxStreamInflight caps concurrent long-lived stream requests (GET /mcp
	// SSE listeners) globally (default 4; excess → 503).
	MaxStreamInflight int
	// MaxStreamInflightPerUID caps concurrent GET /mcp streams for one acting
	// uid (default 2; clamped to MaxStreamInflight).
	MaxStreamInflightPerUID int
	// MaxToolsPerPage bounds discovery entries per page. mcp-go paginates
	// tools/list with nextCursor when more entries exist; the 12 registered
	// tools fit on one page with the default 50, preserving existing clients.
	MaxToolsPerPage int
	// BearerAllowedTools optionally restricts the tool surface for external
	// bearer hosts (least privilege after the 3→1 MCP merge: one token now
	// fronts all 12 tools). Empty = no restriction. This legacy knob applies
	// to the static bearer token; admin-issued keys use their own allowlist and
	// legacy static service-mode callers keep the full surface.
	BearerAllowedTools []string
	// TLS configures transport encryption for the http transport. Disabled by
	// default (loopback http is the accepted local posture); enable it for
	// cross-machine MCP hosts or when binding beyond loopback.
	TLS TLSConfig
}

// TLSConfig mirrors the certs package contract: explicit cert+key paths, or
// both empty for auto-generated dev CA + leaf (auto-rotated).
type TLSConfig struct {
	Enabled  bool
	CertDir  string
	CertFile string
	KeyFile  string
}

// Effective returns a copy of the server settings with zero/invalid values
// replaced by the defaults Load applies. The only deliberate exception is the
// per-uid rate limit pair, where 0 is a documented "disabled" value preserved
// by Effective. Per-uid in-flight caps are always positive (fail-safe) and are
// clamped to their global caps.
func (s ServerConfig) Effective() ServerConfig {
	if s.RateLimitRPS <= 0 {
		s.RateLimitRPS = DefaultRateLimitRPS
	}
	if s.RateLimitBurst < 1 {
		s.RateLimitBurst = DefaultRateLimitBurst
	}
	if s.RateLimitPerUIDRPS < 0 {
		s.RateLimitPerUIDRPS = 0
	}
	if s.RateLimitPerUIDBurst < 0 {
		s.RateLimitPerUIDBurst = 0
	}
	if s.ReadHeaderTimeout <= 0 {
		s.ReadHeaderTimeout = DefaultReadHeaderTimeout
	}
	if s.ReadTimeout <= 0 {
		s.ReadTimeout = DefaultReadTimeout
	}
	if s.IdleTimeout <= 0 {
		s.IdleTimeout = DefaultIdleTimeout
	}
	if s.MaxBodyBytes <= 0 {
		s.MaxBodyBytes = DefaultMaxBodyBytes
	}
	if s.MaxInflight < 1 {
		s.MaxInflight = DefaultMaxInflight
	}
	if s.MaxInflightPerUID <= 0 {
		s.MaxInflightPerUID = DefaultMaxInflightPerUID
	}
	if s.MaxInflightPerUID > s.MaxInflight {
		s.MaxInflightPerUID = s.MaxInflight
	}
	if s.MaxStreamInflight < 1 {
		s.MaxStreamInflight = DefaultMaxStreamInflight
	}
	if s.MaxStreamInflightPerUID <= 0 {
		s.MaxStreamInflightPerUID = DefaultMaxStreamInflightPerUID
	}
	if s.MaxStreamInflightPerUID > s.MaxStreamInflight {
		s.MaxStreamInflightPerUID = s.MaxStreamInflight
	}
	if s.MaxToolsPerPage < 1 {
		s.MaxToolsPerPage = DefaultMaxToolsPerPage
	}
	return s
}

// TLSEnabled reports whether the http transport should serve TLS.
func (c *Config) TLSEnabled() bool { return c.Server.TLS.Enabled }

// LogConfig maps 1:1 onto logger.Options (see internal/logger).
type LogConfig struct {
	Level  string        // CONTENTMCP__LOG__LEVEL (debug|info|warn|error)
	Format string        // CONTENTMCP__LOG__FORMAT (json|text)
	Output string        // CONTENTMCP__LOG__OUTPUT (stderr|stdout|file|both)
	File   LogFileConfig // CONTENTMCP__LOG__FILE*
}

type LogFileConfig struct {
	Path       string
	MaxSize    int
	MaxBackups int
	MaxAge     int
	Compress   bool
}

// APIKeySet reports whether the upstream key-auth credential is present.
func (c *Config) APIKeySet() bool { return strings.TrimSpace(c.Upstream.APIKey) != "" }

// UIDSet reports whether the acting uid has been configured.
func (c *Config) UIDSet() bool { return c.Upstream.UID > 0 }

// ToOptions converts the env-parsed config into logger.Options.
func (l LogConfig) ToOptions() logger.Options {
	return logger.Options{
		Level:  l.Level,
		Format: l.Format,
		Output: l.Output,
		File: logger.FileOptions{
			Path:       l.File.Path,
			MaxSize:    l.File.MaxSize,
			MaxBackups: l.File.MaxBackups,
			MaxAge:     l.File.MaxAge,
			Compress:   l.File.Compress,
		},
	}
}

// Load reads .env (if found), then the environment, and validates values.
// Missing credentials are tolerated at startup (the container must boot even
// when CONTENT_MCP_UID is unset in compose) and surface as tool-call errors;
// present-but-invalid values fail hard.
func Load() (*Config, error) {
	loadDotenv()

	cfg := &Config{
		Upstream: UpstreamConfig{
			BaseURL: envOr("CONTENTMCP__UPSTREAM__BASE_URL", "http://127.0.0.1:9080"),
			APIKey:  strings.TrimSpace(os.Getenv("CONTENTMCP__UPSTREAM__API_KEY")),
		},
		KeyService: KeyServiceConfig{
			URL:              envOr("CONTENTMCP__KEYSERVICE__URL", DefaultKeyServiceURL),
			APIKey:           strings.TrimSpace(os.Getenv("CONTENTMCP__KEYSERVICE__API_KEY")),
			CacheTTL:         envSecondsOr("CONTENTMCP__KEYSERVICE__CACHE_TTL_SECONDS", DefaultKeyServiceCacheTTL),
			NegativeCacheTTL: envSecondsOr("CONTENTMCP__KEYSERVICE__NEGATIVE_CACHE_TTL_SECONDS", DefaultKeyServiceNegativeTTL),
			Timeout:          envMillisOr("CONTENTMCP__KEYSERVICE__TIMEOUT_MS", DefaultKeyServiceTimeout),
		},
		OAuth: loadOAuthConfig(),
		Server: ServerConfig{
			Transport:               strings.ToLower(envOr("CONTENTMCP__SERVER__TRANSPORT", TransportStdio)),
			HTTPAddr:                envOr("CONTENTMCP__SERVER__HTTP_ADDR", ":8019"),
			AuthToken:               strings.TrimSpace(os.Getenv("CONTENTMCP__SERVER__AUTH_TOKEN")),
			ServiceAPIKey:           strings.TrimSpace(os.Getenv("CONTENTMCP__SERVER__SERVICE_API_KEY")),
			AllowedOrigins:          envListOr("CONTENTMCP__SERVER__ALLOWED_ORIGINS"),
			RateLimitRPS:            envFloatOr("CONTENTMCP__SERVER__RATE_LIMIT_RPS", DefaultRateLimitRPS),
			RateLimitBurst:          envIntOr("CONTENTMCP__SERVER__RATE_LIMIT_BURST", DefaultRateLimitBurst),
			RateLimitPerUIDRPS:      envFloatZeroOr("CONTENTMCP__SERVER__RATE_LIMIT_PER_UID_RPS", DefaultRateLimitPerUIDRPS),
			RateLimitPerUIDBurst:    envIntZeroOr("CONTENTMCP__SERVER__RATE_LIMIT_PER_UID_BURST", DefaultRateLimitPerUIDBurst),
			MaxBodyBytes:            int64(envIntOr("CONTENTMCP__SERVER__MAX_BODY_BYTES", int(DefaultMaxBodyBytes))),
			MaxInflight:             envIntOr("CONTENTMCP__SERVER__MAX_INFLIGHT", DefaultMaxInflight),
			ReadHeaderTimeout:       envSecondsOr("CONTENTMCP__SERVER__READ_HEADER_TIMEOUT_SECONDS", DefaultReadHeaderTimeout),
			ReadTimeout:             envSecondsOr("CONTENTMCP__SERVER__READ_TIMEOUT_SECONDS", DefaultReadTimeout),
			IdleTimeout:             envSecondsOr("CONTENTMCP__SERVER__IDLE_TIMEOUT_SECONDS", DefaultIdleTimeout),
			MaxInflightPerUID:       envIntOr("CONTENTMCP__SERVER__MAX_INFLIGHT_PER_UID", DefaultMaxInflightPerUID),
			MaxStreamInflight:       envIntOr("CONTENTMCP__SERVER__MAX_STREAM_INFLIGHT", DefaultMaxStreamInflight),
			MaxStreamInflightPerUID: envIntOr("CONTENTMCP__SERVER__MAX_STREAM_INFLIGHT_PER_UID", DefaultMaxStreamInflightPerUID),
			MaxToolsPerPage:         envIntOr("CONTENTMCP__SERVER__MAX_TOOLS_PER_PAGE", DefaultMaxToolsPerPage),
			BearerAllowedTools:      envListOr("CONTENTMCP__SERVER__BEARER_ALLOWED_TOOLS"),
			TLS: TLSConfig{
				Enabled:  envOr("CONTENTMCP__SERVER__TLS__ENABLED", "") == "true",
				CertDir:  envOr("CONTENTMCP__SERVER__TLS__CERT_DIR", "/app/certs"),
				CertFile: strings.TrimSpace(os.Getenv("CONTENTMCP__SERVER__TLS__CERT_FILE")),
				KeyFile:  strings.TrimSpace(os.Getenv("CONTENTMCP__SERVER__TLS__KEY_FILE")),
			},
		},
		Log: LogConfig{
			Level:  envOr("CONTENTMCP__LOG__LEVEL", "info"),
			Format: envOr("CONTENTMCP__LOG__FORMAT", "json"),
			Output: envOr("CONTENTMCP__LOG__OUTPUT", "both"),
			File: LogFileConfig{
				Path:       envOr("CONTENTMCP__LOG__FILE", "logs/app-content-mcp.log"),
				MaxSize:    envIntOr("CONTENTMCP__LOG__FILE_MAX_SIZE", 100),
				MaxBackups: envIntOr("CONTENTMCP__LOG__FILE_MAX_BACKUPS", 7),
				MaxAge:     envIntOr("CONTENTMCP__LOG__FILE_MAX_AGE", 30),
				Compress:   envOr("CONTENTMCP__LOG__FILE_COMPRESS", "") == "true",
			},
		},
	}
	cfg.Upstream.BaseURL = strings.TrimRight(cfg.Upstream.BaseURL, "/")
	if err := cfg.OAuth.Validate(); err != nil {
		return nil, err
	}

	if raw := strings.TrimSpace(os.Getenv("CONTENTMCP__UPSTREAM__UID")); raw != "" {
		uid, err := strconv.ParseInt(raw, 10, 64)
		if err != nil || uid <= 0 {
			return nil, fmt.Errorf("invalid CONTENTMCP__UPSTREAM__UID %q: must be a positive integer", raw)
		}
		cfg.Upstream.UID = uid
	}

	switch cfg.Server.Transport {
	case TransportStdio, TransportHTTP:
	default:
		return nil, fmt.Errorf("invalid CONTENTMCP__SERVER__TRANSPORT %q: must be stdio or http", cfg.Server.Transport)
	}
	if cfg.Server.HTTPAddr == "" {
		cfg.Server.HTTPAddr = ":8019"
	}

	// Fail closed: the http endpoint mutates user content, so it must not come
	// up without at least one credential — a bearer token for fixed-uid MCP
	// hosts, the service key for the app-ts backend, admin-issued MCP keys, or
	// OAuth 2.1 access tokens (introspection client secret configured). stdio
	// needs none (process-level trust).
	if cfg.Server.Transport == TransportHTTP && !cfg.AuthTokenSet() && !cfg.ServiceKeySet() && !cfg.KeyService.Enabled() && !cfg.OAuth.Enabled() {
		return nil, errors.New("http transport requires CONTENTMCP__SERVER__AUTH_TOKEN (bearer hosts), CONTENTMCP__SERVER__SERVICE_API_KEY (app-ts service mode), CONTENTMCP__KEYSERVICE__API_KEY with CONTENTMCP__KEYSERVICE__URL (admin-issued MCP keys), or CONTENTMCP__OAUTH__CLIENT_SECRET (OAuth 2.1 access tokens); stdio needs neither")
	}
	cfg.Server = cfg.Server.Effective()
	return cfg, nil
}

// BearerToolAllowed reports whether an external bearer token may call tool
// (empty allowlist = unrestricted). Service mode does not consult this.
func (c *Config) BearerToolAllowed(tool string) bool {
	if len(c.Server.BearerAllowedTools) == 0 {
		return true
	}
	for _, allowed := range c.Server.BearerAllowedTools {
		if strings.EqualFold(strings.TrimSpace(allowed), tool) {
			return true
		}
	}
	return false
}

// AuthTokenSet reports whether the bearer credential is present.
func (c *Config) AuthTokenSet() bool { return strings.TrimSpace(c.Server.AuthToken) != "" }

// ServiceKeySet reports whether service mode (apikey + per-request X-Uid) is
// available for trusted internal callers.
func (c *Config) ServiceKeySet() bool { return strings.TrimSpace(c.Server.ServiceAPIKey) != "" }

// WarnMissing logs the tolerated-but-required credential gaps. Called by main
// after logging is set up. The configured uid is only needed for bearer
// clients (fixed identity); service-mode callers bring their own per request.
func (c *Config) WarnMissing(log *slog.Logger) {
	if log == nil {
		log = slog.Default()
	}
	if !c.APIKeySet() {
		log.Warn("upstream apikey not configured; tool calls will fail",
			"env", "CONTENTMCP__UPSTREAM__API_KEY")
	}
	if !c.UIDSet() && !c.ServiceKeySet() && !c.KeyService.Enabled() && !c.OAuth.Enabled() {
		log.Warn("acting uid not configured; tool calls will fail",
			"env", "CONTENTMCP__UPSTREAM__UID (via CONTENT_MCP_UID in .env)")
	}
	if !c.AuthTokenSet() && c.ServiceKeySet() && !c.KeyService.Enabled() && !c.OAuth.Enabled() {
		log.Info("no bearer token configured; external MCP hosts cannot connect, service mode only",
			"env", "CONTENTMCP__SERVER__AUTH_TOKEN")
	}
	if c.KeyService.Enabled() {
		log.Info("dynamic MCP API key verification enabled",
			"verify_url", c.KeyService.URL, "cache_ttl", c.KeyService.CacheTTL.String())
	} else {
		log.Info("dynamic MCP API key verification disabled; only legacy static service/bearer keys are accepted",
			"env", "CONTENTMCP__KEYSERVICE__API_KEY")
	}
	// OAuth 2.1 Resource Server state. Never log the client secret (or any
	// other credential value); only names/URLs/TTLs are safe to print.
	if c.OAuth.Enabled() {
		log.Info("MCP OAuth 2.1 token introspection enabled",
			"issuer", c.OAuth.Issuer, "resource", c.OAuth.ResourceURL,
			"introspection_url", c.OAuth.IntrospectionURL,
			"cache_ttl", c.OAuth.CacheTTL.String())
	} else if strings.TrimSpace(c.OAuth.ClientSecret) != "" {
		log.Warn("MCP OAuth token introspection disabled: missing required configuration",
			"missing", strings.Join(c.OAuth.missingEnvNames(), ","))
	} else {
		log.Info("MCP OAuth token introspection disabled (CONTENTMCP__OAUTH__CLIENT_SECRET empty); OAuth access tokens are rejected, API keys still work")
	}
	// The inbound service key and the upstream gateway key are different
	// trust boundaries: a leaked inbound key should not be usable against the
	// key-auth internal routes. Legacy single-key deployments still boot (the
	// compose fallback picks the shared consumer key); warn without logging
	// either value.
	if c.ServiceKeySet() && c.APIKeySet() && strings.TrimSpace(c.Server.ServiceAPIKey) == strings.TrimSpace(c.Upstream.APIKey) {
		log.Warn("inbound service key equals the upstream key; configure a dedicated CONTENTMCP__SERVER__SERVICE_API_KEY separate from CONTENTMCP__UPSTREAM__API_KEY",
			"env", "CONTENTMCP__SERVER__SERVICE_API_KEY")
	}
}

// ErrNotConfigured is returned by tools when credentials are missing.
var ErrNotConfigured = errors.New("app-content-mcp is not configured: set CONTENTMCP__UPSTREAM__API_KEY plus either CONTENTMCP__UPSTREAM__UID (bearer clients) or CONTENTMCP__SERVER__SERVICE_API_KEY with a per-request X-Uid (service mode); see app-go/app-content-mcp/README.md")

// loadDotenv loads the project-root .env, walking up from the working
// directory. Existing process env wins (godotenv never overrides), so
// container-injected variables keep priority over file values.
func loadDotenv() {
	dir, err := os.Getwd()
	if err != nil {
		return
	}
	for i := 0; i < 6; i++ {
		candidate := filepath.Join(dir, ".env")
		if fi, err := os.Stat(candidate); err == nil && !fi.IsDir() {
			_ = godotenv.Load(candidate) // absent/invalid .env is not fatal
			return
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			return
		}
		dir = parent
	}
}

func envOr(key, fallback string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return fallback
}

func envIntOr(key string, fallback int) int {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n > 0 {
			return n
		}
	}
	return fallback
}

// envSecondsOr parses a positive whole-second duration; unset, invalid or
// non-positive values fall back to the documented default (timeouts are never
// silently disabled).
func envSecondsOr(key string, fallback time.Duration) time.Duration {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n > 0 {
			return time.Duration(n) * time.Second
		}
	}
	return fallback
}

// envIntZeroOr / envFloatZeroOr accept explicit 0 (used to disable optional
// limiters) while still falling back when unset/invalid.
func envIntZeroOr(key string, fallback int) int {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n >= 0 {
			return n
		}
	}
	return fallback
}

func envFloatZeroOr(key string, fallback float64) float64 {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		if f, err := strconv.ParseFloat(v, 64); err == nil && f >= 0 {
			return f
		}
	}
	return fallback
}

func envFloatOr(key string, fallback float64) float64 {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		if f, err := strconv.ParseFloat(v, 64); err == nil && f > 0 {
			return f
		}
	}
	return fallback
}

// envListOr splits a comma-separated list; absent or empty yields nil.
func envListOr(key string) []string {
	v := strings.TrimSpace(os.Getenv(key))
	if v == "" {
		return nil
	}
	var out []string
	for _, part := range strings.Split(v, ",") {
		if p := strings.TrimSpace(part); p != "" {
			out = append(out, p)
		}
	}
	return out
}
