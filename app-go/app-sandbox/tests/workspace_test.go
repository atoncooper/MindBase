package tests

import (
	"app-sandbox/tests/testutil/fakeruntime"
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"

	"app-sandbox/internal/config"
	"app-sandbox/internal/model"
	"app-sandbox/internal/runtime"
	. "app-sandbox/internal/service"
)

// workspaceCommands records every command the fake runtime executes so tests
// can assert the bootstrap / du / purge scripts without a real sandbox.
type workspaceCommands struct {
	mu    sync.Mutex
	lines []string
}

func (c *workspaceCommands) add(line string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.lines = append(c.lines, line)
}

func (c *workspaceCommands) all() []string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]string(nil), c.lines...)
}

func (c *workspaceCommands) find(substr string) bool {
	for _, line := range c.all() {
		if strings.Contains(line, substr) {
			return true
		}
	}
	return false
}

// workspaceFakeOptions answers the workspace lifecycle scripts: du (size),
// purge helper (find/rm), and everything else (init or the user code).
func workspaceFakeOptions(sizeBytes int64, commands *workspaceCommands) fakeruntime.FakeOptions {
	return fakeruntime.FakeOptions{
		Stdout: "code-output\n",
		ExecFn: func(_ context.Context, req runtime.ExecRequest) (*runtime.ExecResult, error) {
			if commands != nil {
				commands.add(req.Code)
			}
			switch {
			case strings.Contains(req.Code, "du -sb"):
				return &runtime.ExecResult{Stdout: fmt.Sprintf("%d\t/workspace\n", sizeBytes)}, nil
			case strings.Contains(req.Code, "du -sk"):
				return &runtime.ExecResult{Stdout: fmt.Sprintf("%d\t/workspace\n", sizeBytes/1024)}, nil
			case strings.Contains(req.Code, "find ") && strings.Contains(req.Code, "rm -rf"):
				return &runtime.ExecResult{ExitCode: 0}, nil
			default:
				return &runtime.ExecResult{Stdout: "code-output\n", StdoutBytes: 12}, nil
			}
		},
	}
}

func seedWorkspace(t *testing.T, env *testEnv, uid, used int64, expires, access time.Time) *model.SandboxWorkspace {
	t.Helper()
	row := &model.SandboxWorkspace{
		UID:          uid,
		VolumeName:   env.cfg.WorkspaceVolumeName(uid),
		Backend:      config.WorkspaceBackendPVC,
		State:        model.WorkspaceStateActive,
		UsedBytes:    used,
		ExpiresAt:    &expires,
		LastAccessAt: &access,
		CreatedAt:    time.Now().Add(-time.Hour),
		UpdatedAt:    time.Now().Add(-time.Hour),
	}
	if err := env.store.SaveWorkspace(context.Background(), row); err != nil {
		t.Fatalf("seed workspace: %v", err)
	}
	return row
}

// ── workspace lifecycle ──────────────────────────────────────────────

func TestWorkspaceCreatedAndInitializedOnLeaseAcquire(t *testing.T) {
	commands := &workspaceCommands{}
	env := newTestEnv(t, workspaceFakeOptions(0, commands), enableWorkspaceConfig)
	lease, err := env.leases.Acquire(context.Background(), LeaseRequest{UID: 7, ProjectID: "p1", Purpose: "academic"})
	if err != nil {
		t.Fatalf("acquire: %v", err)
	}
	if lease.RuntimeID == "" {
		t.Fatal("lease has no runtime id")
	}
	row, err := env.store.GetWorkspace(context.Background(), 7)
	if err != nil {
		t.Fatalf("workspace row missing after lease acquire: %v", err)
	}
	if row.VolumeName != "sandbox-ws-7" || row.Backend != config.WorkspaceBackendPVC {
		t.Fatalf("workspace row = %+v, want volume sandbox-ws-7 / pvc", row)
	}
	if row.State != model.WorkspaceStateActive || row.ExpiresAt == nil || !row.ExpiresAt.After(time.Now()) {
		t.Fatalf("workspace state/expiry = %+v", row)
	}
	commandsNow := commands.all()
	joined := strings.Join(commandsNow, "\n")
	for _, want := range []string{"mkdir -p", "/workspace/code", "/workspace/analysis/outputs", "/workspace/home", "ln -s"} {
		if !strings.Contains(joined, want) {
			t.Fatalf("init script missing %q:\n%s", want, joined)
		}
	}
}

func TestWorkspaceRowSurvivesLeaseRelease(t *testing.T) {
	env := newTestEnv(t, workspaceFakeOptions(2048, nil), enableWorkspaceConfig)
	lease, err := env.leases.Acquire(context.Background(), LeaseRequest{UID: 8, ProjectID: "p1", Purpose: "academic"})
	if err != nil {
		t.Fatalf("acquire: %v", err)
	}
	if _, err := env.leases.Release(context.Background(), lease.ID, "manual", "r1"); err != nil {
		t.Fatalf("release: %v", err)
	}
	if _, _, deletes := env.rt.Calls(); deletes != 1 {
		t.Fatalf("runtime deletes = %d, want 1 (sandbox only)", deletes)
	}
	row, err := env.store.GetWorkspace(context.Background(), 8)
	if err != nil {
		t.Fatalf("workspace row must survive lease release (never delete the volume): %v", err)
	}
	if row.VolumeName != "sandbox-ws-8" {
		t.Fatalf("workspace row changed: %+v", row)
	}
}

func TestWorkspaceMeasureUpdatesUsage(t *testing.T) {
	env := newTestEnv(t, workspaceFakeOptions(4096, nil), enableWorkspaceConfig)
	lease, err := env.leases.Acquire(context.Background(), LeaseRequest{UID: 9, ProjectID: "p1", Purpose: "academic"})
	if err != nil {
		t.Fatalf("acquire: %v", err)
	}
	env.workspace.AfterExecution(context.Background(), 9, lease.RuntimeID)
	row, err := env.store.GetWorkspace(context.Background(), 9)
	if err != nil {
		t.Fatalf("get workspace: %v", err)
	}
	if row.UsedBytes != 4096 {
		t.Fatalf("used_bytes = %d, want 4096", row.UsedBytes)
	}
	if row.LastWriteAt == nil {
		t.Fatal("last_write_at was not set")
	}
}

func TestWorkspaceQuotaRejectsExecutionBeforeContainer(t *testing.T) {
	env := newTestEnv(t, workspaceFakeOptions(8192, nil), enableWorkspaceConfig)
	now := time.Now()
	seedWorkspace(t, env, 10, 5000, now.Add(time.Hour), now)

	_, err := env.executions.Create(context.Background(), CreateRequest{
		UID: 10, ProjectID: "p1", Purpose: "academic", Language: "python", Code: "print(1)",
	})
	if err == nil {
		t.Fatal("expected a workspace storage quota rejection")
	}
	var quotaErr *QuotaExceededError
	if !errors.As(err, &quotaErr) {
		t.Fatalf("want QuotaExceededError, got %v", err)
	}
	if quotaErr.Kind != config.QuotaWorkspaceBytes || quotaErr.Tier != string(TierFree) || quotaErr.Limit != 1000 {
		t.Fatalf("quota error = %+v", quotaErr)
	}
	if !strings.Contains(quotaErr.Error(), "工作区已使用") {
		t.Fatalf("quota detail must be a clear Chinese message, got %q", quotaErr.Error())
	}
	// No execution row and no container: the rejection happens before lease work.
	rows, _ := env.store.ListExecutionsByUID(context.Background(), 10, 10)
	if len(rows) != 0 {
		t.Fatalf("quota rejection created %d execution rows", len(rows))
	}
	if creates, _, _ := env.rt.Calls(); creates != 0 {
		t.Fatalf("quota rejection started %d sandboxes", creates)
	}
}

func TestWorkspacePurgeRefusesActiveLeaseThenEmpties(t *testing.T) {
	commands := &workspaceCommands{}
	env := newTestEnv(t, workspaceFakeOptions(0, commands), enableWorkspaceConfig)
	ctx := context.Background()
	lease, err := env.leases.Acquire(ctx, LeaseRequest{UID: 11, ProjectID: "p1", Purpose: "academic"})
	if err != nil {
		t.Fatalf("acquire: %v", err)
	}
	if err := env.store.UpdateWorkspaceUsage(ctx, 11, 123, time.Now(), model.WorkspaceStateActive); err != nil {
		t.Fatalf("seed usage: %v", err)
	}
	if _, err := env.workspace.Purge(ctx, 11, "admin", "req-1"); !errors.Is(err, ErrWorkspaceBusy) {
		t.Fatalf("purge while leased = %v, want ErrWorkspaceBusy", err)
	}
	if _, err := env.leases.Release(ctx, lease.ID, "manual", "r1"); err != nil {
		t.Fatalf("release: %v", err)
	}
	freed, err := env.workspace.Purge(ctx, 11, "admin", "req-1")
	if err != nil {
		t.Fatalf("purge: %v", err)
	}
	if freed != 123 {
		t.Fatalf("freed bytes = %d, want 123", freed)
	}
	row, err := env.store.GetWorkspace(ctx, 11)
	if err != nil {
		t.Fatalf("get workspace: %v", err)
	}
	if row.UsedBytes != 0 || row.State != model.WorkspaceStateEmpty {
		t.Fatalf("purged workspace = %+v, want used=0/empty", row)
	}
	if !commands.find("rm -rf") {
		t.Fatalf("purge did not issue an rm -rf through the helper sandbox:\n%s", strings.Join(commands.all(), "\n"))
	}
	audits, _ := env.store.ListAuditByUID(ctx, 11, 20)
	found := false
	for _, a := range audits {
		if a.Action == model.AuditStorageWorkspacePurge && a.Actor == "admin" && a.RequestID == "req-1" {
			found = true
		}
	}
	if !found {
		t.Fatalf("storage.workspace.purge audit row missing: %+v", audits)
	}
}

func TestWorkspaceSweepExpiredAndOverQuota(t *testing.T) {
	env := newTestEnv(t, workspaceFakeOptions(0, nil), enableWorkspaceConfig)
	ctx := context.Background()
	now := time.Now()
	expiredUID, overUID, freshUID := int64(21), int64(22), int64(23)
	seedWorkspace(t, env, expiredUID, 10, now.Add(-time.Minute), now.Add(-48*time.Hour))
	seedWorkspace(t, env, overUID, 5000, now.Add(time.Hour), now.Add(-72*time.Hour))
	seedWorkspace(t, env, freshUID, 10, now.Add(time.Hour), now)

	report, err := env.sweeper.SweepWorkspacesOnce(ctx)
	if err != nil {
		t.Fatalf("sweep: %v", err)
	}
	if report.Expired != 1 || report.OverQuota != 1 {
		t.Fatalf("report = %+v, want expired=1 overQuota=1", report)
	}
	for _, uid := range []int64{expiredUID, overUID} {
		row, err := env.store.GetWorkspace(ctx, uid)
		if err != nil {
			t.Fatalf("get workspace %d: %v", uid, err)
		}
		if row.State != model.WorkspaceStateEmpty || row.UsedBytes != 0 {
			t.Fatalf("workspace %d after sweep = %+v, want empty/0", uid, row)
		}
	}
	fresh, err := env.store.GetWorkspace(ctx, freshUID)
	if err != nil {
		t.Fatalf("get fresh workspace: %v", err)
	}
	if fresh.State != model.WorkspaceStateActive || fresh.UsedBytes != 10 {
		t.Fatalf("under-quota fresh workspace was touched: %+v", fresh)
	}
}

func TestWorkspaceSweepSkipsWorkspaceWithActiveLease(t *testing.T) {
	env := newTestEnv(t, workspaceFakeOptions(0, nil), enableWorkspaceConfig)
	ctx := context.Background()
	if _, err := env.leases.Acquire(ctx, LeaseRequest{UID: 24, ProjectID: "p1", Purpose: "academic"}); err != nil {
		t.Fatalf("acquire: %v", err)
	}
	// Force the workspace past its TTL while the lease is still active.
	if err := env.store.UpdateWorkspaceUsage(ctx, 24, 777, time.Now(), model.WorkspaceStateActive); err != nil {
		t.Fatalf("seed usage: %v", err)
	}
	row, _ := env.store.GetWorkspace(ctx, 24)
	past := time.Now().Add(-time.Hour)
	row.ExpiresAt = &past
	if err := env.store.SaveWorkspace(ctx, row); err != nil {
		t.Fatalf("save workspace: %v", err)
	}
	report, err := env.sweeper.SweepWorkspacesOnce(ctx)
	if err != nil {
		t.Fatalf("sweep: %v", err)
	}
	if report.Skipped != 1 || report.Expired != 0 {
		t.Fatalf("report = %+v, want skipped=1 expired=0", report)
	}
	stored, _ := env.store.GetWorkspace(ctx, 24)
	if stored.UsedBytes != 777 {
		t.Fatalf("busy workspace was purged: %+v", stored)
	}
}
