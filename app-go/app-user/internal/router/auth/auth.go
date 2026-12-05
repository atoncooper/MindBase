package router

import (
	"app-user/internal/utils"
	"errors"
	"net/http"
	"strconv"
	"time"

	authdto "app-user/internal/dto/auth"
	"app-user/internal/service/auth"

	"github.com/gin-gonic/gin"
)

// registerAuth mounts all user-facing /auth/* endpoints (routes match the
// Python backend exactly so the frontend's authApi is untouched).
func registerAuth(e *gin.Engine, d Deps) {
	g := e.Group("/auth")
	// Per-IP fixed-window guard on the whole /auth surface (fail-open when
	// Redis is down). Credential endpoints have their own rlIP/rlKey guards;
	// this coarse bucket only needs to stop scripted floods. 20/s is the
	// normal page-load budget (profile + security + features + auth provider),
	// while the old 5/s produced false 429s on /auth/profile.
	g.Use(func(c *gin.Context) {
		ip := utils.ClientIP(c.Request.Header.Get("X-Forwarded-For"),
			c.Request.Header.Get("X-Real-IP"), c.Request.RemoteAddr)
		if !d.IPGuard.Allow(c.Request.Context(), "ip:"+ip, 20, time.Second) {
			retry := d.IPGuard.RetryAfter(c.Request.Context(), "ip:"+ip)
			c.Header("Retry-After", strconv.Itoa(retry))
			c.AbortWithStatusJSON(http.StatusTooManyRequests, gin.H{"detail": "请求过于频繁，请稍后再试"})
			return
		}
		c.Next()
	})

	// public
	g.GET("/features", featuresHandler(d))
	g.GET("/captcha", getCaptcha(d))
	g.GET("/google/options", googleOptions(d))
	g.POST("/google/login", googleLogin(d))
	g.POST("/login", passwordLogin(d))
	g.GET("/attest/challenge", attestChallenge(d))
	g.POST("/attest", attestDevice(d))
	g.POST("/register/email/send-code", registerSendCode(d))
	g.POST("/register/email", registerEmail(d))
	g.POST("/password/reset-request", passwordResetRequest(d))
	g.POST("/password/reset", passwordReset(d))

	// authenticated
	authed := g.Group("", authGuard(d))
	authed.GET("/me", getMe(d))
	authed.DELETE("/token", logoutCurrent(d))
	authed.GET("/tokens", listSessions(d))
	authed.DELETE("/tokens", logoutAll(d))
	authed.DELETE("/tokens/:session_id", revokeSession(d))
	authed.GET("/profile", getProfile(d))
	authed.PATCH("/profile", updateProfile(d))
	authed.POST("/password/set", setPassword(d))
	authed.PATCH("/password", changePassword(d))
	authed.PUT("/email", bindEmail(d))
	authed.DELETE("/email", unbindEmail(d))
	authed.POST("/email/send-code", emailSendCode(d))
	authed.POST("/email/verify", emailVerify(d))
	authed.GET("/devices", listDevices(d))
	authed.GET("/security", getSecurity(d))
	authed.POST("/google/bind", googleBind(d))

	// Coding Plan moved to the settings domain (user configuration, not
	// identity): /settings/coding-plans on the settings listener (8015).
}

// ── shared helpers ───────────────────────────────────────────────────

// featuresHandler reports enabled login channels (frontend show/hide).
func featuresHandler(d Deps) gin.HandlerFunc {
	return func(c *gin.Context) {
		c.JSON(http.StatusOK, authdto.Features{
			EmailRegisterEnabled: d.Cfg.Email.Enabled,
			GoogleEnabled:        d.Google != nil && d.Google.Enabled(),
		})
	}
}

// authGuard resolves the caller's uid from the session token (Authorization
// Bearer) and stores it on the context; 401 otherwise. Disabled/soft-deleted
// accounts are rejected even when the token itself has not expired.
func authGuard(d Deps) gin.HandlerFunc {
	return func(c *gin.Context) {
		token := extractToken(c)
		if token == "" {
			apiErr(c, http.StatusUnauthorized, "未提供认证 token")
			return
		}
		uid := d.Tokens.Validate(c.Request.Context(), token)
		if uid == 0 {
			apiErr(c, http.StatusUnauthorized, "token 无效或已过期")
			return
		}
		if err := d.Auth.CheckActive(c.Request.Context(), uid); err != nil {
			if errors.Is(err, service.ErrAccountDisabled) {
				apiErr(c, http.StatusUnauthorized, err.Error())
				return
			}
			// DB/status lookup failure fails closed without leaking internals.
			apiErr(c, http.StatusUnauthorized, "认证服务暂不可用")
			return
		}
		c.Set("uid", uid)
		c.Set("session_token", token)
		c.Next()
	}
}

func currentUID(c *gin.Context) int64 {
	v, _ := c.Get("uid")
	uid, _ := v.(int64)
	return uid
}

func currentToken(c *gin.Context) string {
	v, _ := c.Get("session_token")
	s, _ := v.(string)
	return s
}

// requireCaptcha verifies the graphical captcha (fail-open when the gate is
// degraded). Single-use: consumed on success and failure.
func requireCaptcha(d Deps, c *gin.Context, captchaID, captchaCode, endpoint string) bool {
	if d.Captcha.Verify(c.Request.Context(), captchaID, captchaCode) {
		return true
	}
	if captchaID != "" && captchaCode != "" {
		apiErr(c, http.StatusBadRequest, "图形验证码错误或已过期")
	} else {
		apiErr(c, http.StatusBadRequest, "请输入图形验证码")
	}
	return false
}

// clientIP is the shared per-request IP extraction (proxy-aware).
func clientIP(c *gin.Context) string {
	return utils.ClientIP(c.Request.Header.Get("X-Forwarded-For"),
		c.Request.Header.Get("X-Real-IP"), c.Request.RemoteAddr)
}

// rlIP — per-endpoint per-IP guard; renders 429 + Retry-After and returns
// false when the limit is hit.
func rlIP(d Deps, c *gin.Context, name string) bool {
	return rlKey(d, c, name, "ip:"+clientIP(c))
}

// rlKey — per-endpoint guard for an arbitrary dimension value (identifier,
// phone, email, uid...).
func rlKey(d Deps, c *gin.Context, name, value string) bool {
	allowed, retryAfter := d.RateLimits.Allow(c.Request.Context(), name, value)
	if !allowed {
		apiErr(c, http.StatusTooManyRequests, "请求过于频繁，请稍后再试", retryAfter)
		return false
	}
	return true
}

// userPayload builds the TokenResponse.user_info object.
func (d Deps) userPayload(uid int64) authdto.UserInfo {
	info, err := d.Auth.GetUserByUID(uid)
	if err != nil || info == nil {
		// Degraded lookup: still echo the authenticated uid so the login
		// envelope keeps its shape (the account row exists, roles default free).
		return authdto.UserInfo{UID: uid, Status: "active", Roles: []string{"free"}}
	}
	if len(info.Roles) == 0 {
		info.Roles = []string{"free"}
	}
	return authdto.UserInfo{
		UID:      info.UID,
		Nickname: info.Nickname,
		Avatar:   info.Avatar,
		Status:   info.Status,
		Roles:    info.Roles,
	}
}
