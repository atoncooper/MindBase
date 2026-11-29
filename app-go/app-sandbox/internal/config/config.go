// Package config loads app-sandbox configuration from embedded default.yaml +
// SANDBOX__-prefixed env overrides + project-root .env.
//
// Precedence (later wins): default.yaml -> project .env -> real environment.
// Shared env names are honoured as fallbacks so one project .env drives every
// service: RDBMS__URL (database.dsn), APISIX_CONSUMER_KEY (auth + quota api
// keys) and APP_PAY_BASE_URL (quota.appPay.baseUrl).
package config

import (
	"fmt"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/joho/godotenv"
	"gopkg.in/yaml.v3"
)

// Runtime types.
const (
	RuntimeFake        = "fake"
	RuntimeOpenSandbox = "opensandbox"
)

// Quota kinds (usage counters live in sandbox_usage_daily).
const (
	QuotaAcademicRun   = "academic_run"
	QuotaConcurrent    = "sandbox_concurrent"
	QuotaCPUSeconds    = "sandbox_cpu_seconds"
	QuotaArtifactBytes = "sandbox_artifact_bytes"
)

// QuotaWorkspaceBytes is the storage-quota kind of the per-uid workspace. It is
// not a daily counter (workspace.quota is a standing byte cap), so it is not
// part of QuotaKinds: the execution path rejects before a container starts.
const QuotaWorkspaceBytes = "sandbox_workspace_bytes"

// Workspace backends.
const (
	WorkspaceBackendPVC  = "pvc"
	WorkspaceBackendHost = "host"
)

// QuotaKinds is the fixed quota dimension set; config.Validate requires a
// limit row for each of them when quota.enabled.
var QuotaKinds = []string{QuotaAcademicRun, QuotaConcurrent, QuotaCPUSeconds, QuotaArtifactBytes}

// Config is the whole service configuration.
type Config struct {
	App       AppConfig       `yaml:"app"`
	Server    ServerConfig    `yaml:"server"`
	Log       LogConfig       `yaml:"log"`
	Timezone  string          `yaml:"timezone"`
	Database  DatabaseConfig  `yaml:"database"`
	Auth      AuthConfig      `yaml:"auth"`
	Admin     AdminConfig     `yaml:"admin"`
	Runtime   RuntimeConfig   `yaml:"runtime"`
	Execution ExecutionConfig `yaml:"execution"`
	Lease     LeaseConfig     `yaml:"lease"`
	Admission AdmissionConfig `yaml:"admission"`
	Quota     QuotaConfig     `yaml:"quota"`
	Workspace WorkspaceConfig `yaml:"workspace"`
	Packages  PackagesConfig  `yaml:"packages"`
	Artifacts ArtifactsConfig `yaml:"artifacts"`
	PipGuard  PipGuardConfig  `yaml:"pipGuard"`
	Minio     MinioConfig     `yaml:"minio"`
	Network   NetworkConfig   `yaml:"network"`
	Sweeper   SweeperConfig   `yaml:"sweeper"`
}

type AppConfig struct {
	Name  string `yaml:"name"`
	Debug bool   `yaml:"debug"`
}

type ServerConfig struct {
	Host string `yaml:"host"`
	Port int    `yaml:"port"`
	// HTTP timeouts; 0 = Go default (writeTimeout 0 is required for SSE).
	ReadHeaderTimeoutMS int             `yaml:"readHeaderTimeoutMs"`
	ReadTimeoutMS       int             `yaml:"readTimeoutMs"`
	WriteTimeoutMS      int             `yaml:"writeTimeoutMs"`
	IdleTimeoutMS       int             `yaml:"idleTimeoutMs"`
	MaxHeaderBytes      int             `yaml:"maxHeaderBytes"`
	ShutdownTimeoutMS   int             `yaml:"shutdownTimeoutMs"`
	MaxBodyBytes        int64           `yaml:"maxBodyBytes"`
	AccessLog           AccessLogConfig `yaml:"accessLog"`
}

// AccessLogConfig controls the structured Gin access log.
type AccessLogConfig struct {
	Enabled   bool     `yaml:"enabled"`
	SlowMS    int      `yaml:"slowMs"`
	SkipPaths []string `yaml:"skipPaths"`
}

type DatabaseConfig struct {
	DSN             string `yaml:"dsn"`
	MaxOpenConns    int    `yaml:"max_open_conns"`
	MaxIdleConns    int    `yaml:"max_idle_conns"`
	ConnMaxLifetime int    `yaml:"conn_max_lifetime"`
	ConnMaxIdleTime int    `yaml:"conn_max_idle_time"`
	SlowThresholdMS int    `yaml:"slow_threshold_ms"`
	PrepareStmt     bool   `yaml:"prepare_stmt"`
	SkipDefaultTx   bool   `yaml:"skip_default_transaction"`
}

// AdminConfig configures the internal admin API. The token is
// a shared secret between app-admin and app-sandbox; it is never sent to
// browsers and is independent from the APISIX consumer key. An empty token
// disables the admin API (503 on every request).
type AdminConfig struct {
	Token string `yaml:"token"`
}

type AuthConfig struct {
	// APIKey is the shared gateway consumer key. Empty means every protected
	// route fails closed with 401 (the service still starts and serves /health).
	APIKey string `yaml:"apiKey"`
}

type RuntimeConfig struct {
	Type        string               `yaml:"type"`
	Image       string               `yaml:"image"`
	Resources   ResourceConfig       `yaml:"resources"`
	Volumes     RuntimeVolumesConfig `yaml:"volumes"`
	OpenSandbox OpenSandboxConfig    `yaml:"opensandbox"`
}

// RuntimeVolumesConfig gates the two persistent mount kinds. The workspace
// mount is also gated by workspace.enabled; packageLayer gates the shared
// read-only package-layer mount (also requires packages.enabled and an active
// layer).
type RuntimeVolumesConfig struct {
	Workspace    bool `yaml:"workspace"`
	PackageLayer bool `yaml:"packageLayer"`
}

type ResourceConfig struct {
	CPU    string `yaml:"cpu"`
	Memory string `yaml:"memory"`
}

type OpenSandboxConfig struct {
	LifecycleBaseURL string `yaml:"lifecycleBaseUrl"`
	ExecdBaseURL     string `yaml:"execdBaseUrl"`
	ExecdPort        int    `yaml:"execdPort"`
	PoolRef          string `yaml:"poolRef"`
	APIKey           string `yaml:"apiKey"`
	CreateTimeoutMS  int    `yaml:"createTimeoutMs"`
	ExecTimeoutMS    int    `yaml:"execTimeoutMs"`
}

type ExecutionConfig struct {
	MaxTimeoutMS          int `yaml:"maxTimeoutMs"`
	PreviewBytes          int `yaml:"previewBytes"`
	MaxCodeBytes          int `yaml:"maxCodeBytes"`
	IdempotencyTTLSeconds int `yaml:"idempotencyTtlSeconds"`
}

type LeaseConfig struct {
	TTLSeconds int `yaml:"ttlSeconds"`
	MaxPerUID  int `yaml:"maxPerUid"`
	// KeepIdle keeps ready/idle sandboxes alive even when unused: the sweeper
	// periodically renews their lease and runtime TTL instead of reclaiming them.
	// Busy/creating/failed leases still follow normal lifecycle. When quota is
	// full, Acquire evicts the oldest idle lease to make room for a new spec.
	KeepIdle bool `yaml:"idleKeepAlive"`
}

type AdmissionConfig struct {
	MaxConcurrent  int `yaml:"maxConcurrent"`
	MaxPerUID      int `yaml:"maxPerUid"`
	QueueSize      int `yaml:"queueSize"`
	QueueTimeoutMS int `yaml:"queueTimeoutMs"`
	// MaxMemoryBytes caps the sum of reserved sandbox memory limits (0 = off).
	MaxMemoryBytes int64 `yaml:"maxMemoryBytes"`
	// MemoryPerExecutionBytes reserves this much per running execution
	// (0 = parse runtime.resources.memory).
	MemoryPerExecutionBytes int64 `yaml:"memoryPerExecutionBytes"`
	// Weights are WFQ service weights by membership tier.
	Weights map[string]float64 `yaml:"weights"`
}

type QuotaConfig struct {
	Enabled bool                 `yaml:"enabled"`
	AppPay  AppPayConfig         `yaml:"appPay"`
	Limits  map[string]TierLimit `yaml:"limits"`
}

type AppPayConfig struct {
	BaseURL    string `yaml:"baseUrl"`
	APIKey     string `yaml:"apiKey"`
	TimeoutMS  int    `yaml:"timeoutMs"`
	CacheTTLMS int    `yaml:"cacheTtlMs"`
}

// TierLimit is one quota dimension across membership tiers. Values are in the
// unit named by the quota kind (counts, bytes or CPU-seconds).
type TierLimit struct {
	Free   int64 `yaml:"free"`
	VIP    int64 `yaml:"vip"`
	SVIP   int64 `yaml:"svip"`
	PROMAX int64 `yaml:"promax"`
}

// WorkspaceQuotaConfig is the standing per-uid workspace byte cap by tier.
type WorkspaceQuotaConfig struct {
	FreeBytes   int64 `yaml:"freeBytes"`
	VIPBytes    int64 `yaml:"vipBytes"`
	SVIPBytes   int64 `yaml:"svipBytes"`
	PROMAXBytes int64 `yaml:"promaxBytes"`
}

// WorkspaceConfig is the per-uid persistent workspace (named volume mounted at
// /workspace). enabled=false keeps the legacy ephemeral sandbox behavior.
type WorkspaceConfig struct {
	Enabled bool   `yaml:"enabled"`
	Backend string `yaml:"backend"` // pvc | host
	// VolumePrefix + uid is the Docker named volume / Kubernetes PVC name.
	VolumePrefix string `yaml:"volumePrefix"`
	// MountPath defaults to /workspace (the documented sandbox root).
	MountPath            string               `yaml:"mountPath"`
	TTLSeconds           int                  `yaml:"ttlSeconds"`
	SweepIntervalSeconds int                  `yaml:"sweepIntervalSeconds"`
	InitTimeoutMS        int                  `yaml:"initTimeoutMs"`
	Quota                WorkspaceQuotaConfig `yaml:"quota"`
}

// PackagesConfig configures the admin-provisioned package layer: one shared
// volume mounted read-only into user sandboxes (v-<buildId> subPath), plus the
// builder sandbox used to resolve/install wheels. Disabled keeps the legacy
// image-only behavior (no layer mount, admin write endpoints 503).
type PackagesConfig struct {
	Enabled     bool   `yaml:"enabled"`
	LayerVolume string `yaml:"layerVolume"`
	// MountPath is the read-only mount point inside user sandboxes and the
	// install target inside the builder. Default /opt/sandbox-packages.
	MountPath    string `yaml:"mountPath"`
	BuilderImage string `yaml:"builderImage"`
	PipIndexURL  string `yaml:"pipIndexUrl"`
	// BuilderProxy is an optional HTTP(S) proxy for the builder sandbox (pip
	// downloads). Needed when the host only allows egress through a proxy
	// (e.g. Docker Desktop container proxy on a laptop). Empty = direct egress.
	BuilderProxy  string `yaml:"builderProxy"`
	MaxLayerBytes int64  `yaml:"maxLayerBytes"`
	// BuilderTimeoutSeconds bounds one resolve/install job end to end.
	BuilderTimeoutSeconds int `yaml:"builderTimeoutSeconds"`
	// WorkerCount is the bounded job-worker pool size (install jobs are
	// additionally serialized so two builds cannot race the active-layer row).
	WorkerCount int `yaml:"workerCount"`
	// ModuleAliases maps an import module name onto its distribution name
	// (docx -> python-docx, PIL -> pillow, ...) for missing-dependency telemetry.
	ModuleAliases map[string]string `yaml:"moduleAliases"`
	// ActiveSubPath is a legacy static fallback of the active layer subPath
	// (v-<buildId>). The database layer row wins whenever the package service is
	// wired; the field is kept so older config files still parse.
	ActiveSubPath string `yaml:"activeSubpath"`
	// SearchIndexURL is the PEP 691 JSON simple index fetched by the admin
	// "安装依赖" search box (default https://pypi.org/simple/). The PyPI JSON
	// version API is derived from this host, so a mirror must still expose
	// /pypi/{name}/json.
	SearchIndexURL string `yaml:"searchIndexUrl"`
	// SearchCachePath persists the fetched project names (one per line). The
	// file mtime drives searchIndexTtlSeconds, so a restart reuses a fresh cache
	// instead of downloading the whole index again.
	SearchCachePath string `yaml:"searchCachePath"`
	// SearchIndexTTLSeconds is how long an in-memory / on-disk index stays fresh.
	SearchIndexTTLSeconds int `yaml:"searchIndexTtlSeconds"`
	// SearchTimeoutSeconds bounds one index download or PyPI JSON request.
	SearchTimeoutSeconds int `yaml:"searchTimeoutSeconds"`
	// SearchProxy is the optional HTTP(S) proxy for these outbound calls; it
	// follows the same semantics as builderProxy (empty = direct egress).
	SearchProxy string `yaml:"searchProxy"`
}

// PipGuardConfig holds the runtime install-blocking switches: the hardened
// image enforces the shim itself; app-sandbox detects attempts (telemetry) and
// can additionally deny the package-index egress for user sandboxes.
type PipGuardConfig struct {
	Enabled                 bool `yaml:"enabled"`
	BlockPackageIndexEgress bool `yaml:"blockPackageIndexEgress"`
}

type ArtifactsConfig struct {
	// Store selects the artifact backend: "fake" (tests/demos) or "minio".
	Store             string   `yaml:"store"`
	PresignTTLSeconds int      `yaml:"presignTtlSeconds"`
	MaxFileBytes      int64    `yaml:"maxFileBytes"`
	MaxTotalBytes     int64    `yaml:"maxTotalBytes"`
	DefaultGlobs      []string `yaml:"defaultGlobs"`
	// TTLByTier is the per-tier object lifetime in seconds (0 = never expires).
	TTLByTier map[string]int64 `yaml:"ttlByTier"`
	// QuotaByTier is the standing per-uid artifact byte cap (0 = unlimited).
	QuotaByTier map[string]int64 `yaml:"quotaByTier"`
	// SweepIntervalSeconds is the artifact TTL/LRU/orphan pass period.
	SweepIntervalSeconds int `yaml:"sweepIntervalSeconds"`
	// OrphanDryRun makes reconciliation report-only (no object/row deletion).
	OrphanDryRun bool `yaml:"orphanDryRun"`
}

// NetworkConfig is the default sandbox egress policy (OpenSandbox network_policy).
// EgressAllow empty + defaultAction=deny means no external network access.
type NetworkConfig struct {
	EgressDefaultAction string   `yaml:"egressDefaultAction"`
	EgressAllow         []string `yaml:"egressAllow"`
}

// MinioConfig is the object store used for real artifact bytes and presigned
// downloads. PublicEndpoint is browser-reachable; empty falls back to the
// same-origin /minio-proxy prefix.
type MinioConfig struct {
	Endpoint       string `yaml:"endpoint"`
	AccessKey      string `yaml:"accessKey"`
	SecretKey      string `yaml:"secretKey"`
	Bucket         string `yaml:"bucket"`
	Secure         bool   `yaml:"secure"`
	Region         string `yaml:"region"`
	PublicEndpoint string `yaml:"publicEndpoint"`
}

type SweeperConfig struct {
	IntervalMS      int  `yaml:"intervalMs"`
	OrphanDryRun    bool `yaml:"orphanDryRun"`
	CreateTimeoutMS int  `yaml:"createTimeoutMs"`
}

type LogConfig struct {
	Level     string        `yaml:"level"`
	Format    string        `yaml:"format"`
	Output    string        `yaml:"output"`
	AddSource bool          `yaml:"addSource"`
	File      LogFileConfig `yaml:"file"`
}

type LogFileConfig struct {
	Path       string `yaml:"path"`
	MaxSize    int    `yaml:"max_size"`
	MaxBackups int    `yaml:"max_backups"`
	MaxAge     int    `yaml:"max_age"`
	Compress   bool   `yaml:"compress"`
}

// Load parses embedded default.yaml, applies env overrides and best-effort
// loads the project-root .env (docker injects real env vars instead).
func Load(yamlBytes []byte) (*Config, error) {
	// app-go/app-sandbox sits two levels below the project root.
	_ = godotenv.Load("../../.env")
	_ = godotenv.Load("../.env")

	var cfg Config
	if err := yaml.Unmarshal(yamlBytes, &cfg); err != nil {
		return nil, fmt.Errorf("parse default.yaml: %w", err)
	}
	applyEnvOverrides(&cfg)
	return &cfg, nil
}

func applyEnvOverrides(cfg *Config) {
	get := func(key string) string { return strings.TrimSpace(os.Getenv(key)) }
	setStr := func(key string, dst *string) {
		if v := get(key); v != "" {
			*dst = v
		}
	}
	setInt := func(key string, dst *int) {
		if v := get(key); v != "" {
			if n, err := strconv.Atoi(v); err == nil {
				*dst = n
			}
		}
	}
	setInt64 := func(key string, dst *int64) {
		if v := get(key); v != "" {
			if n, err := strconv.ParseInt(v, 10, 64); err == nil {
				*dst = n
			}
		}
	}
	setBool := func(key string, dst *bool) {
		switch strings.ToLower(get(key)) {
		case "true", "1", "yes", "on":
			*dst = true
		case "false", "0", "no", "off":
			*dst = false
		}
	}

	// ── shared env fallbacks (one .env drives every service) ──
	setStr("RDBMS__URL", &cfg.Database.DSN)
	setStr("APISIX_CONSUMER_KEY", &cfg.Auth.APIKey)
	setStr("APP_PAY_BASE_URL", &cfg.Quota.AppPay.BaseURL)
	setStr("APISIX_CONSUMER_KEY", &cfg.Quota.AppPay.APIKey)

	// ── SANDBOX__-prefixed overrides (highest priority) ──
	setStr("SANDBOX__DATABASE__DSN", &cfg.Database.DSN)
	setStr("SANDBOX__SERVER__HOST", &cfg.Server.Host)
	setInt("SANDBOX__SERVER__READ_HEADER_TIMEOUT_MS", &cfg.Server.ReadHeaderTimeoutMS)
	setInt("SANDBOX__SERVER__READ_TIMEOUT_MS", &cfg.Server.ReadTimeoutMS)
	setInt("SANDBOX__SERVER__WRITE_TIMEOUT_MS", &cfg.Server.WriteTimeoutMS)
	setInt("SANDBOX__SERVER__IDLE_TIMEOUT_MS", &cfg.Server.IdleTimeoutMS)
	setInt("SANDBOX__SERVER__MAX_HEADER_BYTES", &cfg.Server.MaxHeaderBytes)
	setInt("SANDBOX__SERVER__SHUTDOWN_TIMEOUT_MS", &cfg.Server.ShutdownTimeoutMS)
	setInt64("SANDBOX__SERVER__MAX_BODY_BYTES", &cfg.Server.MaxBodyBytes)
	setBool("SANDBOX__SERVER__ACCESS_LOG__ENABLED", &cfg.Server.AccessLog.Enabled)
	setInt("SANDBOX__SERVER__ACCESS_LOG__SLOW_MS", &cfg.Server.AccessLog.SlowMS)
	if raw := strings.TrimSpace(os.Getenv("SANDBOX__SERVER__ACCESS_LOG__SKIP_PATHS")); raw != "" {
		parts := strings.Split(raw, ",")
		skip := make([]string, 0, len(parts))
		for _, part := range parts {
			if part = strings.TrimSpace(part); part != "" {
				skip = append(skip, part)
			}
		}
		cfg.Server.AccessLog.SkipPaths = skip
	}
	setInt("SANDBOX__DATABASE__CONN_MAX_IDLE_TIME", &cfg.Database.ConnMaxIdleTime)
	setInt("SANDBOX__SERVER__PORT", &cfg.Server.Port)
	setStr("SANDBOX__AUTH__API_KEY", &cfg.Auth.APIKey)
	setStr("SANDBOX__ADMIN__TOKEN", &cfg.Admin.Token)
	setStr("SANDBOX__APP__NAME", &cfg.App.Name)
	setBool("SANDBOX__APP__DEBUG", &cfg.App.Debug)
	setStr("SANDBOX__TIMEZONE", &cfg.Timezone)

	setStr("SANDBOX__RUNTIME__TYPE", &cfg.Runtime.Type)
	setStr("SANDBOX__RUNTIME__IMAGE", &cfg.Runtime.Image)
	setStr("SANDBOX__RUNTIME__RESOURCES__CPU", &cfg.Runtime.Resources.CPU)
	setStr("SANDBOX__RUNTIME__RESOURCES__MEMORY", &cfg.Runtime.Resources.Memory)
	setStr("SANDBOX__RUNTIME__OPENSANDBOX__LIFECYCLE_BASE_URL", &cfg.Runtime.OpenSandbox.LifecycleBaseURL)
	setStr("SANDBOX__RUNTIME__OPENSANDBOX__EXECD_BASE_URL", &cfg.Runtime.OpenSandbox.ExecdBaseURL)
	setInt("SANDBOX__RUNTIME__OPENSANDBOX__EXECD_PORT", &cfg.Runtime.OpenSandbox.ExecdPort)
	setStr("SANDBOX__RUNTIME__OPENSANDBOX__POOL_REF", &cfg.Runtime.OpenSandbox.PoolRef)
	setStr("SANDBOX__RUNTIME__OPENSANDBOX__API_KEY", &cfg.Runtime.OpenSandbox.APIKey)
	setInt("SANDBOX__RUNTIME__OPENSANDBOX__CREATE_TIMEOUT_MS", &cfg.Runtime.OpenSandbox.CreateTimeoutMS)
	setInt("SANDBOX__RUNTIME__OPENSANDBOX__EXEC_TIMEOUT_MS", &cfg.Runtime.OpenSandbox.ExecTimeoutMS)

	setInt("SANDBOX__EXECUTION__MAX_TIMEOUT_MS", &cfg.Execution.MaxTimeoutMS)
	setInt("SANDBOX__EXECUTION__PREVIEW_BYTES", &cfg.Execution.PreviewBytes)
	setInt("SANDBOX__EXECUTION__MAX_CODE_BYTES", &cfg.Execution.MaxCodeBytes)
	setInt("SANDBOX__EXECUTION__IDEMPOTENCY_TTL_SECONDS", &cfg.Execution.IdempotencyTTLSeconds)

	setInt("SANDBOX__LEASE__TTL_SECONDS", &cfg.Lease.TTLSeconds)
	setInt("SANDBOX__LEASE__MAX_PER_UID", &cfg.Lease.MaxPerUID)
	setBool("SANDBOX__LEASE__IDLE_KEEP_ALIVE", &cfg.Lease.KeepIdle)

	setInt("SANDBOX__ADMISSION__MAX_CONCURRENT", &cfg.Admission.MaxConcurrent)
	setInt("SANDBOX__ADMISSION__MAX_PER_UID", &cfg.Admission.MaxPerUID)
	setInt("SANDBOX__ADMISSION__QUEUE_SIZE", &cfg.Admission.QueueSize)
	setInt("SANDBOX__ADMISSION__QUEUE_TIMEOUT_MS", &cfg.Admission.QueueTimeoutMS)
	setInt64("SANDBOX__ADMISSION__MAX_MEMORY_BYTES", &cfg.Admission.MaxMemoryBytes)
	setInt64("SANDBOX__ADMISSION__MEMORY_PER_EXECUTION_BYTES", &cfg.Admission.MemoryPerExecutionBytes)

	setBool("SANDBOX__QUOTA__ENABLED", &cfg.Quota.Enabled)
	setStr("SANDBOX__QUOTA__APP_PAY__BASE_URL", &cfg.Quota.AppPay.BaseURL)
	setStr("SANDBOX__QUOTA__APP_PAY__API_KEY", &cfg.Quota.AppPay.APIKey)
	setInt("SANDBOX__QUOTA__APP_PAY__TIMEOUT_MS", &cfg.Quota.AppPay.TimeoutMS)
	setInt("SANDBOX__QUOTA__APP_PAY__CACHE_TTL_MS", &cfg.Quota.AppPay.CacheTTLMS)
	// SANDBOX__QUOTA__LIMITS__<KIND>__<TIER>, e.g. ..._ACADEMIC_RUN__FREE
	if cfg.Quota.Limits != nil {
		for kind := range cfg.Quota.Limits {
			limit := cfg.Quota.Limits[kind]
			prefix := "SANDBOX__QUOTA__LIMITS__" + strings.ToUpper(strings.ReplaceAll(kind, "-", "_")) + "__"
			setInt64(prefix+"FREE", &limit.Free)
			setInt64(prefix+"VIP", &limit.VIP)
			setInt64(prefix+"SVIP", &limit.SVIP)
			setInt64(prefix+"PROMAX", &limit.PROMAX)
			cfg.Quota.Limits[kind] = limit
		}
	}

	setStr("SANDBOX__NETWORK__EGRESS_DEFAULT_ACTION", &cfg.Network.EgressDefaultAction)
	if raw := strings.TrimSpace(os.Getenv("SANDBOX__NETWORK__EGRESS_ALLOW")); raw != "" {
		parts := strings.Split(raw, ",")
		allow := make([]string, 0, len(parts))
		for _, part := range parts {
			if part = strings.TrimSpace(part); part != "" {
				allow = append(allow, part)
			}
		}
		cfg.Network.EgressAllow = allow
	}
	setStr("SANDBOX__ARTIFACTS__STORE", &cfg.Artifacts.Store)
	setInt("SANDBOX__ARTIFACTS__PRESIGN_TTL_SECONDS", &cfg.Artifacts.PresignTTLSeconds)
	setInt64("SANDBOX__ARTIFACTS__MAX_FILE_BYTES", &cfg.Artifacts.MaxFileBytes)
	setInt64("SANDBOX__ARTIFACTS__MAX_TOTAL_BYTES", &cfg.Artifacts.MaxTotalBytes)
	setInt("SANDBOX__ARTIFACTS__SWEEP_INTERVAL_SECONDS", &cfg.Artifacts.SweepIntervalSeconds)
	setBool("SANDBOX__ARTIFACTS__ORPHAN_DRY_RUN", &cfg.Artifacts.OrphanDryRun)
	setTier := func(key string, m *map[string]int64, tier string) {
		raw := get(key)
		if raw == "" {
			return
		}
		n, err := strconv.ParseInt(raw, 10, 64)
		if err != nil {
			return
		}
		if *m == nil {
			*m = make(map[string]int64)
		}
		(*m)[tier] = n
	}
	setTier("SANDBOX__ARTIFACTS__TTL_BY_TIER__FREE", &cfg.Artifacts.TTLByTier, "free")
	setTier("SANDBOX__ARTIFACTS__TTL_BY_TIER__VIP", &cfg.Artifacts.TTLByTier, "vip")
	setTier("SANDBOX__ARTIFACTS__TTL_BY_TIER__SVIP", &cfg.Artifacts.TTLByTier, "svip")
	setTier("SANDBOX__ARTIFACTS__QUOTA_BY_TIER__FREE", &cfg.Artifacts.QuotaByTier, "free")
	setTier("SANDBOX__ARTIFACTS__QUOTA_BY_TIER__VIP", &cfg.Artifacts.QuotaByTier, "vip")
	setTier("SANDBOX__ARTIFACTS__QUOTA_BY_TIER__SVIP", &cfg.Artifacts.QuotaByTier, "svip")

	setBool("SANDBOX__RUNTIME__VOLUMES__WORKSPACE", &cfg.Runtime.Volumes.Workspace)
	setBool("SANDBOX__RUNTIME__VOLUMES__PACKAGE_LAYER", &cfg.Runtime.Volumes.PackageLayer)
	setBool("SANDBOX__WORKSPACE__ENABLED", &cfg.Workspace.Enabled)
	setStr("SANDBOX__WORKSPACE__BACKEND", &cfg.Workspace.Backend)
	setStr("SANDBOX__WORKSPACE__VOLUME_PREFIX", &cfg.Workspace.VolumePrefix)
	setStr("SANDBOX__WORKSPACE__MOUNT_PATH", &cfg.Workspace.MountPath)
	setInt("SANDBOX__WORKSPACE__TTL_SECONDS", &cfg.Workspace.TTLSeconds)
	setInt("SANDBOX__WORKSPACE__SWEEP_INTERVAL_SECONDS", &cfg.Workspace.SweepIntervalSeconds)
	setInt("SANDBOX__WORKSPACE__INIT_TIMEOUT_MS", &cfg.Workspace.InitTimeoutMS)
	setInt64("SANDBOX__WORKSPACE__QUOTA__FREE_BYTES", &cfg.Workspace.Quota.FreeBytes)
	setInt64("SANDBOX__WORKSPACE__QUOTA__VIP_BYTES", &cfg.Workspace.Quota.VIPBytes)
	setInt64("SANDBOX__WORKSPACE__QUOTA__SVIP_BYTES", &cfg.Workspace.Quota.SVIPBytes)
	setInt64("SANDBOX__WORKSPACE__QUOTA__PROMAX_BYTES", &cfg.Workspace.Quota.PROMAXBytes)
	setBool("SANDBOX__PACKAGES__ENABLED", &cfg.Packages.Enabled)
	setStr("SANDBOX__PACKAGES__LAYER_VOLUME", &cfg.Packages.LayerVolume)
	setStr("SANDBOX__PACKAGES__MOUNT_PATH", &cfg.Packages.MountPath)
	setStr("SANDBOX__PACKAGES__BUILDER_IMAGE", &cfg.Packages.BuilderImage)
	setStr("SANDBOX__PACKAGES__PIP_INDEX_URL", &cfg.Packages.PipIndexURL)
	setStr("SANDBOX__PACKAGES__BUILDER_PROXY", &cfg.Packages.BuilderProxy)
	setInt64("SANDBOX__PACKAGES__MAX_LAYER_BYTES", &cfg.Packages.MaxLayerBytes)
	setInt("SANDBOX__PACKAGES__BUILDER_TIMEOUT_SECONDS", &cfg.Packages.BuilderTimeoutSeconds)
	setInt("SANDBOX__PACKAGES__WORKER_COUNT", &cfg.Packages.WorkerCount)
	setStr("SANDBOX__PACKAGES__ACTIVE_SUBPATH", &cfg.Packages.ActiveSubPath)
	setStr("SANDBOX__PACKAGES__SEARCH_INDEX_URL", &cfg.Packages.SearchIndexURL)
	setStr("SANDBOX__PACKAGES__SEARCH_CACHE_PATH", &cfg.Packages.SearchCachePath)
	setInt("SANDBOX__PACKAGES__SEARCH_INDEX_TTL_SECONDS", &cfg.Packages.SearchIndexTTLSeconds)
	setInt("SANDBOX__PACKAGES__SEARCH_TIMEOUT_SECONDS", &cfg.Packages.SearchTimeoutSeconds)
	setStr("SANDBOX__PACKAGES__SEARCH_PROXY", &cfg.Packages.SearchProxy)
	// SANDBOX__PACKAGES__MODULE_ALIASES="docx=python-docx,PIL=pillow"
	if raw := strings.TrimSpace(os.Getenv("SANDBOX__PACKAGES__MODULE_ALIASES")); raw != "" {
		aliases := make(map[string]string)
		for _, pair := range strings.Split(raw, ",") {
			key, value, ok := strings.Cut(pair, "=")
			key, value = strings.TrimSpace(key), strings.TrimSpace(value)
			if ok && key != "" && value != "" {
				aliases[key] = value
			}
		}
		if len(aliases) > 0 {
			cfg.Packages.ModuleAliases = aliases
		}
	}
	setBool("SANDBOX__PIP_GUARD__ENABLED", &cfg.PipGuard.Enabled)
	setBool("SANDBOX__PIP_GUARD__BLOCK_PACKAGE_INDEX_EGRESS", &cfg.PipGuard.BlockPackageIndexEgress)

	// MinIO is shared with app-cloud (MINIO__* names); SANDBOX__MINIO__* wins.
	setStr("SANDBOX__MINIO__ENDPOINT", &cfg.Minio.Endpoint)
	setStr("MINIO__ENDPOINT", &cfg.Minio.Endpoint)
	setStr("SANDBOX__MINIO__ACCESS_KEY", &cfg.Minio.AccessKey)
	setStr("MINIO__ACCESS_KEY", &cfg.Minio.AccessKey)
	setStr("SANDBOX__MINIO__SECRET_KEY", &cfg.Minio.SecretKey)
	setStr("MINIO__SECRET_KEY", &cfg.Minio.SecretKey)
	setStr("SANDBOX__MINIO__BUCKET", &cfg.Minio.Bucket)
	setStr("MINIO__BUCKET", &cfg.Minio.Bucket)
	setBool("SANDBOX__MINIO__SECURE", &cfg.Minio.Secure)
	setBool("MINIO__SECURE", &cfg.Minio.Secure)
	setStr("SANDBOX__MINIO__REGION", &cfg.Minio.Region)
	setStr("SANDBOX__MINIO__PUBLIC_ENDPOINT", &cfg.Minio.PublicEndpoint)

	setInt("SANDBOX__SWEEPER__INTERVAL_MS", &cfg.Sweeper.IntervalMS)
	setBool("SANDBOX__SWEEPER__ORPHAN_DRY_RUN", &cfg.Sweeper.OrphanDryRun)
	setInt("SANDBOX__SWEEPER__CREATE_TIMEOUT_MS", &cfg.Sweeper.CreateTimeoutMS)

	setBool("SANDBOX__LOG__ADD_SOURCE", &cfg.Log.AddSource)
	setInt("SANDBOX__LOG__FILE__MAX_SIZE", &cfg.Log.File.MaxSize)
	setInt("SANDBOX__LOG__FILE__MAX_BACKUPS", &cfg.Log.File.MaxBackups)
	setInt("SANDBOX__LOG__FILE__MAX_AGE", &cfg.Log.File.MaxAge)
	setBool("SANDBOX__LOG__FILE__COMPRESS", &cfg.Log.File.Compress)
	setStr("SANDBOX__LOG__LEVEL", &cfg.Log.Level)
	setStr("SANDBOX__LOG__FORMAT", &cfg.Log.Format)
	setStr("SANDBOX__LOG__OUTPUT", &cfg.Log.Output)
	setStr("SANDBOX__LOG__FILE__PATH", &cfg.Log.File.Path)
}

// Validate fails loud on config that would silently break the service.
func Validate(cfg *Config) error {
	if strings.TrimSpace(cfg.Database.DSN) == "" {
		return fmt.Errorf("database.dsn is required (SANDBOX__DATABASE__DSN or RDBMS__URL)")
	}
	if cfg.Server.Port <= 0 || cfg.Server.Port > 65535 {
		return fmt.Errorf("server.port must be within 1..65535")
	}
	if cfg.Admission.MaxMemoryBytes > 0 && cfg.Admission.MemoryPerExecutionBytes > 0 &&
		cfg.Admission.MaxMemoryBytes < cfg.Admission.MemoryPerExecutionBytes {
		return fmt.Errorf("admission.maxMemoryBytes must be >= memoryPerExecutionBytes")
	}
	if cfg.Server.MaxBodyBytes < 0 {
		return fmt.Errorf("server.maxBodyBytes must be >= 0")
	}
	if cfg.Database.MaxOpenConns < 0 || cfg.Database.MaxIdleConns < 0 {
		return fmt.Errorf("database pool sizes must be >= 0")
	}
	if cfg.Database.MaxIdleConns > cfg.Database.MaxOpenConns && cfg.Database.MaxOpenConns > 0 {
		return fmt.Errorf("database.max_idle_conns must be <= max_open_conns")
	}
	switch strings.ToLower(strings.TrimSpace(cfg.Network.EgressDefaultAction)) {
	case "", "deny":
		cfg.Network.EgressDefaultAction = "deny"
	case "allow":
		cfg.Network.EgressDefaultAction = "allow"
	default:
		return fmt.Errorf("network.egressDefaultAction must be allow or deny")
	}
	switch strings.ToLower(strings.TrimSpace(cfg.Artifacts.Store)) {
	case "", "fake":
		cfg.Artifacts.Store = "fake"
	case "minio":
		cfg.Artifacts.Store = "minio"
		if strings.TrimSpace(cfg.Minio.Endpoint) == "" {
			return fmt.Errorf("artifacts.store=minio requires MINIO__ENDPOINT")
		}
		if strings.TrimSpace(cfg.Minio.Bucket) == "" {
			return fmt.Errorf("artifacts.store=minio requires MINIO__BUCKET")
		}
	default:
		return fmt.Errorf("artifacts.store must be fake or minio, got %q", cfg.Artifacts.Store)
	}
	switch cfg.Runtime.Type {
	case RuntimeFake:
	case RuntimeOpenSandbox:
		if strings.TrimSpace(cfg.Runtime.OpenSandbox.LifecycleBaseURL) == "" {
			return fmt.Errorf("runtime.opensandbox.lifecycleBaseUrl is required when runtime.type=opensandbox")
		}
	default:
		return fmt.Errorf("runtime.type must be fake or opensandbox (got %q)", cfg.Runtime.Type)
	}
	if cfg.Lease.TTLSeconds <= 0 {
		return fmt.Errorf("lease.ttlSeconds must be > 0")
	}
	if cfg.Admission.MaxConcurrent <= 0 || cfg.Admission.MaxPerUID <= 0 {
		return fmt.Errorf("admission.maxConcurrent and admission.maxPerUid must be > 0")
	}
	if cfg.Execution.MaxTimeoutMS <= 0 {
		return fmt.Errorf("execution.maxTimeoutMs must be > 0")
	}
	if cfg.Quota.Enabled {
		for _, kind := range QuotaKinds {
			if _, ok := cfg.Quota.Limits[kind]; !ok {
				return fmt.Errorf("quota.limits.%s is required when quota.enabled", kind)
			}
		}
	}
	if cfg.Sweeper.IntervalMS <= 0 {
		return fmt.Errorf("sweeper.intervalMs must be > 0")
	}
	// ── storage defaults (additive; zero values keep legacy behavior) ──
	switch strings.ToLower(strings.TrimSpace(cfg.Workspace.Backend)) {
	case "", WorkspaceBackendPVC:
		cfg.Workspace.Backend = WorkspaceBackendPVC
	case WorkspaceBackendHost:
		cfg.Workspace.Backend = WorkspaceBackendHost
	default:
		return fmt.Errorf("workspace.backend must be pvc or host, got %q", cfg.Workspace.Backend)
	}
	if cfg.Workspace.VolumePrefix == "" {
		cfg.Workspace.VolumePrefix = "sandbox-ws-"
	}
	if cfg.Workspace.MountPath == "" {
		cfg.Workspace.MountPath = "/workspace"
	}
	if cfg.Workspace.TTLSeconds <= 0 {
		cfg.Workspace.TTLSeconds = 30 * 24 * 3600
	}
	if cfg.Workspace.SweepIntervalSeconds <= 0 {
		cfg.Workspace.SweepIntervalSeconds = 900
	}
	if cfg.Artifacts.SweepIntervalSeconds <= 0 {
		cfg.Artifacts.SweepIntervalSeconds = 3600
	}
	// ── package layer defaults (additive; disabled keeps legacy behavior) ──
	if cfg.Packages.LayerVolume == "" {
		cfg.Packages.LayerVolume = "sandbox-packages"
	}
	if cfg.Packages.MountPath == "" {
		cfg.Packages.MountPath = "/opt/sandbox-packages"
	}
	if cfg.Packages.BuilderImage == "" {
		cfg.Packages.BuilderImage = "python:3.12"
	}
	if cfg.Packages.PipIndexURL == "" {
		cfg.Packages.PipIndexURL = "https://pypi.tuna.tsinghua.edu.cn/simple"
	}
	if cfg.Packages.MaxLayerBytes <= 0 {
		cfg.Packages.MaxLayerBytes = 2 << 30
	}
	if cfg.Packages.BuilderTimeoutSeconds <= 0 {
		cfg.Packages.BuilderTimeoutSeconds = 600
	}
	if cfg.Packages.WorkerCount <= 0 {
		cfg.Packages.WorkerCount = 2
	}
	// ── admin package search defaults (additive; empty config stays opt-in) ──
	if cfg.Packages.SearchIndexURL == "" {
		cfg.Packages.SearchIndexURL = "https://pypi.org/simple/"
	}
	if cfg.Packages.SearchCachePath == "" {
		cfg.Packages.SearchCachePath = "/tmp/mindbase-pypi-index.txt"
	}
	if cfg.Packages.SearchIndexTTLSeconds <= 0 {
		cfg.Packages.SearchIndexTTLSeconds = 86400
	}
	if cfg.Packages.SearchTimeoutSeconds <= 0 {
		cfg.Packages.SearchTimeoutSeconds = 120
	}
	return nil
}

// QuotaLimit returns the tier limits of one quota kind (zero value when unset).
func (c *Config) QuotaLimit(kind string) TierLimit {
	if c.Quota.Limits == nil {
		return TierLimit{}
	}
	return c.Quota.Limits[kind]
}

// LeaseTTL is the lease TTL as a duration.
func (c *Config) LeaseTTL() time.Duration {
	return time.Duration(c.Lease.TTLSeconds) * time.Second
}

// MaxExecTimeout is the hard ceiling for a single execution.
func (c *Config) MaxExecTimeout() time.Duration {
	return time.Duration(c.Execution.MaxTimeoutMS) * time.Millisecond
}

// AdmissionQueueTimeout is how long a request may wait for an admission slot.
func (c *Config) AdmissionQueueTimeout() time.Duration {
	return time.Duration(c.Admission.QueueTimeoutMS) * time.Millisecond
}

// SweeperInterval is the sweeper tick period.
func (c *Config) SweeperInterval() time.Duration {
	return time.Duration(c.Sweeper.IntervalMS) * time.Millisecond
}

// CreateTimeout is the runtime.Create ceiling.
func (c *Config) CreateTimeout() time.Duration {
	if c.Runtime.OpenSandbox.CreateTimeoutMS > 0 {
		return time.Duration(c.Runtime.OpenSandbox.CreateTimeoutMS) * time.Millisecond
	}
	return 60 * time.Second
}

// WorkspaceVolumeName is the Docker named volume / Kubernetes PVC of one uid.
func (c *Config) WorkspaceVolumeName(uid int64) string {
	prefix := c.Workspace.VolumePrefix
	if prefix == "" {
		prefix = "sandbox-ws-"
	}
	return fmt.Sprintf("%s%d", prefix, uid)
}

// WorkspaceMountPath is the in-sandbox mount point (default /workspace).
func (c *Config) WorkspaceMountPath() string {
	if path := strings.TrimSpace(c.Workspace.MountPath); path != "" {
		return path
	}
	return "/workspace"
}

// WorkspaceTTL is the idle lifetime of a per-uid workspace.
func (c *Config) WorkspaceTTL() time.Duration {
	seconds := c.Workspace.TTLSeconds
	if seconds <= 0 {
		seconds = 30 * 24 * 3600
	}
	return time.Duration(seconds) * time.Second
}

// WorkspaceSweepInterval is the workspace TTL/LRU sweeper period.
func (c *Config) WorkspaceSweepInterval() time.Duration {
	seconds := c.Workspace.SweepIntervalSeconds
	if seconds <= 0 {
		seconds = 900
	}
	return time.Duration(seconds) * time.Second
}

// WorkspaceInitTimeout bounds the one-time directory bootstrap exec.
func (c *Config) WorkspaceInitTimeout() time.Duration {
	ms := c.Workspace.InitTimeoutMS
	if ms <= 0 {
		ms = 15000
	}
	return time.Duration(ms) * time.Millisecond
}

// WorkspaceQuotaBytes returns the standing workspace byte cap of a tier
// (0 = unlimited).
func (c *Config) WorkspaceQuotaBytes(tier string) int64 {
	switch strings.ToLower(strings.TrimSpace(tier)) {
	case "promax":
		return c.Workspace.Quota.PROMAXBytes
	case "svip":
		return c.Workspace.Quota.SVIPBytes
	case "vip":
		return c.Workspace.Quota.VIPBytes
	default:
		return c.Workspace.Quota.FreeBytes
	}
}

// ArtifactQuotaBytes returns the standing artifact byte cap of a tier
// (0 = unlimited).
func (c *Config) ArtifactQuotaBytes(tier string) int64 {
	if c.Artifacts.QuotaByTier == nil {
		return 0
	}
	switch strings.ToLower(strings.TrimSpace(tier)) {
	case "promax":
		return c.Artifacts.QuotaByTier["promax"]
	case "svip":
		return c.Artifacts.QuotaByTier["svip"]
	case "vip":
		return c.Artifacts.QuotaByTier["vip"]
	default:
		return c.Artifacts.QuotaByTier["free"]
	}
}

// ArtifactTTL returns the object lifetime of a tier (0 = never expires).
func (c *Config) ArtifactTTL(tier string) time.Duration {
	if c.Artifacts.TTLByTier == nil {
		return 0
	}
	var seconds int64
	switch strings.ToLower(strings.TrimSpace(tier)) {
	case "promax":
		seconds = c.Artifacts.TTLByTier["promax"]
	case "svip":
		seconds = c.Artifacts.TTLByTier["svip"]
	case "vip":
		seconds = c.Artifacts.TTLByTier["vip"]
	default:
		seconds = c.Artifacts.TTLByTier["free"]
	}
	if seconds <= 0 {
		return 0
	}
	return time.Duration(seconds) * time.Second
}

// ArtifactSweepInterval is the TTL/LRU/orphan pass period.
func (c *Config) ArtifactSweepInterval() time.Duration {
	seconds := c.Artifacts.SweepIntervalSeconds
	if seconds <= 0 {
		seconds = 3600
	}
	return time.Duration(seconds) * time.Second
}

// PackageLayerMountPath is the in-sandbox mount point of the read-only layer.
func (c *Config) PackageLayerMountPath() string {
	if path := strings.TrimSpace(c.Packages.MountPath); path != "" {
		return path
	}
	return "/opt/sandbox-packages"
}

// PackageBuilderTimeout bounds one resolve/install job.
func (c *Config) PackageBuilderTimeout() time.Duration {
	seconds := c.Packages.BuilderTimeoutSeconds
	if seconds <= 0 {
		seconds = 600
	}
	return time.Duration(seconds) * time.Second
}

// PackageSearchTimeout bounds one simple-index download or PyPI JSON request.
func (c *Config) PackageSearchTimeout() time.Duration {
	seconds := c.Packages.SearchTimeoutSeconds
	if seconds <= 0 {
		seconds = 120
	}
	return time.Duration(seconds) * time.Second
}

// PackageSearchIndexTTL is how long the cached project index stays fresh.
func (c *Config) PackageSearchIndexTTL() time.Duration {
	seconds := c.Packages.SearchIndexTTLSeconds
	if seconds <= 0 {
		seconds = 86400
	}
	return time.Duration(seconds) * time.Second
}

// PackageVersionsBaseURL derives the PyPI JSON API base from searchIndexUrl:
// https://pypi.org/simple/ -> https://pypi.org/pypi. Deriving it keeps one
// switch for both calls (a mirror/test server serves /simple/ and /pypi/), and
// falls back to the official host when the configured URL is unusable.
func (c *Config) PackageVersionsBaseURL() string {
	raw := strings.TrimSpace(c.Packages.SearchIndexURL)
	if raw == "" {
		return "https://pypi.org/pypi"
	}
	parsed, err := url.Parse(raw)
	if err != nil || parsed.Scheme == "" || parsed.Host == "" {
		return "https://pypi.org/pypi"
	}
	return parsed.Scheme + "://" + parsed.Host + "/pypi"
}

// PackageWorkerCount clamps the job worker pool to a safe range.
func (c *Config) PackageWorkerCount() int {
	workers := c.Packages.WorkerCount
	if workers <= 0 {
		return 2
	}
	if workers > 8 {
		return 8
	}
	return workers
}

// PackageModuleAliases returns the configured import-module aliases merged over
// the built-in defaults (docx, PIL, yaml, cv2, sklearn, bs4, pptx, ...).
func (c *Config) PackageModuleAliases() map[string]string {
	aliases := make(map[string]string, len(defaultModuleAliases)+len(c.Packages.ModuleAliases))
	for module, dist := range defaultModuleAliases {
		aliases[module] = dist
	}
	for module, dist := range c.Packages.ModuleAliases {
		module, dist = strings.TrimSpace(module), strings.TrimSpace(dist)
		if module != "" && dist != "" {
			aliases[strings.ToLower(module)] = dist
		}
	}
	return aliases
}

// defaultModuleAliases is the shipped import-module -> distribution map; the
// yaml packages.moduleAliases section overrides/extends it.
var defaultModuleAliases = map[string]string{
	"docx":        "python-docx",
	"pil":         "pillow",
	"yaml":        "pyyaml",
	"cv2":         "opencv-python",
	"sklearn":     "scikit-learn",
	"bs4":         "beautifulsoup4",
	"pptx":        "python-pptx",
	"openpyxl":    "openpyxl",
	"matplotlib":  "matplotlib",
	"fitz":        "pymupdf",
	"dateutil":    "python-dateutil",
	"openssl":     "pyopenssl",
	"crypto":      "pycryptodome",
	"jwt":         "pyjwt",
	"dotenv":      "python-dotenv",
	"slugify":     "python-slugify",
	"levenshtein": "python-levenshtein",
}

// PackageGuardActive reports whether the pip guard (shim telemetry + egress
// blocking) is enabled.
func (c *Config) PackageGuardActive() bool {
	return c.PipGuard.Enabled
}

// CPUMilli parses runtime.resources.cpu ("500m", "2", "1500m") into milli-CPUs.
// Unparseable/empty input falls back to 500m so quota accounting never divides
// by zero.
func (c *Config) CPUMilli() int64 {
	raw := strings.TrimSpace(strings.ToLower(c.Runtime.Resources.CPU))
	if raw == "" {
		return 500
	}
	if strings.HasSuffix(raw, "m") {
		if n, err := strconv.ParseInt(strings.TrimSuffix(raw, "m"), 10, 64); err == nil && n > 0 {
			return n
		}
		return 500
	}
	if n, err := strconv.ParseFloat(raw, 64); err == nil && n > 0 {
		return int64(n * 1000)
	}
	return 500
}
