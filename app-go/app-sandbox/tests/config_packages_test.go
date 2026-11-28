package tests

import (
	"os"
	"testing"

	"app-sandbox/internal/config"
)

// Package-layer config tests (docs/smart-sandbox.md §7): shipped defaults, the
// SANDBOX__ env mechanism and Validate's additive defaults. Disabled behavior
// stays non-breaking.

func TestPackagesConfigDefaults(t *testing.T) {
	yamlBytes, err := os.ReadFile("../default.yaml")
	if err != nil {
		t.Fatalf("read default.yaml: %v", err)
	}
	t.Setenv("SANDBOX__DATABASE__DSN", "memory")
	cfg, err := config.Load(yamlBytes)
	if err != nil {
		t.Fatalf("load config: %v", err)
	}
	if !cfg.Packages.Enabled {
		t.Fatal("packages.enabled default must be true")
	}
	if cfg.Packages.LayerVolume != "sandbox-packages" || cfg.Packages.MountPath != "/opt/sandbox-packages" {
		t.Fatalf("package volume/mount = %+v", cfg.Packages)
	}
	if cfg.Packages.BuilderImage != "python:3.12" || cfg.Packages.PipIndexURL == "" {
		t.Fatalf("builder config = %+v", cfg.Packages)
	}
	if cfg.Packages.MaxLayerBytes != 2147483648 || cfg.Packages.BuilderTimeoutSeconds != 600 || cfg.Packages.WorkerCount != 2 {
		t.Fatalf("package limits = %+v", cfg.Packages)
	}
	if cfg.Packages.ModuleAliases["docx"] != "python-docx" || cfg.Packages.ModuleAliases["PIL"] != "pillow" {
		t.Fatalf("moduleAliases = %+v", cfg.Packages.ModuleAliases)
	}
	aliases := cfg.PackageModuleAliases()
	if aliases["docx"] != "python-docx" || aliases["pil"] != "pillow" || aliases["cv2"] != "opencv-python" {
		t.Fatalf("merged aliases = %+v", aliases)
	}
	if cfg.PackageLayerMountPath() != "/opt/sandbox-packages" {
		t.Fatalf("mount path helper = %q", cfg.PackageLayerMountPath())
	}
	if cfg.PackageBuilderTimeout().Minutes() != 10 {
		t.Fatalf("builder timeout = %v", cfg.PackageBuilderTimeout())
	}
	if cfg.PackageWorkerCount() != 2 {
		t.Fatalf("worker count = %d", cfg.PackageWorkerCount())
	}
	if !cfg.Runtime.Volumes.PackageLayer {
		t.Fatal("runtime.volumes.packageLayer must default to true")
	}
}

func TestPackagesConfigEnvOverrides(t *testing.T) {
	yamlBytes, err := os.ReadFile("../default.yaml")
	if err != nil {
		t.Fatalf("read default.yaml: %v", err)
	}
	t.Setenv("SANDBOX__DATABASE__DSN", "memory")
	t.Setenv("SANDBOX__PACKAGES__ENABLED", "false")
	t.Setenv("SANDBOX__PACKAGES__LAYER_VOLUME", "custom-packages")
	t.Setenv("SANDBOX__PACKAGES__MOUNT_PATH", "/opt/custom-packages")
	t.Setenv("SANDBOX__PACKAGES__BUILDER_IMAGE", "python:3.11")
	t.Setenv("SANDBOX__PACKAGES__PIP_INDEX_URL", "https://mirror.internal/simple")
	t.Setenv("SANDBOX__PACKAGES__MAX_LAYER_BYTES", "1234")
	t.Setenv("SANDBOX__PACKAGES__BUILDER_TIMEOUT_SECONDS", "42")
	t.Setenv("SANDBOX__PACKAGES__WORKER_COUNT", "3")
	t.Setenv("SANDBOX__PACKAGES__MODULE_ALIASES", "docx=python-docx,mymod=my-dist")
	t.Setenv("SANDBOX__PIP_GUARD__ENABLED", "false")
	t.Setenv("SANDBOX__PIP_GUARD__BLOCK_PACKAGE_INDEX_EGRESS", "false")
	t.Setenv("SANDBOX__RUNTIME__VOLUMES__PACKAGE_LAYER", "false")
	cfg, err := config.Load(yamlBytes)
	if err != nil {
		t.Fatalf("load config: %v", err)
	}
	if cfg.Packages.Enabled {
		t.Fatal("SANDBOX__PACKAGES__ENABLED=false ignored")
	}
	if cfg.Packages.LayerVolume != "custom-packages" || cfg.Packages.MountPath != "/opt/custom-packages" {
		t.Fatalf("volume/mount overrides = %+v", cfg.Packages)
	}
	if cfg.Packages.BuilderImage != "python:3.11" || cfg.Packages.PipIndexURL != "https://mirror.internal/simple" {
		t.Fatalf("builder overrides = %+v", cfg.Packages)
	}
	if cfg.Packages.MaxLayerBytes != 1234 || cfg.Packages.BuilderTimeoutSeconds != 42 || cfg.Packages.WorkerCount != 3 {
		t.Fatalf("limit overrides = %+v", cfg.Packages)
	}
	if cfg.Packages.ModuleAliases["mymod"] != "my-dist" || cfg.Packages.ModuleAliases["docx"] != "python-docx" {
		t.Fatalf("alias override = %+v", cfg.Packages.ModuleAliases)
	}
	if cfg.PipGuard.Enabled || cfg.PipGuard.BlockPackageIndexEgress {
		t.Fatalf("pipGuard overrides = %+v", cfg.PipGuard)
	}
	if cfg.Runtime.Volumes.PackageLayer {
		t.Fatal("SANDBOX__RUNTIME__VOLUMES__PACKAGE_LAYER=false ignored")
	}
	if cfg.PackageLayerMountPath() != "/opt/custom-packages" {
		t.Fatalf("mount path helper = %q", cfg.PackageLayerMountPath())
	}
	if cfg.PackageWorkerCount() != 3 {
		t.Fatalf("worker count = %d", cfg.PackageWorkerCount())
	}
	if err := config.Validate(cfg); err != nil {
		t.Fatalf("validate: %v", err)
	}
}

func TestValidatePackagesDefaults(t *testing.T) {
	cfg := &config.Config{
		Database:  config.DatabaseConfig{DSN: "memory"},
		Server:    config.ServerConfig{Port: 8017},
		Runtime:   config.RuntimeConfig{Type: config.RuntimeFake, Image: "python:3.12"},
		Lease:     config.LeaseConfig{TTLSeconds: 1800, MaxPerUID: 3},
		Admission: config.AdmissionConfig{MaxConcurrent: 1, MaxPerUID: 1},
		Execution: config.ExecutionConfig{MaxTimeoutMS: 1000},
		Sweeper:   config.SweeperConfig{IntervalMS: 1000},
		Network:   config.NetworkConfig{EgressDefaultAction: "deny"},
		Artifacts: config.ArtifactsConfig{Store: "fake"},
	}
	if err := config.Validate(cfg); err != nil {
		t.Fatalf("validate minimal config: %v", err)
	}
	if cfg.Packages.Enabled {
		t.Fatal("packages must stay disabled when not configured")
	}
	if cfg.Packages.LayerVolume != "sandbox-packages" || cfg.Packages.MountPath != "/opt/sandbox-packages" {
		t.Fatalf("normalized package volume = %+v", cfg.Packages)
	}
	if cfg.Packages.BuilderImage != "python:3.12" || cfg.Packages.MaxLayerBytes != 2<<30 {
		t.Fatalf("normalized builder = %+v", cfg.Packages)
	}
	if cfg.PackageBuilderTimeout().Seconds() != 600 || cfg.PackageWorkerCount() != 2 {
		t.Fatalf("normalized builder timeout/workers = %v/%d", cfg.PackageBuilderTimeout(), cfg.PackageWorkerCount())
	}
	// Built-in aliases apply even without the yaml section.
	if cfg.PackageModuleAliases()["yaml"] != "pyyaml" {
		t.Fatalf("built-in aliases missing: %+v", cfg.PackageModuleAliases()["yaml"])
	}
}
