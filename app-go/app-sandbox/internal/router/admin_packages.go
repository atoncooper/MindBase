package router

import (
	"net/http"
	"strconv"
	"strings"

	"app-sandbox/internal/dto"
	"app-sandbox/internal/repo"
	"app-sandbox/internal/service"

	"github.com/gin-gonic/gin"
)

// Package-layer admin endpoints (app-go/app-sandbox/README.md): token-protected,
// snake_case, Chinese {detail} errors and sandbox_audit actions package.*.
// viewer/admin separation is enforced by app-admin; app-sandbox only checks the
// shared admin token.

// parsePackageLimit reads ?limit= with the shared 1..100 clamp (default 50).
func parsePackageLimit(c *gin.Context) int {
	limit := 0
	if raw := strings.TrimSpace(c.Query("limit")); raw != "" {
		limit, _ = strconv.Atoi(raw)
	}
	if limit <= 0 {
		limit = 50
	}
	if limit > repo.MaxPageSize {
		limit = repo.MaxPageSize
	}
	return limit
}

func adminPackages(c *gin.Context, d Deps) {
	snapshot, err := d.Admin.Packages(c.Request.Context())
	if err != nil {
		respondError(c, err)
		return
	}
	c.JSON(http.StatusOK, dto.NewPackageView(snapshot))
}

func adminPackageEvents(c *gin.Context, d Deps) {
	source := strings.TrimSpace(c.Query("source"))
	events, err := d.Admin.PackageEvents(c.Request.Context(), source, parsePackageLimit(c))
	if err != nil {
		respondError(c, err)
		return
	}
	c.JSON(http.StatusOK, dto.NewPackageEventList(events))
}

func adminPackageJobs(c *gin.Context, d Deps) {
	limit := parsePackageLimit(c)
	jobs, err := d.Admin.PackageJobs(c.Request.Context(), limit)
	if err != nil {
		respondError(c, err)
		return
	}
	c.JSON(http.StatusOK, dto.NewPackageJobList(jobs, limit))
}

func adminPackageJob(c *gin.Context, d Deps) {
	id := strings.TrimSpace(c.Param("id"))
	if id == "" || len(id) > 64 {
		apiErr(c, http.StatusBadRequest, "任务 ID 无效")
		return
	}
	build, err := d.Admin.PackageJob(c.Request.Context(), id)
	if err != nil {
		respondError(c, err)
		return
	}
	c.JSON(http.StatusOK, dto.NewPackageJobView(build))
}

// packageSpecsRequest is the shared resolve/install body.
type packageSpecsRequest struct {
	Specs  []string `json:"specs"`
	Python string   `json:"python"`
	Note   string   `json:"note"`
}

func adminPackageResolve(c *gin.Context, d Deps) {
	var body packageSpecsRequest
	if err := c.ShouldBindJSON(&body); err != nil {
		apiErr(c, http.StatusBadRequest, "请求体必须是 JSON（specs 必填）")
		return
	}
	build, err := d.Admin.ResolvePackages(c.Request.Context(), body.Specs, body.Python,
		adminActor(c), currentRequestID(c))
	if err != nil {
		respondError(c, err)
		return
	}
	c.JSON(http.StatusAccepted, dto.NewPackageJobStarted(build))
}

func adminPackageInstall(c *gin.Context, d Deps) {
	var body packageSpecsRequest
	if err := c.ShouldBindJSON(&body); err != nil {
		apiErr(c, http.StatusBadRequest, "请求体必须是 JSON（specs 必填）")
		return
	}
	build, err := d.Admin.InstallPackages(c.Request.Context(), body.Specs, body.Note,
		adminActor(c), currentRequestID(c))
	if err != nil {
		respondError(c, err)
		return
	}
	c.JSON(http.StatusAccepted, dto.NewPackageJobStarted(build))
}

// rollbackRequest accepts both the snake_case contract field and the camelCase
// field the admin console sends (buildId).
type rollbackRequest struct {
	BuildID      string `json:"build_id"`
	BuildIDCamel string `json:"buildId"`
	Reason       string `json:"reason"`
}

func adminPackageRollback(c *gin.Context, d Deps) {
	var body rollbackRequest
	if err := c.ShouldBindJSON(&body); err != nil {
		apiErr(c, http.StatusBadRequest, "请求体必须是 JSON（build_id 必填）")
		return
	}
	buildID := strings.TrimSpace(body.BuildID)
	if buildID == "" {
		buildID = strings.TrimSpace(body.BuildIDCamel)
	}
	if buildID == "" {
		apiErr(c, http.StatusBadRequest, "build_id 必填")
		return
	}
	layer, tree, err := d.Admin.RollbackPackages(c.Request.Context(), buildID, adminActor(c), currentRequestID(c))
	if err != nil {
		respondError(c, err)
		return
	}
	c.JSON(http.StatusOK, dto.NewPackageRollbackResponse(layer, tree))
}

// ── PyPI search + versions (admin "安装依赖" picker) ──────────────────

// adminPackageSearch — GET /internal/admin/packages/search?q=&limit=: filters
// the cached PyPI project names. q is trimmed and bounded here so the console
// reads a precise Chinese detail; the service re-validates defensively.
func adminPackageSearch(c *gin.Context, d Deps) {
	query := strings.TrimSpace(c.Query("q"))
	if runes := len([]rune(query)); runes < 2 || runes > 64 {
		apiErr(c, http.StatusBadRequest, "q 必须是 2..64 字符的搜索关键词")
		return
	}
	limit := 20
	if raw := strings.TrimSpace(c.Query("limit")); raw != "" {
		parsed, err := strconv.Atoi(raw)
		if err != nil || parsed < 1 || parsed > 20 {
			apiErr(c, http.StatusBadRequest, "limit 必须是 1..20 的整数")
			return
		}
		limit = parsed
	}
	hits, err := d.Admin.SearchPackages(c.Request.Context(), query, limit)
	if err != nil {
		respondError(c, err)
		return
	}
	c.JSON(http.StatusOK, dto.NewPackageSearchResponse(query, hits))
}

// adminPackageVersions — GET /internal/admin/packages/versions?name=: the
// installable release list of one distribution (newest first).
func adminPackageVersions(c *gin.Context, d Deps) {
	name := strings.TrimSpace(c.Query("name"))
	if !service.ValidPackageName(name) {
		apiErr(c, http.StatusBadRequest, "name 必须是合法包名（1..128 位字母/数字/./_/-，且以字母或数字开头）")
		return
	}
	info, err := d.Admin.PackageVersions(c.Request.Context(), name)
	if err != nil {
		respondError(c, err)
		return
	}
	c.JSON(http.StatusOK, dto.NewPackageVersionsResponse(info))
}

// adminActor is the console operator recorded on package.* audit rows (the
// admin proxy forwards it; app-sandbox itself does not authenticate users).
func adminActor(c *gin.Context) string {
	if actor := strings.TrimSpace(c.GetHeader("X-Admin-Actor")); actor != "" {
		return actor
	}
	return "admin"
}
