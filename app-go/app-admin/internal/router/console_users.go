// Console account management endpoints: /api/console/users.
//
// Deliberately separate from GET /api/users (the read-only BUSINESS user
// lookup) — these accounts are the admin console's own admin_user rows. All
// routes are admin-only; the module never touches the payment database, so it
// keeps working when app_pay is disabled.
//
// Every error speaks the {"detail": ...} contract; account error messages are
// Chinese (enterprise console contract).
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

// registerConsoleUserRoutes mounts /api/console/users behind requireAdmin.
func (r *Router) registerConsoleUserRoutes(api *gin.RouterGroup) {
	group := api.Group("/console/users", requireAdmin())
	group.GET("", r.apiConsoleListUsers)
	group.POST("", r.apiConsoleCreateUser)
	group.PATCH("/:id", r.apiConsoleUpdateUser)
	group.GET("/:id/profile", r.apiGetManagedProfile)
	group.PATCH("/:id/profile", r.apiUpdateManagedProfile)
	group.POST("/:id/status", r.apiConsoleSetStatus)
	group.POST("/:id/unlock", r.apiConsoleUnlock)
	group.POST("/:id/invite", r.apiConsoleInvite)
	group.POST("/:id/sessions", r.apiConsoleRevokeSessions)
	group.POST("/:id/password", r.apiConsoleResetPassword)
	group.DELETE("/:id", r.apiConsoleDeleteUser)
}

// apiConsoleListUsers GET /api/console/users — every account, username ASC.
func (r *Router) apiConsoleListUsers(c *gin.Context) {
	result, err := r.console.List()
	if err != nil {
		serverError(c, err, "console users")
		return
	}
	c.JSON(http.StatusOK, result)
}

// apiConsoleCreateUser POST /api/console/users.
func (r *Router) apiConsoleCreateUser(c *gin.Context) {
	var req dto.ConsoleUserCreateRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		detail(c, http.StatusBadRequest, "请求体格式不正确")
		return
	}
	result, err := r.console.WithAuditContext(c.Request.Context()).Create(operatorOf(c), req)
	if err != nil {
		consoleUserError(c, err, "console user create")
		return
	}
	c.JSON(http.StatusOK, result)
}

// apiConsoleUpdateUser PATCH /api/console/users/:id — profile / role update.
func (r *Router) apiConsoleUpdateUser(c *gin.Context) {
	id, ok := consoleUserID(c)
	if !ok {
		return
	}
	me, ok := identityOf(c)
	if !ok {
		detail(c, http.StatusUnauthorized, "login required")
		return
	}
	var req dto.ConsoleUserUpdateRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		detail(c, http.StatusBadRequest, "请求体格式不正确")
		return
	}
	if err := r.console.WithAuditContext(c.Request.Context()).Update(me.Username, me.UserID, id, req); err != nil {
		consoleUserError(c, err, "console user update")
		return
	}
	c.JSON(http.StatusOK, gin.H{"ok": true})
}

// apiConsoleSetStatus POST /api/console/users/:id/status
// body {"status":"active"|"disabled","reason"?}.
func (r *Router) apiConsoleSetStatus(c *gin.Context) {
	id, ok := consoleUserID(c)
	if !ok {
		return
	}
	me, ok := identityOf(c)
	if !ok {
		detail(c, http.StatusUnauthorized, "login required")
		return
	}
	var req struct {
		Status string `json:"status"`
		Reason string `json:"reason"`
	}
	if err := c.ShouldBindJSON(&req); err != nil {
		detail(c, http.StatusBadRequest, "请求体格式不正确")
		return
	}
	if err := r.console.WithAuditContext(c.Request.Context()).SetStatus(me.Username, me.UserID, id, req.Status, req.Reason); err != nil {
		consoleUserError(c, err, "console user status")
		return
	}
	c.JSON(http.StatusOK, gin.H{"ok": true})
}

// apiConsoleUnlock POST /api/console/users/:id/unlock — clears failed_logins
// and locked_until after an account lockout.
func (r *Router) apiConsoleUnlock(c *gin.Context) {
	id, ok := consoleUserID(c)
	if !ok {
		return
	}
	if err := r.console.WithAuditContext(c.Request.Context()).Unlock(operatorOf(c), id); err != nil {
		consoleUserError(c, err, "console user unlock")
		return
	}
	c.JSON(http.StatusOK, gin.H{"ok": true})
}

// apiConsoleInvite POST /api/console/users/:id/invite — rotates the activation
// link and returns the raw token exactly once.
func (r *Router) apiConsoleInvite(c *gin.Context) {
	id, ok := consoleUserID(c)
	if !ok {
		return
	}
	result, err := r.console.WithAuditContext(c.Request.Context()).Invite(operatorOf(c), id)
	if err != nil {
		consoleUserError(c, err, "console user invite")
		return
	}
	c.JSON(http.StatusOK, result)
}

// apiConsoleRevokeSessions POST /api/console/users/:id/sessions — logout
// everywhere for that account.
func (r *Router) apiConsoleRevokeSessions(c *gin.Context) {
	id, ok := consoleUserID(c)
	if !ok {
		return
	}
	if err := r.console.WithAuditContext(c.Request.Context()).RevokeSessions(operatorOf(c), id); err != nil {
		consoleUserError(c, err, "console user sessions")
		return
	}
	c.JSON(http.StatusOK, gin.H{"ok": true})
}

// apiConsoleResetPassword POST /api/console/users/:id/password
// body {"password": <policy-compliant>}. Forces a change on next login, clears
// any lock and drops every session of that account.
func (r *Router) apiConsoleResetPassword(c *gin.Context) {
	id, ok := consoleUserID(c)
	if !ok {
		return
	}
	var req struct {
		Password string `json:"password"`
	}
	if err := c.ShouldBindJSON(&req); err != nil {
		detail(c, http.StatusBadRequest, "请求体格式不正确")
		return
	}
	if err := r.console.WithAuditContext(c.Request.Context()).ResetPassword(operatorOf(c), id, req.Password); err != nil {
		consoleUserError(c, err, "console user password reset")
		return
	}
	c.JSON(http.StatusOK, gin.H{"ok": true})
}

// apiConsoleDeleteUser DELETE /api/console/users/:id — refuses self-deletion
// and deletion of the last active admin; also drops the target's sessions.
func (r *Router) apiConsoleDeleteUser(c *gin.Context) {
	id, ok := consoleUserID(c)
	if !ok {
		return
	}
	me, ok := identityOf(c)
	if !ok {
		detail(c, http.StatusUnauthorized, "login required")
		return
	}
	if err := r.console.WithAuditContext(c.Request.Context()).Delete(me.UserID, me.Username, id); err != nil {
		consoleUserError(c, err, "console user delete")
		return
	}
	c.JSON(http.StatusOK, gin.H{"ok": true})
}

// consoleUserError maps account-service errors onto the HTTP contract.
func consoleUserError(c *gin.Context, err error, what string) {
	var invalid *service.ValidationError
	switch {
	case errors.As(err, &invalid):
		detail(c, http.StatusBadRequest, invalid.Msg)
	case errors.Is(err, repo.ErrUserNotFound):
		detail(c, http.StatusNotFound, "账户不存在")
	case errors.Is(err, repo.ErrUserExists):
		detail(c, http.StatusConflict, "用户名已存在")
	case errors.Is(err, repo.ErrEmailExists):
		detail(c, http.StatusConflict, "邮箱已被使用")
	case errors.Is(err, service.ErrSingleSuperAdmin):
		detail(c, http.StatusConflict, err.Error())
	case errors.Is(err, service.ErrConsoleInvalidUsername),
		errors.Is(err, service.ErrConsoleReservedUsername),
		errors.Is(err, service.ErrConsoleInvalidEmail),
		errors.Is(err, service.ErrConsoleInvalidRole),
		errors.Is(err, service.ErrConsoleInvalidStatus),
		errors.Is(err, service.ErrConsoleInvalidMode),
		errors.Is(err, service.ErrConsolePasswordRequired),
		errors.Is(err, service.ErrPasswordLength),
		errors.Is(err, service.ErrPasswordClasses),
		errors.Is(err, service.ErrPasswordSameAsUser),
		errors.Is(err, service.ErrCannotDeleteSelf),
		errors.Is(err, service.ErrCannotDisableSelf),
		errors.Is(err, service.ErrCannotChangeOwnRole),
		errors.Is(err, service.ErrLastAdmin),
		errors.Is(err, service.ErrAccountDisabled),
		errors.Is(err, service.ErrAccountInvited):
		detail(c, http.StatusBadRequest, err.Error())
	case errors.Is(err, service.ErrConsoleInviteInvalid):
		detail(c, http.StatusBadRequest, err.Error())
	case errors.Is(err, service.ErrConsoleInviteExpired),
		errors.Is(err, service.ErrConsoleInviteUsed):
		detail(c, http.StatusGone, err.Error())
	default:
		serverError(c, err, what)
	}
}

// consoleUserID parses the :id path segment (admin_user auto-increment id).
func consoleUserID(c *gin.Context) (int64, bool) {
	id, err := strconv.ParseInt(c.Param("id"), 10, 64)
	if err != nil || id <= 0 {
		detail(c, http.StatusBadRequest, "无效的用户 ID")
		return 0, false
	}
	return id, true
}
