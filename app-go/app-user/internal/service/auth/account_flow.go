package service

import (
	"errors"
	"strings"

	authdto "app-user/internal/dto/auth"
	"app-user/internal/utils"
)

// FlowStatus classifies an account-flow failure at the domain boundary. The
// HTTP layer maps it to a status code; services never import net/http.
type FlowStatus int

const (
	// FlowInvalid is a business rejection (HTTP 400).
	FlowInvalid FlowStatus = iota
	// FlowUnprocessable is a malformed-but-well-typed input (HTTP 422).
	FlowUnprocessable
	// FlowUnauthorized means the caller must (re)authenticate (HTTP 401).
	FlowUnauthorized
	// FlowForbidden means the caller lacks the required proof (HTTP 403).
	FlowForbidden
	// FlowNotFound is a missing resource (HTTP 404).
	FlowNotFound
	// FlowConflict is a uniqueness conflict (HTTP 409).
	FlowConflict
)

// FlowError wraps a business error with its boundary classification so the
// router can pick a status code without matching on error text.
type FlowError struct {
	Status FlowStatus
	Err    error
}

func (e *FlowError) Error() string { return e.Err.Error() }

// Unwrap keeps errors.Is/As working through the classification wrapper.
func (e *FlowError) Unwrap() error { return e.Err }

func flowError(status FlowStatus, err error) error {
	return &FlowError{Status: status, Err: err}
}

// Contact-flow errors. Wrapped in a FlowError before returning.
var (
	ErrEmailPurposeInvalid = errors.New("purpose 必须为 bind_email 或 twofa")
)

// SendCodePlan is the resolved orchestration of a send-code request: which
// account (uid, 0 = pre-registration) and target receive which internal
// verification purpose.
type SendCodePlan struct {
	UID     int64
	Target  string
	Purpose string
}

// normalizeEmailPurpose validates the email send/verify purpose (default
// bind_email; twofa is the check-only flow).
func normalizeEmailPurpose(purpose string) (string, error) {
	switch p := strings.TrimSpace(purpose); p {
	case "":
		return "bind_email", nil
	case "bind_email", "twofa":
		return p, nil
	default:
		return "", flowError(FlowUnprocessable, ErrEmailPurposeInvalid)
	}
}

// PlanEmailSendCode resolves the target/email purpose for POST
// /auth/email/send-code without delivering anything (captcha and rate limits
// still run in the router before SendCode).
func (v *Verification) PlanEmailSendCode(uid int64, email, purpose string) (*SendCodePlan, error) {
	target, err := utils.NormalizeEmail(email)
	if err != nil {
		return nil, flowError(FlowInvalid, err)
	}
	p, err := normalizeEmailPurpose(purpose)
	if err != nil {
		return nil, err
	}
	return &SendCodePlan{UID: uid, Target: target, Purpose: p}, nil
}

// BindEmailDirect implements PUT /auth/email: password step-up, then attach
// the address (unverified), then alert the previously verified mailbox when it
// actually changed.
func (v *Verification) BindEmailDirect(uid int64, email, currentPassword string) (string, error) {
	normalized, err := utils.NormalizeEmail(email)
	if err != nil {
		return "", flowError(FlowInvalid, err)
	}
	before, _ := v.auth.GetFullProfile(uid)
	if err := v.auth.RequireStepUp(uid, currentPassword); err != nil {
		return "", flowError(FlowForbidden, err)
	}
	if err := v.auth.BindEmail(uid, normalized); err != nil {
		return "", flowError(FlowInvalid, err)
	}
	if before == nil || before.Email == nil || *before.Email != normalized {
		v.notifyContactChange(before, "邮箱已更换为 "+normalized)
	}
	return normalized, nil
}

// BindEmailVerified implements POST /auth/email/verify: purpose validation,
// password step-up for bind_email, code verification/binding and the change
// notice to the previously verified mailbox. Returns the normalized email and
// purpose for the response envelope.
func (v *Verification) BindEmailVerified(uid int64, email, code, purpose, currentPassword string) (string, string, error) {
	normalized, err := utils.NormalizeEmail(email)
	if err != nil {
		return "", "", flowError(FlowInvalid, err)
	}
	p, err := normalizeEmailPurpose(purpose)
	if err != nil {
		return "", "", err
	}
	var before *authdto.Profile
	if p == "bind_email" {
		// Attaching a new recovery address is security-sensitive: require the
		// current password (or force a password to be set first).
		before, _ = v.auth.GetFullProfile(uid)
		if err := v.auth.RequireStepUp(uid, currentPassword); err != nil {
			return "", "", flowError(FlowForbidden, err)
		}
	}
	if err := v.VerifyAndBindEmail(uid, normalized, strings.TrimSpace(code), p); err != nil {
		return "", "", flowError(FlowInvalid, err)
	}
	if p == "bind_email" && (before == nil || before.Email == nil || *before.Email != normalized) {
		v.notifyContactChange(before, "邮箱已更换为 "+normalized)
	}
	return normalized, p, nil
}

// UnbindEmailAccount implements DELETE /auth/email: unbind then alert the
// previously verified mailbox (best-effort).
func (v *Verification) UnbindEmailAccount(uid int64) error {
	before, _ := v.auth.GetFullProfile(uid)
	if err := v.auth.UnbindEmail(uid); err != nil {
		return flowError(FlowInvalid, err)
	}
	v.notifyContactChange(before, "邮箱已解绑")
	return nil
}

// notifyContactChange alerts the verified mailbox captured before a contact
// mutation. Best-effort; a missing/unverified email yields no notification.
func (v *Verification) notifyContactChange(before *authdto.Profile, change string) {
	if before == nil || !before.EmailVerified || before.Email == nil || *before.Email == "" {
		return
	}
	v.NotifyContactChange(*before.Email, change)
}
