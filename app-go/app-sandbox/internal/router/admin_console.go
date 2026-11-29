package router

import (
	"errors"
	"net/http"
	"strconv"
	"strings"

	"app-sandbox/internal/dto"
	"app-sandbox/internal/service"

	"github.com/gin-gonic/gin"
)

// Admin ops terminal (运维终端): list connectable live leases and run one shell
// command at a time inside the selected sandbox. Both routes sit on the
// X-Admin-Token group; every command is audited as console.exec.

// adminConsoleTargets serves GET /internal/admin/console/targets?limit=
// (default 50, 1..100) with active leases that have a runtime sandbox id.
func adminConsoleTargets(c *gin.Context, d Deps) {
	limit := 0
	if raw := strings.TrimSpace(c.Query("limit")); raw != "" {
		n, err := strconv.Atoi(raw)
		if err != nil || n < 1 || n > 100 {
			apiErr(c, http.StatusBadRequest, "limit 必须是 1..100 的整数")
			return
		}
		limit = n
	}
	targets, err := d.Admin.ConsoleTargets(c.Request.Context(), limit)
	if err != nil {
		respondConsoleError(c, err)
		return
	}
	c.JSON(http.StatusOK, dto.NewConsoleTargetsView(targets))
}

// adminConsoleExec serves POST /internal/admin/console/exec with
// {lease_id, command, timeout_seconds?}; the control plane validates the command
// window (1..8192 bytes) and timeout (1..30s, default 15).
func adminConsoleExec(c *gin.Context, d Deps) {
	var req dto.ConsoleExecRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		apiErr(c, http.StatusBadRequest, "请求体必须是 JSON（lease_id / command 必填）")
		return
	}
	result, err := d.Admin.ConsoleExec(c.Request.Context(), req.LeaseID, req.Command, req.Cwd, req.TimeoutSeconds)
	if err != nil {
		respondConsoleError(c, err)
		return
	}
	c.JSON(http.StatusOK, dto.NewConsoleExecView(result))
}

// respondConsoleError maps the console domain errors onto the Chinese {detail}
// contract: 400 validation, 404 unknown lease, 409 lease not connectable,
// 502 runtime failure; everything else falls back to the shared mapping.
func respondConsoleError(c *gin.Context, err error) {
	switch {
	case errors.Is(err, service.ErrValidation):
		apiErr(c, http.StatusBadRequest, validationDetail(err))
	case errors.Is(err, service.ErrNotFound):
		apiErr(c, http.StatusNotFound, "租约不存在")
	case errors.Is(err, service.ErrConflict):
		apiErr(c, http.StatusConflict, "租约当前不可连接（仅 ready/idle/busy 且有运行时沙箱 ID）")
	case errors.Is(err, service.ErrRuntimeUnavailable):
		apiErr(c, http.StatusBadGateway, "沙箱运行时执行失败，请稍后重试")
	default:
		respondError(c, err)
	}
}

// validationDetail strips the internal sentinel prefix so the console only shows
// the actionable Chinese reason.
func validationDetail(err error) string {
	return strings.TrimSpace(strings.TrimPrefix(err.Error(), service.ErrValidation.Error()+":"))
}
