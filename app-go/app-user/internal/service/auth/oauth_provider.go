package service

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"app-user/internal/config"
	"app-user/internal/model/auth"
	repo "app-user/internal/repo/auth"

	"gorm.io/gorm"
)

// SupportedOAuthScopes is the canonical OAuth scope catalogue for the content
// MCP tool surface. One scope maps 1:1 to a tool: mcp:tool:<toolName>.
var SupportedOAuthScopes = []string{
	"mcp:tool:list_boards",
	"mcp:tool:get_board",
	"mcp:tool:create_board",
	"mcp:tool:update_board",
	"mcp:tool:delete_board",
	"mcp:tool:pin_board",
	"mcp:tool:save_note",
	"mcp:tool:list_notes",
	"mcp:tool:get_note",
	"mcp:tool:update_note",
	"mcp:tool:save_quiz",
	"mcp:tool:save_grading",
}

const (
	oauthAccessTokenPrefix  = "mbo_at_"
	oauthRefreshTokenPrefix = "mbo_rt_"
	oauthCodePrefix         = "mbo_ac_"
	oauthClientIDPrefix     = "mbo_cli_"
	oauthTokenIDPrefix      = "mbo_tok_"

	oauthGrantAuthorizationCode = "authorization_code"
	oauthGrantRefreshToken      = "refresh_token"
	oauthGrantClientCredentials = "client_credentials"
	oauthAuthMethodNone         = "none"
	oauthAuthMethodBasic        = "client_secret_basic"
	oauthAuthMethodPost         = "client_secret_post"
)

var (
	oauthClientIDPattern    = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`)
	oauthPKCEVerifierRegexp = regexp.MustCompile(`^[A-Za-z0-9._~-]{43,128}$`)
)

// OAuthError is a protocol error returned by the OAuth provider. Router maps it
// onto the standard JSON error body (error / error_description) and HTTP status.
type OAuthError struct {
	Code        string `json:"error"`
	Description string `json:"error_description,omitempty"`
	Status      int    `json:"-"`
}

func (e *OAuthError) Error() string {
	if e.Description != "" {
		return e.Code + ": " + e.Description
	}
	return e.Code
}

func oauthErr(code, description string, status int) *OAuthError {
	return &OAuthError{Code: code, Description: description, Status: status}
}

// OAuthClientAuth is the client authentication presented to token /
// introspection / revocation endpoints. Basic=true means client_id and
// client_secret came from an HTTP Basic header (already RFC 6749 form-decoded
// by the router); Basic=false means they came from the form body.
type OAuthClientAuth struct {
	ClientID     string
	ClientSecret string
	Basic        bool
}

// OAuthAuthorizeParams is the validated authorization request shared by the
// consent-page inspect (GET) and decision (POST) endpoints.
type OAuthAuthorizeParams struct {
	ResponseType        string `json:"response_type"`
	ClientID            string `json:"client_id"`
	RedirectURI         string `json:"redirect_uri"`
	Scope               string `json:"scope"`
	State               string `json:"state"`
	CodeChallenge       string `json:"code_challenge"`
	CodeChallengeMethod string `json:"code_challenge_method"`
	Resource            string `json:"resource"`
}

// OAuthAuthorizeView is shown on the consent page.
type OAuthAuthorizeView struct {
	ClientID    string   `json:"client_id"`
	ClientName  string   `json:"client_name"`
	RedirectURI string   `json:"redirect_uri"`
	State       string   `json:"state,omitempty"`
	Resource    string   `json:"resource"`
	Scopes      []string `json:"scopes"`
}

// OAuthTokenRequest is a parsed /oauth/token form (grant-specific fields empty
// when not applicable).
type OAuthTokenRequest struct {
	GrantType    string
	Code         string
	RedirectURI  string
	CodeVerifier string
	RefreshToken string
	Scope        string
	Resource     string
	Auth         OAuthClientAuth
}

// OAuthTokenResponse is the RFC 6749 token response (opaque bearer tokens).
type OAuthTokenResponse struct {
	AccessToken  string `json:"access_token"`
	TokenType    string `json:"token_type"`
	ExpiresIn    int    `json:"expires_in"`
	RefreshToken string `json:"refresh_token,omitempty"`
	Scope        string `json:"scope"`
}

// OAuthRegisterRequest is the RFC 7591 dynamic client registration body.
type OAuthRegisterRequest struct {
	ClientName              string   `json:"client_name"`
	RedirectURIs            []string `json:"redirect_uris"`
	GrantTypes              []string `json:"grant_types"`
	ResponseTypes           []string `json:"response_types"`
	TokenEndpointAuthMethod string   `json:"token_endpoint_auth_method"`
	Scope                   string   `json:"scope"`
}

// OAuthRegisterResponse is the RFC 7591 registration response. DCR clients are
// public (PKCE) clients, so no client_secret is ever returned.
type OAuthRegisterResponse struct {
	ClientID                string   `json:"client_id"`
	ClientIDIssuedAt        int64    `json:"client_id_issued_at"`
	ClientName              string   `json:"client_name"`
	RedirectURIs            []string `json:"redirect_uris"`
	GrantTypes              []string `json:"grant_types"`
	ResponseTypes           []string `json:"response_types"`
	TokenEndpointAuthMethod string   `json:"token_endpoint_auth_method"`
	Scope                   string   `json:"scope"`
}

// oauthClient is the provider's in-memory view of a registered client (either
// a static pre-registered client from config or a DCR row from the database).
type oauthClient struct {
	id            string
	name          string
	authMethod    string
	secretHash    string
	redirectURIs  []string
	grantTypes    []string
	scopes        []string
	boundUID      *int64
	canIntrospect bool
	dynamic       bool
}

func (c *oauthClient) allowsGrant(grant string) bool {
	for _, g := range c.grantTypes {
		if g == grant {
			return true
		}
	}
	return false
}

func (c *oauthClient) allowsScope(scope string) bool {
	for _, s := range c.scopes {
		if s == scope {
			return true
		}
	}
	return false
}

func (c *oauthClient) hasRedirectURI(uri string) bool {
	for _, u := range c.redirectURIs {
		if u == uri {
			return true
		}
	}
	return false
}

// OAuthProvider is app-user's built-in OAuth 2.1 authorization server for the
// public app-content-mcp endpoint.
type OAuthProvider struct {
	cfg    config.MCPOAuthProviderConfig
	db     *gorm.DB
	repo   *repo.OAuthServerRepo
	static map[string]*oauthClient
	now    func() time.Time
}

// NewOAuthProvider validates cfg, builds the static client registry and returns
// the provider. Callers should pass the result to the auth router; when
// cfg.Enabled is false the router answers 404/503 and no OAuth state is used.
func NewOAuthProvider(cfg config.MCPOAuthProviderConfig, db *gorm.DB) (*OAuthProvider, error) {
	return NewOAuthProviderWithClock(cfg, db, time.Now)
}

// NewOAuthProviderWithClock is NewOAuthProvider with an injectable clock (tests).
func NewOAuthProviderWithClock(cfg config.MCPOAuthProviderConfig, db *gorm.DB, now func() time.Time) (*OAuthProvider, error) {
	if now == nil {
		now = time.Now
	}
	cfg = cfg.Effective()
	p := &OAuthProvider{
		cfg:    cfg,
		db:     db,
		repo:   repo.NewOAuthServerRepo(),
		static: map[string]*oauthClient{},
		now:    now,
	}
	if !cfg.Enabled {
		return p, nil
	}
	if err := p.validateConfig(); err != nil {
		return nil, err
	}
	if err := p.buildStaticClients(); err != nil {
		return nil, err
	}
	return p, nil
}

// Enabled reports whether the OAuth authorization server surface is active.
func (p *OAuthProvider) Enabled() bool { return p != nil && p.cfg.Enabled }

// IntrospectionClientConfigured reports whether the resource-server client was
// loaded (used for startup warnings).
func (p *OAuthProvider) IntrospectionClientConfigured() bool {
	if p == nil || !p.cfg.Enabled || strings.TrimSpace(p.cfg.ResourceServerClientSecret) == "" {
		return false
	}
	return p.static[p.cfg.ResourceServerClientID] != nil
}

func (p *OAuthProvider) validateConfig() error {
	for name, raw := range map[string]string{
		"issuer":                 p.cfg.Issuer,
		"api_base_url":           p.cfg.APIBaseURL,
		"authorization_page_url": p.cfg.AuthorizationPageURL,
		"resource":               p.cfg.Resource,
	} {
		u, err := url.Parse(raw)
		if err != nil || !u.IsAbs() || (u.Scheme != "https" && u.Scheme != "http") || u.Host == "" {
			return fmt.Errorf("mcp_oauth.%s must be an absolute http(s) URL (got %q)", name, raw)
		}
		if u.RawQuery != "" || u.Fragment != "" {
			return fmt.Errorf("mcp_oauth.%s must not contain a query or fragment", name)
		}
	}
	if iu, err := url.Parse(p.cfg.Issuer); err == nil && strings.TrimRight(iu.Path, "/") != "" {
		return fmt.Errorf("mcp_oauth.issuer must be an origin without a path (got %q)", p.cfg.Issuer)
	}
	if p.cfg.AccessTokenTTLSeconds <= 0 || p.cfg.RefreshTokenTTLSeconds <= 0 || p.cfg.AuthorizationCodeTTLSeconds <= 0 {
		return errors.New("mcp_oauth token/code TTLs must be positive")
	}
	if p.cfg.RefreshTokenTTLSeconds < p.cfg.AccessTokenTTLSeconds {
		return errors.New("mcp_oauth refresh token TTL must be >= access token TTL")
	}
	return nil
}

func (p *OAuthProvider) buildStaticClients() error {
	add := func(c *oauthClient) error {
		if c.id == "" || !oauthClientIDPattern.MatchString(c.id) {
			return fmt.Errorf("mcp_oauth client_id %q must match [A-Za-z0-9][A-Za-z0-9._-]{0,63}", c.id)
		}
		if _, ok := p.static[c.id]; ok {
			return fmt.Errorf("mcp_oauth duplicate client_id %q", c.id)
		}
		p.static[c.id] = c
		return nil
	}

	if secret := strings.TrimSpace(p.cfg.ResourceServerClientSecret); secret != "" {
		if len(secret) < 16 {
			return errors.New("mcp_oauth.resource_server_client_secret must be at least 16 characters")
		}
		if err := add(&oauthClient{
			id:            strings.TrimSpace(p.cfg.ResourceServerClientID),
			name:          "MCP Resource Server",
			authMethod:    oauthAuthMethodBasic,
			secretHash:    sha256Hex(secret),
			canIntrospect: true,
		}); err != nil {
			return err
		}
	}

	for i := range p.cfg.Clients {
		src := p.cfg.Clients[i]
		c, err := staticClientFromConfig(src)
		if err != nil {
			return fmt.Errorf("mcp_oauth.clients[%d] (%s): %w", i, src.ClientID, err)
		}
		if err := add(c); err != nil {
			return err
		}
	}
	return nil
}

func staticClientFromConfig(src config.MCPOAuthPreRegisteredClient) (*oauthClient, error) {
	id := strings.TrimSpace(src.ClientID)
	if !oauthClientIDPattern.MatchString(id) {
		return nil, errors.New("client_id must match [A-Za-z0-9][A-Za-z0-9._-]{0,63}")
	}
	name := cleanOAuthDisplayName(src.ClientName)
	if name == "" {
		name = id
	}
	if utf8.RuneCountInString(name) > 100 {
		return nil, errors.New("client_name must be at most 100 characters")
	}
	method := strings.TrimSpace(src.TokenEndpointAuthMethod)
	if method == "" {
		if src.ClientSecret != "" {
			method = oauthAuthMethodBasic
		} else {
			method = oauthAuthMethodNone
		}
	}
	if method != oauthAuthMethodNone && method != oauthAuthMethodBasic && method != oauthAuthMethodPost {
		return nil, fmt.Errorf("token_endpoint_auth_method %q is not supported", method)
	}
	secret := strings.TrimSpace(src.ClientSecret)
	secretHash := ""
	if method == oauthAuthMethodNone {
		if secret != "" {
			return nil, errors.New("client_secret is not allowed with token_endpoint_auth_method=none")
		}
	} else {
		if len(secret) < 16 {
			return nil, errors.New("a confidential client needs a client_secret of at least 16 characters")
		}
		secretHash = sha256Hex(secret)
	}

	grants, err := normalizeGrantTypes(src.GrantTypes, true)
	if err != nil {
		return nil, err
	}
	if method == oauthAuthMethodNone && hasString(grants, oauthGrantClientCredentials) {
		return nil, errors.New("client_credentials requires a confidential client (client_secret_basic or client_secret_post)")
	}
	if src.CanIntrospect && method == oauthAuthMethodNone {
		return nil, errors.New("can_introspect requires a confidential client (client_secret_basic or client_secret_post)")
	}
	redirects := cleanStringList(src.RedirectURIs)
	if len(redirects) > 10 {
		return nil, errors.New("at most 10 redirect_uris are allowed")
	}
	for _, raw := range redirects {
		if err := validateOAuthRedirectURI(raw); err != nil {
			return nil, fmt.Errorf("redirect_uris: %w", err)
		}
	}
	if hasString(grants, oauthGrantAuthorizationCode) && len(redirects) == 0 {
		return nil, errors.New("authorization_code requires at least one redirect_uri")
	}
	scopes, err := validateScopeList(src.Scopes)
	if err != nil {
		return nil, err
	}
	if len(grants) > 0 && len(scopes) == 0 {
		return nil, errors.New("scopes must contain at least one mcp:tool:* scope")
	}
	if src.BoundUID != nil && *src.BoundUID <= 0 {
		return nil, errors.New("bound_uid must be a positive integer when set")
	}
	if src.BoundUID != nil && !hasString(grants, oauthGrantClientCredentials) {
		return nil, errors.New("bound_uid is only meaningful for the client_credentials grant")
	}
	return &oauthClient{
		id:            id,
		name:          name,
		authMethod:    method,
		secretHash:    secretHash,
		redirectURIs:  redirects,
		grantTypes:    grants,
		scopes:        scopes,
		boundUID:      cloneInt64Ptr(src.BoundUID),
		canIntrospect: src.CanIntrospect,
	}, nil
}

// normalizeGrantTypes validates + deduplicates grant types. DCR callers pass
// allowClientCredentials=false so a dynamically registered client can never
// obtain the client_credentials grant.
func normalizeGrantTypes(in []string, allowClientCredentials bool) ([]string, error) {
	out := make([]string, 0, len(in))
	for _, raw := range in {
		g := strings.TrimSpace(raw)
		switch g {
		case oauthGrantAuthorizationCode, oauthGrantRefreshToken:
		case oauthGrantClientCredentials:
			if !allowClientCredentials {
				return nil, errors.New("client_credentials is only available for pre-registered confidential clients")
			}
		default:
			return nil, fmt.Errorf("unsupported grant type %q", raw)
		}
		if !hasString(out, g) {
			out = append(out, g)
		}
	}
	if hasString(out, oauthGrantRefreshToken) && !hasString(out, oauthGrantAuthorizationCode) {
		return nil, errors.New("refresh_token requires authorization_code")
	}
	return out, nil
}

// validateScopeList validates operator-configured scopes. Empty is allowed for
// introspection-only clients; callers enforce non-empty where a grant needs it.
func validateScopeList(in []string) ([]string, error) {
	out := make([]string, 0, len(in))
	for _, raw := range in {
		s := strings.TrimSpace(raw)
		if !isSupportedOAuthScope(s) {
			return nil, fmt.Errorf("unsupported scope %q", raw)
		}
		if !hasString(out, s) {
			out = append(out, s)
		}
	}
	return out, nil
}

func isSupportedOAuthScope(s string) bool { return hasString(SupportedOAuthScopes, s) }

// validateOAuthRedirectURI accepts https URIs and http only for loopback hosts.
func validateOAuthRedirectURI(raw string) error {
	raww := strings.TrimSpace(raw)
	if raww == "" || len(raww) > 500 {
		return errors.New("redirect_uri must be 1..500 characters")
	}
	u, err := url.Parse(raw)
	if err != nil || u.Scheme == "" || u.Host == "" {
		return fmt.Errorf("redirect_uri %q must be an absolute URL", raw)
	}
	if u.Fragment != "" || u.User != nil {
		return fmt.Errorf("redirect_uri %q must not contain a fragment or userinfo", raw)
	}
	switch strings.ToLower(u.Scheme) {
	case "https":
		return nil
	case "http":
		host := strings.ToLower(u.Hostname())
		if host == "localhost" || host == "127.0.0.1" || host == "::1" {
			return nil
		}
		return fmt.Errorf("redirect_uri %q: http is only allowed for loopback hosts", raw)
	default:
		return fmt.Errorf("redirect_uri %q: scheme must be https (or http on loopback)", raw)
	}
}

// DecodeOAuthBasicAuth decodes RFC 6749 HTTP Basic client credentials (which
// are form-urlencoded before base64). The router passes the result to the service.
func DecodeOAuthBasicAuth(rawUser, rawPass string) (string, string) {
	id, err := url.QueryUnescape(rawUser)
	if err != nil {
		id = rawUser
	}
	sec, err := url.QueryUnescape(rawPass)
	if err != nil {
		sec = rawPass
	}
	return id, sec
}

func (p *OAuthProvider) findClient(clientID string) (*oauthClient, error) {
	if c, ok := p.static[clientID]; ok {
		return c, nil
	}
	if p.db == nil {
		return nil, nil
	}
	row, err := p.repo.FindClient(p.db, clientID)
	if err != nil {
		return nil, err
	}
	if row == nil {
		return nil, nil
	}
	return clientFromRow(row)
}

func clientFromRow(row *model.OAuthClient) (*oauthClient, error) {
	var redirects, grants, scopes []string
	if err := json.Unmarshal([]byte(row.RedirectURIs), &redirects); err != nil {
		return nil, fmt.Errorf("oauth client %s: invalid redirect_uris: %w", row.ClientID, err)
	}
	if row.GrantTypes != "" {
		if err := json.Unmarshal([]byte(row.GrantTypes), &grants); err != nil {
			return nil, fmt.Errorf("oauth client %s: invalid grant_types: %w", row.ClientID, err)
		}
	}
	if err := json.Unmarshal([]byte(row.Scopes), &scopes); err != nil {
		return nil, fmt.Errorf("oauth client %s: invalid scopes: %w", row.ClientID, err)
	}
	c := &oauthClient{
		id:           row.ClientID,
		name:         row.ClientName,
		authMethod:   row.TokenEndpointAuthMethod,
		redirectURIs: redirects,
		grantTypes:   grants,
		scopes:       scopes,
		dynamic:      true,
	}
	if row.SecretHash != nil {
		c.secretHash = *row.SecretHash
	}
	return c, nil
}

func (p *OAuthProvider) authenticateClient(auth OAuthClientAuth) (*oauthClient, *OAuthError) {
	id := strings.TrimSpace(auth.ClientID)
	if id == "" {
		return nil, oauthErr("invalid_client", "client authentication required", 401)
	}
	c, err := p.findClient(id)
	if err != nil {
		return nil, oauthErr("server_error", "client lookup failed", 500)
	}
	if c == nil {
		return nil, oauthErr("invalid_client", "unknown client", 401)
	}
	switch c.authMethod {
	case oauthAuthMethodNone:
		if auth.Basic || auth.ClientSecret != "" {
			return nil, oauthErr("invalid_client", "public clients must not send a client secret", 401)
		}
	case oauthAuthMethodBasic:
		if !auth.Basic {
			return nil, oauthErr("invalid_client", "client_secret_basic authentication required", 401)
		}
	case oauthAuthMethodPost:
		if auth.Basic {
			return nil, oauthErr("invalid_client", "client_secret_post authentication required", 401)
		}
	default:
		return nil, oauthErr("invalid_client", "unsupported client authentication method", 401)
	}
	if c.authMethod != oauthAuthMethodNone {
		if auth.ClientSecret == "" || c.secretHash == "" ||
			subtle.ConstantTimeCompare([]byte(sha256Hex(auth.ClientSecret)), []byte(c.secretHash)) != 1 {
			return nil, oauthErr("invalid_client", "client authentication failed", 401)
		}
	}
	return c, nil
}

// resolveScope validates a space-delimited scope request against the client's
// allowed scopes. An empty request means "all scopes this client may use".
func (p *OAuthProvider) resolveScope(c *oauthClient, raw string) ([]string, *OAuthError) {
	requested := strings.Fields(raw)
	if len(requested) == 0 {
		if len(c.scopes) == 0 {
			return nil, oauthErr("invalid_scope", "client has no allowed scopes", 400)
		}
		return append([]string(nil), c.scopes...), nil
	}
	out := make([]string, 0, len(requested))
	for _, s := range requested {
		if !isSupportedOAuthScope(s) || !c.allowsScope(s) {
			return nil, oauthErr("invalid_scope", "requested scope is not allowed for this client: "+s, 400)
		}
		if !hasString(out, s) {
			out = append(out, s)
		}
	}
	if len(out) == 0 {
		return nil, oauthErr("invalid_scope", "at least one scope is required", 400)
	}
	return out, nil
}

func narrowScopes(raw string, allowed []string) ([]string, *OAuthError) {
	if strings.TrimSpace(raw) == "" {
		return append([]string(nil), allowed...), nil
	}
	out := make([]string, 0, len(allowed))
	for _, s := range strings.Fields(raw) {
		if !hasString(allowed, s) {
			return nil, oauthErr("invalid_scope", "scope must be a subset of the granted scope: "+s, 400)
		}
		if !hasString(out, s) {
			out = append(out, s)
		}
	}
	if len(out) == 0 {
		return nil, oauthErr("invalid_scope", "at least one scope is required", 400)
	}
	return out, nil
}

func (p *OAuthProvider) resolveResource(raw string) (string, *OAuthError) {
	r := strings.TrimSpace(raw)
	if r == "" {
		return p.cfg.Resource, nil
	}
	if r != p.cfg.Resource {
		return "", oauthErr("invalid_target", "resource does not identify this MCP server", 400)
	}
	return r, nil
}

// ValidateAuthorize validates the authorization request and returns the data
// shown on the consent page. It never issues a code and does not redirect on
// errors (an invalid redirect_uri must never be used for a redirect).
func (p *OAuthProvider) ValidateAuthorize(uid int64, in OAuthAuthorizeParams) (*OAuthAuthorizeView, *OAuthError) {
	if uid <= 0 {
		return nil, oauthErr("access_denied", "login required", 401)
	}
	clientID := strings.TrimSpace(in.ClientID)
	if clientID == "" {
		return nil, oauthErr("invalid_request", "client_id is required", 400)
	}
	c, err := p.findClient(clientID)
	if err != nil {
		return nil, oauthErr("server_error", "client lookup failed", 500)
	}
	if c == nil {
		return nil, oauthErr("invalid_request", "unknown client_id", 400)
	}
	if !c.allowsGrant(oauthGrantAuthorizationCode) {
		return nil, oauthErr("invalid_request", "client is not authorized for the authorization_code grant", 400)
	}
	if strings.TrimSpace(in.ResponseType) != "code" {
		return nil, oauthErr("invalid_request", "response_type must be code", 400)
	}
	redirectURI := strings.TrimSpace(in.RedirectURI)
	if redirectURI == "" && len(c.redirectURIs) == 1 {
		redirectURI = c.redirectURIs[0]
	}
	if redirectURI == "" || !c.hasRedirectURI(redirectURI) {
		return nil, oauthErr("invalid_request", "redirect_uri is not registered for this client", 400)
	}
	if len(in.State) > 512 {
		return nil, oauthErr("invalid_request", "state is too long", 400)
	}
	challenge := strings.TrimSpace(in.CodeChallenge)
	if challenge == "" {
		return nil, oauthErr("invalid_request", "PKCE code_challenge is required", 400)
	}
	if in.CodeChallengeMethod != "S256" {
		return nil, oauthErr("invalid_request", "code_challenge_method must be S256", 400)
	}
	decoded, derr := base64.RawURLEncoding.DecodeString(challenge)
	if derr != nil || len(decoded) != sha256.Size || len(challenge) != 43 {
		return nil, oauthErr("invalid_request", "invalid PKCE code_challenge", 400)
	}
	scopes, oerr := p.resolveScope(c, in.Scope)
	if oerr != nil {
		return nil, oerr
	}
	resource, oerr := p.resolveResource(in.Resource)
	if oerr != nil {
		return nil, oerr
	}
	return &OAuthAuthorizeView{
		ClientID:    c.id,
		ClientName:  c.name,
		RedirectURI: redirectURI,
		State:       in.State,
		Resource:    resource,
		Scopes:      scopes,
	}, nil
}

// DecideAuthorize records the user's consent decision. On approve it stores a
// single-use code and returns the redirect URL carrying code+state; on deny it
// returns the redirect URL carrying error=access_denied. The request is fully
// re-validated (same checks as ValidateAuthorize).
func (p *OAuthProvider) DecideAuthorize(uid int64, in OAuthAuthorizeParams, decision string) (string, *OAuthError) {
	view, oerr := p.ValidateAuthorize(uid, in)
	if oerr != nil {
		return "", oerr
	}
	switch strings.TrimSpace(decision) {
	case "deny":
		return appendOAuthRedirect(view.RedirectURI, view.State, url.Values{"error": {"access_denied"}}), nil
	case "approve":
	default:
		return "", oauthErr("invalid_request", "decision must be approve or deny", 400)
	}
	rawCode := oauthCodePrefix + randomURLToken(32)
	now := p.now()
	row := &model.OAuthCode{
		CodeHash:            sha256Hex(rawCode),
		ClientID:            view.ClientID,
		UID:                 uid,
		RedirectURI:         view.RedirectURI,
		Scope:               strings.Join(view.Scopes, " "),
		Resource:            view.Resource,
		CodeChallenge:       strings.TrimSpace(in.CodeChallenge),
		CodeChallengeMethod: "S256",
		ExpiresAt:           now.Add(time.Duration(p.cfg.AuthorizationCodeTTLSeconds) * time.Second),
		CreatedAt:           now,
	}
	if err := p.repo.CreateCode(p.db, row); err != nil {
		return "", oauthErr("server_error", "could not store authorization code", 500)
	}
	return appendOAuthRedirect(view.RedirectURI, view.State, url.Values{"code": {rawCode}}), nil
}

func appendOAuthRedirect(baseURL, state string, values url.Values) string {
	u, err := url.Parse(baseURL)
	if err != nil {
		return baseURL
	}
	q := u.Query()
	for k, vs := range values {
		q.Del(k)
		for _, v := range vs {
			q.Add(k, v)
		}
	}
	if state != "" {
		q.Set("state", state)
	}
	u.RawQuery = q.Encode()
	return u.String()
}

// Token implements POST /oauth/token for authorization_code, refresh_token and
// client_credentials grants.
func (p *OAuthProvider) Token(req OAuthTokenRequest) (*OAuthTokenResponse, *OAuthError) {
	switch strings.TrimSpace(req.GrantType) {
	case oauthGrantClientCredentials:
		return p.tokenClientCredentials(req)
	case oauthGrantAuthorizationCode:
		return p.tokenAuthorizationCode(req)
	case oauthGrantRefreshToken:
		return p.tokenRefresh(req)
	default:
		return nil, oauthErr("unsupported_grant_type", "grant_type must be authorization_code, refresh_token or client_credentials", 400)
	}
}

func (p *OAuthProvider) tokenClientCredentials(req OAuthTokenRequest) (*OAuthTokenResponse, *OAuthError) {
	c, oerr := p.authenticateClient(req.Auth)
	if oerr != nil {
		return nil, oerr
	}
	if !c.allowsGrant(oauthGrantClientCredentials) {
		return nil, oauthErr("unauthorized_client", "client is not authorized for client_credentials", 400)
	}
	scopes, oerr := p.resolveScope(c, req.Scope)
	if oerr != nil {
		return nil, oerr
	}
	resource, oerr := p.resolveResource(req.Resource)
	if oerr != nil {
		return nil, oerr
	}
	var uid *int64
	if c.boundUID != nil {
		if active, aerr := p.uidIsActive(*c.boundUID); aerr != nil {
			return nil, oauthErr("server_error", "user status lookup failed", 500)
		} else if !active {
			return nil, oauthErr("invalid_grant", "the bound user account is not active", 400)
		}
		v := *c.boundUID
		uid = &v
	}
	return p.issueToken(c, uid, oauthGrantClientCredentials, scopes, resource, false)
}

func (p *OAuthProvider) tokenAuthorizationCode(req OAuthTokenRequest) (*OAuthTokenResponse, *OAuthError) {
	c, oerr := p.authenticateClient(req.Auth)
	if oerr != nil {
		return nil, oerr
	}
	if !c.allowsGrant(oauthGrantAuthorizationCode) {
		return nil, oauthErr("unauthorized_client", "client is not authorized for authorization_code", 400)
	}
	raw := strings.TrimSpace(req.Code)
	if raw == "" {
		return nil, oauthErr("invalid_request", "code is required", 400)
	}
	row, err := p.repo.FindCode(p.db, sha256Hex(raw))
	if err != nil {
		return nil, oauthErr("server_error", "authorization code lookup failed", 500)
	}
	now := p.now()
	if row == nil || row.ClientID != c.id || row.UsedAt != nil || !now.Before(row.ExpiresAt) {
		return nil, oauthErr("invalid_grant", "authorization code is invalid, expired or already used", 400)
	}
	if active, aerr := p.uidIsActive(row.UID); aerr != nil {
		return nil, oauthErr("server_error", "user status lookup failed", 500)
	} else if !active {
		return nil, oauthErr("invalid_grant", "the authorizing user account is not active", 400)
	}
	reqRedirect := strings.TrimSpace(req.RedirectURI)
	if reqRedirect == "" && len(c.redirectURIs) == 1 {
		// RFC 6749 §4.1.3: redirect_uri is only required at the token
		// endpoint when it was included in the authorization request. Our
		// consent API resolves a missing redirect_uri for clients with one
		// registered URI, so accept the same omission here.
		reqRedirect = c.redirectURIs[0]
	}
	if reqRedirect == "" || reqRedirect != row.RedirectURI {
		return nil, oauthErr("invalid_grant", "redirect_uri does not match the authorization request", 400)
	}
	if row.CodeChallengeMethod != "S256" || row.CodeChallenge == "" {
		return nil, oauthErr("invalid_grant", "authorization code has no S256 PKCE challenge", 400)
	}
	verifier := strings.TrimSpace(req.CodeVerifier)
	if !oauthPKCEVerifierRegexp.MatchString(verifier) {
		return nil, oauthErr("invalid_grant", "a valid PKCE code_verifier is required", 400)
	}
	computed := pkceS256(verifier)
	if subtle.ConstantTimeCompare([]byte(computed), []byte(row.CodeChallenge)) != 1 {
		return nil, oauthErr("invalid_grant", "PKCE code_verifier does not match code_challenge", 400)
	}
	baseScopes := strings.Fields(row.Scope)
	scopes, oerr := narrowScopes(req.Scope, baseScopes)
	if oerr != nil {
		return nil, oerr
	}
	if strings.TrimSpace(req.Resource) != "" && req.Resource != row.Resource {
		return nil, oauthErr("invalid_target", "resource does not match the authorization request", 400)
	}
	consumed, err := p.repo.ConsumeCode(p.db, row.CodeHash, now)
	if err != nil {
		return nil, oauthErr("server_error", "could not consume authorization code", 500)
	}
	if !consumed {
		return nil, oauthErr("invalid_grant", "authorization code is already used", 400)
	}
	uid := row.UID
	// Refresh tokens are only useful (and only accepted) when the client is
	// registered for the refresh_token grant; DCR clients must request it.
	withRefresh := c.allowsGrant(oauthGrantRefreshToken)
	return p.issueToken(c, &uid, oauthGrantAuthorizationCode, scopes, row.Resource, withRefresh)
}

func (p *OAuthProvider) tokenRefresh(req OAuthTokenRequest) (*OAuthTokenResponse, *OAuthError) {
	c, oerr := p.authenticateClient(req.Auth)
	if oerr != nil {
		return nil, oerr
	}
	if !c.allowsGrant(oauthGrantRefreshToken) {
		return nil, oauthErr("unauthorized_client", "client is not authorized for refresh_token", 400)
	}
	raw := strings.TrimSpace(req.RefreshToken)
	if raw == "" {
		return nil, oauthErr("invalid_request", "refresh_token is required", 400)
	}
	row, err := p.repo.FindTokenByRefreshHash(p.db, sha256Hex(raw))
	if err != nil {
		return nil, oauthErr("server_error", "refresh token lookup failed", 500)
	}
	now := p.now()
	if row == nil || row.ClientID != c.id || row.RevokedAt != nil || row.RefreshExpiresAt == nil || !now.Before(*row.RefreshExpiresAt) {
		return nil, oauthErr("invalid_grant", "refresh token is invalid, expired or rotated", 400)
	}
	if row.GrantType != oauthGrantAuthorizationCode {
		return nil, oauthErr("invalid_grant", "refresh token does not belong to an authorization_code grant", 400)
	}
	if row.UID != nil {
		if active, aerr := p.uidIsActive(*row.UID); aerr != nil {
			return nil, oauthErr("server_error", "user status lookup failed", 500)
		} else if !active {
			return nil, oauthErr("invalid_grant", "the authorizing user account is not active", 400)
		}
	}
	baseScopes := strings.Fields(row.Scope)
	scopes, oerr := narrowScopes(req.Scope, baseScopes)
	if oerr != nil {
		return nil, oerr
	}
	if strings.TrimSpace(req.Resource) != "" && req.Resource != row.Resource {
		return nil, oauthErr("invalid_target", "resource does not match the original grant", 400)
	}
	rotated, err := p.repo.RevokeTokenRow(p.db, row.ID, now)
	if err != nil {
		return nil, oauthErr("server_error", "could not rotate refresh token", 500)
	}
	if !rotated {
		return nil, oauthErr("invalid_grant", "refresh token has already been used", 400)
	}
	return p.issueToken(c, cloneInt64Ptr(row.UID), row.GrantType, scopes, row.Resource, true)
}

func (p *OAuthProvider) issueToken(c *oauthClient, uid *int64, grantType string, scopes []string, resource string, withRefresh bool) (*OAuthTokenResponse, *OAuthError) {
	now := p.now()
	accessRaw := oauthAccessTokenPrefix + randomURLToken(32)
	row := &model.OAuthToken{
		TokenID:    oauthTokenIDPrefix + randomHex(12),
		ClientID:   c.id,
		UID:        cloneInt64Ptr(uid),
		GrantType:  grantType,
		Scope:      strings.Join(scopes, " "),
		Resource:   resource,
		AccessHash: sha256Hex(accessRaw),
		ExpiresAt:  now.Add(time.Duration(p.cfg.AccessTokenTTLSeconds) * time.Second),
		CreatedAt:  now,
	}
	resp := &OAuthTokenResponse{
		AccessToken: accessRaw,
		TokenType:   "Bearer",
		ExpiresIn:   p.cfg.AccessTokenTTLSeconds,
		Scope:       strings.Join(scopes, " "),
	}
	if withRefresh {
		refreshRaw := oauthRefreshTokenPrefix + randomURLToken(32)
		h := sha256Hex(refreshRaw)
		exp := now.Add(time.Duration(p.cfg.RefreshTokenTTLSeconds) * time.Second)
		row.RefreshHash = &h
		row.RefreshExpiresAt = &exp
		resp.RefreshToken = refreshRaw
	}
	if err := p.repo.CreateToken(p.db, row); err != nil {
		return nil, oauthErr("server_error", "could not store access token", 500)
	}
	return resp, nil
}

// uidIsActive mirrors the session authGuard's account-status gate. OAuth
// introspection and token issuance consult it so disabled/deleted accounts
// cannot keep using grants after a security event.
func (p *OAuthProvider) uidIsActive(uid int64) (bool, error) {
	if p.db == nil {
		return false, errors.New("oauth user status: no database")
	}
	if uid <= 0 {
		return false, nil
	}
	status, deleted, err := repo.NewUserRepo().GetStatus(p.db, uid)
	if err != nil {
		return false, err
	}
	return !deleted && isActiveStatus(&status), nil
}

// RevokeAllForUser invalidates all OAuth access/refresh tokens and unused
// authorization codes of uid. Password reset and logout-all call this in
// addition to revoking MindBase session tokens.
func (p *OAuthProvider) RevokeAllForUser(ctx context.Context, uid int64) error {
	if p == nil || p.db == nil || uid <= 0 {
		return nil
	}
	if ctx == nil {
		ctx = context.Background()
	}
	return p.repo.RevokeAllForUser(p.db.WithContext(ctx), uid, p.now())
}

// Introspect implements RFC 7662 token introspection. Only registered clients
// with can_introspect=true may call it; refresh tokens always report inactive.
func (p *OAuthProvider) Introspect(auth OAuthClientAuth, token string) (map[string]any, *OAuthError) {
	c, oerr := p.authenticateClient(auth)
	if oerr != nil {
		return nil, oerr
	}
	if !c.canIntrospect {
		return nil, oauthErr("unauthorized_client", "client is not authorized to introspect tokens", 403)
	}
	raw := strings.TrimSpace(token)
	if raw == "" {
		return nil, oauthErr("invalid_request", "token is required", 400)
	}
	row, err := p.repo.FindTokenByAccessHash(p.db, sha256Hex(raw))
	if err != nil {
		return nil, oauthErr("server_error", "token lookup failed", 500)
	}
	if row == nil || row.RevokedAt != nil || !p.now().Before(row.ExpiresAt) {
		return map[string]any{"active": false}, nil
	}
	// Account security events (disable/delete/password reset) must stop OAuth
	// access immediately: an access token authorized for an inactive account is
	// reported inactive even if the token row has not expired or been revoked.
	if row.UID != nil {
		active, aerr := p.uidIsActive(*row.UID)
		if aerr != nil {
			return nil, oauthErr("server_error", "user status lookup failed", 500)
		}
		if !active {
			return map[string]any{"active": false}, nil
		}
	}
	clientName := row.ClientID
	if cc, cerr := p.findClient(row.ClientID); cerr == nil && cc != nil && cc.name != "" {
		clientName = cc.name
	}
	sub := row.ClientID
	if row.UID != nil {
		sub = strconv.FormatInt(*row.UID, 10)
	}
	payload := map[string]any{
		"active":      true,
		"scope":       row.Scope,
		"client_id":   row.ClientID,
		"client_name": clientName,
		"sub":         sub,
		"aud":         row.Resource,
		"iss":         p.cfg.Issuer,
		"exp":         row.ExpiresAt.Unix(),
		"iat":         row.CreatedAt.Unix(),
		"nbf":         row.CreatedAt.Unix(),
		"jti":         row.TokenID,
		"token_type":  "Bearer",
		"grant_type":  row.GrantType,
	}
	if row.UID != nil {
		payload["uid"] = *row.UID
	}
	return payload, nil
}

// Revoke implements RFC 7009 token revocation for tokens belonging to the
// authenticated client. Unknown/foreign tokens are ignored (200). Public
// clients authenticate with client_id only.
func (p *OAuthProvider) Revoke(auth OAuthClientAuth, token string) *OAuthError {
	c, oerr := p.authenticateClient(auth)
	if oerr != nil {
		return oerr
	}
	raw := strings.TrimSpace(token)
	if raw == "" {
		return oauthErr("invalid_request", "token is required", 400)
	}
	if _, err := p.repo.RevokeByHashForClient(p.db, sha256Hex(raw), c.id, p.now()); err != nil {
		return oauthErr("server_error", "token revocation failed", 500)
	}
	return nil
}

// Register implements RFC 7591 dynamic client registration for PUBLIC
// authorization-code/PKCE clients only. Client credentials are never granted
// through DCR; confidential M2M clients must be pre-registered by the operator.
func (p *OAuthProvider) Register(req OAuthRegisterRequest) (*OAuthRegisterResponse, *OAuthError) {
	if !p.cfg.DCREnabled {
		return nil, oauthErr("invalid_request", "dynamic client registration is disabled", 403)
	}
	redirects := cleanStringList(req.RedirectURIs)
	if len(redirects) == 0 || len(redirects) > 10 {
		return nil, oauthErr("invalid_redirect_uri", "redirect_uris must contain 1..10 values", 400)
	}
	for _, raw := range redirects {
		if err := validateOAuthRedirectURI(raw); err != nil {
			return nil, oauthErr("invalid_redirect_uri", err.Error(), 400)
		}
	}
	method := strings.TrimSpace(req.TokenEndpointAuthMethod)
	if method == "" {
		method = oauthAuthMethodNone
	}
	if method != oauthAuthMethodNone {
		return nil, oauthErr("invalid_client_metadata", "DCR only supports public clients (token_endpoint_auth_method=none)", 400)
	}
	grants := cleanStringList(req.GrantTypes)
	if len(grants) == 0 {
		grants = []string{oauthGrantAuthorizationCode}
	}
	for _, g := range grants {
		if g != oauthGrantAuthorizationCode && g != oauthGrantRefreshToken {
			return nil, oauthErr("invalid_client_metadata", "DCR clients may only use authorization_code and refresh_token", 400)
		}
	}
	grants = dedupeStrings(grants)
	if !hasString(grants, oauthGrantAuthorizationCode) {
		return nil, oauthErr("invalid_client_metadata", "DCR clients must include authorization_code", 400)
	}
	responses := cleanStringList(req.ResponseTypes)
	if len(responses) == 0 {
		responses = []string{"code"}
	}
	for _, rt := range responses {
		if rt != "code" {
			return nil, oauthErr("invalid_client_metadata", "response_types must be code", 400)
		}
	}
	responses = dedupeStrings(responses)
	scopes, oerr := p.resolveScope(&oauthClient{scopes: SupportedOAuthScopes}, req.Scope)
	if oerr != nil {
		return nil, oerr
	}
	name := cleanOAuthDisplayName(req.ClientName)
	if name == "" {
		name = "MCP Client"
	}
	if utf8.RuneCountInString(name) > 100 {
		return nil, oauthErr("invalid_client_metadata", "client_name must be at most 100 characters", 400)
	}
	now := p.now()
	var row *model.OAuthClient
	for attempt := 0; attempt < 5; attempt++ {
		id := oauthClientIDPrefix + randomHex(12)
		existing, err := p.findClient(id)
		if err != nil {
			return nil, oauthErr("server_error", "client id allocation failed", 500)
		}
		if existing != nil {
			continue
		}
		rj, _ := json.Marshal(redirects)
		sj, _ := json.Marshal(scopes)
		gj, _ := json.Marshal(grants)
		row = &model.OAuthClient{
			ClientID:                id,
			ClientName:              name,
			TokenEndpointAuthMethod: oauthAuthMethodNone,
			RedirectURIs:            string(rj),
			Scopes:                  string(sj),
			GrantTypes:              string(gj),
			CreatedAt:               now,
			UpdatedAt:               now,
		}
		if err := p.repo.CreateClient(p.db, row); err != nil {
			row = nil
			continue
		}
		break
	}
	if row == nil {
		return nil, oauthErr("server_error", "could not register client", 500)
	}
	return &OAuthRegisterResponse{
		ClientID:                row.ClientID,
		ClientIDIssuedAt:        now.Unix(),
		ClientName:              row.ClientName,
		RedirectURIs:            redirects,
		GrantTypes:              grants,
		ResponseTypes:           responses,
		TokenEndpointAuthMethod: oauthAuthMethodNone,
		Scope:                   strings.Join(scopes, " "),
	}, nil
}

// Metadata returns the RFC 8414 authorization-server metadata document.
func (p *OAuthProvider) Metadata() map[string]any {
	endpoint := func(path string) string { return p.cfg.APIBaseURL + path }
	meta := map[string]any{
		"issuer":                                        p.cfg.Issuer,
		"authorization_endpoint":                        p.cfg.AuthorizationPageURL,
		"token_endpoint":                                endpoint("/oauth/token"),
		"introspection_endpoint":                        endpoint("/oauth/introspect"),
		"revocation_endpoint":                           endpoint("/oauth/revoke"),
		"scopes_supported":                              append([]string(nil), SupportedOAuthScopes...),
		"response_types_supported":                      []string{"code"},
		"response_modes_supported":                      []string{"query"},
		"grant_types_supported":                         []string{oauthGrantAuthorizationCode, oauthGrantRefreshToken, oauthGrantClientCredentials},
		"token_endpoint_auth_methods_supported":         []string{oauthAuthMethodNone, oauthAuthMethodBasic, oauthAuthMethodPost},
		"introspection_endpoint_auth_methods_supported": []string{oauthAuthMethodBasic, oauthAuthMethodPost},
		"revocation_endpoint_auth_methods_supported":    []string{oauthAuthMethodNone, oauthAuthMethodBasic, oauthAuthMethodPost},
		"code_challenge_methods_supported":              []string{"S256"},
	}
	if p.cfg.DCREnabled {
		meta["registration_endpoint"] = endpoint("/oauth/register")
	}
	return meta
}

// ── helpers ──────────────────────────────────────────────────────────────

func sha256Hex(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])
}

func pkceS256(verifier string) string {
	sum := sha256.Sum256([]byte(verifier))
	return base64.RawURLEncoding.EncodeToString(sum[:])
}

func randomHex(nBytes int) string {
	b := make([]byte, nBytes)
	if _, err := rand.Read(b); err != nil {
		panic("oauth: crypto/rand failed: " + err.Error())
	}
	return hex.EncodeToString(b)
}

func randomURLToken(nBytes int) string {
	b := make([]byte, nBytes)
	if _, err := rand.Read(b); err != nil {
		panic("oauth: crypto/rand failed: " + err.Error())
	}
	return base64.RawURLEncoding.EncodeToString(b)
}

func hasString(list []string, target string) bool {
	for _, v := range list {
		if v == target {
			return true
		}
	}
	return false
}

func cleanStringList(in []string) []string {
	out := make([]string, 0, len(in))
	for _, raw := range in {
		v := strings.TrimSpace(raw)
		if v != "" && !hasString(out, v) {
			out = append(out, v)
		}
	}
	return out
}

func dedupeStrings(in []string) []string { return cleanStringList(in) }

func cleanOAuthDisplayName(raw string) string {
	return strings.TrimSpace(strings.Map(func(r rune) rune {
		// Drop C0/C1 controls and Unicode format characters (bidi overrides,
		// zero-width marks, etc.) so a client name cannot visually spoof
		// another application on the consent screen.
		if r < 0x20 || r == 0x7f || unicode.Is(unicode.Cf, r) {
			return -1
		}
		return r
	}, raw))
}

func cloneInt64Ptr(p *int64) *int64 {
	if p == nil {
		return nil
	}
	v := *p
	return &v
}
