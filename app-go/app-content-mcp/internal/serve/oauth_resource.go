package serve

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"

	"app-content-mcp/internal/config"
)

// oauthScopesSupported is the frozen per-tool OAuth scope surface: one
// `mcp:tool:<toolName>` scope for each of the 12 MCP tools (board 6 + note 4 +
// quiz 2). The order matches docs/architecture/mcp-oauth.md; the names must
// stay in sync with the registered tool surface (tests pin this).
var oauthScopesSupported = []string{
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

// OAuthScopesSupported returns a copy of the scopes_supported list advertised
// by the protected-resource metadata document.
func OAuthScopesSupported() []string {
	return append([]string(nil), oauthScopesSupported...)
}

// protectedResourceMetadata is the RFC 9728 document served at
// /.well-known/oauth-protected-resource (and every sub-path of it).
type protectedResourceMetadata struct {
	Resource               string   `json:"resource"`
	AuthorizationServers   []string `json:"authorization_servers"`
	ScopesSupported        []string `json:"scopes_supported"`
	BearerMethodsSupported []string `json:"bearer_methods_supported"`
}

// protectedResourceMetadataHandler serves the public OAuth Protected Resource
// Metadata (RFC 9728) for the MCP resource. It is deliberately NOT mounted
// through mcpChain: no credential, Origin check, rate limit or body cap apply.
// Only the outer RequestID/AccessLog/Metrics middlewares wrap it.
//
//   - GET returns the same document for the well-known root and any sub-path
//     (path-form discovery such as
//     /.well-known/oauth-protected-resource/mindbase/api/v1/mcp);
//   - any other method answers 405 with Allow: GET;
//   - when OAuth is disabled (client secret / required settings missing) the
//     route answers 404 so deployments without OAuth expose no discovery hint.
func protectedResourceMetadataHandler(cfg *config.Config) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			w.Header().Set("Allow", http.MethodGet)
			writeDetail(w, http.StatusMethodNotAllowed, "method not allowed")
			return
		}
		if cfg == nil || !cfg.OAuth.Enabled() {
			writeDetail(w, http.StatusNotFound, "oauth protected resource metadata is not enabled")
			return
		}
		doc := protectedResourceMetadata{
			Resource:               cfg.OAuth.ResourceURL,
			AuthorizationServers:   []string{cfg.OAuth.Issuer},
			ScopesSupported:        OAuthScopesSupported(),
			BearerMethodsSupported: []string{"header"},
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_ = json.NewEncoder(w).Encode(doc)
	}
}

// setOAuthChallenge writes the RFC 9728 / RFC 6750 WWW-Authenticate challenge
// for a 401 when OAuth is enabled:
//
//	Bearer resource_metadata="<RESOURCE_METADATA_URL>"[, error="invalid_token"]
//
// A missing credential omits the error parameter; an invalid/expired token adds
// error="invalid_token". When OAuth is disabled this is a no-op so the legacy
// API Key responses stay byte-for-byte unchanged.
func setOAuthChallenge(w http.ResponseWriter, oauth config.OAuthConfig, invalidToken bool) {
	if !oauth.Enabled() {
		return
	}
	metadataURL := strings.TrimSpace(oauth.ResourceMetadataURL)
	if metadataURL == "" {
		metadataURL = config.DefaultOAuthResourceMetadataURL
	}
	// Defensive header-value hygiene: strip CR/LF and escape double quotes.
	metadataURL = strings.NewReplacer("\r", "", "\n", "", "\"", "%22").Replace(metadataURL)
	challenge := fmt.Sprintf(`Bearer resource_metadata="%s"`, metadataURL)
	if invalidToken {
		challenge += `, error="invalid_token"`
	}
	w.Header().Set("WWW-Authenticate", challenge)
}
