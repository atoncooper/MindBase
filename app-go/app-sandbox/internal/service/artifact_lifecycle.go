package service

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"time"

	"app-sandbox/internal/config"
	"app-sandbox/internal/infra/metrics"
	"app-sandbox/internal/model"
	"app-sandbox/internal/repo"

	"github.com/google/uuid"
)

// ArtifactSweepReport summarizes one artifact lifecycle pass.
type ArtifactSweepReport struct {
	Backfilled    int  `json:"backfilled"`
	Expired       int  `json:"expired"`
	OverQuotaUIDs int  `json:"overQuotaUids"`
	Pruned        int  `json:"pruned"`
	OrphanObjects int  `json:"orphanObjects"`
	MissingRows   int  `json:"missingRows"`
	DryRun        bool `json:"dryRun"`
}

// ArtifactLifecycle enforces the MinIO artifact lifetime: per-tier TTL, the
// standing per-uid byte quota with LRU pruning, and object/row reconciliation.
// It never implements MinIO native lifecycle (documented as an ops backstop);
// every reclaim goes through ArtifactStore.Delete + the metadata table.
type ArtifactLifecycle struct {
	cfg       *config.Config
	artifacts repo.ArtifactRepo
	store     ArtifactStore
	audit     repo.AuditRepo
	quota     *QuotaService
	metrics   *metrics.Metrics
	Now       func() time.Time
}

// NewArtifactLifecycle wires the lifecycle service.
func NewArtifactLifecycle(
	cfg *config.Config,
	artifacts repo.ArtifactRepo,
	store ArtifactStore,
	audit repo.AuditRepo,
	quota *QuotaService,
	m *metrics.Metrics,
) *ArtifactLifecycle {
	return &ArtifactLifecycle{cfg: cfg, artifacts: artifacts, store: store, audit: audit, quota: quota, metrics: m, Now: time.Now}
}

// Tier resolves the membership tier for quota/TTL decisions.
func (l *ArtifactLifecycle) Tier(ctx context.Context, uid int64) Tier {
	if l.quota == nil {
		return TierFree
	}
	return l.quota.TierFor(ctx, uid)
}

// ExpiresAt computes the row TTL of one artifact (nil = never expires).
func (l *ArtifactLifecycle) ExpiresAt(ctx context.Context, uid int64) *time.Time {
	ttl := l.artifactTTL(l.Tier(ctx, uid))
	if ttl <= 0 {
		return nil
	}
	expires := l.Now().Add(ttl)
	return &expires
}

// CheckAndPrune makes room for incoming bytes: it first prunes least-recently
// used unpinned artifacts, then returns the remaining allowance. remaining < 0
// means "unlimited"; remaining == 0 means nothing more can be stored.
func (l *ArtifactLifecycle) CheckAndPrune(ctx context.Context, uid, incoming int64) (remaining int64, pruned int, err error) {
	limit := l.QuotaBytes(ctx, uid)
	if limit <= 0 {
		return -1, 0, nil
	}
	used, err := l.artifacts.SumArtifactBytesByUID(ctx, uid)
	if err != nil {
		return 0, 0, err
	}
	if used+incoming <= limit {
		return limit - used, 0, nil
	}
	for attempt := 0; attempt < 5 && used+incoming > limit; attempt++ {
		rows, lerr := l.artifacts.ListArtifactsByUID(ctx, uid, repo.ArtifactOrderLRUAsc, 50)
		if lerr != nil {
			return 0, pruned, lerr
		}
		victims := make([]model.SandboxArtifact, 0, len(rows))
		for _, row := range rows {
			if row.Pinned {
				continue
			}
			victims = append(victims, row)
			if used+incoming-(sumSizes(victims)) <= limit {
				break
			}
		}
		if len(victims) == 0 {
			break
		}
		deleted, derr := l.deleteRows(ctx, victims)
		if derr != nil {
			return 0, pruned, derr
		}
		pruned += int(deleted)
		used -= sumSizes(victims)
		if used < 0 {
			used = 0
		}
	}
	if pruned > 0 {
		l.auditRow(ctx, uid, model.AuditStorageArtifactPrune, "pruned", fmt.Sprintf("pruned=%d incoming=%d", pruned, incoming))
		if l.metrics != nil {
			l.metrics.Inc("sandbox_artifact_pruned_total", map[string]string{"reason": "quota"})
		}
	}
	if remaining = limit - used; remaining < 0 {
		remaining = 0
	}
	return remaining, pruned, nil
}

// QuotaBytes returns the standing artifact byte cap of the uid's tier
// (0 = unlimited).
func (l *ArtifactLifecycle) QuotaBytes(ctx context.Context, uid int64) int64 {
	return l.artifactQuotaBytes(l.Tier(ctx, uid))
}

// Touch refreshes last_access_at so LRU eviction reflects real reads.
func (l *ArtifactLifecycle) Touch(ctx context.Context, ids []string) {
	if len(ids) == 0 {
		return
	}
	if err := l.artifacts.TouchArtifactAccess(ctx, ids, l.Now()); err != nil {
		slog.Warn("[ARTIFACTS] touch access failed", "count", len(ids), "err", err)
	}
}

// PurgeMatching is the admin path: delete every row matching the filter (and
// its object), page by page. It is the only way the admin API removes objects.
func (l *ArtifactLifecycle) PurgeMatching(ctx context.Context, filter repo.ArtifactFilter, requestID string) (int64, error) {
	var deleted int64
	if l.store == nil {
		return 0, errors.New("artifact store is not configured")
	}
	for page := 1; page <= 100; page++ {
		filter.Page, filter.PageSize = page, 100
		rows, _, err := l.artifacts.ListArtifactsFiltered(ctx, filter)
		if err != nil {
			return deleted, err
		}
		if len(rows) == 0 {
			break
		}
		n, derr := l.deleteRows(ctx, rows)
		deleted += n
		if derr != nil {
			return deleted, derr
		}
	}
	l.auditAction(ctx, "admin", model.AuditStorageArtifactPurge, firstUID(filter.UID), "purged",
		fmt.Sprintf("deleted=%d uid=%v before=%v", deleted, filter.UID, filter.Before), requestID)
	if l.metrics != nil {
		l.metrics.Inc("sandbox_artifact_pruned_total", map[string]string{"reason": "admin_purge"})
	}
	return deleted, nil
}

func firstUID(uid *int64) int64 {
	if uid == nil {
		return 0
	}
	return *uid
}

// BackfillLegacyExpiry gives legacy rows (created before artifact TTLs were
// introduced, expires_at IS NULL) a TTL derived from their creation time so
// they become reclaimable too. Rows whose derived deadline already passed are
// removed by the normal expiry pass on the same sweep. TTLs disabled (<= 0)
// keep legacy rows permanent, mirroring current-row semantics.
func (l *ArtifactLifecycle) BackfillLegacyExpiry(ctx context.Context, now time.Time) (int, error) {
	ttl := l.artifactTTL(TierFree)
	if ttl <= 0 {
		return 0, nil
	}
	const batch = 200
	total := 0
	for pass := 0; pass < 20; pass++ {
		rows, err := l.artifacts.ListArtifactsMissingExpiry(ctx, batch)
		if err != nil {
			return total, err
		}
		if len(rows) == 0 {
			break
		}
		for _, row := range rows {
			base := now
			if !row.CreatedAt.IsZero() {
				base = row.CreatedAt
			}
			if err := l.artifacts.SetArtifactExpiry(ctx, row.ID, base.Add(ttl)); err != nil {
				return total, err
			}
			total++
		}
		if len(rows) < batch {
			break
		}
	}
	if total > 0 {
		slog.Info("[ARTIFACTS] legacy expiry backfilled", "rows", total, "ttl", ttl)
		l.auditRow(ctx, 0, model.AuditStorageArtifactSweep, "backfill", fmt.Sprintf("rows=%d", total))
	}
	return total, nil
}

// Sweep runs the TTL reclaim, the LRU over-quota reclaim and (dry-run
// configurable) object/row reconciliation.
func (l *ArtifactLifecycle) Sweep(ctx context.Context, now time.Time) (ArtifactSweepReport, error) {
	report := ArtifactSweepReport{DryRun: l.cfg.Artifacts.OrphanDryRun}

	// Legacy rows predate the TTL column; assign one before the expiry query so
	// old objects cannot accumulate forever.
	backfilled, berr := l.BackfillLegacyExpiry(ctx, now)
	if berr != nil {
		return report, berr
	}
	report.Backfilled = backfilled

	expired, err := l.artifacts.ListExpiredArtifacts(ctx, now, 200)
	if err != nil {
		return report, err
	}
	if len(expired) > 0 {
		deleted, derr := l.deleteRows(ctx, expired)
		if derr != nil {
			return report, derr
		}
		report.Expired = int(deleted)
		if deleted > 0 {
			l.auditRow(ctx, expired[0].UID, model.AuditStorageArtifactSweep, "expired", fmt.Sprintf("deleted=%d", deleted))
			l.count("ttl", int(deleted))
		}
	}

	usages, err := l.artifacts.ListArtifactUsageByUID(ctx)
	if err != nil {
		return report, err
	}
	for _, usage := range usages {
		tier := l.Tier(ctx, usage.UID)
		limit := l.artifactQuotaBytes(tier)
		if limit <= 0 || usage.Bytes <= limit {
			continue
		}
		report.OverQuotaUIDs++
		pruned, perr := l.pruneToLimit(ctx, usage.UID, usage.Bytes, limit)
		if perr != nil {
			return report, perr
		}
		report.Pruned += pruned
		if pruned > 0 {
			l.auditRow(ctx, usage.UID, model.AuditStorageArtifactSweep, "over_quota", fmt.Sprintf("pruned=%d", pruned))
			l.count("quota", pruned)
		}
	}

	orphans, missing, rerr := l.Reconcile(ctx)
	if rerr != nil {
		return report, rerr
	}
	report.OrphanObjects = orphans
	report.MissingRows = missing
	return report, nil
}

// pruneToLimit evicts unpinned LRU rows until the uid is back under limit.
func (l *ArtifactLifecycle) pruneToLimit(ctx context.Context, uid int64, used, limit int64) (int, error) {
	pruned := 0
	for attempt := 0; attempt < 10 && used > limit; attempt++ {
		rows, err := l.artifacts.ListArtifactsByUID(ctx, uid, repo.ArtifactOrderLRUAsc, 50)
		if err != nil {
			return pruned, err
		}
		victims := make([]model.SandboxArtifact, 0, len(rows))
		need := used - limit
		for _, row := range rows {
			if row.Pinned || row.SizeBytes <= 0 {
				continue
			}
			victims = append(victims, row)
			need -= row.SizeBytes
			if need <= 0 {
				break
			}
		}
		if len(victims) == 0 {
			break
		}
		deleted, err := l.deleteRows(ctx, victims)
		if err != nil {
			return pruned, err
		}
		pruned += int(deleted)
		used -= sumSizes(victims)
	}
	return pruned, nil
}

// Reconcile compares the object-store prefix with the metadata table:
// objects without a row (orphans) and rows without an object (missing). It only
// removes data when orphanDryRun=false; dry-run reports the counts.
func (l *ArtifactLifecycle) Reconcile(ctx context.Context) (orphans, missing int, err error) {
	if l.store == nil || l.artifacts == nil {
		return 0, 0, nil
	}
	objects, err := l.store.List(ctx, "sandbox/")
	if err != nil {
		return 0, 0, err
	}
	rows, err := l.artifacts.ListArtifactObjectKeys(ctx, 500)
	if err != nil {
		return 0, 0, err
	}
	objectSet := make(map[string]struct{}, len(objects))
	for _, object := range objects {
		objectSet[object.Key] = struct{}{}
	}
	rowSet := make(map[string]struct{}, len(rows))
	for _, row := range rows {
		if row.ObjectKey == "" {
			continue
		}
		rowSet[row.ObjectKey] = struct{}{}
	}
	orphanKeys := make([]string, 0)
	for _, object := range objects {
		if _, ok := rowSet[object.Key]; !ok {
			orphanKeys = append(orphanKeys, object.Key)
		}
	}
	missingRows := make([]string, 0)
	for _, row := range rows {
		if row.ObjectKey == "" {
			continue
		}
		if _, ok := objectSet[row.ObjectKey]; !ok {
			missingRows = append(missingRows, row.ID)
		}
	}
	orphans, missing = len(orphanKeys), len(missingRows)
	if orphans == 0 && missing == 0 {
		return 0, 0, nil
	}
	if l.cfg.Artifacts.OrphanDryRun {
		slog.Warn("[ARTIFACTS] orphan reconciliation (dry-run)",
			"objectsWithoutRow", orphans, "rowsWithoutObject", missing)
		l.auditRow(ctx, 0, model.AuditStorageReconcile, "dry_run",
			fmt.Sprintf("objectsWithoutRow=%d rowsWithoutObject=%d", orphans, missing))
		return orphans, missing, nil
	}
	for _, key := range orphanKeys {
		if derr := l.store.Delete(ctx, key); derr != nil {
			slog.Warn("[ARTIFACTS] orphan object delete failed", "key", key, "err", derr)
		}
	}
	if len(missingRows) > 0 {
		if _, derr := l.artifacts.DeleteArtifacts(ctx, missingRows); derr != nil {
			return orphans, missing, derr
		}
	}
	slog.Warn("[ARTIFACTS] orphan reconciliation applied", "deletedObjects", orphans, "deletedRows", missing)
	l.auditRow(ctx, 0, model.AuditStorageReconcile, "applied",
		fmt.Sprintf("deletedObjects=%d deletedRows=%d", orphans, missing))
	if l.metrics != nil {
		l.metrics.Inc("sandbox_artifact_pruned_total", map[string]string{"reason": "orphan"})
	}
	return orphans, missing, nil
}

// deleteRows removes object bytes first, then metadata rows (idempotent: a
// missing object never blocks the row delete).
func (l *ArtifactLifecycle) deleteRows(ctx context.Context, rows []model.SandboxArtifact) (int64, error) {
	ids := make([]string, 0, len(rows))
	for _, row := range rows {
		ids = append(ids, row.ID)
		if l.store != nil && row.ObjectKey != "" {
			if err := l.store.Delete(ctx, row.ObjectKey); err != nil {
				slog.Warn("[ARTIFACTS] object delete failed", "key", row.ObjectKey, "err", err)
			}
		}
	}
	if len(ids) == 0 {
		return 0, nil
	}
	return l.artifacts.DeleteArtifacts(ctx, ids)
}

func sumSizes(rows []model.SandboxArtifact) int64 {
	var total int64
	for _, row := range rows {
		total += row.SizeBytes
	}
	return total
}

func (l *ArtifactLifecycle) count(reason string, n int) {
	if l.metrics == nil || n <= 0 {
		return
	}
	l.metrics.Inc("sandbox_artifact_pruned_total", map[string]string{"reason": reason, "count": "rows"})
}

func (l *ArtifactLifecycle) artifactTTL(tier Tier) time.Duration {
	if l.quota != nil {
		return l.quota.ArtifactTTL(string(tier))
	}
	return l.cfg.ArtifactTTL(string(tier))
}

func (l *ArtifactLifecycle) artifactQuotaBytes(tier Tier) int64 {
	if l.quota != nil {
		return l.quota.ArtifactQuotaBytes(string(tier))
	}
	return l.cfg.ArtifactQuotaBytes(string(tier))
}

func (l *ArtifactLifecycle) auditRow(ctx context.Context, uid int64, action, outcome, detail string) {
	l.auditAction(ctx, "system", action, uid, outcome, detail, "")
}

func (l *ArtifactLifecycle) auditAction(ctx context.Context, actor, action string, uid int64, outcome, detail, requestID string) {
	if l.audit == nil {
		return
	}
	row := &model.SandboxAudit{
		ID: uuid.NewString(), UID: uid, Action: action, Outcome: outcome,
		Detail: truncateDetail(detail), Actor: actor, RequestID: requestID, CreatedAt: l.Now(),
	}
	bg, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	if err := l.audit.InsertAudit(bg, row); err != nil {
		_ = err
	}
}

// ErrArtifactNotFound is returned when a metadata row is missing.
var ErrArtifactNotFound = errors.New("artifact not found")
