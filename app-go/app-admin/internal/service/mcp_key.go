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
)

var (
	mcpCallerNamePattern = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{0,63}$`)
	mcpToolNamePattern   = regexp.MustCompile(`^[a-z][a-z0-9_]{0,63}$`)
	mcpDigestPattern     = regexp.MustCompile(`^[0-9a-f]{64}$`)
)

// McpKeyService owns the MCP API key lifecycle and verification rules.
type McpKeyService struct {
	record AuditRecorder
}

// NewMcpKeyService wires the production admin_audit recorder.
func NewMcpKeyService() *McpKeyService {
	return &McpKeyService{record: repo.RecordAudit}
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
	callerType, callerName, boundUID, err := validateMcpCaller(req.CallerType, req.CallerName, req.BoundUID)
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
		CallerType:   callerType,
		CallerName:   callerName,
		KeyPrefix:    prefix,
		KeyHash:      hash,
		AllowedTools: string(encodedTools),
		BoundUID:     boundUID,
		Status:       model.McpKeyStatusActive,
		ExpiresAt:    expiresAt,
		CreatedBy:    actor,
		CreatedAt:    &now,
		UpdatedAt:    &now,
	}
	if err := repo.CreateMcpKey(key); err != nil {
		return nil, err
	}
	detail := fmt.Sprintf("name=%s callerType=%s callerName=%s boundUid=%s keyPrefix=%s allowedTools=%s",
		auditValue(name), callerType, auditValue(callerName), formatBoundUID(boundUID), prefix, strings.Join(tools, ","))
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
	if err := s.audit(actor, AuditMcpKeyUpdate, updated.KeyID, "fields="+strings.Join(changed, ",")+detail); err != nil {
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
	auditDetail := fmt.Sprintf("name=%s reason=%s keyPrefix=%s",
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
	auditDetail := fmt.Sprintf("old=%s new=%s graceSeconds=%d name=%s keyPrefix=%s",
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

// validateMcpCaller enforces the caller type contract: service and third_party
// callers need a pattern-valid name; external callers require a positive
// boundUid and default their name to "external" when omitted. third_party
// callers must NOT bind a UID — they name the acting user per request via the
// X-Uid header, the same trust model as service keys.
func validateMcpCaller(rawType, rawName string, rawUID json.RawMessage) (string, string, *int64, error) {
	callerType := strings.ToLower(strings.TrimSpace(rawType))
	if callerType != model.McpCallerService && callerType != model.McpCallerExternal && callerType != model.McpCallerThirdParty {
		return "", "", nil, &ValidationError{Msg: "callerType must be service, external or third_party"}
	}
	callerName := strings.TrimSpace(rawName)
	boundUID, uidPresent, err := parseMcpBoundUID(rawUID)
	if err != nil {
		return "", "", nil, err
	}
	switch callerType {
	case model.McpCallerService:
		if callerName == "" {
			return "", "", nil, &ValidationError{Msg: "callerName is required for service callers"}
		}
		if !mcpCallerNamePattern.MatchString(callerName) {
			return "", "", nil, &ValidationError{Msg: "callerName must match [a-z0-9][a-z0-9._-]{0,63}"}
		}
	case model.McpCallerThirdParty:
		if callerName == "" {
			return "", "", nil, &ValidationError{Msg: "callerName is required for third_party callers"}
		}
		if !mcpCallerNamePattern.MatchString(callerName) {
			return "", "", nil, &ValidationError{Msg: "callerName must match [a-z0-9][a-z0-9._-]{0,63}"}
		}
		if uidPresent {
			return "", "", nil, &ValidationError{Msg: "boundUid is not allowed for third_party callers"}
		}
		boundUID = nil
	default: // external
		if callerName == "" {
			callerName = "external"
		}
		if n := utf8.RuneCountInString(callerName); n < 1 || n > 64 {
			return "", "", nil, &ValidationError{Msg: "callerName must be 1..64 characters"}
		}
		if !uidPresent {
			return "", "", nil, &ValidationError{Msg: "boundUid is required for external callers"}
		}
	}
	return callerType, callerName, boundUID, nil
}

// parseMcpBoundUID accepts a positive int64 as a JSON number or a JSON string.
// Empty string, null and absent values all mean "not supplied".
func parseMcpBoundUID(raw json.RawMessage) (*int64, bool, error) {
	value := bytes.TrimSpace(raw)
	if len(value) == 0 || bytes.Equal(value, []byte("null")) {
		return nil, false, nil
	}
	if value[0] == '"' {
		var s string
		if err := json.Unmarshal(value, &s); err != nil {
			return nil, false, &ValidationError{Msg: "boundUid must be a positive integer"}
		}
		value = bytes.TrimSpace([]byte(s))
		if len(value) == 0 {
			return nil, false, nil
		}
	}
	n, err := strconv.ParseInt(string(value), 10, 64)
	if err != nil || n <= 0 {
		return nil, false, &ValidationError{Msg: "boundUid must be a positive integer"}
	}
	return &n, true, nil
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
	return &dto.McpKeyView{
		KeyID:        key.KeyID,
		Name:         key.Name,
		CallerType:   key.CallerType,
		CallerName:   key.CallerName,
		KeyPrefix:    key.KeyPrefix,
		AllowedTools: decodeMcpTools(key.AllowedTools),
		BoundUID:     boundUID,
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
	return fmt.Sprintf("name=%s callerType=%s callerName=%s keyPrefix=%s",
		auditValue(key.Name), key.CallerType, auditValue(key.CallerName), key.KeyPrefix)
}
