package serve

import (
	"encoding/json"
	"net/http"
	"time"

	"app-content-mcp/internal/config"
	"app-content-mcp/internal/identity"
)

// keyVerifyResponse is the 200 body of POST /mcp/keys/verify. It describes the
// credential that authenticated the request and the authorization scope the MCP
// endpoint will apply to it. It never contains the raw key, its digest or any
// user content.
type keyVerifyResponse struct {
	Valid        bool     `json:"valid"`
	AuthMode     string   `json:"authMode"`   // service | bearer
	CallerType   string   `json:"callerType"` // static-service | static-bearer | service | external | third_party | oauth
	CallerName   string   `json:"callerName,omitempty"`
	KeyID        string   `json:"keyId,omitempty"`
	UID          int64    `json:"uid,omitempty"` // acting uid (service/third_party: request X-Uid; external: boundUid; static bearer: configured uid; oauth: token uid or request X-Uid)
	Restricted   bool     `json:"restricted"`
	AllowedTools []string `json:"allowedTools"` // nil for unrestricted static credentials; [] denies every tool
	ExpiresAt    *string  `json:"expiresAt,omitempty"`
}

// verifyKeyHandler serves POST /mcp/keys/verify: a self-introspection endpoint
// for MCP credentials that both internal callers and third-party services can
// use to check that an API key is accepted and to discover its scope before
// calling tools. It runs behind the same auth, rate-limit and in-flight chain
// as /mcp (it is mounted through mcpChain), so it accepts exactly the same
// credentials: static service key + X-Uid, static Bearer token, admin-issued
// service/third_party keys (apikey or Bearer + X-Uid), external Bearer keys and
// OAuth 2.1 access tokens (`mbo_at_`, validated through introspection).
//
// It is not part of the MCP protocol surface — only JSON over HTTP. Failures
// use the existing transport envelope/status codes (401/403/503) rather than a
// MCP JSON-RPC error; a 200 answer always has valid=true.
func verifyKeyHandler(cfg *config.Config) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", http.MethodPost)
			writeDetail(w, http.StatusMethodNotAllowed, "method not allowed")
			return
		}
		auth, ok := identity.AuthFromContext(r.Context())
		if !ok {
			// The route is mounted behind AuthWithKeys; reaching this branch means
			// the handler was wired without authentication — fail closed.
			writeDetail(w, http.StatusUnauthorized, "missing credential")
			return
		}
		uid, ok := identity.FromContext(r.Context())
		if !ok && cfg != nil {
			uid = cfg.Upstream.UID
		}
		resp := keyVerifyResponse{
			Valid:      true,
			AuthMode:   "bearer",
			CallerType: auth.CallerType,
			CallerName: auth.CallerName,
			KeyID:      auth.KeyID,
			UID:        uid,
			Restricted: auth.Restricted,
		}
		if auth.Mode == identity.ModeService {
			resp.AuthMode = "service"
		}
		if auth.Restricted {
			resp.AllowedTools = auth.AllowedTools
			if resp.AllowedTools == nil {
				resp.AllowedTools = []string{}
			}
		}
		if auth.ExpiresAt != nil {
			s := auth.ExpiresAt.UTC().Format(time.RFC3339)
			resp.ExpiresAt = &s
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(http.StatusOK)
		_ = json.NewEncoder(w).Encode(resp)
	})
}
