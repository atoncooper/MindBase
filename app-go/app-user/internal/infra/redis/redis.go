// Package redis provides the single shared Redis client for app-user. Both the
// auth domain (token cache / captcha / throttling / rate limits).
// domain (event publisher) used to open their own clients; after the merge
// they share one connection pool.
package redis

import (
	"context"
	"log/slog"
	"strings"
	"time"

	"app-user/internal/config"

	goredis "github.com/redis/go-redis/v9"
)

// New returns a shared Redis client, or nil only when no URL is configured /
// the URL is invalid. A failed boot ping no longer discards the client: the
// go-redis client reconnects automatically on later commands, so a Redis that
// was still starting (or briefly down at boot) recovers without restarting
// app-user. Callers treat command errors as cache misses / fail-open, and the
// readiness probe reports the degraded state.
func New(cfg config.RedisConfig) goredis.UniversalClient {
	url := cfg.URL
	if strings.TrimSpace(url) == "" {
		return nil
	}
	opts, err := goredis.ParseURL(url)
	if err != nil {
		slog.Warn("[REDIS] invalid url - running without Redis", "err", err)
		return nil
	}
	if cfg.PoolSize > 0 {
		opts.PoolSize = cfg.PoolSize
	}
	if cfg.MinIdleConns > 0 {
		opts.MinIdleConns = cfg.MinIdleConns
	}
	if cfg.PoolTimeoutSeconds > 0 {
		opts.PoolTimeout = time.Duration(cfg.PoolTimeoutSeconds) * time.Second
	}
	if cfg.DialTimeoutSeconds > 0 {
		opts.DialTimeout = time.Duration(cfg.DialTimeoutSeconds) * time.Second
	}
	if cfg.ReadTimeoutSeconds > 0 {
		opts.ReadTimeout = time.Duration(cfg.ReadTimeoutSeconds) * time.Second
	}
	if cfg.WriteTimeoutSeconds > 0 {
		opts.WriteTimeout = time.Duration(cfg.WriteTimeoutSeconds) * time.Second
	}
	opts.MaxRetries = cfg.MaxRetries
	client := goredis.NewClient(opts)
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	if err := client.Ping(ctx).Err(); err != nil {
		slog.Warn("[REDIS] not reachable at boot - will retry on use", "err", err)
	}
	return client
}
