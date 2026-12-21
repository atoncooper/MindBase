// Package config loads app-cloud configuration from embedded default.yaml +
// APPCLOUD__-prefixed env overrides + project-root .env.
//
// Secret-bearing settings (MinIO keys, Redis/Mongo URLs, AI gateway key,
// membership key) are shared with the other services and read from the SAME
// env var names (MINIO__*, REDIS__URL, MONGO__URI, AI_GATEWAY__*,
// APISIX_CONSUMER_KEY), so one .env drives the whole stack.
package config

import (
	"encoding/hex"
	"fmt"
	"os"
	"strconv"
	"strings"

	"github.com/joho/godotenv"
	"gopkg.in/yaml.v3"
)

type Config struct {
	App         AppConfig         `yaml:"app"`
	Server      ServerConfig      `yaml:"server"`
	Timezone    string            `yaml:"timezone"`
	RDBMS       RDBMSConfig       `yaml:"rdbms"`
	Redis       RedisConfig       `yaml:"redis"`
	Mongo       MongoConfig       `yaml:"mongo"`
	Minio       MinioConfig       `yaml:"minio"`
	Upload      UploadConfig      `yaml:"upload"`
	Attest      AttestConfig      `yaml:"attest"`
	AdminReview AdminReviewConfig `yaml:"admin_review"`
	Joblock     JoblockConfig     `yaml:"joblock"`
	Orphan      OrphanConfig      `yaml:"orphan"`
	Quota       QuotaConfig       `yaml:"quota"`
	Folder      FolderCacheConfig `yaml:"folder"`
	HLS         HLSConfig         `yaml:"hls"`
	Trash       TrashConfig       `yaml:"trash"`
	Pipeline    PipelineConfig    `yaml:"pipeline"`
	AppTS       AppTSConfig       `yaml:"app_ts"`
	Internal    InternalConfig    `yaml:"internal"`
	WSBridge    WSBridgeConfig    `yaml:"ws_bridge"`
	CORS        CORSConfig        `yaml:"cors"`
	Log         LogConfig         `yaml:"log"`
}

type AppConfig struct {
	Name  string `yaml:"name"`
	Debug bool   `yaml:"debug"`
}

type ServerConfig struct {
	Host string    `yaml:"host"`
	Port int       `yaml:"port"`
	TLS  TLSConfig `yaml:"tls"`
}

// TLSConfig — optional HTTPS listener for the Gin server. enabled=false keeps
// the plain-HTTP listener; when enabled, cert/key are PEM
// paths mounted read-only from secrets/certs/app-cloud (compose mounts them at
// /app/certs:ro). Outbound trust is handled by SSL_CERT_FILE (ca-bundle.crt),
// not here.
type TLSConfig struct {
	Enabled bool   `yaml:"enabled"`
	Cert    string `yaml:"cert"`
	Key     string `yaml:"key"`
}

type RDBMSConfig struct {
	URL             string `yaml:"url"`
	MaxOpenConns    int    `yaml:"max_open_conns"`
	MaxIdleConns    int    `yaml:"max_idle_conns"`
	ConnMaxLifetime int    `yaml:"conn_max_lifetime"`
}

type RedisConfig struct {
	URL string `yaml:"url"`
}

type MongoConfig struct {
	URI      string `yaml:"uri"`
	Database string `yaml:"database"`
}

type MinioConfig struct {
	Enabled        bool   `yaml:"enabled"`
	Endpoint       string `yaml:"endpoint"`
	Region         string `yaml:"region"`
	Bucket         string `yaml:"bucket"`
	Secure         bool   `yaml:"secure"`
	PresignExpire  int    `yaml:"presign_expire"`
	AccessKey      string `yaml:"access_key"`
	SecretKey      string `yaml:"secret_key"`
	PublicEndpoint string `yaml:"public_endpoint"`
	PublicHost     string `yaml:"public_host"`
	// EventToken authenticates MinIO bucket-notification webhooks. MinIO sends
	// it as `Authorization: Bearer <token>`; empty disables the settlement
	// endpoint (fail closed). Env: APPCLOUD__MINIO__EVENT_TOKEN.
	EventToken string `yaml:"event_token"`
	// WebhookARN is the MinIO notification target ARN installed on the bucket
	// at boot (s3:ObjectCreated:CompleteMultipartUpload -> settlement webhook).
	// Empty disables installing the rule. Env: APPCLOUD__MINIO__WEBHOOK_ARN.
	WebhookARN string `yaml:"webhook_arn"`
}

type UploadConfig struct {
	ChunkSize     int64 `yaml:"chunk_size"`
	MaxFileSize   int64 `yaml:"max_file_size"`
	HeartbeatTTL  int   `yaml:"heartbeat_ttl"`
	UploadMetaTTL int   `yaml:"upload_meta_ttl"`
	// MaxConcurrentPerUser caps in-flight upload sessions per uid. 0 disables.
	MaxConcurrentPerUser int `yaml:"max_concurrent_per_user"`
	// Deadline sweeper (sharded ZSET queue) tuning.
	SweepIntervalSeconds    int `yaml:"sweep_interval_seconds"`
	SweepBatch              int `yaml:"sweep_batch"`
	SweepVisibilitySeconds  int `yaml:"sweep_visibility_seconds"`
	SweepRecentGuardSeconds int `yaml:"sweep_recent_guard_seconds"`
}

// JoblockConfig — Redis-lease tuning for the background jobs (trash sweeper,
// daily reconciler). The TTL must comfortably exceed the job context timeout
// (10 min) so a crashed holder cannot deadlock the tick, yet should not dwarf
// the rollout interval: a replica taking over after a k8s rolling update
// waits for the previous lease to expire. 15 min balances both.
type JoblockConfig struct {
	LeaseTTLSecs int `yaml:"lease_ttl_seconds"`
}

// DefaultJoblockLeaseTTLSecs applies when the value is unset or non-positive.
const DefaultJoblockLeaseTTLSecs = 900

// OrphanConfig controls the daily orphan sweep. AutoDelete defaults to false:
// the sweep only REPORTS orphan objects (no DB row) for an administrator to
// review; deleting is an explicit, audited operation via /internal/cloud/orphans.
// GraceHours is the minimum object age before it is even reported (default 48h).
type OrphanConfig struct {
	AutoDelete bool `yaml:"auto_delete"`
	GraceHours int  `yaml:"grace_hours"`
}

// DefaultOrphanGraceHours applies when the value is unset or non-positive.
const DefaultOrphanGraceHours = 48

// AttestConfig — public-share device-attestation HMAC key. MUST be identical
// across all replicas of a multi-instance deployment: challenges/tickets are
// stateless HMACs, so a per-process random key breaks when nginx round-robins
// /cloud/s/* across replicas (challenge issued by A, attest hits B → verify
// fails). Single-replica deployments may leave it empty (boot-random key).
type AttestConfig struct {
	Secret string `yaml:"secret"`
}

// AdminReviewConfig protects the app-admin-only share-content preview
// endpoint. Empty token disables the endpoint (fail closed).
type AdminReviewConfig struct {
	Token string `yaml:"token"`
}

// KeyBytes parses the configured secret into HMAC key material:
// 64 hex chars → 32 decoded bytes; otherwise any raw string ≥ 32 bytes is
// used as-is. Empty → (nil, nil): the attestor falls back to a boot-random
// key with a loud warning. Anything else is invalid and must fail startup.
func (a AttestConfig) KeyBytes() ([]byte, error) {
	s := strings.TrimSpace(a.Secret)
	if s == "" {
		return nil, nil
	}
	if len(s) == 64 {
		if b, err := hex.DecodeString(s); err == nil {
			return b, nil
		}
	}
	if len(s) >= 32 {
		return []byte(s), nil
	}
	return nil, fmt.Errorf("attest.secret must be 64 hex chars (32 bytes) or a raw string of at least 32 bytes")
}

type QuotaConfig struct {
	Free               int64  `yaml:"free"`
	VIP                int64  `yaml:"vip"`
	SVIP               int64  `yaml:"svip"`
	PROMAX             int64  `yaml:"promax"`
	MembershipBaseURL  string `yaml:"membership_base_url"`
	MembershipAPIKey   string `yaml:"membership_api_key"`
	MembershipCacheTTL int    `yaml:"membership_cache_ttl"`
}

// FolderCacheConfig controls the per-user folder-tree L1 cache.
type FolderCacheConfig struct {
	CacheTTL        int `yaml:"cache_ttl"`
	CacheMaxEntries int `yaml:"cache_max_entries"`
}

// HLSConfig controls asynchronous HLS packaging for uploaded videos. The
// generated assets live in the MinIO bucket under hls/{uid}/{uploadUuid}/;
// the playback path is frontend -> OpenResty -> MinIO, never app-cloud bytes.
type HLSConfig struct {
	Enabled         bool   `yaml:"enabled"`
	FFmpeg          string `yaml:"ffmpeg"`
	SegmentSeconds  int    `yaml:"segment_seconds"`
	Workers         int    `yaml:"workers"`
	TokenTTLSeconds int    `yaml:"token_ttl_seconds"`
	TimeoutSeconds  int    `yaml:"timeout_seconds"`
	Prefix          string `yaml:"prefix"`
	// MaxAttempts bounds automatic retries of transient packaging failures
	// (download/upload/MinIO hiccups); ffmpeg failures are deterministic and
	// never auto-retry.
	MaxAttempts int `yaml:"max_attempts"`
	// Probe is the ffprobe binary; stream metadata decides copy vs transcode and
	// rejects media ffmpeg would fail on (image-only, broken, no video stream).
	Probe string `yaml:"probe"`
	// ABR / Thumbnails are pointers so an absent YAML key keeps the recommended
	// default (on), while an explicit false disables the branch.
	ABR        *bool `yaml:"abr"`
	Thumbnails *bool `yaml:"thumbnails"`
	// RenditionHeights is the adaptive-bitrate ladder (ascending, capped at the
	// source height). Empty means 360/720/1080.
	RenditionHeights []int `yaml:"rendition_heights"`
	// AllowedSourceCIDRs restricts the anonymous-read bucket policy for HLS
	// objects to the edge's private network, so a leaked MinIO address cannot be
	// used from outside the cluster. Set ["0.0.0.0/0"] for the legacy behaviour.
	AllowedSourceCIDRs []string `yaml:"allowed_source_cidrs"`
	// LazyEnqueue makes GET /cloud/video/:uuid/hls enqueue packaging for a video
	// that has no status yet (older uploads, a webhook that never fired, a Redis
	// status lost to TTL). Before this, such videos reported a fake "processing"
	// state forever. A nil pointer keeps the recommended default (on).
	LazyEnqueue *bool `yaml:"lazy_enqueue"`
	// EagerEnqueue packages every uploaded video immediately (default OFF):
	// transcoding on upload burns CPU/storage for videos that are never played.
	// The lazy path starts packaging on the first viewer request instead.
	EagerEnqueue *bool `yaml:"eager"`
}

// ABREnabled defaults to on unless explicitly disabled.
func (h HLSConfig) ABREnabled() bool { return h.ABR == nil || *h.ABR }

// LazyEnqueueOnView defaults to on unless explicitly disabled.
func (h HLSConfig) LazyEnqueueOnView() bool { return h.LazyEnqueue == nil || *h.LazyEnqueue }

// EagerEnqueueOnUpload defaults to off unless explicitly enabled.
func (h HLSConfig) EagerEnqueueOnUpload() bool { return h.EagerEnqueue != nil && *h.EagerEnqueue }

// ThumbnailsEnabled defaults to on unless explicitly disabled.
func (h HLSConfig) ThumbnailsEnabled() bool { return h.Thumbnails == nil || *h.Thumbnails }

type TrashConfig struct {
	PurgeAfterDays       int `yaml:"purge_after_days"`
	SweepIntervalSeconds int `yaml:"sweep_interval_seconds"`
}

// EmbeddingConfig is the shared outbound AI gateway connection (Higress,
// OpenAI-compatible). app-cloud no longer embeds or stores vectors itself —
// chunking/embedding/vector writes belong to app-ts (AI core) — but the L1
// summary stage and vision OCR still call the same gateway, so the connection
// (base URL + key) stays here and is NOT a per-feature credential.
type EmbeddingConfig struct {
	BaseURL string `yaml:"base_url"`
	APIKey  string `yaml:"api_key"`
}

type PipelineConfig struct {
	Enabled    bool            `yaml:"enabled"`
	MaxDocSize int64           `yaml:"max_doc_size"`
	Workers    int             `yaml:"workers"`
	MaxWorkers int             `yaml:"max_workers"`
	Autoscale  bool            `yaml:"autoscale"`
	Admission  AdmissionConfig `yaml:"admission"`
	Embedding  EmbeddingConfig `yaml:"embedding"`
	Summary    SummaryConfig   `yaml:"summary"`
	OCR        OCRConfig       `yaml:"ocr"`
}

// AppTSConfig is the app-cloud → app-ts AI-core connection: chunking,
// embedding, vector writes and semantic retrieval all live in app-ts and are
// reached over its internal HTTP API (`/internal/rag/*`). apikey carries the
// shared APISIX consumer key; outbound TLS trust comes from SSL_CERT_FILE
// (the compose stack mounts the shared CA), never from an InsecureSkipVerify.
type AppTSConfig struct {
	// BaseURL is app-ts's internal origin, e.g. https://app-ts:8000.
	BaseURL string `yaml:"base_url"`
	// APIKey authenticates the M2M call (apikey header).
	APIKey string `yaml:"api_key"`
	// TimeoutMs bounds delete/search calls (default 15s).
	TimeoutMs int `yaml:"timeout_ms"`
	// IngestTimeoutMs bounds the ingest call (chunking + embedding + vector
	// writes for one document; default 120s).
	IngestTimeoutMs int `yaml:"ingest_timeout_ms"`
}

// Defaults for the app-ts AI-core connection.
const (
	DefaultAppTSBaseURL         = "https://app-ts:8000"
	DefaultAppTSTimeoutMs       = 15_000
	DefaultAppTSIngestTimeoutMs = 120_000
)

// Enabled reports whether the AI-core client can be constructed: both the
// origin and the shared M2M key must be configured (fail closed, like the
// other optional integrations).
func (a AppTSConfig) Enabled() bool {
	return strings.TrimSpace(a.BaseURL) != "" && strings.TrimSpace(a.APIKey) != ""
}

// AdmissionConfig — queue admission control (capacity layer): without it a
// burst of manual triggers can enqueue unbounded work and starve the
// downstream LLM/embedding gateways. Limits of 0 disable the check.
type AdmissionConfig struct {
	MaxPerUID     int64 `yaml:"max_per_uid"`
	MaxQueueDepth int64 `yaml:"max_queue_depth"`
}

// SummaryConfig — L1 routing payload: a small-model structured summary
// stored alongside the parsed document. Best-effort by design: any failure
// is logged and skipped, never blocking vectorization (L2 covers). The model
// MUST be routable by the same Higress gateway as the embedding config
// (credentials/base URL are shared with it); an empty model disables the
// stage cleanly.
type SummaryConfig struct {
	Enabled       bool   `yaml:"enabled"`
	Model         string `yaml:"model"`
	MaxInputChars int    `yaml:"max_input_chars"`
	MaxOutputTok  int    `yaml:"max_output_tokens"`
}

// OCRConfig — vision-model OCR for images and image-only PDFs. OCR MUST go
// through the same Higress gateway as embedding/summary: this struct deliberately
// has no provider base_url/api_key, so one AI_GATEWAY__* pair wires every AI call
// and there is no code path that could point OCR at a vendor API directly.
// Limits bound one file's OCR work (bytes fed to the model, pages inspected,
// images extracted) so a huge scan cannot monopolise a pipeline worker.
type OCRConfig struct {
	Enabled       bool   `yaml:"enabled"`
	Model         string `yaml:"model"`
	MaxImageBytes int64  `yaml:"max_image_bytes"`
	MaxPDFPages   int    `yaml:"max_pdf_pages"`
	MaxImages     int    `yaml:"max_images"`
	TimeoutSecs   int    `yaml:"timeout_seconds"`
}

// Default OCR limits, applied when a value is unset or non-positive.
const (
	DefaultOCRMaxImageBytes = int64(10 * 1024 * 1024)
	DefaultOCRMaxPDFPages   = 20
	DefaultOCRMaxImages     = 40
	DefaultOCRTimeoutSecs   = 90
)

// InternalConfig protects the newly added machine-to-machine endpoints only
// (/internal/cloud/summary and /internal/cloud/similar). The legacy
// /internal/cloud/reconcile endpoint keeps its loopback-only deployment
// posture and is deliberately unaffected. Empty key = new endpoints answer
// 503 (fail closed).
type InternalConfig struct {
	APIKey string `yaml:"api_key"`
}

type WSBridgeConfig struct {
	Enabled bool   `yaml:"enabled"`
	Channel string `yaml:"channel"`
}

type CORSConfig struct {
	AllowOrigins []string `yaml:"allow_origins"`
}

type LogConfig struct {
	Level  string        `yaml:"level"`
	Format string        `yaml:"format"`
	Output string        `yaml:"output"`
	File   LogFileConfig `yaml:"file"`
}

type LogFileConfig struct {
	Path       string `yaml:"path"`
	MaxSize    int    `yaml:"max_size"`
	MaxBackups int    `yaml:"max_backups"`
	MaxAge     int    `yaml:"max_age"`
	Compress   bool   `yaml:"compress"`
}

// Load parses embedded default.yaml and applies env overrides. Best-effort
// loads project-root .env (docker injects env directly).
func Load(yamlBytes []byte) (*Config, error) {
	// app-go/app-cloud sits two levels below project root; .env lives at root.
	_ = godotenv.Load("../../.env")
	_ = godotenv.Load("../.env")

	var cfg Config
	if err := yaml.Unmarshal(yamlBytes, &cfg); err != nil {
		return nil, fmt.Errorf("parse default.yaml: %w", err)
	}
	applyEnvOverrides(&cfg)
	if cfg.Joblock.LeaseTTLSecs <= 0 {
		cfg.Joblock.LeaseTTLSecs = DefaultJoblockLeaseTTLSecs
	}
	if cfg.Orphan.GraceHours <= 0 {
		cfg.Orphan.GraceHours = DefaultOrphanGraceHours
	}
	if cfg.Upload.SweepIntervalSeconds <= 0 {
		cfg.Upload.SweepIntervalSeconds = 5
	}
	if cfg.Upload.SweepBatch <= 0 {
		cfg.Upload.SweepBatch = 200
	}
	if cfg.Upload.SweepVisibilitySeconds <= 0 {
		cfg.Upload.SweepVisibilitySeconds = 60
	}
	if cfg.Upload.SweepRecentGuardSeconds <= 0 {
		cfg.Upload.SweepRecentGuardSeconds = 300
	}
	if cfg.Folder.CacheTTL <= 0 {
		cfg.Folder.CacheTTL = 15
	}
	if cfg.Folder.CacheMaxEntries <= 0 {
		cfg.Folder.CacheMaxEntries = 50_000
	}
	if strings.TrimSpace(cfg.HLS.FFmpeg) == "" {
		cfg.HLS.FFmpeg = "ffmpeg"
	}
	if cfg.HLS.SegmentSeconds <= 0 {
		cfg.HLS.SegmentSeconds = 6
	}
	if cfg.HLS.Workers <= 0 {
		cfg.HLS.Workers = 1
	}
	if cfg.HLS.TokenTTLSeconds <= 0 {
		cfg.HLS.TokenTTLSeconds = 3600
	}
	if cfg.HLS.TimeoutSeconds <= 0 {
		cfg.HLS.TimeoutSeconds = 1800
	}
	if strings.TrimSpace(cfg.HLS.Prefix) == "" {
		cfg.HLS.Prefix = "hls"
	}
	if cfg.HLS.MaxAttempts <= 0 {
		cfg.HLS.MaxAttempts = 3
	}
	if strings.TrimSpace(cfg.HLS.Probe) == "" {
		cfg.HLS.Probe = "ffprobe"
	}
	if len(cfg.HLS.RenditionHeights) == 0 {
		cfg.HLS.RenditionHeights = []int{360, 720, 1080}
	}
	if len(cfg.HLS.AllowedSourceCIDRs) == 0 {
		cfg.HLS.AllowedSourceCIDRs = []string{"10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "127.0.0.1/32"}
	}
	normalizeOCR(&cfg.Pipeline.OCR)
	normalizeAppTS(&cfg.AppTS)
	return &cfg, nil
}

// normalizeAppTS fills the documented app-ts connection defaults. Explicit
// non-positive timeouts fall back to the defaults: an ingest/delete call with
// a zero budget could never succeed.
func normalizeAppTS(cfg *AppTSConfig) {
	if strings.TrimSpace(cfg.BaseURL) == "" {
		cfg.BaseURL = DefaultAppTSBaseURL
	}
	if cfg.TimeoutMs <= 0 {
		cfg.TimeoutMs = DefaultAppTSTimeoutMs
	}
	if cfg.IngestTimeoutMs <= 0 {
		cfg.IngestTimeoutMs = DefaultAppTSIngestTimeoutMs
	}
	cfg.BaseURL = strings.TrimRight(strings.TrimSpace(cfg.BaseURL), "/")
	cfg.APIKey = strings.TrimSpace(cfg.APIKey)
}

// normalizeOCR fills the documented defaults for unset (zero/negative) OCR
// limits. Explicit env overrides of 0 are treated as "unset" — an OCR call
// with a zero byte cap or zero timeout could never succeed.
func normalizeOCR(cfg *OCRConfig) {
	if cfg.MaxImageBytes <= 0 {
		cfg.MaxImageBytes = DefaultOCRMaxImageBytes
	}
	if cfg.MaxPDFPages <= 0 {
		cfg.MaxPDFPages = DefaultOCRMaxPDFPages
	}
	if cfg.MaxImages <= 0 {
		cfg.MaxImages = DefaultOCRMaxImages
	}
	if cfg.TimeoutSecs <= 0 {
		cfg.TimeoutSecs = DefaultOCRTimeoutSecs
	}
	cfg.Model = strings.TrimSpace(cfg.Model)
}

func applyEnvOverrides(cfg *Config) {
	get := func(key string) string { return strings.TrimSpace(os.Getenv(key)) }
	getBool := func(key string) (bool, bool) {
		v := get(key)
		if v == "" {
			return false, false
		}
		return v == "true" || v == "1", true
	}
	atoi := func(key string, dst *int) {
		if v := get(key); v != "" {
			if n, err := strconv.Atoi(v); err == nil {
				*dst = n
			}
		}
	}
	atol := func(key string, dst *int64) {
		if v := get(key); v != "" {
			if n, err := strconv.ParseInt(v, 10, 64); err == nil {
				*dst = n
			}
		}
	}

	// ── shared secret env vars (same names as the other services) ──
	if v := get("REDIS__URL"); v != "" {
		cfg.Redis.URL = v
	}
	if v := get("MONGO__URI"); v != "" {
		cfg.Mongo.URI = v
	}
	if v := get("MINIO__ACCESS_KEY"); v != "" {
		cfg.Minio.AccessKey = v
	}
	if v := get("MINIO__SECRET_KEY"); v != "" {
		cfg.Minio.SecretKey = v
	}
	// compose shares these under the bare MINIO__ names; APPCLOUD__-prefixed
	// overrides below take precedence.
	if v := get("MINIO__ENDPOINT"); v != "" {
		cfg.Minio.Endpoint = v
	}
	if b, ok := getBool("MINIO__SECURE"); ok {
		cfg.Minio.Secure = b
	}
	if v := get("MINIO__PUBLIC_ENDPOINT"); v != "" {
		cfg.Minio.PublicEndpoint = v
	}
	if v := get("MINIO__PUBLIC_HOST"); v != "" {
		cfg.Minio.PublicHost = v
	}
	if v := get("MINIO__EVENT_TOKEN"); v != "" {
		cfg.Minio.EventToken = v
	}
	if v := get("MINIO__WEBHOOK_ARN"); v != "" {
		cfg.Minio.WebhookARN = v
	}
	if v := get("APISIX_CONSUMER_KEY"); v != "" {
		cfg.Quota.MembershipAPIKey = v
		// The shared consumer key is also the app-ts M2M credential; the
		// APPCLOUD__APP_TS__API_KEY override below wins when both are set.
		cfg.AppTS.APIKey = v
	}
	if v := get("AI_GATEWAY__API_KEY"); v != "" {
		cfg.Pipeline.Embedding.APIKey = v
	}
	if v := get("AI_GATEWAY__BASE_URL"); v != "" {
		cfg.Pipeline.Embedding.BaseURL = v
	}

	// ── APPCLOUD__-prefixed overrides (highest priority) ──
	if v := get("APPCLOUD__RDBMS__URL"); v != "" {
		cfg.RDBMS.URL = v
	}
	if v := get("APPCLOUD__REDIS__URL"); v != "" {
		cfg.Redis.URL = v
	}
	atoi("APPCLOUD__SERVER__PORT", &cfg.Server.Port)
	atoi("APPCLOUD__ORPHAN__GRACE_HOURS", &cfg.Orphan.GraceHours)
	atoi("APPCLOUD__UPLOAD__SWEEP_INTERVAL_SECONDS", &cfg.Upload.SweepIntervalSeconds)
	atoi("APPCLOUD__UPLOAD__SWEEP_BATCH", &cfg.Upload.SweepBatch)
	atoi("APPCLOUD__UPLOAD__SWEEP_VISIBILITY_SECONDS", &cfg.Upload.SweepVisibilitySeconds)
	atoi("APPCLOUD__UPLOAD__SWEEP_RECENT_GUARD_SECONDS", &cfg.Upload.SweepRecentGuardSeconds)
	atoi("APPCLOUD__UPLOAD__MAX_CONCURRENT_PER_USER", &cfg.Upload.MaxConcurrentPerUser)
	if b, ok := getBool("APPCLOUD__ORPHAN__AUTO_DELETE"); ok {
		cfg.Orphan.AutoDelete = b
	}
	// HTTPS listener: enabled + PEM paths, mounted from
	// secrets/certs/app-cloud at /app/certs (compose). Disabled keeps plain HTTP.
	if b, ok := getBool("APPCLOUD__SERVER__TLS__ENABLED"); ok {
		cfg.Server.TLS.Enabled = b
	}
	if v := get("APPCLOUD__SERVER__TLS__CERT"); v != "" {
		cfg.Server.TLS.Cert = v
	}
	if v := get("APPCLOUD__SERVER__TLS__KEY"); v != "" {
		cfg.Server.TLS.Key = v
	}
	if b, ok := getBool("APPCLOUD__APP__DEBUG"); ok {
		cfg.App.Debug = b
	}
	if v := get("APPCLOUD__MINIO__PUBLIC_ENDPOINT"); v != "" {
		cfg.Minio.PublicEndpoint = v
	}
	if v := get("APPCLOUD__MINIO__ENDPOINT"); v != "" {
		cfg.Minio.Endpoint = v
	}
	if b, ok := getBool("APPCLOUD__MINIO__SECURE"); ok {
		cfg.Minio.Secure = b
	}
	if v := get("APPCLOUD__MINIO__PUBLIC_HOST"); v != "" {
		cfg.Minio.PublicHost = v
	}
	if v := get("APPCLOUD__ATTEST__SECRET"); v != "" {
		cfg.Attest.Secret = v
	}
	if v := get("APPCLOUD__ADMIN_REVIEW__TOKEN"); v != "" {
		cfg.AdminReview.Token = v
	}
	atoi("APPCLOUD__JOBLOCK__LEASE_TTL_SECS", &cfg.Joblock.LeaseTTLSecs)
	if b, ok := getBool("APPCLOUD__PIPELINE__ENABLED"); ok {
		cfg.Pipeline.Enabled = b
	}
	atoi("APPCLOUD__PIPELINE__WORKERS", &cfg.Pipeline.Workers)
	atoi("APPCLOUD__PIPELINE__MAX_WORKERS", &cfg.Pipeline.MaxWorkers)
	atol("APPCLOUD__PIPELINE__ADMISSION__MAX_PER_UID", &cfg.Pipeline.Admission.MaxPerUID)
	atol("APPCLOUD__PIPELINE__ADMISSION__MAX_QUEUE_DEPTH", &cfg.Pipeline.Admission.MaxQueueDepth)
	if b, ok := getBool("APPCLOUD__PIPELINE__AUTOSCALE"); ok {
		cfg.Pipeline.Autoscale = b
	}
	if v := get("APPCLOUD__PIPELINE__SUMMARY__MODEL"); v != "" {
		cfg.Pipeline.Summary.Model = v
	}
	if b, ok := getBool("APPCLOUD__PIPELINE__OCR__ENABLED"); ok {
		cfg.Pipeline.OCR.Enabled = b
	}
	if v := get("APPCLOUD__PIPELINE__OCR__MODEL"); v != "" {
		cfg.Pipeline.OCR.Model = v
	}
	atol("APPCLOUD__PIPELINE__OCR__MAX_IMAGE_BYTES", &cfg.Pipeline.OCR.MaxImageBytes)
	atoi("APPCLOUD__PIPELINE__OCR__MAX_PDF_PAGES", &cfg.Pipeline.OCR.MaxPDFPages)
	atoi("APPCLOUD__PIPELINE__OCR__MAX_IMAGES", &cfg.Pipeline.OCR.MaxImages)
	atoi("APPCLOUD__PIPELINE__OCR__TIMEOUT_SECONDS", &cfg.Pipeline.OCR.TimeoutSecs)
	if v := get("APPCLOUD__APP_TS__BASE_URL"); v != "" {
		cfg.AppTS.BaseURL = v
	}
	if v := get("APPCLOUD__QUOTA__MEMBERSHIP_BASE_URL"); v != "" {
		cfg.Quota.MembershipBaseURL = v
	}
	if v := get("APPCLOUD__APP_TS__API_KEY"); v != "" {
		cfg.AppTS.APIKey = v
	}
	atoi("APPCLOUD__APP_TS__TIMEOUT_MS", &cfg.AppTS.TimeoutMs)
	atoi("APPCLOUD__APP_TS__INGEST_TIMEOUT_MS", &cfg.AppTS.IngestTimeoutMs)
	if v := get("APPCLOUD__INTERNAL__API_KEY"); v != "" {
		cfg.Internal.APIKey = v
	}
	if b, ok := getBool("APPCLOUD__PIPELINE__SUMMARY__ENABLED"); ok {
		cfg.Pipeline.Summary.Enabled = b
	}
	atoi("APPCLOUD__PIPELINE__SUMMARY__MAX_INPUT_CHARS", &cfg.Pipeline.Summary.MaxInputChars)
	if v := get("APPCLOUD__LOG__LEVEL"); v != "" {
		cfg.Log.Level = v
	}
	if v := get("APPCLOUD__LOG__OUTPUT"); v != "" {
		cfg.Log.Output = v
	}
	if v := get("APPCLOUD__LOG__FORMAT"); v != "" {
		cfg.Log.Format = v
	}
	if v := get("APPCLOUD__LOG__FILE__PATH"); v != "" {
		cfg.Log.File.Path = v
	}
	atol("APPCLOUD__QUOTA__FREE", &cfg.Quota.Free)
	atol("APPCLOUD__QUOTA__VIP", &cfg.Quota.VIP)
	atol("APPCLOUD__QUOTA__SVIP", &cfg.Quota.SVIP)
	atol("APPCLOUD__QUOTA__PROMAX", &cfg.Quota.PROMAX)
	atoi("APPCLOUD__FOLDER__CACHE_TTL", &cfg.Folder.CacheTTL)
	atoi("APPCLOUD__FOLDER__CACHE_MAX_ENTRIES", &cfg.Folder.CacheMaxEntries)
}

// Validate fails loud on config that would silently break the drive.
func Validate(cfg *Config) error {
	if strings.TrimSpace(cfg.RDBMS.URL) == "" {
		return fmt.Errorf("rdbms.url is required (APPCLOUD__RDBMS__URL)")
	}
	if !cfg.Minio.Enabled {
		return fmt.Errorf("minio.enabled=false is not supported — the drive requires object storage")
	}
	if cfg.Minio.AccessKey == "" || cfg.Minio.SecretKey == "" {
		return fmt.Errorf("minio access_key/secret_key required (MINIO__ACCESS_KEY / MINIO__SECRET_KEY)")
	}
	if cfg.Upload.ChunkSize <= 0 || cfg.Upload.MaxFileSize <= 0 {
		return fmt.Errorf("upload.chunk_size / upload.max_file_size must be positive")
	}
	if _, err := cfg.Attest.KeyBytes(); err != nil {
		return err
	}
	if cfg.Server.TLS.Enabled && (cfg.Server.TLS.Cert == "" || cfg.Server.TLS.Key == "") {
		return fmt.Errorf("server.tls.enabled requires both cert and key " +
			"(APPCLOUD__SERVER__TLS__CERT / APPCLOUD__SERVER__TLS__KEY)")
	}
	if cfg.Pipeline.OCR.Enabled && cfg.Pipeline.OCR.Model != "" {
		if cfg.Pipeline.OCR.MaxImageBytes <= 0 || cfg.Pipeline.OCR.MaxPDFPages <= 0 ||
			cfg.Pipeline.OCR.MaxImages <= 0 || cfg.Pipeline.OCR.TimeoutSecs <= 0 {
			return fmt.Errorf("pipeline.ocr limits must be positive when OCR is enabled " +
				"(MAX_IMAGE_BYTES / MAX_PDF_PAGES / MAX_IMAGES / TIMEOUT_SECONDS)")
		}
	}
	return nil
}
