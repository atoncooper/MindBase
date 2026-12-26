package tests

import (
	"os"
	"testing"

	"app-sandbox/internal/config"
)

// TestStorageConfigDefaults pins the shipped default.yaml storage contract:
// workspace volume, artifact TTL/quota by tier and the package-layer/pipGuard
// section (detailed package assertions live in config_packages_test.go).
func TestStorageConfigDefaults(t *testing.T) {
	yamlBytes, err := os.ReadFile("../default.yaml")
	if err != nil {
		t.Fatalf("read default.yaml: %v", err)
	}
	t.Setenv("SANDBOX__DATABASE__DSN", "memory")
	cfg, err := config.Load(yamlBytes)
	if err != nil {
		t.Fatalf("load config: %v", err)
	}
	if !cfg.Workspace.Enabled || cfg.Workspace.Backend != config.WorkspaceBackendPVC {
		t.Fatalf("workspace = %+v, want enabled pvc", cfg.Workspace)
	}
	if cfg.Workspace.VolumePrefix != "sandbox-ws-" || cfg.Workspace.MountPath != "/workspace" {
		t.Fatalf("workspace volume/mount = %+v", cfg.Workspace)
	}
	if cfg.Workspace.TTLSeconds != 30*24*3600 || cfg.Workspace.SweepIntervalSeconds != 900 {
		t.Fatalf("workspace ttl/sweep = %d/%d", cfg.Workspace.TTLSeconds, cfg.Workspace.SweepIntervalSeconds)
	}
	if cfg.Workspace.Quota.FreeBytes != 209715200 || cfg.Workspace.Quota.SVIPBytes != 10737418240 {
		t.Fatalf("workspace quota = %+v", cfg.Workspace.Quota)
	}
	if cfg.Artifacts.TTLByTier["free"] != 604800 || cfg.Artifacts.TTLByTier["vip"] != 2592000 || cfg.Artifacts.TTLByTier["svip"] != 7776000 {
		t.Fatalf("artifact ttlByTier = %+v", cfg.Artifacts.TTLByTier)
	}
	if cfg.Artifacts.QuotaByTier["free"] != 209715200 || cfg.Artifacts.QuotaByTier["svip"] != 10737418240 {
		t.Fatalf("artifact quotaByTier = %+v", cfg.Artifacts.QuotaByTier)
	}
	if cfg.Artifacts.SweepIntervalSeconds != 3600 || !cfg.Artifacts.OrphanDryRun {
		t.Fatalf("artifact sweep = %d dryRun=%v", cfg.Artifacts.SweepIntervalSeconds, cfg.Artifacts.OrphanDryRun)
	}
	if cfg.Packages.LayerVolume != "sandbox-packages" || cfg.Packages.BuilderImage == "" {
		t.Fatalf("packages config = %+v", cfg.Packages)
	}
	if !cfg.PipGuard.Enabled || !cfg.PipGuard.BlockPackageIndexEgress {
		t.Fatalf("pipGuard config = %+v", cfg.PipGuard)
	}
	if cfg.WorkspaceVolumeName(42) != "sandbox-ws-42" {
		t.Fatalf("volume name = %q", cfg.WorkspaceVolumeName(42))
	}
	if cfg.WorkspaceQuotaBytes("svip") != 10737418240 || cfg.ArtifactTTL("vip").Hours() != 720 {
		t.Fatalf("tier helpers: workspace=%d ttl=%v", cfg.WorkspaceQuotaBytes("svip"), cfg.ArtifactTTL("vip"))
	}
}

// TestStorageConfigEnvOverrides pins the SANDBOX__ env mechanism for the new
// sections (no bespoke loader needed).
func TestStorageConfigEnvOverrides(t *testing.T) {
	yamlBytes, err := os.ReadFile("../default.yaml")
	if err != nil {
		t.Fatalf("read default.yaml: %v", err)
	}
	t.Setenv("SANDBOX__DATABASE__DSN", "memory")
	t.Setenv("SANDBOX__WORKSPACE__ENABLED", "false")
	t.Setenv("SANDBOX__WORKSPACE__BACKEND", "host")
	t.Setenv("SANDBOX__WORKSPACE__QUOTA__FREE_BYTES", "1234")
	t.Setenv("SANDBOX__WORKSPACE__TTL_SECONDS", "60")
	t.Setenv("SANDBOX__ARTIFACTS__TTL_BY_TIER__VIP", "42")
	t.Setenv("SANDBOX__ARTIFACTS__QUOTA_BY_TIER__SVIP", "99")
	t.Setenv("SANDBOX__ARTIFACTS__ORPHAN_DRY_RUN", "false")
	t.Setenv("SANDBOX__PIP_GUARD__ENABLED", "false")
	cfg, err := config.Load(yamlBytes)
	if err != nil {
		t.Fatalf("load config: %v", err)
	}
	if cfg.Workspace.Enabled {
		t.Fatal("SANDBOX__WORKSPACE__ENABLED=false was ignored")
	}
	if cfg.Workspace.Backend != config.WorkspaceBackendHost {
		t.Fatalf("workspace backend = %q", cfg.Workspace.Backend)
	}
	if cfg.Workspace.Quota.FreeBytes != 1234 || cfg.Workspace.TTLSeconds != 60 {
		t.Fatalf("workspace env overrides = %+v", cfg.Workspace)
	}
	if cfg.Artifacts.TTLByTier["vip"] != 42 || cfg.Artifacts.QuotaByTier["svip"] != 99 || cfg.Artifacts.OrphanDryRun {
		t.Fatalf("artifact env overrides = ttl=%v quota=%v dryRun=%v",
			cfg.Artifacts.TTLByTier, cfg.Artifacts.QuotaByTier, cfg.Artifacts.OrphanDryRun)
	}
	if cfg.PipGuard.Enabled {
		t.Fatal("SANDBOX__PIP_GUARD__ENABLED=false was ignored")
	}
	if err := config.Validate(cfg); err != nil {
		t.Fatalf("validate: %v", err)
	}
}

// TestValidateWorkspaceDefaults checks the "disabled behavior is not
// broken" constraint: Validate fills storage defaults without requiring any of
// the new sections.
func TestValidateWorkspaceDefaults(t *testing.T) {
	cfg := &config.Config{
		Database:  config.DatabaseConfig{DSN: "memory"},
		Server:    config.ServerConfig{Port: 8017},
		Runtime:   config.RuntimeConfig{Type: config.RuntimeOpenSandbox, Image: "python:3.12", OpenSandbox: config.OpenSandboxConfig{LifecycleBaseURL: "http://localhost:8080/v1"}},
		Lease:     config.LeaseConfig{TTLSeconds: 1800, MaxPerUID: 3},
		Admission: config.AdmissionConfig{MaxConcurrent: 1, MaxPerUID: 1},
		Execution: config.ExecutionConfig{MaxTimeoutMS: 1000},
		Sweeper:   config.SweeperConfig{IntervalMS: 1000},
		Network:   config.NetworkConfig{EgressDefaultAction: "deny"},
		Artifacts: config.ArtifactsConfig{Store: "minio"},
		Minio:     config.MinioConfig{Endpoint: "localhost:9000", Bucket: "sandbox-artifacts"},
	}
	if err := config.Validate(cfg); err != nil {
		t.Fatalf("validate minimal config: %v", err)
	}
	if cfg.Workspace.Enabled {
		t.Fatal("workspace must stay disabled when not configured")
	}
	if cfg.Workspace.Backend != config.WorkspaceBackendPVC || cfg.Workspace.VolumePrefix != "sandbox-ws-" || cfg.Workspace.MountPath != "/workspace" {
		t.Fatalf("normalized workspace = %+v", cfg.Workspace)
	}
	if cfg.Workspace.TTLSeconds != 30*24*3600 || cfg.Workspace.SweepIntervalSeconds != 900 {
		t.Fatalf("normalized workspace ttl = %+v", cfg.Workspace)
	}
	if cfg.Artifacts.SweepIntervalSeconds != 3600 {
		t.Fatalf("normalized artifact sweep = %d", cfg.Artifacts.SweepIntervalSeconds)
	}
	if cfg.WorkspaceQuotaBytes("free") != 0 || cfg.ArtifactQuotaBytes("free") != 0 {
		t.Fatalf("unconfigured quotas must stay unlimited, got %d/%d", cfg.WorkspaceQuotaBytes("free"), cfg.ArtifactQuotaBytes("free"))
	}
}

func TestProductionConfigRejectsFakeBackends(t *testing.T) {
	data, err := os.ReadFile("../default.yaml")
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("SANDBOX__DATABASE__DSN", "memory")
	cfg, err := config.Load(data)
	if err != nil {
		t.Fatal(err)
	}
	cfg.Runtime.Type = "fake"
	if err := config.Validate(cfg); err == nil {
		t.Fatal("fake runtime must be rejected")
	}
	cfg.Runtime.Type = config.RuntimeOpenSandbox
	cfg.Artifacts.Store = "fake"
	if err := config.Validate(cfg); err == nil {
		t.Fatal("fake artifact store must be rejected")
	}
}
