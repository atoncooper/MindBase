package tests

// Golden route inventory: the complete external API surface router.New mounts,
// pinned as an explicit method+path manifest. Any added/removed/renamed route
// or HTTP method fails this test until the manifest is updated deliberately.

import (
	"sort"
	"strings"
	"testing"

	"app-cloud/internal/config"
	"app-cloud/internal/router"
)

// routeManifest is the audited inventory of every route registered by
// router.New (health + metrics + public share + owner cloud + workspaces +
// internal M2M + ops/admin). Keep sorted by method then path.
var routeManifest = []string{
	// ── top-level probes / ops ──
	"GET /health",
	"GET /metrics",
	"GET /internal/cloud/admin-review/shares/:share_id/files/:file_id/preview",
	"GET /internal/cloud/avatar",
	"GET /internal/cloud/document-text",
	"GET /internal/cloud/files",
	"GET /internal/cloud/files/:upload_uuid",
	"GET /internal/cloud/folders",
	"GET /internal/cloud/kg/document",
	"GET /internal/cloud/kg/documents",
	"GET /internal/cloud/orphans",
	"GET /internal/cloud/reconcile",
	"GET /internal/cloud/similar",
	"GET /internal/cloud/summary",
	"POST /cloud/folders",
	"POST /cloud/folders/:folder_id/share",
	"POST /cloud/refs",
	"POST /cloud/trash/:upload_uuid/restore",
	"POST /cloud/trash/batch-purge",
	"POST /cloud/trash/batch-restore",
	"POST /cloud/upload/heartbeat",
	"POST /cloud/upload/init",
	"POST /cloud/upload/:upload_uuid/complete",
	"POST /cloud/upload/:upload_uuid/presign",
	"POST /cloud/upload/:upload_uuid/resume",
	"POST /cloud/video/:upload_uuid/hls/retry",
	"POST /cloud/video/:upload_uuid/process",
	"POST /cloud/video/:upload_uuid/reprocess",
	"POST /cloud/video/:upload_uuid/share",
	"POST /cloud/videos/batch-delete",
	"POST /internal/cloud/avatar",
	"POST /internal/cloud/files",
	"POST /internal/cloud/folders",
	"POST /internal/cloud/minio/events",
	"POST /internal/cloud/orphans/delete",
	"PUT /internal/cloud/files/:upload_uuid",
	"DELETE /cloud/folders/:folder_id",
	"DELETE /cloud/refs/:ref_id",
	"DELETE /cloud/shares/:share_id",
	"DELETE /cloud/trash",
	"DELETE /cloud/trash/:upload_uuid",
	"DELETE /cloud/video/:upload_uuid",
	"DELETE /internal/cloud/files/:upload_uuid",
	"GET /cloud/folders",
	"GET /cloud/folders/:folder_id/shares",
	"GET /cloud/quota",
	"GET /cloud/refs",
	"GET /cloud/refs/:ref_id/raw",
	"GET /cloud/search",
	"GET /cloud/search/semantic",
	"GET /cloud/s/:token",
	"GET /cloud/trash",
	"GET /cloud/video/:upload_uuid",
	"GET /cloud/video/:upload_uuid/hls",
	"GET /cloud/video/:upload_uuid/preview",
	"GET /cloud/video/:upload_uuid/raw",
	"GET /cloud/video/:upload_uuid/shares",
	"GET /cloud/video/:upload_uuid/similar",
	"GET /cloud/video/:upload_uuid/status",
	"GET /cloud/video/:upload_uuid/summary",
	"GET /cloud/videos",
	"PATCH /cloud/folders/:folder_id",
	"PATCH /cloud/shares/:share_id/code",
	"PATCH /cloud/video/:upload_uuid",
	"POST /cloud/s/:token/access",
	"POST /cloud/s/:token/attest",
	"GET /workspaces",
	"POST /workspaces",
	"DELETE /workspaces/:workspace_id",
	"DELETE /workspaces/:workspace_id/bindings/:binding_id",
	"GET /workspaces/:workspace_id",
	"GET /workspaces/:workspace_id/files",
	"PATCH /workspaces/:workspace_id",
	"POST /workspaces/:workspace_id/bindings",
}

// runtimeRouteKeys returns "METHOD /path" for every route the engine serves.
func runtimeRouteKeys(t *testing.T) []string {
	t.Helper()
	engine := router.New(router.Deps{Cfg: &config.Config{}})
	keys := make([]string, 0, len(engine.Routes()))
	seen := make(map[string]int, len(engine.Routes()))
	for _, r := range engine.Routes() {
		key := r.Method + " " + r.Path
		seen[key]++
		keys = append(keys, key)
	}
	for key, n := range seen {
		if n > 1 {
			t.Fatalf("duplicate registered route %q (%d registrations)", key, n)
		}
	}
	sort.Strings(keys)
	return keys
}

func TestRouteInventoryMatchesManifest(t *testing.T) {
	want := append([]string(nil), routeManifest...)
	for i, k := range want {
		if k != strings.TrimSpace(k) || !strings.Contains(k, " ") {
			t.Fatalf("malformed manifest entry %d: %q", i, k)
		}
	}
	sort.Strings(want)
	for i := 1; i < len(want); i++ {
		if want[i] == want[i-1] {
			t.Fatalf("duplicate manifest entry %q", want[i])
		}
	}
	got := runtimeRouteKeys(t)
	if len(got) != len(want) {
		t.Fatalf("registered route count = %d, manifest = %d\nregistered: %v", len(got), len(want), got)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("route inventory drift at %d: registered %q, manifest %q", i, got[i], want[i])
		}
	}
	// The manifest is the audited API surface: 74 registered method+path pairs
	// (72 business/ops routes plus /health and /metrics).
	if len(want) != 74 {
		t.Fatalf("manifest size = %d, want 74", len(want))
	}
}

// TestRouteCountArithmetic documents the split used in coverage reports.
func TestRouteCountArithmetic(t *testing.T) {
	var health, metrics, publicShare, internal, owner int
	for _, k := range routeManifest {
		parts := strings.SplitN(k, " ", 2)
		path := parts[1]
		switch {
		case k == "GET /health":
			health++
		case k == "GET /metrics":
			metrics++
		case strings.HasPrefix(path, "/cloud/s/"):
			publicShare++
		case strings.HasPrefix(path, "/internal/"):
			internal++
		default:
			owner++
		}
	}
	if health != 1 || metrics != 1 || publicShare != 3 || internal != 19 || owner != 50 {
		t.Fatalf("route split health=%d metrics=%d publicShare=%d internal=%d owner=%d, want 1/1/3/19/50",
			health, metrics, publicShare, internal, owner)
	}
}
