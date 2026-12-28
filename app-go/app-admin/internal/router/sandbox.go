// Sandbox console proxy: /api/sandbox/* forwards to
// app-sandbox's /internal/admin/* surface.
//
// Role split: every read is viewer+ (auditors get the full picture), while the
// two mutations — cancel an execution, force-release a lease — sit behind
// requireAdmin, the same red line as the share moderation writes.
//
// app-admin adds no sandbox semantics of its own. Only the params the proxy must
// parse itself are validated here (uid, the shared page window, the opaque id);
// every other filter is forwarded untouched so the control plane's 400 {detail}
// stays the single authority. Responses are passed through byte for byte (no
// re-marshalling), so upstream field additions need no app-admin change.
package router

import (
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"app-admin/internal/integration/sandbox"

	"github.com/gin-gonic/gin"
)

// registerSandboxRoutes mounts the read and write halves separately: the write
// group carries requireAdmin, so a viewer never even reaches an upstream
// mutation (and no audit row is written for a rejected role).
func (r *Router) registerSandboxRoutes(api *gin.RouterGroup) {
	read := api.Group("/sandbox")
	read.GET("/overview", r.apiSandboxOverview)
	read.GET("/executions", r.apiSandboxExecutions)
	read.GET("/executions/:id", r.apiSandboxExecution)
	read.GET("/leases", r.apiSandboxLeases)
	read.GET("/quota", r.apiSandboxQuota)
	read.GET("/audit", r.apiSandboxAudit)
	read.GET("/config", r.apiSandboxConfig)

	// Smart-sandbox supply chain (依赖管理, app-go/app-sandbox/README.md):
	// read-only inventory/events/jobs for viewers, resolve/install/rollback for
	// admins only.
	read.GET("/packages", r.apiSandboxPackages)
	// PyPI search + version picker for the install dialog: discovery reads are
	// viewer-visible like the rest of the package inventory.
	read.GET("/packages/search", r.apiSandboxPackageSearch)
	read.GET("/packages/versions", r.apiSandboxPackageVersions)
	read.GET("/packages/events", r.apiSandboxPackageEvents)
	read.GET("/packages/jobs", r.apiSandboxPackageJobs)
	read.GET("/packages/jobs/:id", r.apiSandboxPackageJob)

	// Smart-sandbox storage (存储管理): workspace usage + artifact totals are
	// viewer-visible; purge is the destructive admin half.
	read.GET("/storage/overview", r.apiSandboxStorageOverview)
	read.GET("/storage/workspaces", r.apiSandboxStorageWorkspaces)
	read.GET("/storage/artifacts", r.apiSandboxStorageArtifacts)

	write := api.Group("/sandbox", requireSandboxWrite())
	// Ops terminal (运维终端): both the target list and command execution are
	// admin-only — a viewer must get 403 before any upstream call, because
	// running shell commands is the most sensitive sandbox operation.
	write.GET("/console/targets", r.apiSandboxConsoleTargets)
	write.POST("/console/exec", r.apiSandboxConsoleExec)
	write.POST("/executions/:id/cancel", r.apiSandboxCancelExecution)
	write.POST("/leases/:id/release", r.apiSandboxReleaseLease)
	write.POST("/packages/resolve", r.apiSandboxResolvePackages)
	write.POST("/packages/install", r.apiSandboxInstallPackages)
	write.POST("/packages/rollback", r.apiSandboxRollbackPackages)
	write.POST("/storage/workspaces/:uid/purge", r.apiSandboxPurgeWorkspace)
	write.POST("/storage/artifacts/purge", r.apiSandboxPurgeArtifacts)
}

func (r *Router) apiSandboxOverview(c *gin.Context) {
	body, err := r.sandbox.Overview(c.Request.Context())
	respondSandbox(c, body, err, "sandbox overview")
}

func (r *Router) apiSandboxExecutions(c *gin.Context) {
	if !r.validSandboxFilters(c) {
		return // 400 already written
	}
	body, err := r.sandbox.Executions(c.Request.Context(),
		sandboxQuery(c, "uid", "projectId", "status", "from", "to", "page", "pageSize"))
	respondSandbox(c, body, err, "sandbox executions")
}

func (r *Router) apiSandboxExecution(c *gin.Context) {
	id, ok := sandboxID(c)
	if !ok {
		return // 400 already written
	}
	body, err := r.sandbox.Execution(c.Request.Context(), id)
	respondSandbox(c, body, err, "sandbox execution detail")
}

// apiSandboxCancelExecution — POST /api/sandbox/executions/:id/cancel (admin).
// Cancel is idempotent upstream, so repeated confirmations are harmless; each
// confirmed call still writes its own ledger row with the operator and reason.
func (r *Router) apiSandboxCancelExecution(c *gin.Context) {
	id, ok := sandboxID(c)
	if !ok {
		return
	}
	var req sandboxActionRequest
	_ = c.ShouldBindJSON(&req) // optional reason; missing/invalid body tolerated like the moderation writes
	admin, _ := identityOf(c)
	body, err := r.sandbox.WithAuditContext(c.Request.Context()).CancelExecution(c.Request.Context(), admin.Username, id, req.Reason)
	respondSandbox(c, body, err, "sandbox execution cancel")
}

// apiSandboxReleaseLease — POST /api/sandbox/leases/:id/release (admin).
// Force-release cancels the in-flight execution and deletes the runtime sandbox
// upstream; the proxy only records who asked and why.
func (r *Router) apiSandboxReleaseLease(c *gin.Context) {
	id, ok := sandboxID(c)
	if !ok {
		return
	}
	var req sandboxActionRequest
	_ = c.ShouldBindJSON(&req)
	admin, _ := identityOf(c)
	body, err := r.sandbox.WithAuditContext(c.Request.Context()).ReleaseLease(c.Request.Context(), admin.Username, id, req.Reason)
	respondSandbox(c, body, err, "sandbox lease release")
}

func (r *Router) apiSandboxLeases(c *gin.Context) {
	if !r.validSandboxFilters(c) {
		return
	}
	body, err := r.sandbox.Leases(c.Request.Context(),
		sandboxQuery(c, "uid", "state", "page", "pageSize"))
	respondSandbox(c, body, err, "sandbox leases")
}

func (r *Router) apiSandboxQuota(c *gin.Context) {
	if !r.validSandboxFilters(c) {
		return
	}
	body, err := r.sandbox.Quota(c.Request.Context(), sandboxQuery(c, "uid", "day"))
	respondSandbox(c, body, err, "sandbox quota")
}

func (r *Router) apiSandboxAudit(c *gin.Context) {
	if !r.validSandboxFilters(c) {
		return
	}
	body, err := r.sandbox.AuditLog(c.Request.Context(),
		sandboxQuery(c, "uid", "action", "from", "to", "page", "pageSize"))
	respondSandbox(c, body, err, "sandbox audit")
}

func (r *Router) apiSandboxConfig(c *gin.Context) {
	body, err := r.sandbox.RuntimeConfig(c.Request.Context())
	respondSandbox(c, body, err, "sandbox runtime config")
}

// ── ops terminal (运维终端) ─────────────────────────────────────────

// apiSandboxConsoleTargets — GET /api/sandbox/console/targets (admin): active
// leases that have a runtime sandbox id (the connectable list).
func (r *Router) apiSandboxConsoleTargets(c *gin.Context) {
	body, err := r.sandbox.ConsoleTargets(c.Request.Context())
	respondSandbox(c, body, err, "sandbox console targets")
}

// sandboxConsoleExecRequest is the ops-terminal command body. Commands may
// contain any shell metacharacters/newlines (that is the point) — only the
// length window is validated here; app-sandbox stays the authority.
type sandboxConsoleExecRequest struct {
	LeaseID string `json:"lease_id"`
	Command string `json:"command"`
	// Cwd is the terminal's virtual prompt directory (absolute; upstream
	// defaults to /workspace when empty).
	Cwd            string `json:"cwd"`
	TimeoutSeconds int    `json:"timeout_seconds"`
}

// apiSandboxConsoleExec — POST /api/sandbox/console/exec (admin): run one shell
// command in a live sandbox and audit the operator action. Upstream 4xx
// {detail} is echoed verbatim (404 unknown lease / 409 not connectable / 400
// validation); a runtime failure is already mapped to 502 by the upstream.
func (r *Router) apiSandboxConsoleExec(c *gin.Context) {
	var req sandboxConsoleExecRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		detail(c, http.StatusBadRequest, "请求体必须是 JSON（lease_id / command 必填）")
		return
	}
	leaseID := strings.TrimSpace(req.LeaseID)
	if leaseID == "" || len(leaseID) > 64 {
		detail(c, http.StatusBadRequest, "lease_id 必填且不超过 64 字符")
		return
	}
	command := strings.TrimSpace(req.Command)
	if command == "" {
		detail(c, http.StatusBadRequest, "command 不能为空")
		return
	}
	if len(command) > 8192 {
		detail(c, http.StatusBadRequest, "command 不能超过 8192 字节")
		return
	}
	cwd := strings.TrimSpace(req.Cwd)
	if cwd != "" && (!strings.HasPrefix(cwd, "/") || len(cwd) > 512 || strings.ContainsAny(cwd, "\r\n\x00")) {
		detail(c, http.StatusBadRequest, "cwd 必须是以 / 开头的绝对路径（≤512 字符）")
		return
	}
	// 0 = upstream default (15s); the explicit window is 1..30s.
	if req.TimeoutSeconds < 0 || req.TimeoutSeconds > 30 {
		detail(c, http.StatusBadRequest, "timeout_seconds 必须是 1..30 的整数")
		return
	}
	admin, _ := identityOf(c)
	body, err := r.sandbox.WithAuditContext(c.Request.Context()).ConsoleExec(c.Request.Context(), admin.Username, leaseID, command, cwd, req.TimeoutSeconds)
	respondSandbox(c, body, err, "sandbox console exec")
}

// ── package layer (依赖管理) ─────────────────────────────────────────

func (r *Router) apiSandboxPackages(c *gin.Context) {
	body, err := r.sandbox.Packages(c.Request.Context())
	respondSandbox(c, body, err, "sandbox packages")
}

// apiSandboxPackageSearch — GET /api/sandbox/packages/search?q=&limit= (viewer+).
// app-sandbox validates q (2..64) and limit (1..20); the proxy forwards both
// verbatim and echoes the upstream 400 {detail} so the console shows the exact
// reason.
func (r *Router) apiSandboxPackageSearch(c *gin.Context) {
	body, err := r.sandbox.PackageSearch(c.Request.Context(), sandboxQuery(c, "q", "limit"))
	respondSandbox(c, body, err, "sandbox package search")
}

// apiSandboxPackageVersions — GET /api/sandbox/packages/versions?name=
// (viewer+): the installable release list of one distribution.
func (r *Router) apiSandboxPackageVersions(c *gin.Context) {
	body, err := r.sandbox.PackageVersions(c.Request.Context(), c.Query("name"))
	respondSandbox(c, body, err, "sandbox package versions")
}

func (r *Router) apiSandboxPackageEvents(c *gin.Context) {
	if !validSandboxLimit(c) {
		return
	}
	body, err := r.sandbox.PackageEvents(c.Request.Context(), sandboxQuery(c, "limit", "source"))
	respondSandbox(c, body, err, "sandbox package events")
}

func (r *Router) apiSandboxPackageJobs(c *gin.Context) {
	if !validSandboxLimit(c) {
		return
	}
	body, err := r.sandbox.PackageJobs(c.Request.Context(), sandboxQuery(c, "limit"))
	respondSandbox(c, body, err, "sandbox package jobs")
}

func (r *Router) apiSandboxPackageJob(c *gin.Context) {
	id, ok := packageJobID(c)
	if !ok {
		return
	}
	body, err := r.sandbox.PackageJob(c.Request.Context(), id)
	respondSandbox(c, body, err, "sandbox package job")
}

// sandboxPackageSpecsRequest is the shared body of resolve/install. python pins
// the resolver interpreter (resolve only) and note labels the build (install
// only, upstream contract); both also feed the app-admin ledger.
type sandboxPackageSpecsRequest struct {
	Specs  []string `json:"specs"`
	Python string   `json:"python"`
	Note   string   `json:"note"`
}

func (r *Router) apiSandboxResolvePackages(c *gin.Context) {
	specs, python, _, ok := bindPackageSpecs(c)
	if !ok {
		return
	}
	admin, _ := identityOf(c)
	body, err := r.sandbox.WithAuditContext(c.Request.Context()).ResolvePackages(c.Request.Context(), admin.Username, specs, python)
	respondSandbox(c, body, err, "sandbox package resolve")
}

// apiSandboxInstallPackages — POST /api/sandbox/packages/install (admin): build
// the new package layer and activate it; new leases import it immediately.
func (r *Router) apiSandboxInstallPackages(c *gin.Context) {
	specs, _, note, ok := bindPackageSpecs(c)
	if !ok {
		return
	}
	admin, _ := identityOf(c)
	body, err := r.sandbox.WithAuditContext(c.Request.Context()).InstallPackages(c.Request.Context(), admin.Username, specs, note)
	respondSandbox(c, body, err, "sandbox package install")
}

// apiSandboxRollbackPackages — POST /api/sandbox/packages/rollback (admin):
// re-activate a historical build. buildId is the opaque UUID from the jobs list.
func (r *Router) apiSandboxRollbackPackages(c *gin.Context) {
	var req struct {
		BuildID string `json:"buildId"`
		Reason  string `json:"reason"`
	}
	if err := c.ShouldBindJSON(&req); err != nil {
		detail(c, http.StatusBadRequest, "请求体必须是 JSON（buildId 必填）")
		return
	}
	buildID := strings.TrimSpace(req.BuildID)
	if buildID == "" || len(buildID) > 64 {
		detail(c, http.StatusBadRequest, "buildId 必须是非空构建 ID（≤64 字符）")
		return
	}
	admin, _ := identityOf(c)
	body, err := r.sandbox.WithAuditContext(c.Request.Context()).RollbackPackages(c.Request.Context(), admin.Username, buildID, req.Reason)
	respondSandbox(c, body, err, "sandbox package rollback")
}

// ── storage (存储管理) ───────────────────────────────────────────────

func (r *Router) apiSandboxStorageOverview(c *gin.Context) {
	body, err := r.sandbox.StorageOverview(c.Request.Context())
	respondSandbox(c, body, err, "sandbox storage overview")
}

func (r *Router) apiSandboxStorageWorkspaces(c *gin.Context) {
	if !validSandboxLimit(c) {
		return
	}
	body, err := r.sandbox.StorageWorkspaces(c.Request.Context(),
		sandboxQuery(c, "limit", "sort", "state"))
	respondSandbox(c, body, err, "sandbox storage workspaces")
}

func (r *Router) apiSandboxStorageArtifacts(c *gin.Context) {
	if !validSandboxLimit(c) {
		return
	}
	if v := c.Query("uid"); v != "" {
		if n, err := strconv.ParseInt(v, 10, 64); err != nil || n <= 0 {
			detail(c, http.StatusBadRequest, "uid 必须是正整数")
			return
		}
	}
	body, err := r.sandbox.StorageArtifacts(c.Request.Context(), sandboxQuery(c, "uid", "limit", "sort"))
	respondSandbox(c, body, err, "sandbox storage artifacts")
}

// apiSandboxPurgeWorkspace — POST /api/sandbox/storage/workspaces/:uid/purge
// (admin): empty one uid's persistent workspace volume. The optional reason is
// ledger-only (the upstream purge takes no body).
func (r *Router) apiSandboxPurgeWorkspace(c *gin.Context) {
	uid, err := strconv.ParseInt(strings.TrimSpace(c.Param("uid")), 10, 64)
	if err != nil || uid <= 0 {
		detail(c, http.StatusBadRequest, "uid 必须是正整数")
		return
	}
	var req sandboxActionRequest
	_ = c.ShouldBindJSON(&req)
	admin, _ := identityOf(c)
	body, err := r.sandbox.WithAuditContext(c.Request.Context()).PurgeWorkspace(c.Request.Context(), admin.Username, uid, req.Reason)
	respondSandbox(c, body, err, "sandbox workspace purge")
}

// sandboxArtifactPurgeRequest is the conditional artifact purge body: uid and
// before are optional, but at least one is required upstream (a blanket purge
// is rejected — the upstream 400 is echoed).
type sandboxArtifactPurgeRequest struct {
	UID    *int64 `json:"uid"`
	Before string `json:"before"`
	Reason string `json:"reason"`
}

func (r *Router) apiSandboxPurgeArtifacts(c *gin.Context) {
	var req sandboxArtifactPurgeRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		detail(c, http.StatusBadRequest, "请求体必须是 JSON（uid/before 可选）")
		return
	}
	if req.UID != nil && *req.UID <= 0 {
		detail(c, http.StatusBadRequest, "uid 必须是正整数")
		return
	}
	before := strings.TrimSpace(req.Before)
	if before != "" {
		// Contract: RFC3339 or a plain date (YYYY-MM-DD, interpreted by the
		// control plane); anything else is rejected before the upstream call.
		if _, err := time.Parse(time.RFC3339, before); err != nil {
			if _, dateErr := time.Parse("2006-01-02", before); dateErr != nil {
				detail(c, http.StatusBadRequest, "before 必须是 RFC3339 或 YYYY-MM-DD 时间")
				return
			}
		}
	}
	admin, _ := identityOf(c)
	body, err := r.sandbox.WithAuditContext(c.Request.Context()).PurgeArtifacts(c.Request.Context(), admin.Username, req.UID, before, req.Reason)
	respondSandbox(c, body, err, "sandbox artifacts purge")
}

// bindPackageSpecs parses and validates the resolve/install body. Only package
// specs are accepted — never shell commands: each spec is bounded, must not look
// like a pip option, and must not contain control characters. The upstream
// resolver stays the authority on syntax/extras/markers.
func bindPackageSpecs(c *gin.Context) ([]string, string, string, bool) {
	var req sandboxPackageSpecsRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		detail(c, http.StatusBadRequest, "请求体必须是 JSON（specs 必填）")
		return nil, "", "", false
	}
	specs := make([]string, 0, len(req.Specs))
	for _, raw := range req.Specs {
		spec := strings.TrimSpace(raw)
		if spec == "" {
			continue
		}
		if len([]rune(spec)) > maxPackageSpecRunes {
			detail(c, http.StatusBadRequest, "单个依赖 spec 不能超过 200 字符")
			return nil, "", "", false
		}
		if strings.HasPrefix(spec, "-") {
			detail(c, http.StatusBadRequest, "依赖 spec 不能以 - 开头（只接受包名/版本约束）")
			return nil, "", "", false
		}
		if hasControlRune(spec) {
			detail(c, http.StatusBadRequest, "依赖 spec 不能包含换行或控制字符")
			return nil, "", "", false
		}
		specs = append(specs, spec)
	}
	if len(specs) == 0 {
		detail(c, http.StatusBadRequest, "specs 至少需要一个依赖（例如 requests==2.32.3）")
		return nil, "", "", false
	}
	if len(specs) > maxPackageSpecs {
		detail(c, http.StatusBadRequest, "一次最多解析/安装 20 个依赖")
		return nil, "", "", false
	}
	python := strings.TrimSpace(req.Python)
	if python != "" {
		if len(python) > 16 || strings.Trim(python, "0123456789.") != "" {
			detail(c, http.StatusBadRequest, "python 版本格式无效（例如 3.12）")
			return nil, "", "", false
		}
	}
	return specs, python, strings.TrimSpace(req.Note), true
}

// hasControlRune reports whether s contains an ASCII control character (other
// than the already-trimmed whitespace), i.e. a value trying to smuggle a
// second command or option into the builder.
func hasControlRune(s string) bool {
	for _, r := range s {
		if r < 0x20 || r == 0x7f {
			return true
		}
	}
	return false
}

// validSandboxLimit validates the shared ?limit= window when present; the
// upstream clamps an omitted value to its own default.
func validSandboxLimit(c *gin.Context) bool {
	raw := strings.TrimSpace(c.Query("limit"))
	if raw == "" {
		return true
	}
	n, err := strconv.Atoi(raw)
	if err != nil || n < 1 || n > 500 {
		detail(c, http.StatusBadRequest, "limit 必须是 1..500 的整数")
		return false
	}
	return true
}

// packageJobID reads the :id path segment of a build job (UUID).
func packageJobID(c *gin.Context) (string, bool) {
	id := strings.TrimSpace(c.Param("id"))
	if id == "" || len(id) > 64 {
		detail(c, http.StatusBadRequest, "任务 ID 无效")
		return "", false
	}
	return id, true
}

const (
	maxPackageSpecs     = 20
	maxPackageSpecRunes = 200
)

// sandboxActionRequest is the optional confirm-dialog body of a sandbox write;
// the reason only feeds the app-admin ledger (the upstream API takes none).
type sandboxActionRequest struct {
	Reason string `json:"reason"`
}

// sandboxID reads the opaque upstream id from the :id path segment. Ids are
// UUIDs, so a generous bounded check is enough — the control plane answers 404
// for anything unknown, which the proxy passes through.
func sandboxID(c *gin.Context) (string, bool) {
	id := strings.TrimSpace(c.Param("id"))
	if id == "" || len(id) > 64 {
		detail(c, http.StatusBadRequest, "id must be a non-empty identifier (max 64 chars)")
		return "", false
	}
	return id, true
}

// validSandboxFilters rejects only the params the proxy must parse itself:
// uid (positive integer) and the shared page/pageSize window. Enum, date and
// timestamp filters are forwarded untouched on purpose — duplicating their
// validation here would drift from the control plane's contract.
func (r *Router) validSandboxFilters(c *gin.Context) bool {
	if v := c.Query("uid"); v != "" {
		if n, err := strconv.ParseInt(v, 10, 64); err != nil || n <= 0 {
			detail(c, http.StatusBadRequest, "uid must be a positive integer")
			return false
		}
	}
	if _, _, ok := r.parsePage(c); !ok {
		detail(c, http.StatusBadRequest, "page must be >= 1 and pageSize within 1..100")
		return false
	}
	return true
}

// sandboxQuery copies the whitelisted query params verbatim; absent params stay
// absent so the upstream defaults (page 1, pageSize 20) keep applying.
func sandboxQuery(c *gin.Context, keys ...string) url.Values {
	q := url.Values{}
	for _, key := range keys {
		if v := c.Query(key); v != "" {
			q.Set(key, v)
		}
	}
	return q
}

// respondSandbox writes a proxied body. Upstream 2xx JSON goes through byte for
// byte (no re-marshalling, so new upstream fields appear immediately); an empty
// 2xx body becomes {"ok":true}, the success shape the console expects from the
// two write endpoints.
func respondSandbox(c *gin.Context, body json.RawMessage, err error, what string) {
	if err != nil {
		sandboxError(c, err, what)
		return
	}
	if len(body) == 0 {
		c.JSON(http.StatusOK, gin.H{"ok": true})
		return
	}
	c.Data(http.StatusOK, "application/json; charset=utf-8", body)
}

// sandboxError maps the client's typed errors onto the console contract:
//   - not configured      -> 503 "sandbox 管理未配置" (other console pages intact)
//   - upstream 4xx        -> that status + its {detail} verbatim
//   - upstream 5xx / down -> 502 "sandbox 服务不可用" (cause goes to the logs)
//   - anything else       -> opaque 500 via serverError
func sandboxError(c *gin.Context, err error, what string) {
	var upstream *sandbox.UpstreamError
	switch {
	case errors.Is(err, sandbox.ErrNotConfigured):
		detail(c, http.StatusServiceUnavailable, "sandbox 管理未配置")
	case errors.As(err, &upstream):
		detail(c, upstream.Status, upstream.Detail)
	case errors.Is(err, sandbox.ErrUnavailable):
		slog.Warn("[SANDBOX_ADMIN] upstream unavailable", "what", what, "err", err)
		detail(c, http.StatusBadGateway, "sandbox 服务不可用")
	default:
		serverError(c, err, what)
	}
}
