package model

import "time"

// OAuthClient is a dynamically registered (RFC 7591) public OAuth client. It
// stores no secret (DCR only creates public PKCE clients); pre-registered
// confidential clients live in app-user configuration, never in this table.
type OAuthClient struct {
	ClientID                string    `gorm:"column:client_id;primaryKey" json:"client_id"`
	ClientName              string    `gorm:"column:client_name" json:"client_name"`
	TokenEndpointAuthMethod string    `gorm:"column:token_endpoint_auth_method" json:"token_endpoint_auth_method"`
	SecretHash              *string   `gorm:"column:secret_hash" json:"-"`
	RedirectURIs            string    `gorm:"column:redirect_uris" json:"redirect_uris"`
	Scopes                  string    `gorm:"column:scopes" json:"scopes"`
	GrantTypes              string    `gorm:"column:grant_types" json:"grant_types"`
	CreatedAt               time.Time `gorm:"column:created_at" json:"created_at"`
	UpdatedAt               time.Time `gorm:"column:updated_at" json:"updated_at"`
}

func (OAuthClient) TableName() string { return "oauth_clients" }

// OAuthCode is a single-use authorization code. Only the SHA-256 hash of the
// code is stored; the raw code (mbo_ac_...) exists only in the redirect to the
// client and the token exchange request.
type OAuthCode struct {
	CodeHash            string     `gorm:"column:code_hash;primaryKey" json:"-"`
	ClientID            string     `gorm:"column:client_id" json:"client_id"`
	UID                 int64      `gorm:"column:uid" json:"uid"`
	RedirectURI         string     `gorm:"column:redirect_uri" json:"redirect_uri"`
	Scope               string     `gorm:"column:scope" json:"scope"`
	Resource            string     `gorm:"column:resource" json:"resource"`
	CodeChallenge       string     `gorm:"column:code_challenge" json:"-"`
	CodeChallengeMethod string     `gorm:"column:code_challenge_method" json:"code_challenge_method"`
	ExpiresAt           time.Time  `gorm:"column:expires_at" json:"expires_at"`
	UsedAt              *time.Time `gorm:"column:used_at" json:"used_at"`
	CreatedAt           time.Time  `gorm:"column:created_at" json:"created_at"`
}

func (OAuthCode) TableName() string { return "oauth_codes" }

// OAuthToken is an opaque access token (optionally paired with a rotating
// refresh token). Only SHA-256 hashes are stored; token_id is the public jti
// surfaced through RFC 7662 introspection and audit logs.
type OAuthToken struct {
	ID               uint64     `gorm:"column:id;primaryKey;autoIncrement" json:"-"`
	TokenID          string     `gorm:"column:token_id;uniqueIndex" json:"jti"`
	ClientID         string     `gorm:"column:client_id" json:"client_id"`
	UID              *int64     `gorm:"column:uid" json:"uid"`
	GrantType        string     `gorm:"column:grant_type" json:"grant_type"`
	Scope            string     `gorm:"column:scope" json:"scope"`
	Resource         string     `gorm:"column:resource" json:"resource"`
	AccessHash       string     `gorm:"column:access_hash;uniqueIndex" json:"-"`
	RefreshHash      *string    `gorm:"column:refresh_hash;uniqueIndex" json:"-"`
	ExpiresAt        time.Time  `gorm:"column:expires_at" json:"expires_at"`
	RefreshExpiresAt *time.Time `gorm:"column:refresh_expires_at" json:"-"`
	RevokedAt        *time.Time `gorm:"column:revoked_at" json:"-"`
	CreatedAt        time.Time  `gorm:"column:created_at" json:"created_at"`
}

func (OAuthToken) TableName() string { return "oauth_tokens" }
