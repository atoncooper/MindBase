package router

import (
	"net/http"
	"strings"

	authsvc "app-user/internal/service/auth"

	"github.com/gin-gonic/gin"
)

// registerOAuth mounts the built-in OAuth 2.1 authorization server for the
// public app-content-mcp endpoint. Distribution:
//   - /.well-known/oauth-authorization-server (+ openid-configuration alias)
//   - POST /oauth/register      RFC 7591 DCR (public PKCE clients only)
//   - POST /oauth/token         authorization_code / refresh_token / client_credentials
//   - POST /oauth/introspect    RFC 7662 (can_introspect clients only)
//   - POST /oauth/revoke        RFC 7009
//   - GET  /oauth/authorize     consent-page inspection (MindBase session Bearer)
//   - POST /oauth/authorize     consent decision (MindBase session Bearer)
//
// The authorization page itself is the frontend route /oauth/authorize; these
// JSON endpoints are called by that page. Public token/introspection/revoke
// endpoints authenticate their caller through OAuth client credentials.
func registerOAuth(e *gin.Engine, d Deps) {
	e.GET("/.well-known/oauth-authorization-server", oauthMetadataHandler(d))
	e.GET("/.well-known/openid-configuration", oauthMetadataHandler(d))
	e.POST("/oauth/register", oauthRegisterHandler(d))
	e.POST("/oauth/token", oauthTokenHandler(d))
	e.POST("/oauth/introspect", oauthIntrospectHandler(d))
	e.POST("/oauth/revoke", oauthRevokeHandler(d))
	e.GET("/oauth/authorize", authGuard(d), oauthAuthorizeInspectHandler(d))
	e.POST("/oauth/authorize", authGuard(d), oauthAuthorizeDecisionHandler(d))
}

func oauthEnabled(d Deps) bool { return d.OAuth != nil && d.OAuth.Enabled() }

func oauthUnavailable(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusServiceUnavailable, gin.H{
		"error":             "temporarily_unavailable",
		"error_description": "OAuth is not enabled",
		"detail":            "OAuth is not enabled",
	})
}

// oauthBasicAttempt reports whether the request carried an HTTP Basic header
// (used to add the RFC 6749 WWW-Authenticate challenge on invalid_client).
func oauthBasicAttempt(c *gin.Context) bool {
	return strings.HasPrefix(strings.ToLower(strings.TrimSpace(c.GetHeader("Authorization"))), "basic ")
}

// parseOAuthClientAuth reads client credentials from HTTP Basic (form-encoded
// before base64 per RFC 6749 §2.3.1), falling back to client_id/client_secret
// form fields. The service enforces the client's registered auth method.
func parseOAuthClientAuth(c *gin.Context) authsvc.OAuthClientAuth {
	if rawID, rawSecret, ok := c.Request.BasicAuth(); ok {
		id, secret := authsvc.DecodeOAuthBasicAuth(rawID, rawSecret)
		return authsvc.OAuthClientAuth{ClientID: id, ClientSecret: secret, Basic: true}
	}
	return authsvc.OAuthClientAuth{
		ClientID:     c.PostForm("client_id"),
		ClientSecret: c.PostForm("client_secret"),
	}
}

// writeOAuthError emits the standard OAuth error body. detail mirrors
// error_description so the existing frontend request helper (which surfaces
// {detail}) can display it on the consent page.
func writeOAuthError(c *gin.Context, err *authsvc.OAuthError, basicChallenge bool) {
	if err == nil {
		err = &authsvc.OAuthError{Code: "server_error", Description: "OAuth request failed", Status: http.StatusInternalServerError}
	}
	status := err.Status
	if status == 0 {
		status = http.StatusBadRequest
	}
	if basicChallenge && status == http.StatusUnauthorized {
		c.Header("WWW-Authenticate", `Basic realm="oauth"`)
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(status, gin.H{
		"error":             err.Code,
		"error_description": err.Description,
		"detail":            err.Description,
	})
}

func oauthMetadataHandler(d Deps) gin.HandlerFunc {
	return func(c *gin.Context) {
		if !oauthEnabled(d) {
			c.Header("Cache-Control", "no-store")
			c.JSON(http.StatusNotFound, gin.H{"detail": "OAuth metadata is not available"})
			return
		}
		c.Header("Cache-Control", "no-store")
		c.JSON(http.StatusOK, d.OAuth.Metadata())
	}
}

func oauthRegisterHandler(d Deps) gin.HandlerFunc {
	return func(c *gin.Context) {
		if !oauthEnabled(d) {
			oauthUnavailable(c)
			return
		}
		var req authsvc.OAuthRegisterRequest
		if err := c.ShouldBindJSON(&req); err != nil {
			writeOAuthError(c, &authsvc.OAuthError{Code: "invalid_client_metadata", Description: "invalid JSON registration body", Status: http.StatusBadRequest}, false)
			return
		}
		resp, oerr := d.OAuth.Register(req)
		if oerr != nil {
			writeOAuthError(c, oerr, false)
			return
		}
		c.Header("Cache-Control", "no-store")
		c.JSON(http.StatusCreated, resp)
	}
}

func oauthTokenHandler(d Deps) gin.HandlerFunc {
	return func(c *gin.Context) {
		if !oauthEnabled(d) {
			oauthUnavailable(c)
			return
		}
		if err := c.Request.ParseForm(); err != nil {
			writeOAuthError(c, &authsvc.OAuthError{Code: "invalid_request", Description: "invalid form body", Status: http.StatusBadRequest}, false)
			return
		}
		req := authsvc.OAuthTokenRequest{
			GrantType:    strings.TrimSpace(c.PostForm("grant_type")),
			Code:         c.PostForm("code"),
			RedirectURI:  c.PostForm("redirect_uri"),
			CodeVerifier: c.PostForm("code_verifier"),
			RefreshToken: c.PostForm("refresh_token"),
			Scope:        c.PostForm("scope"),
			Resource:     c.PostForm("resource"),
			Auth:         parseOAuthClientAuth(c),
		}
		resp, oerr := d.OAuth.Token(req)
		if oerr != nil {
			writeOAuthError(c, oerr, oerr.Code == "invalid_client" && oauthBasicAttempt(c))
			return
		}
		c.Header("Cache-Control", "no-store")
		c.Header("Pragma", "no-cache")
		c.JSON(http.StatusOK, resp)
	}
}

func oauthIntrospectHandler(d Deps) gin.HandlerFunc {
	return func(c *gin.Context) {
		if !oauthEnabled(d) {
			oauthUnavailable(c)
			return
		}
		if err := c.Request.ParseForm(); err != nil {
			writeOAuthError(c, &authsvc.OAuthError{Code: "invalid_request", Description: "invalid form body", Status: http.StatusBadRequest}, false)
			return
		}
		payload, oerr := d.OAuth.Introspect(parseOAuthClientAuth(c), c.PostForm("token"))
		if oerr != nil {
			writeOAuthError(c, oerr, oerr.Code == "invalid_client" && oauthBasicAttempt(c))
			return
		}
		c.Header("Cache-Control", "no-store")
		c.JSON(http.StatusOK, payload)
	}
}

func oauthRevokeHandler(d Deps) gin.HandlerFunc {
	return func(c *gin.Context) {
		if !oauthEnabled(d) {
			oauthUnavailable(c)
			return
		}
		if err := c.Request.ParseForm(); err != nil {
			writeOAuthError(c, &authsvc.OAuthError{Code: "invalid_request", Description: "invalid form body", Status: http.StatusBadRequest}, false)
			return
		}
		if oerr := d.OAuth.Revoke(parseOAuthClientAuth(c), c.PostForm("token")); oerr != nil {
			writeOAuthError(c, oerr, oerr.Code == "invalid_client" && oauthBasicAttempt(c))
			return
		}
		c.Header("Cache-Control", "no-store")
		c.Status(http.StatusOK)
	}
}

func oauthAuthorizeInspectHandler(d Deps) gin.HandlerFunc {
	return func(c *gin.Context) {
		if !oauthEnabled(d) {
			oauthUnavailable(c)
			return
		}
		uid := currentUID(c)
		if uid <= 0 {
			writeOAuthError(c, &authsvc.OAuthError{Code: "access_denied", Description: "login required", Status: http.StatusUnauthorized}, false)
			return
		}
		view, oerr := d.OAuth.ValidateAuthorize(uid, oauthAuthorizeParamsFromQuery(c))
		if oerr != nil {
			writeOAuthError(c, oerr, false)
			return
		}
		c.Header("Cache-Control", "no-store")
		c.JSON(http.StatusOK, view)
	}
}

func oauthAuthorizeDecisionHandler(d Deps) gin.HandlerFunc {
	return func(c *gin.Context) {
		if !oauthEnabled(d) {
			oauthUnavailable(c)
			return
		}
		uid := currentUID(c)
		if uid <= 0 {
			writeOAuthError(c, &authsvc.OAuthError{Code: "access_denied", Description: "login required", Status: http.StatusUnauthorized}, false)
			return
		}
		var body struct {
			authsvc.OAuthAuthorizeParams
			Decision string `json:"decision"`
		}
		if err := c.ShouldBindJSON(&body); err != nil {
			writeOAuthError(c, &authsvc.OAuthError{Code: "invalid_request", Description: "invalid JSON authorization response", Status: http.StatusBadRequest}, false)
			return
		}
		redirect, oerr := d.OAuth.DecideAuthorize(uid, body.OAuthAuthorizeParams, body.Decision)
		if oerr != nil {
			writeOAuthError(c, oerr, false)
			return
		}
		c.Header("Cache-Control", "no-store")
		c.JSON(http.StatusOK, gin.H{"redirect_uri": redirect})
	}
}

func oauthAuthorizeParamsFromQuery(c *gin.Context) authsvc.OAuthAuthorizeParams {
	return authsvc.OAuthAuthorizeParams{
		ResponseType:        c.Query("response_type"),
		ClientID:            c.Query("client_id"),
		RedirectURI:         c.Query("redirect_uri"),
		Scope:               c.Query("scope"),
		State:               c.Query("state"),
		CodeChallenge:       c.Query("code_challenge"),
		CodeChallengeMethod: c.Query("code_challenge_method"),
		Resource:            c.Query("resource"),
	}
}
