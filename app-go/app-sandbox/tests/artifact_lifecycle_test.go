package tests

import (
	"app-sandbox/tests/testutil/fakeruntime"
	"context"
	"fmt"
	"strings"
	"testing"
	"time"

	"app-sandbox/internal/config"
	"app-sandbox/internal/model"

	. "app-sandbox/internal/service"
)

func artifactCandidate(name string, size int64, sha string) ArtifactCandidate {
	return ArtifactCandidate{Name: name, SizeBytes: size, SHA256: sha, ContentType: "text/plain"}
}

func seedArtifact(t *testing.T, env *testEnv, row model.SandboxArtifact, object string) {
	t.Helper()
	if row.ID == "" {
		row.ID = fmt.Sprintf("artifact-%s", row.ExecutionID)
	}
	if err := env.store.CreateArtifacts(context.Background(), []model.SandboxArtifact{row}); err != nil {
		t.Fatalf("seed artifact: %v", err)
	}
	if object != "" {
		env.artifacts.SeedObject(object, row.SizeBytes)
	}
}

// TestArtifactObjectKeyLayout pins the contract key layout
// sandbox/{uid}/{yyyy}/{mm}/{executionId}/{sha16}-{name}.
func TestArtifactObjectKeyLayout(t *testing.T) {
	env := newTestEnv(t, RuntimeDefaults(), nil)
	sha := strings.Repeat("a", 64)
	env.artifacts.SetCandidates(artifactCandidate("out.txt", 12, sha))
	exec := env.mustCreate(t, CreateRequest{UID: 30, ProjectID: "p1", Purpose: "academic", Language: "python", Code: "print(1)"})
	terminal := env.waitTerminal(t, 30, exec.ID)
	if terminal.Status != model.ExecStatusSucceeded {
		t.Fatalf("execution status = %s (%s)", terminal.Status, terminal.ErrorCode)
	}
	rows, err := env.store.ListArtifactsByExecution(context.Background(), exec.ID)
	if err != nil {
		t.Fatalf("list artifacts: %v", err)
	}
	if len(rows) != 1 {
		t.Fatalf("artifact rows = %d, want 1", len(rows))
	}
	prefix := fmt.Sprintf("sandbox/30/%s/%s/", exec.CreatedAt.UTC().Format("2006/01"), exec.ID)
	want := prefix + strings.Repeat("a", 16) + "-out.txt"
	if rows[0].ObjectKey != want {
		t.Fatalf("object key = %q, want %q", rows[0].ObjectKey, want)
	}
	if rows[0].SHA256 != sha || rows[0].SizeBytes != 12 {
		t.Fatalf("artifact row = %+v", rows[0])
	}
}

func TestArtifactTTLAssignedFromTier(t *testing.T) {
	env := newTestEnv(t, RuntimeDefaults(), func(cfg *config.Config, _ *fakeruntime.Fake) {
		cfg.Artifacts.TTLByTier = map[string]int64{"free": 3600}
	})
	sha := strings.Repeat("b", 64)
	env.artifacts.SetCandidates(artifactCandidate("result.csv", 5, sha))
	exec := env.mustCreate(t, CreateRequest{UID: 31, ProjectID: "p1", Purpose: "academic", Language: "python", Code: "print(1)"})
	env.waitTerminal(t, 31, exec.ID)
	rows, _ := env.store.ListArtifactsByExecution(context.Background(), exec.ID)
	if len(rows) != 1 {
		t.Fatalf("artifact rows = %d, want 1", len(rows))
	}
	if rows[0].ExpiresAt == nil {
		t.Fatal("free-tier artifact has no expires_at")
	}
	ttl := time.Until(*rows[0].ExpiresAt)
	if ttl < 55*time.Minute || ttl > 65*time.Minute {
		t.Fatalf("artifact TTL = %v, want ~1h", ttl)
	}
}

func TestArtifactExpirySweepDeletesObjectAndRow(t *testing.T) {
	env := newTestEnv(t, RuntimeDefaults(), nil)
	ctx := context.Background()
	past := time.Now().Add(-time.Hour)
	key := "sandbox/32/2026/01/exec-expired/cccccccccccccccc-old.txt"
	seedArtifact(t, env, model.SandboxArtifact{
		ID: "expired-1", ExecutionID: "exec-expired", UID: 32, Name: "old.txt",
		ObjectKey: key, SizeBytes: 10, CreatedAt: past.Add(-24 * time.Hour), ExpiresAt: &past,
	}, key)
	report, err := env.sweeper.SweepArtifactsOnce(ctx)
	if err != nil {
		t.Fatalf("artifact sweep: %v", err)
	}
	if report.Expired != 1 {
		t.Fatalf("report = %+v, want expired=1", report)
	}
	rows, _ := env.store.ListArtifactsByExecution(ctx, "exec-expired")
	if len(rows) != 0 {
		t.Fatalf("expired artifact row survived: %+v", rows)
	}
	deleted := env.artifacts.DeletedKeys()
	if len(deleted) != 1 || deleted[0] != key {
		t.Fatalf("deleted objects = %v, want [%s]", deleted, key)
	}
}

func TestArtifactOverQuotaSweepPrunesLRU(t *testing.T) {
	env := newTestEnv(t, RuntimeDefaults(), func(cfg *config.Config, _ *fakeruntime.Fake) {
		cfg.Artifacts.QuotaByTier = map[string]int64{"free": 100}
	})
	ctx := context.Background()
	oldAccess := time.Now().Add(-2 * time.Hour)
	recent := time.Now()
	oldKey := "sandbox/33/2026/01/exec-old/dddddddddddddddd-old.bin"
	newKey := "sandbox/33/2026/01/exec-new/eeeeeeeeeeeeeeee-new.bin"
	seedArtifact(t, env, model.SandboxArtifact{
		ID: "old", ExecutionID: "exec-old", UID: 33, Name: "old.bin", ObjectKey: oldKey,
		SizeBytes: 60, CreatedAt: oldAccess, LastAccessAt: &oldAccess,
	}, oldKey)
	seedArtifact(t, env, model.SandboxArtifact{
		ID: "new", ExecutionID: "exec-new", UID: 33, Name: "new.bin", ObjectKey: newKey,
		SizeBytes: 60, CreatedAt: recent, LastAccessAt: &recent,
	}, newKey)

	report, err := env.sweeper.SweepArtifactsOnce(ctx)
	if err != nil {
		t.Fatalf("artifact sweep: %v", err)
	}
	if report.OverQuotaUIDs != 1 || report.Pruned != 1 {
		t.Fatalf("report = %+v, want overQuotaUids=1 pruned=1", report)
	}
	rows, _ := env.store.ListArtifactsByUID(ctx, 33, "", 10)
	if len(rows) != 1 || rows[0].ID != "new" {
		t.Fatalf("remaining artifacts = %+v, want only the recently used one", rows)
	}
	deleted := env.artifacts.DeletedKeys()
	if len(deleted) != 1 || deleted[0] != oldKey {
		t.Fatalf("deleted objects = %v, want the LRU object %s", deleted, oldKey)
	}
}

func TestArtifactUploadPrunesLRUToMakeRoom(t *testing.T) {
	env := newTestEnv(t, RuntimeDefaults(), func(cfg *config.Config, _ *fakeruntime.Fake) {
		cfg.Artifacts.QuotaByTier = map[string]int64{"free": 100}
	})
	ctx := context.Background()
	oldAccess := time.Now().Add(-time.Hour)
	oldKey := "sandbox/34/2026/01/exec-old/1111111111111111-old.bin"
	seedArtifact(t, env, model.SandboxArtifact{
		ID: "old", ExecutionID: "exec-old", UID: 34, Name: "old.bin", ObjectKey: oldKey,
		SizeBytes: 90, CreatedAt: oldAccess, LastAccessAt: &oldAccess,
	}, oldKey)
	sha := strings.Repeat("f", 64)
	env.artifacts.SetCandidates(artifactCandidate("new.bin", 20, sha))
	exec := env.mustCreate(t, CreateRequest{UID: 34, ProjectID: "p1", Purpose: "academic", Language: "python", Code: "print(1)"})
	terminal := env.waitTerminal(t, 34, exec.ID)
	if terminal.Status != model.ExecStatusSucceeded {
		t.Fatalf("execution status = %s (%s)", terminal.Status, terminal.ErrorCode)
	}
	rows, _ := env.store.ListArtifactsByExecution(ctx, exec.ID)
	if len(rows) != 1 || rows[0].Name != "new.bin" {
		t.Fatalf("new artifact rows = %+v, want the new.bin row", rows)
	}
	oldRows, _ := env.store.ListArtifactsByExecution(ctx, "exec-old")
	if len(oldRows) != 0 {
		t.Fatalf("LRU artifact was not pruned: %+v", oldRows)
	}
	deleted := env.artifacts.DeletedKeys()
	if len(deleted) == 0 || deleted[0] != oldKey {
		t.Fatalf("deleted objects = %v, want %s", deleted, oldKey)
	}
}

func TestArtifactStorageQuotaSkipsButExecutionSucceeds(t *testing.T) {
	env := newTestEnv(t, RuntimeDefaults(), func(cfg *config.Config, _ *fakeruntime.Fake) {
		cfg.Artifacts.QuotaByTier = map[string]int64{"free": 100}
	})
	ctx := context.Background()
	pinnedKey := "sandbox/35/2026/01/exec-pinned/2222222222222222-pinned.bin"
	access := time.Now().Add(-time.Hour)
	seedArtifact(t, env, model.SandboxArtifact{
		ID: "pinned", ExecutionID: "exec-pinned", UID: 35, Name: "pinned.bin", ObjectKey: pinnedKey,
		SizeBytes: 200, Pinned: true, CreatedAt: access, LastAccessAt: &access,
	}, pinnedKey)
	env.artifacts.SetCandidates(artifactCandidate("extra.txt", 10, strings.Repeat("9", 64)))

	exec := env.mustCreate(t, CreateRequest{UID: 35, ProjectID: "p1", Purpose: "academic", Language: "python", Code: "print(1)"})
	terminal := env.waitTerminal(t, 35, exec.ID)
	if terminal.Status != model.ExecStatusSucceeded {
		t.Fatalf("execution must succeed even when artifacts are skipped: %s (%s)", terminal.Status, terminal.ErrorCode)
	}
	rows, _ := env.store.ListArtifactsByExecution(ctx, exec.ID)
	if len(rows) != 0 {
		t.Fatalf("over-quota artifacts were stored: %+v", rows)
	}
	// The uploaded-but-skipped object must not become an orphan.
	deleted := env.artifacts.DeletedKeys()
	prefix := fmt.Sprintf("sandbox/35/%s/%s/", exec.CreatedAt.UTC().Format("2006/01"), exec.ID)
	found := false
	for _, key := range deleted {
		if strings.HasPrefix(key, prefix) {
			found = true
		}
	}
	if !found {
		t.Fatalf("skipped artifact object was not discarded: %v", deleted)
	}
	audits, _ := env.store.ListAuditByExecution(ctx, exec.ID)
	skipped := false
	for _, audit := range audits {
		if audit.Action == model.AuditArtifactDeny && audit.Outcome == "storage_quota_skipped" {
			skipped = true
		}
	}
	if !skipped {
		t.Fatalf("no storage_quota_skipped audit row: %+v", audits)
	}
}

func TestArtifactReconcileDryRunThenApply(t *testing.T) {
	env := newTestEnv(t, RuntimeDefaults(), func(cfg *config.Config, _ *fakeruntime.Fake) {
		cfg.Artifacts.OrphanDryRun = true
	})
	ctx := context.Background()
	missingKey := "sandbox/36/2026/01/exec-missing/3333333333333333-missing.bin"
	orphanKey := "sandbox/36/2026/01/no-row/4444444444444444-orphan.bin"
	seedArtifact(t, env, model.SandboxArtifact{
		ID: "missing", ExecutionID: "exec-missing", UID: 36, Name: "missing.bin",
		ObjectKey: missingKey, SizeBytes: 7, CreatedAt: time.Now(),
	}, "")
	env.artifacts.SeedObject(orphanKey, 3)

	report, err := env.sweeper.SweepArtifactsOnce(ctx)
	if err != nil {
		t.Fatalf("dry-run sweep: %v", err)
	}
	if !report.DryRun || report.OrphanObjects != 1 || report.MissingRows != 1 {
		t.Fatalf("dry-run report = %+v, want 1 orphan + 1 missing", report)
	}
	if deleted := env.artifacts.DeletedKeys(); len(deleted) != 0 {
		t.Fatalf("dry-run deleted objects: %v", deleted)
	}
	if rows, _ := env.store.ListArtifactsByExecution(ctx, "exec-missing"); len(rows) != 1 {
		t.Fatalf("dry-run removed the metadata row")
	}

	env.cfg.Artifacts.OrphanDryRun = false
	if _, err := env.sweeper.SweepArtifactsOnce(ctx); err != nil {
		t.Fatalf("apply sweep: %v", err)
	}
	if rows, _ := env.store.ListArtifactsByExecution(ctx, "exec-missing"); len(rows) != 0 {
		t.Fatalf("reconciliation did not remove the row without an object")
	}
	deleted := env.artifacts.DeletedKeys()
	if len(deleted) != 1 || deleted[0] != orphanKey {
		t.Fatalf("deleted objects = %v, want the orphan %s", deleted, orphanKey)
	}
}

func TestArtifactLegacyExpiryBackfill(t *testing.T) {
	env := newTestEnv(t, RuntimeDefaults(), func(cfg *config.Config, _ *fakeruntime.Fake) {
		cfg.Artifacts.TTLByTier = map[string]int64{"free": 3600}
	})
	ctx := context.Background()
	created := time.Now().Add(-48 * time.Hour)
	key := "sandbox/40/2026/01/exec-legacy/ddddddddddddddd-legacy.txt"
	seedArtifact(t, env, model.SandboxArtifact{
		ID: "legacy-1", ExecutionID: "exec-legacy", UID: 40, Name: "legacy.txt",
		ObjectKey: key, SizeBytes: 5, CreatedAt: created,
	}, key)

	backfilled, err := env.lifecycle.BackfillLegacyExpiry(ctx, time.Now())
	if err != nil {
		t.Fatalf("backfill legacy expiry: %v", err)
	}
	if backfilled != 1 {
		t.Fatalf("backfilled = %d, want 1", backfilled)
	}
	rows, err := env.store.ListArtifactsByExecution(ctx, "exec-legacy")
	if err != nil || len(rows) != 1 {
		t.Fatalf("rows = %v err=%v, want 1", rows, err)
	}
	if rows[0].ExpiresAt == nil {
		t.Fatal("legacy row still has no expires_at")
	}
	// created 48h ago + 1h TTL => already expired (normal sweep removes it next).
	if !rows[0].ExpiresAt.Before(time.Now()) {
		t.Fatalf("legacy expiry = %v, want in the past", *rows[0].ExpiresAt)
	}
	// Idempotent: a second pass finds nothing left to backfill.
	again, err := env.lifecycle.BackfillLegacyExpiry(ctx, time.Now())
	if err != nil || again != 0 {
		t.Fatalf("second backfill = %d err=%v, want 0/nil", again, err)
	}
}
