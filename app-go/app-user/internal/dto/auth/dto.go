// Package auth defines the HTTP wire contract for the auth domain: validated
// request DTOs and response DTOs. Routers bind these types and map service
// responses into them; the DTO layer must not import service, repo or router
// packages.
package auth

import (
	"app-user/internal/utils"
)

// ── Authentication ───────────────────────────────────────────────────

// LoginRequest is POST /auth/login (email + password).
type LoginRequest struct {
	CaptchaID   *string           `json:"captcha_id"`
	CaptchaCode *string           `json:"captcha_code"`
	Email       *string           `json:"email"`
	Password    string            `json:"password" binding:"required"`
	Device      *utils.DeviceMeta `json:"device"`
}

// AttestRequest is POST /auth/attest.
type AttestRequest struct {
	Challenge   string `json:"challenge"`
	Fingerprint string `json:"fingerprint"`
}

// RegisterSendCodeRequest is POST /auth/register/email/send-code.
type RegisterSendCodeRequest struct {
	CaptchaID   *string `json:"captcha_id"`
	CaptchaCode *string `json:"captcha_code"`
	Email       string  `json:"email" binding:"required"`
}

// RegisterEmailRequest is POST /auth/register/email (register = login).
type RegisterEmailRequest struct {
	CaptchaID   *string `json:"captcha_id"`
	CaptchaCode *string `json:"captcha_code"`
	Email       string  `json:"email" binding:"required"`
	Password    string  `json:"password" binding:"required"`
	Code        string  `json:"code" binding:"required"`
}

// PasswordResetRequest is POST /auth/password/reset-request.
type PasswordResetRequest struct {
	CaptchaID   *string `json:"captcha_id"`
	CaptchaCode *string `json:"captcha_code"`
	Email       string  `json:"email" binding:"required"`
}

// PasswordResetConfirmRequest is POST /auth/password/reset.
type PasswordResetConfirmRequest struct {
	ResetToken  string `json:"reset_token" binding:"required,min=10"`
	NewPassword string `json:"new_password" binding:"required"`
}

// GoogleRequest is POST /auth/google/login and POST /auth/google/bind.
type GoogleRequest struct {
	Code  string `json:"code" binding:"required"`
	State string `json:"state" binding:"required"`
}

// ── Account ──────────────────────────────────────────────────────────

// SetPasswordRequest is POST /auth/password/set (mandatory second factor).
type SetPasswordRequest struct {
	Password  string  `json:"password" binding:"required"`
	EmailCode *string `json:"email_code"`
}

// ChangePasswordRequest is PATCH /auth/password.
type ChangePasswordRequest struct {
	OldPassword string  `json:"old_password" binding:"required"`
	NewPassword string  `json:"new_password" binding:"required"`
	EmailCode   *string `json:"email_code"`
}

// BindEmailRequest is PUT /auth/email (direct bind, unverified).
type BindEmailRequest struct {
	Email           string `json:"email" binding:"required"`
	CurrentPassword string `json:"current_password"`
}

// EmailSendCodeRequest is POST /auth/email/send-code.
type EmailSendCodeRequest struct {
	CaptchaID   *string `json:"captcha_id"`
	CaptchaCode *string `json:"captcha_code"`
	Email       string  `json:"email" binding:"required"`
	Purpose     string  `json:"purpose"`
}

// EmailVerifyRequest is POST /auth/email/verify.
type EmailVerifyRequest struct {
	Email           string `json:"email" binding:"required"`
	Code            string `json:"code" binding:"required"`
	Purpose         string `json:"purpose"`
	CurrentPassword string `json:"current_password"`
}

// Coding Plan DTOs moved to internal/dto/settings (settings domain):
// POST/GET /settings/coding-plans.
