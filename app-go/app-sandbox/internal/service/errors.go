package service

import (
	"app-sandbox/internal/service/admission"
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
	// ErrConflict -> 409 (the resource exists but its state forbids the action)
	ErrConflict = errors.New("conflict")
	// ErrRuntimeUnavailable -> 502 (the sandbox backend could not execute)
	ErrRuntimeUnavailable = errors.New("runtime unavailable")
	// ErrForbidden -> 404 (never leak another tenant's existence)
	ErrForbidden = errors.New("forbidden")
	// ErrQueueFull -> 503 (admission queue full)
	ErrQueueFull = admission.ErrQueueFull
	// ErrQueueTimeout -> 429 (admission wait timed out)
	ErrQueueTimeout = admission.ErrQueueTimeout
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
	// ErrPackageIndexUnavailable -> 503 (PyPI simple index / JSON API
	// unreachable, timed out or answered garbage; the admin search box degrades
	// with an actionable Chinese message).
	ErrPackageIndexUnavailable = errors.New("package index unavailable")
	// ErrPackageNotFound -> 404 (the PyPI JSON API has no such project)
	ErrPackageNotFound = errors.New("package not found")
)

// PackageSearchError is a user-facing package-search failure: Detail is the
// Chinese copy the admin console shows, Kind is the sentinel the router maps
// onto a status code. It follows the QuotaExceededError pattern so the readable
// message never carries the internal sentinel text.
type PackageSearchError struct {
	Kind   error
	Detail string
}

func (e *PackageSearchError) Error() string { return e.Detail }

// Unwrap exposes the sentinel so errors.Is works in the router.
func (e *PackageSearchError) Unwrap() error { return e.Kind }

// packageSearchError builds a PackageSearchError with printf-style detail.
func packageSearchError(kind error, format string, args ...any) error {
	return &PackageSearchError{Kind: kind, Detail: fmt.Sprintf(format, args...)}
}

// errValidation wraps a human-readable reason in ErrValidation.
func errValidation(format string, args ...any) error {
	return fmt.Errorf("%w: %s", ErrValidation, fmt.Sprintf(format, args...))
}

// QuotaExceededError is the structured 429 payload of a quota rejection
// (detail + kind + resetAt + tier + upgradeSku).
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
