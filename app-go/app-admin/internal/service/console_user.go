// Console account management: enterprise lifecycle for the admin_user accounts
// that gate the console itself — list / create (invite or password mode) /
// profile update / status / unlock / invitation rotation / session revocation /
// password reset / delete, plus the PUBLIC activation flow (GET/POST
// /api/activate).
//
// This module is INDEPENDENT of the payment database — it keeps working when
// app_pay is disabled. Business rules pinned here:
//   - an admin can never delete or disable their own account;
//   - an admin can never delete / disable / demote the LAST active admin (the
//     console would lock itself out);
//   - resetting a password forces must_change_password=true AND deletes every
//     session of that account (a stolen cookie must not survive the reset);
//   - invitations are single-use (SHA-256 digest at rest), expire after 72h and
//     are rotated (older unused links die);
//   - every mutation writes an admin_audit row with an account_* action in the
//     same database, so an audit failure surfaces instead of silently leaving
//     an untraceable change.
package service

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"

	"app-admin/internal/dto"
	"app-admin/internal/model"
	"app-admin/internal/repo"
)

// Account-management validation / rule errors (the router maps each onto its
// contract status code: 400 validation, 409 duplicate, 404 missing, 410
// expired/used activation link).
var (
	ErrConsoleInvalidUsername = errors.New("用户名长度需为 2-64 个字符")
	// ErrConsoleReservedUsername prevents an admin username from colliding with
	// the personal MCP key audit actor namespace "user:<uid>".
	ErrConsoleReservedUsername = errors.New("用户名不能使用 user:<数字> 形式（保留给个人 MCP API Key 的审计归属）")
	ErrConsoleInvalidEmail     = errors.New("邮箱格式不正确")
	ErrConsoleInvalidRole      = errors.New("角色必须为 admin、moderator、pay_operator、sandbox_operator、mcp_operator 或 viewer")
	ErrConsoleInvalidStatus    = errors.New("状态必须为 active 或 disabled")
	ErrConsoleInvalidMode      = errors.New("创建模式必须为 invite 或 password")
	ErrConsolePasswordRequired = errors.New("password 模式必须提供密码")
	ErrConsoleInviteInvalid    = errors.New("激活链接无效")
	ErrConsoleInviteExpired    = errors.New("激活链接已过期")
	ErrConsoleInviteUsed       = errors.New("激活链接已使用")
	ErrCannotDeleteSelf        = errors.New("不能删除自己的账户")
	ErrCannotDisableSelf       = errors.New("不能停用自己的账户")
	ErrCannotChangeOwnRole     = errors.New("不能修改自己的角色")
	ErrLastAdmin               = errors.New("不能移除最后一个管理员")
	ErrSingleSuperAdmin        = errors.New("超级管理员有且仅有一个，不能新建或提升其他超级管理员")
	ErrAccountDisabled         = errors.New("账户已停用，请先启用")
	ErrAccountInvited          = errors.New("账户尚未激活，请使用激活链接")
)

// Invitation policy: 32 random bytes -> 64 hex chars; SHA-256 hex digest stored
// in char(64); 72h validity.
const (
	inviteTokenBytes = 32
	inviteTTL        = 72 * time.Hour
)

// ConsoleUserService owns the account-management rules.
type ConsoleUserService struct {
	record          AuditRecorder
	productionAudit bool
}

// NewConsoleUserService wires the production admin_audit recorder.
func NewConsoleUserService() *ConsoleUserService {
	return &ConsoleUserService{record: repo.RecordAudit, productionAudit: true}
}

func (s *ConsoleUserService) WithAuditIP(ip string) *ConsoleUserService {
	copy := *s
	if s.productionAudit {
		copy.record = withAuditIP(ip)
	}
	return &copy
}

// NewConsoleUserServiceWithAudit is the test seam.
func NewConsoleUserServiceWithAudit(record AuditRecorder) *ConsoleUserService {
	return &ConsoleUserService{record: record}
}

// List returns every console account, username ASC, enriched with the
// outstanding-invitation state.
func (s *ConsoleUserService) List() (*dto.ConsoleUserList, error) {
	rows, err := repo.ListAdminUsers()
	if err != nil {
		return nil, err
	}
	pending, err := repo.ListPendingInvites()
	if err != nil {
		return nil, err
	}
	now := time.Now()
	invites := make(map[int64]model.AdminInvite, len(pending))
	for _, inv := range pending {
		if _, seen := invites[inv.AdminUserID]; seen {
			continue // newest first ordering already applied
		}
		invites[inv.AdminUserID] = inv
	}
	items := make([]dto.ConsoleUserItem, 0, len(rows))
	for i := range rows {
		items = append(items, consoleItem(&rows[i], invites, now))
	}
	return &dto.ConsoleUserList{Items: items}, nil
}

// Create inserts one console account. mode=invite (default) creates an invited
// account with a random unusable password plus a single-use activation link;
// mode=password creates an active account whose password must be changed on
// first login. actor is the authenticated admin performing the change — it is
// the audit ledger's admin_name, NOT the new account's username.
func (s *ConsoleUserService) Create(actor string, req dto.ConsoleUserCreateRequest) (*dto.ConsoleUserCreated, error) {
	username, err := validateConsoleUsername(req.Username)
	if err != nil {
		return nil, err
	}
	role := strings.TrimSpace(req.Role)
	if role == "" {
		role = repo.RoleViewer
	}
	if !repo.IsValidAdminRole(role) {
		return nil, ErrConsoleInvalidRole
	}
	if role == repo.RoleAdmin {
		return nil, ErrSingleSuperAdmin
	}
	mode := strings.TrimSpace(req.Mode)
	if mode == "" {
		mode = "invite"
	}
	if mode != "invite" && mode != "password" {
		return nil, ErrConsoleInvalidMode
	}
	displayName, err := validateDisplayName(req.DisplayName, username)
	if err != nil {
		return nil, err
	}
	email, err := validateConsoleEmail(req.Email)
	if err != nil {
		return nil, err
	}
	phone, err := validateField("手机号", req.Phone, 32)
	if err != nil {
		return nil, err
	}
	department, err := validateField("部门", req.Department, 64)
	if err != nil {
		return nil, err
	}
	title, err := validateField("职位", req.Title, 64)
	if err != nil {
		return nil, err
	}
	remark, err := validateField("备注", req.Remark, 255)
	if err != nil {
		return nil, err
	}

	// Pre-checks for readable 409s (the unique indexes remain the real guard).
	if existing, err := repo.GetUserByUsername(username); err != nil {
		return nil, err
	} else if existing != nil {
		return nil, repo.ErrUserExists
	}
	if email != nil {
		if existing, err := repo.GetUserByEmail(*email); err != nil {
			return nil, err
		} else if existing != nil {
			return nil, repo.ErrEmailExists
		}
	}

	status := model.AdminStatusActive
	password := req.Password
	if mode == "invite" {
		// Random bcrypt-only placeholder: nobody knows it, login is blocked by
		// status=invited until the activation link sets a real password.
		raw, err := randomToken()
		if err != nil {
			return nil, err
		}
		password = raw
		status = model.AdminStatusInvited
	} else {
		if strings.TrimSpace(password) == "" {
			return nil, ErrConsolePasswordRequired
		}
		if err := ValidatePasswordPolicy(username, password); err != nil {
			return nil, err
		}
	}

	u := &model.AdminUser{
		Username:           username,
		Role:               role,
		MustChangePassword: true,
		DisplayName:        displayName,
		Email:              email,
		Phone:              phone,
		Department:         department,
		Title:              title,
		Status:             status,
		CreatedBy:          actor,
		Remark:             remark,
	}
	created, err := repo.CreateAdminUserRecord(u)
	if err != nil {
		return nil, err
	}
	if err := setUserPasswordHash(created.ID, password, true); err != nil {
		_ = repo.DeleteAdminUser(created.ID)
		return nil, err
	}

	createdResult := &dto.ConsoleUserCreated{
		ID:       created.ID,
		Username: created.Username,
		Role:     created.Role,
		Status:   created.Status,
	}
	detail := fmt.Sprintf("username=%s role=%s mode=%s", created.Username, created.Role, mode)
	if mode == "invite" {
		token, expires, err := s.issueInvite(actor, created)
		if err != nil {
			_ = repo.DeleteAdminUser(created.ID)
			return nil, err
		}
		createdResult.ActivationPath = activationPath(token)
		createdResult.ExpiresAt = rfc3339Ptr(&expires)
		detail += " invitation=72h"
	}
	if err := s.audit(actor, "account_create", "admin_user",
		fmt.Sprintf("%d", created.ID), detail); err != nil {
		return nil, err
	}
	return createdResult, nil
}

// Update patches the profile fields of one account. Role changes are blocked
// for the caller's own row and cannot demote the last active admin.
func (s *ConsoleUserService) Update(actor string, actorID, id int64, req dto.ConsoleUserUpdateRequest) error {
	target, err := repo.GetUserByID(id)
	if err != nil {
		return err
	}
	if target == nil {
		return repo.ErrUserNotFound
	}
	updates := map[string]any{}
	changed := make([]string, 0, 7)

	if req.DisplayName != nil {
		value, err := validateDisplayName(*req.DisplayName, target.Username)
		if err != nil {
			return err
		}
		updates["display_name"] = value
		changed = append(changed, "displayName")
	}
	if req.Email != nil {
		email, err := validateConsoleEmail(*req.Email)
		if err != nil {
			return err
		}
		if email == nil {
			updates["email"] = nil
		} else {
			if existing, err := repo.GetUserByEmail(*email); err != nil {
				return err
			} else if existing != nil && existing.ID != id {
				return repo.ErrEmailExists
			}
			updates["email"] = *email
		}
		changed = append(changed, "email")
	}
	if req.Phone != nil {
		value, err := validateField("手机号", *req.Phone, 32)
		if err != nil {
			return err
		}
		updates["phone"] = value
		changed = append(changed, "phone")
	}
	if req.Department != nil {
		value, err := validateField("部门", *req.Department, 64)
		if err != nil {
			return err
		}
		updates["department"] = value
		changed = append(changed, "department")
	}
	if req.Title != nil {
		value, err := validateField("职位", *req.Title, 64)
		if err != nil {
			return err
		}
		updates["title"] = value
		changed = append(changed, "title")
	}
	if req.Remark != nil {
		value, err := validateField("备注", *req.Remark, 255)
		if err != nil {
			return err
		}
		updates["remark"] = value
		changed = append(changed, "remark")
	}
	if req.Role != nil {
		role := strings.TrimSpace(*req.Role)
		if !repo.IsValidAdminRole(role) {
			return ErrConsoleInvalidRole
		}
		if role == repo.RoleAdmin && target.Role != repo.RoleAdmin {
			return ErrSingleSuperAdmin
		}
		if id == actorID {
			return ErrCannotChangeOwnRole
		}
		if role != target.Role {
			if target.Role == repo.RoleAdmin && isActiveStatus(target.Status) {
				admins, err := repo.CountActiveAdmins()
				if err != nil {
					return err
				}
				if admins <= 1 {
					return ErrLastAdmin
				}
			}
			updates["role"] = role
			changed = append(changed, "role")
		}
	}
	if len(updates) == 0 {
		return nil
	}
	if err := repo.UpdateAdminUserFields(id, updates); err != nil {
		return err
	}
	return s.audit(actor, "account_update", "admin_user",
		fmt.Sprintf("%d", id), fmt.Sprintf("username=%s fields=%s", target.Username, strings.Join(changed, ",")))
}

// SetStatus enables / disables an account. Disabling drops every session of the
// target (a disabled account must not keep a live cookie); self-disable and
// removing the last active admin are refused. Invited accounts cannot be
// activated here — the activation link is the only path.
func (s *ConsoleUserService) SetStatus(actor string, actorID, id int64, status, reason string) error {
	status = strings.ToLower(strings.TrimSpace(status))
	if status != model.AdminStatusActive && status != model.AdminStatusDisabled {
		return ErrConsoleInvalidStatus
	}
	target, err := repo.GetUserByID(id)
	if err != nil {
		return err
	}
	if target == nil {
		return repo.ErrUserNotFound
	}
	current := normalizeStatus(target.Status)
	if current == status {
		return nil
	}
	if status == model.AdminStatusActive && current == model.AdminStatusInvited {
		return ErrAccountInvited
	}
	if status == model.AdminStatusDisabled {
		if id == actorID {
			return ErrCannotDisableSelf
		}
		if target.Role == repo.RoleAdmin && isActiveStatus(current) {
			admins, err := repo.CountActiveAdmins()
			if err != nil {
				return err
			}
			if admins <= 1 {
				return ErrLastAdmin
			}
		}
	}
	if err := repo.SetUserStatus(id, status); err != nil {
		return err
	}
	action := "account_enable"
	if status == model.AdminStatusDisabled {
		action = "account_disable"
		if err := repo.DeleteUserSessions(id); err != nil {
			return err
		}
	}
	detail := fmt.Sprintf("username=%s status=%s", target.Username, status)
	if trimmed := strings.TrimSpace(reason); trimmed != "" {
		detail += " reason=" + truncateRunes(trimmed, 200)
	}
	return s.audit(actor, action, "admin_user", fmt.Sprintf("%d", id), detail)
}

// Unlock clears failed_logins / locked_until after an account lockout.
func (s *ConsoleUserService) Unlock(actor string, id int64) error {
	target, err := repo.GetUserByID(id)
	if err != nil {
		return err
	}
	if target == nil {
		return repo.ErrUserNotFound
	}
	if err := repo.UnlockUser(id); err != nil {
		return err
	}
	return s.audit(actor, "account_unlock", "admin_user",
		fmt.Sprintf("%d", id), fmt.Sprintf("username=%s", target.Username))
}

// Invite rotates the account's activation link: older unused links are deleted,
// a fresh 72h token is returned once. Active accounts keep their status (the
// link lets them set a new password); disabled accounts are refused.
func (s *ConsoleUserService) Invite(actor string, id int64) (*dto.ConsoleUserCreated, error) {
	target, err := repo.GetUserByID(id)
	if err != nil {
		return nil, err
	}
	if target == nil {
		return nil, repo.ErrUserNotFound
	}
	if normalizeStatus(target.Status) == model.AdminStatusDisabled {
		return nil, ErrAccountDisabled
	}
	token, expires, err := s.issueInvite(actor, target)
	if err != nil {
		return nil, err
	}
	if normalizeStatus(target.Status) != model.AdminStatusActive {
		if err := repo.SetUserStatus(id, model.AdminStatusInvited); err != nil {
			return nil, err
		}
	}
	if err := s.audit(actor, "account_invite", "admin_user",
		fmt.Sprintf("%d", id), fmt.Sprintf("username=%s expires=%s", target.Username, expires.Format(time.RFC3339))); err != nil {
		return nil, err
	}
	return &dto.ConsoleUserCreated{
		ID:             target.ID,
		Username:       target.Username,
		Role:           target.Role,
		Status:         normalizeStatus(target.Status),
		ActivationPath: activationPath(token),
		ExpiresAt:      rfc3339Ptr(&expires),
	}, nil
}

// RevokeSessions drops every session of an account ("logout everywhere").
func (s *ConsoleUserService) RevokeSessions(actor string, id int64) error {
	target, err := repo.GetUserByID(id)
	if err != nil {
		return err
	}
	if target == nil {
		return repo.ErrUserNotFound
	}
	if err := repo.DeleteUserSessions(id); err != nil {
		return err
	}
	return s.audit(actor, "account_logout_all", "admin_user",
		fmt.Sprintf("%d", id), fmt.Sprintf("username=%s", target.Username))
}

// ResetPassword sets a new policy-compliant password, forces a change on next
// login, clears any lock and drops every session of that account. actor is the
// acting admin (audit ledger).
func (s *ConsoleUserService) ResetPassword(actor string, id int64, password string) error {
	target, err := repo.GetUserByID(id)
	if err != nil {
		return err
	}
	if target == nil {
		return repo.ErrUserNotFound
	}
	if err := ValidatePasswordPolicy(target.Username, password); err != nil {
		return err
	}
	if err := repo.ResetUserPassword(id, password); err != nil {
		return err
	}
	if err := repo.DeleteUserSessions(id); err != nil {
		return err
	}
	return s.audit(actor, "account_password_reset", "admin_user",
		fmt.Sprintf("%d", id), fmt.Sprintf("username=%s", target.Username))
}

// Delete removes one console account (and its sessions/invitations). actorID /
// actor are the authenticated caller: self-deletion and last-active-admin
// deletion are refused, and the audit ledger records the acting admin (not the
// deleted account).
func (s *ConsoleUserService) Delete(actorID int64, actor string, id int64) error {
	if actorID == id {
		return ErrCannotDeleteSelf
	}
	target, err := repo.GetUserByID(id)
	if err != nil {
		return err
	}
	if target == nil {
		return repo.ErrUserNotFound
	}
	if target.Role == repo.RoleAdmin && isActiveStatus(target.Status) {
		admins, err := repo.CountActiveAdmins()
		if err != nil {
			return err
		}
		if admins <= 1 {
			return ErrLastAdmin
		}
	}
	if err := repo.DeleteUserSessions(id); err != nil {
		return err
	}
	if err := repo.DeleteUnusedInvitesForUser(id); err != nil {
		return err
	}
	if err := repo.DeleteAdminUser(id); err != nil {
		return err
	}
	return s.audit(actor, "account_delete", "admin_user",
		fmt.Sprintf("%d", id), fmt.Sprintf("username=%s role=%s", target.Username, target.Role))
}

// ── public activation flow (NO session gate) ─────────────────────────────

// ActivationInfo resolves an activation token for the public landing page.
func (s *ConsoleUserService) ActivationInfo(token string) (*dto.ActivationInfo, error) {
	inv, user, err := s.lookupInvite(token)
	if err != nil {
		return nil, err
	}
	return &dto.ActivationInfo{
		Username:    user.Username,
		DisplayName: user.DisplayName,
		Email:       safeStr(user.Email),
		Role:        user.Role,
		ExpiresAt:   rfc3339Time(inv.ExpiresAt),
	}, nil
}

// Activate consumes an invitation: validates the password policy, activates the
// account (status=active, must_change_password=false, password_updated_at=now),
// clears failure/lock state, invalidates old sessions and consumes the token.
func (s *ConsoleUserService) Activate(token, password string) error {
	inv, user, err := s.lookupInvite(token)
	if err != nil {
		return err
	}
	if err := ValidatePasswordPolicy(user.Username, password); err != nil {
		return err
	}
	if err := repo.ActivateUserPassword(user.ID, password); err != nil {
		return err
	}
	if err := repo.MarkInviteUsed(inv.ID, time.Now()); err != nil {
		if errors.Is(err, repo.ErrInviteNotFound) {
			return ErrConsoleInviteUsed
		}
		return err
	}
	if err := repo.DeleteUserSessions(user.ID); err != nil {
		return err
	}
	return s.audit(user.Username, "account_activate", "admin_user",
		fmt.Sprintf("%d", user.ID), fmt.Sprintf("username=%s", user.Username))
}

// lookupInvite resolves token -> (invite, user), distinguishing invalid /
// expired / used links (400 vs 410 at the HTTP boundary).
func (s *ConsoleUserService) lookupInvite(token string) (*model.AdminInvite, *model.AdminUser, error) {
	token = strings.TrimSpace(token)
	if token == "" {
		return nil, nil, ErrConsoleInviteInvalid
	}
	inv, err := repo.GetInviteByTokenHash(hashInviteToken(token))
	if err != nil {
		return nil, nil, err
	}
	if inv == nil {
		return nil, nil, ErrConsoleInviteInvalid
	}
	if inv.UsedAt != nil {
		return nil, nil, ErrConsoleInviteUsed
	}
	if !inv.ExpiresAt.After(time.Now()) {
		return nil, nil, ErrConsoleInviteExpired
	}
	user, err := repo.GetUserByID(inv.AdminUserID)
	if err != nil {
		return nil, nil, err
	}
	if user == nil {
		return nil, nil, ErrConsoleInviteInvalid
	}
	return inv, user, nil
}

// issueInvite rotates the account's activation link and returns the raw token
// exactly once (only its SHA-256 digest is persisted).
func (s *ConsoleUserService) issueInvite(actor string, user *model.AdminUser) (string, time.Time, error) {
	if err := repo.DeleteUnusedInvitesForUser(user.ID); err != nil {
		return "", time.Time{}, err
	}
	token, err := randomToken()
	if err != nil {
		return "", time.Time{}, err
	}
	expires := time.Now().Add(inviteTTL)
	inv := &model.AdminInvite{
		AdminUserID: user.ID,
		TokenHash:   hashInviteToken(token),
		Email:       safeStr(user.Email),
		Role:        user.Role,
		ExpiresAt:   expires,
		CreatedBy:   actor,
	}
	if err := repo.CreateInvite(inv); err != nil {
		return "", time.Time{}, err
	}
	return token, expires, nil
}

func (s *ConsoleUserService) audit(adminName, action, targetType, targetID, detail string) error {
	if s.record == nil {
		return errors.New("console audit recorder is not configured")
	}
	if err := s.record(adminName, action, targetType, targetID, detail); err != nil {
		return fmt.Errorf("audit %s: %w", action, err)
	}
	return nil
}

// ── validation / mapping helpers ─────────────────────────────────────────

func consoleItem(u *model.AdminUser, invites map[int64]model.AdminInvite, now time.Time) dto.ConsoleUserItem {
	item := dto.ConsoleUserItem{
		ID:                 u.ID,
		Username:           u.Username,
		DisplayName:        u.DisplayName,
		Email:              safeStr(u.Email),
		Phone:              u.Phone,
		Department:         u.Department,
		Title:              u.Title,
		Role:               u.Role,
		Status:             normalizeStatus(u.Status),
		MustChangePassword: u.MustChangePassword,
		FailedLogins:       u.FailedLogins,
		LockedUntil:        rfc3339Ptr(u.LockedUntil),
		LastLoginAt:        rfc3339Ptr(u.LastLoginAt),
		LastLoginIP:        u.LastLoginIP,
		CreatedAt:          rfc3339Ptr(u.CreatedAt),
		CreatedBy:          u.CreatedBy,
		Remark:             u.Remark,
	}
	if inv, ok := invites[u.ID]; ok && inv.ExpiresAt.After(now) {
		pending := true
		item.InvitePending = &pending
		item.InviteExpiresAt = rfc3339Ptr(&inv.ExpiresAt)
	}
	return item
}

func normalizeStatus(status string) string {
	switch status {
	case model.AdminStatusActive, model.AdminStatusDisabled, model.AdminStatusInvited:
		return status
	default:
		return model.AdminStatusActive
	}
}

func isActiveStatus(status string) bool {
	return normalizeStatus(status) == model.AdminStatusActive
}

// validateConsoleUsername enforces the contract's trimmed 2..64 character
// window.
func validateConsoleUsername(username string) (string, error) {
	trimmed := strings.TrimSpace(username)
	if n := utf8.RuneCountInString(trimmed); n < 2 || n > 64 {
		return "", ErrConsoleInvalidUsername
	}
	if strings.HasPrefix(trimmed, "user:") {
		suffix := trimmed[len("user:"):]
		if suffix != "" {
			allDigits := true
			for _, r := range suffix {
				if r < '0' || r > '9' {
					allDigits = false
					break
				}
			}
			if allDigits {
				return "", ErrConsoleReservedUsername
			}
		}
	}
	return trimmed, nil
}

// validateDisplayName trims and caps displayName; empty falls back to username.
func validateDisplayName(raw, username string) (string, error) {
	value := strings.TrimSpace(raw)
	if value == "" {
		value = username
	}
	if utf8.RuneCountInString(value) > 64 {
		return "", &ValidationError{Msg: "显示名称不能超过 64 个字符"}
	}
	return value, nil
}

// validateConsoleEmail implements an RFC-ish check (single @, non-empty local
// part, dotted domain, <=254 bytes) — enough for an internal console and cheap
// to reason about. Empty means "no email" and yields nil.
func validateConsoleEmail(raw string) (*string, error) {
	email := strings.TrimSpace(raw)
	if email == "" {
		return nil, nil
	}
	if len(email) > 254 || strings.ContainsAny(email, " \t\r\n") {
		return nil, ErrConsoleInvalidEmail
	}
	at := strings.LastIndex(email, "@")
	if at <= 0 || at == len(email)-1 || strings.Contains(email[:at], "@") {
		return nil, ErrConsoleInvalidEmail
	}
	local, domain := email[:at], email[at+1:]
	if strings.HasPrefix(local, ".") || strings.HasSuffix(local, ".") ||
		strings.HasPrefix(domain, ".") || strings.HasSuffix(domain, ".") ||
		!strings.Contains(domain, ".") {
		return nil, ErrConsoleInvalidEmail
	}
	for _, r := range email {
		if r <= ' ' || r == 0x7f {
			return nil, ErrConsoleInvalidEmail
		}
	}
	return &email, nil
}

// validateField trims a free-text profile field and caps it in runes.
func validateField(label, raw string, maxRunes int) (string, error) {
	value := strings.TrimSpace(raw)
	if utf8.RuneCountInString(value) > maxRunes {
		return "", &ValidationError{Msg: fmt.Sprintf("%s不能超过 %d 个字符", label, maxRunes)}
	}
	return value, nil
}

// setUserPasswordHash is a thin repo seam used at create time so the random
// invite placeholder and the explicit password share one hashing path.
func setUserPasswordHash(id int64, password string, mustChange bool) error {
	return repo.SetUserPassword(id, password, !mustChange)
}

// activationPath is the frontend route embedded in the one-time invite link.
func activationPath(token string) string { return "/activate?token=" + token }

// randomToken returns 32 random bytes hex-encoded (64 chars).
func randomToken() (string, error) {
	b := make([]byte, inviteTokenBytes)
	if _, err := rand.Read(b); err != nil {
		return "", fmt.Errorf("generate token: %w", err)
	}
	return hex.EncodeToString(b), nil
}

// hashInviteToken is the at-rest representation of an activation token.
func hashInviteToken(token string) string {
	sum := sha256.Sum256([]byte(token))
	return hex.EncodeToString(sum[:])
}
