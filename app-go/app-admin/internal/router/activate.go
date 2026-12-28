// Public account activation flow (NO session gate, NO cookie): a one-time
// invite token resolves the account for the activation page (GET) and sets a
// policy-compliant password (POST). Only the SHA-256 token digest is stored, so
// a leaked database cannot be replayed as activation links.
package router

import (
	"errors"
	"net/http"

	"app-admin/internal/service"

	"github.com/gin-gonic/gin"
)

// apiActivateInfo GET /api/activate?token=...
func (r *Router) apiActivateInfo(c *gin.Context) {
	info, err := r.console.ActivationInfo(c.Query("token"))
	if err != nil {
		activationError(c, err)
		return
	}
	c.JSON(http.StatusOK, info)
}

// apiActivate POST /api/activate body {"token":..., "password":...}.
func (r *Router) apiActivate(c *gin.Context) {
	var req struct {
		Token    string `json:"token"`
		Password string `json:"password"`
	}
	if err := c.ShouldBindJSON(&req); err != nil {
		detail(c, http.StatusBadRequest, "请求体格式不正确")
		return
	}
	if err := r.console.WithAuditContext(c.Request.Context()).Activate(req.Token, req.Password); err != nil {
		activationError(c, err)
		return
	}
	c.JSON(http.StatusOK, gin.H{"ok": true})
}

// activationError maps token / password-policy failures onto the public
// contract: invalid 400, expired/used 410, policy violations 400.
func activationError(c *gin.Context, err error) {
	switch {
	case errors.Is(err, service.ErrConsoleInviteExpired), errors.Is(err, service.ErrConsoleInviteUsed):
		detail(c, http.StatusGone, err.Error())
	case errors.Is(err, service.ErrConsoleInviteInvalid),
		errors.Is(err, service.ErrPasswordLength),
		errors.Is(err, service.ErrPasswordClasses),
		errors.Is(err, service.ErrPasswordSameAsUser):
		detail(c, http.StatusBadRequest, err.Error())
	default:
		serverError(c, err, "account activation")
	}
}
