package dto

import "encoding/json"

// MCP API key management wire contract. The raw key and its SHA-256 digest are
// never part of any view: the secret is returned exactly once by create and
// rotate, while list/update/lifecycle responses only carry the public key id,
// the display prefix and metadata.

// McpKeyView is one mcp_api_keys row. Nullable fields stay pointers so absent
// values serialize as JSON null; boundUid is a string to avoid JavaScript
// integer precision loss for large uids.
type McpKeyView struct {
	KeyID        string   `json:"keyId"`
	Name         string   `json:"name"`
	CallerType   string   `json:"callerType"`
	CallerName   string   `json:"callerName"`
	KeyPrefix    string   `json:"keyPrefix"`
	AllowedTools []string `json:"allowedTools"`
	BoundUID     *string  `json:"boundUid"`
	// OwnerUID is set only on self-service personal keys (owner_uid); omitted
	// for admin-issued keys so their existing response shape stays unchanged.
	OwnerUID    *int64  `json:"ownerUid,omitempty"`
	Status      string  `json:"status"`
	ExpiresAt   *string `json:"expiresAt"`
	RotatedFrom *string `json:"rotatedFrom"`
	LastUsedAt  *string `json:"lastUsedAt"`
	CreatedBy   string  `json:"createdBy"`
	CreatedAt   *string `json:"createdAt"`
	UpdatedAt   *string `json:"updatedAt"`
	RevokedAt   *string `json:"revokedAt"`
}

// McpKeyList is the GET /api/mcp-keys body (newest first).
type McpKeyList struct {
	Items []McpKeyView `json:"items"`
}

// McpKeyCreateRequest is the POST /api/mcp-keys body. BoundUID accepts a JSON
// number or a JSON string; expiresAt is optional.
type McpKeyCreateRequest struct {
	Name         string          `json:"name"`
	CallerType   string          `json:"callerType"`
	CallerName   string          `json:"callerName"`
	AllowedTools []string        `json:"allowedTools"`
	BoundUID     json.RawMessage `json:"boundUid"`
	ExpiresAt    *string         `json:"expiresAt"`
}

// McpKeyUpdateRequest is the PATCH /api/mcp-keys/:keyId body. Nil name /
// allowedTools are left untouched. ExpiresAt is kept as raw JSON so omitted
// (keep), null and "" (clear) stay distinguishable.
type McpKeyUpdateRequest struct {
	Name         *string         `json:"name"`
	AllowedTools *[]string       `json:"allowedTools"`
	ExpiresAt    json.RawMessage `json:"expiresAt"`
}

// McpPersonalKeyCreateRequest is the POST /internal/mcp-keys/user/:uid body.
// Only these three fields are meaningful: callerType, callerName, boundUid and
// ownerUid are never accepted from the body — the service forces external /
// personal / boundUid=uid / ownerUid=uid for every personal key.
type McpPersonalKeyCreateRequest struct {
	Name         string   `json:"name"`
	AllowedTools []string `json:"allowedTools"`
	ExpiresAt    *string  `json:"expiresAt"`
}

// McpKeyRotateRequest is the POST /api/mcp-keys/:keyId/rotate body. GraceSeconds
// is optional and defaults to 300 seconds.
type McpKeyRotateRequest struct {
	GraceSeconds *int `json:"graceSeconds"`
}

// McpKeyCreateResult is the 201 POST /api/mcp-keys body: the secret is shown
// exactly once here.
type McpKeyCreateResult struct {
	Key    McpKeyView `json:"key"`
	Secret string     `json:"secret"`
}

// McpKeyRotateResult is the POST /api/mcp-keys/:keyId/rotate body: the new key
// and its one-time secret plus the old key row after its grace expiry was set.
type McpKeyRotateResult struct {
	Key    McpKeyView `json:"key"`
	Secret string     `json:"secret"`
	OldKey McpKeyView `json:"oldKey"`
}

// McpKeyVerifyRequest is the POST /internal/mcp-keys/verify body: the SHA-256
// hex digest of the raw key the caller presented.
type McpKeyVerifyRequest struct {
	Digest string `json:"digest"`
}

// McpKeyVerifyValid is the verify success body (active and not expired).
type McpKeyVerifyValid struct {
	Valid        bool     `json:"valid"`
	KeyID        string   `json:"keyId"`
	CallerType   string   `json:"callerType"`
	CallerName   string   `json:"callerName"`
	AllowedTools []string `json:"allowedTools"`
	BoundUID     *string  `json:"boundUid"`
	ExpiresAt    *string  `json:"expiresAt"`
	LastUsedAt   *string  `json:"lastUsedAt"`
}

// McpKeyVerifyInvalid is the verify rejection body: not_found / disabled /
// revoked / expired.
type McpKeyVerifyInvalid struct {
	Valid  bool   `json:"valid"`
	Reason string `json:"reason"`
}
