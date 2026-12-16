// Package bootstrap owns the app-content-mcp composition root: one MCP server
// exposing the board, note and quiz tool surfaces (12 tools total, names
// unchanged from the three former per-domain MCP servers) plus the board
// resources/prompts.
//
// The MCP primitive packages are the organizing unit:
//
//	mcp/tools     12 tools (board 6 + note 4 + quiz 2)
//	mcp/resources board://{uuid} template + request-time resources/list
//	mcp/prompts   3 board prompts
//
// Domain code never crosses primitives except through this file (the only
// place that knows all three), and upstream/{board,note,quiz} stay separate.
package bootstrap

import (
	"context"

	"app-content-mcp/internal/config"
	"app-content-mcp/internal/identity"
	"app-content-mcp/internal/mcp/prompts"
	"app-content-mcp/internal/mcp/resources"
	"app-content-mcp/internal/mcp/tools"
	boardup "app-content-mcp/internal/upstream/board"
	noteup "app-content-mcp/internal/upstream/note"
	quizup "app-content-mcp/internal/upstream/quiz"

	"github.com/mark3labs/mcp-go/mcp"
	"github.com/mark3labs/mcp-go/server"
)

// Server name/version reported in the MCP initialize handshake.
const (
	ServerName    = "app-content-mcp"
	ServerVersion = "0.1.0"
)

// NewServer builds the single MCP server with all content-domain tools,
// resources and prompts registered. Registration only wires handlers; no
// upstream call is made until a tool is invoked.
//
// Discovery bounds: the registered set is static at startup (12 tools, 3
// prompts, 1 resource template), and mcp-go is configured with a per-page
// pagination limit (cfg.Server.MaxToolsPerPage, default 50) so tools/list
// (and the other list methods) return bounded pages with nextCursor when the
// set ever grows. With the default 50 the existing 12 tools/3 prompts still
// come back in one page unchanged. resources/list is populated by the
// request-time hook and remains independently capped at 1000 entries.
func NewServer(cfg *config.Config) *server.MCPServer {
	maxToolsPerPage := cfg.Server.MaxToolsPerPage
	if maxToolsPerPage < 1 {
		maxToolsPerPage = config.DefaultMaxToolsPerPage
	}

	// One upstream client per domain: same gateway base + consumer key, and
	// each call still carries the acting uid (service mode per request,
	// bearer mode from config).
	boardClient := boardup.NewClient(cfg.Upstream.BaseURL, cfg.Upstream.APIKey, cfg.Upstream.UID)
	noteClient := noteup.NewClient(cfg.Upstream.BaseURL, cfg.Upstream.APIKey, cfg.Upstream.UID)
	quizClient := quizup.NewClient(cfg.Upstream.BaseURL, cfg.Upstream.APIKey, cfg.Upstream.UID)

	// Hooks carry the dynamic resources/list injection (request-time upstream
	// fan-out); the registration set itself never changes at runtime.
	hooks := &server.Hooks{}

	// Least privilege: a restricted credential (admin-issued key with an
	// allowlist) or a legacy bearer token pinned to a tool subset has the rest
	// of the tools hidden from tools/list (calling one is rejected by kit.Wrap).
	// Legacy service mode keeps the full surface.
	hooks.AddAfterListTools(func(ctx context.Context, _ any, _ *mcp.ListToolsRequest, result *mcp.ListToolsResult) {
		// Defense in depth for the per-page bound: mcp-go already paginates
		// in handleListTools before this hook; capping again guarantees the
		// response never exceeds the configured page size.
		if len(result.Tools) > maxToolsPerPage {
			result.Tools = result.Tools[:maxToolsPerPage]
		}
		if _, restricted := identity.ToolAllowlist(ctx); restricted {
			kept := result.Tools[:0]
			for _, tool := range result.Tools {
				if identity.ToolAllowed(ctx, tool.Name) {
					kept = append(kept, tool)
				}
			}
			result.Tools = kept
			return
		}
		if identity.ModeFromContext(ctx) != identity.ModeBearer || len(cfg.Server.BearerAllowedTools) == 0 {
			return
		}
		kept := result.Tools[:0]
		for _, tool := range result.Tools {
			if cfg.BearerToolAllowed(tool.Name) {
				kept = append(kept, tool)
			}
		}
		result.Tools = kept
	})
	mcpServer := server.NewMCPServer(
		ServerName,
		ServerVersion,
		server.WithRecovery(),
		// Validate tool arguments against each tool's declared inputSchema
		// before the handler runs (mcp-go is opt-in). Failures come back as a
		// tool error result the model can self-correct from.
		server.WithInputSchemaValidation(),
		// subscribe off (no change feed from app-content); listChanged off
		// (static registration set, the list is refreshed per-request via hooks).
		server.WithResourceCapabilities(false, false),
		// Cursor pagination for list methods, bounded per page. 12 tools fit
		// in the default 50-entry page, so existing clients are unaffected.
		server.WithPaginationLimit(maxToolsPerPage),
		server.WithHooks(hooks),
	)

	// MCP primitive registration, in the spec's order: tools, resources, prompts.
	tools.NewBoard(boardClient, cfg).Register(mcpServer)
	tools.NewNote(noteClient, cfg).Register(mcpServer)
	tools.NewQuiz(quizClient, cfg).Register(mcpServer)

	resources.NewBoard(boardClient, cfg).RegisterResources(mcpServer, hooks)
	prompts.NewBoard().RegisterPrompts(mcpServer)

	return mcpServer
}
