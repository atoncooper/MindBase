// BuildService — knowledge-base build orchestration (sync + ASR only).
// Port of app/services/knowledge_build/{build_service,sync_service}.py with
// the vectorization phase REMOVED: each page's ASR completion publishes a
// `bili:page_ready` Redis event and the Python AI stack triggers its own
// /vec/page/create. Concurrency discipline mirrors the Python singleton:
// one active build per uid (the same SESSDATA in parallel trips B站 risk
// control), random pauses between folders and videos.
package service

import (
	"app-user/internal/utils"
	"context"
	"fmt"
	"log/slog"
	"net/http"
	"time"

	"app-user/internal/bili/bili"
	"app-user/internal/bili/events"
	"app-user/internal/config"
	"app-user/internal/model/bili"
	"app-user/internal/repo/bili"

	"gorm.io/gorm"
)

type BuildService struct {
	cfg      *config.BiliConfig
	db       *gorm.DB
	fav      *FavoriteService
	asr      *ASRPageService
	tasks    *repo.TaskRepo
	videos   *repo.VideoRepo
	events   EventPublisher
	resolver Resolver
	flows    *FlowRegistry
	// heartbeat refreshes async_tasks.updated_at while the flow runs so a long
	// build never looks stale to the reuse guard/janitor.
	heartbeat *TaskHeartbeat
}

func NewBuildService(cfg *config.BiliConfig, db *gorm.DB, fav *FavoriteService,
	asr *ASRPageService, events EventPublisher, resolver Resolver, flows *FlowRegistry) *BuildService {
	if flows == nil {
		flows = NewFlowRegistry(context.Background())
	}
	heartbeatInterval := 30 * time.Second
	if cfg != nil {
		heartbeatInterval = cfg.TaskRecovery.HeartbeatInterval()
	}
	return &BuildService{
		cfg: cfg, db: db, fav: fav, asr: asr,
		tasks: repo.NewTaskRepo(), videos: repo.NewVideoRepo(),
		events: events, resolver: resolver, flows: flows,
		heartbeat: NewTaskHeartbeat(db, heartbeatInterval),
	}
}

// buildStaleBefore is the reuse cutoff for build tasks: a row older than this
// is a zombie and must not be reused (the janitor will fail it).
func (s *BuildService) buildStaleBefore() time.Time {
	secs := 1800
	if s.cfg != nil && s.cfg.TaskRecovery.BuildStaleSeconds > 0 {
		secs = s.cfg.TaskRecovery.BuildStaleSeconds
	}
	return time.Now().UTC().Add(-time.Duration(secs) * time.Second)
}

// TryStartBuild refuses a second concurrent build for the same uid and
// returns the active task instead (reused=true).
func (s *BuildService) TryStartBuild(ctx context.Context, uid int64, folderIDs []int64) (map[string]any, error) {
	if active, err := s.tasks.FindActiveBuildByUID(ctx, s.db, uid, s.buildStaleBefore()); err != nil {
		return nil, err
	} else if active != nil {
		return map[string]any{
			"task_id": active.TaskID, "status": utils.DerefStr(active.Status),
			"progress": utils.DerefInt(active.Progress), "reused": true,
		}, nil
	}
	uidCopy := uid
	taskID := "build-" + utils.NewTaskID()
	target := repo.MustJSON(map[string]any{"folder_ids": folderIDs})
	task, err := s.tasks.Create(ctx, s.db, &uidCopy, taskID, "build", target)
	if err != nil {
		return nil, err
	}
	if s.asr != nil {
		s.asr.setLive(taskID, "pending", 0, "排队中")
	}

	flowCtx, done := s.flows.Begin(taskID)
	stopHeartbeat := s.heartbeat.Start(flowCtx, task.ID)
	go func() {
		defer done()
		defer stopHeartbeat()
		s.runBuild(flowCtx, uid, taskID, task.ID, folderIDs)
	}()
	return map[string]any{"task_id": taskID, "status": "pending", "progress": 0, "reused": false}, nil
}

// runBuild executes folder → video → page ASR with progress + events.
// taskRowID is the async_tasks primary key created by TryStartBuild; ctx is the
// cancellable flow context owned by FlowRegistry (cancel endpoint interrupts it).
func (s *BuildService) runBuild(ctx context.Context, uid int64, taskID string, taskRowID int64, folderIDs []int64) {
	if s.finishIfCancelled(ctx, uid, taskID, taskRowID) {
		return
	}
	_ = s.tasks.Start(ctx, s.db, taskRowID)
	s.notify(ctx, uid, taskID, "processing", 5, "开始构建", nil)

	client, _, err := s.resolver.Resolve(ctx, uid)
	if err != nil {
		s.failBuild(ctx, taskRowID, taskID, uid, err.Error())
		return
	}

	type cursor map[string]any
	var totalAdded, totalRemoved, foldersProcessed int

	// Folder sync (folders list when unspecified: all of the user's folders).
	folderList := folderIDs
	if len(folderList) == 0 {
		folders, err := client.GetFavorites(ctx)
		if err != nil {
			s.failBuild(ctx, taskRowID, taskID, uid, err.Error())
			return
		}
		for _, f := range folders {
			folderList = append(folderList, f.MediaID)
		}
	}

	for i, mediaID := range folderList {
		if s.finishIfCancelled(ctx, uid, taskID, taskRowID) {
			return
		}
		cursorInfo := cursor{
			"folder_index":   i,
			"total_folders":  len(folderList),
			"current_folder": mediaID,
		}
		s.notify(ctx, uid, taskID, "processing", 10, fmt.Sprintf("同步收藏夹 %d/%d", i+1, len(folderList)), cursorInfo)

		// Resolve folder row (sync creates it when missing).
		synced, err := s.fav.SyncVideos(ctx, uid, mediaID2FolderID(ctx, s.db, uid, mediaID), client)
		if err != nil {
			s.failBuild(ctx, taskRowID, taskID, uid, fmt.Sprintf("收藏夹 %d 同步失败: %v", mediaID, err))
			return
		}
		totalAdded += synced["added"].(int)
		foldersProcessed++

		// Per-video pages → ASR.
		if err := s.buildFolderASR(ctx, uid, mediaID, taskID, client, cursorInfo); err != nil {
			s.failBuild(ctx, taskRowID, taskID, uid, err.Error())
			return
		}

		bili.SleepJitter(ctx, 2000, 5000) // folder pause (parity)
	}
	if s.finishIfCancelled(ctx, uid, taskID, taskRowID) {
		return
	}

	result := repo.MustJSON(map[string]any{
		"folders_processed": foldersProcessed,
		"videos_added":      totalAdded,
		"videos_removed":    totalRemoved,
	})
	_ = s.tasks.Complete(ctx, s.db, taskRowID, result)
	slog.Info("[BUILD] done", "task_id", taskID, "uid", uid, "folders", foldersProcessed)
	s.notify(ctx, uid, taskID, "done", 100, "构建完成", nil)
}

// buildFolderASR walks each video in the folder, resolves its pages via the
// view API, and ensures ASR for every page (publishing page_ready events).
func (s *BuildService) buildFolderASR(ctx context.Context, uid int64, mediaID int64, taskID string, client *bili.Client, cursor map[string]any) error {
	var rows []model.Collection
	if err := s.db.WithContext(ctx).Where("media_id = ?", mediaID).
		Order("id ASC").Find(&rows).Error; err != nil {
		return err
	}
	for vi, row := range rows {
		if err := ctx.Err(); err != nil {
			return err
		}
		cursor["video_index"] = vi
		cursor["total_videos_in_folder"] = len(rows)
		cursor["current_video_title"] = row.Title
		s.notify(ctx, uid, taskID, "processing", 40, fmt.Sprintf("处理视频 %d/%d：%s", vi+1, len(rows), row.Title), cursor)

		// Multi-page resolution: the collection row carries first_cid only;
		// the view API expands to the full page list.
		info, err := client.GetVideoInfo(ctx, row.BvID)
		if err != nil {
			slog.Warn("[BUILD] view failed — skipping video", "bvid", row.BvID, "err", err)
			continue
		}
		pages, _ := info["pages"].([]any)
		if len(pages) == 0 {
			continue
		}
		for pi, p := range pages {
			if err := ctx.Err(); err != nil {
				return err
			}
			page, _ := p.(map[string]any)
			cid := jsonInt64(page["cid"])
			if cid == 0 {
				continue
			}
			pageTitle, _ := page["part"].(string)
			status, err := s.asr.CreateTask(ctx, uid, row.BvID, cid, pi, pageTitle)
			if err != nil {
				slog.Warn("[BUILD] asr create failed", "bvid", row.BvID, "cid", cid, "err", err)
				continue
			}
			// Wait for the page task to finish (the page_ready event has
			// already been published by the pipeline on success).
			if tid, _ := status["task_id"].(string); tid != "" {
				s.waitForPage(ctx, tid)
			}
			if err := ctx.Err(); err != nil {
				return err
			}
			bili.SleepJitter(ctx, s.cfg.Bili.VideoDelayMinMS, s.cfg.Bili.VideoDelayMaxMS)
		}
	}
	return nil
}

func (s *BuildService) waitForPage(ctx context.Context, taskID string) {
	deadline := time.Now().Add(30 * time.Minute)
	for time.Now().Before(deadline) {
		st := s.asr.GetTaskStatus(ctx, taskID)
		if st["status"] == "done" || st["status"] == "failed" {
			return
		}
		select {
		case <-time.After(3 * time.Second):
		case <-ctx.Done():
			return
		}
	}
}

func (s *BuildService) failBuild(ctx context.Context, rowID int64, taskID string, uid int64, msg string) {
	if s.finishIfCancelled(ctx, uid, taskID, rowID) {
		return
	}
	slog.Warn("[BUILD] failed", "task_id", taskID, "uid", uid, "err", msg)
	_ = s.tasks.Fail(ctx, s.db, rowID, msg)
	s.notify(ctx, uid, taskID, "failed", 100, msg, nil)
}

// finishIfCancelled reports whether the flow context was cancelled; when it
// was, it finalizes the task as cancelled (conditional DB update, so a task
// that already finished is never overwritten) and returns true.
func (s *BuildService) finishIfCancelled(ctx context.Context, uid int64, taskID string, rowID int64) bool {
	if ctx.Err() == nil {
		return false
	}
	s.finishCancelled(ctx, uid, taskID, rowID)
	return true
}

// finishCancelled finalizes a build row as cancelled and notifies the mirror /
// event bridge. It uses a non-cancelled context so bookkeeping still lands
// after the flow context is done.
func (s *BuildService) finishCancelled(ctx context.Context, uid int64, taskID string, rowID int64) {
	bg := context.WithoutCancel(ctx)
	row, changed, err := s.tasks.CancelTask(bg, s.db, taskID, time.Now().UTC())
	if err != nil {
		slog.Warn("[BUILD] cancel bookkeeping failed", "task_id", taskID, "err", err)
	}
	if changed && row != nil {
		if s.asr != nil {
			s.asr.setLive(taskID, repo.TaskStatusCancelled, 0, "已取消")
		}
		slog.Info("[BUILD] cancelled", "task_id", taskID, "uid", uid)
		if s.events != nil {
			s.events.Task(bg, events.TaskEvent{TaskID: taskID, TaskType: "build", Status: repo.TaskStatusCancelled, Progress: utils.DerefInt(row.Progress), Message: "已取消"})
		}
	}
}

// Cancel stops a running build (in-process flow) and marks the row cancelled.
// Idempotent: cancelling an already terminal task returns its current state.
func (s *BuildService) Cancel(ctx context.Context, uid int64, taskID string) (map[string]any, error) {
	row, err := s.tasks.GetByTaskID(ctx, s.db, taskID)
	if err != nil {
		return nil, err
	}
	if row == nil || row.TaskType != repo.TaskTypeBuild || (row.UID != nil && *row.UID != uid) {
		return nil, &utils.HTTPError{Status: http.StatusNotFound, Message: "任务不存在"}
	}
	status := utils.DerefStr(row.Status)
	if status == repo.TaskStatusDone || status == repo.TaskStatusFailed || status == repo.TaskStatusCancelled {
		return buildTaskStatus(row, false), nil
	}
	s.flows.Cancel(taskID)
	row, changed, err := s.tasks.CancelTask(context.WithoutCancel(ctx), s.db, taskID, time.Now().UTC())
	if err != nil {
		return nil, err
	}
	if changed && row != nil {
		s.asr.setLive(taskID, repo.TaskStatusCancelled, utils.DerefInt(row.Progress), "已取消")
		slog.Info("[BUILD] cancel requested", "task_id", taskID, "uid", uid)
		if s.events != nil {
			s.events.Task(context.WithoutCancel(ctx), events.TaskEvent{TaskID: taskID, TaskType: "build", Status: repo.TaskStatusCancelled, Progress: utils.DerefInt(row.Progress), Message: "已取消"})
		}
	}
	return buildTaskStatus(row, changed), nil
}

// buildTaskStatus renders the cancel/status wire payload.
func buildTaskStatus(row *model.AsyncTask, changed bool) map[string]any {
	return map[string]any{
		"task_id":   row.TaskID,
		"status":    utils.DerefStr(row.Status),
		"progress":  utils.DerefInt(row.Progress),
		"cancelled": changed || utils.DerefStr(row.Status) == repo.TaskStatusCancelled,
	}
}

func (s *BuildService) notify(ctx context.Context, uid int64, taskID, status string, progress int, msg string, cursor map[string]any) {
	if s.asr != nil {
		s.asr.setLive(taskID, status, progress, msg)
	}
	if s.events == nil {
		return
	}
	s.events.Task(ctx, events.TaskEvent{
		TaskID: taskID, TaskType: "build", Status: status,
		Progress: progress, Message: msg, CurrentStep: cursor,
	})
}

// mediaID2FolderID resolves the folder row id for a bilibili media_id,
// creating the row when missing (parity with _get_or_create_folder).
func mediaID2FolderID(ctx context.Context, db *gorm.DB, uid, mediaID int64) int64 {
	var f model.FavoriteFolder
	err := db.Where("uid = ? AND media_id = ?", uid, mediaID).First(&f).Error
	if err == nil {
		return f.ID
	}
	title := fmt.Sprintf("收藏夹 %d", mediaID)
	row, err := repo.NewFolderRepo().UpsertFolder(ctx, db, uid, mediaID, title, 0, false)
	if err != nil {
		return 0
	}
	return row.ID
}

// ActiveTask returns the user's running build task or null.
func (s *BuildService) ActiveTask(ctx context.Context, uid int64) (map[string]any, error) {
	active, err := s.tasks.FindActiveBuildByUID(ctx, s.db, uid, s.buildStaleBefore())
	if err != nil {
		return nil, err
	}
	if active == nil {
		return map[string]any{"task_id": nil, "status": "none", "progress": 0}, nil
	}
	return map[string]any{"task_id": active.TaskID, "status": utils.DerefStr(active.Status), "progress": utils.DerefInt(active.Progress)}, nil
}

// TaskStatus reads the durable async_tasks row (survives restarts).
func (s *BuildService) TaskStatus(ctx context.Context, uid int64, taskID string) (map[string]any, error) {
	row, err := s.tasks.GetByTaskID(ctx, s.db, taskID)
	if err != nil {
		return nil, err
	}
	if row == nil || (row.UID != nil && *row.UID != uid) {
		return map[string]any{"task_id": taskID, "status": "unknown", "progress": 0, "message": "任务不存在"}, nil
	}
	out := map[string]any{
		"task_id": row.TaskID, "status": utils.DerefStr(row.Status),
		"progress": utils.DerefInt(row.Progress), "error": utils.DerefStr(row.Error),
		"target": jsonRaw(row.Target), "steps": jsonRaw(utils.DerefStr(row.Steps)),
		"result": jsonRaw(utils.DerefStr(row.Result)),
	}
	if row.CompletedAt != nil {
		out["completed_at"] = utils.NaiveUTC(*row.CompletedAt)
	}
	return out, nil
}

func jsonRaw(s string) any {
	if s == "" {
		return nil
	}
	var v any
	if jsonUnmarshal(s, &v) != nil {
		return nil
	}
	return v
}
