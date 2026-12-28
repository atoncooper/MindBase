// MCP API key service: lifecycle rules for the outbound MCP credentials issued
// by the console (create / list / update / disable / enable / revoke / rotate)
// plus the digest-based verification used by app-content-mcp.
//
// Security invariants:
//   - the raw key (mcm_ + 32 random bytes, base64url) is generated with
//     crypto/rand and returned exactly once on create / rotate; only its
//     SHA-256 hex digest and a 12-character display prefix are persisted;
//   - the raw key and its digest are never written to the audit ledger or logs;
//   - revoked keys are immutable and revocation is irreversible;
//   - a rotated old key stays active until its grace expiry so callers can
//     switch over; the new key inherits the old key metadata and original
//     expiry when that expiry is still beyond the grace window.
package service

import (
	"bytes"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"app-admin/internal/dto"
	"app-admin/internal/model"
	"app-admin/internal/repo"
)

// Audit actions for MCP key management. The ledger target_type is always
// "mcp_key" and the target id is the public key id (for rotate: the NEW key).
const (
	AuditMcpKeyCreate  = "mcp_key_create"
	AuditMcpKeyUpdate  = "mcp_key_update"
	AuditMcpKeyDisable = "mcp_key_disable"
	AuditMcpKeyEnable  = "mcp_key_enable"
	AuditMcpKeyRevoke  = "mcp_key_revoke"
	AuditMcpKeyRotate  = "mcp_key_rotate"
)

const mcpKeyTargetType = "mcp_key"

// Key format constants. The raw key is "mcm_" + base64url(32 random bytes);
// the key id is "mcpk_" + 16 hex characters; the display prefix is the first
// 12 characters of the raw key.
const (
	mcpKeyIDPrefix           = "mcpk_"
	mcpKeyRawPrefix          = "mcm_"
	mcpKeyIDBytes            = 8 // 8 random bytes -> 16 lowercase hex characters
	mcpKeySecretBytes        = 32
	mcpKeyPrefixLen          = 12
	mcpKeyDefaultGraceSecond = 300
	mcpKeyMaxGraceSecond     = 86400
	mcpKeyMaxAllowedTools    = 64
	mcpKeyLastUsedThrottle   = 60 * time.Second
)

// Personal key conventions: a self-service key is always an external caller
// named "personal", bound to and owned by the user uid and created by
// "user:<uid>".
const mcpPersonalCallerName = "personal"

// MCP key verification reasons (the only values the verify endpoint emits with
// valid=false).
const (
	McpKeyReasonNotFound = "not_found"
	McpKeyReasonDisabled = "disabled"
	McpKeyReasonRevoked  = "revoked"
	McpKeyReasonExpired  = "expired"
)

// Lifecycle errors mapped onto 404 / 409 by the router.
var (
	ErrMcpKeyNotFound         = errors.New("MCP API key not found")
	ErrMcpKeyRevokedImmutable = errors.New("revoked MCP API key cannot be modified")
	ErrMcpKeyAlreadyRevoked   = errors.New("MCP API key is already revoked")
	ErrMcpKeyNotActive        = errors.New("only active MCP API keys can be rotated")
	ErrMcpKeyConcurrentChange = errors.New("MCP API key changed concurrently")
	ErrMcpKeyLimitReached     = errors.New("personal MCP API key limit reached")
)

// mcpPersonalMaxLiveKeys bounds how many active/disabled personal keys one
// user may hold. Revoked rows stay for audit but are not returned to the user
// list, so the per-user list response stays bounded.
const mcpPersonalMaxLiveKeys = 50

var (
	mcpCallerNamePattern = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{0,63}$`)
	mcpToolNamePattern   = regexp.MustCompile(`^[a-z][a-z0-9_]{0,63}$`)
	mcpDigestPattern     = regexp.MustCompile(`^[0-9a-f]{64}$`)
)

// McpKeyService owns the MCP API key lifecycle and verification rules.
type McpKeyService struct {
	record          AuditRecorder
	productionAudit bool
}

// NewMcpKeyService wires the production admin_audit recorder.
func NewMcpKeyService() *McpKeyService {
	return &McpKeyService{record: repo.RecordAudit, productionAudit: true}
}

func (s *McpKeyService) WithAuditIP(ip string) *McpKeyService {
	copy := *s
	if s.productionAudit {
		copy.record = withAuditIP(ip)
	}
	return &copy
}

// NewMcpKeyServiceWithAudit is the test seam: unit tests can inject a
// recording audit function instead of the ledger writer.
func NewMcpKeyServiceWithAudit(record AuditRecorder) *McpKeyService {
	return &McpKeyService{record: record}
}

// ListMcpKeysParams carries the GET /api/mcp-keys filters.
type ListMcpKeysParams struct {
	CallerType string
	Status     string
	Tool       string
	Q          string
}

// List returns every matching key, newest first. tool is an exact membership
// test against allowedTools; q is a case-insensitive substring match over
// name, callerName, keyId and keyPrefix.
func (s *McpKeyService) List(params ListMcpKeysParams) (*dto.McpKeyList, error) {
	callerType := strings.ToLower(strings.TrimSpace(params.CallerType))
	if callerType != "" && callerType != model.McpCallerService && callerType != model.McpCallerExternal && callerType != model.McpCallerThirdParty {
		return nil, &ValidationError{Msg: "callerType must be service, external or third_party"}
	}
	status := strings.ToLower(strings.TrimSpace(params.Status))
	if status != "" && status != model.McpKeyStatusActive &&
		status != model.McpKeyStatusDisabled && status != model.McpKeyStatusRevoked {
		return nil, &ValidationError{Msg: "status must be active, disabled or revoked"}
	}
	tool := strings.TrimSpace(params.Tool)
	if tool != "" && !mcpToolNamePattern.MatchString(tool) {
		return nil, &ValidationError{Msg: "tool must match [a-z][a-z0-9_]{0,63}"}
	}
	rows, err := repo.ListMcpKeys(callerType, status, params.Q)
	if err != nil {
		return nil, err
	}
	items := make([]dto.McpKeyView, 0, len(rows))
	for i := range rows {
		if tool != "" && !containsString(decodeMcpTools(rows[i].AllowedTools), tool) {
			continue
		}
		items = append(items, *mcpKeyView(&rows[i]))
	}
	return &dto.McpKeyList{Items: items}, nil
}

// Create validates the request, generates a fresh raw key and persists only
// its digest and display prefix. The raw secret is returned exactly once.
func (s *McpKeyService) Create(actor string, req dto.McpKeyCreateRequest) (*dto.McpKeyCreateResult, error) {
	now := time.Now()
	name, err := validateMcpKeyName(req.Name)
	if err != nil {
		return nil, err
	}
	callerName, err := validateMcpServiceCaller(req.CallerType, req.CallerName, req.BoundUID)
	if err != nil {
		return nil, err
	}
	tools, err := validateMcpAllowedTools(req.AllowedTools)
	if err != nil {
		return nil, err
	}
	expiresAt, err := parseMcpCreateExpiry(req.ExpiresAt, now)
	if err != nil {
		return nil, err
	}
	encodedTools, err := json.Marshal(tools)
	if err != nil {
		return nil, err
	}
	keyID, secret, prefix, hash, err := generateMcpKey()
	if err != nil {
		return nil, err
	}
	key := &model.McpAPIKey{
		KeyID:        keyID,
		Name:         name,
		CallerType:   model.McpCallerService,
		CallerName:   callerName,
		KeyPrefix:    prefix,
		KeyHash:      hash,
		AllowedTools: string(encodedTools),

		Status:    model.McpKeyStatusActive,
		ExpiresAt: expiresAt,
		CreatedBy: actor,
		CreatedAt: &now,
		UpdatedAt: &now,
	}
	if err := repo.CreateMcpKey(key); err != nil {
		return nil, err
	}
	detail := fmt.Sprintf("name=%s callerType=%s callerName=%s boundUid=%s keyPrefix=%s allowedTools=%s",
		auditValue(name), model.McpCallerService, auditValue(callerName), "none", prefix, strings.Join(tools, ","))
	if err := s.audit(actor, AuditMcpKeyCreate, keyID, detail); err != nil {
		// Best-effort cleanup: never leave an active key without a ledger row.
		_ = repo.DeleteMcpKey(keyID)
		return nil, err
	}
	return &dto.McpKeyCreateResult{Key: *mcpKeyView(key), Secret: secret}, nil
}

// Update patches name / allowedTools / expiresAt of an active or disabled key.
// Revoked keys are immutable. An empty expiresAt clears the expiry, while an
// omitted one keeps the current value.
func (s *McpKeyService) Update(actor, keyID string, req dto.McpKeyUpdateRequest) (*dto.McpKeyView, error) {
	key, err := s.loadKey(keyID)
	if err != nil {
		return nil, err
	}
	if key.Status == model.McpKeyStatusRevoked {
		return nil, ErrMcpKeyRevokedImmutable
	}
	now := time.Now()
	updates := map[string]any{}
	changed := make([]string, 0, 3)
	detail := ""

	if req.Name != nil {
		name, err := validateMcpKeyName(*req.Name)
		if err != nil {
			return nil, err
		}
		if name != key.Name {
			updates["name"] = name
			changed = append(changed, "name")
			detail += " name=" + auditValue(name)
		}
	}
	if req.AllowedTools != nil {
		tools, err := validateMcpAllowedTools(*req.AllowedTools)
		if err != nil {
			return nil, err
		}
		encoded, err := json.Marshal(tools)
		if err != nil {
			return nil, err
		}
		if string(encoded) != key.AllowedTools {
			updates["allowed_tools"] = string(encoded)
			changed = append(changed, "allowedTools")
			detail += " allowedTools=" + strings.Join(tools, ",")
		}
	}
	if len(req.ExpiresAt) > 0 {
		expiry, clear, expiryText, err := parseMcpUpdateExpiry(req.ExpiresAt, now)
		if err != nil {
			return nil, err
		}
		if clear {
			if key.ExpiresAt != nil {
				updates["expires_at"] = nil
				changed = append(changed, "expiresAt")
				detail += " expiresAt=null"
			}
		} else if key.ExpiresAt == nil || !key.ExpiresAt.Equal(expiry) {
			updates["expires_at"] = expiry
			changed = append(changed, "expiresAt")
			detail += " expiresAt=" + expiryText
		}
	}
	if len(changed) == 0 {
		return mcpKeyView(key), nil
	}
	updates["updated_at"] = now
	rows, err := repo.UpdateMcpKeyFields(key.KeyID, updates)
	if err != nil {
		return nil, err
	}
	if rows == 0 {
		return nil, s.updateMiss(key.KeyID)
	}
	updated, err := s.reloadKey(key.KeyID)
	if err != nil {
		return nil, err
	}
	if err := s.audit(actor, AuditMcpKeyUpdate, updated.KeyID, mcpOwnerLabel(updated)+"fields="+strings.Join(changed, ",")+detail); err != nil {
		return nil, err
	}
	return mcpKeyView(updated), nil
}

// Disable moves an active key to disabled. Repeating it on an already disabled
// key is idempotent; revoked keys are rejected.
func (s *McpKeyService) Disable(actor, keyID string) (*dto.McpKeyView, error) {
	key, err := s.loadKey(keyID)
	if err != nil {
		return nil, err
	}
	switch key.Status {
	case model.McpKeyStatusRevoked:
		return nil, ErrMcpKeyRevokedImmutable
	case model.McpKeyStatusDisabled:
		return mcpKeyView(key), nil
	}
	now := time.Now()
	rows, err := repo.TransitionMcpKey(key.KeyID, []string{model.McpKeyStatusActive}, map[string]any{
		"status":     model.McpKeyStatusDisabled,
		"updated_at": now,
	})
	if err != nil {
		return nil, err
	}
	if rows == 0 {
		return nil, s.transitionMiss(key.KeyID)
	}
	updated, err := s.reloadKey(key.KeyID)
	if err != nil {
		return nil, err
	}
	if err := s.audit(actor, AuditMcpKeyDisable, updated.KeyID, mcpKeyLifecycleDetail(updated)); err != nil {
		return nil, err
	}
	return mcpKeyView(updated), nil
}

// Enable moves a disabled key back to active. An expired key may be enabled
// (status changes) but remains invalid at verification. Revoked keys are
// rejected; enabling an already active key is idempotent.
func (s *McpKeyService) Enable(actor, keyID string) (*dto.McpKeyView, error) {
	key, err := s.loadKey(keyID)
	if err != nil {
		return nil, err
	}
	switch key.Status {
	case model.McpKeyStatusRevoked:
		return nil, ErrMcpKeyRevokedImmutable
	case model.McpKeyStatusActive:
		return mcpKeyView(key), nil
	}
	now := time.Now()
	rows, err := repo.TransitionMcpKey(key.KeyID, []string{model.McpKeyStatusDisabled}, map[string]any{
		"status":     model.McpKeyStatusActive,
		"updated_at": now,
	})
	if err != nil {
		return nil, err
	}
	if rows == 0 {
		return nil, s.transitionMiss(key.KeyID)
	}
	updated, err := s.reloadKey(key.KeyID)
	if err != nil {
		return nil, err
	}
	if err := s.audit(actor, AuditMcpKeyEnable, updated.KeyID, mcpKeyLifecycleDetail(updated)); err != nil {
		return nil, err
	}
	return mcpKeyView(updated), nil
}

// Revoke permanently disables a key. Any non-revoked key can be revoked; a
// repeated revoke is rejected as a conflict.
func (s *McpKeyService) Revoke(actor, keyID, reason string) (*dto.McpKeyView, error) {
	key, err := s.loadKey(keyID)
	if err != nil {
		return nil, err
	}
	if key.Status == model.McpKeyStatusRevoked {
		return nil, ErrMcpKeyAlreadyRevoked
	}
	reason = truncateRunes(strings.TrimSpace(reason), 255)
	now := time.Now()
	rows, err := repo.TransitionMcpKey(key.KeyID,
		[]string{model.McpKeyStatusActive, model.McpKeyStatusDisabled}, map[string]any{
			"status":        model.McpKeyStatusRevoked,
			"revoked_at":    now,
			"revoke_reason": reason,
			"updated_at":    now,
		})
	if err != nil {
		return nil, err
	}
	if rows == 0 {
		return nil, s.revokeMiss(key.KeyID)
	}
	updated, err := s.reloadKey(key.KeyID)
	if err != nil {
		return nil, err
	}
	// The stored reason may be up to 255 runes; the ledger detail keeps the
	// first 60 runes so name, reason and keyPrefix all fit in varchar(500).
	auditDetail := mcpOwnerLabel(updated) + fmt.Sprintf("name=%s reason=%s keyPrefix=%s",
		auditValue(updated.Name), auditValue(truncateRunes(reason, 60)), updated.KeyPrefix)
	if err := s.audit(actor, AuditMcpKeyRevoke, updated.KeyID, auditDetail); err != nil {
		return nil, err
	}
	return mcpKeyView(updated), nil
}

// Rotate issues a replacement key for an active key. The old key stays active
// until now+grace (or its earlier existing expiry), so callers have a bounded
// overlap to switch secrets. The new key copies name / callerType / callerName
// / allowedTools / boundUid / createdBy and records rotatedFrom = old key id;
// its expiry is the old expiry when that lies beyond the grace window,
// otherwise nil.
func (s *McpKeyService) Rotate(actor, keyID string, req dto.McpKeyRotateRequest) (*dto.McpKeyRotateResult, error) {
	return s.rotate(actor, keyID, req, 0)
}

func (s *McpKeyService) rotate(actor, keyID string, req dto.McpKeyRotateRequest, owner int64) (*dto.McpKeyRotateResult, error) {
	old, err := s.loadKey(keyID)
	if err != nil {
		return nil, err
	}
	if old.Status == model.McpKeyStatusRevoked {
		return nil, ErrMcpKeyRevokedImmutable
	}
	if old.Status != model.McpKeyStatusActive {
		return nil, ErrMcpKeyNotActive
	}
	if !validMcpIdentity(old) || (old.OwnerUID != nil && *old.OwnerUID != owner) || (old.OwnerUID == nil && owner != 0) {
		return nil, &ValidationError{Msg: "only the issuer can rotate this key"}
	}
	grace := mcpKeyDefaultGraceSecond
	if req.GraceSeconds != nil {
		grace = *req.GraceSeconds
	}
	if grace < 0 {
		grace = 0
	} else if grace > mcpKeyMaxGraceSecond {
		grace = mcpKeyMaxGraceSecond
	}
	now := time.Now()
	graceUntil := now.Add(time.Duration(grace) * time.Second)
	oldExpiresAt := graceUntil
	if old.ExpiresAt != nil && old.ExpiresAt.Before(graceUntil) {
		oldExpiresAt = *old.ExpiresAt
	}
	var newExpiresAt *time.Time
	if old.ExpiresAt != nil && old.ExpiresAt.After(graceUntil) {
		expiry := *old.ExpiresAt
		newExpiresAt = &expiry
	}
	newKeyID, secret, prefix, hash, err := generateMcpKey()
	if err != nil {
		return nil, err
	}
	rotatedFrom := old.KeyID
	newKey := &model.McpAPIKey{
		KeyID:        newKeyID,
		Name:         old.Name,
		CallerType:   old.CallerType,
		CallerName:   old.CallerName,
		KeyPrefix:    prefix,
		KeyHash:      hash,
		AllowedTools: old.AllowedTools,
		BoundUID:     old.BoundUID,
		OwnerUID:     old.OwnerUID,
		Status:       model.McpKeyStatusActive,
		ExpiresAt:    newExpiresAt,
		RotatedFrom:  &rotatedFrom,
		CreatedBy:    old.CreatedBy,
		CreatedAt:    &now,
		UpdatedAt:    &now,
	}
	if err := repo.RotateMcpKey(old.KeyID, newKey, oldExpiresAt, now); err != nil {
		if errors.Is(err, repo.ErrMcpKeyTransitionConflict) {
			return nil, s.rotateMiss(old.KeyID)
		}
		return nil, err
	}
	updatedOld, err := s.reloadKey(old.KeyID)
	if err != nil {
		return nil, err
	}
	auditDetail := mcpOwnerLabel(newKey) + fmt.Sprintf("old=%s new=%s graceSeconds=%d name=%s keyPrefix=%s",
		old.KeyID, newKeyID, grace, auditValue(old.Name), prefix)
	if err := s.audit(actor, AuditMcpKeyRotate, newKeyID, auditDetail); err != nil {
		return nil, err
	}
	return &dto.McpKeyRotateResult{
		Key:    *mcpKeyView(newKey),
		Secret: secret,
		OldKey: *mcpKeyView(updatedOld),
	}, nil
}

// ── personal (self-service) keys ─────────────────────────────────────────
//
// A personal key is an external key owned by exactly one user: owner_uid=uid,
// bound_uid=uid, caller_name="personal", created_by="user:<uid>". Every
// operation is scoped by owner_uid — an unknown key, an admin-issued key
// (owner_uid NULL) and another user's key are indistinguishable (all
// ErrMcpKeyNotFound) so this surface never leaks key existence.

// ListPersonal returns the live (active/disabled) keys owned by uid, newest
// first (created_at DESC, id DESC). Revoked rows remain for the audit trail but
// are hidden from the user list; admin-issued keys (owner_uid NULL) are never
// included.
func (s *McpKeyService) ListPersonal(uid int64) (*dto.McpKeyList, error) {
	if err := validateMcpPersonalUID(uid); err != nil {
		return nil, err
	}
	rows, err := repo.ListMcpKeysByOwner(uid)
	if err != nil {
		return nil, err
	}
	items := make([]dto.McpKeyView, 0, len(rows))
	for i := range rows {
		// Revoked personal keys stay in the DB for the audit trail but are
		// hidden from the user-facing list (admin console still lists them).
		if rows[i].Status == model.McpKeyStatusRevoked {
			continue
		}
		items = append(items, *mcpKeyView(&rows[i]))
	}
	return &dto.McpKeyList{Items: items}, nil
}

// CreatePersonal issues a new self-service key for uid. callerType, callerName,
// boundUid and ownerUid are forced by the server; only name / allowedTools /
// expiresAt are read from the request. The raw secret is returned exactly once
// and only its digest / prefix are stored.
func (s *McpKeyService) CreatePersonal(uid int64, req dto.McpPersonalKeyCreateRequest) (*dto.McpKeyCreateResult, error) {
	if err := validateMcpPersonalUID(uid); err != nil {
		return nil, err
	}
	live, err := repo.CountLiveMcpKeysByOwner(uid)
	if err != nil {
		return nil, err
	}
	if live >= mcpPersonalMaxLiveKeys {
		return nil, ErrMcpKeyLimitReached
	}
	now := time.Now()
	name, err := validateMcpKeyName(req.Name)
	if err != nil {
		return nil, err
	}
	tools, err := validateMcpAllowedTools(req.AllowedTools)
	if err != nil {
		return nil, err
	}
	expiresAt, err := parseMcpCreateExpiry(req.ExpiresAt, now)
	if err != nil {
		return nil, err
	}
	encodedTools, err := json.Marshal(tools)
	if err != nil {
		return nil, err
	}
	keyID, secret, prefix, hash, err := generateMcpKey()
	if err != nil {
		return nil, err
	}
	boundUID := uid
	ownerUID := uid
	actor := mcpPersonalActor(uid)
	key := &model.McpAPIKey{
		KeyID:        keyID,
		Name:         name,
		CallerType:   model.McpCallerExternal,
		CallerName:   mcpPersonalCallerName,
		KeyPrefix:    prefix,
		KeyHash:      hash,
		AllowedTools: string(encodedTools),
		BoundUID:     &boundUID,
		OwnerUID:     &ownerUID,
		Status:       model.McpKeyStatusActive,
		ExpiresAt:    expiresAt,
		CreatedBy:    actor,
		CreatedAt:    &now,
		UpdatedAt:    &now,
	}
	if err := repo.CreateMcpKey(key); err != nil {
		return nil, err
	}
	detail := fmt.Sprintf("ownerUid=%d user=%d name=%s callerType=%s callerName=%s boundUid=%s keyPrefix=%s allowedTools=%s",
		uid, uid, auditValue(name), model.McpCallerExternal, mcpPersonalCallerName, formatBoundUID(&ownerUID), prefix, strings.Join(tools, ","))
	if err := s.audit(actor, AuditMcpKeyCreate, keyID, detail); err != nil {
		// Best-effort cleanup: never leave an active key without a ledger row.
		_ = repo.DeleteMcpKey(keyID)
		return nil, err
	}
	return &dto.McpKeyCreateResult{Key: *mcpKeyView(key), Secret: secret}, nil
}

// UpdatePersonal patches a key owned by uid. Validation, status rules and
// conflict semantics are identical to the console Update path.
func (s *McpKeyService) UpdatePersonal(uid int64, keyID string, req dto.McpKeyUpdateRequest) (*dto.McpKeyView, error) {
	if _, err := s.ownedKey(uid, keyID); err != nil {
		return nil, err
	}
	return s.Update(mcpPersonalActor(uid), strings.TrimSpace(keyID), req)
}

// RotatePersonal rotates an active key owned by uid. The replacement keeps
// owner_uid and bound_uid and inherits the old key's metadata and expiry rules.
func (s *McpKeyService) RotatePersonal(uid int64, keyID string, req dto.McpKeyRotateRequest) (*dto.McpKeyRotateResult, error) {
	if _, err := s.ownedKey(uid, keyID); err != nil {
		return nil, err
	}
	return s.rotate(mcpPersonalActor(uid), strings.TrimSpace(keyID), req, uid)
}

// RevokePersonal permanently revokes a key owned by uid.
func (s *McpKeyService) RevokePersonal(uid int64, keyID, reason string) (*dto.McpKeyView, error) {
	if _, err := s.ownedKey(uid, keyID); err != nil {
		return nil, err
	}
	return s.Revoke(mcpPersonalActor(uid), strings.TrimSpace(keyID), reason)
}

// Verify resolves a SHA-256 hex digest to a live key. It returns either the
// valid payload or a rejection reason; a malformed digest is a validation
// error (400 at the HTTP boundary). A valid verification refreshes last_used_at
// at most once per 60 seconds; the reported lastUsedAt always reflects the
// effective timestamp (now when refreshed, otherwise the stored one).
func (s *McpKeyService) Verify(digest string) (*dto.McpKeyVerifyValid, string, error) {
	if !mcpDigestPattern.MatchString(digest) {
		return nil, "", &ValidationError{Msg: "digest must be 64 lowercase hexadecimal characters"}
	}
	key, err := repo.GetMcpKeyByHash(digest)
	if err != nil {
		return nil, "", err
	}
	if key == nil {
		return nil, McpKeyReasonNotFound, nil
	}
	switch key.Status {
	case model.McpKeyStatusRevoked:
		return nil, McpKeyReasonRevoked, nil
	case model.McpKeyStatusActive:
		// Active keys continue to the expiry check below.
	default:
		return nil, McpKeyReasonDisabled, nil
	}
	now := time.Now()
	if key.ExpiresAt != nil && !key.ExpiresAt.After(now) {
		return nil, McpKeyReasonExpired, nil
	}
	if !validMcpIdentity(key) {
		return nil, McpKeyReasonDisabled, nil
	}
	touched, err := repo.TouchMcpKeyLastUsed(key.KeyID, now, mcpKeyLastUsedThrottle)
	if err != nil {
		return nil, "", err
	}
	lastUsed := now
	if !touched && key.LastUsedAt != nil {
		lastUsed = *key.LastUsedAt
	}
	lastUsedText := rfc3339Time(lastUsed)
	var boundUID *string
	if key.BoundUID != nil {
		value := strconv.FormatInt(*key.BoundUID, 10)
		boundUID = &value
	}
	return &dto.McpKeyVerifyValid{
		Valid:        true,
		KeyID:        key.KeyID,
		CallerType:   key.CallerType,
		CallerName:   key.CallerName,
		AllowedTools: decodeMcpTools(key.AllowedTools),
		BoundUID:     boundUID,
		ExpiresAt:    rfc3339Ptr(key.ExpiresAt),
		LastUsedAt:   &lastUsedText,
	}, "", nil
}

// ── internals ────────────────────────────────────────────────────────────

// ownedKey resolves keyID only when owner_uid == uid. Unknown, admin-issued
// (owner_uid NULL) and other users' keys all map to ErrMcpKeyNotFound.
func (s *McpKeyService) ownedKey(uid int64, keyID string) (*model.McpAPIKey, error) {
	if err := validateMcpPersonalUID(uid); err != nil {
		return nil, err
	}
	key, err := repo.GetMcpKeyByKeyID(strings.TrimSpace(keyID))
	if err != nil {
		return nil, err
	}
	if key == nil || key.OwnerUID == nil || *key.OwnerUID != uid {
		return nil, ErrMcpKeyNotFound
	}
	return key, nil
}

func validateMcpPersonalUID(uid int64) error {
	if uid <= 0 {
		return &ValidationError{Msg: "uid must be a positive integer"}
	}
	return nil
}

// mcpPersonalActor is the created_by / audit admin_name for a self-service key.
func mcpPersonalActor(uid int64) string {
	return "user:" + strconv.FormatInt(uid, 10)
}

// mcpOwnerLabel prefixes owner-scoped audit details with the owning uid
// ("ownerUid=<uid> user=<uid> "); it is empty for admin-issued keys so their
// existing detail text is unchanged. The label goes first so the 500-byte
// detail cap can never truncate it away behind a long name or tool list.
func mcpOwnerLabel(key *model.McpAPIKey) string {
	if key == nil || key.OwnerUID == nil {
		return ""
	}
	uid := strconv.FormatInt(*key.OwnerUID, 10)
	return "ownerUid=" + uid + " user=" + uid + " "
}

func (s *McpKeyService) loadKey(keyID string) (*model.McpAPIKey, error) {
	key, err := repo.GetMcpKeyByKeyID(strings.TrimSpace(keyID))
	if err != nil {
		return nil, err
	}
	if key == nil {
		return nil, ErrMcpKeyNotFound
	}
	return key, nil
}

func (s *McpKeyService) reloadKey(keyID string) (*model.McpAPIKey, error) {
	key, err := repo.GetMcpKeyByKeyID(keyID)
	if err != nil {
		return nil, err
	}
	if key == nil {
		return nil, ErrMcpKeyNotFound
	}
	return key, nil
}

// transitionMiss classifies a guarded update that matched no row.
func (s *McpKeyService) transitionMiss(keyID string) error {
	current, err := repo.GetMcpKeyByKeyID(keyID)
	if err != nil {
		return err
	}
	if current == nil {
		return ErrMcpKeyNotFound
	}
	if current.Status == model.McpKeyStatusRevoked {
		return ErrMcpKeyRevokedImmutable
	}
	return ErrMcpKeyConcurrentChange
}

// revokeMiss classifies a guarded revoke that matched no row.
func (s *McpKeyService) revokeMiss(keyID string) error {
	current, err := repo.GetMcpKeyByKeyID(keyID)
	if err != nil {
		return err
	}
	if current == nil {
		return ErrMcpKeyNotFound
	}
	if current.Status == model.McpKeyStatusRevoked {
		return ErrMcpKeyAlreadyRevoked
	}
	return ErrMcpKeyConcurrentChange
}

// updateMiss classifies a guarded PATCH that matched no row.
func (s *McpKeyService) updateMiss(keyID string) error {
	current, err := repo.GetMcpKeyByKeyID(keyID)
	if err != nil {
		return err
	}
	if current == nil {
		return ErrMcpKeyNotFound
	}
	if current.Status == model.McpKeyStatusRevoked {
		return ErrMcpKeyRevokedImmutable
	}
	return ErrMcpKeyConcurrentChange
}

// rotateMiss classifies a guarded rotate that matched no row.
func (s *McpKeyService) rotateMiss(keyID string) error {
	current, err := repo.GetMcpKeyByKeyID(keyID)
	if err != nil {
		return err
	}
	if current == nil {
		return ErrMcpKeyNotFound
	}
	if current.Status == model.McpKeyStatusRevoked {
		return ErrMcpKeyRevokedImmutable
	}
	if current.Status != model.McpKeyStatusActive {
		return ErrMcpKeyNotActive
	}
	return ErrMcpKeyConcurrentChange
}

func (s *McpKeyService) audit(adminName, action, targetID, detail string) error {
	if s.record == nil {
		return errors.New("mcp key audit recorder is not configured")
	}
	if err := s.record(adminName, action, mcpKeyTargetType, targetID, pruneAuditDetail(detail, 500)); err != nil {
		return fmt.Errorf("audit %s: %w", action, err)
	}
	return nil
}

// pruneAuditDetail bounds an audit detail to maxBytes on a UTF-8 rune boundary.
// admin_audit.detail is varchar(500) and repo.RecordAudit truncates by bytes, so
// pre-trimming here keeps multi-byte characters intact.
func pruneAuditDetail(detail string, maxBytes int) string {
	if len(detail) <= maxBytes {
		return detail
	}
	cut := maxBytes
	for cut > 0 && !utf8.RuneStart(detail[cut]) {
		cut--
	}
	return detail[:cut]
}

// ── validation / mapping helpers ─────────────────────────────────────────

func validateMcpKeyName(raw string) (string, error) {
	name := strings.TrimSpace(raw)
	if n := utf8.RuneCountInString(name); n < 1 || n > 64 {
		return "", &ValidationError{Msg: "name must be 1..64 characters"}
	}
	return name, nil
}

// Only internal services may be provisioned by an administrator.
func validateMcpServiceCaller(rawType, rawName string, rawUID json.RawMessage) (string, error) {
	if strings.ToLower(strings.TrimSpace(rawType)) != model.McpCallerService {
		return "", &ValidationError{Msg: "admin-issued keys must use callerType service"}
	}
	if uid := bytes.TrimSpace(rawUID); len(uid) > 0 && string(uid) != "null" {
		return "", &ValidationError{Msg: "service keys cannot bind a user"}
	}
	name := strings.TrimSpace(rawName)
	if !mcpCallerNamePattern.MatchString(name) {
		return "", &ValidationError{Msg: "callerName must match [a-z0-9][a-z0-9._-]{0,63}"}
	}
	return name, nil
}

func validMcpIdentity(key *model.McpAPIKey) bool {
	if key.OwnerUID == nil {
		return key.CallerType == model.McpCallerService && key.BoundUID == nil
	}
	return key.CallerType == model.McpCallerExternal && key.CallerName == mcpPersonalCallerName &&
		*key.OwnerUID > 0 && key.BoundUID != nil && *key.BoundUID == *key.OwnerUID
}

func validateMcpAllowedTools(raw []string) ([]string, error) {
	if len(raw) == 0 {
		return nil, &ValidationError{Msg: "allowedTools must contain 1..64 tool names"}
	}
	seen := make(map[string]struct{}, len(raw))
	tools := make([]string, 0, len(raw))
	for _, item := range raw {
		tool := strings.TrimSpace(item)
		if tool == "" || !mcpToolNamePattern.MatchString(tool) {
			return nil, &ValidationError{Msg: fmt.Sprintf("invalid tool name %q", truncateRunes(tool, 64))}
		}
		if _, ok := seen[tool]; ok {
			continue
		}
		seen[tool] = struct{}{}
		tools = append(tools, tool)
	}
	if len(tools) == 0 {
		return nil, &ValidationError{Msg: "allowedTools must contain 1..64 tool names"}
	}
	if len(tools) > mcpKeyMaxAllowedTools {
		return nil, &ValidationError{Msg: "allowedTools must contain at most 64 tool names"}
	}
	return tools, nil
}

// parseMcpExpiry accepts an RFC3339 timestamp or a local YYYY-MM-DDTHH:MM:SS
// value (interpreted in time.Local, matching the console timezone).
func parseMcpExpiry(raw string) (time.Time, error) {
	s := strings.TrimSpace(raw)
	if t, err := time.Parse(time.RFC3339, s); err == nil {
		return t.Local(), nil
	}
	if t, err := time.ParseInLocation("2006-01-02T15:04:05", s, time.Local); err == nil {
		return t, nil
	}
	return time.Time{}, &ValidationError{Msg: "expiresAt must be an ISO8601 timestamp"}
}

func parseMcpCreateExpiry(raw *string, now time.Time) (*time.Time, error) {
	if raw == nil {
		return nil, nil
	}
	s := strings.TrimSpace(*raw)
	if s == "" {
		return nil, nil
	}
	t, err := parseMcpExpiry(s)
	if err != nil {
		return nil, err
	}
	if !t.After(now) {
		return nil, &ValidationError{Msg: "expiresAt must be in the future"}
	}
	return &t, nil
}

// parseMcpUpdateExpiry interprets the PATCH expiresAt raw value: null or an
// empty string clears the expiry, any other string must parse to a future
// timestamp.
func parseMcpUpdateExpiry(raw json.RawMessage, now time.Time) (time.Time, bool, string, error) {
	value := bytes.TrimSpace(raw)
	if bytes.Equal(value, []byte("null")) {
		return time.Time{}, true, "", nil
	}
	var s string
	if err := json.Unmarshal(value, &s); err != nil {
		return time.Time{}, false, "", &ValidationError{Msg: "expiresAt must be an ISO8601 timestamp or null"}
	}
	if strings.TrimSpace(s) == "" {
		return time.Time{}, true, "", nil
	}
	t, err := parseMcpExpiry(s)
	if err != nil {
		return time.Time{}, false, "", err
	}
	if !t.After(now) {
		return time.Time{}, false, "", &ValidationError{Msg: "expiresAt must be in the future"}
	}
	return t, false, rfc3339Time(t), nil
}

// generateMcpKey creates a fresh public key id and raw secret. The secret is
// "mcm_" + base64url(32 random bytes); only its 12-character prefix and
// SHA-256 hex digest are stored.
func generateMcpKey() (keyID, secret, prefix, hash string, err error) {
	idBytes := make([]byte, mcpKeyIDBytes)
	if _, err = rand.Read(idBytes); err != nil {
		return "", "", "", "", fmt.Errorf("generate mcp key id: %w", err)
	}
	keyID = mcpKeyIDPrefix + hex.EncodeToString(idBytes)
	secretBytes := make([]byte, mcpKeySecretBytes)
	if _, err = rand.Read(secretBytes); err != nil {
		return "", "", "", "", fmt.Errorf("generate mcp key secret: %w", err)
	}
	secret = mcpKeyRawPrefix + base64.RawURLEncoding.EncodeToString(secretBytes)
	prefix = secret[:mcpKeyPrefixLen]
	hash = mcpKeyHash(secret)
	return keyID, secret, prefix, hash, nil
}

// mcpKeyHash is the at-rest digest: lowercase SHA-256 hex of the raw key.
func mcpKeyHash(raw string) string {
	sum := sha256.Sum256([]byte(raw))
	return hex.EncodeToString(sum[:])
}

func decodeMcpTools(raw string) []string {
	var tools []string
	if err := json.Unmarshal([]byte(raw), &tools); err != nil || tools == nil {
		return []string{}
	}
	return tools
}

func containsString(values []string, want string) bool {
	for _, v := range values {
		if v == want {
			return true
		}
	}
	return false
}

func formatBoundUID(boundUID *int64) string {
	if boundUID == nil {
		return "none"
	}
	return strconv.FormatInt(*boundUID, 10)
}

// auditValue keeps one audit value on a single line and renders an empty value
// as "none" so the ledger row stays parseable.
func auditValue(value string) string {
	if value == "" {
		return "none"
	}
	return strings.NewReplacer("\r\n", " ", "\r", " ", "\n", " ", "\t", " ").Replace(value)
}

func mcpKeyView(key *model.McpAPIKey) *dto.McpKeyView {
	var boundUID *string
	if key.BoundUID != nil {
		value := strconv.FormatInt(*key.BoundUID, 10)
		boundUID = &value
	}
	var ownerUID *int64
	if key.OwnerUID != nil {
		value := *key.OwnerUID
		ownerUID = &value
	}
	return &dto.McpKeyView{
		KeyID:        key.KeyID,
		Name:         key.Name,
		CallerType:   key.CallerType,
		CallerName:   key.CallerName,
		KeyPrefix:    key.KeyPrefix,
		AllowedTools: decodeMcpTools(key.AllowedTools),
		BoundUID:     boundUID,
		OwnerUID:     ownerUID,
		Status:       key.Status,
		ExpiresAt:    rfc3339Ptr(key.ExpiresAt),
		RotatedFrom:  key.RotatedFrom,
		LastUsedAt:   rfc3339Ptr(key.LastUsedAt),
		CreatedBy:    key.CreatedBy,
		CreatedAt:    rfc3339Ptr(key.CreatedAt),
		UpdatedAt:    rfc3339Ptr(key.UpdatedAt),
		RevokedAt:    rfc3339Ptr(key.RevokedAt),
	}
}

func mcpKeyLifecycleDetail(key *model.McpAPIKey) string {
	return mcpOwnerLabel(key) + fmt.Sprintf("name=%s callerType=%s callerName=%s keyPrefix=%s",
		auditValue(key.Name), key.CallerType, auditValue(key.CallerName), key.KeyPrefix)
}
