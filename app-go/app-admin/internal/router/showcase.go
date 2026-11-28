// Showcase CMS endpoints: /api/showcase (viewer read) + admin-only writes,
// plus the public GET /api/showcase/public registered OUTSIDE the session gate
// (landing-page content is public and contains no account data).
package router

import (
	"errors"
	"net/http"
	"strconv"

	"app-admin/internal/dto"
	"app-admin/internal/repo"
	"app-admin/internal/service"

	"github.com/gin-gonic/gin"
)

// registerShowcaseRoutes mounts the admin-side showcase CMS.
func (r *Router) registerShowcaseRoutes(api *gin.RouterGroup) {
	api.GET("/showcase", r.apiShowcaseList)
	admin := api.Group("/showcase", requireAdmin())
	admin.POST("", r.apiShowcaseCreate)
	admin.PUT("/:id", r.apiShowcaseUpdate)
	admin.DELETE("/:id", r.apiShowcaseDelete)
	admin.POST("/reorder", r.apiShowcaseReorder)
}

// apiShowcaseList GET /api/showcase — full catalog (viewer+).
func (r *Router) apiShowcaseList(c *gin.Context) {
	result, err := r.showcase.List()
	if err != nil {
		serverError(c, err, "showcase list")
		return
	}
	c.JSON(http.StatusOK, result)
}

// apiShowcasePublic GET /api/showcase/public — enabled sections only, no auth.
func (r *Router) apiShowcasePublic(c *gin.Context) {
	result, err := r.showcase.Public()
	if err != nil {
		serverError(c, err, "showcase public")
		return
	}
	c.JSON(http.StatusOK, result)
}

// apiShowcaseCreate POST /api/showcase (admin).
func (r *Router) apiShowcaseCreate(c *gin.Context) {
	var req dto.ShowcaseItemRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		detail(c, http.StatusBadRequest, "请求体格式不正确")
		return
	}
	result, err := r.showcase.Create(operatorOf(c), req)
	if err != nil {
		showcaseError(c, err, "showcase create")
		return
	}
	c.JSON(http.StatusOK, result)
}

// apiShowcaseUpdate PUT /api/showcase/:id — full update (admin).
func (r *Router) apiShowcaseUpdate(c *gin.Context) {
	id, ok := showcaseID(c)
	if !ok {
		return
	}
	var req dto.ShowcaseItemRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		detail(c, http.StatusBadRequest, "请求体格式不正确")
		return
	}
	result, err := r.showcase.Update(operatorOf(c), id, req)
	if err != nil {
		showcaseError(c, err, "showcase update")
		return
	}
	c.JSON(http.StatusOK, result)
}

// apiShowcaseDelete DELETE /api/showcase/:id (admin).
func (r *Router) apiShowcaseDelete(c *gin.Context) {
	id, ok := showcaseID(c)
	if !ok {
		return
	}
	if err := r.showcase.Delete(operatorOf(c), id); err != nil {
		showcaseError(c, err, "showcase delete")
		return
	}
	c.JSON(http.StatusOK, gin.H{"ok": true})
}

// apiShowcaseReorder POST /api/showcase/reorder (admin).
func (r *Router) apiShowcaseReorder(c *gin.Context) {
	var req dto.ShowcaseReorderRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		detail(c, http.StatusBadRequest, "请求体格式不正确")
		return
	}
	if err := r.showcase.Reorder(operatorOf(c), req.IDs); err != nil {
		showcaseError(c, err, "showcase reorder")
		return
	}
	c.JSON(http.StatusOK, gin.H{"ok": true})
}

// showcaseError maps CMS errors onto the HTTP contract.
func showcaseError(c *gin.Context, err error, what string) {
	var invalid *service.ValidationError
	switch {
	case errors.As(err, &invalid):
		detail(c, http.StatusBadRequest, invalid.Msg)
	case errors.Is(err, repo.ErrShowcaseNotFound):
		detail(c, http.StatusNotFound, "展品不存在")
	case errors.Is(err, repo.ErrShowcaseKeyExists):
		detail(c, http.StatusConflict, "key 已存在")
	default:
		serverError(c, err, what)
	}
}

func showcaseID(c *gin.Context) (int64, bool) {
	id, err := strconv.ParseInt(c.Param("id"), 10, 64)
	if err != nil || id <= 0 {
		detail(c, http.StatusBadRequest, "无效的展品 ID")
		return 0, false
	}
	return id, true
}
