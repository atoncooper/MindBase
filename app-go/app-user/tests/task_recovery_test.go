package tests

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"app-user/internal/config"
	"app-user/internal/model/bili"
	"app-user/internal/repo/bili"
	bilirouter "app-user/internal/router/bili"
	biliservice "app-user/internal/service/bili"
	"app-user/internal/utils"

	"github.com/gin-gonic/gin"
	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"
)

const (
	asrTargetBV1xx = "{\"bvid\":\"BV1xx\",\"cid\":100}"
	asrTargetBV1yy = "{\"bvid\":\"BV1yy\",\"cid\":200}"
	asrTargetBV1zz = "{\"bvid\":\"BV1xx\",\"cid\":1}"
)

// ── fixtures ─────────────────────────────────────────────────────────

func newTaskSQLite(t *testing.T) *gorm.DB {
	t.Helper()
	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{
		Logger: logger.Default.LogMode(logger.Silent),
	})
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatalf("sqlite handle: %v", err)
	}
	sqlDB.SetMaxOpenConns(1)
	t.Cleanup(func() { _ = sqlDB.Close() })
	if err := db.AutoMigrate(&model.AsyncTask{}, &model.Video{}, &model.VideoVersion{}); err != nil {
		t.Fatalf("automigrate: %v", err)
	}
	return db
}

func insertTask(t *testing.T, db *gorm.DB, taskID, taskType, status string, updatedAt time.Time, target string) *model.AsyncTask {
	t.Helper()
	uid := int64(7)
	progress := 10
	if target == "" {
		target = "{\"folder_ids\":[]}"
	}
	row := &model.AsyncTask{
		UID: &uid, TaskID: taskID, TaskType: taskType, Target: target,
		Status: &status, Progress: &progress, CreatedAt: updatedAt, UpdatedAt: updatedAt,
	}
	if err := db.Create(row).Error; err != nil {
		t.Fatalf("insert task %s: %v", taskID, err)
	}
	return row
}

func reloadTask(t *testing.T, db *gorm.DB, taskID string) *model.AsyncTask {
	t.Helper()
	row, err := repo.NewTaskRepo().GetByTaskID(context.Background(), db, taskID)
	if err != nil {
		t.Fatalf("reload %s: %v", taskID, err)
	}
	if row == nil {
		t.Fatalf("task %s disappeared", taskID)
	}
	return row
}

func newCancelServices(t *testing.T, db *gorm.DB, flows *biliservice.FlowRegistry) (*biliservice.BuildService, *biliservice.ASRPageService) {
	t.Helper()
	cfg := &config.BiliConfig{}
	cfg.TaskRecovery = config.TaskRecoveryConfig{
		JanitorIntervalSeconds: 60, BuildStaleSeconds: 1800, ASRStaleSeconds: 900,
	}
	asrSvc := biliservice.NewASRPageService(cfg, db, nil, nil, nil, nil, flows)
	buildSvc := biliservice.NewBuildService(cfg, db, nil, asrSvc, nil, nil, flows)
	return buildSvc, asrSvc
}

// TestTaskRecoveryConfigDefaultsAndEnv pins the janitor/reuse cutoffs: the
// documented defaults (60s / 30m / 15m) and the APPBILI__ env overrides.
func TestTaskRecoveryConfigDefaultsAndEnv(t *testing.T) {
	t.Setenv("APPAUTH__RDBMS__URL", "mysql+aiomysql://u:p@h:3306/db_auth")
	t.Setenv("APPSETTINGS__RDBMS__URL", "mysql+aiomysql://u:p@h:3306/db_settings")

	cfg, err := config.Load()
	if err != nil {
		t.Fatalf("load config: %v", err)
	}
	rec := cfg.Bili.TaskRecovery
	if rec.JanitorIntervalSeconds != 60 || rec.BuildStaleSeconds != 1800 || rec.ASRStaleSeconds != 900 || rec.HeartbeatSeconds != 30 {
		t.Fatalf("defaults = %+v, want {60 1800 900 30}", rec)
	}
	if got := rec.HeartbeatInterval(); got != 30*time.Second {
		t.Fatalf("heartbeat interval = %v, want 30s", got)
	}

	t.Setenv("APPBILI__TASK_RECOVERY__JANITOR_INTERVAL_SECONDS", "30")
	t.Setenv("APPBILI__TASK_RECOVERY__BUILD_STALE_SECONDS", "1200")
	t.Setenv("APPBILI__TASK_RECOVERY__ASR_STALE_SECONDS", "600")
	t.Setenv("APPBILI__TASK_RECOVERY__HEARTBEAT_SECONDS", "45")
	cfg, err = config.Load()
	if err != nil {
		t.Fatalf("load config (env): %v", err)
	}
	rec = cfg.Bili.TaskRecovery
	if rec.JanitorIntervalSeconds != 30 || rec.BuildStaleSeconds != 1200 || rec.ASRStaleSeconds != 600 || rec.HeartbeatSeconds != 45 {
		t.Fatalf("env overrides = %+v, want {30 1200 600 45}", rec)
	}
}

// ── janitor ──────────────────────────────────────────────────────────

func TestTaskJanitorRecoversStaleTasks(t *testing.T) {
	db := newTaskSQLite(t)
	now := time.Now().UTC()

	insertTask(t, db, "build-stale", repo.TaskTypeBuild, repo.TaskStatusProcessing, now.Add(-31*time.Minute), "")
	insertTask(t, db, "build-fresh", repo.TaskTypeBuild, repo.TaskStatusProcessing, now.Add(-5*time.Minute), "")
	insertTask(t, db, "asr-stale", repo.TaskTypeASR, repo.TaskStatusPending, now.Add(-16*time.Minute), asrTargetBV1xx)
	insertTask(t, db, "asr-fresh", repo.TaskTypeASR, repo.TaskStatusProcessing, now.Add(-2*time.Minute), asrTargetBV1yy)
	insertTask(t, db, "build-old-done", repo.TaskTypeBuild, repo.TaskStatusDone, now.Add(-2*time.Hour), "")

	janitor := biliservice.NewTaskJanitor(db, nil, config.TaskRecoveryConfig{
		JanitorIntervalSeconds: 60, BuildStaleSeconds: 1800, ASRStaleSeconds: 900,
	}, nil)
	recovered, err := janitor.ScanOnce(context.Background())
	if err != nil {
		t.Fatalf("scan: %v", err)
	}
	if recovered != 2 {
		t.Fatalf("recovered = %d, want 2", recovered)
	}

	for _, want := range []struct {
		id        string
		status    string
		recovered bool
	}{
		{"build-stale", repo.TaskStatusFailed, true},
		{"asr-stale", repo.TaskStatusFailed, true},
		{"build-fresh", repo.TaskStatusProcessing, false},
		{"asr-fresh", repo.TaskStatusProcessing, false},
		{"build-old-done", repo.TaskStatusDone, false},
	} {
		row := reloadTask(t, db, want.id)
		if got := utils.DerefStr(row.Status); got != want.status {
			t.Errorf("%s status = %q, want %q", want.id, got, want.status)
		}
		if want.recovered {
			if got := utils.DerefStr(row.Error); got != repo.StaleRecoveryError {
				t.Errorf("%s error = %q, want %q", want.id, got, repo.StaleRecoveryError)
			}
			if row.CompletedAt == nil {
				t.Errorf("%s: completed_at not stamped", want.id)
			}
		}
	}

	// Idempotent: a second pass finds nothing to recover.
	if recovered, err := janitor.ScanOnce(context.Background()); err != nil || recovered != 0 {
		t.Fatalf("second scan = (%d, %v), want (0, nil)", recovered, err)
	}
}

// ── reuse guards ─────────────────────────────────────────────────────

func TestActiveQueriesExcludeStaleRows(t *testing.T) {
	db := newTaskSQLite(t)
	ctx := context.Background()
	now := time.Now().UTC()
	tasks := repo.NewTaskRepo()

	insertTask(t, db, "build-stale", repo.TaskTypeBuild, repo.TaskStatusProcessing, now.Add(-45*time.Minute), "")
	if active, err := tasks.FindActiveBuildByUID(ctx, db, 7, now.Add(-30*time.Minute)); err != nil {
		t.Fatalf("FindActiveBuildByUID(stale): %v", err)
	} else if active != nil {
		t.Fatalf("stale build %q was reused; want nil", active.TaskID)
	}

	insertTask(t, db, "build-fresh", repo.TaskTypeBuild, repo.TaskStatusPending, now.Add(-time.Minute), "")
	active, err := tasks.FindActiveBuildByUID(ctx, db, 7, now.Add(-30*time.Minute))
	if err != nil {
		t.Fatalf("FindActiveBuildByUID(fresh): %v", err)
	}
	if active == nil || active.TaskID != "build-fresh" {
		t.Fatalf("active build = %+v, want build-fresh", active)
	}

	// ASR live-task lookup: stale row for (BV1xx,100) must be ignored.
	insertTask(t, db, "asr-stale", repo.TaskTypeASR, repo.TaskStatusProcessing, now.Add(-20*time.Minute), asrTargetBV1xx)
	live, err := tasks.FindLiveASRTaskForPage(ctx, db, "BV1xx", 100, now.Add(-15*time.Minute))
	if err != nil {
		t.Fatalf("FindLiveASRTaskForPage(stale): %v", err)
	}
	if live != nil {
		t.Fatalf("stale ASR task %q was reused; want nil", live.TaskID)
	}

	insertTask(t, db, "asr-fresh", repo.TaskTypeASR, repo.TaskStatusProcessing, now.Add(-time.Minute), asrTargetBV1yy)
	live, err = tasks.FindLiveASRTaskForPage(ctx, db, "BV1yy", 200, now.Add(-15*time.Minute))
	if err != nil {
		t.Fatalf("FindLiveASRTaskForPage(fresh): %v", err)
	}
	if live == nil || live.TaskID != "asr-fresh" {
		t.Fatalf("live ASR task = %+v, want asr-fresh", live)
	}
}

// ── cancellation ────────────────────────────────────────────────────

func TestBuildCancelInterruptsFlowAndIsIdempotent(t *testing.T) {
	db := newTaskSQLite(t)
	flows := biliservice.NewFlowRegistry(context.Background())
	buildSvc, _ := newCancelServices(t, db, flows)
	ctx := context.Background()

	insertTask(t, db, "build-1", repo.TaskTypeBuild, repo.TaskStatusProcessing, time.Now().UTC(), "")

	// Simulate the running flow registered by TryStartBuild.
	flowCtx, done := flows.Begin("build-1")
	defer done()

	res, err := buildSvc.Cancel(ctx, 7, "build-1")
	if err != nil {
		t.Fatalf("Cancel: %v", err)
	}
	if got := res["status"]; got != repo.TaskStatusCancelled {
		t.Fatalf("cancel status = %v, want %s", got, repo.TaskStatusCancelled)
	}
	if flowCtx.Err() == nil {
		t.Fatal("in-process flow context was not cancelled")
	}
	if flows.Running("build-1") {
		t.Fatal("flow still registered after cancel")
	}
	if row := reloadTask(t, db, "build-1"); utils.DerefStr(row.Status) != repo.TaskStatusCancelled {
		t.Fatalf("db status = %q, want cancelled", utils.DerefStr(row.Status))
	}

	// Idempotent second call.
	res2, err := buildSvc.Cancel(ctx, 7, "build-1")
	if err != nil {
		t.Fatalf("second Cancel: %v", err)
	}
	if res2["status"] != repo.TaskStatusCancelled {
		t.Fatalf("second cancel status = %v", res2["status"])
	}

	// A late completion from the goroutine must not overwrite the cancelled state.
	row := reloadTask(t, db, "build-1")
	if err := repo.NewTaskRepo().Complete(ctx, db, row.ID, "{}"); err != nil {
		t.Fatalf("Complete after cancel: %v", err)
	}
	if got := utils.DerefStr(reloadTask(t, db, "build-1").Status); got != repo.TaskStatusCancelled {
		t.Fatalf("terminal status overwritten: %q", got)
	}

	insertTask(t, db, "asr-1", repo.TaskTypeASR, repo.TaskStatusProcessing, time.Now().UTC(), asrTargetBV1zz)
	for _, tc := range []struct {
		name   string
		uid    int64
		taskID string
	}{
		{"unknown", 7, "build-missing"},
		{"wrong-owner", 8, "build-1"},
		{"wrong-type", 7, "asr-1"},
	} {
		_, cerr := buildSvc.Cancel(ctx, tc.uid, tc.taskID)
		var herr *utils.HTTPError
		if !errors.As(cerr, &herr) || herr.Status != http.StatusNotFound {
			t.Fatalf("%s: err = %v, want 404 HTTPError", tc.name, cerr)
		}
	}
}

func TestASRCancelInterruptsFlowAndIsIdempotent(t *testing.T) {
	db := newTaskSQLite(t)
	flows := biliservice.NewFlowRegistry(context.Background())
	_, asrSvc := newCancelServices(t, db, flows)
	ctx := context.Background()

	insertTask(t, db, "asr-1", repo.TaskTypeASR, repo.TaskStatusPending, time.Now().UTC(), asrTargetBV1xx)
	flowCtx, done := flows.Begin("asr-1")
	defer done()

	res, err := asrSvc.CancelTask(ctx, 7, "asr-1")
	if err != nil {
		t.Fatalf("CancelTask: %v", err)
	}
	if res["status"] != repo.TaskStatusCancelled {
		t.Fatalf("status = %v", res["status"])
	}
	if flowCtx.Err() == nil {
		t.Fatal("ASR flow context not cancelled")
	}
	if row := reloadTask(t, db, "asr-1"); utils.DerefStr(row.Status) != repo.TaskStatusCancelled {
		t.Fatalf("db status = %q", utils.DerefStr(row.Status))
	}

	if _, err := asrSvc.CancelTask(ctx, 7, "asr-1"); err != nil {
		t.Fatalf("idempotent cancel: %v", err)
	}
	if _, err := asrSvc.CancelTask(ctx, 7, "asr-missing"); err == nil {
		t.Fatal("cancel unknown task: want 404")
	}
}

func TestFlowRegistrySupersedeAndCancel(t *testing.T) {
	reg := biliservice.NewFlowRegistry(context.Background())
	first, doneFirst := reg.Begin("t1")
	defer doneFirst()
	if !reg.Running("t1") {
		t.Fatal("flow not registered")
	}

	second, doneSecond := reg.Begin("t1")
	defer doneSecond()
	if first.Err() == nil {
		t.Fatal("superseded flow was not cancelled")
	}
	if second.Err() != nil {
		t.Fatal("new flow cancelled prematurely")
	}
	if !reg.Cancel("t1") {
		t.Fatal("Cancel returned false for a running flow")
	}
	if second.Err() == nil {
		t.Fatal("Cancel did not cancel the flow")
	}
	if reg.Running("t1") || reg.Cancel("t1") {
		t.Fatal("cancel must be one-shot")
	}
}

// ── janitor vs in-process running flows / heartbeat ─────────────────

func recoveryCfg() config.TaskRecoveryConfig {
	return config.TaskRecoveryConfig{
		JanitorIntervalSeconds: 60, BuildStaleSeconds: 1800, ASRStaleSeconds: 900,
	}
}

// A flow that this process is still running must never be failed by the local
// janitor, even when its updated_at is older than the stale cutoff (the DB
// heartbeat may be briefly delayed). Once the flow is gone, recovery resumes.
func TestJanitorSkipsLocallyRunningTasks(t *testing.T) {
	db := newTaskSQLite(t)
	ctx := context.Background()
	flows := biliservice.NewFlowRegistry(ctx)
	now := time.Now().UTC()

	insertTask(t, db, "build-live", repo.TaskTypeBuild, repo.TaskStatusProcessing, now.Add(-45*time.Minute), "")
	insertTask(t, db, "asr-live", repo.TaskTypeASR, repo.TaskStatusProcessing, now.Add(-20*time.Minute), asrTargetBV1xx)

	// Simulate both flows being executed by this process right now.
	buildCtx, buildDone := flows.Begin("build-live")
	defer buildDone()
	asrCtx, asrDone := flows.Begin("asr-live")
	defer asrDone()

	janitor := biliservice.NewTaskJanitor(db, nil, recoveryCfg(), flows)
	if recovered, err := janitor.ScanOnce(ctx); err != nil || recovered != 0 {
		t.Fatalf("scan with live flows = (%d, %v), want (0, nil)", recovered, err)
	}
	if got := utils.DerefStr(reloadTask(t, db, "build-live").Status); got != repo.TaskStatusProcessing {
		t.Fatalf("live build status = %q, want processing", got)
	}
	if got := utils.DerefStr(reloadTask(t, db, "asr-live").Status); got != repo.TaskStatusProcessing {
		t.Fatalf("live asr status = %q, want processing", got)
	}

	// Flows end (process lost / finished without finishing bookkeeping); the
	// stale rows are now recoverable.
	buildDone()
	asrDone()
	if buildCtx.Err() == nil || asrCtx.Err() == nil {
		t.Fatal("registry flow contexts not cancelled")
	}
	recovered, err := janitor.ScanOnce(ctx)
	if err != nil {
		t.Fatalf("scan after flows ended: %v", err)
	}
	if recovered != 2 {
		t.Fatalf("recovered = %d, want 2", recovered)
	}
	for _, id := range []string{"build-live", "asr-live"} {
		row := reloadTask(t, db, id)
		if utils.DerefStr(row.Status) != repo.TaskStatusFailed || utils.DerefStr(row.Error) != repo.StaleRecoveryError {
			t.Fatalf("%s = (%q, %q), want (failed, %s)", id, utils.DerefStr(row.Status), utils.DerefStr(row.Error), repo.StaleRecoveryError)
		}
	}
}

// Heartbeat keeps a long-running build/asr row fresh: the reuse guard keeps
// returning it and the janitor sees it as alive (no per-tick updated_at write
// from stage checkpoints during a long transcription/build).
func TestHeartbeatKeepsLongTaskNonStale(t *testing.T) {
	db := newTaskSQLite(t)
	ctx := context.Background()
	now := time.Now().UTC()

	staleBuild := insertTask(t, db, "build-long", repo.TaskTypeBuild, repo.TaskStatusProcessing, now.Add(-40*time.Minute), "")
	insertTask(t, db, "asr-long", repo.TaskTypeASR, repo.TaskStatusProcessing, now.Add(-20*time.Minute), asrTargetBV1xx)

	hb := biliservice.NewTaskHeartbeat(db, 15*time.Millisecond)
	hbCtx, hbCancel := context.WithCancel(ctx)
	defer hbCancel()
	stopBuild := hb.Start(hbCtx, staleBuild.ID)
	defer stopBuild()

	waitFresh(t, db, "build-long", staleBuild.UpdatedAt)
	asrRow := reloadTask(t, db, "asr-long")
	stopASR := hb.Start(hbCtx, asrRow.ID)
	defer stopASR()
	waitFresh(t, db, "asr-long", asrRow.UpdatedAt)

	// Reuse guards must see both rows as active despite the old stage stamps.
	tasks := repo.NewTaskRepo()
	active, err := tasks.FindActiveBuildByUID(ctx, db, 7, now.Add(-30*time.Minute))
	if err != nil || active == nil || active.TaskID != "build-long" {
		t.Fatalf("active build = %+v, %v; want build-long", active, err)
	}
	live, err := tasks.FindLiveASRTaskForPage(ctx, db, "BV1xx", 100, now.Add(-15*time.Minute))
	if err != nil || live == nil || live.TaskID != "asr-long" {
		t.Fatalf("live asr = %+v, %v; want asr-long", live, err)
	}

	// Even without a registry entry, the fresh heartbeat protects the rows.
	janitor := biliservice.NewTaskJanitor(db, nil, recoveryCfg(), nil)
	if recovered, err := janitor.ScanOnce(ctx); err != nil || recovered != 0 {
		t.Fatalf("janitor scan = (%d, %v), want (0, nil)", recovered, err)
	}

	// stop() waits for the goroutine: no further updated_at writes may happen.
	stopBuild()
	stopASR()
	before := reloadTask(t, db, "build-long").UpdatedAt
	time.Sleep(80 * time.Millisecond)
	after := reloadTask(t, db, "build-long").UpdatedAt
	if !after.Equal(before) {
		t.Fatalf("heartbeat wrote after stop: %v -> %v", before, after)
	}
}

// The actual reuse hazard: without a heartbeat a >30m-old build row looks
// stale and TryStartBuild would create a second concurrent build. With the
// heartbeat the same call reuses the running task and no second row appears.
func TestBuildReuseWithHeartbeat(t *testing.T) {
	db := newTaskSQLite(t)
	ctx := context.Background()
	cfg := &config.BiliConfig{}
	cfg.TaskRecovery = recoveryCfg()
	flows := biliservice.NewFlowRegistry(ctx)
	buildSvc := biliservice.NewBuildService(cfg, db, nil, nil, nil, nil, flows)

	row := insertTask(t, db, "build-running", repo.TaskTypeBuild, repo.TaskStatusProcessing, time.Now().UTC().Add(-40*time.Minute), "")
	hb := biliservice.NewTaskHeartbeat(db, 15*time.Millisecond)
	stop := hb.Start(ctx, row.ID)
	defer stop()
	waitFresh(t, db, "build-running", row.UpdatedAt)

	res, err := buildSvc.TryStartBuild(ctx, 7, nil)
	if err != nil {
		t.Fatalf("TryStartBuild: %v", err)
	}
	if res["reused"] != true || res["task_id"] != "build-running" {
		t.Fatalf("TryStartBuild = %+v, want reused build-running", res)
	}
	var count int64
	if err := db.Model(&model.AsyncTask{}).Where("task_type = ?", repo.TaskTypeBuild).Count(&count).Error; err != nil {
		t.Fatalf("count builds: %v", err)
	}
	if count != 1 {
		t.Fatalf("build rows = %d, want 1 (no concurrent second build)", count)
	}
}

// waitFresh polls until taskID.updated_at is strictly newer than old.
func waitFresh(t *testing.T, db *gorm.DB, taskID string, old time.Time) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for {
		if reloadTask(t, db, taskID).UpdatedAt.After(old) {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("heartbeat did not refresh %s within 3s", taskID)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// ── router ──────────────────────────────────────────────────────────

func TestCancelEndpoints(t *testing.T) {
	gin.SetMode(gin.TestMode)
	db := newTaskSQLite(t)
	flows := biliservice.NewFlowRegistry(context.Background())
	buildSvc, asrSvc := newCancelServices(t, db, flows)
	engine := bilirouter.New(bilirouter.Deps{Cfg: &config.BiliConfig{}, Build: buildSvc, ASR: asrSvc})

	insertTask(t, db, "build-route", repo.TaskTypeBuild, repo.TaskStatusProcessing, time.Now().UTC(), "")
	insertTask(t, db, "asr-route", repo.TaskTypeASR, repo.TaskStatusPending, time.Now().UTC(), asrTargetBV1zz)

	cases := []struct {
		name   string
		path   string
		uid    string
		status int
		want   string
	}{
		{"build cancel", "/knowledge/build/tasks/build-route/cancel", "7", http.StatusOK, repo.TaskStatusCancelled},
		{"build cancel no auth", "/knowledge/build/tasks/build-route/cancel", "", http.StatusUnauthorized, ""},
		{"asr cancel", "/asr/tasks/asr-route/cancel", "7", http.StatusOK, repo.TaskStatusCancelled},
		{"asr cancel unknown", "/asr/tasks/asr-missing/cancel", "7", http.StatusNotFound, ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodPost, tc.path, nil)
			if tc.uid != "" {
				req.Header.Set("X-Uid", tc.uid)
			}
			w := httptest.NewRecorder()
			engine.ServeHTTP(w, req)
			if w.Code != tc.status {
				t.Fatalf("%s: status = %d, want %d (body %s)", tc.path, w.Code, tc.status, w.Body.String())
			}
			if tc.want != "" {
				var body map[string]any
				if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
					t.Fatalf("decode body: %v", err)
				}
				if body["status"] != tc.want {
					t.Fatalf("body status = %v, want %q", body["status"], tc.want)
				}
				raw, _ := json.Marshal(body)
				if !strings.Contains(string(raw), "cancelled") {
					t.Fatalf("cancel body missing cancelled flag: %s", raw)
				}
			}
		})
	}
	_ = asrSvc
}
