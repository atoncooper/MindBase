package router

import (
	"log/slog"
	"net/http"

	"github.com/gin-gonic/gin"
)

// getCaptcha — GET /auth/captcha.
func getCaptcha(d Deps) gin.HandlerFunc {
	return func(c *gin.Context) {
		res, err := d.Captcha.Generate(c.Request.Context())
		if err != nil {
			slog.Error("[AUTH] captcha generate failed", "err", err)
			apiErr(c, http.StatusInternalServerError, "验证码生成失败，请稍后重试")
			return
		}
		c.JSON(http.StatusOK, res)
	}
}
