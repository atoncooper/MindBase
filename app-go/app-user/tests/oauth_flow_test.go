package tests

// OAuth 2.1 authorization server tests: DCR, authorization_code + PKCE,
// refresh rotation, client_credentials, RFC 7662 introspection, RFC 7009
// revocation, and the HTTP routing/client-authentication layer.

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"app-user/internal/config"
	"app-user/internal/infra/cache"
	authmodel "app-user/internal/model/auth"
	authrouter "app-user/internal/router/auth"
	authsvc "app-user/internal/service/auth"

	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"
)

const (
	oauthTestIssuer     = "https://auth.example.test"
	oauthTestAPIBase    = oauthTestIssuer + "/mindbase/api/v1"
	oauthTestResource   = oauthTestAPIBase + "/mcp"
	oauthTestPage       = oauthTestIssuer + "/oauth/authorize"
	oauthTestRSID       = "rs-client"
	oauthTestRSSecret   = "rs-client-secret-0123456789abcdef"
	oauthCCSecret       = "cc-unbound-secret-0123456789"
	oauthBoundSecret    = "cc-bound-secret-0123456789abcd"
	oauthConfCodeSecret = "conf-code-secret-0123456789abcd"
)

type oauthTestEnv struct {
	t   *testing.T
	p   *authsvc.OAuthProvider
	db  *gorm.DB
	now time.Time
}

func newOAuthTestEnv(t *testing.T, mutate ...func(*config.MCPOAuthProviderConfig)) *oauthTestEnv {
	t.Helper()
	gdb, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{Logger: logger.Default.LogMode(logger.Silent)})
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	sqlDB, err := gdb.DB()
	if err != nil {
		t.Fatalf("sqlite handle: %v", err)
	}
	sqlDB.SetMaxOpenConns(1)
	if err := gdb.AutoMigrate(&authmodel.OAuthClient{}, &authmodel.OAuthCode{}, &authmodel.OAuthToken{}, &authmodel.User{}, &authmodel.UserToken{}); err != nil {
		t.Fatalf("auto-migrate oauth tables: %v", err)
	}
	// Active users referenced by the OAuth test fixtures. Account status is
	// checked at introspection/token time (disabled/deleted accounts are rejected).
	for _, uid := range []int64{7, 9, 42} {
		status := "active"
		if err := gdb.Create(&authmodel.User{UID: uid, Status: &status}).Error; err != nil {
			t.Fatalf("create test user %d: %v", uid, err)
		}
	}
	env := &oauthTestEnv{t: t, db: gdb, now: time.Date(2026, 12, 21, 12, 0, 0, 0, time.UTC)}
	cfg := oauthTestConfig()
	for _, m := range mutate {
		m(&cfg)
	}
	p, err := authsvc.NewOAuthProviderWithClock(cfg, gdb, func() time.Time { return env.now })
	if err != nil {
		t.Fatalf("new oauth provider: %v", err)
	}
	env.p = p
	return env
}

func ptr64(v int64) *int64 { return &v }

func oauthTestConfig() config.MCPOAuthProviderConfig {
	return config.MCPOAuthProviderConfig{
		Enabled:                     true,
		Issuer:                      oauthTestIssuer,
		APIBaseURL:                  oauthTestAPIBase,
		AuthorizationPageURL:        oauthTestPage,
		Resource:                    oauthTestResource,
		AccessTokenTTLSeconds:       3600,
		RefreshTokenTTLSeconds:      30 * 24 * 3600,
		AuthorizationCodeTTLSeconds: 600,
		DCREnabled:                  true,
		ResourceServerClientID:      oauthTestRSID,
		ResourceServerClientSecret:  oauthTestRSSecret,
		Clients: []config.MCPOAuthPreRegisteredClient{
			{
				ClientID: "cc-unbound", ClientSecret: oauthCCSecret, ClientName: "CC Unbound",
				GrantTypes:              []string{"client_credentials"},
				Scopes:                  []string{"mcp:tool:list_notes", "mcp:tool:get_note"},
				TokenEndpointAuthMethod: "client_secret_basic",
			},
			{
				ClientID: "cc-bound", ClientSecret: oauthBoundSecret, ClientName: "CC Bound",
				GrantTypes:              []string{"client_credentials"},
				Scopes:                  []string{"mcp:tool:list_boards"},
				BoundUID:                ptr64(42),
				TokenEndpointAuthMethod: "client_secret_post",
			},
			{
				ClientID: "conf-code", ClientSecret: oauthConfCodeSecret, ClientName: "Conf Code",
				RedirectURIs:            []string{"https://client.example/callback"},
				GrantTypes:              []string{"authorization_code", "refresh_token"},
				Scopes:                  []string{"mcp:tool:list_notes", "mcp:tool:get_note", "mcp:tool:save_note"},
				TokenEndpointAuthMethod: "client_secret_basic",
			},
		},
	}
}

func oauthPKCEChallenge(verifier string) string {
	sum := sha256.Sum256([]byte(verifier))
	return base64.RawURLEncoding.EncodeToString(sum[:])
}

func oauthClientAuthFor(id, secret string) authsvc.OAuthClientAuth {
	return authsvc.OAuthClientAuth{ClientID: id, ClientSecret: secret, Basic: true}
}

func TestOAuthAuthorizationCodePKCEFlow(t *testing.T) {
	env := newOAuthTestEnv(t)
	reg, oerr := env.p.Register(authsvc.OAuthRegisterRequest{
		ClientName:              "Dynamic MCP Client",
		RedirectURIs:            []string{"http://localhost:4321/callback"},
		GrantTypes:              []string{"authorization_code", "refresh_token"},
		ResponseTypes:           []string{"code"},
		TokenEndpointAuthMethod: "none",
		Scope:                   "mcp:tool:list_notes mcp:tool:get_note",
	})
	if oerr != nil {
		t.Fatalf("DCR: %v", oerr)
	}
	if !strings.HasPrefix(reg.ClientID, "mbo_cli_") || reg.TokenEndpointAuthMethod != "none" {
		t.Fatalf("DCR response: %+v", reg)
	}
	if reg.Scope != "mcp:tool:list_notes mcp:tool:get_note" {
		t.Fatalf("DCR scope = %q", reg.Scope)
	}

	verifier := strings.Repeat("A", 43)
	params := authsvc.OAuthAuthorizeParams{
		ResponseType:        "code",
		ClientID:            reg.ClientID,
		RedirectURI:         "http://localhost:4321/callback",
		Scope:               "mcp:tool:list_notes mcp:tool:get_note",
		State:               "state-123",
		CodeChallenge:       oauthPKCEChallenge(verifier),
		CodeChallengeMethod: "S256",
		Resource:            oauthTestResource,
	}
	view, oerr := env.p.ValidateAuthorize(7, params)
	if oerr != nil {
		t.Fatalf("ValidateAuthorize: %v", oerr)
	}
	if view.ClientName != "Dynamic MCP Client" || view.RedirectURI != params.RedirectURI || view.State != "state-123" || len(view.Scopes) != 2 {
		t.Fatalf("authorize view: %+v", view)
	}
	redirect, oerr := env.p.DecideAuthorize(7, params, "approve")
	if oerr != nil {
		t.Fatalf("DecideAuthorize approve: %v", oerr)
	}
	ru, err := url.Parse(redirect)
	if err != nil {
		t.Fatalf("parse redirect: %v", err)
	}
	code := ru.Query().Get("code")
	if code == "" || ru.Query().Get("state") != "state-123" || ru.Host != "localhost:4321" {
		t.Fatalf("approve redirect = %q", redirect)
	}

	// Wrong PKCE verifier must be rejected without consuming the code.
	if _, oerr := env.p.Token(authsvc.OAuthTokenRequest{
		GrantType: "authorization_code", Code: code, RedirectURI: params.RedirectURI,
		CodeVerifier: strings.Repeat("B", 43), Auth: authsvc.OAuthClientAuth{ClientID: reg.ClientID},
	}); oerr == nil || oerr.Code != "invalid_grant" {
		t.Fatalf("wrong PKCE: %v, want invalid_grant", oerr)
	}

	tok, oerr := env.p.Token(authsvc.OAuthTokenRequest{
		GrantType: "authorization_code", Code: code, RedirectURI: params.RedirectURI,
		CodeVerifier: verifier, Resource: oauthTestResource, Auth: authsvc.OAuthClientAuth{ClientID: reg.ClientID},
	})
	if oerr != nil {
		t.Fatalf("token exchange: %v", oerr)
	}
	if !strings.HasPrefix(tok.AccessToken, "mbo_at_") || !strings.HasPrefix(tok.RefreshToken, "mbo_rt_") || tok.TokenType != "Bearer" || tok.ExpiresIn != 3600 {
		t.Fatalf("token response: %+v", tok)
	}
	if tok.Scope != "mcp:tool:list_notes mcp:tool:get_note" {
		t.Fatalf("token scope = %q", tok.Scope)
	}

	intro, oerr := env.p.Introspect(oauthClientAuthFor(oauthTestRSID, oauthTestRSSecret), tok.AccessToken)
	if oerr != nil {
		t.Fatalf("introspect: %v", oerr)
	}
	if intro["active"] != true || intro["uid"] != int64(7) || intro["sub"] != "7" || intro["client_id"] != reg.ClientID || intro["client_name"] != "Dynamic MCP Client" {
		t.Fatalf("introspection payload: %#v", intro)
	}
	if intro["aud"] != oauthTestResource || intro["iss"] != oauthTestIssuer || intro["grant_type"] != "authorization_code" || intro["token_type"] != "Bearer" {
		t.Fatalf("introspection claims: %#v", intro)
	}
	if _, ok := intro["jti"].(string); !ok {
		t.Fatalf("introspection jti: %#v", intro["jti"])
	}

	// Authorization codes are single use.
	if _, oerr := env.p.Token(authsvc.OAuthTokenRequest{
		GrantType: "authorization_code", Code: code, RedirectURI: params.RedirectURI,
		CodeVerifier: verifier, Auth: authsvc.OAuthClientAuth{ClientID: reg.ClientID},
	}); oerr == nil || oerr.Code != "invalid_grant" {
		t.Fatalf("authorization code replay: %v, want invalid_grant", oerr)
	}

	// Refresh rotation: old access+refresh stop working; new pair works.
	refreshed, oerr := env.p.Token(authsvc.OAuthTokenRequest{
		GrantType: "refresh_token", RefreshToken: tok.RefreshToken, Auth: authsvc.OAuthClientAuth{ClientID: reg.ClientID},
	})
	if oerr != nil {
		t.Fatalf("refresh token: %v", oerr)
	}
	if refreshed.AccessToken == tok.AccessToken || refreshed.RefreshToken == tok.RefreshToken {
		t.Fatalf("refresh must rotate tokens")
	}
	if intro, _ := env.p.Introspect(oauthClientAuthFor(oauthTestRSID, oauthTestRSSecret), tok.AccessToken); intro["active"] != false {
		t.Fatalf("old access token must be inactive after rotation: %#v", intro)
	}
	if intro, _ := env.p.Introspect(oauthClientAuthFor(oauthTestRSID, oauthTestRSSecret), refreshed.AccessToken); intro["active"] != true {
		t.Fatalf("rotated access token must be active: %#v", intro)
	}
	if _, oerr := env.p.Token(authsvc.OAuthTokenRequest{
		GrantType: "refresh_token", RefreshToken: tok.RefreshToken, Auth: authsvc.OAuthClientAuth{ClientID: reg.ClientID},
	}); oerr == nil || oerr.Code != "invalid_grant" {
		t.Fatalf("refresh replay: %v, want invalid_grant", oerr)
	}

	// Denial returns error=access_denied without issuing a code.
	denyParams := params
	denyParams.State = "deny-state"
	denyRedirect, oerr := env.p.DecideAuthorize(7, denyParams, "deny")
	if oerr != nil {
		t.Fatalf("DecideAuthorize deny: %v", oerr)
	}
	du, _ := url.Parse(denyRedirect)
	if du.Query().Get("error") != "access_denied" || du.Query().Get("code") != "" || du.Query().Get("state") != "deny-state" {
		t.Fatalf("deny redirect = %q", denyRedirect)
	}
}

func TestOAuthClientCredentialsIntrospectionRevocation(t *testing.T) {
	env := newOAuthTestEnv(t)
	ccAuth := oauthClientAuthFor("cc-unbound", oauthCCSecret)
	tok, oerr := env.p.Token(authsvc.OAuthTokenRequest{GrantType: "client_credentials", Auth: ccAuth})
	if oerr != nil {
		t.Fatalf("client_credentials: %v", oerr)
	}
	if tok.RefreshToken != "" || tok.Scope != "mcp:tool:list_notes mcp:tool:get_note" {
		t.Fatalf("cc token response: %+v", tok)
	}
	intro, oerr := env.p.Introspect(oauthClientAuthFor(oauthTestRSID, oauthTestRSSecret), tok.AccessToken)
	if oerr != nil {
		t.Fatalf("introspect cc: %v", oerr)
	}
	if intro["active"] != true || intro["uid"] != nil || intro["sub"] != "cc-unbound" || intro["grant_type"] != "client_credentials" {
		t.Fatalf("unbound cc introspection: %#v", intro)
	}
	if _, hasUID := intro["uid"]; hasUID {
		t.Fatalf("unbound client_credentials token must not carry uid: %#v", intro)
	}

	// Requested scope narrows the token; a scope outside the client is refused.
	narrow, oerr := env.p.Token(authsvc.OAuthTokenRequest{GrantType: "client_credentials", Scope: "mcp:tool:get_note", Auth: ccAuth})
	if oerr != nil {
		t.Fatalf("narrow client_credentials: %v", oerr)
	}
	if narrow.Scope != "mcp:tool:get_note" {
		t.Fatalf("narrow scope = %q", narrow.Scope)
	}
	if _, oerr := env.p.Token(authsvc.OAuthTokenRequest{GrantType: "client_credentials", Scope: "mcp:tool:save_note", Auth: ccAuth}); oerr == nil || oerr.Code != "invalid_scope" {
		t.Fatalf("out-of-policy scope: %v, want invalid_scope", oerr)
	}

	// client_secret_post confidential client with a bound uid.
	bound, oerr := env.p.Token(authsvc.OAuthTokenRequest{
		GrantType: "client_credentials",
		Auth:      authsvc.OAuthClientAuth{ClientID: "cc-bound", ClientSecret: oauthBoundSecret},
	})
	if oerr != nil {
		t.Fatalf("bound client_credentials: %v", oerr)
	}
	introBound, oerr := env.p.Introspect(oauthClientAuthFor(oauthTestRSID, oauthTestRSSecret), bound.AccessToken)
	if oerr != nil {
		t.Fatalf("introspect bound: %v", oerr)
	}
	if introBound["uid"] != int64(42) || introBound["sub"] != "42" {
		t.Fatalf("bound introspection: %#v", introBound)
	}

	// Bad client authentication is 401 invalid_client.
	if _, oerr := env.p.Token(authsvc.OAuthTokenRequest{GrantType: "client_credentials", Auth: oauthClientAuthFor("cc-unbound", "wrong-secret")}); oerr == nil || oerr.Code != "invalid_client" || oerr.Status != 401 {
		t.Fatalf("wrong client secret: %v", oerr)
	}
	// The authorization-code client is not a confidential validator.
	if _, oerr := env.p.Introspect(oauthClientAuthFor("conf-code", oauthConfCodeSecret), tok.AccessToken); oerr == nil || oerr.Code != "unauthorized_client" || oerr.Status != 403 {
		t.Fatalf("conf-code introspection: %v, want 403 unauthorized_client", oerr)
	}
	// Unknown token -> active=false.
	if intro, oerr := env.p.Introspect(oauthClientAuthFor(oauthTestRSID, oauthTestRSSecret), "mbo_at_unknown"); oerr != nil || intro["active"] != false {
		t.Fatalf("unknown token introspection: %v %#v", oerr, intro)
	}

	// Revocation: the token becomes inactive; unknown tokens still return 200/no error.
	if oerr := env.p.Revoke(ccAuth, tok.AccessToken); oerr != nil {
		t.Fatalf("revoke: %v", oerr)
	}
	if intro, _ := env.p.Introspect(oauthClientAuthFor(oauthTestRSID, oauthTestRSSecret), tok.AccessToken); intro["active"] != false {
		t.Fatalf("revoked token still active: %#v", intro)
	}
	if oerr := env.p.Revoke(ccAuth, "mbo_at_does_not_exist"); oerr != nil {
		t.Fatalf("revoke unknown token: %v", oerr)
	}

	// Expired token -> active=false.
	env.now = env.now.Add(3601 * time.Second)
	if intro, _ := env.p.Introspect(oauthClientAuthFor(oauthTestRSID, oauthTestRSSecret), narrow.AccessToken); intro["active"] != false {
		t.Fatalf("expired token still active: %#v", intro)
	}
}

func TestOAuthDCRRestrictionsAndErrors(t *testing.T) {
	env := newOAuthTestEnv(t)
	if _, oerr := env.p.Register(authsvc.OAuthRegisterRequest{RedirectURIs: []string{"https://client.example/cb"}, GrantTypes: []string{"client_credentials"}}); oerr == nil || oerr.Code != "invalid_client_metadata" {
		t.Fatalf("DCR client_credentials: %v, want invalid_client_metadata", oerr)
	}
	if _, oerr := env.p.Register(authsvc.OAuthRegisterRequest{RedirectURIs: []string{"https://client.example/cb"}, TokenEndpointAuthMethod: "client_secret_basic"}); oerr == nil || oerr.Code != "invalid_client_metadata" {
		t.Fatalf("DCR confidential client: %v, want invalid_client_metadata", oerr)
	}
	if _, oerr := env.p.Register(authsvc.OAuthRegisterRequest{RedirectURIs: []string{"http://evil.example/cb"}}); oerr == nil || oerr.Code != "invalid_redirect_uri" {
		t.Fatalf("DCR non-loopback http redirect: %v, want invalid_redirect_uri", oerr)
	}
	reg, oerr := env.p.Register(authsvc.OAuthRegisterRequest{ClientName: "Public", RedirectURIs: []string{"http://127.0.0.1:9999/cb"}})
	if oerr != nil {
		t.Fatalf("DCR public: %v", oerr)
	}
	if _, oerr := env.p.Token(authsvc.OAuthTokenRequest{GrantType: "client_credentials", Auth: authsvc.OAuthClientAuth{ClientID: reg.ClientID}}); oerr == nil || oerr.Code != "unauthorized_client" {
		t.Fatalf("DCR client_credentials token: %v, want unauthorized_client", oerr)
	}

	// A valid authorization request missing PKCE / with a non-S256 method is rejected.
	verifier := strings.Repeat("V", 43)
	valid := authsvc.OAuthAuthorizeParams{
		ResponseType: "code", ClientID: reg.ClientID, RedirectURI: "http://127.0.0.1:9999/cb",
		CodeChallenge: oauthPKCEChallenge(verifier), CodeChallengeMethod: "S256",
	}
	if _, oerr := env.p.ValidateAuthorize(7, authsvc.OAuthAuthorizeParams{
		ResponseType: "code", ClientID: reg.ClientID, RedirectURI: valid.RedirectURI, CodeChallengeMethod: "S256",
	}); oerr == nil || oerr.Code != "invalid_request" {
		t.Fatalf("missing PKCE challenge: %v, want invalid_request", oerr)
	}
	badMethod := valid
	badMethod.CodeChallengeMethod = "plain"
	if _, oerr := env.p.ValidateAuthorize(7, badMethod); oerr == nil || oerr.Code != "invalid_request" {
		t.Fatalf("plain PKCE: %v, want invalid_request", oerr)
	}
	badRedirect := valid
	badRedirect.RedirectURI = "http://127.0.0.1:9999/other"
	if _, oerr := env.p.ValidateAuthorize(7, badRedirect); oerr == nil || oerr.Code != "invalid_request" {
		t.Fatalf("unregistered redirect_uri: %v, want invalid_request", oerr)
	}
	badResource := valid
	badResource.Resource = "https://other.example/mcp"
	if _, oerr := env.p.ValidateAuthorize(7, badResource); oerr == nil || oerr.Code != "invalid_target" {
		t.Fatalf("wrong resource: %v, want invalid_target", oerr)
	}
}

func TestOAuthStaticClientConfigValidation(t *testing.T) {
	base := oauthTestConfig()
	bad := base
	bad.Clients = append([]config.MCPOAuthPreRegisteredClient(nil), base.Clients...)
	bad.Clients = append(bad.Clients, config.MCPOAuthPreRegisteredClient{ClientID: "broken", GrantTypes: []string{"client_credentials"}, Scopes: []string{"mcp:tool:list_notes"}})
	if _, err := authsvc.NewOAuthProvider(bad, nil); err == nil {
		t.Fatal("static client without secret/method must fail validation")
	}
	dup := base
	dup.Clients = append([]config.MCPOAuthPreRegisteredClient(nil), base.Clients...)
	dup.Clients = append(dup.Clients, config.MCPOAuthPreRegisteredClient{ClientID: "cc-unbound", ClientSecret: oauthCCSecret, GrantTypes: []string{"client_credentials"}, Scopes: []string{"mcp:tool:list_notes"}})
	if _, err := authsvc.NewOAuthProvider(dup, nil); err == nil {
		t.Fatal("duplicate client_id must fail validation")
	}

	// A public client must not be allowed to introspect tokens (no shared secret).
	pubIntro := base
	pubIntro.Clients = append([]config.MCPOAuthPreRegisteredClient(nil), base.Clients...)
	pubIntro.Clients = append(pubIntro.Clients, config.MCPOAuthPreRegisteredClient{
		ClientID: "pub-intro", RedirectURIs: []string{"https://client.example/cb"},
		GrantTypes: []string{"authorization_code"}, Scopes: []string{"mcp:tool:list_notes"},
		TokenEndpointAuthMethod: "none", CanIntrospect: true,
	})
	if _, err := authsvc.NewOAuthProvider(pubIntro, nil); err == nil {
		t.Fatal("can_introspect on a public (none) client must fail validation")
	}

	// A trailing slash on the issuer is normalized once so metadata and RS match.
	slash := base
	slash.Issuer = oauthTestIssuer + "/"
	sp, err := authsvc.NewOAuthProvider(slash, nil)
	if err != nil {
		t.Fatalf("issuer with trailing slash should normalize: %v", err)
	}
	if got := sp.Metadata()["issuer"]; got != oauthTestIssuer {
		t.Fatalf("normalized issuer = %v", got)
	}
}

func oauthHTTPEngine(t *testing.T, env *oauthTestEnv) http.Handler {
	t.Helper()
	return authrouter.New(authrouter.Deps{Cfg: &config.AuthConfig{}, OAuth: env.p})
}

func oauthHTTPDo(t *testing.T, h http.Handler, req *http.Request) *httptest.ResponseRecorder {
	t.Helper()
	w := httptest.NewRecorder()
	h.ServeHTTP(w, req)
	return w
}

func TestOAuthHTTPMetadataTokenIntrospect(t *testing.T) {
	env := newOAuthTestEnv(t)
	h := oauthHTTPEngine(t, env)

	w := oauthHTTPDo(t, h, httptest.NewRequest(http.MethodGet, "/.well-known/oauth-authorization-server", nil))
	if w.Code != http.StatusOK {
		t.Fatalf("metadata = %d %s", w.Code, w.Body.String())
	}
	var meta map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &meta); err != nil {
		t.Fatalf("decode metadata: %v", err)
	}
	if meta["issuer"] != oauthTestIssuer || meta["token_endpoint"] != oauthTestAPIBase+"/oauth/token" || meta["authorization_endpoint"] != oauthTestPage {
		t.Fatalf("metadata fields: %#v", meta)
	}
	if meta["registration_endpoint"] != oauthTestAPIBase+"/oauth/register" {
		t.Fatalf("metadata registration endpoint: %#v", meta["registration_endpoint"])
	}

	// DCR over HTTP.
	regBody := `{"client_name":"HTTP Client","redirect_uris":["http://localhost:5555/cb"],"grant_types":["authorization_code"],"token_endpoint_auth_method":"none"}`
	regReq := httptest.NewRequest(http.MethodPost, "/oauth/register", strings.NewReader(regBody))
	regReq.Header.Set("Content-Type", "application/json")
	w = oauthHTTPDo(t, h, regReq)
	if w.Code != http.StatusCreated {
		t.Fatalf("HTTP DCR = %d %s", w.Code, w.Body.String())
	}
	var reg authsvc.OAuthRegisterResponse
	if err := json.Unmarshal(w.Body.Bytes(), &reg); err != nil || reg.ClientID == "" {
		t.Fatalf("decode DCR: %v %s", err, w.Body.String())
	}

	// client_credentials over HTTP with RFC 6749 form-encoded Basic credentials.
	form := url.Values{"grant_type": {"client_credentials"}, "scope": {"mcp:tool:list_notes"}}
	tokReq := httptest.NewRequest(http.MethodPost, "/oauth/token", strings.NewReader(form.Encode()))
	tokReq.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	tokReq.SetBasicAuth(url.QueryEscape("cc-unbound"), url.QueryEscape(oauthCCSecret))
	w = oauthHTTPDo(t, h, tokReq)
	if w.Code != http.StatusOK {
		t.Fatalf("HTTP token = %d %s", w.Code, w.Body.String())
	}
	var tok authsvc.OAuthTokenResponse
	if err := json.Unmarshal(w.Body.Bytes(), &tok); err != nil || !strings.HasPrefix(tok.AccessToken, "mbo_at_") {
		t.Fatalf("decode token: %v %s", err, w.Body.String())
	}
	if tok.Scope != "mcp:tool:list_notes" {
		t.Fatalf("HTTP token scope = %q", tok.Scope)
	}

	// Introspection over HTTP.
	intForm := url.Values{"token": {tok.AccessToken}, "token_type_hint": {"access_token"}}
	intReq := httptest.NewRequest(http.MethodPost, "/oauth/introspect", strings.NewReader(intForm.Encode()))
	intReq.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	intReq.SetBasicAuth(url.QueryEscape(oauthTestRSID), url.QueryEscape(oauthTestRSSecret))
	w = oauthHTTPDo(t, h, intReq)
	if w.Code != http.StatusOK {
		t.Fatalf("HTTP introspect = %d %s", w.Code, w.Body.String())
	}
	var intro map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &intro); err != nil || intro["active"] != true || intro["client_id"] != "cc-unbound" {
		t.Fatalf("HTTP introspection: %v %s", err, w.Body.String())
	}

	// Revocation over HTTP returns 200 and invalidates the token.
	revForm := url.Values{"token": {tok.AccessToken}}
	revReq := httptest.NewRequest(http.MethodPost, "/oauth/revoke", strings.NewReader(revForm.Encode()))
	revReq.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	revReq.SetBasicAuth(url.QueryEscape("cc-unbound"), url.QueryEscape(oauthCCSecret))
	w = oauthHTTPDo(t, h, revReq)
	if w.Code != http.StatusOK {
		t.Fatalf("HTTP revoke = %d %s", w.Code, w.Body.String())
	}
	intReq2 := httptest.NewRequest(http.MethodPost, "/oauth/introspect", strings.NewReader(intForm.Encode()))
	intReq2.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	intReq2.SetBasicAuth(url.QueryEscape(oauthTestRSID), url.QueryEscape(oauthTestRSSecret))
	w = oauthHTTPDo(t, h, intReq2)
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"active":false`) {
		t.Fatalf("HTTP introspect after revoke = %d %s", w.Code, w.Body.String())
	}

	// The consent JSON API requires a MindBase session (Bearer); without one it is 401.
	w = oauthHTTPDo(t, h, httptest.NewRequest(http.MethodGet, "/oauth/authorize?client_id="+url.QueryEscape(reg.ClientID), nil))
	if w.Code != http.StatusUnauthorized {
		t.Fatalf("unauthenticated authorize API = %d %s, want 401", w.Code, w.Body.String())
	}
}

func TestOAuthConfigDefaultsAndEnv(t *testing.T) {
	t.Setenv("APPAUTH__MCP_OAUTH__ISSUER", "")
	t.Setenv("APPAUTH__MCP_OAUTH__RESOURCE_SERVER_CLIENT_SECRET", "")
	t.Setenv("MCP_OAUTH_RESOURCE_SERVER_SECRET", "")
	t.Setenv("APPAUTH__MCP_OAUTH__CLIENTS_JSON", "")
	cfg, err := config.Load()
	if err != nil {
		t.Fatalf("load config: %v", err)
	}
	if !cfg.Auth.MCPOAuth.Enabled || cfg.Auth.MCPOAuth.Issuer != "https://localhost" || cfg.Auth.MCPOAuth.Resource != "https://localhost/mindbase/api/v1/mcp" || cfg.Auth.MCPOAuth.AuthorizationPageURL != "https://localhost/oauth/authorize" {
		t.Fatalf("default mcp_oauth config: %+v", cfg.Auth.MCPOAuth)
	}
	if cfg.Auth.MCPOAuth.AccessTokenTTLSeconds != 3600 || cfg.Auth.MCPOAuth.RefreshTokenTTLSeconds != 2592000 || cfg.Auth.MCPOAuth.AuthorizationCodeTTLSeconds != 600 || !cfg.Auth.MCPOAuth.DCREnabled {
		t.Fatalf("default mcp_oauth TTL/DCR values: %+v", cfg.Auth.MCPOAuth)
	}
	if cfg.Auth.MCPOAuth.ResourceServerClientID != "mcp-resource-server" {
		t.Fatalf("default resource server client id = %q", cfg.Auth.MCPOAuth.ResourceServerClientID)
	}

	t.Setenv("APPAUTH__MCP_OAUTH__ISSUER", "https://mcp.example.com")
	t.Setenv("APPAUTH__MCP_OAUTH__API_BASE_URL", "https://mcp.example.com/mindbase/api/v1")
	t.Setenv("APPAUTH__MCP_OAUTH__RESOURCE", "https://mcp.example.com/mindbase/api/v1/mcp")
	t.Setenv("MCP_OAUTH_RESOURCE_SERVER_SECRET", "rs-secret-shared-0123456789")
	t.Setenv("APPAUTH__MCP_OAUTH__CLIENTS_JSON", `[{"client_id":"partner-acme","client_secret":"partner-secret-0123456789","client_name":"Partner Acme","grant_types":["client_credentials"],"scopes":["mcp:tool:list_notes"]}]`)
	cfg, err = config.Load()
	if err != nil {
		t.Fatalf("load config with overrides: %v", err)
	}
	if cfg.Auth.MCPOAuth.Issuer != "https://mcp.example.com" || cfg.Auth.MCPOAuth.Resource != "https://mcp.example.com/mindbase/api/v1/mcp" {
		t.Fatalf("overridden mcp_oauth config: %+v", cfg.Auth.MCPOAuth)
	}
	if cfg.Auth.MCPOAuth.AuthorizationPageURL != "https://mcp.example.com/oauth/authorize" {
		t.Fatalf("default authorization page must derive from issuer: %q", cfg.Auth.MCPOAuth.AuthorizationPageURL)
	}
	if cfg.Auth.MCPOAuth.ResourceServerClientSecret != "rs-secret-shared-0123456789" {
		t.Fatalf("resource server secret fallback = %q", cfg.Auth.MCPOAuth.ResourceServerClientSecret)
	}
	if len(cfg.Auth.MCPOAuth.Clients) != 1 || cfg.Auth.MCPOAuth.Clients[0].ClientID != "partner-acme" {
		t.Fatalf("CLIENTS_JSON override: %+v", cfg.Auth.MCPOAuth.Clients)
	}
}

// The consent page talks to GET/POST /oauth/authorize with the MindBase session
// Bearer token. This drives the real router (authGuard + JSON binding) end to
// end, then exchanges the returned code for tokens.
func TestOAuthConsentHTTPFlow(t *testing.T) {
	env := newOAuthTestEnv(t)
	rawSession := "mindbase-session-token-for-oauth-consent-test"
	exp := time.Now().Add(time.Hour)
	if err := env.db.Create(&authmodel.UserToken{SessionToken: authsvc.TokenHash(rawSession), UID: 7, ExpiresAt: &exp}).Error; err != nil {
		t.Fatalf("create session: %v", err)
	}
	tokenSvc := authsvc.NewTokenService(env.db, 1, cache.New(nil, "oauth-test:", time.Minute))
	authSvc := authsvc.NewAuthService(env.db, &config.AuthConfig{}, nil, nil, tokenSvc, authsvc.NewRBACService(env.db), nil)
	h := authrouter.New(authrouter.Deps{Cfg: &config.AuthConfig{}, OAuth: env.p, Tokens: tokenSvc, Auth: authSvc})

	reg, oerr := env.p.Register(authsvc.OAuthRegisterRequest{
		ClientName: "Consent UI Client", RedirectURIs: []string{"http://localhost:6789/cb"},
	})
	if oerr != nil {
		t.Fatalf("DCR: %v", oerr)
	}
	verifier := strings.Repeat("C", 43)
	challenge := oauthPKCEChallenge(verifier)
	q := url.Values{
		"response_type": {"code"}, "client_id": {reg.ClientID},
		"redirect_uri": {"http://localhost:6789/cb"}, "state": {"consent-state"},
		"scope":          {"mcp:tool:list_notes mcp:tool:get_note"},
		"code_challenge": {challenge}, "code_challenge_method": {"S256"},
		"resource": {oauthTestResource},
	}
	getReq := httptest.NewRequest(http.MethodGet, "/oauth/authorize?"+q.Encode(), nil)
	getReq.Header.Set("Authorization", "Bearer "+rawSession)
	w := oauthHTTPDo(t, h, getReq)
	if w.Code != http.StatusOK {
		t.Fatalf("consent inspect GET = %d %s", w.Code, w.Body.String())
	}
	var view authsvc.OAuthAuthorizeView
	if err := json.Unmarshal(w.Body.Bytes(), &view); err != nil || view.ClientID != reg.ClientID || view.ClientName != "Consent UI Client" || len(view.Scopes) != 2 {
		t.Fatalf("consent inspect body: %v %s", err, w.Body.String())
	}

	body := map[string]any{
		"response_type": "code", "client_id": reg.ClientID, "redirect_uri": "http://localhost:6789/cb",
		"state": "consent-state", "scope": "mcp:tool:list_notes mcp:tool:get_note",
		"code_challenge": challenge, "code_challenge_method": "S256", "resource": oauthTestResource,
		"decision": "approve",
	}
	bodyJSON, _ := json.Marshal(body)
	postReq := httptest.NewRequest(http.MethodPost, "/oauth/authorize", strings.NewReader(string(bodyJSON)))
	postReq.Header.Set("Content-Type", "application/json")
	postReq.Header.Set("Authorization", "Bearer "+rawSession)
	w = oauthHTTPDo(t, h, postReq)
	if w.Code != http.StatusOK {
		t.Fatalf("consent decision POST = %d %s", w.Code, w.Body.String())
	}
	var decision struct {
		RedirectURI string `json:"redirect_uri"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &decision); err != nil {
		t.Fatalf("decode decision: %v %s", err, w.Body.String())
	}
	ru, err := url.Parse(decision.RedirectURI)
	if err != nil || ru.Query().Get("code") == "" || ru.Query().Get("state") != "consent-state" {
		t.Fatalf("decision redirect = %q", decision.RedirectURI)
	}

	// Exchange the code through the public token endpoint (public DCR client).
	tokForm := url.Values{
		"grant_type": {"authorization_code"}, "code": {ru.Query().Get("code")},
		"redirect_uri": {"http://localhost:6789/cb"}, "code_verifier": {verifier}, "client_id": {reg.ClientID},
	}
	tokReq := httptest.NewRequest(http.MethodPost, "/oauth/token", strings.NewReader(tokForm.Encode()))
	tokReq.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	w = oauthHTTPDo(t, h, tokReq)
	if w.Code != http.StatusOK {
		t.Fatalf("consent token exchange = %d %s", w.Code, w.Body.String())
	}
	var tok authsvc.OAuthTokenResponse
	if err := json.Unmarshal(w.Body.Bytes(), &tok); err != nil || !strings.HasPrefix(tok.AccessToken, "mbo_at_") {
		t.Fatalf("consent token: %v %s", err, w.Body.String())
	}
}

func TestOAuthAuthorizationCodeAllowsOmittedRedirectForSingleURI(t *testing.T) {
	env := newOAuthTestEnv(t)
	reg, oerr := env.p.Register(authsvc.OAuthRegisterRequest{
		ClientName: "Single URI Client", RedirectURIs: []string{"http://localhost:7001/cb"},
	})
	if oerr != nil {
		t.Fatalf("DCR: %v", oerr)
	}
	verifier := strings.Repeat("R", 43)
	params := authsvc.OAuthAuthorizeParams{
		ResponseType: "code", ClientID: reg.ClientID, Scope: "mcp:tool:list_notes",
		State: "omit-redirect", CodeChallenge: oauthPKCEChallenge(verifier), CodeChallengeMethod: "S256",
	}
	view, oerr := env.p.ValidateAuthorize(9, params)
	if oerr != nil {
		t.Fatalf("ValidateAuthorize without redirect_uri: %v", oerr)
	}
	if view.RedirectURI != "http://localhost:7001/cb" {
		t.Fatalf("resolved redirect = %q", view.RedirectURI)
	}
	redirect, oerr := env.p.DecideAuthorize(9, params, "approve")
	if oerr != nil {
		t.Fatalf("DecideAuthorize: %v", oerr)
	}
	ru, _ := url.Parse(redirect)
	tok, oerr := env.p.Token(authsvc.OAuthTokenRequest{
		GrantType: "authorization_code", Code: ru.Query().Get("code"), CodeVerifier: verifier,
		Auth: authsvc.OAuthClientAuth{ClientID: reg.ClientID},
	})
	if oerr != nil {
		t.Fatalf("token exchange without redirect_uri: %v", oerr)
	}
	if !strings.HasPrefix(tok.AccessToken, "mbo_at_") {
		t.Fatalf("token = %+v", tok)
	}

	// A client with multiple registered URIs must send redirect_uri explicitly.
	multi, oerr := env.p.Register(authsvc.OAuthRegisterRequest{
		ClientName: "Multi URI Client", RedirectURIs: []string{"http://localhost:7002/a", "http://localhost:7002/b"},
	})
	if oerr != nil {
		t.Fatalf("DCR multi: %v", oerr)
	}
	params.ClientID = multi.ClientID
	if _, oerr := env.p.ValidateAuthorize(9, params); oerr == nil || oerr.Code != "invalid_request" {
		t.Fatalf("ambiguous redirect: %v, want invalid_request", oerr)
	}
}

// issueOAuthCodeForTest creates a single-use code via ValidateAuthorize+DecideAuthorize.
func issueOAuthCodeForTest(t *testing.T, env *oauthTestEnv, clientID, redirectURI, verifier, state string, uid int64) string {
	t.Helper()
	params := authsvc.OAuthAuthorizeParams{
		ResponseType: "code", ClientID: clientID, RedirectURI: redirectURI,
		Scope: "mcp:tool:list_notes", State: state,
		CodeChallenge: oauthPKCEChallenge(verifier), CodeChallengeMethod: "S256",
	}
	redirect, oerr := env.p.DecideAuthorize(uid, params, "approve")
	if oerr != nil {
		t.Fatalf("DecideAuthorize: %v", oerr)
	}
	ru, err := url.Parse(redirect)
	if err != nil || ru.Query().Get("code") == "" {
		t.Fatalf("approve redirect = %q", redirect)
	}
	return ru.Query().Get("code")
}

func TestOAuthInactiveUserRejectedByIntrospectionAndGrants(t *testing.T) {
	env := newOAuthTestEnv(t)
	const redirectURI = "http://localhost:7100/cb"
	reg, oerr := env.p.Register(authsvc.OAuthRegisterRequest{ClientName: "Inactive User Client", RedirectURIs: []string{redirectURI}, GrantTypes: []string{"authorization_code", "refresh_token"}})
	if oerr != nil {
		t.Fatalf("DCR: %v", oerr)
	}
	v1 := strings.Repeat("I", 43)
	code1 := issueOAuthCodeForTest(t, env, reg.ClientID, redirectURI, v1, "s1", 7)
	tok, oerr := env.p.Token(authsvc.OAuthTokenRequest{GrantType: "authorization_code", Code: code1, RedirectURI: redirectURI, CodeVerifier: v1, Auth: authsvc.OAuthClientAuth{ClientID: reg.ClientID}})
	if oerr != nil {
		t.Fatalf("initial token: %v", oerr)
	}
	v2 := strings.Repeat("J", 43)
	code2 := issueOAuthCodeForTest(t, env, reg.ClientID, redirectURI, v2, "s2", 7)

	if err := env.db.Model(&authmodel.User{}).Where("uid = ?", 7).Update("status", "disabled").Error; err != nil {
		t.Fatalf("disable user: %v", err)
	}
	if intro, oerr := env.p.Introspect(oauthClientAuthFor(oauthTestRSID, oauthTestRSSecret), tok.AccessToken); oerr != nil || intro["active"] != false {
		t.Fatalf("disabled user's access token must be inactive: %v %#v", oerr, intro)
	}
	if _, oerr := env.p.Token(authsvc.OAuthTokenRequest{GrantType: "refresh_token", RefreshToken: tok.RefreshToken, Auth: authsvc.OAuthClientAuth{ClientID: reg.ClientID}}); oerr == nil || oerr.Code != "invalid_grant" {
		t.Fatalf("disabled user's refresh: %v, want invalid_grant", oerr)
	}
	if _, oerr := env.p.Token(authsvc.OAuthTokenRequest{GrantType: "authorization_code", Code: code2, RedirectURI: redirectURI, CodeVerifier: v2, Auth: authsvc.OAuthClientAuth{ClientID: reg.ClientID}}); oerr == nil || oerr.Code != "invalid_grant" {
		t.Fatalf("disabled user's authorization code: %v, want invalid_grant", oerr)
	}
}

func TestOAuthRevokeAllForUser(t *testing.T) {
	env := newOAuthTestEnv(t)
	const redirectURI = "http://localhost:7101/cb"
	reg, oerr := env.p.Register(authsvc.OAuthRegisterRequest{ClientName: "Revoke All Client", RedirectURIs: []string{redirectURI}, GrantTypes: []string{"authorization_code", "refresh_token"}})
	if oerr != nil {
		t.Fatalf("DCR: %v", oerr)
	}
	v1 := strings.Repeat("K", 43)
	code1 := issueOAuthCodeForTest(t, env, reg.ClientID, redirectURI, v1, "r1", 7)
	tok, oerr := env.p.Token(authsvc.OAuthTokenRequest{GrantType: "authorization_code", Code: code1, RedirectURI: redirectURI, CodeVerifier: v1, Auth: authsvc.OAuthClientAuth{ClientID: reg.ClientID}})
	if oerr != nil {
		t.Fatalf("initial token: %v", oerr)
	}
	v2 := strings.Repeat("L", 43)
	code2 := issueOAuthCodeForTest(t, env, reg.ClientID, redirectURI, v2, "r2", 7)

	if err := env.p.RevokeAllForUser(context.Background(), 7); err != nil {
		t.Fatalf("RevokeAllForUser: %v", err)
	}
	if intro, oerr := env.p.Introspect(oauthClientAuthFor(oauthTestRSID, oauthTestRSSecret), tok.AccessToken); oerr != nil || intro["active"] != false {
		t.Fatalf("revoked access token must be inactive: %v %#v", oerr, intro)
	}
	if _, oerr := env.p.Token(authsvc.OAuthTokenRequest{GrantType: "refresh_token", RefreshToken: tok.RefreshToken, Auth: authsvc.OAuthClientAuth{ClientID: reg.ClientID}}); oerr == nil || oerr.Code != "invalid_grant" {
		t.Fatalf("revoked refresh token: %v, want invalid_grant", oerr)
	}
	if _, oerr := env.p.Token(authsvc.OAuthTokenRequest{GrantType: "authorization_code", Code: code2, RedirectURI: redirectURI, CodeVerifier: v2, Auth: authsvc.OAuthClientAuth{ClientID: reg.ClientID}}); oerr == nil || oerr.Code != "invalid_grant" {
		t.Fatalf("revoked unused code: %v, want invalid_grant", oerr)
	}
}
