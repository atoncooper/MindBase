package config

import (
	"fmt"
	"net/url"
	"os"
	"strings"
	"time"
)

// OAuthConfig configures the app-content-mcp OAuth 2.1 Resource Server side:
// opaque access tokens (mbo_at_...) are validated through app-user's RFC 7662
// introspection endpoint. The API Key paths (static bearer/service keys and
// admin-issued dynamic MCP keys) are independent and keep working when OAuth
// is disabled.
//
// OAuth is enabled only when the issuer, resource URL, introspection URL,
// client id and client secret are all present. An empty
// CONTENTMCP__OAUTH__CLIENT_SECRET therefore disables OAuth validation while
// leaving every API Key flow untouched (fail-open for legacy deployments,
// fail-closed for OAuth tokens: they simply are not accepted).
const (
	DefaultOAuthIssuer              = "https://localhost"
	DefaultOAuthResourceURL         = "https://localhost/mindbase/api/v1/mcp"
	DefaultOAuthResourceMetadataURL = "https://localhost/.well-known/oauth-protected-resource"
	DefaultOAuthIntrospectionURL    = "https://app-user:8006/oauth/introspect"
	DefaultOAuthClientID            = "mcp-resource-server"
	DefaultOAuthCacheTTL            = 15 * time.Second
	DefaultOAuthNegativeCacheTTL    = 5 * time.Second
	DefaultOAuthTimeout             = 2 * time.Second
)

// OAuthConfig is the runtime configuration of the Resource Server. Field names
// mirror the CONTENTMCP__OAUTH__* environment variables documented in
// docs/architecture/mcp-oauth.md.
type OAuthConfig struct {
	// Issuer is the expected `iss` claim of an introspected access token and
	// the single entry of the PRM authorization_servers list.
	Issuer string
	// ResourceURL is the expected `aud` (token resource) and the PRM resource.
	ResourceURL string
	// ResourceMetadataURL is advertised in WWW-Authenticate resource_metadata
	// and is the public PRM URL (RFC 9728).
	ResourceMetadataURL string
	// IntrospectionURL is the app-user RFC 7662 endpoint (POSTed directly).
	IntrospectionURL string
	// ClientID / ClientSecret authenticate this Resource Server to the
	// introspection endpoint (HTTP Basic, RFC 6749 form encoding).
	ClientID     string
	ClientSecret string
	// CacheTTL bounds how long a positive introspection result is reused.
	CacheTTL time.Duration
	// NegativeCacheTTL bounds how long an invalid token is remembered.
	NegativeCacheTTL time.Duration
	// Timeout bounds one introspection request; a timeout is a dependency
	// failure (503), never a reason to accept the token.
	Timeout time.Duration
}

// Enabled reports whether OAuth access-token validation is configured. Every
// credential-bearing field must be present; a missing secret (the shipped
// default) disables OAuth and leaves the API Key paths untouched.
func (o OAuthConfig) Enabled() bool {
	return strings.TrimSpace(o.Issuer) != "" &&
		strings.TrimSpace(o.ResourceURL) != "" &&
		strings.TrimSpace(o.IntrospectionURL) != "" &&
		strings.TrimSpace(o.ClientID) != "" &&
		strings.TrimSpace(o.ClientSecret) != ""
}

// loadOAuthConfig reads CONTENTMCP__OAUTH__* with documented defaults. The
// secret has no default: empty means OAuth validation is disabled.
func loadOAuthConfig() OAuthConfig {
	return OAuthConfig{
		Issuer:              strings.TrimRight(envOr("CONTENTMCP__OAUTH__ISSUER", DefaultOAuthIssuer), "/"),
		ResourceURL:         envOr("CONTENTMCP__OAUTH__RESOURCE_URL", DefaultOAuthResourceURL),
		ResourceMetadataURL: envOr("CONTENTMCP__OAUTH__RESOURCE_METADATA_URL", DefaultOAuthResourceMetadataURL),
		IntrospectionURL:    envOr("CONTENTMCP__OAUTH__INTROSPECTION_URL", DefaultOAuthIntrospectionURL),
		ClientID:            envOr("CONTENTMCP__OAUTH__CLIENT_ID", DefaultOAuthClientID),
		ClientSecret:        strings.TrimSpace(os.Getenv("CONTENTMCP__OAUTH__CLIENT_SECRET")),
		CacheTTL:            envSecondsOr("CONTENTMCP__OAUTH__CACHE_TTL_SECONDS", DefaultOAuthCacheTTL),
		NegativeCacheTTL:    envSecondsOr("CONTENTMCP__OAUTH__NEGATIVE_CACHE_TTL_SECONDS", DefaultOAuthNegativeCacheTTL),
		Timeout:             envMillisOr("CONTENTMCP__OAUTH__TIMEOUT_MS", DefaultOAuthTimeout),
	}
}

// Validate rejects malformed OAuth URLs. Validation runs even when OAuth is
// disabled so a present-but-wrong value fails at startup instead of on the
// first token (matching the config package's fail-hard rule).
func (o OAuthConfig) Validate() error {
	checks := []struct {
		name  string
		value string
	}{
		{"CONTENTMCP__OAUTH__ISSUER", o.Issuer},
		{"CONTENTMCP__OAUTH__RESOURCE_URL", o.ResourceURL},
		{"CONTENTMCP__OAUTH__RESOURCE_METADATA_URL", o.ResourceMetadataURL},
		{"CONTENTMCP__OAUTH__INTROSPECTION_URL", o.IntrospectionURL},
	}
	for _, c := range checks {
		if err := validateHTTPURL(c.value); err != nil {
			return fmt.Errorf("invalid %s %q: %w", c.name, c.value, err)
		}
	}
	return nil
}

// validateHTTPURL requires an absolute http(s) URL with a host. OAuth
// discovery and introspection endpoints are always HTTP(S) URLs.
func validateHTTPURL(raw string) error {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil {
		return err
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return fmt.Errorf("scheme must be http or https")
	}
	if u.Host == "" {
		return fmt.Errorf("host is required")
	}
	return nil
}

// missingEnvNames lists the OAuth settings that prevent Enabled() from being
// true. It returns env variable names only, never values.
func (o OAuthConfig) missingEnvNames() []string {
	var missing []string
	if strings.TrimSpace(o.Issuer) == "" {
		missing = append(missing, "CONTENTMCP__OAUTH__ISSUER")
	}
	if strings.TrimSpace(o.ResourceURL) == "" {
		missing = append(missing, "CONTENTMCP__OAUTH__RESOURCE_URL")
	}
	if strings.TrimSpace(o.IntrospectionURL) == "" {
		missing = append(missing, "CONTENTMCP__OAUTH__INTROSPECTION_URL")
	}
	if strings.TrimSpace(o.ClientID) == "" {
		missing = append(missing, "CONTENTMCP__OAUTH__CLIENT_ID")
	}
	if strings.TrimSpace(o.ClientSecret) == "" {
		missing = append(missing, "CONTENTMCP__OAUTH__CLIENT_SECRET")
	}
	return missing
}
