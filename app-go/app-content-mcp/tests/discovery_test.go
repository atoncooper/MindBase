package tests

import (
	"context"
	"testing"

	"app-content-mcp/internal/bootstrap"
	"app-content-mcp/internal/config"

	"github.com/mark3labs/mcp-go/mcp"
)

// TestToolPaginationBoundsAndCompleteness pins cursor pagination for tools/list
// when the configured page limit is smaller than the registered tool set:
// every page is bounded, cursors walk the full set without duplicates, and all
// 12 tools are still discoverable.
func TestToolPaginationBoundsAndCompleteness(t *testing.T) {
	c := startInProcessClient(t, bootstrap.NewServer(&config.Config{
		Server: config.ServerConfig{MaxToolsPerPage: 5},
	}))
	ctx := context.Background()

	const pageLimit = 5
	seen := make(map[string]bool, len(wantTools))
	pages := 0
	cursor := mcp.Cursor("")
	for {
		res, err := c.ListToolsByPage(ctx, mcp.ListToolsRequest{
			PaginatedRequest: mcp.PaginatedRequest{Params: mcp.PaginatedParams{Cursor: cursor}},
		})
		if err != nil {
			t.Fatalf("tools/list page %d: %v", pages+1, err)
		}
		pages++
		if len(res.Tools) == 0 || len(res.Tools) > pageLimit {
			t.Fatalf("page %d returned %d tools, want 1..%d", pages, len(res.Tools), pageLimit)
		}
		for _, tool := range res.Tools {
			if seen[tool.Name] {
				t.Errorf("tool %q returned more than once across pages", tool.Name)
			}
			seen[tool.Name] = true
		}
		if res.NextCursor == "" {
			break
		}
		cursor = res.NextCursor
		if pages > len(wantTools) {
			t.Fatalf("pagination did not terminate after %d pages", pages)
		}
	}

	if pages != 3 {
		t.Errorf("pages = %d, want 3 for 12 tools at 5 per page", pages)
	}
	if len(seen) != len(wantTools) {
		t.Errorf("discovered %d tools, want %d: %v", len(seen), len(wantTools), seen)
	}
	for _, name := range wantTools {
		if !seen[name] {
			t.Errorf("tool %q missing from paginated discovery", name)
		}
	}
}

// TestDefaultDiscoveryUnchanged pins the default configuration: the built-in
// 12-tool / 3-prompt surface still comes back in a single page with no cursor,
// so existing clients (app-ts and external hosts) observe no protocol change.
func TestDefaultDiscoveryUnchanged(t *testing.T) {
	c := startInProcessClient(t, bootstrap.NewServer(&config.Config{}))
	ctx := context.Background()

	toolPage, err := c.ListToolsByPage(ctx, mcp.ListToolsRequest{})
	if err != nil {
		t.Fatalf("tools/list: %v", err)
	}
	if len(toolPage.Tools) != len(wantTools) {
		t.Errorf("default tools page = %d, want %d", len(toolPage.Tools), len(wantTools))
	}
	if toolPage.NextCursor != "" {
		t.Errorf("default tools page NextCursor = %q, want empty", toolPage.NextCursor)
	}

	promptPage, err := c.ListPromptsByPage(ctx, mcp.ListPromptsRequest{})
	if err != nil {
		t.Fatalf("prompts/list: %v", err)
	}
	if len(promptPage.Prompts) != len(wantPrompts) {
		t.Errorf("default prompts page = %d, want %d", len(promptPage.Prompts), len(wantPrompts))
	}
	if promptPage.NextCursor != "" {
		t.Errorf("default prompts page NextCursor = %q, want empty", promptPage.NextCursor)
	}
}
