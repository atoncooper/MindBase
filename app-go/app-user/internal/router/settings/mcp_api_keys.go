// /settings/mcp/api-keys — the signed-in user's own personal MCP API keys.
//
// A personal key is bound to the caller's uid and lets a third-party MCP
// client act as that user. The authoritative store and lifecycle live in
// app-admin (mcp_api_keys.owner_uid = the uid below); this file only proxies
// the session-authenticated settings surface to app-admin's per-user internal
// endpoints.
//
// Security invariants:
//   - the uid comes EXCLUSIVELY from the gateway-injected X-Uid header
//     (never from body/query/path);
//   - only name/allowedTools/expiresAt (create+patch), graceSeconds (rotate)
//     and reason (revoke) are forwarded — unknown fields such as callerType,
//     boundUid or ownerUid are dropped;
//   - keyId is restricted to [A-Za-z0-9_.-] before it reaches the upstream URL;
//   - one-time secrets (create/rotate) are answered with Cache-Control: no-store
//     and are never logged.
package router

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"

	settingsservice "app-user/internal/service/settings"

	"github.com/gin-gonic/gin"
)

// userMCPKeyCreateFields / PatchFields / RotateFields / RevokeFields are the
// ONLY fields forwarded from the user request body. Everything else (including
// privilege-relevant fields like callerType, boundUid, ownerUid, uid) is
// ignored, so a caller cannot re-scope or re-bind a key through this proxy.
var (
	userMCPKeyCreateFields = []string{"name", "allowedTools", "expiresAt"}
	userMCPKeyPatchFields  = []string{"name", "allowedTools", "expiresAt"}
	userMCPKeyRotateFields = []string{"graceSeconds"}
	userMCPKeyRevokeFields = []string{"reason"}
)

// registerMCPUserKeys mounts the personal MCP API key surface. It lives next
// to /settings/mcp/servers (static sibling prefix, no route conflict).
func registerMCPUserKeys(e *gin.Engine, d Deps) {
	g := e.Group("/settings/mcp/api-keys")

	// GET /settings/mcp/api-keys — list the caller's own keys.
	g.GET("", func(c *gin.Context) {
		uid, ok := currentUID(c)
		if !ok {
			return
		}
		body, err := d.UserMCPKeys.ListKeys(c.Request.Context(), uid)
		if err != nil {
			userMCPKeysErr(c, err)
			return
		}
		writeUserMCPKeysJSON(c, http.StatusOK, body)
	})

	// POST /settings/mcp/api-keys — create a key bound to the caller (201, secret once).
	g.POST("", func(c *gin.Context) {
		uid, ok := currentUID(c)
		if !ok {
			return
		}
		body, ok := readUserMCPKeyBody(c, false, userMCPKeyCreateFields...)
		if !ok {
			return
		}
		out, err := d.UserMCPKeys.CreateKey(c.Request.Context(), uid, body)
		if err != nil {
			userMCPKeysErr(c, err)
			return
		}
		writeUserMCPKeysJSON(c, http.StatusCreated, out)
	})

	// PATCH /settings/mcp/api-keys/:keyId — rename / retool / change expiry.
	g.PATCH("/:keyId", func(c *gin.Context) {
		uid, ok := currentUID(c)
		if !ok {
			return
		}
		keyID, ok := userMCPKeyID(c)
		if !ok {
			return
		}
		body, ok := readUserMCPKeyBody(c, false, userMCPKeyPatchFields...)
		if !ok {
			return
		}
		out, err := d.UserMCPKeys.UpdateKey(c.Request.Context(), uid, keyID, body)
		if err != nil {
			userMCPKeysErr(c, err)
			return
		}
		writeUserMCPKeysJSON(c, http.StatusOK, out)
	})

	// POST /settings/mcp/api-keys/:keyId/rotate — issue a replacement + one-time secret.
	g.POST("/:keyId/rotate", func(c *gin.Context) {
		uid, ok := currentUID(c)
		if !ok {
			return
		}
		keyID, ok := userMCPKeyID(c)
		if !ok {
			return
		}
		body, ok := readUserMCPKeyBody(c, true, userMCPKeyRotateFields...)
		if !ok {
			return
		}
		out, err := d.UserMCPKeys.RotateKey(c.Request.Context(), uid, keyID, body)
		if err != nil {
			userMCPKeysErr(c, err)
			return
		}
		writeUserMCPKeysJSON(c, http.StatusOK, out)
	})

	// POST /settings/mcp/api-keys/:keyId/revoke — irreversible revoke (optional reason).
	g.POST("/:keyId/revoke", func(c *gin.Context) {
		uid, ok := currentUID(c)
		if !ok {
			return
		}
		keyID, ok := userMCPKeyID(c)
		if !ok {
			return
		}
		body, ok := readUserMCPKeyBody(c, true, userMCPKeyRevokeFields...)
		if !ok {
			return
		}
		out, err := d.UserMCPKeys.RevokeKey(c.Request.Context(), uid, keyID, body)
		if err != nil {
			userMCPKeysErr(c, err)
			return
		}
		writeUserMCPKeysJSON(c, http.StatusOK, out)
	})
}

// userMCPKeyID validates the keyId path parameter (only [A-Za-z0-9_.-], and
// never "." / ".."). Invalid ids answer 400 and never reach app-admin.
func userMCPKeyID(c *gin.Context) (string, bool) {
	keyID := c.Param("keyId")
	if !validUserMCPKeyID(keyID) {
		apiErr(c, http.StatusBadRequest, "无效的密钥 ID")
		return "", false
	}
	return keyID, true
}

func validUserMCPKeyID(raw string) bool {
	if raw == "" || raw == "." || raw == ".." || len(raw) > 128 {
		return false
	}
	for i := 0; i < len(raw); i++ {
		ch := raw[i]
		switch {
		case ch >= 'a' && ch <= 'z', ch >= 'A' && ch <= 'Z', ch >= '0' && ch <= '9', ch == '_', ch == '.', ch == '-':
		default:
			return false
		}
	}
	return true
}

// readUserMCPKeyBody decodes the request as a JSON object and re-encodes ONLY
// the allowed fields, dropping unknown keys (whitelist, not blacklist). An
// absent/null body is accepted only when optional; malformed JSON answers 400.
func readUserMCPKeyBody(c *gin.Context, optional bool, allowed ...string) ([]byte, bool) {
	if c.Request.Body == nil {
		if optional {
			return []byte("{}"), true
		}
		apiErr(c, http.StatusBadRequest, "请求参数不合法")
		return nil, false
	}
	raw, err := io.ReadAll(c.Request.Body)
	if err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			apiErr(c, http.StatusRequestEntityTooLarge, "请求体过大")
		} else {
			apiErr(c, http.StatusBadRequest, "请求参数不合法")
		}
		return nil, false
	}
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		if optional {
			return []byte("{}"), true
		}
		apiErr(c, http.StatusBadRequest, "请求参数不合法")
		return nil, false
	}
	var obj map[string]json.RawMessage
	if err := json.Unmarshal(trimmed, &obj); err != nil || obj == nil {
		apiErr(c, http.StatusBadRequest, "请求参数不合法")
		return nil, false
	}
	filtered := make(map[string]json.RawMessage, len(allowed))
	for _, field := range allowed {
		if value, ok := obj[field]; ok {
			filtered[field] = value
		}
	}
	out, err := json.Marshal(filtered)
	if err != nil {
		apiErr(c, http.StatusBadRequest, "请求参数不合法")
		return nil, false
	}
	return out, true
}

// writeUserMCPKeysJSON writes a successful upstream body verbatim. Success
// responses may carry a one-time secret (create/rotate), so they are never
// cacheable; the shared SecurityHeaders middleware also sets no-store.
func writeUserMCPKeysJSON(c *gin.Context, status int, body []byte) {
	c.Header("Cache-Control", "no-store")
	c.Data(status, "application/json; charset=utf-8", body)
}

// userMCPKeysErr maps service errors to the user-facing HTTP contract:
// app-admin 4xx/503 statuses and {"detail"} pass through; a disabled feature
// or unreachable/malformed upstream answers 503 with a Chinese detail.
func userMCPKeysErr(c *gin.Context, err error) {
	var upstream *settingsservice.UserMCPKeysUpstreamError
	switch {
	case errors.As(err, &upstream):
		if upstream.Status == http.StatusUnauthorized {
			// This is the app-user<->app-admin internal credential failing, NOT the
			// user's MindBase session. Never surface 401 to the browser here: the
			// frontend would treat it as an expired session and log the user out.
			slog.Error("[MCP_USER_KEYS] app-admin rejected the internal management key")
			apiErr(c, http.StatusServiceUnavailable, "MCP 个人访问密钥服务认证失败，请检查服务端配置")
			return
		}
		if upstream.Status >= 500 || upstream.Status == http.StatusForbidden {
			// 403 usually means app-admin security.ip_allowlist excludes app-user.
			slog.Warn("[MCP_USER_KEYS] app-admin rejected request", "status", upstream.Status)
		}
		apiErr(c, upstream.Status, upstream.Detail)
	case errors.Is(err, settingsservice.ErrUserMCPKeysDisabled):
		apiErr(c, http.StatusServiceUnavailable, settingsservice.ErrUserMCPKeysDisabled.Error())
	case errors.Is(err, settingsservice.ErrUserMCPKeysUnavailable):
		slog.Warn("[MCP_USER_KEYS] app-admin unavailable", "err", err)
		apiErr(c, http.StatusServiceUnavailable, settingsservice.ErrUserMCPKeysUnavailable.Error())
	default:
		slog.Error("[MCP_USER_KEYS] request failed", "err", err)
		apiErr(c, http.StatusInternalServerError, "服务异常，请稍后重试")
	}
}
