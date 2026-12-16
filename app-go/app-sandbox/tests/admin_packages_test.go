package tests

import (
	"context"
	"net/http"
	"strings"
	"testing"
	"time"

	"app-sandbox/internal/config"
	"app-sandbox/internal/model"
)

// Admin package-layer API tests (app-go/app-sandbox/README.md): token-protected,
// snake_case payloads matching frontend-admin/src/api/sandbox.ts, Chinese
// errors and package.* audit rows.

func enableAdminPackages(cfg *config.Config) {
	enablePackagesConfig(cfg, nil)
}

func (h *harness) waitPackageJob(t *testing.T, id string) map[string]any {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		rec := h.do(t, http.MethodGet, "/internal/admin/packages/jobs/"+id, nil, adminHeaders())
		if rec.Code != http.StatusOK {
			t.Fatalf("get package job = %d body=%s", rec.Code, rec.Body.String())
		}
		body := decode(t, rec)
		status, _ := body["status"].(string)
		if status == model.PackageStatusPublished || status == model.PackageStatusFailed {
			return body
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("package job %s did not finish", id)
	return nil
}

func TestAdminPackagesAuth(t *testing.T) {
	h := newAdminHarness(t, packageFakeOptions("1024", 0), enableAdminPackages)
	if rec := h.do(t, http.MethodGet, "/internal/admin/packages", nil, nil); rec.Code != http.StatusUnauthorized {
		t.Fatalf("missing token = %d, want 401", rec.Code)
	}
	if rec := h.do(t, http.MethodPost, "/internal/admin/packages/resolve", map[string]any{"specs": []string{"requests"}}, authHeaders(1)); rec.Code != http.StatusUnauthorized {
		t.Fatalf("gateway key authorized packages = %d", rec.Code)
	}
	if rec := h.do(t, http.MethodGet, "/internal/admin/packages", nil, adminHeaders()); rec.Code != http.StatusOK {
		t.Fatalf("packages = %d body=%s", rec.Code, rec.Body.String())
	}

	// Admin API itself disabled (no token) -> 503 fail-closed.
	disabled := newHarness(t, packageFakeOptions("1024", 0), nil)
	if rec := disabled.do(t, http.MethodGet, "/internal/admin/packages", nil, adminHeaders()); rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("disabled admin = %d, want 503", rec.Code)
	}

	// packages.enabled=false: reads still work, writes answer 503.
	off := newAdminHarness(t, packageFakeOptions("1024", 0), func(cfg *config.Config) {
		cfg.Packages.Enabled = false
	})
	body := off.adminGet(t, "/internal/admin/packages")
	if body["enabled"] != false {
		t.Fatalf("enabled = %v, want false", body["enabled"])
	}
	rec := off.do(t, http.MethodPost, "/internal/admin/packages/resolve", map[string]any{"specs": []string{"requests"}}, adminHeaders())
	if rec.Code != http.StatusServiceUnavailable || !strings.Contains(rec.Body.String(), "依赖管理未启用") {
		t.Fatalf("disabled packages resolve = %d body=%s", rec.Code, rec.Body.String())
	}
}

func TestAdminPackagesEmptyShape(t *testing.T) {
	h := newAdminHarness(t, packageFakeOptions("1024", 0), enableAdminPackages)
	body := h.adminGet(t, "/internal/admin/packages")
	if body["enabled"] != true {
		t.Fatalf("enabled = %v", body["enabled"])
	}
	if body["active"] != nil {
		t.Fatalf("active = %v, want null before the first build", body["active"])
	}
	if body["layer_volume"] != "sandbox-packages" {
		t.Fatalf("layer_volume = %v", body["layer_volume"])
	}
	packages, ok := body["packages"].([]any)
	if !ok || len(packages) != 0 {
		t.Fatalf("packages = %v, want []", body["packages"])
	}
	installed, ok := body["installed"].([]any)
	if !ok || len(installed) != 0 {
		t.Fatalf("installed = %v, want []", body["installed"])
	}
	layer, _ := body["layer"].(map[string]any)
	if layer["volume"] != "sandbox-packages" || layer["max_bytes"].(float64) != float64(1<<20) {
		t.Fatalf("layer = %v", layer)
	}
	if _, ok := layer["used_bytes"]; !ok {
		t.Fatalf("layer.used_bytes missing: %v", layer)
	}

	events := h.adminGet(t, "/internal/admin/packages/events?limit=10")
	if items, _ := events["items"].([]any); len(items) != 0 {
		t.Fatalf("events = %v, want []", events["items"])
	}
	if events["total"].(float64) != 0 {
		t.Fatalf("events total = %v", events["total"])
	}
	jobs := h.adminGet(t, "/internal/admin/packages/jobs?limit=5")
	if items, _ := jobs["items"].([]any); len(items) != 0 {
		t.Fatalf("jobs = %v, want []", jobs["items"])
	}
	if jobs["limit"].(float64) != 5 {
		t.Fatalf("jobs limit echo = %v", jobs["limit"])
	}
}

func TestAdminPackagesValidation(t *testing.T) {
	h := newAdminHarness(t, packageFakeOptions("1024", 0), enableAdminPackages)
	cases := []struct {
		name string
		path string
		body any
		want int
	}{
		{"empty body", "/internal/admin/packages/resolve", map[string]any{}, http.StatusBadRequest},
		{"empty specs", "/internal/admin/packages/resolve", map[string]any{"specs": []string{}}, http.StatusBadRequest},
		{"leading dash", "/internal/admin/packages/resolve", map[string]any{"specs": []string{"-r x.txt"}}, http.StatusBadRequest},
		{"shell metachar", "/internal/admin/packages/install", map[string]any{"specs": []string{"requests; rm -rf /"}}, http.StatusBadRequest},
		{"bad python", "/internal/admin/packages/resolve", map[string]any{"specs": []string{"requests"}, "python": "3.12; whoami"}, http.StatusBadRequest},
		{"bad json", "/internal/admin/packages/install", "not-an-object", http.StatusBadRequest},
		{"bad source", "/internal/admin/packages/events?source=other", nil, http.StatusBadRequest},
		{"unknown job", "/internal/admin/packages/jobs/missing", nil, http.StatusNotFound},
		{"rollback missing id", "/internal/admin/packages/rollback", map[string]any{}, http.StatusBadRequest},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			method := http.MethodPost
			if tc.path == "/internal/admin/packages/jobs/missing" || strings.Contains(tc.path, "/events") {
				method = http.MethodGet
			}
			rec := h.do(t, method, tc.path, tc.body, adminHeaders())
			if rec.Code != tc.want {
				t.Fatalf("%s %s = %d body=%s, want %d", method, tc.path, rec.Code, rec.Body.String(), tc.want)
			}
		})
	}
	// Too many specs -> 400 with a Chinese detail.
	many := make([]string, 31)
	for i := range many {
		many[i] = "pkg" + string(rune('a'+i%26))
	}
	rec := h.do(t, http.MethodPost, "/internal/admin/packages/install", map[string]any{"specs": many}, adminHeaders())
	if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "最多") {
		t.Fatalf("too many specs = %d body=%s", rec.Code, rec.Body.String())
	}
}

func TestAdminPackagesInstallFlow(t *testing.T) {
	h := newAdminHarness(t, packageFakeOptions("1048576", 0), enableAdminPackages)

	rec := h.do(t, http.MethodPost, "/internal/admin/packages/install",
		map[string]any{"specs": []string{"requests==2.32.3"}, "note": "console install"}, adminHeaders())
	if rec.Code != http.StatusAccepted {
		t.Fatalf("install = %d body=%s", rec.Code, rec.Body.String())
	}
	started := decode(t, rec)
	jobID, _ := started["job_id"].(string)
	if jobID == "" {
		t.Fatalf("install response has no job_id: %s", rec.Body.String())
	}
	job := h.waitPackageJob(t, jobID)
	if job["status"] != model.PackageStatusPublished {
		t.Fatalf("install job = %v", job)
	}
	if job["kind"] != model.PackageKindInstall {
		t.Fatalf("kind = %v", job["kind"])
	}
	if job["volume_subpath"] != "v-"+jobID {
		t.Fatalf("volume_subpath = %v", job["volume_subpath"])
	}
	if job["python_version"] != "3.12" {
		t.Fatalf("python_version = %v", job["python_version"])
	}
	if job["created_by"] != "admin" {
		t.Fatalf("created_by = %v", job["created_by"])
	}
	if logText, _ := job["log"].(string); !strings.Contains(logText, "package layer activated") {
		t.Fatalf("job log = %q", logText)
	}
	if _, ok := job["created_at"].(string); !ok {
		t.Fatalf("created_at = %v", job["created_at"])
	}
	if _, ok := job["finished_at"].(string); !ok {
		t.Fatalf("finished_at = %v", job["finished_at"])
	}
	specs, _ := job["specs"].([]any)
	if len(specs) != 1 || specs[0] != "requests==2.32.3" {
		t.Fatalf("specs = %v", job["specs"])
	}
	resolved, _ := job["resolved"].(map[string]any)
	if resolved == nil {
		t.Fatalf("resolved missing: %v", job)
	}
	if resolved["total_size_bytes"].(float64) != 1048576 {
		t.Fatalf("resolved.total_size_bytes = %v", resolved["total_size_bytes"])
	}
	if resolved["python"] != "3.12" {
		t.Fatalf("resolved.python = %v", resolved["python"])
	}
	if conflicts, _ := resolved["conflicts"].([]any); len(conflicts) != 0 {
		t.Fatalf("resolved.conflicts = %v, want []", resolved["conflicts"])
	}
	resolvedPackages, _ := resolved["packages"].([]any)
	if len(resolvedPackages) != 3 {
		t.Fatalf("resolved.packages = %v", resolved["packages"])
	}
	first, _ := resolvedPackages[0].(map[string]any)
	for _, field := range []string{"name", "version", "size_bytes"} {
		if _, ok := first[field]; !ok {
			t.Fatalf("resolved package missing %q: %v", field, first)
		}
	}

	// GET /packages now exposes the active layer + installed packages.
	view := h.adminGet(t, "/internal/admin/packages")
	active, _ := view["active"].(map[string]any)
	if active == nil {
		t.Fatalf("active missing after install: %v", view)
	}
	if active["build_id"] != jobID || active["subpath"] != "v-"+jobID {
		t.Fatalf("active = %v", active)
	}
	if active["package_count"].(float64) != 3 || active["total_size_bytes"].(float64) != 1048576 {
		t.Fatalf("active counts = %v", active)
	}
	activeSpecs, _ := active["specs"].([]any)
	if len(activeSpecs) != 1 || activeSpecs[0] != "requests==2.32.3" {
		t.Fatalf("active specs = %v", active["specs"])
	}
	installed, _ := view["packages"].([]any)
	if len(installed) != 3 {
		t.Fatalf("installed = %v", view["packages"])
	}
	row, _ := installed[0].(map[string]any)
	for _, field := range []string{"name", "version", "size_bytes", "source", "installed_at", "build_id"} {
		if _, ok := row[field]; !ok {
			t.Fatalf("installed row missing %q: %v", field, row)
		}
	}
	layer, _ := view["layer"].(map[string]any)
	if layer["used_bytes"].(float64) != 1048576 {
		t.Fatalf("layer.used_bytes = %v", layer["used_bytes"])
	}

	// Jobs list echoes the job and the limit.
	jobsBody := h.adminGet(t, "/internal/admin/packages/jobs?limit=5")
	jobItems, _ := jobsBody["items"].([]any)
	if len(jobItems) == 0 || jobItems[0].(map[string]any)["id"] != jobID {
		t.Fatalf("jobs items = %v", jobsBody["items"])
	}
	if jobsBody["limit"].(float64) != 5 {
		t.Fatalf("jobs limit = %v", jobsBody["limit"])
	}

	// Audit rows carry the admin actor and the console request id.
	auditHeaders := adminHeaders()
	auditHeaders["X-Request-Id"] = "pkg-install-req-1"
	rec = h.do(t, http.MethodPost, "/internal/admin/packages/install", map[string]any{"specs": []string{"urllib3"}}, auditHeaders)
	if rec.Code != http.StatusAccepted {
		t.Fatalf("second install = %d body=%s", rec.Code, rec.Body.String())
	}
	secondJob := decode(t, rec)["job_id"].(string)
	_ = h.waitPackageJob(t, secondJob)
	auditBody := h.adminGet(t, "/internal/admin/audit?action=package.install")
	audits, _ := auditBody["items"].([]any)
	if len(audits) == 0 {
		t.Fatal("package.install audit missing")
	}
	auditRow, _ := audits[0].(map[string]any)
	if auditRow["actor"] != "admin" {
		t.Fatalf("audit actor = %v", auditRow["actor"])
	}

	// Resolve job: dry-run only, resolved tree returned, no layer switch.
	rec = h.do(t, http.MethodPost, "/internal/admin/packages/resolve",
		map[string]any{"specs": []string{"requests"}, "python": "3.12"}, adminHeaders())
	if rec.Code != http.StatusAccepted {
		t.Fatalf("resolve = %d body=%s", rec.Code, rec.Body.String())
	}
	resolveID := decode(t, rec)["job_id"].(string)
	resolveJob := h.waitPackageJob(t, resolveID)
	if resolveJob["status"] != model.PackageStatusPublished || resolveJob["kind"] != model.PackageKindResolve {
		t.Fatalf("resolve job = %v", resolveJob)
	}
	if resolved, _ := resolveJob["resolved"].(map[string]any); resolved == nil {
		t.Fatalf("resolve job has no resolved tree: %v", resolveJob)
	}
	if resolveJob["volume_subpath"] != "" {
		t.Fatalf("resolve volume_subpath = %v", resolveJob["volume_subpath"])
	}
	afterResolve := h.adminGet(t, "/internal/admin/packages")
	if afterResolve["active"].(map[string]any)["build_id"] != secondJob {
		t.Fatalf("resolve changed the active layer: %v", afterResolve["active"])
	}

	// Rollback: camelCase (console) and snake_case (contract) both accepted.
	rec = h.do(t, http.MethodPost, "/internal/admin/packages/rollback", map[string]any{"buildId": jobID}, adminHeaders())
	if rec.Code != http.StatusOK {
		t.Fatalf("rollback = %d body=%s", rec.Code, rec.Body.String())
	}
	rollbackBody := decode(t, rec)
	rollbackActive, _ := rollbackBody["active"].(map[string]any)
	if rollbackActive == nil || rollbackActive["build_id"] != jobID {
		t.Fatalf("rollback active = %v", rollbackBody)
	}
	rec = h.do(t, http.MethodPost, "/internal/admin/packages/rollback", map[string]any{"build_id": secondJob}, adminHeaders())
	if rec.Code != http.StatusOK {
		t.Fatalf("snake_case rollback = %d body=%s", rec.Code, rec.Body.String())
	}
	// A resolve job is not rollback-able; unknown build -> 404.
	rec = h.do(t, http.MethodPost, "/internal/admin/packages/rollback", map[string]any{"buildId": resolveID}, adminHeaders())
	if rec.Code != http.StatusConflict {
		t.Fatalf("rollback resolve job = %d body=%s, want 409", rec.Code, rec.Body.String())
	}
	rec = h.do(t, http.MethodPost, "/internal/admin/packages/rollback", map[string]any{"buildId": "missing"}, adminHeaders())
	if rec.Code != http.StatusNotFound {
		t.Fatalf("rollback unknown = %d, want 404", rec.Code)
	}
}

func TestAdminPackagesEventsShape(t *testing.T) {
	h := newAdminHarness(t, packageFakeOptions("1024", 0), enableAdminPackages)
	ctx := context.Background()
	now := time.Now().UTC()
	for i := 0; i < 3; i++ {
		if err := h.store.UpsertPackageEvent(ctx, &model.SandboxPackageEvent{
			Name: "python-pptx", Module: "pptx", Source: model.PackageEventBlockedInstall,
			Count: 1, FirstSeenAt: now, LastSeenAt: now,
			SampleUID: 55, SamplePurpose: "academic", SampleExecution: "exec-1",
		}); err != nil {
			t.Fatalf("seed event: %v", err)
		}
	}
	if err := h.store.UpsertPackageEvent(ctx, &model.SandboxPackageEvent{
		Name: "yaml", Module: "yaml", Source: model.PackageEventImportError,
		Count: 1, FirstSeenAt: now, LastSeenAt: now, SampleUID: 56,
	}); err != nil {
		t.Fatalf("seed import event: %v", err)
	}

	body := h.adminGet(t, "/internal/admin/packages/events?limit=10")
	items, _ := body["items"].([]any)
	if len(items) != 2 || body["total"].(float64) != 2 {
		t.Fatalf("events = %v total=%v", items, body["total"])
	}
	top, _ := items[0].(map[string]any)
	if top["name"] != "python-pptx" || top["module"] != "pptx" || top["source"] != "blocked_install" {
		t.Fatalf("top event = %v", top)
	}
	if top["count"].(float64) != 3 {
		t.Fatalf("count = %v, want 3 after upserts", top["count"])
	}
	if top["sample_purpose"] != "academic" || top["sample_uid"].(float64) != 55 {
		t.Fatalf("sample fields = %v", top)
	}
	if _, ok := top["first_seen_at"].(string); !ok {
		t.Fatalf("first_seen_at = %v", top["first_seen_at"])
	}
	if _, ok := top["last_seen_at"].(string); !ok {
		t.Fatalf("last_seen_at = %v", top["last_seen_at"])
	}
	filtered := h.adminGet(t, "/internal/admin/packages/events?source=import_error")
	filteredItems, _ := filtered["items"].([]any)
	if len(filteredItems) != 1 {
		t.Fatalf("source filter = %v", filteredItems)
	}
	if filteredItems[0].(map[string]any)["source"] != "import_error" {
		t.Fatalf("source filter returned %v", filteredItems[0])
	}
}
