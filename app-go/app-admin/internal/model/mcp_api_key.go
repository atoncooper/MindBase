package model

import "time"

// MCP API key status values (mcp_api_keys.status).
const (
	McpKeyStatusActive   = "active"
	McpKeyStatusDisabled = "disabled"
	McpKeyStatusRevoked  = "revoked"
)

// MCP API key caller types (mcp_api_keys.caller_type).
const (
	McpCallerService    = "service"
	McpCallerExternal   = "external"
	McpCallerThirdParty = "third_party"
)

// McpAPIKey is one inbound MCP API key issued by the console for callers of app-content-mcp. The raw key is
// returned to the operator exactly once at creation / rotation; only the
// public key id, the display prefix and the SHA-256 hex digest of the raw key
// are persisted. KeyHash is excluded from JSON so a row can never be
// serialized into a response by accident.
type McpAPIKey struct {
	ID           int64  `gorm:"column:id;primaryKey;autoIncrement" json:"-"`
	KeyID        string `gorm:"column:key_id;type:varchar(32);not null;uniqueIndex:uq_mcp_api_keys_key_id" json:"keyId"`
	Name         string `gorm:"column:name;type:varchar(64);not null" json:"name"`
	CallerType   string `gorm:"column:caller_type;type:varchar(16);not null" json:"callerType"`
	CallerName   string `gorm:"column:caller_name;type:varchar(64);not null;default:''" json:"callerName"`
	KeyPrefix    string `gorm:"column:key_prefix;type:varchar(24);not null" json:"keyPrefix"`
	KeyHash      string `gorm:"column:key_hash;type:char(64);not null;uniqueIndex:uq_mcp_api_keys_key_hash" json:"-"`
	AllowedTools string `gorm:"column:allowed_tools;type:text;not null" json:"allowedTools"`
	BoundUID     *int64 `gorm:"column:bound_uid" json:"boundUid"`
	// OwnerUID marks a self-service personal key: only rows with owner_uid = uid
	// are visible through the internal personal-key surface. NULL for every
	// admin-issued / internal-issued key. Indexed for the per-user list query.
	OwnerUID     *int64     `gorm:"column:owner_uid;index:ix_mcp_api_keys_owner" json:"ownerUid,omitempty"`
	Status       string     `gorm:"column:status;type:varchar(16);not null;default:active" json:"status"`
	ExpiresAt    *time.Time `gorm:"column:expires_at" json:"expiresAt"`
	RotatedFrom  *string    `gorm:"column:rotated_from;type:varchar(32)" json:"rotatedFrom"`
	LastUsedAt   *time.Time `gorm:"column:last_used_at" json:"lastUsedAt"`
	CreatedBy    string     `gorm:"column:created_by;type:varchar(64);not null;default:''" json:"createdBy"`
	CreatedAt    *time.Time `gorm:"column:created_at" json:"createdAt"`
	UpdatedAt    *time.Time `gorm:"column:updated_at" json:"updatedAt"`
	RevokedAt    *time.Time `gorm:"column:revoked_at" json:"revokedAt"`
	RevokeReason string     `gorm:"column:revoke_reason;type:varchar(255);not null;default:''" json:"revokeReason"`
}

func (McpAPIKey) TableName() string { return "mcp_api_keys" }
