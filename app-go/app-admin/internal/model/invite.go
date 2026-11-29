package model

import "time"

// AdminInvite is one single-use console activation invitation
// (table admin_invite). The raw token is returned to the operator ONCE at
// creation; only its SHA-256 hex digest is persisted (token_hash char(64)).
// Expiry is 72h; used_at marks consumption (replayed tokens are rejected).
type AdminInvite struct {
	ID          int64      `gorm:"column:id;primaryKey;autoIncrement"`
	AdminUserID int64      `gorm:"column:admin_user_id;not null;index:ix_admin_invite_user"`
	TokenHash   string     `gorm:"column:token_hash;type:char(64);not null;uniqueIndex:uq_admin_invite_token"`
	Email       string     `gorm:"column:email;type:varchar(255);not null;default:''"`
	Role        string     `gorm:"column:role;type:varchar(20);not null;default:viewer"`
	ExpiresAt   time.Time  `gorm:"column:expires_at;not null"`
	UsedAt      *time.Time `gorm:"column:used_at"`
	CreatedBy   string     `gorm:"column:created_by;type:varchar(64);not null;default:''"`
	CreatedAt   *time.Time `gorm:"column:created_at"`
}

func (AdminInvite) TableName() string { return "admin_invite" }
