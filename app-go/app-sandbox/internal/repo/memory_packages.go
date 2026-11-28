package repo

import (
	"context"
	"sort"
	"strings"
	"time"

	"app-sandbox/internal/model"
)

// In-memory package layer/build/installed/event stores (tests + fake demo).
// They share the Memory mutex so a test can drive the full package pipeline
// without MySQL; rows are copied on read/write like every other table.

func clonePackageBuild(b model.SandboxPackageBuild) model.SandboxPackageBuild {
	b.StartedAt = timePtrCopy(b.StartedAt)
	b.FinishedAt = timePtrCopy(b.FinishedAt)
	return b
}

func packageEventKey(name, module, source string) string {
	return strings.ToLower(name) + "|" + strings.ToLower(module) + "|" + source
}

func (m *Memory) GetActiveLayer(_ context.Context) (*model.SandboxPackageLayer, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	if m.packageLayer == nil {
		return nil, ErrNotFound
	}
	row := *m.packageLayer
	return &row, nil
}

func (m *Memory) SaveActiveLayer(_ context.Context, layer *model.SandboxPackageLayer) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if layer.ID == 0 {
		layer.ID = model.PackageLayerRowID
	}
	row := *layer
	m.packageLayer = &row
	return nil
}

func (m *Memory) CreateBuild(_ context.Context, build *model.SandboxPackageBuild) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, ok := m.packageBuilds[build.ID]; ok {
		return ErrDuplicate
	}
	m.packageBuilds[build.ID] = clonePackageBuild(*build)
	return nil
}

func (m *Memory) GetBuild(_ context.Context, id string) (*model.SandboxPackageBuild, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	b, ok := m.packageBuilds[id]
	if !ok {
		return nil, ErrNotFound
	}
	out := clonePackageBuild(b)
	return &out, nil
}

func (m *Memory) UpdateBuild(_ context.Context, build *model.SandboxPackageBuild) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, ok := m.packageBuilds[build.ID]; !ok {
		return ErrNotFound
	}
	m.packageBuilds[build.ID] = clonePackageBuild(*build)
	return nil
}

func (m *Memory) ListBuilds(_ context.Context, limit int) ([]model.SandboxPackageBuild, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make([]model.SandboxPackageBuild, 0, len(m.packageBuilds))
	for _, b := range m.packageBuilds {
		out = append(out, clonePackageBuild(b))
	}
	sort.SliceStable(out, func(i, j int) bool {
		if !out[i].CreatedAt.Equal(out[j].CreatedAt) {
			return out[i].CreatedAt.After(out[j].CreatedAt)
		}
		return out[i].ID > out[j].ID
	})
	limit = clampLimit(limit)
	if len(out) > limit {
		out = out[:limit]
	}
	return out, nil
}

func (m *Memory) MarkStaleBuildsFailed(_ context.Context, now time.Time, reason string) (int64, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	var n int64
	finished := now.UTC()
	for id, b := range m.packageBuilds {
		if b.Status != model.PackageStatusQueued && b.Status != model.PackageStatusResolving && b.Status != model.PackageStatusInstalling {
			continue
		}
		b.Status = model.PackageStatusFailed
		b.Stage = "failed"
		b.Error = truncatePackageError(reason)
		b.FinishedAt = timePtrCopy(&finished)
		m.packageBuilds[id] = b
		n++
	}
	return n, nil
}

func (m *Memory) ListInstalledPackages(_ context.Context) ([]model.SandboxPackage, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make([]model.SandboxPackage, 0, len(m.installedPackages))
	for _, p := range m.installedPackages {
		out = append(out, p)
	}
	sort.SliceStable(out, func(i, j int) bool { return strings.ToLower(out[i].Name) < strings.ToLower(out[j].Name) })
	return out, nil
}

func (m *Memory) ReplaceInstalledPackages(_ context.Context, packages []model.SandboxPackage) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.installedPackages = make(map[string]model.SandboxPackage, len(packages))
	for _, p := range packages {
		m.installedPackages[strings.ToLower(p.Name)] = p
	}
	return nil
}

func (m *Memory) UpsertPackageEvent(_ context.Context, event *model.SandboxPackageEvent) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	key := packageEventKey(event.Name, event.Module, event.Source)
	if existing, ok := m.packageEvents[key]; ok {
		existing.Count++
		if event.LastSeenAt.After(existing.LastSeenAt) {
			existing.LastSeenAt = event.LastSeenAt
		}
		m.packageEvents[key] = existing
		return nil
	}
	row := *event
	if row.Count <= 0 {
		row.Count = 1
	}
	m.packageEvents[key] = row
	return nil
}

func (m *Memory) ListPackageEvents(_ context.Context, source string, limit int) ([]model.SandboxPackageEvent, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make([]model.SandboxPackageEvent, 0, len(m.packageEvents))
	for _, e := range m.packageEvents {
		if source != "" && e.Source != source {
			continue
		}
		out = append(out, e)
	}
	sort.SliceStable(out, func(i, j int) bool {
		if out[i].Count != out[j].Count {
			return out[i].Count > out[j].Count
		}
		return out[i].Name < out[j].Name
	})
	limit = clampLimit(limit)
	if len(out) > limit {
		out = out[:limit]
	}
	return out, nil
}

// truncatePackageError bounds a persisted job error to the column width.
func truncatePackageError(s string) string {
	const max = 512
	if len(s) <= max {
		return s
	}
	return s[:max]
}
