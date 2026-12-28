// MCP API key management endpoints for the admin console plus the internal
// digest verification endpoint used by app-content-mcp.
//
// Console surface (/api/mcp-keys, behind the session gate):
//
//	GET    /api/mcp-keys                  viewer+  list + filter
//	POST   /api/mcp-keys                  admin    create (secret returned once)
//	PATCH  /api/mcp-keys/:keyId           admin    rename / retool / expiry
//	POST   /api/mcp-keys/:keyId/disable   admin    active -> disabled
//	POST   /api/mcp-keys/:keyId/enable    admin    disabled -> active
//	POST   /api/mcp-keys/:keyId/revoke    admin    irreversible revoke
//	POST   /api/mcp-keys/:keyId/rotate    admin    issue replacement + grace window
//
// Internal surface (OUTSIDE the /api session gate):
//
//	POST   /internal/mcp-keys/verify      X-Internal-Key, no admin session/CSRF
//	POST   /internal/mcp-keys/issue       X-Internal-Key, programmable key issuance
//
// Personal (self-service) surface (OUTSIDE the /api session gate, separate
// X-Internal-Key = APPADMIN__MCP__USER_MANAGE_KEY; app-user's session proxy
// calls these on behalf of the signed-in user):
//
//	GET    /internal/mcp-keys/user/:uid                list the user's own keys
//	POST   /internal/mcp-keys/user/:uid                create (secret once)
//	PATCH  /internal/mcp-keys/user/:uid/:keyId         rename / retool / expiry
//	POST   /internal/mcp-keys/user/:uid/:keyId/rotate   rotate + grace window
//	POST   /internal/mcp-keys/user/:uid/:keyId/revoke   irreversible revoke
//
// Every failure speaks {"detail": ...}; validation is 400, unknown key 404,
// illegal state transition 409. The raw key and its digest never appear in
// list/update responses, errors or logs.
package router

import (
	"crypto/subtle"
	"errors"
	"io"
	"net/http"
	"strings"

	"app-admin/internal/dto"
	"app-admin/internal/service"

	"github.com/gin-gonic/gin"
)

// registerMcpKeyRoutes mounts the console key-management surface. Reads are
// open to every signed-in role; mutations need super admin or mcp_operator.
func (r *Router) registerMcpKeyRoutes(api *gin.RouterGroup) {
	api.GET("/mcp-keys", r.apiListMcpKeys) // viewer+
	admin := api.Group("/mcp-keys", requireMcpKeyWrite())
	admin.POST("", r.apiCreateMcpKey)
	admin.PATCH("/:keyId", r.apiUpdateMcpKey)
	admin.POST("/:keyId/disable", r.apiDisableMcpKey)
	admin.POST("/:keyId/enable", r.apiEnableMcpKey)
	admin.POST("/:keyId/revoke", r.apiRevokeMcpKey)
	admin.POST("/:keyId/rotate", r.apiRotateMcpKey)
}

// apiListMcpKeys GET /api/mcp-keys?callerType=&status=&tool=&q=.
func (r *Router) apiListMcpKeys(c *gin.Context) {
	result, err := r.mcpKeys.List(service.ListMcpKeysParams{
		CallerType: c.Query("callerType"),
		Status:     c.Query("status"),
		Tool:       c.Query("tool"),
		Q:          c.Query("q"),
	})
	if err != nil {
		mcpKeyError(c, err, "list mcp keys")
		return
	}
	c.JSON(http.StatusOK, result)
}

// apiCreateMcpKey POST /api/mcp-keys. Answers 201 {"key": View, "secret": raw}.
func (r *Router) apiCreateMcpKey(c *gin.Context) {
	var req dto.McpKeyCreateRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		detail(c, http.StatusBadRequest, "invalid request body")
		return
	}
	result, err := r.mcpKeys.WithAuditContext(c.Request.Context()).Create(operatorOf(c), req)
	if err != nil {
		mcpKeyError(c, err, "create mcp key")
		return
	}
	c.JSON(http.StatusCreated, result)
}

// apiUpdateMcpKey PATCH /api/mcp-keys/:keyId. Answers 200 {"key": View}.
func (r *Router) apiUpdateMcpKey(c *gin.Context) {
	var req dto.McpKeyUpdateRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		detail(c, http.StatusBadRequest, "invalid request body")
		return
	}
	result, err := r.mcpKeys.WithAuditContext(c.Request.Context()).Update(operatorOf(c), c.Param("keyId"), req)
	if err != nil {
		mcpKeyError(c, err, "update mcp key")
		return
	}
	c.JSON(http.StatusOK, gin.H{"key": result})
}

// apiDisableMcpKey POST /api/mcp-keys/:keyId/disable.
func (r *Router) apiDisableMcpKey(c *gin.Context) {
	result, err := r.mcpKeys.WithAuditContext(c.Request.Context()).Disable(operatorOf(c), c.Param("keyId"))
	if err != nil {
		mcpKeyError(c, err, "disable mcp key")
		return
	}
	c.JSON(http.StatusOK, gin.H{"key": result})
}

// apiEnableMcpKey POST /api/mcp-keys/:keyId/enable.
func (r *Router) apiEnableMcpKey(c *gin.Context) {
	result, err := r.mcpKeys.WithAuditContext(c.Request.Context()).Enable(operatorOf(c), c.Param("keyId"))
	if err != nil {
		mcpKeyError(c, err, "enable mcp key")
		return
	}
	c.JSON(http.StatusOK, gin.H{"key": result})
}

// apiRevokeMcpKey POST /api/mcp-keys/:keyId/revoke. Optional body {"reason": "..."}.
func (r *Router) apiRevokeMcpKey(c *gin.Context) {
	var req struct {
		Reason string `json:"reason"`
	}
	if !bindOptionalJSON(c, &req) {
		return
	}
	result, err := r.mcpKeys.WithAuditContext(c.Request.Context()).Revoke(operatorOf(c), c.Param("keyId"), req.Reason)
	if err != nil {
		mcpKeyError(c, err, "revoke mcp key")
		return
	}
	c.JSON(http.StatusOK, gin.H{"key": result})
}

// apiRotateMcpKey POST /api/mcp-keys/:keyId/rotate. Optional body
// {"graceSeconds": 300}. Answers {"key": newView, "secret": newRaw, "oldKey": oldView}.
func (r *Router) apiRotateMcpKey(c *gin.Context) {
	var req dto.McpKeyRotateRequest
	if !bindOptionalJSON(c, &req) {
		return
	}
	result, err := r.mcpKeys.WithAuditContext(c.Request.Context()).Rotate(operatorOf(c), c.Param("keyId"), req)
	if err != nil {
		mcpKeyError(c, err, "rotate mcp key")
		return
	}
	c.JSON(http.StatusOK, result)
}

// ── personal (self-service) key surface ─────────────────────────────────
//
// These handlers sit outside the /api session gate and never read a console
// cookie: they authenticate with their OWN internal credential
// X-Internal-Key = mcp.user_manage_key. app-user's session-authenticated proxy
// resolves the caller's uid and passes it in the path; only after this
// constant-time credential check is the uid trusted. A missing credential
// fails closed (503); a wrong one is 401 before any uid/body parsing.

// requireMcpUserManageKey enforces the personal-surface credential. It writes
// the error response and returns false when the request must stop.
func (r *Router) requireMcpUserManageKey(c *gin.Context) bool {
	configured := strings.TrimSpace(r.cfg.MCP.UserManageKey)
	if configured == "" {
		detail(c, http.StatusServiceUnavailable, "MCP personal key management not configured")
		return false
	}
	provided := c.GetHeader("X-Internal-Key")
	if subtle.ConstantTimeCompare([]byte(provided), []byte(configured)) != 1 {
		detail(c, http.StatusUnauthorized, "invalid internal key")
		return false
	}
	return true
}

// personalUIDParam parses :uid as a positive int64, answering 400 otherwise.
func personalUIDParam(c *gin.Context) (int64, bool) {
	uid, ok := parsePositiveUID(c.Param("uid"))
	if !ok {
		detail(c, http.StatusBadRequest, "uid must be a positive integer")
		return 0, false
	}
	return uid, true
}

// apiListPersonalMcpKeys GET /internal/mcp-keys/user/:uid answers
// 200 {"items":[McpKeyView...]} (owner_uid = uid, all statuses, newest first).
func (r *Router) apiListPersonalMcpKeys(c *gin.Context) {
	if !r.requireMcpUserManageKey(c) {
		return
	}
	uid, ok := personalUIDParam(c)
	if !ok {
		return
	}
	result, err := r.mcpKeys.ListPersonal(uid)
	if err != nil {
		mcpKeyError(c, err, "list personal mcp keys")
		return
	}
	c.JSON(http.StatusOK, result)
}

// apiCreatePersonalMcpKey POST /internal/mcp-keys/user/:uid answers
// 201 {"key": View, "secret": raw}. Only name / allowedTools / expiresAt are
// read; the service forces external / personal / bound_uid=uid / owner_uid=uid.
func (r *Router) apiCreatePersonalMcpKey(c *gin.Context) {
	if !r.requireMcpUserManageKey(c) {
		return
	}
	uid, ok := personalUIDParam(c)
	if !ok {
		return
	}
	var req dto.McpPersonalKeyCreateRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		detail(c, http.StatusBadRequest, "invalid request body")
		return
	}
	result, err := r.mcpKeys.WithAuditContext(c.Request.Context()).CreatePersonal(uid, req)
	if err != nil {
		mcpKeyError(c, err, "create personal mcp key")
		return
	}
	// The response carries a one-time secret; never let a proxy or browser cache it.
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusCreated, result)
}

// apiUpdatePersonalMcpKey PATCH /internal/mcp-keys/user/:uid/:keyId answers
// 200 {"key": View}. The body is the existing McpKeyUpdateRequest.
func (r *Router) apiUpdatePersonalMcpKey(c *gin.Context) {
	if !r.requireMcpUserManageKey(c) {
		return
	}
	uid, ok := personalUIDParam(c)
	if !ok {
		return
	}
	var req dto.McpKeyUpdateRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		detail(c, http.StatusBadRequest, "invalid request body")
		return
	}
	result, err := r.mcpKeys.WithAuditContext(c.Request.Context()).UpdatePersonal(uid, c.Param("keyId"), req)
	if err != nil {
		mcpKeyError(c, err, "update personal mcp key")
		return
	}
	c.JSON(http.StatusOK, gin.H{"key": result})
}

// apiRotatePersonalMcpKey POST /internal/mcp-keys/user/:uid/:keyId/rotate
// accepts an optional {"graceSeconds": n} body and answers
// {"key": newView, "secret": newRaw, "oldKey": oldView} with no-store.
func (r *Router) apiRotatePersonalMcpKey(c *gin.Context) {
	if !r.requireMcpUserManageKey(c) {
		return
	}
	uid, ok := personalUIDParam(c)
	if !ok {
		return
	}
	var req dto.McpKeyRotateRequest
	if !bindOptionalJSON(c, &req) {
		return
	}
	result, err := r.mcpKeys.WithAuditContext(c.Request.Context()).RotatePersonal(uid, c.Param("keyId"), req)
	if err != nil {
		mcpKeyError(c, err, "rotate personal mcp key")
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, result)
}

// apiRevokePersonalMcpKey POST /internal/mcp-keys/user/:uid/:keyId/revoke
// accepts an optional {"reason": "..."} body and answers 200 {"key": View}.
func (r *Router) apiRevokePersonalMcpKey(c *gin.Context) {
	if !r.requireMcpUserManageKey(c) {
		return
	}
	uid, ok := personalUIDParam(c)
	if !ok {
		return
	}
	var req struct {
		Reason string `json:"reason"`
	}
	if !bindOptionalJSON(c, &req) {
		return
	}
	result, err := r.mcpKeys.WithAuditContext(c.Request.Context()).RevokePersonal(uid, c.Param("keyId"), req.Reason)
	if err != nil {
		mcpKeyError(c, err, "revoke personal mcp key")
		return
	}
	c.JSON(http.StatusOK, gin.H{"key": result})
}

// apiVerifyMcpKey POST /internal/mcp-keys/verify. Mounted outside the /api
// session gate: app-content-mcp authenticates with X-Internal-Key, compared in
// constant time against mcp.verify_key. An unconfigured key fails closed (503);
// a missing or wrong header is 401; a malformed digest is 400.
func (r *Router) apiVerifyMcpKey(c *gin.Context) {
	configured := strings.TrimSpace(r.cfg.MCP.VerifyKey)
	if configured == "" {
		detail(c, http.StatusServiceUnavailable, "MCP key verification not configured")
		return
	}
	provided := c.GetHeader("X-Internal-Key")
	if subtle.ConstantTimeCompare([]byte(provided), []byte(configured)) != 1 {
		detail(c, http.StatusUnauthorized, "invalid internal key")
		return
	}
	var req dto.McpKeyVerifyRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		detail(c, http.StatusBadRequest, "invalid request body")
		return
	}
	valid, reason, err := r.mcpKeys.Verify(req.Digest)
	if err != nil {
		var invalid *service.ValidationError
		if errors.As(err, &invalid) {
			detail(c, http.StatusBadRequest, invalid.Msg)
			return
		}
		serverError(c, err, "verify mcp key")
		return
	}
	if valid != nil {
		c.JSON(http.StatusOK, valid)
		return
	}
	c.JSON(http.StatusOK, dto.McpKeyVerifyInvalid{Valid: false, Reason: reason})
}

// apiIssueMcpKey POST /internal/mcp-keys/issue issues an API key on behalf of
// trusted automation (internal services / operators) without an admin console
// session. It authenticates with its OWN internal credential X-Internal-Key =
// APPADMIN__MCP__ISSUE_KEY (never the verification key) and uses the exact same
// validation, key generation and audit path as POST /api/mcp-keys.
// The raw secret is returned exactly once in the 201 body; X-Operator is an
// optional, audited attribution label (truncated to fit mcp_api_keys.created_by).
func (r *Router) apiIssueMcpKey(c *gin.Context) {
	configured := strings.TrimSpace(r.cfg.MCP.IssueKey)
	if configured == "" {
		detail(c, http.StatusServiceUnavailable, "MCP key issuance not configured")
		return
	}
	provided := c.GetHeader("X-Internal-Key")
	if subtle.ConstantTimeCompare([]byte(provided), []byte(configured)) != 1 {
		detail(c, http.StatusUnauthorized, "invalid internal key")
		return
	}
	var req dto.McpKeyCreateRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		detail(c, http.StatusBadRequest, "invalid request body")
		return
	}
	result, err := r.mcpKeys.WithAuditContext(c.Request.Context()).Create(internalMcpIssueActor(c.GetHeader("X-Operator")), req)
	if err != nil {
		mcpKeyError(c, err, "issue mcp key")
		return
	}
	// The response carries a one-time secret; never let a proxy or browser cache it.
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusCreated, result)
}

// internalMcpIssueActor builds the created_by label for an internal-API
// issuance. Optional X-Operator attribution is prefixed with internal: and
// capped at 64 characters (mcp_api_keys.created_by is varchar(64)).
func internalMcpIssueActor(raw string) string {
	op := strings.TrimSpace(strings.Map(func(r rune) rune {
		if r < 0x20 || r == 0x7f {
			return -1
		}
		return r
	}, raw))
	if op == "" {
		return "internal-api"
	}
	actor := "internal:" + op
	if runes := []rune(actor); len(runes) > 64 {
		actor = string(runes[:64])
	}
	return actor
}

// mcpKeyError maps key-service errors onto the HTTP contract.
func mcpKeyError(c *gin.Context, err error, what string) {
	var invalid *service.ValidationError
	switch {
	case errors.As(err, &invalid):
		detail(c, http.StatusBadRequest, invalid.Msg)
	case errors.Is(err, service.ErrMcpKeyNotFound):
		detail(c, http.StatusNotFound, "MCP API key not found")
	case errors.Is(err, service.ErrMcpKeyRevokedImmutable):
		detail(c, http.StatusConflict, "revoked MCP API key cannot be modified")
	case errors.Is(err, service.ErrMcpKeyAlreadyRevoked):
		detail(c, http.StatusConflict, "MCP API key is already revoked")
	case errors.Is(err, service.ErrMcpKeyNotActive):
		detail(c, http.StatusConflict, "only active MCP API keys can be rotated")
	case errors.Is(err, service.ErrMcpKeyConcurrentChange):
		detail(c, http.StatusConflict, "MCP API key changed concurrently, retry")
	case errors.Is(err, service.ErrMcpKeyLimitReached):
		detail(c, http.StatusConflict, "personal MCP API key limit reached (max 50 active/disabled); revoke unused keys first")
	default:
		serverError(c, err, what)
	}
}

// bindOptionalJSON decodes an optional JSON body. An absent or empty body is
// accepted (the request defaults apply); malformed JSON answers 400 and returns
// false so the handler stops.
func bindOptionalJSON(c *gin.Context, dst any) bool {
	if c.Request.Body == nil || c.Request.ContentLength == 0 {
		return true
	}
	if err := c.ShouldBindJSON(dst); err != nil && !errors.Is(err, io.EOF) {
		detail(c, http.StatusBadRequest, "invalid request body")
		return false
	}
	return true
}
