package service

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/url"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode"

	"app-sandbox/internal/config"
	"app-sandbox/internal/infra/metrics"
	"app-sandbox/internal/model"
	"app-sandbox/internal/repo"
	"app-sandbox/internal/runtime"

	"github.com/google/uuid"
)

// Package-layer job engine (app-go/app-sandbox/README.md).
//
// Resolve and install never run in a user sandbox: each job gets an ephemeral
// builder sandbox from the stock builder image (pip present) with allow-all
// egress and, for install, the shared package volume mounted RW at v-<jobID>.
// A successful install writes the layer manifest row and flips the active
// subPath, which is part of the lease spec hash, so new leases pick it up
// while existing leases keep their previous mount until reclaimed.

// PurposePackageBuild marks builder sandboxes (never user-facing).
const PurposePackageBuild = "package-build"

const (
	// PackageLayerMountPath is the in-sandbox package-layer mount point unless
	// config overrides packages.mountPath.
	PackageLayerMountPath = "/opt/sandbox-packages"
	// PackageReportPath is where the resolve dry-run writes its pip report.
	PackageReportPath = "/tmp/report.json"
	maxPackageSpecs   = 30
	maxPackageSpecLen = 200
	maxBuildLogBytes  = 64 << 10
)

// ResolvedPackage is one resolved dependency (build.resolved_json item and
// active-layer manifest item).
type ResolvedPackage struct {
	Name      string `json:"name"`
	Version   string `json:"version"`
	SizeBytes int64  `json:"size_bytes,omitempty"`
	Source    string `json:"source,omitempty"`
}

// ResolvedTree is the resolved dependency tree persisted on a job and in the
// layer manifest. Conflicts is always a (possibly empty) array.
type ResolvedTree struct {
	Packages       []ResolvedPackage `json:"packages"`
	Conflicts      []string          `json:"conflicts"`
	TotalSizeBytes int64             `json:"total_size_bytes"`
	Python         string            `json:"python"`
}

// PackageSnapshot is the GET /internal/admin/packages aggregate.
type PackageSnapshot struct {
	Enabled       bool
	LayerVolume   string
	MaxLayerBytes int64
	Layer         *model.SandboxPackageLayer
	Active        ResolvedTree
	Packages      []model.SandboxPackage
}

// PackageDeps carries the wired dependencies of the package service.
type PackageDeps struct {
	Config   *config.Config
	Runtime  runtime.Runtime
	Packages repo.PackageRepo
	Events   repo.PackageEventRepo
	Audit    repo.AuditRepo
	Metrics  *metrics.Metrics
	Now      func() time.Time
}

// PackageService owns the bounded resolve/install worker pool, the active-layer
// manifest and the admin-facing package views.
type PackageService struct {
	cfg      *config.Config
	rt       runtime.Runtime
	packages repo.PackageRepo
	events   repo.PackageEventRepo
	audit    repo.AuditRepo
	metrics  *metrics.Metrics
	now      func() time.Time

	// installMu serializes install jobs: two builds must never race the single
	// active-layer row (the last writer would silently win).
	installMu sync.Mutex

	// search is the lazily loaded PyPI project index + version cache used by the
	// admin "安装依赖" search box (packages_search.go).
	search packageSearchState

	queue   chan string
	baseCtx context.Context
	cancel  context.CancelFunc
	wg      sync.WaitGroup
}

// NewPackageService wires the package service.
func NewPackageService(d PackageDeps) *PackageService {
	now := d.Now
	if now == nil {
		now = time.Now
	}
	workers := d.Config.PackageWorkerCount()
	return &PackageService{
		cfg:      d.Config,
		rt:       d.Runtime,
		packages: d.Packages,
		events:   d.Events,
		audit:    d.Audit,
		metrics:  d.Metrics,
		now:      now,
		queue:    make(chan string, workers*4+4),
	}
}

// Enabled reports whether admin-provisioned packages are configured.
func (s *PackageService) Enabled() bool {
	return s != nil && s.cfg != nil && s.cfg.Packages.Enabled && s.packages != nil
}

// Start fails stale jobs left by a previous process and launches the workers.
// It is a no-op when packages are disabled (disabled behavior is unchanged).
func (s *PackageService) Start(ctx context.Context) {
	if s == nil || s.packages == nil {
		return
	}
	// Restart recovery runs even when packages are disabled: a leftover
	// queued/running job from a previous process can never finish.
	if n, err := s.packages.MarkStaleBuildsFailed(ctx, s.now(), "sandbox 服务重启，依赖任务中断，请重新提交"); err != nil {
		slog.Warn("[PACKAGES] mark stale builds failed", "err", err)
	} else if n > 0 {
		slog.Info("[PACKAGES] failed stale jobs after restart", "count", n)
	}
	if !s.Enabled() {
		return
	}
	s.baseCtx, s.cancel = context.WithCancel(context.Background())
	for i := 0; i < s.cfg.PackageWorkerCount(); i++ {
		s.wg.Add(1)
		go s.worker()
	}
}

// Shutdown stops the workers and waits for in-flight jobs (bounded by ctx).
func (s *PackageService) Shutdown(ctx context.Context) {
	if s == nil || s.cancel == nil {
		return
	}
	s.cancel()
	done := make(chan struct{})
	go func() { s.wg.Wait(); close(done) }()
	select {
	case <-done:
	case <-ctx.Done():
	}
}

func (s *PackageService) worker() {
	defer s.wg.Done()
	for {
		select {
		case <-s.baseCtx.Done():
			return
		case id := <-s.queue:
			s.process(id)
		}
	}
}

func (s *PackageService) process(id string) {
	ctx, cancel := context.WithTimeout(s.baseCtx, s.cfg.PackageBuilderTimeout()+30*time.Second)
	defer cancel()
	build, err := s.packages.GetBuild(ctx, id)
	if err != nil {
		slog.Warn("[PACKAGES] job row missing", "job", id, "err", err)
		return
	}
	if model.IsPackageTerminal(build.Status) {
		return
	}
	switch build.Kind {
	case model.PackageKindResolve:
		s.runResolve(ctx, build)
	case model.PackageKindInstall:
		s.installMu.Lock()
		s.runInstall(ctx, build)
		s.installMu.Unlock()
	default:
		s.fail(ctx, build, "未知依赖任务类型: "+build.Kind)
	}
}

// ── job entry points (admin API) ─────────────────────────────────────

// StartResolve validates the specs, persists a queued resolve job and enqueues
// it (dry-run dependency resolution, no layer change).
func (s *PackageService) StartResolve(ctx context.Context, specs []string, python, actor, requestID string) (*model.SandboxPackageBuild, error) {
	if !s.Enabled() {
		return nil, ErrPackagesDisabled
	}
	cleaned, err := ValidatePackageSpecs(specs)
	if err != nil {
		return nil, err
	}
	if python, err = ValidatePythonVersion(python); err != nil {
		return nil, err
	}
	return s.startJob(ctx, model.PackageKindResolve, cleaned, python, actor, requestID)
}

// StartInstall validates the specs, persists a queued install job and enqueues
// it (build a new layer, then activate it).
func (s *PackageService) StartInstall(ctx context.Context, specs []string, note, actor, requestID string) (*model.SandboxPackageBuild, error) {
	if !s.Enabled() {
		return nil, ErrPackagesDisabled
	}
	cleaned, err := ValidatePackageSpecs(specs)
	if err != nil {
		return nil, err
	}
	if err := validateNote(note); err != nil {
		return nil, err
	}
	build, err := s.startJob(ctx, model.PackageKindInstall, cleaned, "", actor, requestID)
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(note) != "" {
		s.appendLog(ctx, build, "note: "+strings.TrimSpace(note))
	}
	return build, nil
}

func (s *PackageService) startJob(ctx context.Context, kind string, specs []string, python, actor, requestID string) (*model.SandboxPackageBuild, error) {
	now := s.now()
	specsJSON, err := json.Marshal(specs)
	if err != nil {
		return nil, errValidation("依赖列表格式无效")
	}
	build := &model.SandboxPackageBuild{
		ID:            uuid.NewString(),
		Kind:          kind,
		SpecsJSON:     string(specsJSON),
		Status:        model.PackageStatusQueued,
		Stage:         "queued",
		PythonVersion: python,
		CreatedBy:     truncateText(strings.TrimSpace(actor), 64),
		CreatedAt:     now,
	}
	if err := s.packages.CreateBuild(ctx, build); err != nil {
		return nil, err
	}
	s.appendLog(ctx, build, "job queued: kind="+kind+" specs="+strings.Join(specs, " "))
	s.writeAudit(ctx, auditActionForKind(kind), "queued", "specs="+strings.Join(specs, ","), requestID, 0)
	select {
	case s.queue <- build.ID:
	default:
		s.fail(ctx, build, "依赖任务队列已满，请稍后重试")
		return nil, ErrPackageQueueFull
	}
	return build, nil
}

// Rollback re-activates a published install build. The new subPath is part of
// the lease spec hash, so only new leases mount it (old leases keep theirs
// until their TTL expires).
func (s *PackageService) Rollback(ctx context.Context, buildID, actor, requestID string) (*model.SandboxPackageLayer, error) {
	if !s.Enabled() {
		return nil, ErrPackagesDisabled
	}
	buildID = strings.TrimSpace(buildID)
	if buildID == "" || len(buildID) > 64 {
		return nil, errValidation("build_id 无效")
	}
	build, err := s.packages.GetBuild(ctx, buildID)
	if err != nil {
		if errors.Is(err, repo.ErrNotFound) {
			return nil, ErrPackageJobNotFound
		}
		return nil, err
	}
	if build.Kind != model.PackageKindInstall || build.Status != model.PackageStatusPublished || strings.TrimSpace(build.VolumeSubpath) == "" {
		return nil, ErrBuildNotPublished
	}
	tree, _ := decodeResolvedTree(build.ResolvedJSON)
	now := s.now()
	layer := &model.SandboxPackageLayer{
		ID:             model.PackageLayerRowID,
		ActiveBuildID:  build.ID,
		ActiveSubPath:  build.VolumeSubpath,
		PackagesJSON:   build.ResolvedJSON,
		PythonVersion:  build.PythonVersion,
		SpecsJSON:      build.SpecsJSON,
		TotalSizeBytes: tree.TotalSizeBytes,
		UpdatedAt:      now,
	}
	if err := s.packages.SaveActiveLayer(ctx, layer); err != nil {
		return nil, err
	}
	if err := s.packages.ReplaceInstalledPackages(ctx, installedFromTree(tree, build.ID, now)); err != nil {
		return nil, err
	}
	s.writeAudit(ctx, model.AuditPackageRollback, "activated", "build_id="+build.ID+" subpath="+build.VolumeSubpath, requestID, 0)
	return layer, nil
}

// ActivePackageLayer implements the LeaseManager layer provider: the active
// subPath (v-<buildId>) or false when no layer has been published.
func (s *PackageService) ActivePackageLayer(ctx context.Context) (string, bool) {
	if s == nil || s.packages == nil {
		return "", false
	}
	layer, err := s.packages.GetActiveLayer(ctx)
	if err != nil {
		if !errors.Is(err, repo.ErrNotFound) {
			slog.Warn("[PACKAGES] read active layer failed", "err", err)
		}
		return "", false
	}
	sub := strings.TrimSpace(layer.ActiveSubPath)
	if sub == "" {
		return "", false
	}
	return sub, true
}

// Snapshot aggregates the active layer, its installed packages and the layer
// volume limits for GET /internal/admin/packages.
func (s *PackageService) Snapshot(ctx context.Context) (PackageSnapshot, error) {
	snapshot := PackageSnapshot{}
	if s == nil || s.cfg == nil {
		return snapshot, nil
	}
	snapshot.Enabled = s.cfg.Packages.Enabled
	snapshot.LayerVolume = s.cfg.Packages.LayerVolume
	snapshot.MaxLayerBytes = s.cfg.Packages.MaxLayerBytes
	if s.packages == nil {
		return snapshot, nil
	}
	layer, err := s.packages.GetActiveLayer(ctx)
	if err != nil && !errors.Is(err, repo.ErrNotFound) {
		return snapshot, err
	}
	if err == nil {
		snapshot.Layer = layer
		snapshot.Active, _ = decodeResolvedTree(layer.PackagesJSON)
	}
	packages, err := s.packages.ListInstalledPackages(ctx)
	if err != nil {
		return snapshot, err
	}
	snapshot.Packages = packages
	return snapshot, nil
}

// Events returns the hottest missing-dependency rows (source filter optional).
func (s *PackageService) Events(ctx context.Context, source string, limit int) ([]model.SandboxPackageEvent, error) {
	if s == nil || s.events == nil {
		return []model.SandboxPackageEvent{}, nil
	}
	if source = strings.TrimSpace(source); source != "" && source != model.PackageEventBlockedInstall && source != model.PackageEventImportError {
		return nil, errValidation("source 只能是 blocked_install 或 import_error")
	}
	return s.events.ListPackageEvents(ctx, source, limit)
}

// Jobs returns the most recent build jobs.
func (s *PackageService) Jobs(ctx context.Context, limit int) ([]model.SandboxPackageBuild, error) {
	if s == nil || s.packages == nil {
		return []model.SandboxPackageBuild{}, nil
	}
	return s.packages.ListBuilds(ctx, limit)
}

// Job returns one build job.
func (s *PackageService) Job(ctx context.Context, id string) (*model.SandboxPackageBuild, error) {
	if s == nil || s.packages == nil {
		return nil, ErrPackageJobNotFound
	}
	build, err := s.packages.GetBuild(ctx, id)
	if errors.Is(err, repo.ErrNotFound) {
		return nil, ErrPackageJobNotFound
	}
	return build, err
}

// ── resolve pipeline ─────────────────────────────────────────────────

func (s *PackageService) runResolve(ctx context.Context, build *model.SandboxPackageBuild) {
	timeout := s.cfg.PackageBuilderTimeout()
	s.beginJob(ctx, build, model.PackageStatusResolving, "creating_builder")
	builder, err := s.createBuilder(ctx, build.ID, nil, timeout)
	if err != nil {
		s.fail(ctx, build, "创建构建沙箱失败: "+err.Error())
		return
	}
	defer s.deleteBuilder(ctx, builder.ID)

	s.setStage(ctx, build, "resolving")
	command := s.pipInstallCommand("", true, decodeSpecs(build.SpecsJSON))
	if !s.execBuilderLong(ctx, build, builder.ID, command, timeout, "依赖解析") {
		return
	}

	s.setStage(ctx, build, "downloading_report")
	reportBytes, err := s.rt.DownloadFile(ctx, builder.ID, PackageReportPath, 8<<20)
	if err != nil {
		s.fail(ctx, build, "读取 pip 依赖报告失败: "+err.Error())
		return
	}
	tree, err := parsePipReport(reportBytes)
	if err != nil {
		s.fail(ctx, build, "解析 pip 依赖报告失败: "+err.Error())
		return
	}
	if len(tree.Packages) == 0 {
		s.fail(ctx, build, "依赖解析结果为空（pip --dry-run 未返回任何依赖）")
		return
	}
	if strings.TrimSpace(build.PythonVersion) == "" {
		build.PythonVersion = pythonVersionFromImage(s.cfg.Packages.BuilderImage)
	}
	if tree.Python == "" {
		tree.Python = build.PythonVersion
	}
	build.PythonVersion = tree.Python
	build.ResolvedJSON = mustJSON(tree)
	s.appendLog(ctx, build, fmt.Sprintf("resolved %d packages (python %s)", len(tree.Packages), tree.Python))
	s.finishJob(ctx, build, "done")
}

// ── install pipeline ─────────────────────────────────────────────────

func (s *PackageService) runInstall(ctx context.Context, build *model.SandboxPackageBuild) {
	timeout := s.cfg.PackageBuilderTimeout()
	s.beginJob(ctx, build, model.PackageStatusInstalling, "creating_builder")
	if strings.TrimSpace(build.PythonVersion) == "" {
		build.PythonVersion = pythonVersionFromImage(s.cfg.Packages.BuilderImage)
		s.save(ctx, build)
	}
	subPath := "v-" + build.ID
	mount := s.cfg.PackageLayerMountPath()
	volume := runtime.VolumeMount{
		Name:      "packages",
		ClaimName: s.cfg.Packages.LayerVolume,
		SubPath:   subPath,
		MountPath: mount,
		ReadOnly:  false,
	}
	// Installs are ADDITIVE: a new layer starts from a copy of the currently
	// active layer, then pip installs the new specs on top. Without the copy the
	// active layer would contain only the newest specs and every previously
	// installed package would silently disappear from the console.
	volumes := []runtime.VolumeMount{volume}
	oldMountPath := "/opt/sandbox-packages-old"
	inherited := 0
	if active, aerr := s.packages.GetActiveLayer(ctx); aerr == nil && active != nil {
		oldSub := strings.TrimSpace(active.ActiveSubPath)
		if oldSub != "" && oldSub != subPath {
			volumes = append(volumes, runtime.VolumeMount{
				Name:      "packages-old",
				ClaimName: s.cfg.Packages.LayerVolume,
				SubPath:   oldSub,
				MountPath: oldMountPath,
				ReadOnly:  true,
			})
			if rows, lerr := s.packages.ListInstalledPackages(ctx); lerr == nil {
				inherited = len(rows)
			}
			s.appendLog(ctx, build, fmt.Sprintf("继承现有包层 %s（%d 个包），将在此基础上增量安装", oldSub, inherited))
		}
	} else if aerr != nil && !errors.Is(aerr, repo.ErrNotFound) {
		s.appendLog(ctx, build, "读取现有包层失败（将创建独立新层）: "+aerr.Error())
	}
	builder, err := s.createBuilder(ctx, build.ID, volumes, timeout)
	if err != nil {
		s.fail(ctx, build, "创建构建沙箱失败: "+err.Error())
		return
	}
	deleted := false
	defer func() {
		if !deleted {
			s.deleteBuilder(ctx, builder.ID)
		}
	}()
	build.VolumeSubpath = subPath
	s.save(ctx, build)

	s.setStage(ctx, build, "installing")
	command := s.pipInstallCommand(mount, false, decodeSpecs(build.SpecsJSON))
	if len(volumes) > 1 {
		// Copy the inherited layer first so pip only resolves/installs the new
		// specs (existing distributions keep their files and RECORD entries).
		command = "if [ -d " + shellQuotePath(oldMountPath) + " ]; then cp -a " +
			shellQuotePath(oldMountPath) + "/. " + shellQuotePath(mount) + "/ || exit 1; fi; " + command
	}
	if !s.execBuilderLong(ctx, build, builder.ID, command, timeout, "安装依赖") {
		s.cleanupLayer(ctx, build, volume)
		return
	}

	s.setStage(ctx, build, "verifying")
	installed, err := s.verifyInstalled(ctx, build, builder.ID, mount)
	if err != nil {
		s.fail(ctx, build, err.Error())
		s.cleanupLayer(ctx, build, volume)
		return
	}

	s.setStage(ctx, build, "measuring")
	size, err := s.measureLayer(ctx, builder.ID, mount)
	if err != nil {
		s.fail(ctx, build, "无法测量包层体积: "+err.Error())
		s.cleanupLayer(ctx, build, volume)
		return
	}
	maxBytes := s.cfg.Packages.MaxLayerBytes
	s.appendLog(ctx, build, fmt.Sprintf("layer size %s (limit %s)", humanBytes(size), humanBytes(maxBytes)))
	if maxBytes > 0 && size > maxBytes {
		s.fail(ctx, build, fmt.Sprintf("包层体积 %s 超过上限 %s，请减少依赖或拆分安装", humanBytes(size), humanBytes(maxBytes)))
		s.cleanupLayer(ctx, build, volume)
		return
	}

	s.setStage(ctx, build, "activating")
	tree := ResolvedTree{Packages: installed, Conflicts: []string{}, TotalSizeBytes: size, Python: build.PythonVersion}
	build.ResolvedJSON = mustJSON(tree)
	now := s.now()
	layer := &model.SandboxPackageLayer{
		ID:             model.PackageLayerRowID,
		ActiveBuildID:  build.ID,
		ActiveSubPath:  subPath,
		PackagesJSON:   build.ResolvedJSON,
		PythonVersion:  build.PythonVersion,
		SpecsJSON:      build.SpecsJSON,
		TotalSizeBytes: size,
		UpdatedAt:      now,
	}
	if err := s.packages.SaveActiveLayer(ctx, layer); err != nil {
		s.fail(ctx, build, "保存包层清单失败: "+err.Error())
		return
	}
	if err := s.packages.ReplaceInstalledPackages(ctx, installedFromTree(tree, build.ID, now)); err != nil {
		s.fail(ctx, build, "保存已安装包清单失败: "+err.Error())
		return
	}
	// The job is published; the builder sandbox can go away now (the layer
	// bytes stay on the shared volume under the subPath).
	s.deleteBuilder(ctx, builder.ID)
	deleted = true
	s.appendLog(ctx, build, "package layer activated: "+subPath)
	s.finishJob(ctx, build, "done")
}

func (s *PackageService) verifyInstalled(ctx context.Context, build *model.SandboxPackageBuild, sandboxID, mount string) ([]ResolvedPackage, error) {
	command := "python3 -m pip list --format=json --path " + shellQuotePath(mount)
	result, err := s.execBuilder(ctx, sandboxID, command, 60*time.Second)
	if err != nil {
		return nil, errValidation("安装校验失败: %s", err.Error())
	}
	s.appendLog(ctx, build, boundOutput("pip list", result))
	if result.ExitCode != 0 {
		return nil, errValidation("安装校验失败（pip list exit %d）", result.ExitCode)
	}
	items, err := parsePipList(result.Stdout)
	if err != nil {
		return nil, errValidation("安装校验失败: %s", err.Error())
	}
	if len(items) == 0 {
		return nil, errValidation("安装校验失败：包层内没有任何已安装包")
	}
	installed := make(map[string]string, len(items))
	for _, item := range items {
		installed[canonicalDistribution(item.Name)] = item.Version
	}
	for _, spec := range decodeSpecs(build.SpecsJSON) {
		name := canonicalDistribution(specDistributionName(spec))
		if name == "" {
			continue
		}
		if _, ok := installed[name]; !ok {
			return nil, errValidation("安装校验失败：请求的依赖 %s 未出现在包层中", name)
		}
	}
	// Per-package installed size: pip list only carries name/version, and the
	// layer-level du value is not attributable to individual packages. Read each
	// dist-info/RECORD and sum the referenced file sizes so the console shows a
	// real 体积 instead of 0 B.
	sizes, sizeErr := s.measurePackageSizes(ctx, sandboxID, mount, build)
	if sizeErr != nil {
		s.appendLog(ctx, build, "单包体积统计失败（不影响激活）: "+sizeErr.Error())
	}
	packages := make([]ResolvedPackage, 0, len(items))
	for _, item := range items {
		pkg := ResolvedPackage{Name: item.Name, Version: item.Version}
		if sizeErr == nil {
			if size, ok := sizes[canonicalDistribution(item.Name)]; ok {
				pkg.SizeBytes = size
			}
		}
		packages = append(packages, pkg)
	}
	sort.SliceStable(packages, func(i, j int) bool { return strings.ToLower(packages[i].Name) < strings.ToLower(packages[j].Name) })
	return packages, nil
}

func (s *PackageService) measureLayer(ctx context.Context, sandboxID, mount string) (int64, error) {
	if result, err := s.execBuilder(ctx, sandboxID, "du -sb "+shellQuotePath(mount)+" 2>/dev/null | head -n 1", 30*time.Second); err == nil && result.ExitCode == 0 {
		if value, ok := parseDuBytes(result.Stdout); ok {
			return value, nil
		}
	}
	if result, err := s.execBuilder(ctx, sandboxID, "du -sk "+shellQuotePath(mount)+" 2>/dev/null | head -n 1", 30*time.Second); err == nil && result.ExitCode == 0 {
		if value, ok := parseDuBytes(result.Stdout); ok {
			return value * 1024, nil
		}
	}
	return 0, errors.New("du 未返回可解析的体积")
}

// cleanupLayer removes a partially installed subPath through a short-lived
// helper sandbox (best effort: the job is already failed).
func (s *PackageService) cleanupLayer(ctx context.Context, build *model.SandboxPackageBuild, volume runtime.VolumeMount) {
	cleanupCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 2*time.Minute)
	defer cancel()
	volume.ReadOnly = false
	helper, err := s.createBuilder(cleanupCtx, build.ID+"-cleanup", []runtime.VolumeMount{volume}, 2*time.Minute)
	if err != nil {
		s.appendLog(ctx, build, "cleanup skipped: "+err.Error())
		return
	}
	defer s.deleteBuilder(cleanupCtx, helper.ID)
	script := "find " + shellQuotePath(volume.MountPath) + " -mindepth 1 -maxdepth 1 -exec rm -rf {} + 2>/dev/null; true"
	if _, err := s.execBuilder(cleanupCtx, helper.ID, script, 90*time.Second); err != nil {
		s.appendLog(ctx, build, "cleanup partial layer failed: "+err.Error())
		return
	}
	s.appendLog(ctx, build, "partial layer cleaned: "+volume.SubPath)
}

// ── builder sandbox helpers ──────────────────────────────────────────

func (s *PackageService) createBuilder(ctx context.Context, jobID string, volumes []runtime.VolumeMount, timeout time.Duration) (*runtime.Sandbox, error) {
	createCtx, cancel := context.WithTimeout(ctx, 120*time.Second)
	defer cancel()
	sum := sha256.Sum256([]byte("package-build|" + jobID))
	// execd expects a writable /workspace working directory even for builder
	// sandboxes (leaseless builders otherwise have no /workspace and the first
	// exec stream can end before execution_complete). Give each job its own
	// throwaway named volume; it is small and never mounted by user sandboxes.
	mounts := make([]runtime.VolumeMount, 0, len(volumes)+1)
	mounts = append(mounts, runtime.VolumeMount{
		Name:                "builder-ws",
		ClaimName:           "sandbox-pkg-build-" + sanitizeVolumeSuffix(jobID),
		MountPath:           "/workspace",
		ReadOnly:            false,
		DeleteOnTermination: true,
	})
	mounts = append(mounts, volumes...)
	builder, err := s.rt.Create(createCtx, runtime.CreateSpec{
		Purpose:  PurposePackageBuild,
		SpecHash: hex.EncodeToString(sum[:]),
		Image:    s.cfg.Packages.BuilderImage,
		CPU:      s.cfg.Runtime.Resources.CPU,
		Memory:   s.cfg.Runtime.Resources.Memory,
		Timeout:  timeout,
		// Builder sandboxes need the package index; the user-sandbox egress
		// deny rules never apply here.
		NetworkPolicy: &runtime.NetworkPolicy{DefaultAction: "allow"},
		Volumes:       mounts,
		Env:           s.builderEnv(),
	})
	if err != nil {
		return nil, err
	}
	// Create returns as soon as the lifecycle request is accepted; wait for the
	// container to report Running (and give execd a short settle window) so the
	// first pip command is not raced by daemon startup.
	for attempt := 0; attempt < 100; attempt++ {
		select {
		case <-ctx.Done():
			return builder, nil
		case <-time.After(200 * time.Millisecond):
		}
		got, gerr := s.rt.Get(ctx, builder.ID)
		if gerr != nil {
			continue
		}
		if strings.EqualFold(got.State, "running") || strings.EqualFold(got.State, "ready") {
			time.Sleep(250 * time.Millisecond)
			return builder, nil
		}
	}
	return builder, nil
}

// builderEnv is the optional proxy environment for pip in the builder sandbox.
func (s *PackageService) builderEnv() map[string]string {
	proxy := strings.TrimSpace(s.cfg.Packages.BuilderProxy)
	if proxy == "" {
		return nil
	}
	return map[string]string{
		"HTTP_PROXY":  proxy,
		"HTTPS_PROXY": proxy,
		"NO_PROXY":    "localhost,127.0.0.1,host.docker.internal",
	}
}

// sanitizeVolumeSuffix keeps a Docker volume name <= 63 chars and valid.
func sanitizeVolumeSuffix(raw string) string {
	var b strings.Builder
	for _, r := range strings.ToLower(raw) {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '-' || r == '_' || r == '.' {
			b.WriteRune(r)
		}
	}
	out := strings.Trim(b.String(), "-._")
	if out == "" {
		out = "job"
	}
	if len(out) > 40 {
		out = out[:40]
	}
	return out
}

func (s *PackageService) deleteBuilder(ctx context.Context, sandboxID string) {
	if sandboxID == "" {
		return
	}
	deleteCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 30*time.Second)
	defer cancel()
	if err := s.rt.Delete(deleteCtx, sandboxID); err != nil && !errors.Is(err, runtime.ErrNotFound) {
		slog.Warn("[PACKAGES] delete builder sandbox failed", "sandbox", sandboxID, "err", err)
	}
}

func (s *PackageService) execBuilder(ctx context.Context, sandboxID, command string, timeout time.Duration) (*runtime.ExecResult, error) {
	return s.rt.Exec(ctx, runtime.ExecRequest{SandboxID: sandboxID, Language: "sh", Code: command, Timeout: timeout})
}

// execBuilderStep runs one builder command, logs its (redacted) command and
// output, and fails the job on a transport error or a non-zero exit.
func (s *PackageService) execBuilderStep(ctx context.Context, build *model.SandboxPackageBuild, sandboxID, command string, timeout time.Duration, label string) bool {
	s.appendLog(ctx, build, label+": "+redactCommand(command, s.cfg.Packages.PipIndexURL))
	result, err := s.execBuilder(ctx, sandboxID, command, timeout)
	if err != nil {
		s.fail(ctx, build, label+"失败: "+err.Error())
		return false
	}
	s.appendLog(ctx, build, s.redactLog(boundOutput(label, result)))
	if result.ExitCode != 0 {
		s.fail(ctx, build, fmt.Sprintf("%s失败（exit %d），详见构建日志", label, result.ExitCode))
		return false
	}
	return true
}

// ── job bookkeeping ──────────────────────────────────────────────────

func (s *PackageService) beginJob(ctx context.Context, build *model.SandboxPackageBuild, status, stage string) {
	now := s.now()
	build.Status = status
	build.Stage = stage
	build.StartedAt = &now
	s.appendLog(ctx, build, "job started: "+build.Kind)
	s.save(ctx, build)
}

func (s *PackageService) setStage(ctx context.Context, build *model.SandboxPackageBuild, stage string) {
	build.Stage = stage
	s.save(ctx, build)
}

func (s *PackageService) finishJob(ctx context.Context, build *model.SandboxPackageBuild, stage string) {
	now := s.now()
	build.Status = model.PackageStatusPublished
	build.Stage = stage
	build.FinishedAt = &now
	build.Error = ""
	s.save(ctx, build)
	s.metricsInc(map[string]string{"kind": build.Kind, "status": build.Status})
	s.writeAudit(ctx, auditActionForKind(build.Kind), "published", buildSummary(build), "", durationMS(build))
}

func (s *PackageService) fail(ctx context.Context, build *model.SandboxPackageBuild, message string) {
	now := s.now()
	build.Status = model.PackageStatusFailed
	build.Stage = "failed"
	build.Error = truncateText(strings.TrimSpace(message), 512)
	build.FinishedAt = &now
	s.appendLog(ctx, build, "ERROR: "+message)
	s.save(ctx, build)
	s.metricsInc(map[string]string{"kind": build.Kind, "status": build.Status})
	s.writeAudit(ctx, auditActionForKind(build.Kind), "failed", buildSummary(build), "", durationMS(build))
}

func (s *PackageService) save(ctx context.Context, build *model.SandboxPackageBuild) {
	if err := s.packages.UpdateBuild(context.WithoutCancel(ctx), build); err != nil {
		slog.Warn("[PACKAGES] persist job failed", "job", build.ID, "err", err)
	}
}

// appendLog appends lines to the bounded build log and persists the row.
func (s *PackageService) appendLog(ctx context.Context, build *model.SandboxPackageBuild, lines ...string) {
	for _, line := range lines {
		line = strings.TrimRight(line, "\n")
		if line == "" {
			continue
		}
		build.LogText += line + "\n"
	}
	if len(build.LogText) > maxBuildLogBytes {
		build.LogText = "... (log truncated)\n" + build.LogText[len(build.LogText)-maxBuildLogBytes:]
	}
	s.save(ctx, build)
}

func (s *PackageService) metricsInc(labels map[string]string) {
	if s.metrics != nil {
		s.metrics.Inc("sandbox_package_jobs_total", labels)
	}
}

func (s *PackageService) writeAudit(ctx context.Context, action, outcome, detail, requestID string, duration int64) {
	if s.audit == nil {
		return
	}
	row := &model.SandboxAudit{
		ID:         uuid.NewString(),
		Action:     action,
		Outcome:    outcome,
		Detail:     truncateDetail(detail),
		RequestID:  requestID,
		Actor:      "admin",
		DurationMS: duration,
		CreatedAt:  s.now(),
	}
	bg, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	if err := s.audit.InsertAudit(bg, row); err != nil {
		slog.Warn("[PACKAGES] audit insert failed", "action", action, "err", err)
	}
}

// ── command / parsing helpers ────────────────────────────────────────

func (s *PackageService) pipInstallCommand(target string, dryRun bool, specs []string) string {
	args := []string{"python3", "-m", "pip", "install", "--only-binary=:all:", "--no-cache-dir", "--disable-pip-version-check", "--no-input"}
	if dryRun {
		args = append(args, "--dry-run", "--report", PackageReportPath)
	} else {
		args = append(args, "--target", target, "--upgrade")
	}
	if indexURL := strings.TrimSpace(s.cfg.Packages.PipIndexURL); indexURL != "" {
		args = append(args, "--index-url", indexURL)
	}
	args = append(args, specs...)
	quoted := make([]string, 0, len(args))
	for _, arg := range args {
		quoted = append(quoted, shellQuotePath(arg))
	}
	return strings.Join(quoted, " ")
}

// redactLog hides index-URL credentials that pip may echo in its output
// ("Looking in indexes: https://user:token@...").
func (s *PackageService) redactLog(text string) string {
	indexURL := strings.TrimSpace(s.cfg.Packages.PipIndexURL)
	if indexURL == "" || text == "" {
		return text
	}
	return strings.ReplaceAll(text, indexURL, redactURL(indexURL))
}

// redactCommand hides index-URL credentials before a command reaches the log.
func redactCommand(command, indexURL string) string {
	indexURL = strings.TrimSpace(indexURL)
	if indexURL == "" {
		return command
	}
	quoted := shellQuotePath(indexURL)
	return strings.ReplaceAll(command, quoted, shellQuotePath(redactURL(indexURL)))
}

func redactURL(raw string) string {
	parsed, err := url.Parse(raw)
	if err != nil {
		return "(index-url)"
	}
	parsed.User = nil
	parsed.RawQuery = ""
	parsed.Fragment = ""
	return parsed.String()
}

// boundOutput renders one exec result as a bounded log block.
func boundOutput(label string, result *runtime.ExecResult) string {
	if result == nil {
		return label + ": (no output)"
	}
	var b strings.Builder
	fmt.Fprintf(&b, "%s exit=%d", label, result.ExitCode)
	if stdout := strings.TrimSpace(result.Stdout); stdout != "" {
		b.WriteString(" stdout: " + truncateText(stdout, 8<<10))
	}
	if stderr := strings.TrimSpace(result.Stderr); stderr != "" {
		b.WriteString(" stderr: " + truncateText(stderr, 8<<10))
	}
	return b.String()
}

func auditActionForKind(kind string) string {
	if kind == model.PackageKindInstall {
		return model.AuditPackageInstall
	}
	return model.AuditPackageResolve
}

func buildSummary(build *model.SandboxPackageBuild) string {
	return fmt.Sprintf("job=%s kind=%s status=%s subpath=%s", build.ID, build.Kind, build.Status, build.VolumeSubpath)
}

func durationMS(build *model.SandboxPackageBuild) int64 {
	if build.StartedAt == nil || build.FinishedAt == nil {
		return 0
	}
	return build.FinishedAt.Sub(*build.StartedAt).Milliseconds()
}

func decodeSpecs(raw string) []string {
	var specs []string
	if err := json.Unmarshal([]byte(raw), &specs); err != nil {
		return nil
	}
	return specs
}

func decodeResolvedTree(raw string) (ResolvedTree, error) {
	tree := ResolvedTree{Packages: []ResolvedPackage{}, Conflicts: []string{}}
	if strings.TrimSpace(raw) == "" {
		return tree, nil
	}
	if err := json.Unmarshal([]byte(raw), &tree); err != nil {
		return ResolvedTree{Packages: []ResolvedPackage{}, Conflicts: []string{}}, err
	}
	if tree.Packages == nil {
		tree.Packages = []ResolvedPackage{}
	}
	if tree.Conflicts == nil {
		tree.Conflicts = []string{}
	}
	return tree, nil
}

func mustJSON(value any) string {
	encoded, err := json.Marshal(value)
	if err != nil {
		return ""
	}
	return string(encoded)
}

func installedFromTree(tree ResolvedTree, buildID string, now time.Time) []model.SandboxPackage {
	out := make([]model.SandboxPackage, 0, len(tree.Packages))
	for _, pkg := range tree.Packages {
		out = append(out, model.SandboxPackage{
			Name: pkg.Name, Version: pkg.Version, SizeBytes: pkg.SizeBytes,
			Source: "pip", InstalledAt: now, BuildID: buildID,
		})
	}
	return out
}

type pipReport struct {
	Install []struct {
		Metadata struct {
			Name    string `json:"name"`
			Version string `json:"version"`
		} `json:"metadata"`
	} `json:"install"`
	Environment struct {
		PythonVersion string `json:"python_version"`
	} `json:"environment"`
}

// parsePipReport turns the pip --report JSON into the resolved tree.
func parsePipReport(raw []byte) (ResolvedTree, error) {
	var report pipReport
	if err := json.Unmarshal(raw, &report); err != nil {
		return ResolvedTree{}, err
	}
	packages := make([]ResolvedPackage, 0, len(report.Install))
	seen := make(map[string]string, len(report.Install))
	conflicts := make([]string, 0)
	for _, item := range report.Install {
		name := strings.TrimSpace(item.Metadata.Name)
		version := strings.TrimSpace(item.Metadata.Version)
		if name == "" {
			continue
		}
		key := canonicalDistribution(name)
		if previous, ok := seen[key]; ok && previous != version {
			conflicts = append(conflicts, fmt.Sprintf("%s: %s 与 %s 冲突", name, previous, version))
		}
		seen[key] = version
		packages = append(packages, ResolvedPackage{Name: name, Version: version})
	}
	sort.SliceStable(packages, func(i, j int) bool { return strings.ToLower(packages[i].Name) < strings.ToLower(packages[j].Name) })
	return ResolvedTree{
		Packages:  packages,
		Conflicts: conflicts,
		Python:    strings.TrimSpace(report.Environment.PythonVersion),
	}, nil
}

type pipListItem struct {
	Name    string `json:"name"`
	Version string `json:"version"`
}

// parsePipList parses the pip list --format=json output (tolerating pip
// warnings printed before the JSON array).
func parsePipList(stdout string) ([]pipListItem, error) {
	raw := strings.TrimSpace(stdout)
	if idx := strings.IndexByte(raw, '['); idx > 0 {
		raw = raw[idx:]
	}
	var items []pipListItem
	if err := json.Unmarshal([]byte(raw), &items); err != nil {
		return nil, fmt.Errorf("pip list 输出不是合法 JSON: %w", err)
	}
	return items, nil
}

// specDistributionName strips version specifiers/extras from a package spec.
func specDistributionName(spec string) string {
	spec = strings.TrimSpace(spec)
	if idx := strings.IndexAny(spec, "[=<>!~;("); idx >= 0 {
		spec = spec[:idx]
	}
	return strings.TrimSpace(spec)
}

// canonicalDistribution normalizes a distribution name (PEP 503).
func canonicalDistribution(name string) string {
	name = strings.ToLower(strings.TrimSpace(name))
	if name == "" {
		return ""
	}
	name = strings.ReplaceAll(name, "_", "-")
	name = strings.ReplaceAll(name, ".", "-")
	for strings.Contains(name, "--") {
		name = strings.ReplaceAll(name, "--", "-")
	}
	return name
}

// ValidatePackageSpecs trims and validates admin-supplied specs: 1..30 entries,
// each <=200 chars, no leading '-', no control characters and no shell
// metacharacters (only distribution names + version specifiers are accepted).
func ValidatePackageSpecs(specs []string) ([]string, error) {
	cleaned := make([]string, 0, len(specs))
	for _, raw := range specs {
		spec := strings.TrimSpace(raw)
		if spec == "" {
			continue
		}
		if len([]rune(spec)) > maxPackageSpecLen {
			return nil, errValidation("单个依赖 spec 不能超过 %d 字符", maxPackageSpecLen)
		}
		if strings.HasPrefix(spec, "-") {
			return nil, errValidation("依赖 spec 不能以 - 开头（只接受包名/版本约束）")
		}
		if invalidPackageSpecChar(spec) {
			return nil, errValidation("依赖 spec 包含非法字符（只接受包名与版本约束）")
		}
		if specDistributionName(spec) == "" {
			return nil, errValidation("依赖 spec 缺少包名")
		}
		cleaned = append(cleaned, spec)
	}
	if len(cleaned) == 0 {
		return nil, errValidation("specs 至少需要一个依赖（例如 requests==2.32.3）")
	}
	if len(cleaned) > maxPackageSpecs {
		return nil, errValidation("一次最多解析/安装 %d 个依赖", maxPackageSpecs)
	}
	return cleaned, nil
}

func invalidPackageSpecChar(spec string) bool {
	for _, r := range spec {
		if unicode.IsSpace(r) || r < 0x20 || r == 0x7f {
			return true
		}
		if strings.ContainsRune(";&|$`'\"(){}!*?~#\\", r) {
			return true
		}
	}
	return false
}

// ValidatePythonVersion normalizes the optional resolver interpreter version.
func ValidatePythonVersion(python string) (string, error) {
	python = strings.TrimSpace(python)
	if python == "" {
		return "", nil
	}
	if len(python) > 16 {
		return "", errValidation("python 版本格式无效（例如 3.12）")
	}
	for _, r := range python {
		if (r < '0' || r > '9') && r != '.' {
			return "", errValidation("python 版本格式无效（例如 3.12）")
		}
	}
	return python, nil
}

func validateNote(note string) error {
	note = strings.TrimSpace(note)
	if len([]rune(note)) > 200 {
		return errValidation("note 不能超过 200 字符")
	}
	for _, r := range note {
		if r < 0x20 || r == 0x7f {
			return errValidation("note 不能包含控制字符")
		}
	}
	return nil
}

// DecodeResolvedTree parses a persisted resolved_json payload (dto mapping).
func DecodeResolvedTree(raw string) (ResolvedTree, error) { return decodeResolvedTree(raw) }

// DecodePackageSpecs parses a persisted specs_json payload (dto mapping).
func DecodePackageSpecs(raw string) []string { return decodeSpecs(raw) }

// pythonVersionFromImage derives a display version from a builder image tag
// (python:3.12 -> 3.12); empty when the tag is not a plain 3.x version.
func pythonVersionFromImage(image string) string {
	image = strings.TrimSpace(image)
	idx := strings.LastIndex(image, ":")
	if idx < 0 || idx == len(image)-1 {
		return ""
	}
	tag := image[idx+1:]
	if strings.Contains(tag, "@") {
		tag = strings.SplitN(tag, "@", 2)[0]
	}
	if len(tag) > 16 {
		return ""
	}
	for _, r := range tag {
		if (r < '0' || r > '9') && r != '.' {
			return ""
		}
	}
	return tag
}
