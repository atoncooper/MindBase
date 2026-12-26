package tests

import (
	"app-sandbox/tests/testutil/fakeruntime"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"app-sandbox/internal/config"
	"app-sandbox/internal/model"
	"app-sandbox/internal/repo"
	"app-sandbox/internal/runtime"
	. "app-sandbox/internal/service"
)

// Package-layer tests (app-go/app-sandbox/README.md): spec validation, the
// resolve/install job lifecycle against a scripted fake runtime, layer
// activation/rollback and the lease spec-hash coupling. No external network.

func enablePackagesConfig(cfg *config.Config, _ *fakeruntime.Fake) {
	cfg.Packages.Enabled = true
	cfg.Packages.LayerVolume = "sandbox-packages"
	cfg.Packages.MountPath = "/opt/sandbox-packages"
	cfg.Packages.BuilderImage = "python:3.12"
	cfg.Packages.PipIndexURL = "https://mirror.example/simple"
	cfg.Packages.MaxLayerBytes = 1 << 20
	cfg.Packages.BuilderTimeoutSeconds = 30
	cfg.Packages.WorkerCount = 1
	cfg.PipGuard.Enabled = true
	cfg.PipGuard.BlockPackageIndexEgress = true
	cfg.Runtime.Volumes.PackageLayer = true

	cfg.Workspace.Enabled = true
	cfg.Workspace.Backend = config.WorkspaceBackendPVC
	cfg.Workspace.VolumePrefix = "sandbox-ws-"
	cfg.Workspace.TTLSeconds = 3600
}

// packageFakeOptions scripts the builder exec steps: pip --dry-run, pip
// --target, pip list, du -sb. The pip --report JSON is served via DownloadFile.
func packageFakeOptions(du string, installExit int) fakeruntime.FakeOptions {
	report := map[string]any{
		"version": "1",
		"install": []map[string]any{
			{"metadata": map[string]string{"name": "requests", "version": "2.32.3"}},
			{"metadata": map[string]string{"name": "urllib3", "version": "2.2.1"}},
		},
		"environment": map[string]string{"python_version": "3.12"},
	}
	reportBytes, err := json.Marshal(report)
	if err != nil {
		panic(err)
	}
	pipList, err := json.Marshal([]map[string]string{
		{"name": "requests", "version": "2.32.3"},
		{"name": "urllib3", "version": "2.2.1"},
		{"name": "pandas", "version": "2.2.2"},
	})
	if err != nil {
		panic(err)
	}
	execFn := func(_ context.Context, req runtime.ExecRequest) (*runtime.ExecResult, error) {
		switch {
		case strings.Contains(req.Code, "nohup"):
			// async builder runner start: return the mocked pid immediately
			return &runtime.ExecResult{ExitCode: 0, Stdout: "12345\n"}, nil
		case strings.Contains(req.Code, "if [ -f"):
			// async builder runner poll: already finished
			if installExit != 0 {
				return &runtime.ExecResult{ExitCode: 0, Stdout: "ERROR: No matching distribution found for nope\n__EXIT__" + fmt.Sprintf("%d", installExit) + "\n"}, nil
			}
			return &runtime.ExecResult{ExitCode: 0, Stdout: "Successfully installed requests-2.32.3\n__EXIT__0\n"}, nil
		case strings.Contains(req.Code, "dist-info"):
			return &runtime.ExecResult{ExitCode: 0, Stdout: `{"requests":{"version":"2.32.3","size_bytes":1200},"urllib3":{"version":"2.2.1","size_bytes":300},"pandas":{"version":"2.2.2","size_bytes":5000}}`}, nil
		case strings.Contains(req.Code, "--report"):
			return &runtime.ExecResult{ExitCode: 0, Stdout: "Would install requests-2.32.3 urllib3-2.2.1\n"}, nil
		case strings.Contains(req.Code, "--target"):
			if installExit != 0 {
				return &runtime.ExecResult{ExitCode: installExit, Stderr: "ERROR: No matching distribution found for nope\n"}, nil
			}
			return &runtime.ExecResult{ExitCode: 0, Stdout: "Successfully installed requests-2.32.3\n"}, nil
		case strings.Contains(req.Code, "pip list --format=json"):
			return &runtime.ExecResult{ExitCode: 0, Stdout: string(pipList)}, nil
		case strings.Contains(req.Code, "du -sb"):
			return &runtime.ExecResult{ExitCode: 0, Stdout: du + "\t/opt/sandbox-packages\n"}, nil
		default:
			return &runtime.ExecResult{ExitCode: 0}, nil
		}
	}
	return fakeruntime.FakeOptions{ExecFn: execFn, Files: map[string][]byte{"/tmp/report.json": reportBytes}, WriteOK: true}
}

// waitBuild polls until the job reaches published/failed.
func (e *testEnv) waitBuild(t *testing.T, id string) *model.SandboxPackageBuild {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		build, err := e.store.GetBuild(context.Background(), id)
		if err == nil && model.IsPackageTerminal(build.Status) {
			return build
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("package job %s did not finish in time", id)
	return nil
}

func TestValidatePackageSpecs(t *testing.T) {
	valid, err := ValidatePackageSpecs([]string{" requests==2.32.3 ", "", "pandas>=2,<3", "python-docx[compat]==1.1.0"})
	if err != nil {
		t.Fatalf("valid specs rejected: %v", err)
	}
	if len(valid) != 3 || valid[0] != "requests==2.32.3" {
		t.Fatalf("cleaned specs = %v", valid)
	}
	if _, err := ValidatePackageSpecs(nil); err == nil {
		t.Fatal("empty specs must be rejected")
	}
	if _, err := ValidatePackageSpecs([]string{"  "}); err == nil {
		t.Fatal("blank specs must be rejected")
	}
	if _, err := ValidatePackageSpecs([]string{"-r requirements.txt"}); err == nil {
		t.Fatal("leading - must be rejected")
	}
	if _, err := ValidatePackageSpecs([]string{"requests; rm -rf /"}); err == nil {
		t.Fatal("shell metacharacters must be rejected")
	}
	if _, err := ValidatePackageSpecs([]string{"requests\nREADME"}); err == nil {
		t.Fatal("control characters must be rejected")
	}
	if _, err := ValidatePackageSpecs([]string{strings.Repeat("a", 201)}); err == nil {
		t.Fatal("specs over 200 chars must be rejected")
	}
	many := make([]string, 31)
	for i := range many {
		many[i] = "pkg" + string(rune('a'+i%26)) + string(rune('a'+i/26))
	}
	if _, err := ValidatePackageSpecs(many); err == nil {
		t.Fatal("more than 30 specs must be rejected")
	}
	if _, err := ValidatePythonVersion("3.12.1"); err != nil {
		t.Fatalf("valid python version rejected: %v", err)
	}
	if _, err := ValidatePythonVersion("3.12; rm -rf /"); err == nil {
		t.Fatal("invalid python version must be rejected")
	}
}

func TestPackageResolveJobLifecycle(t *testing.T) {
	env := newTestEnv(t, packageFakeOptions("0", 0), enablePackagesConfig)
	ctx := context.Background()
	build, err := env.packages.StartResolve(ctx, []string{"requests==2.32.3"}, "3.12", "ops", "req-resolve-1")
	if err != nil {
		t.Fatalf("start resolve: %v", err)
	}
	done := env.waitBuild(t, build.ID)
	if done.Status != model.PackageStatusPublished {
		t.Fatalf("resolve status = %s error=%s log=%s", done.Status, done.Error, done.LogText)
	}
	if done.Kind != model.PackageKindResolve {
		t.Fatalf("kind = %s", done.Kind)
	}
	if !strings.Contains(done.LogText, "依赖解析") || !strings.Contains(done.LogText, "mirror.example") {
		t.Fatalf("build log lacks the resolve steps: %s", done.LogText)
	}
	tree, err := DecodeResolvedTree(done.ResolvedJSON)
	if err != nil {
		t.Fatalf("decode resolved: %v", err)
	}
	if len(tree.Packages) != 2 || tree.Python != "3.12" {
		t.Fatalf("resolved tree = %+v", tree)
	}
	if done.VolumeSubpath != "" {
		t.Fatalf("resolve must not own a layer subpath: %q", done.VolumeSubpath)
	}
	if _, err := env.store.GetActiveLayer(ctx); !errors.Is(err, repo.ErrNotFound) {
		t.Fatalf("resolve must not activate a layer: %v", err)
	}
	// Builder sandbox is ephemeral: purpose=package-build, an ephemeral
	// /workspace volume only (no package layer, no user workspace) and
	// allow-all egress, then deleted.
	if count := env.rt.SandboxCount(); count != 0 {
		t.Fatalf("builder sandbox leaked: %d alive", count)
	}
	specs := env.rt.CreatedSpecs()
	if len(specs) != 1 {
		t.Fatalf("created specs = %d, want 1 builder", len(specs))
	}
	if specs[0].Purpose != PurposePackageBuild {
		t.Fatalf("builder purpose = %q", specs[0].Purpose)
	}
	for _, volume := range specs[0].Volumes {
		if volume.MountPath == env.cfg.PackageLayerMountPath() || volume.ClaimName == env.cfg.Packages.LayerVolume {
			t.Fatalf("resolve builder must not mount the package layer: %+v", specs[0].Volumes)
		}
	}
	if specs[0].NetworkPolicy == nil || specs[0].NetworkPolicy.DefaultAction != "allow" {
		t.Fatalf("builder egress = %+v, want allow-all", specs[0].NetworkPolicy)
	}
	// Audit trail: package.resolve with the admin request id.
	audits, err := env.store.ListAuditByUID(ctx, 0, 50)
	if err != nil {
		t.Fatalf("list audits: %v", err)
	}
	found := false
	for _, audit := range audits {
		if audit.Action == model.AuditPackageResolve && audit.RequestID == "req-resolve-1" {
			found = true
		}
	}
	if !found {
		t.Fatal("package.resolve audit row missing")
	}
}

func TestPackageInstallActivationAndRollback(t *testing.T) {
	env := newTestEnv(t, packageFakeOptions("1048576", 0), enablePackagesConfig)
	ctx := context.Background()

	// Baseline: no layer yet -> user sandbox hash without the package mount.
	first, err := env.leases.Acquire(ctx, LeaseRequest{UID: 7, ProjectID: "p1", Purpose: "academic"})
	if err != nil {
		t.Fatalf("baseline acquire: %v", err)
	}
	baselineHash := first.SpecHash
	baselineSpecs := env.rt.CreatedSpecs()
	if len(baselineSpecs) != 1 || len(baselineSpecs[0].Volumes) != 1 {
		t.Fatalf("baseline sandbox mounts = %+v, want workspace only", baselineSpecs)
	}

	buildA, err := env.packages.StartInstall(ctx, []string{"requests==2.32.3"}, "first layer", "ops", "req-install-a")
	if err != nil {
		t.Fatalf("start install A: %v", err)
	}
	doneA := env.waitBuild(t, buildA.ID)
	if doneA.Status != model.PackageStatusPublished {
		t.Fatalf("install A status = %s error=%s log=%s", doneA.Status, doneA.Error, doneA.LogText)
	}
	subPathA := "v-" + buildA.ID
	if doneA.VolumeSubpath != subPathA {
		t.Fatalf("volume_subpath = %q, want %q", doneA.VolumeSubpath, subPathA)
	}
	layer, err := env.store.GetActiveLayer(ctx)
	if err != nil {
		t.Fatalf("get active layer: %v", err)
	}
	if layer.ActiveBuildID != buildA.ID || layer.ActiveSubPath != subPathA {
		t.Fatalf("active layer = %+v", layer)
	}
	if layer.TotalSizeBytes != 1048576 {
		t.Fatalf("layer total size = %d, want du value", layer.TotalSizeBytes)
	}
	installed, err := env.store.ListInstalledPackages(ctx)
	if err != nil || len(installed) != 3 {
		t.Fatalf("installed packages = %v err=%v", installed, err)
	}
	if installed[0].BuildID != buildA.ID || installed[0].Source != "pip" {
		t.Fatalf("installed row = %+v", installed[0])
	}
	if installed[0].SizeBytes == 0 {
		t.Fatalf("installed row has no per-package size: %+v", installed[0])
	}
	if !strings.Contains(layer.PackagesJSON, "size_bytes") || strings.Contains(layer.PackagesJSON, `"size_bytes":0`) {
		t.Fatalf("active layer manifest lacks per-package sizes: %s", layer.PackagesJSON)
	}
	if count := env.rt.SandboxCount(); count != 1 {
		t.Fatalf("sandbox count = %d, want only the baseline lease", count)
	}
	// Install builder spec: purpose package-build, an ephemeral /workspace
	// volume plus exactly one RW layer mount.
	allSpecs := env.rt.CreatedSpecs()
	installer := allSpecs[len(allSpecs)-1]
	if installer.Purpose != PurposePackageBuild {
		t.Fatalf("install builder spec = %+v", installer)
	}
	var mount *runtime.VolumeMount
	for i := range installer.Volumes {
		if installer.Volumes[i].ClaimName == "sandbox-packages" {
			mount = &installer.Volumes[i]
		}
	}
	if mount == nil {
		t.Fatalf("install builder has no package layer mount: %+v", installer.Volumes)
	}
	if mount.SubPath != subPathA || mount.ReadOnly || mount.MountPath != "/opt/sandbox-packages" {
		t.Fatalf("install mount = %+v", *mount)
	}

	// A new lease mounts the layer read-only + PYTHONPATH; the hash changed.
	second, err := env.leases.Acquire(ctx, LeaseRequest{UID: 7, ProjectID: "p1", Purpose: "academic"})
	if err != nil {
		t.Fatalf("acquire after install: %v", err)
	}
	if second.SpecHash == baselineHash {
		t.Fatal("layer activation must change the lease spec hash")
	}
	hashA := second.SpecHash
	userSpecs := env.rt.CreatedSpecs()
	userSandbox := userSpecs[len(userSpecs)-1]
	if len(userSandbox.Volumes) != 2 {
		t.Fatalf("user sandbox mounts = %+v, want workspace + layer", userSandbox.Volumes)
	}
	var layerMount *runtime.VolumeMount
	for i := range userSandbox.Volumes {
		if userSandbox.Volumes[i].Name == "packages" {
			layerMount = &userSandbox.Volumes[i]
		}
	}
	if layerMount == nil {
		t.Fatalf("package layer mount missing: %+v", userSandbox.Volumes)
	}
	if !layerMount.ReadOnly || layerMount.SubPath != subPathA || layerMount.MountPath != "/opt/sandbox-packages" {
		t.Fatalf("layer mount = %+v", layerMount)
	}
	if userSandbox.Env["PYTHONPATH"] != "/opt/sandbox-packages" {
		t.Fatalf("PYTHONPATH env = %v", userSandbox.Env)
	}
	// Egress deny rules for the package indexes are applied to user sandboxes.
	if userSandbox.NetworkPolicy == nil {
		t.Fatal("user sandbox has no network policy")
	}
	denied := map[string]bool{}
	for _, rule := range userSandbox.NetworkPolicy.Egress {
		if rule.Action == "deny" {
			denied[rule.Target] = true
		}
	}
	for _, target := range []string{"pypi.org", "files.pythonhosted.org", "registry.npmjs.org"} {
		if !denied[target] {
			t.Fatalf("missing egress deny for %s: %+v", target, userSandbox.NetworkPolicy.Egress)
		}
	}

	// Second build with a different spec activates a new subPath.
	buildB, err := env.packages.StartInstall(ctx, []string{"pandas==2.2.2"}, "", "ops", "req-install-b")
	if err != nil {
		t.Fatalf("start install B: %v", err)
	}
	doneB := env.waitBuild(t, buildB.ID)
	if doneB.Status != model.PackageStatusPublished {
		t.Fatalf("install B status = %s error=%s", doneB.Status, doneB.Error)
	}
	third, err := env.leases.Acquire(ctx, LeaseRequest{UID: 7, ProjectID: "p1", Purpose: "academic"})
	if err != nil {
		t.Fatalf("acquire after install B: %v", err)
	}
	if third.SpecHash == hashA || third.ID == second.ID {
		t.Fatal("a new layer version must not reuse the previous sandbox")
	}

	// Rollback re-activates build A: same identity as the first layer lease.
	if _, err := env.packages.Rollback(ctx, buildA.ID, "ops", "req-rollback"); err != nil {
		t.Fatalf("rollback: %v", err)
	}
	rolled, err := env.store.GetActiveLayer(ctx)
	if err != nil || rolled.ActiveBuildID != buildA.ID || rolled.ActiveSubPath != subPathA {
		t.Fatalf("rolled back layer = %+v err=%v", rolled, err)
	}
	rolledInstalled, err := env.store.ListInstalledPackages(ctx)
	if err != nil || len(rolledInstalled) != 3 || rolledInstalled[0].BuildID != buildA.ID {
		t.Fatalf("installed after rollback = %v err=%v", rolledInstalled, err)
	}
	fourth, err := env.leases.Acquire(ctx, LeaseRequest{UID: 7, ProjectID: "p1", Purpose: "academic"})
	if err != nil {
		t.Fatalf("acquire after rollback: %v", err)
	}
	if fourth.SpecHash != hashA {
		t.Fatalf("rollback hash = %q, want the previous layer identity %q", fourth.SpecHash, hashA)
	}
	if fourth.ID != second.ID {
		t.Fatalf("the layer-A lease was reusable after rollback: got %s want %s", fourth.ID, second.ID)
	}
	// Rollback validation: unknown build / resolve build.
	resolve, err := env.packages.StartResolve(ctx, []string{"requests"}, "", "ops", "req-r")
	if err != nil {
		t.Fatalf("resolve for rollback validation: %v", err)
	}
	if done := env.waitBuild(t, resolve.ID); done.Status != model.PackageStatusPublished {
		t.Fatalf("resolve status = %s", done.Status)
	}
	if _, err := env.packages.Rollback(ctx, resolve.ID, "ops", "req-rollback-bad"); !errors.Is(err, ErrBuildNotPublished) {
		t.Fatalf("rollback resolve job error = %v, want ErrBuildNotPublished", err)
	}
	if _, err := env.packages.Rollback(ctx, "missing-build", "ops", "req-rollback-missing"); !errors.Is(err, ErrPackageJobNotFound) {
		t.Fatalf("rollback unknown build error = %v, want ErrPackageJobNotFound", err)
	}
}

func TestPackageInstallFailureCleansUp(t *testing.T) {
	env := newTestEnv(t, packageFakeOptions("4096", 1), enablePackagesConfig)
	ctx := context.Background()
	build, err := env.packages.StartInstall(ctx, []string{"nope==9.9.9"}, "", "ops", "req-fail")
	if err != nil {
		t.Fatalf("start install: %v", err)
	}
	done := env.waitBuild(t, build.ID)
	if done.Status != model.PackageStatusFailed {
		t.Fatalf("status = %s, want failed", done.Status)
	}
	if !strings.Contains(done.Error, "安装依赖失败") {
		t.Fatalf("failure error = %q", done.Error)
	}
	if !strings.Contains(done.LogText, "No matching distribution") {
		t.Fatalf("failure log lacks pip stderr: %s", done.LogText)
	}
	if _, err := env.store.GetActiveLayer(ctx); !errors.Is(err, repo.ErrNotFound) {
		t.Fatalf("failed install must not activate a layer: %v", err)
	}
	// Builder + cleanup helper are both deleted (cleanup is best-effort and
	// may settle a moment after the job row reaches the failed state).
	deadline := time.Now().Add(3 * time.Second)
	for env.rt.SandboxCount() != 0 && time.Now().Before(deadline) {
		time.Sleep(20 * time.Millisecond)
	}
	if count := env.rt.SandboxCount(); count != 0 {
		t.Fatalf("builder/cleanup sandboxes leaked: %d", count)
	}
}

func TestPackageRestartMarksStaleJobsFailed(t *testing.T) {
	env := newTestEnv(t, packageFakeOptions("0", 0), enablePackagesConfig)
	ctx := context.Background()
	stale := &model.SandboxPackageBuild{
		ID: "stale-job", Kind: model.PackageKindInstall, SpecsJSON: "[\"requests\"]",
		Status: model.PackageStatusQueued, Stage: "queued", CreatedAt: time.Now().UTC(),
	}
	if err := env.store.CreateBuild(ctx, stale); err != nil {
		t.Fatalf("seed stale job: %v", err)
	}
	restarted := NewPackageService(PackageDeps{
		Config: env.cfg, Runtime: env.rt, Packages: env.store, Events: env.store, Audit: env.store, Metrics: env.metrics,
	})
	restarted.Start(ctx)
	defer restarted.Shutdown(ctx)
	done := env.waitBuild(t, "stale-job")
	if done.Status != model.PackageStatusFailed {
		t.Fatalf("stale job status = %s, want failed", done.Status)
	}
	if !strings.Contains(done.Error, "重启") {
		t.Fatalf("stale job error = %q, want a restart explanation", done.Error)
	}
}

func TestPackageEgressDenyToggle(t *testing.T) {
	env := newTestEnv(t, packageFakeOptions("0", 0), func(cfg *config.Config, rt *fakeruntime.Fake) {
		enablePackagesConfig(cfg, rt)
		cfg.PipGuard.BlockPackageIndexEgress = false
	})
	if _, err := env.leases.Acquire(context.Background(), LeaseRequest{UID: 9, ProjectID: "p1", Purpose: "academic"}); err != nil {
		t.Fatalf("acquire: %v", err)
	}
	specs := env.rt.CreatedSpecs()
	policy := specs[len(specs)-1].NetworkPolicy
	if policy == nil {
		t.Fatal("missing network policy")
	}
	for _, rule := range policy.Egress {
		if rule.Action == "deny" {
			t.Fatalf("egress deny present while pipGuard.blockPackageIndexEgress=false: %+v", policy.Egress)
		}
	}
}

func TestPackageInstallEnforcesMaxLayerBytes(t *testing.T) {
	env := newTestEnv(t, packageFakeOptions("2097152", 0), enablePackagesConfig)
	build, err := env.packages.StartInstall(context.Background(), []string{"requests"}, "", "ops", "req-too-big")
	if err != nil {
		t.Fatalf("start install: %v", err)
	}
	done := env.waitBuild(t, build.ID)
	if done.Status != model.PackageStatusFailed {
		t.Fatalf("status = %s, want failed", done.Status)
	}
	if !strings.Contains(done.Error, "超过上限") {
		t.Fatalf("error = %q, want the layer-size cap message", done.Error)
	}
	if _, err := env.store.GetActiveLayer(context.Background()); !errors.Is(err, repo.ErrNotFound) {
		t.Fatalf("over-limit install must not activate a layer: %v", err)
	}
}

func TestPackageLogsRedactIndexCredentials(t *testing.T) {
	env := newTestEnv(t, packageFakeOptions("1024", 0), func(cfg *config.Config, rt *fakeruntime.Fake) {
		enablePackagesConfig(cfg, rt)
		cfg.Packages.PipIndexURL = "https://build:supersecret@mirror.example/simple"
	})
	build, err := env.packages.StartResolve(context.Background(), []string{"requests"}, "", "ops", "req-redact")
	if err != nil {
		t.Fatalf("start resolve: %v", err)
	}
	done := env.waitBuild(t, build.ID)
	if done.Status != model.PackageStatusPublished {
		t.Fatalf("status = %s error=%s", done.Status, done.Error)
	}
	if strings.Contains(done.LogText, "supersecret") {
		t.Fatalf("build log leaked the index credential: %s", done.LogText)
	}
	if !strings.Contains(done.LogText, "mirror.example") {
		t.Fatalf("build log lost the index host: %s", done.LogText)
	}
}

// TestPackageInstallInheritsExistingLayer pins the additive model: installing B
// after A copies A's active subPath into the new layer (packages-old mount) so A's
// packages stay installed instead of silently disappearing.
func TestPackageInstallInheritsExistingLayer(t *testing.T) {
	env := newTestEnv(t, packageFakeOptions("4096", 0), enablePackagesConfig)
	ctx := context.Background()
	buildA, err := env.packages.StartInstall(ctx, []string{"requests"}, "", "ops", "req-add-a")
	if err != nil {
		t.Fatalf("start install A: %v", err)
	}
	if done := env.waitBuild(t, buildA.ID); done.Status != model.PackageStatusPublished {
		t.Fatalf("install A status = %s error=%s", done.Status, done.Error)
	}
	buildB, err := env.packages.StartInstall(ctx, []string{"urllib3"}, "", "ops", "req-add-b")
	if err != nil {
		t.Fatalf("start install B: %v", err)
	}
	done := env.waitBuild(t, buildB.ID)
	if done.Status != model.PackageStatusPublished {
		t.Fatalf("install B status = %s error=%s log=%s", done.Status, done.Error, done.LogText)
	}
	if !strings.Contains(done.LogText, "继承现有包层") {
		t.Fatalf("install B log lacks inheritance: %s", done.LogText)
	}
	specs := env.rt.CreatedSpecs()
	var second *runtime.CreateSpec
	count := 0
	for i := range specs {
		if specs[i].Purpose == PurposePackageBuild {
			count++
			if count == 2 {
				second = &specs[i]
			}
		}
	}
	if second == nil {
		t.Fatalf("second builder spec not found (%d builds)", count)
	}
	var inherited *runtime.VolumeMount
	for i := range second.Volumes {
		if second.Volumes[i].Name == "packages-old" {
			inherited = &second.Volumes[i]
		}
	}
	if inherited == nil || inherited.SubPath != "v-"+buildA.ID || !inherited.ReadOnly {
		t.Fatalf("second builder does not mount the previous layer read-only: %+v", second.Volumes)
	}
	layer, err := env.store.GetActiveLayer(ctx)
	if err != nil || layer.ActiveBuildID != buildB.ID || layer.ActiveSubPath != "v-"+buildB.ID {
		t.Fatalf("active layer after B = %+v err=%v", layer, err)
	}
	installed, err := env.store.ListInstalledPackages(ctx)
	if err != nil || len(installed) != 3 {
		t.Fatalf("installed after B = %v err=%v", installed, err)
	}
}
