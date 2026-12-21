package service

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"strings"
	"time"

	"github.com/redis/go-redis/v9"
)

func (s *HLSService) setStatus(ctx context.Context, uploadUUID string, status hlsStatus) {
	if s.rdb == nil || uploadUUID == "" {
		return
	}
	status.UpdatedAt = time.Now().Unix()
	body, err := json.Marshal(status)
	if err != nil {
		return
	}
	_ = s.rdb.Set(ctx, hlsStatusPfx+uploadUUID, body, hlsStatusTTL).Err()
}

func (s *HLSService) getStatus(ctx context.Context, uploadUUID string) (hlsStatus, error) {
	var status hlsStatus
	if s.rdb == nil {
		return status, nil
	}
	body, err := s.rdb.Get(ctx, hlsStatusPfx+uploadUUID).Result()
	if err != nil {
		if errors.Is(err, redis.Nil) {
			return status, nil
		}
		return status, err
	}
	err = json.Unmarshal([]byte(body), &status)
	return status, err
}

// touchStatusTTL refreshes the sliding lifetime of a ready status so a file
// that is actually watched is not re-packaged after the TTL. Best effort: a
// failed EXPIRE must never break playback.
func (s *HLSService) touchStatusTTL(ctx context.Context, uploadUUID string) {
	if s.rdb == nil || uploadUUID == "" {
		return
	}
	if hlsStatusTTL <= 0 {
		return // persistent status (see hlsStatusTTL)
	}
	_ = s.rdb.Expire(ctx, hlsStatusPfx+uploadUUID, hlsStatusTTL).Err()
}

func (s *HLSService) isGone(ctx context.Context, uploadUUID string) bool {
	n, err := s.rdb.Exists(ctx, hlsGonePfx+uploadUUID).Result()
	return err == nil && n > 0
}

func (s *HLSService) scheduleGC(ctx context.Context, uid int64, uploadUUID, version string) {
	now := time.Now()
	ttl := time.Duration(s.cfg.HLS.TokenTTLSeconds) * time.Second
	body, err := json.Marshal(hlsGCEntry{UID: uid, UploadUUID: uploadUUID, Version: version, PublishedAt: now.Unix()})
	if err != nil {
		return
	}
	pipe := s.rdb.Pipeline()
	pipe.ZAdd(ctx, hlsGCKey, redis.Z{Score: float64(now.Add(ttl + 10*time.Minute).Unix()), Member: string(body)})
	pipe.Expire(ctx, hlsGCKey, 30*24*time.Hour)
	_, _ = pipe.Exec(ctx)
}

// gcVersions deletes output version directories that are entirely older than
// the entry's published version. Objects newer than the entry (a later
// re-package) are never touched; a 5 minute skew guard keeps a MinIO clock
// running slightly ahead from making a "new" version look old.
func (s *HLSService) gcVersions(ctx context.Context, entry hlsGCEntry) error {
	if entry.UploadUUID == "" || entry.Version == "" {
		return nil
	}
	base := s.basePrefix(entry.UID, entry.UploadUUID) + "/"
	publishedAt := time.Unix(entry.PublishedAt, 0).Add(-5 * time.Minute)
	type listed struct {
		key  string
		mod  time.Time
		size int64
	}
	groups := make(map[string][]listed)
	for obj := range s.minio.ListPrefix(ctx, base) {
		rel := strings.TrimPrefix(obj.Key, base)
		parts := strings.SplitN(rel, "/", 2)
		version := ""
		if len(parts) == 2 {
			version = parts[0]
		}
		groups[version] = append(groups[version], listed{key: obj.Key, mod: obj.LastModified, size: obj.Size})
	}
	removedAny := false
	removedVersions := make(map[string]bool)
	for version, objs := range groups {
		if version == entry.Version || len(objs) == 0 {
			continue
		}
		keys := make([]string, 0, len(objs))
		safe := true
		for _, o := range objs {
			if o.mod.IsZero() || !o.mod.Before(publishedAt) {
				safe = false
				break
			}
			keys = append(keys, o.key)
		}
		if !safe {
			continue
		}
		if err := s.minio.RemoveObjects(ctx, keys); err != nil {
			slog.Warn("[HLS] old version cleanup failed", "upload_uuid", entry.UploadUUID, "version", version, "err", err)
			return err
		}
		removedAny = true
		removedVersions[version] = true
		slog.Info("[HLS] old version removed", "upload_uuid", entry.UploadUUID, "version", version, "objects", len(keys))
	}
	if removedAny && s.files != nil && s.db != nil {
		// Reuse the listing above to compute remaining bytes (no second MinIO
		// walk). Idempotent: if the ledger update fails, the retained GC entry
		// retries the listing and recomputation next tick.
		var total int64
		for version, objs := range groups {
			if removedVersions[version] {
				continue
			}
			for _, obj := range objs {
				total += obj.size
			}
		}
		if err := s.files.SetDerivedBytes(s.db, entry.UID, entry.UploadUUID, total); err != nil {
			slog.Warn("[HLS] derived usage recompute failed", "upload_uuid", entry.UploadUUID, "err", err)
			return err
		}
	}
	return nil
}

// deletePrefixAll removes every object under prefix in bounded batches. It
// never caps the total: a long video with many renditions must not leave
// orphan segments behind after a purge. Returns the first delete error so the
// caller can retry (objects already removed are harmless on the next pass).
func (s *HLSService) deletePrefixAll(ctx context.Context, prefix string) error {
	keys := make([]string, 0, 1000)
	flush := func() error {
		if len(keys) == 0 {
			return nil
		}
		if err := s.minio.RemoveObjects(ctx, keys); err != nil {
			slog.Warn("[HLS] prefix delete failed", "prefix", prefix, "err", err)
			return err
		}
		keys = keys[:0]
		return nil
	}
	for obj := range s.minio.ListPrefix(ctx, prefix) {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		keys = append(keys, obj.Key)
		if len(keys) >= 1000 {
			if err := flush(); err != nil {
				return err
			}
		}
	}
	if err := flush(); err != nil {
		return err
	}
	return nil
}

func (s *HLSService) deletePrefix(ctx context.Context, prefix string) {
	if err := s.deletePrefixAll(ctx, prefix); err != nil {
		slog.Warn("[HLS] prefix delete failed", "prefix", prefix, "err", err)
	}
}

// ── failure handling, leases, queues ─────────────────────────────────
