// Package-level models for the smart-sandbox package layer (app-go/app-sandbox/README.md).
//
// The admin one-click install pipeline persists four tables:
//
//	sandbox_package_build   one async resolve/install job (queued..published/failed)
//	sandbox_package_layer   single row (id=1) with the active layer manifest
//	sandbox_package         normalized installed list of the active build
//	sandbox_package_event   missing-dependency telemetry (blocked installs/imports)
//
// The layer bytes live on a shared Docker named volume under v-<buildId>; only
// the row identity is stored here.
package model

import "time"

// Package job kinds and statuses (sandbox_package_build).
const (
	PackageKindResolve = "resolve"
	PackageKindInstall = "install"

	PackageStatusQueued     = "queued"
	PackageStatusResolving  = "resolving"
	PackageStatusInstalling = "installing"
	// PackageStatusPublished is the success terminal state for BOTH kinds: the
	// admin console polls until published|failed, and a resolved dry-run has no
	// separate status in the documented contract.
	PackageStatusPublished = "published"
	PackageStatusFailed    = "failed"
)

// PackageActiveStatuses are the non-terminal build states; a service restart
// marks any leftover row failed (the builder sandbox died with the process).
var PackageActiveStatuses = []string{PackageStatusQueued, PackageStatusResolving, PackageStatusInstalling}

// PackageEventSource values (sandbox_package_event.source).
const (
	PackageEventBlockedInstall = "blocked_install"
	PackageEventImportError    = "import_error"
)

// PackageLayerRowID is the fixed primary key of the single active-layer row.
const PackageLayerRowID = 1

// SandboxPackageEvent is one aggregated missing-dependency signal. name is the
// normalized distribution (module alias applied when known), module the import
// name that triggered it; UNIQUE(name, module, source) with count upserts.
type SandboxPackageEvent struct {
	ID              uint64    `gorm:"column:id;primaryKey;autoIncrement" json:"id"`
	Name            string    `gorm:"column:name;type:varchar(128);not null;default:'';uniqueIndex:idx_package_event_unique,priority:1" json:"name"`
	Module          string    `gorm:"column:module;type:varchar(128);not null;default:'';uniqueIndex:idx_package_event_unique,priority:2" json:"module"`
	Source          string    `gorm:"column:source;type:varchar(24);not null;default:'';uniqueIndex:idx_package_event_unique,priority:3;index:idx_package_event_source" json:"source"`
	Count           int64     `gorm:"column:count;not null;default:0" json:"count"`
	FirstSeenAt     time.Time `gorm:"column:first_seen_at" json:"firstSeenAt"`
	LastSeenAt      time.Time `gorm:"column:last_seen_at;index:idx_package_event_last" json:"lastSeenAt"`
	SampleUID       int64     `gorm:"column:sample_uid;not null;default:0" json:"sampleUid"`
	SamplePurpose   string    `gorm:"column:sample_purpose;type:varchar(32);not null;default:''" json:"samplePurpose"`
	SampleExecution string    `gorm:"column:sample_execution_id;type:varchar(36);not null;default:''" json:"sampleExecutionId"`
}

func (SandboxPackageEvent) TableName() string { return "sandbox_package_event" }

// SandboxPackageBuild is one async resolve/install job. specs_json is a JSON
// string array; resolved_json the resolved dependency tree; log_text the
// bounded build log (no secrets: the index URL is redacted).
type SandboxPackageBuild struct {
	ID            string     `gorm:"column:id;type:varchar(36);primaryKey" json:"id"`
	Kind          string     `gorm:"column:kind;type:varchar(16);not null;default:''" json:"kind"`
	SpecsJSON     string     `gorm:"column:specs_json;type:text" json:"specsJson"`
	Status        string     `gorm:"column:status;type:varchar(16);not null;default:'queued';index:idx_package_build_status,priority:1" json:"status"`
	Stage         string     `gorm:"column:stage;type:varchar(32);not null;default:''" json:"stage"`
	ResolvedJSON  string     `gorm:"column:resolved_json;type:longtext" json:"resolvedJson"`
	LogText       string     `gorm:"column:log_text;type:mediumtext" json:"logText"`
	VolumeSubpath string     `gorm:"column:volume_subpath;type:varchar(64);not null;default:''" json:"volumeSubpath"`
	PythonVersion string     `gorm:"column:python_version;type:varchar(16);not null;default:''" json:"pythonVersion"`
	CreatedBy     string     `gorm:"column:created_by;type:varchar(64);not null;default:''" json:"createdBy"`
	Error         string     `gorm:"column:error;type:varchar(512);not null;default:''" json:"error"`
	CreatedAt     time.Time  `gorm:"column:created_at;index:idx_package_build_created" json:"createdAt"`
	StartedAt     *time.Time `gorm:"column:started_at" json:"startedAt,omitempty"`
	FinishedAt    *time.Time `gorm:"column:finished_at" json:"finishedAt,omitempty"`
}

func (SandboxPackageBuild) TableName() string { return "sandbox_package_build" }

// SandboxPackageLayer is the single-row active package-layer manifest. The
// read-only mount subPath (v-<buildId>) is part of the lease spec hash, so a
// switch never reuses a sandbox with the previous layer.
type SandboxPackageLayer struct {
	ID             int       `gorm:"column:id;type:tinyint;primaryKey;autoIncrement:false" json:"id"`
	ActiveBuildID  string    `gorm:"column:active_build_id;type:varchar(36);not null;default:''" json:"activeBuildId"`
	ActiveSubPath  string    `gorm:"column:active_subpath;type:varchar(64);not null;default:''" json:"activeSubpath"`
	PackagesJSON   string    `gorm:"column:packages_json;type:longtext" json:"packagesJson"`
	PythonVersion  string    `gorm:"column:python_version;type:varchar(16);not null;default:''" json:"pythonVersion"`
	SpecsJSON      string    `gorm:"column:specs_json;type:text" json:"specsJson"`
	TotalSizeBytes int64     `gorm:"column:total_size_bytes;not null;default:0" json:"totalSizeBytes"`
	UpdatedAt      time.Time `gorm:"column:updated_at" json:"updatedAt"`
}

func (SandboxPackageLayer) TableName() string { return "sandbox_package_layer" }

// SandboxPackage is one installed package of the active build (normalized
// mirror of the layer manifest, keyed by distribution name).
type SandboxPackage struct {
	Name        string    `gorm:"column:name;type:varchar(128);primaryKey;autoIncrement:false" json:"name"`
	Version     string    `gorm:"column:version;type:varchar(64);not null;default:''" json:"version"`
	SizeBytes   int64     `gorm:"column:size_bytes;not null;default:0" json:"sizeBytes"`
	Source      string    `gorm:"column:source;type:varchar(32);not null;default:''" json:"source"`
	InstalledAt time.Time `gorm:"column:installed_at" json:"installedAt"`
	BuildID     string    `gorm:"column:build_id;type:varchar(36);not null;default:'';index:idx_package_build" json:"buildId"`
}

func (SandboxPackage) TableName() string { return "sandbox_package" }

// IsPackageTerminal reports whether a build status is final.
func IsPackageTerminal(status string) bool {
	return status == PackageStatusPublished || status == PackageStatusFailed
}
