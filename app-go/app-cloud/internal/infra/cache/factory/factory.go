// Package factory selects and constructs a cache backend.
//
// Callers depend on cache.LoadingCache, never on the concrete backend. Today
// only the local L1 backend exists; a future cache/redis backend can be added
// here without changing the service layer.
package factory

import (
	"fmt"
	"time"

	"app-cloud/internal/infra/cache"
	"app-cloud/internal/infra/cache/local"
)

// Backend names a cache implementation.
type Backend string

const (
	// Local is the in-process L1 cache.
	Local Backend = "local"
)

// Config describes the selected backend. Backend-specific fields are added
// here as backends appear; callers only need the fields relevant to them.
type Config struct {
	Backend     Backend
	MaxEntries  int
	DefaultTTL  time.Duration
	AsyncWrites bool
}

// New constructs a LoadingCache for the requested backend.
func New[K cache.Key, V any](cfg Config) (cache.LoadingCache[K, V], error) {
	switch cfg.Backend {
	case "", Local:
		opts := []local.Option{
			local.WithMaxEntries(cfg.MaxEntries),
			local.WithDefaultTTL(cfg.DefaultTTL),
		}
		if cfg.AsyncWrites {
			opts = append(opts, local.WithAsyncWrites())
		}
		return local.New[K, V](opts...), nil
	default:
		return nil, fmt.Errorf("cache: unsupported backend %q", cfg.Backend)
	}
}

// NewWithCost builds a byte-budgeted local cache: maxCost bounds the sum of
// value costs, while cfg.MaxEntries/numCounters size Ristretto's admission
// counters. It is a separate constructor so existing Config callers stay
// source-compatible (Config is not generic).
func NewWithCost[K cache.Key, V any](cfg Config, maxCost, numCounters int64, cost func(V) int64) (cache.LoadingCache[K, V], error) {
	if cfg.Backend != "" && cfg.Backend != Local {
		return nil, fmt.Errorf("cache: unsupported backend %q", cfg.Backend)
	}
	opts := []local.Option{
		local.WithMaxEntries(cfg.MaxEntries),
		local.WithDefaultTTL(cfg.DefaultTTL),
	}
	if cfg.AsyncWrites {
		opts = append(opts, local.WithAsyncWrites())
	}
	return local.NewWithCost[K, V](maxCost, numCounters, cost, opts...), nil
}
