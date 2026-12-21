package identity

import (
	"context"
	"time"
)

// Auth carries the full authorization context for an authenticated MCP request.
// It extends the legacy uid/mode context without breaking existing helpers:
// IntoAuth also populates the legacy keys read by FromContext/ModeFromContext.
type Auth struct {
	Mode         Mode
	UID          int64
	CallerType   string
	CallerName   string
	KeyID        string
	AllowedTools []string
	// Restricted is true when AllowedTools is an explicit allowlist (even if empty,
	// which denies every tool). Legacy static credentials leave it false.
	Restricted bool
	// ExpiresAt is the admin-issued key's expiry (nil for static credentials or
	// keys without expiry); surfaced by the credential introspection endpoint.
	ExpiresAt *time.Time
}

type authKey struct{}

// IntoAuth attaches full authorization metadata to ctx and mirrors the legacy
// uid/mode keys so existing handlers keep working.
func IntoAuth(ctx context.Context, auth Auth) context.Context {
	if auth.UID > 0 {
		ctx = context.WithValue(ctx, contextKey{}, auth.UID)
	}
	if auth.Mode != 0 {
		ctx = context.WithValue(ctx, modeKey{}, auth.Mode)
	}
	return context.WithValue(ctx, authKey{}, auth)
}

// AuthFromContext returns the full auth metadata when IntoAuth was used.
func AuthFromContext(ctx context.Context) (Auth, bool) {
	auth, ok := ctx.Value(authKey{}).(Auth)
	return auth, ok
}

// ToolAllowed reports whether the current authorization may call toolName.
// Requests without full auth metadata (legacy paths, stdio) are unrestricted;
// legacy bearer allowlists are still enforced separately by the tool wrapper.
func ToolAllowed(ctx context.Context, toolName string) bool {
	auth, ok := AuthFromContext(ctx)
	if !ok || !auth.Restricted {
		return true
	}
	for _, allowed := range auth.AllowedTools {
		if allowed == toolName {
			return true
		}
	}
	return false
}

// ToolAllowlist returns the explicit tool allowlist when the request is
// restricted, and ok=false when no tool restriction applies.
func ToolAllowlist(ctx context.Context) ([]string, bool) {
	auth, ok := AuthFromContext(ctx)
	if !ok || !auth.Restricted {
		return nil, false
	}
	return auth.AllowedTools, true
}
