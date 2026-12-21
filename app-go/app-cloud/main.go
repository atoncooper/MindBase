// app-cloud entrypoint: load config, init MySQL + MinIO + Mongo + Redis,
// start the trash sweeper and the Gin HTTP server, graceful shutdown.
//
// Cloud drive service: chunked uploads, folders, storage quotas, sharing,
// trash, and the Go-native document pipeline. Run from project root:
// go run ./app-go/app-cloud
package main

import (
	"context"
	"crypto/tls"
	_ "embed" // embed default.yaml via //go:embed below
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	_ "time/tzdata" // embed IANA tz database so Asia/Shanghai works in distroless

	"app-cloud/internal/clients/appts"
	"app-cloud/internal/config"
	"app-cloud/internal/infra/cache/factory"
	"app-cloud/internal/infra/db"
	"app-cloud/internal/infra/minio"
	"app-cloud/internal/infra/mongostore"
	"app-cloud/internal/joblock"
	"app-cloud/internal/logger"
	"app-cloud/internal/model"
	pipelinepkg "app-cloud/internal/pipeline"
	"app-cloud/internal/repo"
	"app-cloud/internal/router"
	"app-cloud/internal/service"

	"github.com/redis/go-redis/v9"
)

//go:embed default.yaml
var defaultYAML []byte

func main() {
	cfg, err := config.Load(defaultYAML)
	if err != nil {
		fmt.Fprintf(os.Stderr, "load config: %v\n", err)
		os.Exit(1)
	}

	logLevel := cfg.Log.Level
	if logLevel == "" {
		logLevel = "info"
	}
	if cfg.App.Debug && logLevel == "info" {
		logLevel = "debug"
	}
	logger.Init(logger.Options{
		Level:  logLevel,
		Format: cfg.Log.Format,
		Output: cfg.Log.Output,
		File: logger.FileOptions{
			Path:       cfg.Log.File.Path,
			MaxSize:    cfg.Log.File.MaxSize,
			MaxBackups: cfg.Log.File.MaxBackups,
			MaxAge:     cfg.Log.File.MaxAge,
			Compress:   cfg.Log.File.Compress,
		},
	})
	scheme := "http"
	if cfg.Server.TLS.Enabled {
		scheme = "https"
	}
	slog.Info("app-cloud starting", "port", cfg.Server.Port, "scheme", scheme, "tz", cfg.Timezone)

	if err := config.Validate(cfg); err != nil {
		slog.Error("config validation failed", "err", err)
		os.Exit(1)
	}

	// MySQL — shared mind_base database; schema ownership via db.Migrate below.
	if err := db.Init(cfg.RDBMS.URL, cfg.RDBMS.MaxOpenConns, cfg.RDBMS.MaxIdleConns,
		cfg.RDBMS.ConnMaxLifetime, cfg.App.Debug); err != nil {
		slog.Error("init mysql failed", "err", err)
		os.Exit(1)
	}
	defer db.Close()
	if err := db.Migrate(); err != nil {
		slog.Error("db migrate failed", "err", err)
		os.Exit(1)
	}

	// MinIO — same bucket/keys as the Python backend (zero data migration).
	mc, err := minio.New(&cfg.Minio)
	if err != nil {
		slog.Error("init minio failed", "err", err)
		os.Exit(1)
	}
	ctx := context.Background()
	if err := mc.EnsureBucket(ctx); err != nil {
		slog.Error("ensure bucket failed", "err", err)
		os.Exit(1)
	}
	slog.Info("[MINIO] init OK", "bucket", cfg.Minio.Bucket)
	if err := mc.EnsureBucketNotification(ctx); err != nil {
		slog.Warn("[MINIO] bucket notification rule not installed (webhook settlement disabled)", "err", err)
	} else if cfg.Minio.WebhookARN != "" {
		slog.Info("[MINIO] upload settlement webhook rule installed", "arn", cfg.Minio.WebhookARN)
	}

	// Redis (upload sessions/heartbeats, pending-quota ledger, and the
	// background-job lease — see internal/joblock).
	var rdb redis.UniversalClient
	if strings.TrimSpace(cfg.Redis.URL) == "" {
		slog.Error("[REDIS] url not configured — cloud uploads/sessions require Redis; refusing to start")
		os.Exit(1)
	} else if opts, perr := redis.ParseURL(cfg.Redis.URL); perr != nil {
		slog.Error("[REDIS] invalid url", "err", perr)
		os.Exit(1)
	} else {
		client := redis.NewClient(opts)
		pingCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
		if perr := client.Ping(pingCtx).Err(); perr != nil {
			slog.Error("[REDIS] unavailable at boot — refusing to start (upload sessions cannot work without Redis)", "err", perr)
			cancel()
			os.Exit(1)
		} else {
			rdb = client
		}
		cancel()
	}

	// Mongo (parsed documents + ASR previews; optional at boot).
	mongoStore, err := mongostore.NewMongoStore(ctx, cfg)
	if err != nil {
		slog.Warn("[MONGO] unavailable at boot — previews degrade gracefully", "err", err)
		mongoStore = &mongostore.MongoStore{}
	}
	defer mongoStore.Close(ctx)

	// Services.
	pending := service.NewPendingUploads(rdb, cfg.Upload.UploadMetaTTL)
	tierCache, err := factory.New[int64, string](factory.Config{
		Backend:    factory.Local,
		MaxEntries: service.MembershipCacheMaxEntries,
	})
	if err != nil {
		fmt.Fprintf(os.Stderr, "init tier cache: %v\n", err)
		return
	}
	folderCache, err := factory.NewWithCost[int64, []model.CloudFolder](factory.Config{
		Backend:     factory.Local,
		MaxEntries:  cfg.Folder.CacheMaxEntries,
		AsyncWrites: true,
	}, 32<<20, int64(cfg.Folder.CacheMaxEntries)*10, service.EstimateFoldersBytes)
	if err != nil {
		fmt.Fprintf(os.Stderr, "init folder cache: %v\n", err)
		return
	}
	folderRepo := repo.NewFolderRepo()
	folderSvc := service.NewFolderService(cfg, db.DB, folderRepo, folderCache)
	fileListCache, err := factory.NewWithCost[string, service.FilePage](factory.Config{
		Backend:     factory.Local,
		MaxEntries:  5_000,
		AsyncWrites: true,
	}, 32<<20, 50_000, service.EstimateFilePageBytes)
	if err != nil {
		fmt.Fprintf(os.Stderr, "init file list cache: %v\n", err)
		return
	}
	fileSearchCache, err := factory.NewWithCost[string, []model.CloudFile](factory.Config{
		Backend:     factory.Local,
		MaxEntries:  5_000,
		AsyncWrites: true,
	}, 8<<20, 50_000, service.EstimateFileSliceBytes)
	if err != nil {
		fmt.Fprintf(os.Stderr, "init file search cache: %v\n", err)
		return
	}
	fileDetailCache, err := factory.NewWithCost[string, service.CachedFile](factory.Config{
		Backend:     factory.Local,
		MaxEntries:  20_000,
		AsyncWrites: true,
	}, 16<<20, 200_000, service.EstimateCachedFileBytes)
	if err != nil {
		fmt.Fprintf(os.Stderr, "init file detail cache: %v\n", err)
		return
	}
	fileRepo := repo.NewFileRepo()
	fileQuerySvc := service.NewFileQueryService(db.DB, fileRepo, fileListCache, fileSearchCache, fileDetailCache)
	hlsSvc := service.NewHLSService(cfg, db.DB, fileRepo, mc, rdb)
	go hlsSvc.Start(ctx)
	quotaSvc := service.NewQuotaService(cfg, db.DB, pending, tierCache)
	uploadSvc := service.NewUploadService(cfg, db.DB, mc, rdb, quotaSvc, pending)
	// Sharded upload-deadline sweeper: claims due uploads and auto-cleans
	// A-type orphans (MinIO has object, DB has no row) in batches.
	go service.RunDeadlineSweeper(ctx, cfg, rdb, uploadSvc)
	reconciler := service.NewReconciler(db.DB, mc)
	reconciler.SetHLSPrefix(cfg.HLS.Prefix)
	// L1 routing: summary generator + graph writer. Both best-effort — the
	// pipeline tolerates either being absent.
	docSummary := service.NewSummarizer(cfg.Pipeline.Summary, cfg.Pipeline.Embedding.APIKey, cfg.Pipeline.Embedding.BaseURL)
	// Vision OCR: images, screenshots and image-only PDFs. The gateway and
	// credentials are resolved from the OCR config with the embedding
	// connection as fallback; unconfigured means those files stay
	// not_supported.
	ocrClient := pipelinepkg.NewOCRClient(cfg.Pipeline.OCR, cfg.Pipeline.Embedding)
	if ocrClient.Enabled() {
		slog.Info("[PIPELINE] vision OCR attached", "model", ocrClient.ModelName(),
			"max_image_bytes", cfg.Pipeline.OCR.MaxImageBytes,
			"max_pdf_pages", cfg.Pipeline.OCR.MaxPDFPages,
			"max_images", cfg.Pipeline.OCR.MaxImages)
	} else {
		slog.Info("[PIPELINE] vision OCR not configured — images and scanned PDFs stay not_supported")
	}
	// Summary read model (owner + M2M endpoints); Mongo may be disabled, in
	// which case every file simply reports available=false.
	summarySvc := service.NewSummaryService(db.DB, mongoStore)
	pipe := service.NewPipeline(db.DB, mongoStore, redisPublisher{rdb}, cfg.WSBridge.Channel, quotaSvc,
		docSummary, cfg.Pipeline.Admission.MaxPerUID, cfg.Pipeline.Admission.MaxQueueDepth)
	// Durable vector-cleanup outbox: trashed/replaced files must stop being
	// retrievable by app-ts even when it is temporarily unreachable.
	cleanupSvc := service.NewAICleanupService(db.DB, pipe)
	go cleanupSvc.Start(ctx)
	// AI core: chunking/embedding/vector writes/semantic retrieval live in
	// app-ts. One client serves both the ingest pipeline (write path) and the
	// semantic read path; app-cloud itself never chunks, embeds or talks to
	// the vector store. Boot does not depend on app-ts being reachable: ingest/search
	// failures degrade per call (failed task / 503) exactly as before.
	apptsClient := appts.New(cfg.AppTS)
	var searchSvc *service.SearchService
	if apptsClient != nil {
		// Read path is independent of the local vectorize switch: vectors may
		// already exist even when this deployment does not ingest new ones.
		searchSvc = service.NewSearchService(db.DB, apptsClient, summarySvc)
	}
	if cfg.Pipeline.Enabled && apptsClient != nil {
		// Engine: extractors (text + vision OCR) → Mongo full text → app-ts
		// ingest (chunk/embed/write vectors, returns the chunk count).
		engine := pipelinepkg.NewEngine(db.DB, mc, mongoStore, apptsClient, cfg.Pipeline.MaxDocSize)
		engine.SetOCR(ocrClient)
		pipe.SetEngine(engine)
		slog.Info("[PIPELINE] app-ts AI-core ingest attached", "app_ts", cfg.AppTS.BaseURL,
			"ingest_timeout_ms", cfg.AppTS.IngestTimeoutMs)
	} else if cfg.Pipeline.Enabled {
		slog.Warn("[PIPELINE] app-ts AI core not configured (APPCLOUD__APP_TS__BASE_URL / API_KEY) — " +
			"vectorization and semantic search disabled; uploads will be marked not_supported")
	} else {
		slog.Warn("[PIPELINE] disabled — uploads will be marked not_supported for vectorization")
	}
	// Vectorization is USER-TRIGGERED ONLY (POST /cloud/video/{uuid}/process or
	// /reprocess): uploads must NOT auto-enqueue pipeline tasks.
	purgeSvc := service.NewPurgeService(db.DB, mc, mongoStore, pipe)
	// Purging a cloud-drive video must also drop its HLS playlists/segments,
	// Redis status and any still-valid playback tokens.
	purgeSvc.SetHLS(hlsSvc)
	shareSvc := service.NewShareService(db.DB, mc, cfg.Minio.PresignExpire)
	// "save to my drive" references (ledger rows over the original
	// objects; reuses the share service's resolve + presign policy).
	refSvc := service.NewRefService(db.DB, shareSvc)
	// Attestation HMAC key — MUST be identical across replicas:
	// the share challenge/ticket chain is stateless and nginx round-robins
	// /cloud/s/*, so a per-process random key breaks cross-replica verification.
	// Invalid shapes were already rejected by config.Validate.
	attestKey, aerr := cfg.Attest.KeyBytes()
	if aerr != nil {
		slog.Error("invalid attest secret", "err", aerr)
		os.Exit(1)
	}
	attestor := service.NewDeviceAttestor(attestKey)

	// Bounded vectorize worker pool draining the cloud_vector_tasks outbox
	// (multi-replica safe: FOR UPDATE SKIP LOCKED claiming + stale requeue).
	pipe.StartWorkers(cfg.Pipeline.Workers, cfg.Pipeline.MaxWorkers, cfg.Pipeline.Autoscale)

	// Trash sweeper: physically purge soft-deleted files after N days.
	// Reconciler: per-uid drift check (active users, rotating — never a
	// bucket-wide scan); runs on the same stop channel.
	sweeperStop := make(chan struct{})
	go runTrashSweeper(cfg, purgeSvc, rdb, sweeperStop, jobLeaseTTL(cfg))
	go runDailyReconciler(cfg, reconciler, rdb, sweeperStop, jobLeaseTTL(cfg))
	defer pipe.StopWorkers(8 * time.Second)
	defer close(sweeperStop)

	// Business timezone.
	if loc, lerr := time.LoadLocation(cfg.Timezone); lerr == nil {
		time.Local = loc
	} else {
		slog.Warn("invalid timezone, falling back to UTC", "tz", cfg.Timezone, "err", lerr)
	}

	handler := router.New(router.Deps{
		Reconciler:    reconciler,
		Cfg:           cfg,
		DB:            db.DB,
		Minio:         mc,
		Quota:         quotaSvc,
		Upload:        uploadSvc,
		Process:       pipe,
		Purge:         purgeSvc,
		Mongo:         mongoStore,
		Files:         fileRepo,
		Folders:       folderRepo,
		FolderService: folderSvc,
		FileQuery:     fileQuerySvc,
		HLS:           hlsSvc,
		Share:         shareSvc,
		Ref:           refSvc,
		Attestor:      attestor,
		Summary:       summarySvc,
		Search:        searchSvc,
		Cleanup:       cleanupSvc,
	})
	addr := fmt.Sprintf("%s:%d", cfg.Server.Host, cfg.Server.Port)
	srv := &http.Server{Addr: addr, Handler: handler}
	if cfg.Server.TLS.Enabled {
		// HTTPS listener: PEM cert/key from secrets/certs/app-cloud.
		// Outbound clients trust the dev CA via SSL_CERT_FILE, not this config.
		srv.TLSConfig = &tls.Config{MinVersion: tls.VersionTLS12}
	}

	go func() {
		slog.Info("app-cloud listening", "addr", addr, "scheme", scheme,
			"cert", cfg.Server.TLS.Cert)
		var err error
		if cfg.Server.TLS.Enabled {
			err = srv.ListenAndServeTLS(cfg.Server.TLS.Cert, cfg.Server.TLS.Key)
		} else {
			err = srv.ListenAndServe()
		}
		if err != nil && err != http.ErrServerClosed {
			slog.Error("server stopped", "err", err)
			os.Exit(1)
		}
	}()

	quit := make(chan os.Signal, 1)
	signal.Notify(quit, syscall.SIGINT, syscall.SIGTERM)
	<-quit
	slog.Info("shutting down")
	shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := srv.Shutdown(shutdownCtx); err != nil {
		slog.Error("shutdown error", "err", err)
	}
	slog.Info("app-cloud stopped")
}

// runDailyReconciler reconciles recently-active users once a day (bounded
// batch). Drift is logged; the DB ledger stays authoritative for quota.
// The Redis lease makes each run single-winner across replicas; reconcile is
// read-only reporting, so a rare duplicate boot-time catch-up is harmless.
// jobLeaseTTL — configured background-job lease TTL (see JoblockConfig for
// the sizing tradeoff between crash-recovery latency and rollout overlap).
func jobLeaseTTL(cfg *config.Config) time.Duration {
	return time.Duration(cfg.Joblock.LeaseTTLSecs) * time.Second
}

func runDailyReconciler(cfg *config.Config, rec *service.Reconciler, rdb redis.UniversalClient, stop chan struct{}, leaseTTL time.Duration) {
	run := func() {
		lockCtx, lockCancel := context.WithTimeout(context.Background(), 5*time.Second)
		release, ok := joblock.TryAcquire(lockCtx, rdb, jobReconciler, leaseTTL)
		lockCancel()
		if !ok {
			slog.Info("[RECONCILE] lease held by another replica — skipping run")
			return
		}
		defer release()
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
		defer cancel()
		n := rec.ReconcileActiveUsers(ctx, 7)
		// Orphan pass: completed objects with no ledger row. REPORT-ONLY unless
		// APPCLOUD__ORPHAN__AUTO_DELETE=true; administrators review via
		// GET /internal/cloud/orphans and delete explicitly.
		grace := time.Duration(cfg.Orphan.GraceHours) * time.Hour
		orphans, deleted, oerr := rec.ReconcileOrphanObjects(
			ctx, time.Now().Add(-grace), 5000, cfg.Orphan.AutoDelete)
		if oerr != nil {
			slog.Warn("[RECONCILE] orphan sweep failed", "err", oerr)
		}
		if n > 0 || orphans > 0 || deleted > 0 {
			slog.Info("[RECONCILE] daily sweep done", "users", n,
				"orphan_objects_found", orphans, "orphan_objects_deleted", deleted,
				"auto_delete", cfg.Orphan.AutoDelete, "grace_hours", cfg.Orphan.GraceHours)
		}
	}
	run() // catch up at boot
	t := time.NewTicker(24 * time.Hour)
	defer t.Stop()
	for {
		select {
		case <-stop:
			return
		case <-t.C:
			run()
		}
	}
}

// redisPublisher adapts go-redis to the service.RedisPublisher interface.
type redisPublisher struct{ c redis.UniversalClient }

func (p redisPublisher) Publish(ctx context.Context, channel string, message any) error {
	return p.c.Publish(ctx, channel, message).Err()
}

// runTrashSweeper periodically purges soft-deleted files older than the
// configured retention. One sweep tick is a no-op when nothing is eligible.
// The Redis lease makes each tick single-winner across replicas: only the
// lock holder runs PurgeExpired, the rest of the fleet skips that round.
func runTrashSweeper(cfg *config.Config, purge *service.PurgeService, rdb redis.UniversalClient, stop chan struct{}, leaseTTL time.Duration) {
	interval := time.Duration(cfg.Trash.SweepIntervalSeconds) * time.Second
	if interval <= 0 {
		interval = time.Hour
	}
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-stop:
			return
		case <-ticker.C:
			lockCtx, lockCancel := context.WithTimeout(context.Background(), 5*time.Second)
			release, ok := joblock.TryAcquire(lockCtx, rdb, jobSweeper, leaseTTL)
			lockCancel()
			if !ok {
				slog.Info("[TRASH_SWEEPER] lease held by another replica — skipping tick")
				continue
			}
			olderThan := time.Now().AddDate(0, 0, -cfg.Trash.PurgeAfterDays)
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
			total := 0
			var err error
			for {
				var n int
				n, err = purge.PurgeExpired(ctx, olderThan, 500)
				total += n
				if err != nil || n < 500 || ctx.Err() != nil {
					break
				}
			}
			cancel()
			release()
			if err != nil {
				slog.Warn("[TRASH_SWEEPER] sweep failed", "err", err)
			} else if total > 0 {
				slog.Info("[TRASH_SWEEPER] purged", "count", total)
			}
		}
	}
}

// Background-job names (internal/joblock). The lease TTL is configured
// (joblock.lease_ttl_seconds, default 900s): it comfortably exceeds the
// 10-minute job context — a finished run releases via compare-and-delete
// well before expiry, while a crashed holder frees the job for another
// replica within TTL.
const (
	jobSweeper    = "trash-sweeper"
	jobReconciler = "daily-reconciler"
)
