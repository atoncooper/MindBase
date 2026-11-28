package service

import (
	"errors"
	"fmt"
	"time"
)

// Sentinel errors mapped onto HTTP status codes by the router.
var (
	// ErrValidation -> 400
	ErrValidation = errors.New("validation failed")
	// ErrNotFound -> 404 (unknown or foreign execution/lease)
	ErrNotFound = errors.New("not found")
	// ErrForbidden -> 404 (never leak another tenant's existence)
	ErrForbidden = errors.New("forbidden")
	// ErrQueueFull -> 503 (admission queue full)
	ErrQueueFull = errors.New("admission queue full")
	// ErrQueueTimeout -> 429 (admission wait timed out)
	ErrQueueTimeout = errors.New("admission queue timeout")
	// ErrStorageDisabled -> 503 (workspace/artifact lifecycle not configured)
	ErrStorageDisabled = errors.New("storage disabled")
	// ErrPackagesDisabled -> 503 (packages.enabled=false: admin write API off)
	ErrPackagesDisabled = errors.New("packages disabled")
	// ErrPackageJobNotFound -> 404 (unknown resolve/install job or build id)
	ErrPackageJobNotFound = errors.New("package job not found")
	// ErrBuildNotPublished -> 409 (rollback target is not a published install)
	ErrBuildNotPublished = errors.New("build not published")
	// ErrPackageQueueFull -> 503 (bounded job queue is full)
	ErrPackageQueueFull = errors.New("package job queue full")
)

// errValidation wraps a human-readable reason in ErrValidation.
func errValidation(format string, args ...any) error {
	return fmt.Errorf("%w: %s", ErrValidation, fmt.Sprintf(format, args...))
}

// QuotaExceededError is the structured 429 payload of a quota rejection
// (plan §6: detail + kind + resetAt + tier + upgradeSku).
type QuotaExceededError struct {
	Kind      string    `json:"kind"`
	Tier      string    `json:"tier"`
	Limit     int64     `json:"limit"`
	Used      int64     `json:"used"`
	Requested int64     `json:"requested,omitempty"`
	ResetAt   time.Time `json:"resetAt"`
	// Message is an optional user-facing copy (Chinese for storage quotas);
	// Error() falls back to the structured English form when empty.
	Message string `json:"-"`
}

func (e *QuotaExceededError) Error() string {
	if e.Message != "" {
		return e.Message
	}
	if e.Limit <= 0 {
		return fmt.Sprintf("quota exceeded: %s", e.Kind)
	}
	return fmt.Sprintf("quota exceeded: %s (used %d / limit %d, tier %s)", e.Kind, e.Used, e.Limit, e.Tier)
}

// UpgradeSKU suggests the next membership tier (empty when already highest).
func (e *QuotaExceededError) UpgradeSKU() string {
	switch e.Tier {
	case string(TierFree):
		return string(TierVIP)
	case string(TierVIP):
		return string(TierSVIP)
	default:
		return ""
	}
}

// quotaKindOf extracts the quota kind from an error (for metrics labels).
func quotaKindOf(err error) string {
	var qe *QuotaExceededError
	if errors.As(err, &qe) {
		return qe.Kind
	}
	return "unknown"
}

// isTerminalLease reports whether a lease reached a final state.
func isTerminalLease(state string) bool {
	return state == "terminated" || state == "failed"
}
