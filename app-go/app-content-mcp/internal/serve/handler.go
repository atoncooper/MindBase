package serve

import (
	"net/http"

	"app-content-mcp/internal/config"
	"app-content-mcp/internal/metrics"

	"github.com/mark3labs/mcp-go/server"
	"golang.org/x/time/rate"
)

// NewHandler builds the complete HTTP handler for the streamable-http
// transport:
//
//	/mcp      — hardening chain: global rate limit → auth → per-uid rate
//	            limit → separated in-flight caps (stream vs tool) → request
//	            body read deadline → body cap → mcp-go streamable HTTP server
//	/.well-known/oauth-protected-resource[/...] — public RFC 9728 metadata
//	            (no auth/Origin/rate limit; OAuth disabled → 404; non-GET → 405)
//	/health   — unauthenticated liveness probe (unchanged payload)
//	/metrics  — unauthenticated Prometheus text exposition (aggregate counters
//	            only: no keys, uids or content). Internal-only like /health;
//	            it is not routed through APISIX.
//
// RequestID, AccessLog and Metrics wrap the whole mux. cfg.Metrics (installed
// by main before bootstrap.NewServer so tool-call metrics and HTTP metrics
// share one registry) is exposed; when nil, a fresh registry serves /metrics
// for HTTP counters only.
//
// NewHandler keeps the legacy static-credential wiring (nil dynamic verifier).
// Production uses NewHandlerWithVerifier so admin-issued MCP keys are accepted
// alongside the legacy static keys during migration.
func NewHandler(cfg *config.Config, mcpServer *server.MCPServer) http.Handler {
	return NewHandlerWithVerifier(cfg, mcpServer, nil)
}

// NewHandlerWithVerifier is NewHandler with dynamic MCP key verification enabled.
// A nil verifier (or one that reports Enabled()==false) preserves the legacy
// static-credential-only behavior.
//
// An optional OAuthVerifier enables OAuth 2.1 access-token validation (opaque
// mbo_at_ Bearer tokens) alongside the API Key paths. The variadic form keeps
// existing three-argument callers source-compatible. OAuth is active only when
// cfg.OAuth.Enabled() and the verifier reports Enabled()==true; main passes
// oauthverify.NewHTTPVerifier. Tests may inject a fake. With OAuth active the
// public protected-resource metadata route is served and bearer-path 401s
// advertise it through WWW-Authenticate; with OAuth inactive everything stays
// as before.
func NewHandlerWithVerifier(cfg *config.Config, mcpServer *server.MCPServer, verifier KeyVerifier, oauth ...OAuthVerifier) http.Handler {
	sc := cfg.Server.Effective()
	reg := cfg.Metrics
	if reg == nil {
		reg = metrics.New()
	}
	var oauthVerifier OAuthVerifier
	if len(oauth) > 0 {
		oauthVerifier = oauth[0]
	}

	limiter := rate.NewLimiter(rate.Limit(sc.RateLimitRPS), sc.RateLimitBurst)
	mcpChain := Chain(
		// Global bucket protects the process before auth; the per-uid bucket
		// after auth keeps one tenant from starving the others.
		RateLimit(limiter),
		AuthWithOAuth(sc.AuthToken, sc.ServiceAPIKey, sc.AllowedOrigins, verifier, cfg.OAuth, oauthVerifier),
		RateLimitByUID(sc.RateLimitPerUIDRPS, sc.RateLimitPerUIDBurst, cfg.Upstream.UID),
		Concurrency(ConcurrencyOptions{
			MaxTool:         sc.MaxInflight,
			MaxToolPerUID:   sc.MaxInflightPerUID,
			MaxStream:       sc.MaxStreamInflight,
			MaxStreamPerUID: sc.MaxStreamInflightPerUID,
			DefaultUID:      cfg.Upstream.UID,
			Metrics:         reg,
		}),
		BodyReadDeadline(sc.ReadTimeout, reg),
		BodyCap(sc.MaxBodyBytes),
	)

	mux := http.NewServeMux()
	mux.Handle("/mcp", mcpChain(server.NewStreamableHTTPServer(mcpServer)))
	// Credential self-introspection for internal and third-party callers. It
	// shares the /mcp hardening chain (same auth/limits/timeouts) but is plain
	// JSON over HTTP, not an MCP protocol method.
	mux.Handle("/mcp/keys/verify", mcpChain(verifyKeyHandler(cfg)))
	// Public OAuth Protected Resource Metadata (RFC 9728). Not part of mcpChain:
	// it needs no credential and no Origin check; the outer RequestID/AccessLog/
	// Metrics chain still wraps it. Path-form discovery (any sub-path) returns
	// the same document.
	prm := protectedResourceMetadataHandler(cfg)
	mux.HandleFunc("/.well-known/oauth-protected-resource", prm)
	mux.HandleFunc("/.well-known/oauth-protected-resource/", prm)
	mux.HandleFunc("/health", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"status":"healthy","service":"app-content-mcp","domains":"board,note,quiz"}`))
	})
	mux.Handle("/metrics", reg.Handler())

	return Chain(RequestID(), AccessLog(), Metrics(reg))(mux)
}
