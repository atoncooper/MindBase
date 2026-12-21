package service

import (
	"context"
	"log/slog"
	"sync"
	"time"

	"app-cloud/internal/metrics"
	"app-cloud/internal/repo"

	"gorm.io/gorm"
)

// VectorDeleter is the AI-core port used by the cleanup worker.
type VectorDeleter interface {
	DeleteVectors(ctx context.Context, uploadUUID string) error
}

// AICleanupService drains cloud_ai_cleanup: it deletes the app-ts vectors of
// trashed files so a deleted document cannot be retrieved by vector_search
// even before the 30-day physical purge. Failures are retried with backoff;
// restore/purge remove the row so a restored file is not silently cleaned
// after it becomes active again.
type AICleanupService struct {
	db      *gorm.DB
	repo    *repo.AICleanupRepo
	vectors VectorDeleter
	wake    chan struct{}
}

func NewAICleanupService(db *gorm.DB, vectors VectorDeleter) *AICleanupService {
	return &AICleanupService{
		db: db, repo: repo.NewAICleanupRepo(), vectors: vectors,
		wake: make(chan struct{}, 1),
	}
}

// Enqueue registers a cleanup task (idempotent upsert).
func (s *AICleanupService) Enqueue(ctx context.Context, uid int64, uploadUUID string) error {
	if s == nil || s.db == nil || uploadUUID == "" {
		return nil
	}
	if err := s.repo.Enqueue(s.db, uid, uploadUUID); err != nil {
		return err
	}
	s.Wake()
	return nil
}

// Wake nudges the worker without blocking.
func (s *AICleanupService) Wake() {
	if s == nil {
		return
	}
	select {
	case s.wake <- struct{}{}:
	default:
	}
}

// Start launches the drain loop until ctx is cancelled.
func (s *AICleanupService) Start(ctx context.Context) {
	if s == nil || s.db == nil {
		return
	}
	const workers = 4
	var wg sync.WaitGroup
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			s.workerLoop(ctx)
		}()
	}
	wg.Wait()
}

func (s *AICleanupService) workerLoop(ctx context.Context) {
	ticker := time.NewTicker(3 * time.Second)
	defer ticker.Stop()
	for {
		s.drain(ctx)
		select {
		case <-ctx.Done():
			return
		case <-s.wake:
		case <-ticker.C:
		}
	}
}

func (s *AICleanupService) drain(ctx context.Context) {
	for {
		if ctx.Err() != nil {
			return
		}
		task, err := s.repo.ClaimDue(s.db, 5*time.Minute)
		if err != nil {
			slog.Warn("[AI_CLEANUP] claim failed", "err", err)
			return
		}
		if task == nil {
			return
		}
		callCtx, cancel := context.WithTimeout(ctx, 45*time.Second)
		err = s.vectors.DeleteVectors(callCtx, task.UploadUUID)
		cancel()
		if err == nil {
			if ferr := s.repo.Finish(s.db, task.ID); ferr != nil {
				slog.Warn("[AI_CLEANUP] finish failed", "upload_uuid", task.UploadUUID, "err", ferr)
			}
			metrics.AICleanup.WithLabelValues("done").Inc()
			continue
		}
		backoff := cleanupBackoff(task.Attempts)
		if ferr := s.repo.Fail(s.db, task.ID, task.Attempts, err.Error(), backoff); ferr != nil {
			slog.Warn("[AI_CLEANUP] reschedule failed", "upload_uuid", task.UploadUUID, "err", ferr)
		}
		metrics.AICleanup.WithLabelValues("error").Inc()
		slog.Warn("[AI_CLEANUP] vector delete failed; will retry",
			"upload_uuid", task.UploadUUID, "attempt", task.Attempts, "backoff", backoff, "err", err)
	}
}

// cleanupBackoff grows from 30s to at most 1h; the task is never dropped —
// erasure of a trashed file's AI index must eventually succeed.
func cleanupBackoff(attempts int) time.Duration {
	if attempts < 1 {
		attempts = 1
	}
	d := 30 * time.Second << (attempts - 1)
	if d > time.Hour || d <= 0 {
		return time.Hour
	}
	return d
}
