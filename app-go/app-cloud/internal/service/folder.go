package service

import (
	"context"
	"log/slog"
	"sync"
	"time"

	"app-cloud/internal/config"
	"app-cloud/internal/infra/cache"
	"app-cloud/internal/model"
	"app-cloud/internal/repo"

	"gorm.io/gorm"
)

// FolderService owns the per-user folder-tree read path. The tree is cached
// as []model.CloudFolder (any value type; nothing here is string-specific).
// The cache backend is selected by infra/cache/factory; this service only
// depends on the generic cache.LoadingCache contract.
type FolderService struct {
	db       *gorm.DB
	folders  *repo.FolderRepo
	cache    cache.LoadingCache[int64, []model.CloudFolder]
	ttl      time.Duration
	countsMu sync.Mutex
	countsAt map[int64]time.Time
}

// NewFolderService wires the folder-tree cache.
func NewFolderService(cfg *config.Config, db *gorm.DB, folders *repo.FolderRepo,
	cache cache.LoadingCache[int64, []model.CloudFolder]) *FolderService {
	if cache == nil {
		panic("service: folder cache is required")
	}
	ttl := time.Duration(cfg.Folder.CacheTTL) * time.Second
	if ttl <= 0 {
		ttl = 15 * time.Second
	}
	return &FolderService{db: db, folders: folders, cache: cache, ttl: ttl, countsAt: make(map[int64]time.Time)}
}

// List returns the user's active folder rows, refreshing counts on a miss.
// Cache hits bypass both the SELECT and the UpdateCounts write.
func (s *FolderService) List(ctx context.Context, uid int64) ([]model.CloudFolder, error) {
	return s.cache.GetOrLoad(ctx, uid, s.ttl, 0,
		func(ctx context.Context, key int64) ([]model.CloudFolder, error) {
			s.maybeUpdateCounts(key)
			rows, err := s.folders.ListByUID(s.db, key)
			if err != nil {
				return nil, err
			}
			return rows, nil
		})
}

// maybeUpdateCounts repairs video_count at most once per cache TTL per user.
// Frequent uploads invalidate the folder cache; without this throttle every
// invalidation would trigger a full per-user count scan.
func (s *FolderService) maybeUpdateCounts(uid int64) {
	now := time.Now()
	s.countsMu.Lock()
	if last, ok := s.countsAt[uid]; ok && now.Sub(last) < s.ttl {
		s.countsMu.Unlock()
		return
	}
	if len(s.countsAt) > 10_000 {
		for k, t := range s.countsAt {
			if now.Sub(t) > s.ttl {
				delete(s.countsAt, k)
			}
		}
	}
	s.countsAt[uid] = now
	s.countsMu.Unlock()
	if err := s.folders.UpdateCounts(s.db, uid); err != nil {
		slog.Warn("[CLOUD_FOLDER] update_counts failed; serving rows", "uid", uid, "err", err)
	}
}

// Invalidate drops one user's cached tree after a folder/file mutation.
func (s *FolderService) Invalidate(ctx context.Context, uid int64) {
	s.cache.Delete(ctx, uid)
}
