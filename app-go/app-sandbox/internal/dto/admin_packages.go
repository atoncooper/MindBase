package dto

import (
	"time"

	"app-sandbox/internal/model"
	"app-sandbox/internal/service"
)

// Package-layer admin wire contract (app-go/app-sandbox/README.md): GET/POST
// /internal/admin/packages*. snake_case; the admin console (frontend-admin
// src/api/sandbox.ts) consumes these fields directly through the app-admin
// pass-through proxy. Optional fields stay nullable rather than being omitted,
// so the SPA can render stable tables before the first build.

// PackageResolvedView is one resolved dependency row.
type PackageResolvedView struct {
	Name      string `json:"name"`
	Version   string `json:"version"`
	SizeBytes int64  `json:"size_bytes"`
	Source    string `json:"source,omitempty"`
}

// PackageResolvedTreeView is the resolved dependency tree of one build.
type PackageResolvedTreeView struct {
	Packages       []PackageResolvedView `json:"packages"`
	Conflicts      []string              `json:"conflicts"`
	TotalSizeBytes int64                 `json:"total_size_bytes"`
	Python         string                `json:"python"`
}

// PackageActiveLayerView is the active layer manifest.
type PackageActiveLayerView struct {
	BuildID        string                `json:"build_id"`
	Subpath        string                `json:"subpath"`
	PythonVersion  string                `json:"python_version"`
	ActivatedAt    *time.Time            `json:"activated_at"`
	UpdatedAt      *time.Time            `json:"updated_at"`
	PackageCount   int                   `json:"package_count"`
	TotalSizeBytes int64                 `json:"total_size_bytes"`
	Specs          []string              `json:"specs"`
	Packages       []PackageResolvedView `json:"packages"`
}

// PackageInstalledView is one installed package of the active build.
type PackageInstalledView struct {
	Name        string     `json:"name"`
	Version     string     `json:"version"`
	SizeBytes   int64      `json:"size_bytes"`
	Source      string     `json:"source"`
	InstalledAt *time.Time `json:"installed_at"`
	BuildID     string     `json:"build_id"`
}

// PackageLayerStatusView is the layer volume capacity status.
type PackageLayerStatusView struct {
	Volume    string `json:"volume"`
	MaxBytes  int64  `json:"max_bytes"`
	UsedBytes int64  `json:"used_bytes"`
}

// PackageView is GET /internal/admin/packages.
type PackageView struct {
	Active      *PackageActiveLayerView `json:"active"`
	Packages    []PackageInstalledView  `json:"packages"`
	Installed   []PackageInstalledView  `json:"installed"`
	Layer       PackageLayerStatusView  `json:"layer"`
	LayerVolume string                  `json:"layer_volume"`
	Enabled     bool                    `json:"enabled"`
}

// PackageEventView is one missing-dependency telemetry row.
type PackageEventView struct {
	Name            string     `json:"name"`
	Module          string     `json:"module"`
	Source          string     `json:"source"`
	Count           int64      `json:"count"`
	FirstSeenAt     *time.Time `json:"first_seen_at"`
	LastSeenAt      *time.Time `json:"last_seen_at"`
	SampleUID       *int64     `json:"sample_uid"`
	SamplePurpose   string     `json:"sample_purpose"`
	SampleExecution string     `json:"sample_execution_id"`
}

// PackageEventList is GET /internal/admin/packages/events.
type PackageEventList struct {
	Items []PackageEventView `json:"items"`
	Total int                `json:"total"`
}

// PackageJobView is one resolve/install job.
type PackageJobView struct {
	ID            string                   `json:"id"`
	Kind          string                   `json:"kind"`
	Status        string                   `json:"status"`
	Stage         string                   `json:"stage"`
	Specs         []string                 `json:"specs"`
	Resolved      *PackageResolvedTreeView `json:"resolved"`
	Log           string                   `json:"log"`
	Error         string                   `json:"error"`
	VolumeSubpath string                   `json:"volume_subpath"`
	PythonVersion string                   `json:"python_version"`
	CreatedBy     string                   `json:"created_by"`
	CreatedAt     *time.Time               `json:"created_at"`
	StartedAt     *time.Time               `json:"started_at"`
	FinishedAt    *time.Time               `json:"finished_at"`
}

// PackageJobList is GET /internal/admin/packages/jobs.
type PackageJobList struct {
	Items []PackageJobView `json:"items"`
	Total int              `json:"total"`
	Limit int              `json:"limit"`
}

// PackageJobStarted is the POST resolve/install response ({job_id}).
type PackageJobStarted struct {
	JobID string `json:"job_id"`
}

// PackageRollbackResponse is POST /internal/admin/packages/rollback.
type PackageRollbackResponse struct {
	Active *PackageActiveLayerView `json:"active"`
}

// PackageSearchItemView is one PyPI project-name search hit.
type PackageSearchItemView struct {
	Name string `json:"name"`
}

// PackageSearchResponse is GET /internal/admin/packages/search. IndexReady is
// true whenever the answer comes from a loaded index (the endpoint answers 503
// instead of a partial result when the index cannot be loaded).
type PackageSearchResponse struct {
	Items      []PackageSearchItemView `json:"items"`
	Query      string                  `json:"query"`
	Total      int                     `json:"total"`
	IndexReady bool                    `json:"index_ready"`
}

// PackageVersionsResponse is GET /internal/admin/packages/versions.
type PackageVersionsResponse struct {
	Name          string   `json:"name"`
	LatestVersion string   `json:"latest_version"`
	Summary       string   `json:"summary"`
	Versions      []string `json:"versions"`
}

// NewPackageJobStarted maps a freshly queued job onto the response.
func NewPackageJobStarted(build *model.SandboxPackageBuild) PackageJobStarted {
	if build == nil {
		return PackageJobStarted{}
	}
	return PackageJobStarted{JobID: build.ID}
}

// NewPackageView maps the package snapshot.
func NewPackageView(snapshot service.PackageSnapshot) PackageView {
	view := PackageView{
		Packages:    make([]PackageInstalledView, 0, len(snapshot.Packages)),
		Installed:   make([]PackageInstalledView, 0, len(snapshot.Packages)),
		LayerVolume: snapshot.LayerVolume,
		Enabled:     snapshot.Enabled,
		Layer: PackageLayerStatusView{
			Volume:    snapshot.LayerVolume,
			MaxBytes:  snapshot.MaxLayerBytes,
			UsedBytes: snapshot.Active.TotalSizeBytes,
		},
	}
	for _, pkg := range snapshot.Packages {
		item := PackageInstalledView{
			Name: pkg.Name, Version: pkg.Version, SizeBytes: pkg.SizeBytes,
			Source: pkg.Source, BuildID: pkg.BuildID,
		}
		if !pkg.InstalledAt.IsZero() {
			stamp := pkg.InstalledAt
			item.InstalledAt = &stamp
		}
		view.Packages = append(view.Packages, item)
		view.Installed = append(view.Installed, item)
	}
	if layer := snapshot.Layer; layer != nil {
		active := &PackageActiveLayerView{
			BuildID:        layer.ActiveBuildID,
			Subpath:        layer.ActiveSubPath,
			PythonVersion:  layer.PythonVersion,
			PackageCount:   len(snapshot.Active.Packages),
			TotalSizeBytes: layer.TotalSizeBytes,
			Specs:          service.DecodePackageSpecs(layer.SpecsJSON),
			Packages:       newResolvedViews(snapshot.Active.Packages),
		}
		if !layer.UpdatedAt.IsZero() {
			stamp := layer.UpdatedAt
			active.ActivatedAt = &stamp
			active.UpdatedAt = &stamp
		}
		if active.TotalSizeBytes == 0 {
			active.TotalSizeBytes = snapshot.Active.TotalSizeBytes
		}
		if view.Layer.UsedBytes == 0 {
			view.Layer.UsedBytes = active.TotalSizeBytes
		}
		view.Active = active
	}
	return view
}

// NewPackageEventList maps the telemetry rows.
func NewPackageEventList(events []model.SandboxPackageEvent) PackageEventList {
	items := make([]PackageEventView, 0, len(events))
	for _, event := range events {
		view := PackageEventView{
			Name: event.Name, Module: event.Module, Source: event.Source, Count: event.Count,
			SamplePurpose: event.SamplePurpose, SampleExecution: event.SampleExecution,
		}
		if !event.FirstSeenAt.IsZero() {
			stamp := event.FirstSeenAt
			view.FirstSeenAt = &stamp
		}
		if !event.LastSeenAt.IsZero() {
			stamp := event.LastSeenAt
			view.LastSeenAt = &stamp
		}
		if event.SampleUID != 0 {
			uid := event.SampleUID
			view.SampleUID = &uid
		}
		items = append(items, view)
	}
	return PackageEventList{Items: items, Total: len(items)}
}

// NewPackageJobView maps one build job.
func NewPackageJobView(build *model.SandboxPackageBuild) PackageJobView {
	view := PackageJobView{
		ID: build.ID, Kind: build.Kind, Status: build.Status, Stage: build.Stage,
		Specs: service.DecodePackageSpecs(build.SpecsJSON), Log: build.LogText,
		Error: build.Error, VolumeSubpath: build.VolumeSubpath, PythonVersion: build.PythonVersion,
		CreatedBy: build.CreatedBy, StartedAt: build.StartedAt, FinishedAt: build.FinishedAt,
	}
	if !build.CreatedAt.IsZero() {
		stamp := build.CreatedAt
		view.CreatedAt = &stamp
	}
	if view.Specs == nil {
		view.Specs = []string{}
	}
	if tree, err := service.DecodeResolvedTree(build.ResolvedJSON); err == nil && len(tree.Packages) > 0 {
		view.Resolved = &PackageResolvedTreeView{
			Packages: newResolvedViews(tree.Packages), Conflicts: tree.Conflicts,
			TotalSizeBytes: tree.TotalSizeBytes, Python: tree.Python,
		}
	}
	return view
}

// NewPackageJobList maps the recent jobs.
func NewPackageJobList(jobs []model.SandboxPackageBuild, limit int) PackageJobList {
	items := make([]PackageJobView, 0, len(jobs))
	for i := range jobs {
		items = append(items, NewPackageJobView(&jobs[i]))
	}
	return PackageJobList{Items: items, Total: len(items), Limit: limit}
}

// NewPackageRollbackResponse maps a rollback activation.
func NewPackageRollbackResponse(layer *model.SandboxPackageLayer, active service.ResolvedTree) PackageRollbackResponse {
	if layer == nil {
		return PackageRollbackResponse{}
	}
	view := &PackageActiveLayerView{
		BuildID: layer.ActiveBuildID, Subpath: layer.ActiveSubPath,
		PythonVersion: layer.PythonVersion, PackageCount: len(active.Packages),
		TotalSizeBytes: layer.TotalSizeBytes, Specs: service.DecodePackageSpecs(layer.SpecsJSON),
		Packages: newResolvedViews(active.Packages),
	}
	if !layer.UpdatedAt.IsZero() {
		stamp := layer.UpdatedAt
		view.ActivatedAt = &stamp
		view.UpdatedAt = &stamp
	}
	return PackageRollbackResponse{Active: view}
}

// NewPackageSearchResponse maps the search hits onto the wire contract.
func NewPackageSearchResponse(query string, hits []service.PackageSearchHit) PackageSearchResponse {
	items := make([]PackageSearchItemView, 0, len(hits))
	for _, hit := range hits {
		items = append(items, PackageSearchItemView{Name: hit.Name})
	}
	return PackageSearchResponse{Items: items, Query: query, Total: len(items), IndexReady: true}
}

// NewPackageVersionsResponse maps a version listing onto the wire contract.
func NewPackageVersionsResponse(info *service.PackageVersionInfo) PackageVersionsResponse {
	if info == nil {
		return PackageVersionsResponse{Versions: []string{}}
	}
	versions := info.Versions
	if versions == nil {
		versions = []string{}
	}
	return PackageVersionsResponse{
		Name: info.Name, LatestVersion: info.LatestVersion,
		Summary: info.Summary, Versions: versions,
	}
}

func newResolvedViews(packages []service.ResolvedPackage) []PackageResolvedView {
	out := make([]PackageResolvedView, 0, len(packages))
	for _, pkg := range packages {
		out = append(out, PackageResolvedView{Name: pkg.Name, Version: pkg.Version, SizeBytes: pkg.SizeBytes, Source: pkg.Source})
	}
	return out
}
