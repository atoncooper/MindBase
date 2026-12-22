package tests

// Shared black-box HTTP harness: a real router.New(...) wired with the real
// production services over in-memory SQLite (compat driver above), miniredis,
// a fake app-pay endpoint (membership + quota catalog) and an in-process fake
// S3 endpoint for the real MinIO SDK client. No production handler is stubbed.

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"app-cloud/internal/config"
	"app-cloud/internal/infra/cache/factory"
	"app-cloud/internal/infra/minio"
	"app-cloud/internal/infra/mongostore"
	"app-cloud/internal/model"
	"app-cloud/internal/repo"
	"app-cloud/internal/router"
	"app-cloud/internal/service"

	"github.com/alicebob/miniredis/v2"
	"github.com/gin-gonic/gin"
	"github.com/redis/go-redis/v9"
	"gorm.io/gorm"
)

const (
	testUID          = int64(7)
	testInternalKey  = "internal-secret"
	testEventToken   = "event-secret"
	testReviewToken  = "review-secret"
	testAttestSecret = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
)

func init() {
	// Deterministic share extraction-code cipher key for the black-box suite:
	// the production codec reads SECURITY__API_KEY_ENCRYPTION_KEY once per
	// process (base64 of 32 bytes = "0123456789abcdef0123456789abcdef").
	// Fixing it here keeps owner code visibility assertions independent of the
	// ambient environment.
	_ = os.Setenv("SECURITY__API_KEY_ENCRYPTION_KEY", "MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=")
}

type cloudEnv struct {
	T          *testing.T
	Cfg        *config.Config
	DB         *gorm.DB
	Engine     *gin.Engine
	RDB        *redis.Client
	MR         *miniredis.Miniredis
	S3         *fakeS3
	Minio      *minio.Client
	Pay        *httptest.Server
	Files      *repo.FileRepo
	Folders    *repo.FolderRepo
	FolderSvc  *service.FolderService
	Quota      *service.QuotaService
	Upload     *service.UploadService
	Purge      *service.PurgeService
	Process    *service.Pipeline
	Share      *service.ShareService
	Ref        *service.RefService
	Attestor   *service.DeviceAttestor
	Reconciler *service.Reconciler
	Cleanup    *service.AICleanupService
	HLS        *service.HLSService
}

// newCloudEnv builds a fully wired engine. The membership/quota-catalog
// upstream is a local httptest server answering FREE/active and the four
// storage tiers; the S3 endpoint is fakeS3.
func newCloudEnv(t *testing.T) *cloudEnv { return newCloudEnvWith(t, nil) }

// newCloudEnvWith is newCloudEnv with a hook to tweak the config before wiring.
func newCloudEnvWith(t *testing.T, mutate func(*config.Config)) *cloudEnv {
	return newCloudEnvInternal(t, mutate, false)
}

// newCloudEnvInternal is the shared constructor. withHLS also wires and starts
// the real HLSService worker pool (ffmpeg/ffprobe paths from cfg.HLS) against
// the same SQLite, miniredis and fake S3; tests that need it call it directly.
func newCloudEnvInternal(t *testing.T, mutate func(*config.Config), withHLS bool) *cloudEnv {
	t.Helper()
	gin.SetMode(gin.TestMode)

	pay := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case strings.HasPrefix(r.URL.Path, "/membership/"):
			_, _ = io.WriteString(w, `{"uid":7,"tier":"FREE","active":true,"expireAt":"2030-01-01T00:00:00"}`)
		case r.URL.Path == "/quota-catalog":
			_, _ = io.WriteString(w, `{"resources":[{"tier":"FREE","cloudStorageBytes":1073741824},{"tier":"VIP","cloudStorageBytes":2147483648},{"tier":"SVIP","cloudStorageBytes":4294967296},{"tier":"PROMAX","cloudStorageBytes":8589934592}]}`)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(pay.Close)

	s3 := newFakeS3("cloud-test")
	t.Cleanup(s3.server.Close)

	cfg := &config.Config{}
	cfg.Internal.APIKey = testInternalKey
	cfg.Minio.EventToken = testEventToken
	cfg.Minio.Bucket = "cloud-test"
	cfg.Minio.PresignExpire = 900
	cfg.Minio.Region = "us-east-1"
	cfg.AdminReview.Token = testReviewToken
	cfg.Attest.Secret = testAttestSecret
	cfg.Quota.Free = 1 << 30
	cfg.Quota.VIP = 2 << 30
	cfg.Quota.SVIP = 4 << 30
	cfg.Quota.PROMAX = 8 << 30
	cfg.Quota.MembershipBaseURL = pay.URL
	cfg.Quota.MembershipAPIKey = "pay-key"
	cfg.Quota.MembershipCacheTTL = 60
	cfg.Folder.CacheTTL = 15
	cfg.Folder.CacheMaxEntries = 1000
	cfg.Trash.PurgeAfterDays = 30
	cfg.Upload.ChunkSize = 4
	cfg.Upload.MaxFileSize = 1 << 20
	cfg.Upload.HeartbeatTTL = 300
	cfg.Upload.UploadMetaTTL = 3600
	cfg.Orphan.GraceHours = 48
	if mutate != nil {
		mutate(cfg)
	}

	// The real MinIO SDK client points at the in-process fake S3 endpoint.
	mc, err := minio.New(&config.MinioConfig{
		Enabled: true, Endpoint: s3.server.URL, Region: "us-east-1", Bucket: "cloud-test",
		AccessKey: "test-access", SecretKey: "test-secret", PresignExpire: 900,
	})
	if err != nil {
		t.Fatalf("minio client (fake endpoint): %v", err)
	}

	mr := miniredis.RunT(t)
	rdb := redis.NewClient(&redis.Options{Addr: mr.Addr()})
	t.Cleanup(func() { _ = rdb.Close() })

	db := openCompatSQLite(t)
	fileRepo := repo.NewFileRepo()
	folderRepo := repo.NewFolderRepo()
	folderCache, err := factory.New[int64, []model.CloudFolder](factory.Config{Backend: factory.Local, MaxEntries: 1000})
	if err != nil {
		t.Fatalf("folder cache: %v", err)
	}
	folderSvc := service.NewFolderService(cfg, db, folderRepo, folderCache)
	tierCache, err := factory.New[int64, string](factory.Config{Backend: factory.Local, MaxEntries: 1000})
	if err != nil {
		t.Fatalf("tier cache: %v", err)
	}
	pending := service.NewPendingUploads(rdb, cfg.Upload.UploadMetaTTL)
	quotaSvc := service.NewQuotaService(cfg, db, pending, tierCache)
	uploadSvc := service.NewUploadService(cfg, db, mc, rdb, quotaSvc, pending)
	shareSvc := service.NewShareService(db, mc, cfg.Minio.PresignExpire)
	refSvc := service.NewRefService(db, shareSvc)
	attestKey, err := cfg.Attest.KeyBytes()
	if err != nil {
		t.Fatalf("attest key: %v", err)
	}
	attestor := service.NewDeviceAttestor(attestKey)
	mongoStore := &mongostore.MongoStore{}
	pipe := service.NewPipeline(db, mongoStore, nil, "test-channel", quotaSvc, nil, 0, 0)
	purgeSvc := service.NewPurgeService(db, mc, mongoStore, pipe)
	reconciler := service.NewReconciler(db, mc)
	cleanupSvc := service.NewAICleanupService(db, pipe)
	var hlsSvc *service.HLSService
	if withHLS {
		hlsSvc = service.NewHLSService(cfg, db, fileRepo, mc, rdb)
	}

	engine := router.New(router.Deps{
		Cfg:           cfg,
		DB:            db,
		Minio:         mc,
		Quota:         quotaSvc,
		Upload:        uploadSvc,
		Process:       pipe,
		Purge:         purgeSvc,
		Mongo:         mongoStore,
		Files:         fileRepo,
		Folders:       folderRepo,
		FolderService: folderSvc,
		Share:         shareSvc,
		Ref:           refSvc,
		Attestor:      attestor,
		Reconciler:    reconciler,
		Cleanup:       cleanupSvc,
		HLS:           hlsSvc,
	})
	env := &cloudEnv{
		T: t, Cfg: cfg, DB: db, Engine: engine, RDB: rdb, MR: mr, S3: s3, Minio: mc, Pay: pay,
		Files: fileRepo, Folders: folderRepo, FolderSvc: folderSvc, Quota: quotaSvc,
		Upload: uploadSvc, Purge: purgeSvc, Process: pipe, Share: shareSvc, Ref: refSvc,
		Attestor: attestor, Reconciler: reconciler, Cleanup: cleanupSvc, HLS: hlsSvc,
	}
	if withHLS {
		ctx, cancel := context.WithCancel(context.Background())
		t.Cleanup(cancel)
		hlsSvc.Start(ctx)
	}
	return env
}

// ── request helpers ────────────────────────────────────────────────

// reqResult is one HTTP response with its raw body and parsed JSON object.
type reqResult struct {
	Code   int
	Body   []byte
	JSON   map[string]any
	Header http.Header
}

// do issues a request against the harness engine. body may be nil, a string
// (sent verbatim as JSON when non-empty), or any value (JSON-marshalled).
func (e *cloudEnv) do(method, path string, body any, headers map[string]string) reqResult {
	e.T.Helper()
	var reader io.Reader
	if body != nil {
		switch v := body.(type) {
		case string:
			reader = strings.NewReader(v)
		case []byte:
			reader = strings.NewReader(string(v))
		default:
			raw, err := json.Marshal(v)
			if err != nil {
				e.T.Fatalf("marshal request body: %v", err)
			}
			reader = strings.NewReader(string(raw))
		}
	}
	req := httptest.NewRequest(method, path, reader)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	rec := httptest.NewRecorder()
	e.Engine.ServeHTTP(rec, req)
	res := reqResult{Code: rec.Code, Body: rec.Body.Bytes(), Header: rec.Header()}
	if len(res.Body) > 0 {
		out := map[string]any{}
		if json.Unmarshal(res.Body, &out) == nil {
			res.JSON = out
		}
	}
	return res
}

// asUID issues an authenticated request (gateway-injected X-Uid).
func (e *cloudEnv) asUID(uid int64, method, path string, body any) reqResult {
	e.T.Helper()
	return e.do(method, path, body, map[string]string{"X-Uid": fmt.Sprintf("%d", uid)})
}

// internal issues a machine-to-machine request with apikey + ?uid= (caller
// supplies the query string containing uid).
func (e *cloudEnv) internal(method, path string, body any) reqResult {
	e.T.Helper()
	return e.do(method, path, body, map[string]string{"apikey": testInternalKey})
}

// bearer issues an internal request authenticated with Authorization: Bearer.
func (e *cloudEnv) bearer(token, method, path string, body any) reqResult {
	e.T.Helper()
	return e.do(method, path, body, map[string]string{"Authorization": "Bearer " + token})
}

func (r reqResult) detail() string {
	if r.JSON == nil {
		return ""
	}
	s, _ := r.JSON["detail"].(string)
	return s
}

// expect asserts the status code and, when detail is non-empty, the detail.
func (e *cloudEnv) expect(r reqResult, code int, detail string) {
	e.T.Helper()
	if r.Code != code {
		e.T.Fatalf("status = %d, want %d (body=%s)", r.Code, code, string(r.Body))
	}
	if detail != "" && r.detail() != detail {
		e.T.Fatalf("detail = %q, want %q (body=%s)", r.detail(), detail, string(r.Body))
	}
}

// ── seed helpers ───────────────────────────────────────────────────

func envStr(s string) *string { return &s }
func envInt(v int) *int       { return &v }
func envI64(v int64) *int64   { return &v }

// fileExt returns the object suffix the upload service assigns for a mime.
func fileExt(mime string) string {
	switch strings.ToLower(mime) {
	case "text/plain":
		return ".txt"
	case "text/markdown", "text/x-markdown":
		return ".md"
	case "application/pdf":
		return ".pdf"
	case "application/json":
		return ".json"
	case "image/png":
		return ".png"
	case "video/mp4":
		return ".mp4"
	default:
		return ".bin"
	}
}

// objectKey returns the canonical upload object key for uid/uploadUUID/mime.
func objectKey(uid int64, uploadUUID, mime string) string {
	return fmt.Sprintf("%d/%s/file%s", uid, uploadUUID, fileExt(mime))
}

// seedFile inserts a CloudFile row directly (no quota accounting), mirroring a
// file that already exists in the drive. Minimal status defaults keep handlers
// on their normal happy path.
func (e *cloudEnv) seedFile(f *model.CloudFile) *model.CloudFile {
	e.T.Helper()
	if f.UID == 0 {
		f.UID = testUID
	}
	if f.UploadUUID == "" {
		e.T.Fatal("seedFile: UploadUUID required")
	}
	if f.OriginalName == "" {
		f.OriginalName = f.UploadUUID + ".pdf"
	}
	if f.MimeType == "" {
		f.MimeType = "application/pdf"
	}
	if f.FileSize == 0 {
		f.FileSize = 1024
	}
	if f.Bucket == "" {
		f.Bucket = "cloud-test"
	}
	if f.ObjectKey == "" {
		f.ObjectKey = objectKey(f.UID, f.UploadUUID, f.MimeType)
	}
	if f.UploadStatus == nil {
		f.UploadStatus = envStr("completed")
	}
	if f.AsrStatus == nil {
		f.AsrStatus = envStr("not_supported")
	}
	if f.VectorStatus == nil {
		f.VectorStatus = envStr("not_supported")
	}
	now := time.Now().UTC()
	if f.CreatedAt == nil {
		f.CreatedAt = &now
	}
	if f.UpdatedAt == nil {
		f.UpdatedAt = &now
	}
	if err := e.DB.Create(f).Error; err != nil {
		e.T.Fatalf("seed file %s: %v", f.UploadUUID, err)
	}
	return f
}

// seedFolder inserts a folder row directly.
func (e *cloudEnv) seedFolder(uid int64, name string, parent *int64) *model.CloudFolder {
	e.T.Helper()
	now := time.Now().UTC()
	row := &model.CloudFolder{UID: uid, Name: name, ParentID: parent, CreatedAt: &now, UpdatedAt: &now}
	if err := e.DB.Create(row).Error; err != nil {
		e.T.Fatalf("seed folder %s: %v", name, err)
	}
	return row
}
