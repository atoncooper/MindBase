package tests

import (
	"fmt"
	"net/http"
	"testing"
	"time"

	"app-sandbox/internal/config"
)

// Admin storage API tests (contract §4): /internal/admin/storage/* is
// token-protected, snake_case and audited as storage.*.

func enableAdminStorage(cfg *config.Config) {
	cfg.Workspace.Enabled = true
	cfg.Workspace.Backend = config.WorkspaceBackendPVC
	cfg.Workspace.VolumePrefix = "sandbox-ws-"
	cfg.Workspace.MountPath = "/workspace"
	cfg.Workspace.TTLSeconds = 3600
	cfg.Workspace.SweepIntervalSeconds = 900
	cfg.Workspace.Quota = config.WorkspaceQuotaConfig{FreeBytes: 1000, VIPBytes: 2000, SVIPBytes: 3000}
	cfg.Artifacts.TTLByTier = map[string]int64{"free": 604800, "vip": 2592000, "svip": 7776000}
	cfg.Artifacts.QuotaByTier = map[string]int64{"free": 1000, "vip": 2000, "svip": 3000}
}

func TestAdminStorageAuth(t *testing.T) {
	h := newAdminHarness(t, RuntimeDefaults(), enableAdminStorage)
	if rec := h.do(t, http.MethodGet, "/internal/admin/storage/overview", nil, nil); rec.Code != http.StatusUnauthorized {
		t.Fatalf("missing token = %d, want 401", rec.Code)
	}
	if rec := h.do(t, http.MethodGet, "/internal/admin/storage/overview", nil, authHeaders(1)); rec.Code != http.StatusUnauthorized {
		t.Fatalf("gateway key authorized storage admin API: %d", rec.Code)
	}
	if rec := h.do(t, http.MethodPost, "/internal/admin/storage/workspaces/1/purge", nil, nil); rec.Code != http.StatusUnauthorized {
		t.Fatalf("purge without token = %d, want 401", rec.Code)
	}
	if rec := h.do(t, http.MethodGet, "/internal/admin/storage/overview", nil, adminHeaders()); rec.Code != http.StatusOK {
		t.Fatalf("overview = %d body=%s", rec.Code, rec.Body.String())
	}

	// Disabled admin API (no token configured) fails closed with 503.
	disabled := newHarness(t, RuntimeDefaults(), nil)
	if rec := disabled.do(t, http.MethodGet, "/internal/admin/storage/overview", nil, adminHeaders()); rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("disabled admin = %d, want 503", rec.Code)
	}
}

func TestAdminStorageOverviewShape(t *testing.T) {
	h := newAdminHarness(t, RuntimeDefaults(), enableAdminStorage)
	id := h.createExecution(t, 120, executionBody(nil))
	h.pollDone(t, 120, id)

	body := h.adminGet(t, "/internal/admin/storage/overview")
	workspaces, _ := body["workspaces"].(map[string]any)
	if workspaces == nil {
		t.Fatalf("overview has no workspaces section: %v", body)
	}
	for _, key := range []string{"count", "used_bytes", "pinned", "expiring_soon", "cleanup_pending"} {
		if _, ok := workspaces[key]; !ok {
			t.Fatalf("workspaces.%s missing: %v", key, workspaces)
		}
	}
	if workspaces["count"].(float64) < 1 {
		t.Fatalf("workspace count = %v, want at least one row", workspaces["count"])
	}
	artifacts, _ := body["artifacts"].(map[string]any)
	for _, key := range []string{"count", "used_bytes", "pinned", "expiring_soon"} {
		if _, ok := artifacts[key]; !ok {
			t.Fatalf("artifacts.%s missing: %v", key, artifacts)
		}
	}
	quota, _ := body["workspace_quota_by_tier"].(map[string]any)
	if quota["free"].(float64) != 1000 || quota["vip"].(float64) != 2000 {
		t.Fatalf("workspace_quota_by_tier = %v", quota)
	}
	artifactQuota, _ := body["artifact_quota_by_tier"].(map[string]any)
	if artifactQuota["svip"].(float64) != 3000 {
		t.Fatalf("artifact_quota_by_tier = %v", artifactQuota)
	}
	ttl, _ := body["ttl"].(map[string]any)
	if ttl["workspace_seconds"].(float64) != 3600 {
		t.Fatalf("ttl.workspace_seconds = %v", ttl["workspace_seconds"])
	}
	byTier, _ := ttl["artifacts_by_tier"].(map[string]any)
	if byTier["free"].(float64) != 604800 || byTier["svip"].(float64) != 7776000 {
		t.Fatalf("ttl.artifacts_by_tier = %v", byTier)
	}
	cfgView, _ := body["config"].(map[string]any)
	if cfgView["workspace_enabled"] != true || cfgView["backend"] != "pvc" {
		t.Fatalf("config = %v", cfgView)
	}
}

func TestAdminStorageWorkspacesListAndPurge(t *testing.T) {
	h := newAdminHarness(t, RuntimeDefaults(), enableAdminStorage)
	id := h.createExecution(t, 121, executionBody(nil))
	h.pollDone(t, 121, id)

	body := h.adminGet(t, "/internal/admin/storage/workspaces?limit=10&sort=last_access_at")
	items, _ := body["items"].([]any)
	if len(items) != 1 {
		t.Fatalf("workspace items = %d, want 1", len(items))
	}
	row, _ := items[0].(map[string]any)
	if row["uid"].(float64) != 121 || row["volume_name"] != "sandbox-ws-121" || row["backend"] != "pvc" {
		t.Fatalf("workspace row = %v", row)
	}
	if _, ok := row["used_bytes"]; !ok {
		t.Fatalf("workspace row missing used_bytes: %v", row)
	}
	if body["limit"].(float64) != 10 {
		t.Fatalf("limit echo = %v", body["limit"])
	}

	// The lease is still active after the execution: purge must be refused.
	headers := adminHeaders()
	headers["X-Request-Id"] = "storage-purge-req-1"
	if rec := h.do(t, http.MethodPost, "/internal/admin/storage/workspaces/121/purge", nil, headers); rec.Code != http.StatusConflict {
		t.Fatalf("purge while leased = %d, want 409 (body=%s)", rec.Code, rec.Body.String())
	}

	// Release the lease through the admin API, then purge.
	leasesBody := h.adminGet(t, "/internal/admin/leases?uid=121")
	leases, _ := leasesBody["items"].([]any)
	if len(leases) == 0 {
		t.Fatal("no lease to release")
	}
	lease, _ := leases[0].(map[string]any)
	leaseID, _ := lease["id"].(string)
	if rec := h.do(t, http.MethodDelete, "/internal/admin/leases/"+leaseID, nil, adminHeaders()); rec.Code != http.StatusNoContent {
		t.Fatalf("release lease = %d", rec.Code)
	}
	rec := h.do(t, http.MethodPost, "/internal/admin/storage/workspaces/121/purge", nil, headers)
	if rec.Code != http.StatusNoContent {
		t.Fatalf("purge = %d body=%s", rec.Code, rec.Body.String())
	}
	stored, err := h.store.GetWorkspace(t.Context(), 121)
	if err != nil {
		t.Fatalf("get workspace: %v", err)
	}
	if stored.State != "empty" || stored.UsedBytes != 0 {
		t.Fatalf("workspace after purge = %+v", stored)
	}
	auditBody := h.adminGet(t, "/internal/admin/audit?uid=121&action=storage.workspace.purge")
	audits, _ := auditBody["items"].([]any)
	if len(audits) == 0 {
		t.Fatal("storage.workspace.purge audit missing")
	}
	auditRow, _ := audits[0].(map[string]any)
	if auditRow["actor"] != "admin" || auditRow["requestId"] != "storage-purge-req-1" {
		t.Fatalf("workspace purge audit = %v", auditRow)
	}

	// Invalid uid / unknown workspace.
	if rec := h.do(t, http.MethodPost, "/internal/admin/storage/workspaces/abc/purge", nil, adminHeaders()); rec.Code != http.StatusBadRequest {
		t.Fatalf("invalid uid purge = %d, want 400", rec.Code)
	}
	if rec := h.do(t, http.MethodPost, "/internal/admin/storage/workspaces/999/purge", nil, adminHeaders()); rec.Code != http.StatusNotFound {
		t.Fatalf("unknown workspace purge = %d, want 404", rec.Code)
	}
}

func TestAdminStorageArtifactsListAndPurge(t *testing.T) {
	h := newAdminHarness(t, RuntimeDefaults(), enableAdminStorage)
	sha := fmt.Sprintf("%064d", 7)
	h.artifacts.SetCandidates(artifactCandidate("report.txt", 33, sha))
	id := h.createExecution(t, 122, executionBody(nil))
	h.pollDone(t, 122, id)

	body := h.adminGet(t, "/internal/admin/storage/artifacts?uid=122&limit=10")
	items, _ := body["items"].([]any)
	if len(items) != 1 {
		t.Fatalf("artifact items = %d, want 1", len(items))
	}
	row, _ := items[0].(map[string]any)
	key, _ := row["object_key"].(string)
	prefix := fmt.Sprintf("sandbox/122/%s/%s/", time.Now().UTC().Format("2006/01"), id)
	if len(key) == 0 || key[:len(prefix)] != prefix {
		t.Fatalf("object_key = %q, want prefix %q", key, prefix)
	}
	for _, field := range []string{"uid", "name", "size_bytes", "sha256", "content_type", "execution_id", "created_at", "pinned"} {
		if _, ok := row[field]; !ok {
			t.Fatalf("artifact row missing %q: %v", field, row)
		}
	}
	summary, _ := body["summary"].(map[string]any)
	if summary["count"].(float64) != 1 || summary["used_bytes"].(float64) != 33 {
		t.Fatalf("summary = %v", summary)
	}

	headers := adminHeaders()
	headers["X-Request-Id"] = "storage-artifact-purge-1"
	rec := h.do(t, http.MethodPost, "/internal/admin/storage/artifacts/purge", map[string]any{"uid": 122}, headers)
	if rec.Code != http.StatusOK {
		t.Fatalf("artifact purge = %d body=%s", rec.Code, rec.Body.String())
	}
	purgeBody := decode(t, rec)
	if purgeBody["deleted"].(float64) != 1 {
		t.Fatalf("deleted = %v, want 1", purgeBody["deleted"])
	}
	// Idempotent: a second purge deletes nothing.
	rec = h.do(t, http.MethodPost, "/internal/admin/storage/artifacts/purge", map[string]any{"uid": 122}, adminHeaders())
	if decode(t, rec)["deleted"].(float64) != 0 {
		t.Fatalf("second purge deleted rows")
	}
	deletedKeys := h.artifacts.DeletedKeys()
	found := false
	for _, deleted := range deletedKeys {
		if deleted == key {
			found = true
		}
	}
	if !found {
		t.Fatalf("artifact object was not deleted: %v", deletedKeys)
	}
	auditBody := h.adminGet(t, "/internal/admin/audit?uid=122&action=storage.artifact.purge")
	if audits, _ := auditBody["items"].([]any); len(audits) == 0 {
		t.Fatal("storage.artifact.purge audit missing")
	}

	// Safety: neither filter -> 400, bad time -> 400.
	if rec := h.do(t, http.MethodPost, "/internal/admin/storage/artifacts/purge", map[string]any{}, adminHeaders()); rec.Code != http.StatusBadRequest {
		t.Fatalf("purge without filters = %d, want 400", rec.Code)
	}
	if rec := h.do(t, http.MethodPost, "/internal/admin/storage/artifacts/purge", map[string]any{"before": "not-a-time"}, adminHeaders()); rec.Code != http.StatusBadRequest {
		t.Fatalf("bad before = %d, want 400", rec.Code)
	}
	rec = h.do(t, http.MethodPost, "/internal/admin/storage/artifacts/purge", map[string]any{"before": time.Now().Add(-24 * time.Hour).UTC().Format(time.RFC3339)}, adminHeaders())
	if rec.Code != http.StatusOK {
		t.Fatalf("purge by before = %d body=%s", rec.Code, rec.Body.String())
	}
}
