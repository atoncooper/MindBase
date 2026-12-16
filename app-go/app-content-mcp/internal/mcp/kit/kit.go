// Package kit holds the MCP-primitive-agnostic helpers shared by the tools,
// resources and prompts packages: result constructors, the per-call wrapper
// (request-id reuse + panic recovery + one structured log line) and the
// not-configured guard.
package kit

import (
	"context"
	"fmt"
	"log/slog"
	"runtime/debug"
	"time"

	"app-content-mcp/internal/config"
	"app-content-mcp/internal/identity"
	"app-content-mcp/internal/logger"

	"github.com/google/uuid"
	"github.com/mark3labs/mcp-go/mcp"
	"github.com/mark3labs/mcp-go/server"
)

// Text returns a successful tool result.
func Text(msg string) *mcp.CallToolResult { return mcp.NewToolResultText(msg) }

// Error returns a tool-level error result the model can read and react to.
func Error(msg string) *mcp.CallToolResult { return mcp.NewToolResultError(msg) }

// FirstText returns the first text content block of a tool result ("" when absent).
func FirstText(res *mcp.CallToolResult) string {
	if res == nil {
		return ""
	}
	for _, c := range res.Content {
		if tc, ok := c.(mcp.TextContent); ok {
			return tc.Text
		}
	}
	return ""
}

// TruncateRunes truncates s to n runes (UTF-8 safe).
func TruncateRunes(s string, n int) string {
	runes := []rune(s)
	if len(runes) <= n {
		return s
	}
	return string(runes[:n]) + "…"
}

// Wrap decorates one tool handler with the cross-cutting concerns shared by
// every content-domain tool:
//
//   - request id: reused from ctx when present (HTTP middleware); generated
//     per call otherwise (stdio). The id flows into every log line here AND
//     into the upstream X-Request-Id, so one agent action is one trace.
//   - panic recovery: logged with stack, converted to a tool error result.
//   - one structured log line per call: safeArgs supplies the domain-specific
//     loggable arguments (ids/flags/sizes only — never user content).
func Wrap(toolName string, safeArgs func(mcp.CallToolRequest) []slog.Attr, cfg *config.Config, h server.ToolHandlerFunc) server.ToolHandlerFunc {
	return func(ctx context.Context, req mcp.CallToolRequest) (res *mcp.CallToolResult, err error) {
		start := time.Now()
		if logger.FromContext(ctx) == logger.DefaultRequestID {
			ctx = logger.IntoContext(ctx, uuid.NewString())
		}

		// Least privilege: admin-issued MCP keys carry an explicit tool allowlist
		// (dynamic allowlist wins), and legacy bearer tokens can still be pinned
		// to a subset via CONTENTMCP__SERVER__BEARER_ALLOWED_TOOLS. Legacy
		// service-mode callers keep the full 12-tool surface.
		if _, restricted := identity.ToolAllowlist(ctx); restricted {
			if !identity.ToolAllowed(ctx, toolName) {
				slog.WarnContext(ctx, "[CONTENTMCP] credential denied tool",
					append([]any{"module", "tool", "tool", toolName,
						"auth_mode", authMode(ctx), "uid", formatUID(actingUID(ctx, cfg))},
						authLogArgs(ctx)...)...)
				recordToolCall(cfg, toolName, time.Since(start), "denied")
				return Error(fmt.Sprintf("当前凭据无权调用工具 %s", toolName)), nil
			}
		} else if identity.ModeFromContext(ctx) == identity.ModeBearer && !cfg.BearerToolAllowed(toolName) {
			slog.WarnContext(ctx, "[CONTENTMCP] bearer token denied tool",
				"module", "tool", "tool", toolName,
				"auth_mode", "bearer", "uid", formatUID(actingUID(ctx, cfg)))
			recordToolCall(cfg, toolName, time.Since(start), "denied")
			return Error(fmt.Sprintf("当前 Bearer token 无权调用工具 %s", toolName)), nil
		}

		defer func() {
			if rec := recover(); rec != nil {
				elapsed := time.Since(start)
				panicArgs := append([]any{
					"module", "tool", "tool", toolName,
					"auth_mode", authMode(ctx), "uid", formatUID(actingUID(ctx, cfg)),
				}, authLogArgs(ctx)...)
				panicArgs = append(panicArgs, "panic", rec, "stack", string(debug.Stack()))
				slog.ErrorContext(ctx, "[CONTENTMCP] tool panicked", panicArgs...)
				recordToolCall(cfg, toolName, elapsed, "failed")
				res, err = nil, fmt.Errorf("internal panic in tool %s", toolName)
			}
		}()

		res, err = h(ctx, req)
		elapsed := time.Since(start)
		attrs := append(safeArgs(req),
			slog.String("module", "tool"),
			slog.String("tool", toolName),
			slog.String("auth_mode", authMode(ctx)),
			slog.String("uid", formatUID(actingUID(ctx, cfg))),
			slog.Duration("elapsed", elapsed))
		attrs = append(attrs, authAttrs(ctx)...)

		switch {
		case err != nil:
			attrs = append(attrs, slog.String("err", err.Error()))
			slog.LogAttrs(ctx, slog.LevelError, "[CONTENTMCP] tool handler failed", attrs...)
			recordToolCall(cfg, toolName, elapsed, "failed")
		case res != nil && res.IsError:
			attrs = append(attrs, slog.String("err", TruncateRunes(FirstText(res), 300)))
			slog.LogAttrs(ctx, slog.LevelWarn, "[CONTENTMCP] tool call failed", attrs...)
			recordToolCall(cfg, toolName, elapsed, "tool_error")
		default:
			slog.LogAttrs(ctx, slog.LevelInfo, "[CONTENTMCP] tool call", attrs...)
			recordToolCall(cfg, toolName, elapsed, "ok")
		}
		return res, err
	}
}

// recordToolCall feeds the per-tool counters exposed on /metrics. Outcomes:
// ok | tool_error (isError result) | failed (handler error/panic) | denied
// (bearer allowlist). Metrics are aggregate only: no uid, args or content.
func recordToolCall(cfg *config.Config, toolName string, elapsed time.Duration, outcome string) {
	if cfg == nil || cfg.Metrics == nil {
		return
	}
	cfg.Metrics.RecordToolCall(toolName, elapsed, outcome)
}

// actingUID resolves the uid for audit logs: service mode carries it in ctx,
// bearer mode falls back to the configured fixed uid.
func actingUID(ctx context.Context, cfg *config.Config) int64 {
	if uid, ok := identity.FromContext(ctx); ok {
		return uid
	}
	return cfg.Upstream.UID
}

// authAttrs returns caller/key_id metadata for logs when the request was
// authenticated by a dynamic admin-issued key. Key ids are public identifiers;
// raw keys and digests never enter logs.
func authAttrs(ctx context.Context) []slog.Attr {
	auth, ok := identity.AuthFromContext(ctx)
	if !ok {
		return nil
	}
	attrs := make([]slog.Attr, 0, 2)
	if auth.CallerName != "" {
		attrs = append(attrs, slog.String("caller", auth.CallerName))
	}
	if auth.KeyID != "" {
		attrs = append(attrs, slog.String("key_id", auth.KeyID))
	}
	return attrs
}

func authLogArgs(ctx context.Context) []any {
	auth, ok := identity.AuthFromContext(ctx)
	if !ok {
		return nil
	}
	args := make([]any, 0, 4)
	if auth.CallerName != "" {
		args = append(args, "caller", auth.CallerName)
	}
	if auth.KeyID != "" {
		args = append(args, "key_id", auth.KeyID)
	}
	return args
}

func formatUID(uid int64) string {
	if uid <= 0 {
		return "-"
	}
	return fmt.Sprintf("%d", uid)
}

func authMode(ctx context.Context) string {
	switch identity.ModeFromContext(ctx) {
	case identity.ModeService:
		return "service"
	case identity.ModeBearer:
		return "bearer"
	default:
		return "stdio"
	}
}

// NotConfigured reports the tolerated-but-fatal credential/identity gap shared
// by every tool and resource handler. Service mode (per-request X-Uid) and
// bearer mode (configured fixed uid) both satisfy the identity requirement.
func NotConfigured(ctx context.Context, cfg *config.Config) string {
	if !cfg.APIKeySet() {
		return config.ErrNotConfigured.Error()
	}
	if _, ok := identity.FromContext(ctx); ok {
		return ""
	}
	if cfg.UIDSet() {
		return ""
	}
	return config.ErrNotConfigured.Error()
}
