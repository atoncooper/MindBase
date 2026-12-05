// TaskHeartbeat — DB heartbeat for long-running build/ASR flows.
//
// async_tasks.updated_at is the only liveness signal shared across processes:
// the reuse guards (FindActiveBuildByUID / FindLiveASRTaskForPage) treat rows
// older than a cutoff as zombies, and the janitor fails them. Stage checkpoints
// alone are not enough (an ASR transcription or a large-library build can run
// far longer than the cutoff), so a running flow refreshes updated_at on a
// fixed cadence. If the process dies the ticker dies with it, the row stops
// being refreshed, and the janitor still recovers it after the stale window.
//
// This complements (not replaces) the janitor's in-process registry check: the
// heartbeat covers multi-process / restart races, the registry check covers a
// healthy flow whose heartbeat is briefly delayed.
package service

import (
	"context"
	"log/slog"
	"sync"
	"time"

	"app-user/internal/repo/bili"

	"gorm.io/gorm"
)

// heartbeatWriteTimeout bounds one updated_at write (bookkeeping must never
// block flow cancellation).
const heartbeatWriteTimeout = 5 * time.Second

// TaskHeartbeat refreshes async_tasks.updated_at for active rows.
type TaskHeartbeat struct {
	db       *gorm.DB
	tasks    *repo.TaskRepo
	interval time.Duration
}

// NewTaskHeartbeat wires the heartbeat. A non-positive interval falls back to
// the default 30s. Tests may pass a short interval.
func NewTaskHeartbeat(db *gorm.DB, interval time.Duration) *TaskHeartbeat {
	if interval <= 0 {
		interval = 30 * time.Second
	}
	return &TaskHeartbeat{db: db, tasks: repo.NewTaskRepo(), interval: interval}
}

// Start begins refreshing rowID until stop is called or ctx is cancelled. The
// returned stop func is synchronous (it waits for the goroutine to exit), so
// callers can defer it right before marking the task terminal. When the row is
// already terminal, the loop stops on its own (TouchActive reports false).
func (h *TaskHeartbeat) Start(ctx context.Context, rowID int64) func() {
	hbCtx, cancel := context.WithCancel(ctx)
	done := make(chan struct{})
	go func() {
		defer close(done)
		ticker := time.NewTicker(h.interval)
		defer ticker.Stop()
		for {
			select {
			case <-hbCtx.Done():
				return
			case <-ticker.C:
				writeCtx, writeCancel := context.WithTimeout(context.WithoutCancel(hbCtx), heartbeatWriteTimeout)
				alive, err := h.tasks.TouchActive(writeCtx, h.db, rowID)
				writeCancel()
				if err != nil {
					slog.Warn("[TASK_HEARTBEAT] refresh updated_at failed", "row_id", rowID, "err", err)
					continue
				}
				if !alive {
					// Task reached a terminal state (cancel/fail/done): stop.
					return
				}
			}
		}
	}()
	var once sync.Once
	return func() {
		once.Do(func() {
			cancel()
			<-done
		})
	}
}
