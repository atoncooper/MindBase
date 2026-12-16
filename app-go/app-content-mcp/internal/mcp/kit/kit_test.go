package kit

import (
	"context"
	"log/slog"
	"strings"
	"testing"

	"app-content-mcp/internal/config"
	"app-content-mcp/internal/identity"

	"github.com/mark3labs/mcp-go/mcp"
)

func TestWrapEnforcesDynamicToolAllowlist(t *testing.T) {
	cfg := &config.Config{}
	called := 0
	h := Wrap("list_notes", func(mcp.CallToolRequest) []slog.Attr { return nil }, cfg, func(context.Context, mcp.CallToolRequest) (*mcp.CallToolResult, error) {
		called++
		return Text("ok"), nil
	})

	dynamic := func(tools ...string) context.Context {
		return identity.IntoAuth(context.Background(), identity.Auth{
			Mode:         identity.ModeService,
			UID:          42,
			CallerType:   "service",
			CallerName:   "app-ts",
			KeyID:        "mcpk_test",
			AllowedTools: tools,
			Restricted:   true,
		})
	}

	// Allowed tool executes.
	res, err := h(dynamic("list_notes", "get_note"), mcp.CallToolRequest{})
	if err != nil || res == nil || res.IsError || called != 1 {
		t.Fatalf("allowed tool: res=%+v err=%v called=%d", res, err, called)
	}
	// Tool outside the allowlist is denied before the handler runs.
	res, err = h(dynamic("get_note"), mcp.CallToolRequest{})
	if err != nil || res == nil || !res.IsError || !strings.Contains(FirstText(res), "无权调用工具 list_notes") {
		t.Fatalf("denied tool: res=%+v err=%v", res, err)
	}
	if called != 1 {
		t.Fatalf("denied tool must not invoke handler, called=%d", called)
	}
	// Empty allowlist denies every tool.
	res, _ = h(dynamic(), mcp.CallToolRequest{})
	if res == nil || !res.IsError {
		t.Fatalf("empty allowlist should deny: %+v", res)
	}
}

func TestWrapKeepsLegacyBearerAndStdioBehavior(t *testing.T) {
	cfg := &config.Config{Server: config.ServerConfig{BearerAllowedTools: []string{"get_note"}}}
	called := 0
	h := Wrap("list_notes", func(mcp.CallToolRequest) []slog.Attr { return nil }, cfg, func(context.Context, mcp.CallToolRequest) (*mcp.CallToolResult, error) {
		called++
		return Text("ok"), nil
	})
	// Legacy bearer allowlist still denies.
	res, _ := h(identity.IntoBearerContext(context.Background()), mcp.CallToolRequest{})
	if res == nil || !res.IsError || called != 0 {
		t.Fatalf("legacy bearer should be denied: res=%+v called=%d", res, called)
	}
	// Stdio / legacy service contexts stay unrestricted.
	res, err := h(identity.IntoContext(context.Background(), 7), mcp.CallToolRequest{})
	if err != nil || res == nil || res.IsError || called != 1 {
		t.Fatalf("service context should be allowed: res=%+v err=%v called=%d", res, err, called)
	}
}
