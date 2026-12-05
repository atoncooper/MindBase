// Package config loads app-user configuration from embedded default.yaml +
// APPBILI__-prefixed env overrides + project-root .env.
//
// Secret-bearing settings are shared with the other services and read from
// the SAME env var names (AI_GATEWAY__*, MONGO__URI,
// SECURITY__API_KEY_ENCRYPTION_KEY, REDIS__URL) — one .env drives the stack.
package config

import (
	"fmt"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/joho/godotenv"
	"gopkg.in/yaml.v3"
)

type BiliConfig struct {
	App      AppConfig       `yaml:"app"`
	Server   ServerConfig    `yaml:"server"`
	Timezone string          `yaml:"timezone"`
	RDBMS    RDBMSConfig     `yaml:"rdbms"`
	Mongo    MongoConfig     `yaml:"mongo"`
	Redis    RedisConfig     `yaml:"redis"`
	ASR      ASRConfig       `yaml:"asr"`
	Bili     BiliFetchConfig `yaml:"bili"`
	CORS     CORSConfig      `yaml:"cors"`
	Log      LogConfig       `yaml:"log"`
	Internal InternalConfig  `yaml:"internal"`
	// TaskRecovery configures the stale-task janitor + reuse cutoffs for the
	// build/ASR long-running flows (async_tasks). Zero values fall back to the
	// defaults applied by loadBili (60s / 1800s / 900s).
	TaskRecovery TaskRecoveryConfig `yaml:"task_recovery"`
}

// TaskRecoveryConfig — background recovery for async_tasks.
type TaskRecoveryConfig struct {
	// JanitorIntervalSeconds is the scan period of the stale-task janitor
	// (default 60).
	JanitorIntervalSeconds int `yaml:"janitor_interval_seconds"`
	// HeartbeatSeconds: while a build/ASR flow runs, async_tasks.updated_at is
	// refreshed on this cadence so a healthy long task never looks stale to the
	// reuse guards or the janitor (default 30; clamped below the stale windows).
	HeartbeatSeconds int `yaml:"heartbeat_seconds"`
	// BuildStaleSeconds: a build task pending/processing with updated_at older
	// than this is considered abandoned (default 1800 = 30m).
	BuildStaleSeconds int `yaml:"build_stale_seconds"`
	// ASRStaleSeconds: same for ASR tasks (default 900 = 15m).
	ASRStaleSeconds int `yaml:"asr_stale_seconds"`
}

// applyDefaults fills the zero values with the documented defaults.
func (c *TaskRecoveryConfig) applyDefaults() {
	if c.JanitorIntervalSeconds <= 0 {
		c.JanitorIntervalSeconds = 60
	}
	if c.BuildStaleSeconds <= 0 {
		c.BuildStaleSeconds = 1800
	}
	if c.ASRStaleSeconds <= 0 {
		c.ASRStaleSeconds = 900
	}
	if c.HeartbeatSeconds <= 0 {
		c.HeartbeatSeconds = 30
	}
	// A heartbeat slower than a third of the smallest stale window would let a
	// healthy task look stale between beats; clamp (never below 1s).
	maxHeartbeat := c.ASRStaleSeconds
	if c.BuildStaleSeconds < maxHeartbeat {
		maxHeartbeat = c.BuildStaleSeconds
	}
	maxHeartbeat /= 3
	if maxHeartbeat < 1 {
		maxHeartbeat = 1
	}
	if c.HeartbeatSeconds > maxHeartbeat {
		c.HeartbeatSeconds = maxHeartbeat
	}
}

// HeartbeatInterval is the DB heartbeat cadence for running build/ASR flows.
func (c TaskRecoveryConfig) HeartbeatInterval() time.Duration {
	secs := c.HeartbeatSeconds
	if secs <= 0 {
		secs = 30
	}
	return time.Duration(secs) * time.Second
}

// InternalConfig guards the /internal/bili M2M face (AI stack reads the
// knowledge scope); key = the shared APISIX consumer key.

type MongoConfig struct {
	URI      string `yaml:"uri"`
	Database string `yaml:"database"`

	// Connection pool / timeout knobs (mongo-driver v2). Zero = driver default.
	MaxPoolSize                int `yaml:"max_pool_size"`
	MinPoolSize                int `yaml:"min_pool_size"`
	MaxConnIdleTimeSeconds     int `yaml:"max_conn_idle_time_seconds"`
	ConnectTimeoutSeconds      int `yaml:"connect_timeout_seconds"`
	ServerSelectionTimeoutSecs int `yaml:"server_selection_timeout_seconds"`
}

type ASRConfig struct {
	APIKey                   string `yaml:"api_key"`
	BaseURL                  string `yaml:"base_url"`
	TranscribeModel          string `yaml:"transcribe_model"`
	TranscribeTimeoutSeconds int    `yaml:"transcribe_timeout_seconds"`
	PollIntervalMS           int    `yaml:"poll_interval_ms"`
	ChunkConcurrency         int    `yaml:"chunk_concurrency"`
	MinTextChars             int    `yaml:"min_text_chars"`
	TmpDir                   string `yaml:"tmp_dir"`
}

type BiliFetchConfig struct {
	PageDelayMinMS    int    `yaml:"page_delay_min_ms"`
	PageDelayMaxMS    int    `yaml:"page_delay_max_ms"`
	VideoDelayMinMS   int    `yaml:"video_delay_min_ms"`
	VideoDelayMaxMS   int    `yaml:"video_delay_max_ms"`
	MaxRetries        int    `yaml:"max_retries"`
	BackoffBaseMS     int    `yaml:"backoff_base_ms"`
	Proxy             string `yaml:"proxy"`
	RequestTimeoutSec int    `yaml:"request_timeout_seconds"`
	// EncryptionKey decrypts user_oauth.access_token (SESSDATA) — shared with
	// app-user via SECURITY__API_KEY_ENCRYPTION_KEY (AES-256-GCM, base64(12B
	// nonce‖ct); format pinned by app-user's compat_test.go).
	EncryptionKey string `yaml:"-"`
}

type CORSConfig struct {
	AllowOrigins []string `yaml:"allow_origins"`
}

// Load parses embedded default.yaml and applies env overrides. Best-effort
// loads project-root .env (docker injects env directly).
func loadBili(yamlBytes []byte) (*BiliConfig, error) {
	// app-go/app-user sits two levels below project root; .env lives at root.
	_ = godotenv.Load("../../.env")
	_ = godotenv.Load("../.env")

	var cfg BiliConfig
	if err := yaml.Unmarshal(yamlBytes, &cfg); err != nil {
		return nil, fmt.Errorf("parse default.yaml: %w", err)
	}
	if err := applyBiliEnv(&cfg); err != nil {
		return nil, err
	}
	cfg.TaskRecovery.applyDefaults()
	return &cfg, nil
}

func applyBiliEnv(cfg *BiliConfig) error {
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

	// ── shared secret env vars (same names as the other services) ──
	if v := get("MONGO__URI"); v != "" {
		cfg.Mongo.URI = v
	}
	if v := get("REDIS__URL"); v != "" {
		cfg.Redis.URL = v
	}
	if v := get("AI_GATEWAY__API_KEY"); v != "" {
		cfg.ASR.APIKey = v
	}
	if v := get("AI_GATEWAY__BASE_URL"); v != "" {
		cfg.ASR.BaseURL = v
	}
	// user_oauth SESSDATA decrypt key — shared with app-user (compat fixture).
	if v := get("SECURITY__API_KEY_ENCRYPTION_KEY"); v != "" {
		cfg.Bili.EncryptionKey = v
	}
	// _FILE convention: the master key lives in a dedicated secret file
	// (docker volume mount / local secrets/ dir) and wins over the env var.
	if v, err := secretFromFile("SECURITY__API_KEY_ENCRYPTION_KEY_FILE"); err != nil {
		return err
	} else if v != "" {
		cfg.Bili.EncryptionKey = v
	}
	// internal M2M guard (AI stack scope reads); compose injects the shared
	// consumer key under the APPBILI__-prefixed name.
	if v := get("APPBILI__INTERNAL__API_KEY"); v != "" {
		cfg.Internal.APIKey = v
	}

	// ── APPBILI__-prefixed overrides (highest priority) ──
	if v := get("APPBILI__RDBMS__URL"); v != "" {
		cfg.RDBMS.URL = v
	}
	if v := get("APPBILI__MONGO__URI"); v != "" {
		cfg.Mongo.URI = v
	}
	if v := get("APPBILI__REDIS__URL"); v != "" {
		cfg.Redis.URL = v
	}
	if v := get("APPBILI__ASR__API_KEY"); v != "" {
		cfg.ASR.APIKey = v
	}
	if v := get("APPBILI__ASR__BASE_URL"); v != "" {
		cfg.ASR.BaseURL = v
	}
	atoi("APPBILI__SERVER__PORT", &cfg.Server.Port)
	if b, ok := getBool("APPBILI__APP__DEBUG"); ok {
		cfg.App.Debug = b
	}
	if v := get("APPBILI__BILI__PROXY"); v != "" {
		cfg.Bili.Proxy = v
	}
	if v := get("APPBILI__LOG__LEVEL"); v != "" {
		cfg.Log.Level = v
	}
	if v := get("APPBILI__LOG__OUTPUT"); v != "" {
		cfg.Log.Output = v
	}
	if v := get("APPBILI__LOG__FORMAT"); v != "" {
		cfg.Log.Format = v
	}
	if v := get("APPBILI__LOG__FILE__PATH"); v != "" {
		cfg.Log.File.Path = v
	}
	atoi("APPBILI__TASK_RECOVERY__JANITOR_INTERVAL_SECONDS", &cfg.TaskRecovery.JanitorIntervalSeconds)
	atoi("APPBILI__TASK_RECOVERY__HEARTBEAT_SECONDS", &cfg.TaskRecovery.HeartbeatSeconds)
	atoi("APPBILI__TASK_RECOVERY__BUILD_STALE_SECONDS", &cfg.TaskRecovery.BuildStaleSeconds)
	atoi("APPBILI__TASK_RECOVERY__ASR_STALE_SECONDS", &cfg.TaskRecovery.ASRStaleSeconds)
	return nil
}

// secretFromFile implements the _FILE convention for secrets: when <NAME>_FILE
// is set, the secret is read from that path (docker volume / k8s secret mount,
// or the local secrets/ dir) and overrides the direct env var. Unset = no-op.

// Validate fails loud on config that would silently break the service.
func validateBili(cfg *BiliConfig) error {
	if strings.TrimSpace(cfg.RDBMS.URL) == "" {
		return fmt.Errorf("rdbms.url is required (APPBILI__RDBMS__URL)")
	}
	if strings.TrimSpace(cfg.ASR.APIKey) == "" {
		return fmt.Errorf("asr.api_key is required (AI_GATEWAY__API_KEY)")
	}
	return nil
}
