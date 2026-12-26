// Package router is the app-sandbox HTTP surface (Gin):
//
//	GET    /v1/executions            list the caller's executions (?limit=, default 20, max 50)
//	POST   /v1/executions            create an execution (202)
//	GET    /v1/executions/:id        poll status/result
//	GET    /v1/executions/:id/events SSE stream
//	POST   /v1/executions/:id/cancel cancel (204, idempotent)
//	GET    /v1/files/read            offset-addressed text file read
//	POST   /v1/files/write           write one text file into /workspace
//	GET    /internal/leases          list leases (admin)
//	DELETE /internal/leases/:id      force release
//	DELETE /v1/leases?projectId=     release a project's leases (app-ts purge)
//	GET    /health /ready /metrics
//
// Auth: /v1 and /internal require the shared gateway consumer key (X-API-Key or
// apikey); /v1 additionally requires the gateway-injected X-Uid. Identity never
// comes from the request body. Errors use the repo-wide {"detail": ...} shape
// and every JSON response is defined by internal/dto.
package router

import (
	"context"
	"crypto/subtle"
	"errors"
	"log/slog"
	"net/http"
	"strconv"
	"strings"
	"time"

	"app-sandbox/internal/config"
	"app-sandbox/internal/dto"
	"app-sandbox/internal/infra/metrics"
	"app-sandbox/internal/logger"
	"app-sandbox/internal/service"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
)

// Deps carries the wired dependencies of the HTTP layer.
type Deps struct {
	Cfg         *config.Config
	Executions  *service.ExecutionService
	Leases      *service.LeaseManager
	Files       *service.FileService
	Metrics     *metrics.Metrics
	RuntimeName string
	// Admin serves the internal admin API (/internal/admin/*, X-Admin-Token).
	Admin *service.AdminService
	// PingDB reports database readiness for /ready (nil = skip the check).
	PingDB func(ctx context.Context) error
	// RuntimeProbe reports sandbox-backend readiness for /ready (nil = skip).
	RuntimeProbe func(ctx context.Context) error
}

// New builds the engine.
func New(d Deps) *gin.Engine {
	gin.SetMode(gin.ReleaseMode)
	e := gin.New()
	e.SetTrustedProxies(nil)
	e.Use(logger.GinRecovery(), requestID(), logger.GinLogger(logger.GinLoggerOptions{
		Enabled:   d.Cfg.Server.AccessLog.Enabled,
		Slow:      time.Duration(d.Cfg.Server.AccessLog.SlowMS) * time.Millisecond,
		SkipPaths: d.Cfg.Server.AccessLog.SkipPaths,
	}), bodyLimit(d.Cfg.Server.MaxBodyBytes), securityHeaders())
	e.HandleMethodNotAllowed = true

	registerOps(e, d)
	registerAdmin(e, d)
	registerInternal(e.Group("/internal", apiKeyAuth(d.Cfg)), d)
	registerExecutions(e.Group("/v1", apiKeyAuth(d.Cfg), requireUID), d)

	e.NoRoute(func(c *gin.Context) { apiErr(c, http.StatusNotFound, "接口不存在") })
	e.NoMethod(func(c *gin.Context) { apiErr(c, http.StatusMethodNotAllowed, "不支持的请求方法") })
	return e
}

// ── middleware ───────────────────────────────────────────────────────

// bodyLimit rejects oversized JSON requests before they reach a handler.
func bodyLimit(maxBytes int64) gin.HandlerFunc {
	return func(c *gin.Context) {
		if maxBytes <= 0 {
			c.Next()
			return
		}
		if c.Request.ContentLength > maxBytes {
			apiErr(c, http.StatusRequestEntityTooLarge, "请求体过大")
			c.Abort()
			return
		}
		c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, maxBytes)
		c.Next()
	}
}

func requestID() gin.HandlerFunc {
	return func(c *gin.Context) {
		id := strings.TrimSpace(c.GetHeader("X-Request-Id"))
		if !validRequestID(id) {
			id = uuid.NewString()
		}
		c.Set("request_id", id)
		c.Header("X-Request-Id", id)
		c.Next()
	}
}

// validRequestID bounds the caller-supplied id so it always fits the audit
// column and cannot inject control characters into logs.
func validRequestID(id string) bool {
	if id == "" || len(id) > 64 {
		return false
	}
	for i := 0; i < len(id); i++ {
		ch := id[i]
		if (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') || ch == '.' || ch == '_' || ch == '-' || ch == ':' {
			continue
		}
		return false
	}
	return true
}

func securityHeaders() gin.HandlerFunc {
	return func(c *gin.Context) {
		c.Header("X-Content-Type-Options", "nosniff")
		c.Header("Cache-Control", "no-store")
		c.Next()
	}
}

// apiKeyAuth enforces the shared gateway consumer key. An unconfigured key fails
// closed (401) so a misconfigured deployment cannot expose the control plane.
func apiKeyAuth(cfg *config.Config) gin.HandlerFunc {
	return func(c *gin.Context) {
		expected := strings.TrimSpace(cfg.Auth.APIKey)
		if expected == "" {
			apiErr(c, http.StatusUnauthorized, "服务未配置 API Key")
			c.Abort()
			return
		}
		provided := strings.TrimSpace(c.GetHeader("X-API-Key"))
		if provided == "" {
			provided = strings.TrimSpace(c.GetHeader("apikey"))
		}
		if subtle.ConstantTimeCompare([]byte(provided), []byte(expected)) != 1 {
			apiErr(c, http.StatusUnauthorized, "无效的 API Key")
			c.Abort()
			return
		}
		c.Next()
	}
}

// requireUID parses the gateway-injected X-Uid; identity never comes from the body.
func requireUID(c *gin.Context) {
	raw := strings.TrimSpace(c.GetHeader("X-Uid"))
	if raw == "" {
		apiErr(c, http.StatusUnauthorized, "未提供 X-Uid")
		c.Abort()
		return
	}
	uid, err := strconv.ParseInt(raw, 10, 64)
	if err != nil || uid <= 0 {
		apiErr(c, http.StatusUnauthorized, "X-Uid 无效")
		c.Abort()
		return
	}
	c.Set("uid", uid)
	c.Next()
}

func currentUID(c *gin.Context) int64 {
	if v, ok := c.Get("uid"); ok {
		if uid, ok := v.(int64); ok {
			return uid
		}
	}
	return 0
}

func currentRequestID(c *gin.Context) string { return c.GetString("request_id") }

// ── error mapping ────────────────────────────────────────────────────

func apiErr(c *gin.Context, status int, detail string) {
	c.JSON(status, dto.ErrorResponse{Detail: detail})
}

// packageSearchDetail unwraps the user-facing Chinese copy of a package search
// failure (never the internal sentinel text).
func packageSearchDetail(err error, fallback string) string {
	var searchErr *service.PackageSearchError
	if errors.As(err, &searchErr) && searchErr.Detail != "" {
		return searchErr.Detail
	}
	return fallback
}

// respondError maps domain errors onto the HTTP contract:
//   - validation            -> 400
//   - not found / foreign   -> 404 (never leak another tenant's ids)
//   - quota                 -> 429 {detail, kind, limit, used, resetAt, tier, upgradeSku}
//   - admission queue full  -> 503
//   - admission queue timed out -> 429
//   - anything else         -> 500
func respondError(c *gin.Context, err error) {
	var quotaErr *service.QuotaExceededError
	switch {
	case errors.As(err, &quotaErr):
		c.JSON(http.StatusTooManyRequests, dto.NewQuotaErrorResponse(quotaErr))
	case errors.Is(err, service.ErrValidation):
		apiErr(c, http.StatusBadRequest, err.Error())
	case errors.Is(err, service.ErrNotFound), errors.Is(err, service.ErrForbidden):
		apiErr(c, http.StatusNotFound, "执行记录或租约不存在")
	case errors.Is(err, service.ErrQueueFull):
		c.JSON(http.StatusServiceUnavailable, dto.QueueErrorResponse{Detail: "沙箱执行队列已满，请稍后重试", Kind: "sandbox_queue"})
	case errors.Is(err, service.ErrQueueTimeout):
		c.JSON(http.StatusTooManyRequests, dto.QueueErrorResponse{Detail: "沙箱执行排队超时，请稍后重试", Kind: "sandbox_queue"})
	case errors.Is(err, service.ErrConflict):
		apiErr(c, http.StatusConflict, "资源当前状态不允许该操作")
	case errors.Is(err, service.ErrRuntimeUnavailable):
		apiErr(c, http.StatusBadGateway, "沙箱运行时不可用")
	case errors.Is(err, service.ErrWorkspaceBusy):
		apiErr(c, http.StatusConflict, "工作区正在被租约或执行占用，无法清理")
	case errors.Is(err, service.ErrStorageDisabled):
		apiErr(c, http.StatusServiceUnavailable, "存储生命周期功能未启用")
	case errors.Is(err, service.ErrPackagesDisabled):
		apiErr(c, http.StatusServiceUnavailable, "依赖管理未启用（packages.enabled=false）")
	case errors.Is(err, service.ErrPackageJobNotFound):
		apiErr(c, http.StatusNotFound, "依赖任务不存在")
	case errors.Is(err, service.ErrBuildNotPublished):
		apiErr(c, http.StatusConflict, "该构建不是已发布的安装构建，无法回滚")
	case errors.Is(err, service.ErrPackageQueueFull):
		apiErr(c, http.StatusServiceUnavailable, "依赖任务队列已满，请稍后重试")
	case errors.Is(err, service.ErrPackageIndexUnavailable):
		apiErr(c, http.StatusServiceUnavailable, packageSearchDetail(err, "包索引不可用，请检查沙箱出口网络/代理"))
	case errors.Is(err, service.ErrPackageNotFound):
		apiErr(c, http.StatusNotFound, packageSearchDetail(err, "包不存在"))
	case errors.Is(err, context.Canceled):
		apiErr(c, http.StatusRequestTimeout, "请求已取消")
	case errors.Is(err, context.DeadlineExceeded):
		apiErr(c, http.StatusGatewayTimeout, "请求超时")
	default:
		slog.Error("[HTTP] unhandled error", "path", c.FullPath(), "err", err)
		apiErr(c, http.StatusInternalServerError, "内部错误")
	}
}
