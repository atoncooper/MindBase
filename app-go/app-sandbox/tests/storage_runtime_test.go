package tests

import (
	"app-sandbox/tests/testutil/fakeruntime"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"

	"app-sandbox/internal/config"
	"app-sandbox/internal/runtime"
	. "app-sandbox/internal/service"
)

// ── runtime volume contract ──────────────────────────────────────────

// TestOpenSandboxCreateSendsVolumes pins the OpenSandbox create payload shape:
// "volumes": [{name, pvc:{claimName, createIfNotExists}, mountPath, readOnly,
// subPath?}]. A missing/partial mount must be dropped, never sent malformed.
func TestOpenSandboxCreateSendsVolumes(t *testing.T) {
	var mu sync.Mutex
	var payload map[string]any
	lifecycle := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/v1/sandboxes" {
			t.Errorf("unexpected lifecycle request %s %s", r.Method, r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
			return
		}
		body, _ := io.ReadAll(r.Body)
		var decoded map[string]any
		if err := json.Unmarshal(body, &decoded); err != nil {
			t.Errorf("create body: %v", err)
		}
		mu.Lock()
		payload = decoded
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"id":"sbx-vol","status":{"state":"Pending"}}`))
	}))
	defer lifecycle.Close()

	adapter := runtime.NewOpenSandbox(config.OpenSandboxConfig{LifecycleBaseURL: lifecycle.URL + "/v1", ExecdPort: 44772})
	_, err := adapter.Create(context.Background(), runtime.CreateSpec{
		UID: 7, Image: "python:3.12", CPU: "500m", Memory: "512Mi",
		Volumes: []runtime.VolumeMount{
			{Name: "workspace", ClaimName: "sandbox-ws-7", MountPath: "/workspace"},
			{Name: "packages", ClaimName: "sandbox-packages", SubPath: "v-build1", MountPath: "/opt/sandbox-packages", ReadOnly: true},
			{Name: "", ClaimName: "ignored", MountPath: "/x"}, // dropped: no name
			{Name: "noclaim", MountPath: "/y"},                // dropped: no pvc
		},
	})
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	mu.Lock()
	got := payload
	mu.Unlock()
	volumes, _ := got["volumes"].([]any)
	if len(volumes) != 2 {
		t.Fatalf("volumes = %v, want 2 valid mounts", got["volumes"])
	}
	workspace, _ := volumes[0].(map[string]any)
	if workspace["name"] != "workspace" || workspace["mountPath"] != "/workspace" || workspace["readOnly"] != false {
		t.Fatalf("workspace mount = %v", workspace)
	}
	pvc, _ := workspace["pvc"].(map[string]any)
	if pvc["claimName"] != "sandbox-ws-7" || pvc["createIfNotExists"] != true {
		t.Fatalf("workspace pvc = %v", workspace["pvc"])
	}
	if _, ok := workspace["subPath"]; ok {
		t.Fatalf("empty subPath must be omitted: %v", workspace)
	}
	layer, _ := volumes[1].(map[string]any)
	if layer["readOnly"] != true || layer["subPath"] != "v-build1" || layer["mountPath"] != "/opt/sandbox-packages" {
		t.Fatalf("package layer mount = %v", layer)
	}
}

// TestFakeRuntimeAcceptsVolumes keeps the fake backend compatible: a volume
// spec must be a no-op there (tests and the demo runtime never mount).
func TestFakeRuntimeAcceptsVolumes(t *testing.T) {
	fake := fakeruntime.NewFake()
	sb, err := fake.Create(context.Background(), runtime.CreateSpec{
		UID: 7,
		Volumes: []runtime.VolumeMount{
			{Name: "workspace", ClaimName: "sandbox-ws-7", MountPath: "/workspace"},
		},
	})
	if err != nil {
		t.Fatalf("fake create with volumes: %v", err)
	}
	if sb.ID == "" {
		t.Fatal("fake create returned no sandbox id")
	}
}

// ── lease spec hash isolation ────────────────────────────────────────

func TestSpecHashIsolatesWorkspaceAndPackageLayer(t *testing.T) {
	base := SpecHash("python:3.12", "500m", "512Mi", "deny|")
	if base != SpecHash("python:3.12", "500m", "512Mi", "deny|") {
		t.Fatal("SpecHash is not deterministic")
	}
	workspaceA := []runtime.VolumeMount{{Name: "workspace", ClaimName: "sandbox-ws-7", MountPath: "/workspace"}}
	workspaceB := []runtime.VolumeMount{{Name: "workspace", ClaimName: "sandbox-ws-8", MountPath: "/workspace"}}
	hashA := SpecHashWithLayers("python:3.12", "500m", "512Mi", "deny|", workspaceA, "")
	if hashA == base {
		t.Fatal("a workspace volume must change the spec hash")
	}
	if hashA == SpecHashWithLayers("python:3.12", "500m", "512Mi", "deny|", workspaceB, "") {
		t.Fatal("different workspace volumes must not share a spec hash")
	}
	if hashA != SpecHashWithLayers("python:3.12", "500m", "512Mi", "deny|", workspaceA, "") {
		t.Fatal("the same workspace volume must produce a stable spec hash")
	}
	layer1 := SpecHashWithLayers("python:3.12", "500m", "512Mi", "deny|", workspaceA, "sandbox-packages@v-1")
	layer2 := SpecHashWithLayers("python:3.12", "500m", "512Mi", "deny|", workspaceA, "sandbox-packages@v-2")
	if layer1 == layer2 || layer1 == hashA {
		t.Fatal("package-layer versions must change the spec hash")
	}
	// Backward compatibility: the 4-argument SpecHash keeps the legacy identity.
	if base != SpecHashWithLayers("python:3.12", "500m", "512Mi", "deny|", nil, "") {
		t.Fatal("SpecHash must stay backward compatible with the empty-layer form")
	}
	// Read-only and mount-path changes are identity too.
	readOnly := []runtime.VolumeMount{{Name: "workspace", ClaimName: "sandbox-ws-7", MountPath: "/workspace", ReadOnly: true}}
	if SpecHashWithLayers("python:3.12", "500m", "512Mi", "deny|", readOnly, "") == hashA {
		t.Fatal("readOnly must be part of the spec hash")
	}
}

// TestLeaseSpecHashIncludesWorkspace wires the hash into the manager: two lease
// acquisitions of the same uid reuse; a different volume identity cannot.
func TestLeaseReuseSurvivesWorkspaceMount(t *testing.T) {
	env := newTestEnv(t, RuntimeDefaults(), enableWorkspaceConfig)
	req := LeaseRequest{UID: 7, ProjectID: "p1", Purpose: "academic"}
	first, err := env.leases.Acquire(context.Background(), req)
	if err != nil {
		t.Fatalf("first acquire: %v", err)
	}
	second, err := env.leases.Acquire(context.Background(), req)
	if err != nil {
		t.Fatalf("second acquire: %v", err)
	}
	if first.ID != second.ID {
		t.Fatalf("expected lease reuse with a stable workspace identity, got %s -> %s", first.ID, second.ID)
	}
	if first.SpecHash == "" || second.SpecHash != first.SpecHash {
		t.Fatalf("spec hashes = %q / %q", first.SpecHash, second.SpecHash)
	}
}

// enableWorkspaceConfig turns on the persistent workspace with small test caps.
func enableWorkspaceConfig(cfg *config.Config, _ *fakeruntime.Fake) {
	cfg.Workspace.Enabled = true
	cfg.Workspace.Backend = config.WorkspaceBackendPVC
	cfg.Workspace.VolumePrefix = "sandbox-ws-"
	cfg.Workspace.MountPath = "/workspace"
	cfg.Workspace.TTLSeconds = 3600
	cfg.Workspace.SweepIntervalSeconds = 900
	cfg.Workspace.Quota = config.WorkspaceQuotaConfig{FreeBytes: 1000, VIPBytes: 2000, SVIPBytes: 3000}
}
