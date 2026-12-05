// ASRPageService — per-page ASR orchestration and state machine. Port of
// app/services/asr_page_service.py (the task store is async_tasks instead of
// the Python in-memory dict — crash-safe). RED LINE: never touch the
// vectorized*/kg* columns; failure always leaves is_processed=false so MySQL
// can never claim content the Mongo body does not hold.
package service

import (
	"app-user/internal/utils"
	"context"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"app-user/internal/bili/asr"
	"app-user/internal/bili/bili"
	"app-user/internal/bili/events"
	"app-user/internal/config"
	"app-user/internal/model/bili"
	"app-user/internal/repo/bili"

	"gorm.io/gorm"
)

type ASRPageService struct {
	cfg         *config.BiliConfig
	db          *gorm.DB
	videos      *repo.VideoRepo
	versions    *repo.VideoVersionRepo
	tasks       *repo.TaskRepo
	content     *repo.ASRContentRepo
	transcriber *asr.Transcriber
	events      EventPublisher
	resolver    Resolver

	// in-memory progress mirror for fast /asr/status reads (async_tasks is
	// the durable store; the mirror only accelerates polling).
	mu   sync.RWMutex
	live map[string]*liveTask

	// flows tracks the cancellable context of the running goroutine per task id
	// so the HTTP cancel endpoint can interrupt it (see registry.go).
	flows *FlowRegistry
	// heartbeat refreshes async_tasks.updated_at while a page is transcribed so
	// a long (up to 10 min) ASR never looks stale to the reuse guard/janitor.
	heartbeat *TaskHeartbeat
}

type liveTask struct {
	status   string
	progress int
	message  string
	at       time.Time // 写入时刻，用于有界清理（见 setLive）
}

// live mirror bounds. async_tasks is the durable store; this map is only a
// process-memory accelerator for /asr|/build status polling, so it must stay
// bounded on long-lived processes (otherwise every task ever served leaks a
// map entry).
const (
	liveMaxEntries = 5000
	liveTTL        = 10 * time.Minute
)

// EventPublisher is the Redis event surface (implemented by events.Publisher).
type EventPublisher interface {
	Task(ctx context.Context, ev events.TaskEvent)
	PageReady(ctx context.Context, ev events.PageReadyEvent)
}

func NewASRPageService(cfg *config.BiliConfig, db *gorm.DB, content *repo.ASRContentRepo,
	transcriber *asr.Transcriber, events EventPublisher, resolver Resolver, flows *FlowRegistry) *ASRPageService {
	if flows == nil {
		flows = NewFlowRegistry(context.Background())
	}
	heartbeatInterval := 30 * time.Second
	if cfg != nil {
		heartbeatInterval = cfg.TaskRecovery.HeartbeatInterval()
	}
	return &ASRPageService{
		cfg: cfg, db: db,
		videos: repo.NewVideoRepo(), versions: repo.NewVideoVersionRepo(),
		tasks: repo.NewTaskRepo(), content: content, transcriber: transcriber,
		events: events, resolver: resolver, live: map[string]*liveTask{}, flows: flows,
		heartbeat: NewTaskHeartbeat(db, heartbeatInterval),
	}
}

// asrStaleBefore is the reuse cutoff for ASR tasks (janitor zombie guard).
func (s *ASRPageService) asrStaleBefore() time.Time {
	secs := 900
	if s.cfg != nil && s.cfg.TaskRecovery.ASRStaleSeconds > 0 {
		secs = s.cfg.TaskRecovery.ASRStaleSeconds
	}
	return time.Now().UTC().Add(-time.Duration(secs) * time.Second)
}

func (s *ASRPageService) setLive(taskID, status string, progress int, msg string) {
	now := time.Now()
	s.mu.Lock()
	defer s.mu.Unlock()
	s.live[taskID] = &liveTask{status: status, progress: progress, message: msg, at: now}
	if len(s.live) <= liveMaxEntries {
		return
	}
	// Over the cap: drop entries older than liveTTL first ...
	cutoff := now.Add(-liveTTL)
	for id, lv := range s.live {
		if lv.at.Before(cutoff) {
			delete(s.live, id)
		}
	}
	// ... then, if a burst of fresh tasks still leaves us over the cap, evict
	// the oldest entries so the mirror can never exceed liveMaxEntries.
	if overflow := len(s.live) - liveMaxEntries; overflow > 0 {
		type entry struct {
			id string
			at time.Time
		}
		entries := make([]entry, 0, len(s.live))
		for id, lv := range s.live {
			entries = append(entries, entry{id: id, at: lv.at})
		}
		sort.Slice(entries, func(i, j int) bool { return entries[i].at.Before(entries[j].at) })
		for i := 0; i < overflow && i < len(entries); i++ {
			delete(s.live, entries[i].id)
		}
	}
}

// CreateTask is idempotent: processed pages return done immediately;
// an existing pending/processing task is reused.
func (s *ASRPageService) CreateTask(ctx context.Context, uid int64, bvid string, cid int64, pageIndex int, pageTitle string) (map[string]any, error) {
	existing, err := s.videos.GetByBvidCid(ctx, s.db, bvid, cid)
	if err != nil {
		return nil, err
	}
	if existing != nil && existing.IsProcessed != nil && *existing.IsProcessed {
		return map[string]any{"task_id": "", "status": "done", "progress": 100, "message": "已处理", "reused": true}, nil
	}

	// Any live task for this page (async_tasks + mirror)? Stale rows are
	// ignored: a crashed task must not be reused before the janitor fails it.
	if existing != nil {
		live, lerr := s.tasks.FindLiveASRTaskForPage(ctx, s.db, bvid, cid, s.asrStaleBefore())
		if lerr != nil {
			return nil, lerr
		}
		if live != nil {
			return map[string]any{"task_id": live.TaskID, "status": utils.DerefStr(live.Status), "progress": utils.DerefInt(live.Progress), "message": "任务进行中", "reused": true}, nil
		}
	}

	if existing == nil {
		pt := pageTitle
		fv := false
		ver := 1
		row := &model.Video{BvID: bvid, CID: cid, PageIndex: pageIndex, PageTitle: &pt, IsProcessed: &fv, Version: &ver}
		if err := s.videos.Create(ctx, s.db, row); err != nil {
			return nil, err
		}
		existing = row
	}

	taskID := "asr-" + utils.NewTaskID()
	target := repo.MustJSON(map[string]any{"bvid": bvid, "cid": cid, "page_index": pageIndex})
	uidCopy := uid
	task, err := s.tasks.Create(ctx, s.db, &uidCopy, taskID, "asr", target)
	if err != nil {
		return nil, err
	}
	s.setLive(taskID, "pending", 0, "排队中")

	// Background processing (strong reference — the goroutine owns the flow).
	// task.ID (the async_tasks primary key) is handed over directly so every
	// progress/complete/fail UPDATE is a primary-key write instead of a
	// task_id lookup + UPDATE. The flow context is registered so the cancel
	// endpoint can interrupt it.
	flowCtx, done := s.flows.Begin(taskID)
	stopHeartbeat := s.heartbeat.Start(flowCtx, task.ID)
	go func() {
		defer done()
		defer stopHeartbeat()
		s.ProcessPage(flowCtx, uid, taskID, task.ID, existing.ID, bvid, cid, pageIndex)
	}()

	return map[string]any{"task_id": taskID, "status": "pending", "progress": 0, "message": "已创建", "reused": false}, nil
}

// ProcessPage runs the full pipeline: progress 10 获取音频 → 25 下载 → 55 ASR
// → 85 落库 → 100 done. Failures mark the task failed and force
// is_processed=false.
func (s *ASRPageService) ProcessPage(ctx context.Context, uid int64, taskID string, taskRowID, videoRowID int64, bvid string, cid int64, pageIndex int) {
	if s.finishIfCancelled(ctx, taskID, taskRowID, videoRowID) {
		return
	}
	client, _, err := s.resolver.Resolve(ctx, uid)
	if err != nil {
		s.failTask(ctx, taskID, taskRowID, videoRowID, err.Error())
		return
	}

	step := func(progress int, msg string) {
		s.setLive(taskID, "processing", progress, msg)
		_ = s.tasks.UpdateProgress(ctx, s.db, taskRowID, progress, "", "")
		if s.events != nil {
			s.events.Task(ctx, events.TaskEvent{TaskID: taskID, TaskType: "asr", Status: "processing", Progress: progress, Message: msg})
		}
	}

	if s.finishIfCancelled(ctx, taskID, taskRowID, videoRowID) {
		return
	}
	step(10, "获取音频信息")
	audioURL := client.GetAudioURL(ctx, bvid, cid)
	if s.finishIfCancelled(ctx, taskID, taskRowID, videoRowID) {
		return
	}
	if audioURL == "" {
		s.failTask(ctx, taskID, taskRowID, videoRowID, "无法获取音频流地址")
		return
	}

	var (
		text  string
		tmp   = filepath.Join(s.cfg.ASR.TmpDir, fmt.Sprintf("%s_%d_%d", bvid, cid, time.Now().UnixMilli()))
		files []string
	)
	defer func() {
		for _, f := range files {
			_ = os.Remove(f)
		}
	}()
	_ = asr.EnsureTmpDir(s.cfg.ASR.TmpDir)

	step(25, "下载音频")
	// 本地下载优先：把 B 站 CDN 的 m4s 音频 URL 直接交给 DashScope 抓取不可靠 ——
	// 其抓取器无 Referer/B 站 Cookie，CDN 可能拒绝，且 DASH 音频分段在抓取侧
	// 常解封装失败，产出的转写为空（实测「ASR 结果过短或为空」）。本地下载带
	// 完整 Cookie/UA，ffmpeg 转 wav 后经 DashScope 临时 OSS 上传，质量稳定；
	// URL 直传仅作网络失败时的兜底。CDN 握手偶发超时（海外镜像/代理出口），
	// 下载失败重试 2 次（1.5s/3s 退避）。
	local := tmp + ".m4s"
	ok, derr := client.DownloadAudioToFile(ctx, audioURL, local)
	for attempt := 1; (derr != nil || !ok) && attempt <= 2; attempt++ {
		slog.Warn("[ASR] audio download retry", "attempt", attempt, "err", derr)
		select {
		case <-time.After(time.Duration(1500*attempt) * time.Millisecond):
		case <-ctx.Done():
			s.failTask(ctx, taskID, taskRowID, videoRowID, "下载音频取消")
			return
		}
		ok, derr = client.DownloadAudioToFile(ctx, audioURL, local)
	}
	files = append(files, local)
	downloaded := derr == nil && ok
	if downloaded {
		if st, _ := os.Stat(local); st == nil || st.Size() < 1024 {
			downloaded = false
		}
	}

	if s.finishIfCancelled(ctx, taskID, taskRowID, videoRowID) {
		return
	}
	if downloaded {
		if st, serr := os.Stat(local); serr == nil {
			slog.Info("[ASR][DEBUG] downloaded", "size", st.Size())
		}
		step(40, "音频预处理")
		wav := tmp + ".wav"
		if terr := asr.TranscodeToWav(ctx, local, wav); terr != nil {
			s.failTask(ctx, taskID, taskRowID, videoRowID, fmt.Sprintf("音频转码失败: %v", terr))
			return
		}
		files = append(files, wav)
		if s.finishIfCancelled(ctx, taskID, taskRowID, videoRowID) {
			return
		}

		step(55, "Running ASR")
		chunkSeconds := 1200
		chunks, serr := asr.SplitWav(ctx, wav, s.cfg.ASR.TmpDir, chunkSeconds)
		if serr == nil && len(chunks) > 1 {
			for _, ch := range chunks {
				files = append(files, ch)
			}
			text = s.transcribeChunks(ctx, chunks)
		} else {
			text, err = s.transcriber.TranscribeLocal(ctx, wav)
			slog.Info("[ASR][DEBUG] local transcription", "text_len", len([]rune(text)), "err", err)
			if err != nil {
				text = ""
			}
		}
	} else {
		slog.Info("[ASR][DEBUG] local download failed — falling back to URL transcription", "derr", derr)
		// 本地下载失败（网络）→ 回退：URL 直传给 DashScope 抓取
		if derr != nil {
			s.failTask(ctx, taskID, taskRowID, videoRowID, fmt.Sprintf("下载音频失败: %v", derr))
			return
		}
		if asr.ProbeAudioURL(ctx, nil, audioURL) {
			text, err = s.transcriber.TranscribeURL(ctx, audioURL)
			slog.Info("[ASR][DEBUG] url transcription", "text_len", len([]rune(text)), "err", err)
			if err != nil {
				s.failTask(ctx, taskID, taskRowID, videoRowID, fmt.Sprintf("转写失败: %v", err))
				return
			}
		} else {
			s.failTask(ctx, taskID, taskRowID, videoRowID, "无法获取音频流地址")
			return
		}
	}

	if s.finishIfCancelled(ctx, taskID, taskRowID, videoRowID) {
		return
	}
	if strings.TrimSpace(text) == "" || len([]rune(strings.TrimSpace(text))) < s.cfg.ASR.MinTextChars {
		s.failTask(ctx, taskID, taskRowID, videoRowID, "ASR 结果过短或为空")
		return
	}

	if s.finishIfCancelled(ctx, taskID, taskRowID, videoRowID) {
		return
	}
	step(85, "写入数据库")
	row, err := s.videos.GetByBvidCid(ctx, s.db, bvid, cid)
	if err != nil || row == nil {
		s.failTask(ctx, taskID, taskRowID, videoRowID, fmt.Sprintf("video row lost: %v", err))
		return
	}
	prevVersion := 1
	if row.Version != nil {
		prevVersion = *row.Version
	}
	newVersion := prevVersion + 1
	pageTitle := ""
	if row.PageTitle != nil {
		pageTitle = *row.PageTitle
	}
	if _, err := s.content.SaveASR(ctx, &repo.ASRDoc{
		VideoID: bili.BVToAV(bvid), BvID: bvid, CID: cid, PageIndex: pageIndex,
		PageTitle: pageTitle, Content: text, ContentSource: "asr", Version: 1,
	}); err != nil {
		s.failTask(ctx, taskID, taskRowID, videoRowID, fmt.Sprintf("写入 Mongo 失败: %v", err))
		return
	}
	if err := s.versions.InsertLatest(ctx, s.db, bvid, cid, pageIndex, newVersion, "asr"); err != nil {
		s.failTask(ctx, taskID, taskRowID, videoRowID, fmt.Sprintf("写入版本失败: %v", err))
		return
	}
	if s.finishIfCancelled(ctx, taskID, taskRowID, videoRowID) {
		return
	}
	if err := s.videos.MarkProcessed(ctx, s.db, row.ID, prevVersion); err != nil {
		s.failTask(ctx, taskID, taskRowID, videoRowID, fmt.Sprintf("更新状态失败: %v", err))
		return
	}

	s.setLive(taskID, "done", 100, "完成")
	_ = s.tasks.Complete(ctx, s.db, taskRowID, repo.MustJSON(map[string]any{"bvid": bvid, "cid": cid, "version": newVersion}))
	slog.Info("[ASR] page done", "bvid", bvid, "cid", cid, "version", newVersion, "task_id", taskID)
	if s.events != nil {
		s.events.Task(ctx, events.TaskEvent{TaskID: taskID, TaskType: "asr", Status: "done", Progress: 100, Message: "完成"})
		s.events.PageReady(ctx, events.PageReadyEvent{UID: uid, BvID: bvid, CID: cid, Version: newVersion, TaskID: taskID})
	}
}

// transcribeChunks runs chunk transcriptions with bounded parallelism,
// preserving order; failed chunks are skipped (parity with the Python
// chunked path).
func (s *ASRPageService) transcribeChunks(ctx context.Context, chunks []string) string {
	conc := s.cfg.ASR.ChunkConcurrency
	if conc < 1 {
		conc = 3
	}
	results := make([]string, len(chunks))
	sem := make(chan struct{}, conc)
	var wg sync.WaitGroup
	for i, chunk := range chunks {
		wg.Add(1)
		go func(i int, chunk string) {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()
			text, err := s.transcriber.TranscribeLocal(ctx, chunk)
			if err == nil {
				results[i] = text
			}
		}(i, chunk)
	}
	wg.Wait()
	return strings.Join(results, "\n")
}

func (s *ASRPageService) failTask(ctx context.Context, taskID string, taskRowID, videoRowID int64, msg string) {
	if s.finishIfCancelled(ctx, taskID, taskRowID, videoRowID) {
		return
	}
	slog.Warn("[ASR] page failed", "task_id", taskID, "video_row", videoRowID, "err", msg)
	s.setLive(taskID, "failed", 100, msg)
	if videoRowID > 0 {
		_ = s.videos.MarkUnprocessed(ctx, s.db, videoRowID)
	}
	_ = s.tasks.Fail(ctx, s.db, taskRowID, msg)
	if s.events != nil {
		s.events.Task(ctx, events.TaskEvent{TaskID: taskID, TaskType: "asr", Status: "failed", Progress: 100, Message: msg})
	}
}

// finishIfCancelled reports whether the flow context was cancelled and, if so,
// finalizes the row as cancelled (idempotent; never overwrites a final row).
func (s *ASRPageService) finishIfCancelled(ctx context.Context, taskID string, taskRowID, videoRowID int64) bool {
	if ctx.Err() == nil {
		return false
	}
	s.finishCancelled(ctx, taskID, taskRowID)
	return true
}

// finishCancelled finalizes an ASR task as cancelled. Bookkeeping uses a
// non-cancelled context so the DB update still lands after ctx is done.
func (s *ASRPageService) finishCancelled(ctx context.Context, taskID string, taskRowID int64) {
	bg := context.WithoutCancel(ctx)
	row, changed, err := s.tasks.CancelTask(bg, s.db, taskID, time.Now().UTC())
	if err != nil {
		slog.Warn("[ASR] cancel bookkeeping failed", "task_id", taskID, "err", err)
	}
	if changed && row != nil {
		s.setLive(taskID, repo.TaskStatusCancelled, 0, "已取消")
		slog.Info("[ASR] cancelled", "task_id", taskID)
		if s.events != nil {
			s.events.Task(bg, events.TaskEvent{TaskID: taskID, TaskType: "asr", Status: repo.TaskStatusCancelled, Progress: utils.DerefInt(row.Progress), Message: "已取消"})
		}
	}
}

// CancelTask stops a running ASR flow and marks the row cancelled. Idempotent:
// a terminal task returns its current state.
func (s *ASRPageService) CancelTask(ctx context.Context, uid int64, taskID string) (map[string]any, error) {
	row, err := s.tasks.GetByTaskID(ctx, s.db, taskID)
	if err != nil {
		return nil, err
	}
	if row == nil || row.TaskType != repo.TaskTypeASR || (row.UID != nil && *row.UID != uid) {
		return nil, &utils.HTTPError{Status: http.StatusNotFound, Message: "任务不存在"}
	}
	status := utils.DerefStr(row.Status)
	if status == repo.TaskStatusDone || status == repo.TaskStatusFailed || status == repo.TaskStatusCancelled {
		return asrTaskStatus(row, false), nil
	}
	s.flows.Cancel(taskID)
	row, changed, err := s.tasks.CancelTask(context.WithoutCancel(ctx), s.db, taskID, time.Now().UTC())
	if err != nil {
		return nil, err
	}
	if changed && row != nil {
		s.setLive(taskID, repo.TaskStatusCancelled, utils.DerefInt(row.Progress), "已取消")
		slog.Info("[ASR] cancel requested", "task_id", taskID, "uid", uid)
		if s.events != nil {
			s.events.Task(context.WithoutCancel(ctx), events.TaskEvent{TaskID: taskID, TaskType: "asr", Status: repo.TaskStatusCancelled, Progress: utils.DerefInt(row.Progress), Message: "已取消"})
		}
	}
	return asrTaskStatus(row, changed), nil
}

// asrTaskStatus renders the cancel/status wire payload.
func asrTaskStatus(row *model.AsyncTask, changed bool) map[string]any {
	return map[string]any{
		"task_id":   row.TaskID,
		"status":    utils.DerefStr(row.Status),
		"progress":  utils.DerefInt(row.Progress),
		"cancelled": changed || utils.DerefStr(row.Status) == repo.TaskStatusCancelled,
	}
}

// GetContent — MongoDB first, MySQL fallback (parity with get_content).
func (s *ASRPageService) GetContent(ctx context.Context, bvid string, cid int64) (map[string]any, error) {
	out := map[string]any{"exists": false}
	row, err := s.videos.GetByBvidCid(ctx, s.db, bvid, cid)
	if err != nil {
		return nil, err
	}
	if row == nil {
		return out, nil
	}
	out["exists"] = true
	out["bvid"] = bvid
	out["cid"] = cid
	out["page_index"] = row.PageIndex
	out["page_title"] = utils.DerefStr(row.PageTitle)
	out["content_source"] = utils.DerefStr(row.ContentSource)
	out["version"] = utils.DerefInt(row.Version)
	out["is_processed"] = utils.DerefBool(row.IsProcessed)
	out["content"] = ""
	if row.IsProcessed != nil && *row.IsProcessed {
		if doc, merr := s.content.GetLatest(ctx, bvid, cid); merr == nil && doc != nil {
			out["content"] = doc.Content
			out["content_source"] = doc.ContentSource
			out["version"] = doc.Version
		}
	}
	return out, nil
}

// UpdateContent overwrites content as user_edit (no version bump).
func (s *ASRPageService) UpdateContent(ctx context.Context, bvid string, cid int64, pageIndex int, content string) error {
	row, err := s.videos.GetByBvidCid(ctx, s.db, bvid, cid)
	if err != nil {
		return err
	}
	if row == nil {
		return fmt.Errorf("video page not found")
	}
	pageTitle := utils.DerefStr(row.PageTitle)
	if err := s.content.UpsertContent(ctx, &repo.ASRDoc{
		BvID: bvid, CID: cid, PageIndex: pageIndex, PageTitle: pageTitle,
		Content: content, ContentSource: "user_edit", Version: 1,
	}); err != nil {
		return err
	}
	return s.videos.MarkUserEdit(ctx, s.db, row.ID)
}

// ReASR snapshots the old version, resets state and starts a new task.
func (s *ASRPageService) ReASR(ctx context.Context, uid int64, bvid string, pageIndex int) (map[string]any, error) {
	row, err := s.videos.GetByBvidIndex(ctx, s.db, bvid, pageIndex)
	if err != nil {
		return nil, err
	}
	if row == nil {
		return nil, &utils.HTTPError{Status: http.StatusNotFound, Message: "video page not found"}
	}
	prevVersion := 1
	if row.Version != nil {
		prevVersion = *row.Version
	}
	if err := s.versions.InsertLatest(ctx, s.db, bvid, row.CID, row.PageIndex, prevVersion, utils.DerefStr(row.ContentSource)); err != nil {
		return nil, err
	}
	if err := s.videos.MarkUnprocessed(ctx, s.db, row.ID); err != nil {
		return nil, err
	}
	if err := s.db.WithContext(ctx).Model(&model.Video{}).Where("id = ?", row.ID).
		Update("version", prevVersion+1).Error; err != nil {
		return nil, err
	}
	return s.CreateTask(ctx, uid, bvid, row.CID, row.PageIndex, utils.DerefStr(row.PageTitle))
}

// GetTaskStatus reads the fast in-memory mirror first, then the durable
// async_tasks row (survives restarts and shows cancelled/stale-recovered rows).
func (s *ASRPageService) GetTaskStatus(ctx context.Context, taskID string) map[string]any {
	s.mu.RLock()
	lv := s.live[taskID]
	s.mu.RUnlock()
	if lv != nil {
		return map[string]any{"task_id": taskID, "status": lv.status, "progress": lv.progress, "message": lv.message}
	}
	if row, err := s.tasks.GetByTaskID(ctx, s.db, taskID); err == nil && row != nil {
		return map[string]any{
			"task_id": taskID, "status": utils.DerefStr(row.Status),
			"progress": utils.DerefInt(row.Progress), "message": utils.DerefStr(row.Error),
		}
	}
	return map[string]any{"task_id": taskID, "status": "unknown", "progress": 0, "message": "任务不存在或已过期"}
}

// ListVersions merges Mongo docs with MySQL rows (Mongo first).
func (s *ASRPageService) ListVersions(ctx context.Context, bvid string, cid int64) ([]map[string]any, error) {
	docs, err := s.content.ListVersions(ctx, bvid, cid, 100)
	if err != nil {
		return nil, err
	}
	out := make([]map[string]any, 0, len(docs))
	for _, d := range docs {
		preview := d.Content
		if len([]rune(preview)) > 100 {
			preview = string([]rune(preview)[:100]) + "…"
		}
		out = append(out, map[string]any{
			"version":         d.Version,
			"content_source":  d.ContentSource,
			"content_preview": preview,
			"is_latest":       d.IsLatest,
			"created_at":      utils.NaiveUTC(d.CreatedAt),
		})
	}
	return out, nil
}
