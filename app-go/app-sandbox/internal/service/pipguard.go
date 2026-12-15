package service

import (
	"context"
	"log/slog"
	"regexp"
	"strings"
	"time"

	"app-sandbox/internal/config"
	"app-sandbox/internal/metrics"
	"app-sandbox/internal/model"
	"app-sandbox/internal/repo"
	"app-sandbox/internal/runtime"
)

// Pip-guard telemetry (app-go/app-sandbox/README.md).
//
// The hardened runtime image has no installer: pip/pip3 are shims that append
// their argv to BlockedInstallLogPath and exit 1. app-sandbox observes every
// execution and aggregates two signals into sandbox_package_event (count
// upsert, import-module -> distribution alias applied):
//   1. blocked_install: install attempts in the submitted code/command, plus
//      the argv lines left by the shim (the log is truncated after reading so
//      a reused lease does not double count);
//   2. import_error: ModuleNotFoundError/ImportError in stderr.
// Telemetry is strictly best effort: it can never fail or slow an execution
// into a failure, and it never stores user code or output content.

// BlockedInstallLogPath is the shim's append-only log inside the sandbox.
const BlockedInstallLogPath = "/workspace/.sandbox/blocked-install.log"

// PipGuard records runtime dependency signals. A nil receiver is safe and inert.
type PipGuard struct {
	enabled bool
	aliases map[string]string
	events  repo.PackageEventRepo
	rt      runtime.Runtime
	metrics *metrics.Metrics
	now     func() time.Time
}

// NewPipGuard wires the telemetry observer. cfg may be nil (defaults apply).
func NewPipGuard(cfg *config.Config, rt runtime.Runtime, events repo.PackageEventRepo, m *metrics.Metrics) *PipGuard {
	aliases := map[string]string{}
	if cfg != nil {
		for module, dist := range cfg.PackageModuleAliases() {
			aliases[strings.ToLower(strings.TrimSpace(module))] = dist
		}
	}
	enabled := cfg != nil && cfg.PipGuard.Enabled
	return &PipGuard{enabled: enabled, aliases: aliases, events: events, rt: rt, metrics: m, now: time.Now}
}

func (g *PipGuard) active() bool {
	return g != nil && g.enabled && g.events != nil
}

// BeforeExecution records install attempts found in the submitted code.
func (g *PipGuard) BeforeExecution(ctx context.Context, exec *model.SandboxExecution, language, code string) {
	if !g.active() {
		return
	}
	defer g.recoverPanic("before")
	for _, token := range DetectInstallSpecs(code) {
		g.record(ctx, exec, NormalizeDistribution(token, g.aliases), "", model.PackageEventBlockedInstall)
	}
}

// AfterExecution records import errors from stderr and the blocked-install log
// written by the shim, then truncates the log (best effort).
func (g *PipGuard) AfterExecution(ctx context.Context, exec *model.SandboxExecution, sandboxID string, result *runtime.ExecResult) {
	if !g.active() {
		return
	}
	defer g.recoverPanic("after")
	if result != nil {
		for _, module := range ParseImportErrors(result.Stderr) {
			g.record(ctx, exec, moduleDistribution(module, g.aliases), module, model.PackageEventImportError)
		}
	}
	if g.rt == nil || sandboxID == "" {
		return
	}
	obsCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
	defer cancel()
	data, err := g.rt.DownloadFile(obsCtx, sandboxID, BlockedInstallLogPath, 256<<10)
	if err != nil {
		// Missing file is the normal case (no blocked attempt on this lease).
		return
	}
	if len(data) == 0 {
		return
	}
	seen := map[string]bool{}
	for _, token := range DetectInstallSpecs(string(data)) {
		name := NormalizeDistribution(token, g.aliases)
		if name == "" || seen[name] {
			continue
		}
		seen[name] = true
		g.record(ctx, exec, name, "", model.PackageEventBlockedInstall)
	}
	// Truncate so a reused lease does not re-count the same attempt.
	if err := g.rt.WriteFile(obsCtx, sandboxID, runtime.File{Path: BlockedInstallLogPath, Content: ""}); err != nil {
		slog.Debug("[PIPGUARD] truncate blocked-install log failed", "err", err)
	}
}

// record upserts one aggregated event (bounded, best effort).
func (g *PipGuard) record(ctx context.Context, exec *model.SandboxExecution, name, module, source string) {
	name = strings.TrimSpace(name)
	if name == "" {
		return
	}
	name = truncateText(name, 128)
	module = truncateText(strings.TrimSpace(module), 128)
	now := g.now()
	uid, purpose, executionID := int64(0), "", ""
	if exec != nil {
		uid, purpose, executionID = exec.UID, exec.Purpose, exec.ID
	}
	event := &model.SandboxPackageEvent{
		Name: name, Module: module, Source: source, Count: 1,
		FirstSeenAt: now, LastSeenAt: now,
		SampleUID: uid, SamplePurpose: truncateText(purpose, 32), SampleExecution: executionID,
	}
	bg, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	if err := g.events.UpsertPackageEvent(bg, event); err != nil {
		slog.Debug("[PIPGUARD] upsert package event failed", "name", name, "source", source, "err", err)
		return
	}
	if g.metrics != nil {
		g.metrics.Inc("sandbox_package_events_total", map[string]string{"source": source})
	}
}

func (g *PipGuard) recoverPanic(phase string) {
	if recovered := recover(); recovered != nil {
		slog.Warn("[PIPGUARD] telemetry panic (ignored)", "phase", phase, "panic", recovered)
	}
}

// ── detection helpers (exported for tests) ──────────────────────────

// installCommandRe matches an install command and captures its arguments:
// pip/pip3 install, python -m pip install, ensurepip, uv/uv pip install/add,
// npm/yarn/pnpm install/add.
var installCommandRe = regexp.MustCompile(`(?im)(?:^|[;&|]\s*|\s)(?:sudo\s+)?(?:pip3?|uv(?:\s+pip)?|ensurepip|python[0-9.]*\s+-m\s+(?:pip|ensurepip)|npm|yarn|pnpm)\s+(?:install|i|add)\s+([^\n;&|]*)`)

// DetectInstallSpecs extracts distribution names from install attempts in a
// code snippet, shell command or blocked-install log line.
func DetectInstallSpecs(text string) []string {
	if strings.TrimSpace(text) == "" {
		return nil
	}
	out := make([]string, 0)
	seen := make(map[string]bool)
	for _, match := range installCommandRe.FindAllStringSubmatch(text, -1) {
		for _, token := range strings.Fields(match[1]) {
			token = strings.Trim(token, "'\"")
			if token == "" || strings.HasPrefix(token, "-") {
				continue
			}
			name := specDistributionName(token)
			if name == "" {
				continue
			}
			key := strings.ToLower(name)
			if seen[key] {
				continue
			}
			seen[key] = true
			out = append(out, name)
		}
	}
	return out
}

// importErrorRe captures the module of ModuleNotFoundError/ImportError lines.
var importErrorRe = regexp.MustCompile(`(?m)(?:ModuleNotFoundError|ImportError):\s*No module named\s+['\"]?([A-Za-z0-9_.\-]+)`)

// ParseImportErrors extracts the missing top-level modules from stderr.
func ParseImportErrors(stderr string) []string {
	if strings.TrimSpace(stderr) == "" {
		return nil
	}
	out := make([]string, 0)
	seen := make(map[string]bool)
	for _, match := range importErrorRe.FindAllStringSubmatch(stderr, -1) {
		module := strings.TrimSpace(match[1])
		if idx := strings.IndexByte(module, '.'); idx >= 0 {
			module = module[:idx]
		}
		if module == "" || seen[module] {
			continue
		}
		seen[module] = true
		out = append(out, module)
	}
	return out
}

// NormalizeDistribution maps a package token/module onto a distribution name
// (version specifiers/extras stripped, alias map applied).
func NormalizeDistribution(token string, aliases map[string]string) string {
	token = strings.TrimSpace(token)
	if token == "" {
		return ""
	}
	base := strings.TrimSpace(specDistributionName(token))
	if base == "" {
		base = token
	}
	if aliases != nil {
		if dist, ok := aliases[strings.ToLower(base)]; ok && strings.TrimSpace(dist) != "" {
			return dist
		}
	}
	return base
}

// moduleDistribution resolves an import module to its distribution name via
// the alias map (docx -> python-docx, PIL -> pillow, ...); unknown modules map
// to themselves, per contract §6.
func moduleDistribution(module string, aliases map[string]string) string {
	module = strings.TrimSpace(module)
	if module == "" {
		return ""
	}
	if aliases != nil {
		if dist, ok := aliases[strings.ToLower(module)]; ok && strings.TrimSpace(dist) != "" {
			return dist
		}
		if idx := strings.IndexByte(module, '.'); idx > 0 {
			if dist, ok := aliases[strings.ToLower(module[:idx])]; ok && strings.TrimSpace(dist) != "" {
				return dist
			}
		}
	}
	return module
}
