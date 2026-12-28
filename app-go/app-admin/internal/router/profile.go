package router

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"

	"app-admin/internal/auditcontext"
	"app-admin/internal/dto"
	"app-admin/internal/service"

	"github.com/gin-gonic/gin"
)

func (r *Router) apiGetProfile(c *gin.Context) {
	id, _ := identityOf(c)
	r.getProfile(c, id.UserID)
}

func (r *Router) apiGetManagedProfile(c *gin.Context) {
	id, ok := consoleUserID(c)
	if !ok {
		return
	}
	r.getProfile(c, id)
}

func (r *Router) getProfile(c *gin.Context, id int64) {
	profile, err := r.auth.GetProfile(id)
	if err != nil {
		consoleUserError(c, err, "get profile")
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, profile)
}

func (r *Router) apiUpdateProfile(c *gin.Context) {
	id, _ := identityOf(c)
	r.updateProfile(c, id.UserID, id.Username)
}

func (r *Router) apiUpdateManagedProfile(c *gin.Context) {
	id, ok := consoleUserID(c)
	if !ok {
		return
	}
	actor, _ := identityOf(c)
	r.updateProfile(c, id, actor.Username)
}

func (r *Router) updateProfile(c *gin.Context, id int64, actor string) {
	var req dto.ProfileUpdate
	c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 100*1024)
	decoder := json.NewDecoder(c.Request.Body)
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&req); err != nil {
		detail(c, http.StatusBadRequest, "请求体格式不正确或超过大小限制")
		return
	}
	if err := decoder.Decode(&struct{}{}); err != io.EOF {
		detail(c, http.StatusBadRequest, "请求体格式不正确")
		return
	}
	profile, err := r.auth.UpdateProfile(id, actor, req, auditcontext.ClientIP(c.Request.Context()))
	if errors.Is(err, service.ErrInvalidAvatar) {
		detail(c, http.StatusBadRequest, err.Error())
		return
	}
	if err != nil {
		consoleUserError(c, err, "update profile")
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, profile)
}
