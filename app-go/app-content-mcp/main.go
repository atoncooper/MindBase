// app-content-mcp: the consolidated MCP server for the content domain
// (board + note + quiz) over ONE streamable-http endpoint. Upstream calls go
// through the APISIX key-auth internal routes /internal/{board,note,quiz}/*
// with the configured apikey + acting X-Uid.
//
// Transports: stdio (default, for local MCP hosts) and streamable-http
// (container deployment; the MCP endpoint is /mcp, plus a plain /health).
// This server replaces the former app-board-mcp / app-note-mcp / app-quiz-mcp
// trio: tool names, parameters and result wording are unchanged, so agent
// prompt contracts and the MCP wire contract are preserved.
package main

import (
	"context"
	"crypto/tls"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"app-content-mcp/internal/bootstrap"
	"app-content-mcp/internal/certs"
	"app-content-mcp/internal/config"
	"app-content-mcp/internal/keyauth"
	"app-content-mcp/internal/logger"
	"app-content-mcp/internal/metrics"
	"app-content-mcp/internal/oauthverify"
	"app-content-mcp/internal/serve"

	"github.com/mark3labs/mcp-go/server"
)

func main() {
	if err := run(); err != nil {
		fmt.Fprintf(os.Stderr, "fatal: %v\n", err)
		os.Exit(1)
	}
}

func run() error {
	// Flags override env so the container entrypoint can pin the transport
	// without a dedicated env key.
	var (
		transport = flag.String("transport", "", "MCP transport: stdio | http (overrides CONTENTMCP__SERVER__TRANSPORT)")
		httpAddr  = flag.String("http-addr", "", "listen address for the http transport (overrides CONTENTMCP__SERVER__HTTP_ADDR)")
	)
	flag.Parse()

	cfg, err := config.Load()
	if err != nil {
		return err
	}
	if *transport != "" {
		cfg.Server.Transport = *transport
	}
	if *httpAddr != "" {
		cfg.Server.HTTPAddr = *httpAddr
	}

	// Logging first: everything after this logs through slog.Default().
	// stdout is the MCP JSON-RPC channel in stdio mode — refuse stdout sinks
	// there even if misconfigured.
	if cfg.Server.Transport == config.TransportStdio && logger.GuardStdioOutput(cfg.Log.Output) {
		fmt.Fprintf(os.Stderr, "warning: CONTENTMCP__LOG__OUTPUT=%s is unsafe for the stdio transport (stdout is the protocol channel); forcing stderr\n", cfg.Log.Output)
		cfg.Log.Output = "stderr"
	}
	slog.SetDefault(logger.New(cfg.Log.ToOptions()))
	cfg.WarnMissing(slog.Default())
	slog.Info("[CONTENTMCP] starting",
		"transport", cfg.Server.Transport, "upstream", cfg.Upstream.BaseURL,
		"domains", "board,note,quiz")

	// One process-local registry backs both /metrics HTTP counters and the
	// per-tool call counters recorded by kit.Wrap (via cfg.Metrics).
	cfg.Metrics = metrics.New()
	mcpServer := bootstrap.NewServer(cfg)

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	switch cfg.Server.Transport {
	case config.TransportStdio:
		return server.NewStdioServer(mcpServer).Listen(ctx, os.Stdin, os.Stdout)

	case config.TransportHTTP:
		return serveHTTP(ctx, cfg, mcpServer)

	default:
		return fmt.Errorf("unknown transport %q (must be stdio or http)", cfg.Server.Transport)
	}
}

// serveHTTP builds the streamable-http handler through serve.NewHandler and
// serves it until ctx is canceled.
//
// Transport deadlines:
//   - ReadHeaderTimeout bounds slow request headers (default 10s).
//   - ReadTimeout bounds reading the whole request including the body
//     (default 30s); serve.BodyReadDeadline enforces the same body budget
//     explicitly in the handler chain. Once the body hits EOF net/http clears
//     the read deadline for its background read, so long-lived SSE responses
//     are not aborted by ReadTimeout.
//   - IdleTimeout bounds idle keep-alive connections (default 120s).
//   - WriteTimeout stays 0 on purpose: GET /mcp is a long-lived SSE stream, so
//     any server-wide write deadline would cut active streams. Shutdown is
//     bounded separately by http.Server.Shutdown below.
func serveHTTP(ctx context.Context, cfg *config.Config, mcpServer *server.MCPServer) error {
	verifier := keyauth.NewHTTPVerifier(keyauth.Config{
		BaseURL:          cfg.KeyService.URL,
		InternalKey:      cfg.KeyService.APIKey,
		Timeout:          cfg.KeyService.Timeout,
		CacheTTL:         cfg.KeyService.CacheTTL,
		NegativeCacheTTL: cfg.KeyService.NegativeCacheTTL,
	})
	// OAuth 2.1 Resource Server: opaque mbo_at_ access tokens are validated
	// through app-user RFC 7662 introspection. Disabled when the OAuth config
	// is incomplete (empty client secret); API Key verification is unaffected.
	oauthVerifier := oauthverify.NewHTTPVerifier(oauthverify.Config{
		Issuer:           cfg.OAuth.Issuer,
		ResourceURL:      cfg.OAuth.ResourceURL,
		IntrospectionURL: cfg.OAuth.IntrospectionURL,
		ClientID:         cfg.OAuth.ClientID,
		ClientSecret:     cfg.OAuth.ClientSecret,
		CacheTTL:         cfg.OAuth.CacheTTL,
		NegativeCacheTTL: cfg.OAuth.NegativeCacheTTL,
		Timeout:          cfg.OAuth.Timeout,
	})
	srv := &http.Server{
		Addr:              cfg.Server.HTTPAddr,
		Handler:           serve.NewHandlerWithVerifier(cfg, mcpServer, verifier, oauthVerifier),
		ReadHeaderTimeout: cfg.Server.ReadHeaderTimeout,
		ReadTimeout:       cfg.Server.ReadTimeout,
		IdleTimeout:       cfg.Server.IdleTimeout,
	}

	// TLS: resolved before binding so a broken certificate fails fast at
	// startup rather than on the first handshake. Auto mode generates a dev
	// CA + leaf into CertDir and keeps them rotated; stdio never reaches here.
	if cfg.TLSEnabled() {
		rot, err := certs.NewRotator(cfg.Server.TLS.CertFile, cfg.Server.TLS.KeyFile, cfg.Server.TLS.CertDir)
		if err != nil {
			return fmt.Errorf("resolve tls certificate: %w", err)
		}
		rot.Summary()
		rotStart := make(chan struct{})
		rot.Start(rotStart)
		defer close(rotStart)
		srv.TLSConfig = &tls.Config{
			MinVersion:     tls.VersionTLS12,
			GetCertificate: rot.GetCertificate,
		}
		return runHTTPServer(ctx, cfg, srv, true)
	}

	return runHTTPServer(ctx, cfg, srv, false)
}

// runHTTPServer blocks serving srv until ctx is canceled, then shuts down
// gracefully. withTLS selects ListenAndServeTLS (cert via srv.TLSConfig).
func runHTTPServer(ctx context.Context, cfg *config.Config, srv *http.Server, withTLS bool) error {
	errCh := make(chan error, 1)
	go func() {
		// http.ErrServerClosed signals the intended shutdown path, not a failure.
		var err error
		if withTLS {
			slog.Info("[CONTENTMCP] serving MCP over streamable-https",
				"addr", cfg.Server.HTTPAddr, "endpoint", "/mcp", "upstream", cfg.Upstream.BaseURL,
				"domains", "board,note,quiz", "rate_limit_rps", cfg.Server.RateLimitRPS,
				"max_inflight", cfg.Server.MaxInflight,
				"max_inflight_per_uid", cfg.Server.MaxInflightPerUID,
				"max_stream_inflight", cfg.Server.MaxStreamInflight,
				"max_stream_inflight_per_uid", cfg.Server.MaxStreamInflightPerUID,
				"read_header_timeout", cfg.Server.ReadHeaderTimeout.String(),
				"read_timeout", cfg.Server.ReadTimeout.String())
			err = srv.ListenAndServeTLS("", "")
		} else {
			slog.Info("[CONTENTMCP] serving MCP over streamable-http",
				"addr", cfg.Server.HTTPAddr, "endpoint", "/mcp", "upstream", cfg.Upstream.BaseURL,
				"domains", "board,note,quiz", "rate_limit_rps", cfg.Server.RateLimitRPS,
				"max_inflight", cfg.Server.MaxInflight,
				"max_inflight_per_uid", cfg.Server.MaxInflightPerUID,
				"max_stream_inflight", cfg.Server.MaxStreamInflight,
				"max_stream_inflight_per_uid", cfg.Server.MaxStreamInflightPerUID,
				"read_header_timeout", cfg.Server.ReadHeaderTimeout.String(),
				"read_timeout", cfg.Server.ReadTimeout.String(),
				"tls", "disabled (loopback posture)")
			err = srv.ListenAndServe()
		}
		if err != nil && !errors.Is(err, http.ErrServerClosed) {
			errCh <- err
		}
	}()

	select {
	case err := <-errCh:
		return err
	case <-ctx.Done():
	}

	shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := srv.Shutdown(shutdownCtx); err != nil {
		return fmt.Errorf("graceful shutdown: %w", err)
	}
	slog.Info("[CONTENTMCP] stopped")
	return nil
}
