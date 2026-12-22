// Package config loads app-user configuration from embedded default.yaml +
// APPAUTH__-prefixed env overrides + project-root .env.
//
// Secret-bearing settings (encryption key, Resend key,
// Redis URL) are shared with the Python backend and are therefore read from
// the SAME env var names the backend uses (SECURITY__API_KEY_ENCRYPTION_KEY,
// EMAIL__API_KEY, REDIS__URL), so one .env serves the process.
// services. APPAUTH__-prefixed overrides always win.
package config

import (
	"encoding/json"
	"fmt"
	"net/url"
	"os"
	"strconv"
	"strings"

	"github.com/joho/godotenv"
	"gopkg.in/yaml.v3"
)

type AuthConfig struct {
	App          AppConfig          `yaml:"app"`
	Server       ServerConfig       `yaml:"server"`
	Timezone     string             `yaml:"timezone"`
	RDBMS        RDBMSConfig        `yaml:"rdbms"`
	Redis        RedisConfig        `yaml:"redis"`
	Auth         AuthTokenConfig    `yaml:"auth"`
	Security     SecurityConfig     `yaml:"security"`
	Email        EmailConfig        `yaml:"email"`
	Google       GoogleConfig       `yaml:"google"`
	WorkerID     int                `yaml:"worker_id"`
	SecurityCORS SecurityCORSConfig `yaml:"security_cors"`
	Log          LogConfig          `yaml:"log"`
	Internal     InternalConfig     `yaml:"internal"`
	AppPay       AppPayConfig       `yaml:"app_pay"`
	// MCPOAuth is the built-in OAuth 2.1 authorization server used by
	// app-content-mcp's MCP endpoint (inbound OAuth; distinct from the
	// outbound per-user MCP OAuth client configured under settings.mcp.oauth).
	MCPOAuth MCPOAuthProviderConfig `yaml:"mcp_oauth"`
}

// AppPayConfig points at the app-pay membership face used to gate Coding Plan
// management (VIP/SVIP only). BaseURL is the APISIX origin; the client appends
// /internal/pay/membership/{uid}. Key = shared APISIX consumer key; when the
// YAML/env value is empty the client falls back to APISIX_CONSUMER_KEY.
type AppPayConfig struct {
	BaseURL string `yaml:"base_url"`
	Key     string `yaml:"key"`
}

// InternalConfig guards the /internal/auth M2M user-lookup face (AI stack);
// key = the shared APISIX consumer key.
type InternalConfig struct {
	APIKey string `yaml:"api_key"`
}

// MCPOAuthProviderConfig configures app-user's built-in OAuth 2.1
// authorization server for the public app-content-mcp endpoint. Defaults are
// applied by Effective (and seeded in default.yaml). See
// docs/architecture/mcp-oauth.md for the endpoints and semantics.
type MCPOAuthProviderConfig struct {
	Enabled                     bool                          `yaml:"enabled"`
	Issuer                      string                        `yaml:"issuer"`
	APIBaseURL                  string                        `yaml:"api_base_url"`
	AuthorizationPageURL        string                        `yaml:"authorization_page_url"`
	Resource                    string                        `yaml:"resource"`
	AccessTokenTTLSeconds       int                           `yaml:"access_token_ttl_seconds"`
	RefreshTokenTTLSeconds      int                           `yaml:"refresh_token_ttl_seconds"`
	AuthorizationCodeTTLSeconds int                           `yaml:"authorization_code_ttl_seconds"`
	DCREnabled                  bool                          `yaml:"dcr_enabled"`
	ResourceServerClientID      string                        `yaml:"resource_server_client_id"`
	ResourceServerClientSecret  string                        `yaml:"resource_server_client_secret"`
	Clients                     []MCPOAuthPreRegisteredClient `yaml:"clients"`
}

// MCPOAuthPreRegisteredClient is one operator-registered confidential OAuth
// client (services and partners). Its secret is never persisted in plaintext;
// the provider hashes it in memory on boot. May also be supplied as a JSON
// array through APPAUTH__MCP_OAUTH__CLIENTS_JSON.
type MCPOAuthPreRegisteredClient struct {
	ClientID                string   `yaml:"client_id" json:"client_id"`
	ClientSecret            string   `yaml:"client_secret" json:"client_secret"`
	ClientName              string   `yaml:"client_name" json:"client_name"`
	RedirectURIs            []string `yaml:"redirect_uris" json:"redirect_uris"`
	GrantTypes              []string `yaml:"grant_types" json:"grant_types"`
	Scopes                  []string `yaml:"scopes" json:"scopes"`
	BoundUID                *int64   `yaml:"bound_uid" json:"bound_uid"`
	CanIntrospect           bool     `yaml:"can_introspect" json:"can_introspect"`
	TokenEndpointAuthMethod string   `yaml:"token_endpoint_auth_method" json:"token_endpoint_auth_method"`
}

// MCPOAuth defaults. They target the default local deployment
// (https://localhost via OpenResty); real deployments override the issuer /
// API base / resource / authorization page through APPAUTH__ env vars.
const (
	DefaultMCPOAuthIssuer            = "https://localhost"
	DefaultMCPOAuthAPIBaseURL        = "https://localhost/mindbase/api/v1"
	DefaultMCPOAuthAuthorizationPage = "https://localhost/oauth/authorize"
	DefaultMCPOAuthResource          = "https://localhost/mindbase/api/v1/mcp"
	DefaultMCPOAuthAccessTokenTTL    = 3600
	DefaultMCPOAuthRefreshTokenTTL   = 2592000
	DefaultMCPOAuthCodeTTL           = 600
	DefaultMCPOAuthResourceServerID  = "mcp-resource-server"
)

// Effective fills zero values with the documented defaults. It does not flip
// Enabled: a zero-value AuthConfig (unit tests / feature off) stays disabled.
func (c MCPOAuthProviderConfig) Effective() MCPOAuthProviderConfig {
	if strings.TrimSpace(c.Issuer) == "" {
		c.Issuer = DefaultMCPOAuthIssuer
	}
	c.Issuer = strings.TrimRight(strings.TrimSpace(c.Issuer), "/")
	if strings.TrimSpace(c.APIBaseURL) == "" {
		c.APIBaseURL = DefaultMCPOAuthAPIBaseURL
	}
	c.APIBaseURL = strings.TrimRight(strings.TrimSpace(c.APIBaseURL), "/")
	if strings.TrimSpace(c.AuthorizationPageURL) == "" {
		c.AuthorizationPageURL = c.Issuer + "/oauth/authorize"
	}
	if strings.TrimSpace(c.Resource) == "" {
		c.Resource = DefaultMCPOAuthResource
	}
	if c.AccessTokenTTLSeconds <= 0 {
		c.AccessTokenTTLSeconds = DefaultMCPOAuthAccessTokenTTL
	}
	if c.RefreshTokenTTLSeconds <= 0 {
		c.RefreshTokenTTLSeconds = DefaultMCPOAuthRefreshTokenTTL
	}
	if c.AuthorizationCodeTTLSeconds <= 0 {
		c.AuthorizationCodeTTLSeconds = DefaultMCPOAuthCodeTTL
	}
	if strings.TrimSpace(c.ResourceServerClientID) == "" {
		c.ResourceServerClientID = DefaultMCPOAuthResourceServerID
	}
	return c
}

type AppConfig struct {
	Name  string `yaml:"name"`
	Debug bool   `yaml:"debug"`
}

type ServerConfig struct {
	Host string `yaml:"host"`
	Port int    `yaml:"port"`

	// Hardening / lifecycle knobs for the single HTTP listener. Zero values
	// fall back to safe defaults in cmd/app-user (never unbounded timeouts).
	ReadHeaderTimeoutSeconds int `yaml:"read_header_timeout_seconds"`
	ReadTimeoutSeconds       int `yaml:"read_timeout_seconds"`
	WriteTimeoutSeconds      int `yaml:"write_timeout_seconds"`
	IdleTimeoutSeconds       int `yaml:"idle_timeout_seconds"`
	ShutdownTimeoutSeconds   int `yaml:"shutdown_timeout_seconds"`
	MaxHeaderBytes           int `yaml:"max_header_bytes"`

	// Request/connection limits and edge behaviour.
	MaxBodyBytes         int      `yaml:"max_body_bytes"`
	TrustedProxies       []string `yaml:"trusted_proxies"`
	MaxConnections       int      `yaml:"max_connections"`
	MaxConcurrent        int      `yaml:"max_concurrent"`
	MaxConcurrentPerIP   int      `yaml:"max_concurrent_per_ip"`
	HTTP2Enabled         bool     `yaml:"http2_enabled"`
	Compression          string   `yaml:"compression"` // none|gzip|br|both
	KeepAliveMaxRequests int      `yaml:"keepalive_max_requests"`

	// Access log sampling/format (access_log.enabled=false disables it).
	AccessLogEnabled    bool   `yaml:"access_log_enabled"`
	AccessLogSampleRate int    `yaml:"access_log_sample_rate"` // 0-100 percent
	AccessLogFormat     string `yaml:"access_log_format"`      // slog|text
}

type RDBMSConfig struct {
	URL             string `yaml:"url"`
	MaxOpenConns    int    `yaml:"max_open_conns"`
	MaxIdleConns    int    `yaml:"max_idle_conns"`
	ConnMaxLifetime int    `yaml:"conn_max_lifetime"`
	ConnMaxIdleTime int    `yaml:"conn_max_idle_time_seconds"`
}

type RedisConfig struct {
	URL string `yaml:"url"`

	// Connection pool / timeout knobs (go-redis). Zero values keep go-redis
	// defaults; YAML defaults are set explicitly for predictability.
	PoolSize            int `yaml:"pool_size"`
	MinIdleConns        int `yaml:"min_idle_conns"`
	PoolTimeoutSeconds  int `yaml:"pool_timeout_seconds"`
	DialTimeoutSeconds  int `yaml:"dial_timeout_seconds"`
	ReadTimeoutSeconds  int `yaml:"read_timeout_seconds"`
	WriteTimeoutSeconds int `yaml:"write_timeout_seconds"`
	MaxRetries          int `yaml:"max_retries"`
}

type AuthTokenConfig struct {
	TokenTTLDays    int    `yaml:"token_ttl_days"`
	CacheTTLSeconds int    `yaml:"cache_ttl_seconds"`
	TokenCacheNS    string `yaml:"token_cache_namespace"`
}

type SecurityConfig struct {
	APIKeyEncryptionKey string `yaml:"api_key_encryption_key"`
	// AllowPlaintextFallback permits running without an AES key (test/dev only).
	// Production must fail closed instead of silently storing base64 plaintext.
	AllowPlaintextFallback bool          `yaml:"allow_plaintext_fallback"`
	Captcha                CaptchaConfig `yaml:"captcha"`
	// RateLimit — per-endpoint fixed-window rules, keyed by rule name.
	// Defaults (merged in Load) mirror the Python backend's
	// security.rate_limit.* settings; YAML entries override per rule.
	RateLimit map[string]RateLimitRule `yaml:"rate_limit"`
}

// RateLimitRule — max hits per window (seconds). Window 0 disables the rule.
type RateLimitRule struct {
	Max    int `yaml:"max"`
	Window int `yaml:"window"`
}

// defaultRateLimits mirrors the Python settings defaults (security.rate_limit).
func defaultRateLimits() map[string]RateLimitRule {
	return map[string]RateLimitRule{
		"login_ip":          {Max: 10, Window: 60},
		"login_target":      {Max: 20, Window: 300},
		"register_send_ip":  {Max: 5, Window: 3600},
		"register_send_tgt": {Max: 3, Window: 3600},
		"register_ip":       {Max: 10, Window: 3600},
		"email_send_ip":     {Max: 10, Window: 60},
		"email_send_uid":    {Max: 5, Window: 600},
		"email_verify_ip":   {Max: 20, Window: 60},
		"pw_reset_req_ip":   {Max: 5, Window: 3600},
		"pw_reset_req_tgt":  {Max: 3, Window: 3600},
		"pw_reset_ip":       {Max: 10, Window: 3600},
		"pw_change_uid":     {Max: 3, Window: 3600},
		"pw_set_uid":        {Max: 3, Window: 3600},
		// Forward-auth hot path: protect the DB from stolen/valid token floods.
		// One token and the aggregate of all tokens for one uid each get a budget.
		"verify_token": {Max: 300, Window: 60},
		"verify_uid":   {Max: 600, Window: 60},
	}
}

type CaptchaConfig struct {
	Enabled     bool `yaml:"enabled"`
	Length      int  `yaml:"length"`
	TTLSeconds  int  `yaml:"ttl_seconds"`
	ImageWidth  int  `yaml:"image_width"`
	ImageHeight int  `yaml:"image_height"`
}

type EmailConfig struct {
	Enabled                bool   `yaml:"enabled"`
	APIKey                 string `yaml:"api_key"`
	FromEmail              string `yaml:"from_email"`
	FrontendURL            string `yaml:"frontend_url"`
	CodeTTLSeconds         int    `yaml:"code_ttl_seconds"`
	CodeLength             int    `yaml:"code_length"`
	RateLimitTargetSeconds int    `yaml:"rate_limit_target_seconds"`
	RateLimitUIDMinutes    int    `yaml:"rate_limit_uid_minutes"`
	RateLimitUIDMax        int    `yaml:"rate_limit_uid_max"`
	MaxVerifyAttempts      int    `yaml:"max_verify_attempts"`
}

// GoogleConfig — Google OAuth 2.0 / OpenID Connect authorization-code flow.
// RedirectURI must be registered verbatim in Google Cloud Console.
type GoogleConfig struct {
	Enabled      bool   `yaml:"enabled"`
	ClientID     string `yaml:"client_id"`
	ClientSecret string `yaml:"client_secret"`
	RedirectURI  string `yaml:"redirect_uri"`
}

type SecurityCORSConfig struct {
	AllowOrigins []string `yaml:"allow_origins"`
}

type LogConfig struct {
	Level  string        `yaml:"level"`
	Format string        `yaml:"format"`
	Output string        `yaml:"output"`
	File   LogFileConfig `yaml:"file"`

	AddSource bool `yaml:"add_source"`
	// RedactKeys masks matching attribute keys (default list if empty).
	RedactKeys []string          `yaml:"redact_keys"`
	Sampling   LogSamplingConfig `yaml:"sampling"`
	Async      LogAsyncConfig    `yaml:"async"`
}

type LogSamplingConfig struct {
	Enabled    bool `yaml:"enabled"`
	Initial    int  `yaml:"initial"`
	Thereafter int  `yaml:"thereafter"`
}

type LogAsyncConfig struct {
	Enabled      bool `yaml:"enabled"`
	Buffer       int  `yaml:"buffer"`
	DropWhenFull bool `yaml:"drop_when_full"`
}

type LogFileConfig struct {
	Path       string `yaml:"path"`
	MaxSize    int    `yaml:"max_size"`
	MaxBackups int    `yaml:"max_backups"`
	MaxAge     int    `yaml:"max_age"`
	Compress   bool   `yaml:"compress"`

	CompressAlgorithm string `yaml:"compress_algorithm"`
	CompressLevel     int    `yaml:"compress_level"`
	CompressQueue     int    `yaml:"compress_queue"`
	MaxTotalSize      int    `yaml:"max_total_size"`
}

// Load parses embedded default.yaml and applies env overrides. Best-effort
// loads project-root .env (docker injects env directly; local runs rely on
// godotenv, matching the other Go services).
func loadAuth(yamlBytes []byte) (*AuthConfig, error) {
	// app-go/app-user sits two levels below project root; .env lives at root.
	_ = godotenv.Load("../../.env")
	_ = godotenv.Load("../.env") // tolerate running from app-go/ during dev

	var cfg AuthConfig
	if err := yaml.Unmarshal(yamlBytes, &cfg); err != nil {
		return nil, fmt.Errorf("parse default.yaml: %w", err)
	}
	if err := applyAuthEnv(&cfg); err != nil {
		return nil, err
	}
	if cfg.Security.RateLimit == nil {
		cfg.Security.RateLimit = map[string]RateLimitRule{}
	}
	mergeRateLimitDefaults(cfg.Security.RateLimit)
	return &cfg, nil
}

// mergeRateLimitDefaults fills in the Python-parity defaults for any rule
// the YAML doesn't define (partial per-rule overrides supported).
func mergeRateLimitDefaults(rules map[string]RateLimitRule) {
	for name, def := range defaultRateLimits() {
		if _, ok := rules[name]; !ok {
			rules[name] = def
		}
	}
}

// applyEnvOverrides maps env vars onto the config. Order: shared backend env
// vars first (so a single .env drives both services), then APPAUTH__-prefixed
// overrides (highest priority).
func applyAuthEnv(cfg *AuthConfig) error {
	get := func(key string) string { return strings.TrimSpace(os.Getenv(key)) }
	getBool := func(key string) (bool, bool) {
		v := get(key)
		if v == "" {
			return false, false
		}
		return v == "true" || v == "1", true
	}
	atoi := func(key string, dst *int) {
		if v := get(key); v != "" {
			if n, err := strconv.Atoi(v); err == nil {
				*dst = n
			}
		}
	}

	// ── shared secret env vars (same names as the Python backend) ──
	if v := get("SECURITY__API_KEY_ENCRYPTION_KEY"); v != "" {
		cfg.Security.APIKeyEncryptionKey = v
	}
	// _FILE convention: the master key lives in a dedicated secret file
	// (docker volume mount / local secrets/ dir) and wins over the env var.
	if v, err := secretFromFile("SECURITY__API_KEY_ENCRYPTION_KEY_FILE"); err != nil {
		return err
	} else if v != "" {
		cfg.Security.APIKeyEncryptionKey = v
	}
	if v := get("REDIS__URL"); v != "" {
		cfg.Redis.URL = v
	}
	if v := get("EMAIL__API_KEY"); v != "" {
		cfg.Email.APIKey = v
	}
	if b, ok := getBool("EMAIL__ENABLED"); ok {
		cfg.Email.Enabled = b
	}
	if v := get("EMAIL__FROM_EMAIL"); v != "" {
		cfg.Email.FromEmail = v
	}
	if v := get("EMAIL__FRONTEND_URL"); v != "" {
		cfg.Email.FrontendURL = v
	}
	if v := get("GOOGLE__CLIENT_ID"); v != "" {
		cfg.Google.ClientID = v
	}
	if v := get("GOOGLE__CLIENT_SECRET"); v != "" {
		cfg.Google.ClientSecret = v
	}
	if v := get("GOOGLE__REDIRECT_URI"); v != "" {
		cfg.Google.RedirectURI = v
	}
	if b, ok := getBool("GOOGLE__ENABLED"); ok {
		cfg.Google.Enabled = b
	}

	// internal M2M guard (/internal/auth/user/*); compose injects the shared
	// consumer key under the APPAUTH__-prefixed name.
	if v := get("APPAUTH__INTERNAL__API_KEY"); v != "" {
		cfg.Internal.APIKey = v
	}
	// app-pay membership lookup (Coding Plan VIP/SVIP gate). The key defaults to
	// the shared APISIX consumer key so one .env drives every service; an
	// explicit APPAUTH__APP_PAY__KEY wins.
	if v := get("APPAUTH__APP_PAY__BASE_URL"); v != "" {
		cfg.AppPay.BaseURL = v
	}
	if v := get("APPAUTH__APP_PAY__KEY"); v != "" {
		cfg.AppPay.Key = v
	}
	if v := get("APISIX_CONSUMER_KEY"); v != "" && cfg.AppPay.Key == "" {
		cfg.AppPay.Key = v
	}
	if b, ok := getBool("APPAUTH__SECURITY__ALLOW_PLAINTEXT_FALLBACK"); ok {
		cfg.Security.AllowPlaintextFallback = b
	}
	// ── APPAUTH__-prefixed overrides (highest priority) ──
	if v := get("APPAUTH__RDBMS__URL"); v != "" {
		cfg.RDBMS.URL = v
	}
	if v := get("APPAUTH__REDIS__URL"); v != "" {
		cfg.Redis.URL = v
	}
	atoi("APPAUTH__SERVER__PORT", &cfg.Server.Port)
	atoi("APPAUTH__WORKER_ID", &cfg.WorkerID)
	if v := get("APPAUTH__AUTH__TOKEN_TTL_DAYS"); v != "" {
		atoi("APPAUTH__AUTH__TOKEN_TTL_DAYS", &cfg.Auth.TokenTTLDays)
	}
	if v := get("APPAUTH__SECURITY__API_KEY_ENCRYPTION_KEY"); v != "" {
		cfg.Security.APIKeyEncryptionKey = v
	}
	if b, ok := getBool("APPAUTH__SECURITY__CAPTCHA__ENABLED"); ok {
		cfg.Security.Captcha.Enabled = b
	}
	if b, ok := getBool("APPAUTH__APP__DEBUG"); ok {
		cfg.App.Debug = b
	}
	atoi("APPAUTH__LOG__FILE__MAX_SIZE", &cfg.Log.File.MaxSize)
	if v := get("APPAUTH__LOG__LEVEL"); v != "" {
		cfg.Log.Level = v
	}
	if v := get("APPAUTH__LOG__FORMAT"); v != "" {
		cfg.Log.Format = v
	}
	if v := get("APPAUTH__LOG__OUTPUT"); v != "" {
		cfg.Log.Output = v
	}
	if v := get("APPAUTH__LOG__FILE__PATH"); v != "" {
		cfg.Log.File.Path = v
	}

	// ── inbound MCP OAuth 2.1 authorization server ──
	// (distinct from settings.mcp.oauth, which is the outbound user MCP client)
	if b, ok := getBool("APPAUTH__MCP_OAUTH__ENABLED"); ok {
		cfg.MCPOAuth.Enabled = b
	}
	if v := get("APPAUTH__MCP_OAUTH__ISSUER"); v != "" {
		cfg.MCPOAuth.Issuer = v
		// If the operator only overrides the issuer, keep the consent page on
		// the same origin instead of silently leaving it at https://localhost.
		if get("APPAUTH__MCP_OAUTH__AUTHORIZATION_PAGE_URL") == "" {
			cfg.MCPOAuth.AuthorizationPageURL = strings.TrimRight(v, "/") + "/oauth/authorize"
		}
	}
	if v := get("APPAUTH__MCP_OAUTH__API_BASE_URL"); v != "" {
		cfg.MCPOAuth.APIBaseURL = v
	}
	if v := get("APPAUTH__MCP_OAUTH__AUTHORIZATION_PAGE_URL"); v != "" {
		cfg.MCPOAuth.AuthorizationPageURL = v
	}
	if v := get("APPAUTH__MCP_OAUTH__RESOURCE"); v != "" {
		cfg.MCPOAuth.Resource = v
	}
	atoi("APPAUTH__MCP_OAUTH__ACCESS_TOKEN_TTL_SECONDS", &cfg.MCPOAuth.AccessTokenTTLSeconds)
	atoi("APPAUTH__MCP_OAUTH__REFRESH_TOKEN_TTL_SECONDS", &cfg.MCPOAuth.RefreshTokenTTLSeconds)
	atoi("APPAUTH__MCP_OAUTH__AUTHORIZATION_CODE_TTL_SECONDS", &cfg.MCPOAuth.AuthorizationCodeTTLSeconds)
	if b, ok := getBool("APPAUTH__MCP_OAUTH__DCR_ENABLED"); ok {
		cfg.MCPOAuth.DCREnabled = b
	}
	if v := get("APPAUTH__MCP_OAUTH__RESOURCE_SERVER_CLIENT_ID"); v != "" {
		cfg.MCPOAuth.ResourceServerClientID = v
	}
	if v := get("APPAUTH__MCP_OAUTH__RESOURCE_SERVER_CLIENT_SECRET"); v != "" {
		cfg.MCPOAuth.ResourceServerClientSecret = v
	} else if v := get("MCP_OAUTH_RESOURCE_SERVER_SECRET"); v != "" {
		// compose passes the shared secret under the APPAUTH__ name; a bare
		// .env run still picks up the same value through this fallback.
		cfg.MCPOAuth.ResourceServerClientSecret = v
	}
	if v := get("APPAUTH__MCP_OAUTH__CLIENTS_JSON"); v != "" {
		var clients []MCPOAuthPreRegisteredClient
		if err := json.Unmarshal([]byte(v), &clients); err != nil {
			return fmt.Errorf("APPAUTH__MCP_OAUTH__CLIENTS_JSON: invalid JSON: %w", err)
		}
		cfg.MCPOAuth.Clients = clients
	}
	return nil
}

// secretFromFile implements the _FILE convention for secrets: when <NAME>_FILE
// is set, the secret is read from that path (docker volume / k8s secret mount,
// or the local secrets/ dir) and overrides the direct env var. Unset = no-op.
func secretFromFile(envName string) (string, error) {
	path := strings.TrimSpace(os.Getenv(envName))
	if path == "" {
		return "", nil
	}
	b, err := os.ReadFile(path)
	if err != nil {
		return "", fmt.Errorf("%s=%s: %w", envName, path, err)
	}
	return strings.TrimSpace(string(b)), nil
}

// Validate fails loud on config that would silently break auth semantics.
func validateAuth(cfg *AuthConfig) error {
	if err := validateMCPOAuthProvider(&cfg.MCPOAuth); err != nil {
		return fmt.Errorf("mcp_oauth: %w", err)
	}
	if strings.TrimSpace(cfg.RDBMS.URL) == "" {
		return fmt.Errorf("rdbms.url is required (APPAUTH__RDBMS__URL)")
	}
	if cfg.WorkerID < 0 || cfg.WorkerID > 1023 {
		return fmt.Errorf("worker_id must be 0..1023, got %d", cfg.WorkerID)
	}
	if cfg.Auth.TokenTTLDays <= 0 {
		return fmt.Errorf("auth.token_ttl_days must be > 0")
	}
	if strings.TrimSpace(cfg.Security.APIKeyEncryptionKey) == "" &&
		!cfg.Security.AllowPlaintextFallback && !cfg.App.Debug {
		return fmt.Errorf("security.api_key_encryption_key is required " +
			"(or set app.debug=true / security.allow_plaintext_fallback=true for local dev)")
	}
	return nil
}

// validateMCPOAuthProvider validates the structural parts of the inbound OAuth
// configuration. Client-level validation (scopes/grants/redirect URIs/secrets)
// is done fail-fast when the OAuth provider is constructed in main.
func validateMCPOAuthProvider(c *MCPOAuthProviderConfig) error {
	if !c.Enabled {
		return nil
	}
	eff := c.Effective()
	for name, raw := range map[string]string{
		"issuer":                 eff.Issuer,
		"api_base_url":           eff.APIBaseURL,
		"authorization_page_url": eff.AuthorizationPageURL,
		"resource":               eff.Resource,
	} {
		u, err := url.Parse(raw)
		if err != nil || !u.IsAbs() || (u.Scheme != "https" && u.Scheme != "http") || u.Host == "" {
			return fmt.Errorf("%s must be an absolute http(s) URL (got %q)", name, raw)
		}
		if u.RawQuery != "" || u.Fragment != "" {
			return fmt.Errorf("%s must not contain a query or fragment (got %q)", name, raw)
		}
	}
	if iu, err := url.Parse(eff.Issuer); err == nil && strings.TrimRight(iu.Path, "/") != "" {
		return fmt.Errorf("issuer must be an origin without a path (got %q)", eff.Issuer)
	}
	if eff.APIBaseURL == "" || eff.Resource == "" {
		return fmt.Errorf("api_base_url and resource are required")
	}
	if eff.AccessTokenTTLSeconds <= 0 || eff.RefreshTokenTTLSeconds <= 0 || eff.AuthorizationCodeTTLSeconds <= 0 {
		return fmt.Errorf("token/code TTL seconds must be positive")
	}
	if eff.RefreshTokenTTLSeconds < eff.AccessTokenTTLSeconds {
		return fmt.Errorf("refresh_token_ttl_seconds must be >= access_token_ttl_seconds")
	}
	return nil
}
