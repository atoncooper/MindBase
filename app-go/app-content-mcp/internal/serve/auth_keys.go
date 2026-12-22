package serve

import (
	"context"
	"crypto/subtle"
	"log/slog"
	"net/http"
	"strconv"
	"strings"

	"app-content-mcp/internal/config"
	"app-content-mcp/internal/identity"
	"app-content-mcp/internal/keyauth"
	"app-content-mcp/internal/oauthverify"
)

// KeyVerifier validates admin-managed MCP API keys. keyauth.HTTPVerifier is
// the production implementation; tests can inject a fake.
type KeyVerifier interface {
	Enabled() bool
	Verify(ctx context.Context, rawKey string) (keyauth.KeyInfo, error)
}

// OAuthVerifier validates OAuth 2.1 access tokens through RFC 7662
// introspection. oauthverify.HTTPVerifier is the production implementation;
// tests can inject a fake.
type OAuthVerifier interface {
	Enabled() bool
	Verify(ctx context.Context, rawToken string) (oauthverify.TokenInfo, error)
}

// AuthWithKeys is Auth extended with admin-managed dynamic keys. Legacy static
// credentials (service apikey and bearer token) keep working during migration:
//   - static service key: service mode with the full tool surface;
//   - static bearer token: bearer mode with CONTENTMCP__SERVER__BEARER_ALLOWED_TOOLS;
//   - dynamic service key (apikey header): service mode, X-Uid required, tools
//     restricted to the key allowlist;
//   - dynamic external key (Authorization: Bearer): bearer mode bound to the
//     key boundUid (X-Uid is ignored), tools restricted to the key allowlist;
//   - dynamic third_party key: either header may present it; X-Uid is required
//     and selects the acting uid, and tools are restricted to the key allowlist.
//
// A verifier dependency failure answers 503 (fail closed) for dynamic keys;
// invalid/unknown keys answer 401. The raw key is never logged.
//
// OAuth access tokens are not accepted here: use AuthWithOAuth (which
// NewHandlerWithVerifier wires) when OAuth introspection is configured.
func AuthWithKeys(token, serviceKey string, allowedOrigins []string, verifier KeyVerifier) func(http.Handler) http.Handler {
	return AuthWithOAuth(token, serviceKey, allowedOrigins, verifier, config.OAuthConfig{}, nil)
}

// AuthWithOAuth is AuthWithKeys plus the OAuth 2.1 Resource Server bearer path.
//
// Bearer credential resolution order:
//  1. the legacy static bearer token (constant-time compare);
//  2. when OAuth is enabled and the token starts with oauthverify.TokenPrefix
//     ("mbo_at_"), RFC 7662 introspection: invalid -> 401, dependency failure ->
//     503 fail closed. The acting uid is the token uid when present (X-Uid is
//     ignored); otherwise a positive X-Uid header is mandatory (client_credentials
//     without bound_uid). The scope allowlist always restricts the tool surface.
//  3. otherwise the existing dynamic API key verifier (unchanged).
//
// When OAuth is enabled, bearer-path 401 responses carry
// WWW-Authenticate: Bearer resource_metadata="<RESOURCE_METADATA_URL>" so MCP
// clients can discover the protected-resource metadata; invalid tokens add
// error="invalid_token". When OAuth is disabled every legacy API Key behavior
// (including the legacy WWW-Authenticate realm header) is preserved verbatim.
func AuthWithOAuth(token, serviceKey string, allowedOrigins []string, verifier KeyVerifier, oauthCfg config.OAuthConfig, oauthVerifier OAuthVerifier) func(http.Handler) http.Handler {
	allowed := make(map[string]bool, len(allowedOrigins))
	for _, o := range allowedOrigins {
		allowed[strings.TrimSpace(o)] = true
	}
	// Reserved dynamic credentials must always go through verification,
	// even if an operator copied one into a legacy static credential setting.
	if strings.HasPrefix(serviceKey, "mcm_") {
		serviceKey = ""
	}
	if strings.HasPrefix(token, "mcm_") {
		token = ""
	}
	bearer := "Bearer " + token
	verifyEnabled := verifier != nil && verifier.Enabled()
	oauthEnabled := oauthCfg.Enabled() && oauthVerifier != nil && oauthVerifier.Enabled()
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if origin := strings.TrimSpace(r.Header.Get("Origin")); origin != "" && !allowed[origin] {
				writeDetail(w, http.StatusForbidden, "origin not allowed")
				return
			}

			// APISIX overwrites this marker for both public MCP endpoints.
			public := r.Header.Get("X-MCP-Public") == "1"
			// Service mode takes precedence when the caller presents the
			// apikey header — a wrong key must not fall through to bearer.
			if presented := strings.TrimSpace(r.Header.Get("apikey")); presented != "" {
				if public {
					writeDetail(w, http.StatusUnauthorized, "service keys require internal access")
					return
				}
				if serviceKey != "" && subtle.ConstantTimeCompare([]byte(presented), []byte(serviceKey)) == 1 {
					uid, ok := parseServiceUID(r)
					if !ok {
						writeDetail(w, http.StatusUnauthorized, "service mode requires a valid X-Uid header")
						return
					}
					ctx := identity.IntoAuth(r.Context(), identity.Auth{
						Mode:       identity.ModeService,
						UID:        uid,
						CallerType: "static-service",
					})
					next.ServeHTTP(w, r.WithContext(ctx))
					return
				}
				if verifyEnabled {
					info, err := verifier.Verify(r.Context(), presented)
					if err != nil {
						slog.WarnContext(r.Context(), "[CONTENTMCP] service key verification failed",
							"module", "auth", "err", err.Error(), "request_id", requestID(r))
						writeDetail(w, http.StatusServiceUnavailable, "mcp credential verification unavailable")
						return
					}
					if !info.Valid || (info.CallerType != keyauth.CallerService && info.CallerType != keyauth.CallerThirdParty) {
						writeDetail(w, http.StatusUnauthorized, "invalid service apikey")
						return
					}
					uid, ok := parseServiceUID(r)
					if !ok {
						writeDetail(w, http.StatusUnauthorized, "service mode requires a valid X-Uid header")
						return
					}
					ctx := identity.IntoAuth(r.Context(), identity.Auth{
						Mode:         identity.ModeService,
						UID:          uid,
						CallerType:   string(info.CallerType),
						CallerName:   info.CallerName,
						KeyID:        info.KeyID,
						AllowedTools: info.AllowedTools,
						Restricted:   true,
						ExpiresAt:    info.ExpiresAt,
					})
					next.ServeHTTP(w, r.WithContext(ctx))
					return
				}
				writeDetail(w, http.StatusUnauthorized, "invalid service apikey")
				return
			}

			provided := strings.TrimSpace(r.Header.Get("Authorization"))
			if provided == "" {
				if oauthCfg.Enabled() {
					setOAuthChallenge(w, oauthCfg, false)
				} else {
					w.Header().Set("WWW-Authenticate", `Bearer realm="app-content-mcp"`)
				}
				writeDetail(w, http.StatusUnauthorized, "missing bearer token")
				return
			}
			if token != "" && subtle.ConstantTimeCompare([]byte(provided), []byte(bearer)) == 1 {
				ctx := identity.IntoAuth(r.Context(), identity.Auth{
					Mode:       identity.ModeBearer,
					CallerType: "static-bearer",
				})
				next.ServeHTTP(w, r.WithContext(ctx))
				return
			}

			raw, ok := bearerToken(provided)
			if !ok {
				if oauthCfg.Enabled() {
					setOAuthChallenge(w, oauthCfg, true)
				}
				writeDetail(w, http.StatusUnauthorized, "invalid bearer token")
				return
			}

			// OAuth 2.1 access tokens: only the opaque mbo_at_ prefix is routed to
			// introspection; every other Bearer value keeps using the dynamic key
			// verifier below.
			if oauthEnabled && strings.HasPrefix(raw, oauthverify.TokenPrefix) {
				info, err := oauthVerifier.Verify(r.Context(), raw)
				if err != nil {
					slog.WarnContext(r.Context(), "[CONTENTMCP] oauth token introspection failed",
						"module", "auth", "err", err.Error(), "request_id", requestID(r))
					writeDetail(w, http.StatusServiceUnavailable, "mcp credential verification unavailable")
					return
				}
				if !info.Valid {
					slog.WarnContext(r.Context(), "[CONTENTMCP] oauth access token rejected",
						"module", "auth", "reason", info.Reason, "request_id", requestID(r))
					setOAuthChallenge(w, oauthCfg, true)
					writeDetail(w, http.StatusUnauthorized, "invalid bearer token")
					return
				}
				// Authorization-code tokens (and bound client_credentials tokens)
				// carry the acting uid: it wins and any caller-supplied X-Uid is
				// ignored. Tokens without a uid (unbound client_credentials) must
				// name the acting user through a positive X-Uid on every request.
				uid := info.UID
				if uid <= 0 {
					parsed, ok := parseServiceUID(r)
					if !ok {
						setOAuthChallenge(w, oauthCfg, false)
						writeDetail(w, http.StatusUnauthorized, "oauth access token requires a valid X-Uid header")
						return
					}
					uid = parsed
				}
				callerName := info.ClientName
				if callerName == "" {
					callerName = info.ClientID
				}
				allowedTools := info.AllowedTools
				if allowedTools == nil {
					allowedTools = []string{}
				}
				expiresAt := info.ExpiresAt
				ctx := identity.IntoAuth(r.Context(), identity.Auth{
					Mode:         identity.ModeBearer,
					UID:          uid,
					CallerType:   "oauth",
					CallerName:   callerName,
					KeyID:        info.JTI,
					AllowedTools: allowedTools,
					Restricted:   true,
					ExpiresAt:    &expiresAt,
				})
				slog.InfoContext(ctx, "[CONTENTMCP] oauth bearer authenticated",
					"module", "auth", "caller", callerName, "key_id", info.JTI, "uid", uid)
				next.ServeHTTP(w, r.WithContext(ctx))
				return
			}

			if !verifyEnabled {
				if oauthCfg.Enabled() {
					setOAuthChallenge(w, oauthCfg, true)
				}
				writeDetail(w, http.StatusUnauthorized, "invalid bearer token")
				return
			}
			info, err := verifier.Verify(r.Context(), raw)
			if err != nil {
				slog.WarnContext(r.Context(), "[CONTENTMCP] bearer key verification failed",
					"module", "auth", "err", err.Error(), "request_id", requestID(r))
				writeDetail(w, http.StatusServiceUnavailable, "mcp credential verification unavailable")
				return
			}
			if !info.Valid {
				if oauthCfg.Enabled() {
					setOAuthChallenge(w, oauthCfg, true)
				}
				writeDetail(w, http.StatusUnauthorized, "invalid bearer token")
				return
			}
			var bearerUID int64
			switch info.CallerType {
			case keyauth.CallerExternal:
				// Legacy external key: the bound uid is the acting uid; a caller
				// supplied X-Uid is ignored (same as before).
				if info.BoundUID == nil || *info.BoundUID <= 0 {
					if oauthCfg.Enabled() {
						setOAuthChallenge(w, oauthCfg, true)
					}
					writeDetail(w, http.StatusUnauthorized, "invalid bearer token")
					return
				}
				bearerUID = *info.BoundUID
			case keyauth.CallerThirdParty:
				if public {
					writeDetail(w, http.StatusUnauthorized, "invalid bearer token")
					return
				}
				// Third-party service key: act for the uid named in X-Uid. A valid
				// X-Uid is mandatory on every request, just like service mode.
				uid, ok := parseServiceUID(r)
				if !ok {
					if oauthCfg.Enabled() {
						setOAuthChallenge(w, oauthCfg, false)
					}
					writeDetail(w, http.StatusUnauthorized, "third-party service key requires a valid X-Uid header")
					return
				}
				bearerUID = uid
			default:
				if oauthCfg.Enabled() {
					setOAuthChallenge(w, oauthCfg, true)
				}
				writeDetail(w, http.StatusUnauthorized, "invalid bearer token")
				return
			}
			ctx := identity.IntoAuth(r.Context(), identity.Auth{
				Mode:         identity.ModeBearer,
				UID:          bearerUID,
				CallerType:   string(info.CallerType),
				CallerName:   info.CallerName,
				KeyID:        info.KeyID,
				AllowedTools: info.AllowedTools,
				Restricted:   true,
				ExpiresAt:    info.ExpiresAt,
			})
			next.ServeHTTP(w, r.WithContext(ctx))
		})
	}
}

// parseServiceUID parses the trusted internal caller supplied X-Uid header.
func parseServiceUID(r *http.Request) (int64, bool) {
	uid, err := strconv.ParseInt(strings.TrimSpace(r.Header.Get("X-Uid")), 10, 64)
	if err != nil || uid <= 0 {
		return 0, false
	}
	return uid, true
}

// bearerToken extracts the credential from an Authorization header. Only the
// standard "Bearer <token>" form is accepted; the header value is never logged.
func bearerToken(header string) (string, bool) {
	const prefix = "Bearer "
	if len(header) <= len(prefix) || !strings.EqualFold(header[:len(prefix)], prefix) {
		return "", false
	}
	token := strings.TrimSpace(header[len(prefix):])
	if token == "" {
		return "", false
	}
	return token, true
}

// requestID returns the request id already attached by RequestID middleware, if any.
func requestID(r *http.Request) string {
	return r.Header.Get("X-Request-Id")
}
