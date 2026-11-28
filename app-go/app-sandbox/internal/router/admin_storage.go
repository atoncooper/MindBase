package router

import (
	"net/http"
	"strconv"
	"strings"
	"time"

	"app-sandbox/internal/dto"
	"app-sandbox/internal/repo"

	"github.com/gin-gonic/gin"
)

// Storage admin endpoints (contract §4): token-protected, snake_case payloads,
// Chinese errors and sandbox_audit actions storage.*. viewer/admin separation is
// enforced by app-admin; app-sandbox only knows the shared admin token.

// parseLimit extracts the storage API's ?limit= (default 20, max 100). page
// remains optional and defaults to 1.
func parseStorageLimit(c *gin.Context) (page, pageSize int) {
	page, _ = strconv.Atoi(strings.TrimSpace(c.Query("page")))
	pageSize, _ = strconv.Atoi(strings.TrimSpace(c.Query("limit")))
	if pageSize <= 0 {
		pageSize, _ = strconv.Atoi(strings.TrimSpace(c.Query("pageSize")))
	}
	return page, pageSize
}

func adminStorageOverview(c *gin.Context, d Deps) {
	overview, err := d.Admin.StorageOverview(c.Request.Context())
	if err != nil {
		respondError(c, err)
		return
	}
	c.JSON(http.StatusOK, dto.NewStorageOverviewView(overview))
}

func adminStorageWorkspaces(c *gin.Context, d Deps) {
	page, pageSize := parseStorageLimit(c)
	result, err := d.Admin.StorageWorkspaces(c.Request.Context(), repo.WorkspaceFilter{
		State:    strings.TrimSpace(c.Query("state")),
		Sort:     strings.TrimSpace(c.Query("sort")),
		Page:     page,
		PageSize: pageSize,
	})
	if err != nil {
		respondError(c, err)
		return
	}
	c.JSON(http.StatusOK, dto.NewWorkspaceStoragePage(result))
}

func adminStorageWorkspacePurge(c *gin.Context, d Deps) {
	uid, err := strconv.ParseInt(strings.TrimSpace(c.Param("uid")), 10, 64)
	if err != nil || uid <= 0 {
		apiErr(c, http.StatusBadRequest, "uid 无效")
		return
	}
	if _, err := d.Admin.PurgeWorkspace(c.Request.Context(), uid, currentRequestID(c)); err != nil {
		respondError(c, err)
		return
	}
	c.Status(http.StatusNoContent)
}

func adminStorageArtifacts(c *gin.Context, d Deps) {
	uid, ok := parseUIDQuery(c)
	if !ok {
		return
	}
	page, pageSize := parseStorageLimit(c)
	result, err := d.Admin.StorageArtifacts(c.Request.Context(), repo.ArtifactFilter{
		UID:      uid,
		Sort:     strings.TrimSpace(c.Query("sort")),
		Page:     page,
		PageSize: pageSize,
	})
	if err != nil {
		respondError(c, err)
		return
	}
	c.JSON(http.StatusOK, dto.NewArtifactStoragePage(result))
}

type purgeArtifactsRequest struct {
	UID    *int64 `json:"uid"`
	Before string `json:"before"`
}

func adminStorageArtifactsPurge(c *gin.Context, d Deps) {
	var body purgeArtifactsRequest
	if err := c.ShouldBindJSON(&body); err != nil {
		apiErr(c, http.StatusBadRequest, "请求体格式错误")
		return
	}
	var before *time.Time
	if raw := strings.TrimSpace(body.Before); raw != "" {
		parsed, perr := parseFlexibleTime(raw)
		if perr != nil {
			apiErr(c, http.StatusBadRequest, "before 时间格式无效")
			return
		}
		before = &parsed
	}
	deleted, err := d.Admin.PurgeArtifacts(c.Request.Context(), body.UID, before, currentRequestID(c))
	if err != nil {
		respondError(c, err)
		return
	}
	c.JSON(http.StatusOK, dto.PurgeArtifactsResponse{Deleted: deleted})
}

// parseFlexibleTime accepts RFC3339 or a plain date (UTC midnight).
func parseFlexibleTime(raw string) (time.Time, error) {
	if parsed, err := time.Parse(time.RFC3339, raw); err == nil {
		return parsed, nil
	}
	return time.Parse("2006-01-02", raw)
}
