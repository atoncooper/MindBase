// TaskJanitor — stale-task recovery for async_tasks.
//
// app-user runs build/ASR flows in goroutines (no external queue). If the
// process restarts mid-flow the durable row stays pending/processing forever,
// and the reuse guards (FindActiveBuildByUID / FindLiveASRTaskForPage) would
// keep returning that zombie. The janitor closes both gaps:
//
//   - at startup (immediately) and then every JanitorIntervalSeconds it scans
//     pending/processing build/asr rows older than their type-specific cutoff,
//     flips them to failed with error="stale recovery" (conditional UPDATE, so
//     a flow that advanced meanwhile is never killed), and logs/publishes the
//     terminal transition;
//   - the reuse queries exclude rows older than the same cutoffs, so a stale
//     row cannot be reused even before the janitor tick.
//
// Two-independent-layer rule for locally running tasks:
//  1. the DB heartbeat (heartbeat.go) keeps updated_at fresh, so a healthy
//     task is never stale for the cutoff in the first place;
//  2. ScanOnce additionally skips task IDs that this process has registered in
//     the FlowRegistry. This is deliberate double insurance: if a heartbeat
//     write is delayed/lost (DB blip) a healthy long-running ASR/build flow
//     still must not be killed by its own process's janitor.
package service

import (
	"context"
	"log/slog"
	"time"

	"app-user/internal/bili/events"
	"app-user/internal/config"
	"app-user/internal/repo/bili"

	"gorm.io/gorm"
)

const (
	// staleScanBatch bounds one janitor page; ScanOnce keeps paging until the
	// backlog is drained (bounded by staleScanMaxPages).
	staleScanBatch = 200
	// staleScanMaxPages caps work per tick (200 * 10 = 2000 rows).
	staleScanMaxPages = 10
)

// TaskJanitor scans and recovers stale build/asr rows.
type TaskJanitor struct {
	db     *gorm.DB
	tasks  *repo.TaskRepo
	events EventPublisher
	cfg    config.TaskRecoveryConfig
	// flows is the in-process running-flow registry: rows it owns are skipped
	// even if updated_at looks stale (double insurance with the DB heartbeat).
	// nil = no in-process knowledge (tests / degraded wiring).
	flows *FlowRegistry
}

// NewTaskJanitor wires the janitor. cfg is expected to be defaulted by the
// config loader; zero values are re-defaulted here for defensive callers/tests.
func NewTaskJanitor(db *gorm.DB, events EventPublisher, cfg config.TaskRecoveryConfig, flows *FlowRegistry) *TaskJanitor {
	if cfg.JanitorIntervalSeconds <= 0 {
		cfg.JanitorIntervalSeconds = 60
	}
	if cfg.BuildStaleSeconds <= 0 {
		cfg.BuildStaleSeconds = 1800
	}
	if cfg.ASRStaleSeconds <= 0 {
		cfg.ASRStaleSeconds = 900
	}
	return &TaskJanitor{db: db, tasks: repo.NewTaskRepo(), events: events, cfg: cfg, flows: flows}
}

// isLocallyRunning reports whether this process currently owns a running flow
// for taskID (see FlowRegistry). The janitor must never fail such a row: it is
// demonstrably healthy, only its updated_at heartbeat may be delayed.
func (j *TaskJanitor) isLocallyRunning(taskID string) bool {
	return j.flows != nil && j.flows.Running(taskID)
}

// Run performs the startup scan immediately, then scans on a ticker until ctx
// is cancelled. It never panics: scan errors are logged and the loop continues.
func (j *TaskJanitor) Run(ctx context.Context) {
	if recovered, err := j.ScanOnce(ctx); err != nil {
		slog.Warn("[TASK_JANITOR] startup scan failed", "err", err)
	} else if recovered > 0 {
		slog.Warn("[TASK_JANITOR] startup scan recovered stale tasks", "count", recovered)
	}
	ticker := time.NewTicker(time.Duration(j.cfg.JanitorIntervalSeconds) * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			if recovered, err := j.ScanOnce(ctx); err != nil {
				slog.Warn("[TASK_JANITOR] scan failed", "err", err)
			} else if recovered > 0 {
				slog.Warn("[TASK_JANITOR] recovered stale tasks", "count", recovered)
			}
		}
	}
}

// ScanOnce recovers every stale build/asr row visible in this pass and returns
// the number of rows transitioned to failed. Exported so tests and operators
// can drive one deterministic pass.
func (j *TaskJanitor) ScanOnce(ctx context.Context) (int, error) {
	now := time.Now().UTC()
	specs := []struct {
		taskType   string
		staleAfter time.Duration
	}{
		{repo.TaskTypeBuild, time.Duration(j.cfg.BuildStaleSeconds) * time.Second},
		{repo.TaskTypeASR, time.Duration(j.cfg.ASRStaleSeconds) * time.Second},
	}

	recovered := 0
	for _, spec := range specs {
		cutoff := now.Add(-spec.staleAfter)
		for page := 0; page < staleScanMaxPages; page++ {
			rows, err := j.tasks.FindStaleActiveTasks(ctx, j.db, spec.taskType, cutoff, staleScanBatch)
			if err != nil {
				return recovered, err
			}
			if len(rows) == 0 {
				break
			}
			for i := range rows {
				row := &rows[i]
				if j.isLocallyRunning(row.TaskID) {
					slog.Debug("[TASK_JANITOR] skip locally running task",
						"task_id", row.TaskID, "task_type", spec.taskType)
					continue
				}
				changed, ferr := j.tasks.FailStale(ctx, j.db, row.ID, cutoff, repo.StaleRecoveryError)
				if ferr != nil {
					slog.Warn("[TASK_JANITOR] fail stale task", "task_id", row.TaskID, "err", ferr)
					continue
				}
				if !changed {
					continue // advanced or finalized between scan and update
				}
				recovered++
				slog.Warn("[TASK_JANITOR] recovered stale task",
					"task_id", row.TaskID, "task_type", spec.taskType,
					"status", repo.TaskStatusFailed, "stale_after", spec.staleAfter.String())
				if j.events != nil {
					j.events.Task(context.WithoutCancel(ctx), events.TaskEvent{
						TaskID:   row.TaskID,
						TaskType: spec.taskType,
						Status:   repo.TaskStatusFailed,
						Progress: 100,
						Message:  repo.StaleRecoveryError,
					})
				}
			}
			if len(rows) < staleScanBatch {
				break
			}
		}
	}
	return recovered, nil
}
