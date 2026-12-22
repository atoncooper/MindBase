package tests

import (
	"sort"
	"testing"

	"app-user/internal/config"
	authrouter "app-user/internal/router/auth"
	settingsrouter "app-user/internal/router/settings"

	"github.com/gin-gonic/gin"
)

// TestRouteParity pins the merged route surface per listener. These are the
// exact routes the three pre-merge services served; a lost or renamed route
// would break the frontend even though the process changed.
func TestRouteParity(t *testing.T) {
	authEngine := authrouter.New(authrouter.Deps{Cfg: &config.AuthConfig{}})
	settingsEngine := settingsrouter.New(settingsrouter.Deps{Cfg: &config.SettingsConfig{}})

	cases := []struct {
		name   string
		target string
		engine *gin.Engine
		want   []string
	}{
		{"auth", "8006", authEngine, []string{
			"GET /health",
			"GET /metrics",
			"GET /debug/latency",
			"GET /internal/auth/verify",
			"GET /internal/auth/user/:uid",
			"GET /auth/features",
			"GET /auth/captcha",
			"GET /auth/google/options",
			"POST /auth/google/login",
			"POST /auth/login",
			"GET /auth/attest/challenge",
			"POST /auth/attest",
			"POST /auth/register/email/send-code",
			"POST /auth/register/email",
			"POST /auth/password/reset-request",
			"POST /auth/password/reset",
			"GET /auth/me",
			"DELETE /auth/token",
			"GET /auth/tokens",
			"DELETE /auth/tokens",
			"DELETE /auth/tokens/:session_id",
			"GET /auth/profile",
			"PATCH /auth/profile",
			"POST /auth/password/set",
			"PATCH /auth/password",
			"PUT /auth/email",
			"DELETE /auth/email",
			"POST /auth/email/send-code",
			"POST /auth/email/verify",
			"GET /auth/devices",
			"GET /auth/security",
			"POST /auth/google/bind",
			// Built-in OAuth 2.1 authorization server (inbound MCP auth).
			"GET /.well-known/oauth-authorization-server",
			"GET /.well-known/openid-configuration",
			"GET /oauth/authorize",
			"POST /oauth/authorize",
			"POST /oauth/introspect",
			"POST /oauth/register",
			"POST /oauth/revoke",
			"POST /oauth/token",
		}},
		{"settings", "8015", settingsEngine, []string{
			"GET /health",
			"GET /preferences",
			"PATCH /preferences",
			"POST /avatar/upload",
			"GET /avatar/file/*object_key",
			// Coding Plan moved here from the auth listener (settings domain).
			"GET /settings/coding-plans",
			"POST /settings/coding-plans",
			"PATCH /settings/coding-plans/:id",
			"DELETE /settings/coding-plans/:id",
			"GET /settings/coding-plans/:id/models",
			"PUT /settings/coding-plans/:id/default",
			"DELETE /settings/coding-plans/default",
			"POST /settings/coding-plans/:id/test",
			"GET /internal/settings/coding-plan/:uid",
			"GET /internal/settings/coding-plan/:uid/models",
			// Per-user MCP connections: CRUD here (settings domain), plus the
			// internal face app-ts reads and the discovery write-back.
			"GET /settings/mcp/servers",
			"POST /settings/mcp/servers",
			"PATCH /settings/mcp/servers/:id",
			"DELETE /settings/mcp/servers/:id",
			"GET /internal/settings/mcp/:uid",
			"PATCH /internal/settings/mcp/:uid/:id/discovery",
			"POST /internal/settings/mcp/:uid/:id/refresh",
			"POST /settings/mcp/servers/:id/oauth/start",
			"DELETE /settings/mcp/servers/:id/oauth",
			"GET /settings/mcp/oauth/callback",
			// Personal MCP API keys: signed-in users manage their own keys
			// (proxy to app-admin /internal/mcp-keys/user/{uid}).
			"GET /settings/mcp/api-keys",
			"POST /settings/mcp/api-keys",
			"PATCH /settings/mcp/api-keys/:keyId",
			"POST /settings/mcp/api-keys/:keyId/rotate",
			"POST /settings/mcp/api-keys/:keyId/revoke",
		}},
	}
	for _, tc := range cases {
		got := make([]string, 0, len(tc.engine.Routes()))
		for _, r := range tc.engine.Routes() {
			got = append(got, r.Method+" "+r.Path)
		}
		sort.Strings(got)
		want := append([]string(nil), tc.want...)
		sort.Strings(want)
		if len(got) != len(want) {
			t.Fatalf("%s (%s): got %d routes, want %d\ngot: %v", tc.name, tc.target, len(got), len(want), got)
		}
		for i := range want {
			if got[i] != want[i] {
				t.Fatalf("%s (%s): route mismatch at %d: got %q, want %q", tc.name, tc.target, i, got[i], want[i])
			}
		}
	}
}
