package service

import (
	"context"
	"log/slog"
	"strconv"
	"strings"
	"time"

	"app-cloud/internal/infra/minio"
	"app-cloud/internal/repo"

	"gorm.io/gorm"
)

const (
	reconcileActiveCursorKey = "reconcile_active_uid_v1"
	orphanScanCursorKey      = "reconcile_orphan_cursor_v1"
)

func (r *Reconciler) metaValue(key string) string {
	var v string
	if err := r.db.Raw("SELECT v FROM cloud_meta WHERE k = ?", key).Scan(&v).Error; err != nil {
		return ""
	}
	return v
}

func (r *Reconciler) setMetaValue(key, value string) {
	if err := r.db.Exec(
		"INSERT INTO cloud_meta (k, v, updated_at) VALUES (?, ?, NOW()) "+
			"ON DUPLICATE KEY UPDATE v = VALUES(v), updated_at = NOW()",
		key, value).Error; err != nil {
		slog.Warn("[RECONCILE] cursor persist failed", "key", key, "err", err)
	}
}

// Reconciler — drift detection between the DB ledger (cloud_files) and the
// MinIO object store, WITHOUT a full-bucket scan.
//
// Why this exists: the DB is the accounting authority (every complete/purge
// transaction lands there), but two rare paths can drift it from physical
// reality:
//   - complete_upload MinIO success + DB write failure (logged critical,
//     requires manual fix) → object without a row
//   - crash between MinIO purge and DB hard delete → row without an object
//
// Reconciliation is per-user: MinIO ListObjectsV2 with a `{uid}/` prefix is
// a server-side efficient listing bounded to that user — never a bucket-wide
// walk. Drift is reported loudly (and in the report payload); the DB stays
// authoritative for quota, and orphan objects are surfaced for cleanup by
// the purge flow rather than silently auto-deleted.
type Reconciler struct {
	db        *gorm.DB
	minio     *minio.Client
	files     *repo.FileRepo
	hlsPrefix string
}

func NewReconciler(db *gorm.DB, mc *minio.Client) *Reconciler {
	return &Reconciler{db: db, minio: mc, files: repo.NewFileRepo(), hlsPrefix: "hls"}
}

// SetHLSPrefix binds the configured HLS object prefix used when reconciling
// derived-usage rows.
func (r *Reconciler) SetHLSPrefix(prefix string) {
	prefix = strings.Trim(strings.TrimSpace(prefix), "/")
	if prefix != "" {
		r.hlsPrefix = prefix
	}
}

// ReconcileReport is the per-user outcome.
type ReconcileReport struct {
	UID            int64    `json:"uid"`
	DBActiveBytes  int64    `json:"db_active_bytes"`
	DBActiveCount  int64    `json:"db_active_count"`
	DBTrashBytes   int64    `json:"db_trash_bytes"`
	MinioBytes     int64    `json:"minio_bytes"`
	MinioCount     int64    `json:"minio_count"`
	OrphanObjects  int      `json:"orphan_objects"`
	OrphanSample   []string `json:"orphan_sample"`
	MissingObjects int      `json:"missing_objects"`
	DriftBytes     int64    `json:"drift_bytes"`
}

// ReconcileUser compares one user's DB ledger against their MinIO prefix.
func (r *Reconciler) ReconcileUser(ctx context.Context, uid int64) (*ReconcileReport, error) {
	rep := &ReconcileReport{UID: uid}

	// DB side: active + trash rows keyed by object_key.
	type row struct {
		UploadUUID string
		ObjectKey  string
		MimeType   string
		FileSize   int64
		Deleted    bool
	}
	var rows []row
	if err := r.db.Table("cloud_files").
		Select("upload_uuid, object_key, mime_type, file_size, deleted_at IS NOT NULL as deleted").
		Where("uid = ?", uid).Find(&rows).Error; err != nil {
		return nil, err
	}
	dbKeys := make(map[string]row, len(rows))
	dbVideoUUIDs := make(map[string]struct{})
	for _, x := range rows {
		if x.Deleted {
			rep.DBTrashBytes += x.FileSize
		} else {
			rep.DBActiveBytes += x.FileSize
			rep.DBActiveCount++
		}
		dbKeys[x.ObjectKey] = x
		if strings.HasPrefix(strings.ToLower(x.MimeType), "video/") {
			dbVideoUUIDs[x.UploadUUID] = struct{}{}
		}
	}

	// MinIO side: per-user prefix listing (server-side efficient).
	prefix := itoa64(uid) + "/"
	minioKeys := make(map[string]struct{})
	for obj := range r.minio.ListPrefix(ctx, prefix) {
		rep.MinioBytes += obj.Size
		rep.MinioCount++
		minioKeys[obj.Key] = struct{}{}
		if _, ok := dbKeys[obj.Key]; !ok {
			rep.OrphanObjects++
			if len(rep.OrphanSample) < 10 {
				rep.OrphanSample = append(rep.OrphanSample, obj.Key)
			}
		}
	}
	// DB row without an object (purge partial failure).
	for key := range dbKeys {
		if !strings.HasPrefix(key, prefix) {
			continue
		}
		if _, ok := minioKeys[key]; !ok {
			rep.MissingObjects++
		}
	}
	rep.DriftBytes = rep.MinioBytes - rep.DBActiveBytes - rep.DBTrashBytes
	if err := r.reconcileDerivedUsage(ctx, uid, dbVideoUUIDs); err != nil {
		slog.Warn("[RECONCILE] derived usage reconcile failed", "uid", uid, "err", err)
	}

	// Trash still occupies storage, so the authoritative quota total includes
	// both active and soft-deleted rows. Heal the cloud_quota counter against
	// that SUM. The
	// counter is a maintained index for O(1) quota checks; drift can only
	// come from a missed maintenance path — self-heal and warn loudly.
	var derived int64
	if err := r.db.Raw("SELECT COALESCE(SUM(bytes), 0) FROM cloud_derived_usage WHERE uid = ?", uid).
		Scan(&derived).Error; err != nil {
		slog.Warn("[RECONCILE] derived usage read failed", "uid", uid, "err", err)
	}
	authoritative := rep.DBActiveBytes + rep.DBTrashBytes + derived
	var counter int64
	if err := r.db.Raw("SELECT used_bytes FROM cloud_quota WHERE uid = ?", uid).Scan(&counter).Error; err != nil {
		slog.Warn("[RECONCILE] usage counter read failed", "uid", uid, "err", err)
	} else if counter != authoritative {
		if err := r.db.Exec(
			"INSERT INTO cloud_quota (uid, used_bytes, updated_at) VALUES (?, ?, NOW()) "+
				"ON DUPLICATE KEY UPDATE used_bytes = ?, updated_at = NOW()",
			uid, authoritative, authoritative).Error; err != nil {
			slog.Warn("[RECONCILE] usage counter heal failed", "uid", uid, "err", err)
		} else {
			slog.Warn("[RECONCILE] usage counter healed to authoritative SUM",
				"uid", uid, "counter", counter, "sum", authoritative)
		}
	}
	return rep, nil
}

// reconcileDerivedUsage re-derives per-file HLS bytes from the object store and
// syncs cloud_derived_usage (which feeds cloud_quota). This heals drift and
// backfills HLS assets packaged before derived accounting existed. Only files
// that still have a cloud_files row are charged; orphan HLS objects are left
// for the HLS janitor.
func (r *Reconciler) reconcileDerivedUsage(ctx context.Context, uid int64, dbUUIDs map[string]struct{}) error {
	if len(dbUUIDs) == 0 {
		return nil
	}
	want := make(map[string]int64)
	prefix := r.hlsPrefix + "/" + itoa64(uid) + "/"
	for obj := range r.minio.ListPrefix(ctx, prefix) {
		rel := strings.TrimPrefix(obj.Key, prefix)
		parts := strings.SplitN(rel, "/", 2)
		if len(parts) != 2 || parts[0] == "" {
			continue
		}
		if _, ok := dbUUIDs[parts[0]]; !ok {
			continue
		}
		want[parts[0]] += obj.Size
	}
	var rows []struct {
		UploadUUID string
		Bytes      int64
	}
	if err := r.db.Raw("SELECT upload_uuid, bytes FROM cloud_derived_usage WHERE uid = ?", uid).
		Scan(&rows).Error; err != nil {
		return err
	}
	have := make(map[string]int64, len(rows))
	for _, row := range rows {
		have[row.UploadUUID] = row.Bytes
	}
	for uploadUUID, bytes := range want {
		if have[uploadUUID] != bytes {
			if err := r.files.SetDerivedBytes(r.db, uid, uploadUUID, bytes); err != nil {
				return err
			}
		}
	}
	for uploadUUID, bytes := range have {
		if bytes == 0 {
			continue
		}
		if _, ok := want[uploadUUID]; !ok {
			if err := r.files.SetDerivedBytes(r.db, uid, uploadUUID, 0); err != nil {
				return err
			}
		}
	}
	return nil
}

// ActiveUsers returns a deterministic page of uids with recent drive activity
// (ordered by uid, afterUID exclusive). The caller walks pages so no active
// user is permanently skipped.
func (r *Reconciler) ActiveUsers(ctx context.Context, since time.Time, afterUID int64, limit int) ([]int64, error) {
	var uids []int64
	err := r.db.Raw(
		"SELECT DISTINCT uid FROM cloud_files WHERE uid > ? AND "+
			"(updated_at >= ? OR (updated_at IS NULL AND created_at >= ?)) "+
			"ORDER BY uid LIMIT ?",
		afterUID, since, since, limit).Scan(&uids).Error
	return uids, err
}

// ReconcileActiveUsers reconciles every user active in the last `days` days by
// walking uid-ordered pages. Previously a LIMIT without ORDER BY could keep
// returning the same handful of users and leave the rest never healed;
// ctx (the job timeout) is the only bound.
func (r *Reconciler) ReconcileActiveUsers(ctx context.Context, days int) int {
	since := time.Now().AddDate(0, 0, -days)
	const page = 100
	seen := 0
	lastUID := int64(0)
	if raw := r.metaValue(reconcileActiveCursorKey); raw != "" {
		if v, err := strconv.ParseInt(raw, 10, 64); err == nil && v > 0 {
			lastUID = v
		}
	}
	for {
		if ctx.Err() != nil {
			break
		}
		uids, err := r.ActiveUsers(ctx, since, lastUID, page)
		if err != nil {
			slog.Warn("[RECONCILE] candidate query failed", "err", err)
			break
		}
		if len(uids) == 0 {
			if lastUID != 0 {
				r.setMetaValue(reconcileActiveCursorKey, "0")
			}
			break
		}
		processed := false
		for _, uid := range uids {
			if ctx.Err() != nil {
				break
			}
			seen++
			lastUID = uid
			processed = true
			rep, err := r.ReconcileUser(ctx, uid)
			if err != nil {
				slog.Warn("[RECONCILE] user reconcile failed", "uid", uid, "err", err)
				continue
			}
			if rep.OrphanObjects > 0 || rep.MissingObjects > 0 || rep.DriftBytes != 0 {
				slog.Warn("[RECONCILE] drift detected",
					"uid", rep.UID,
					"db_active", rep.DBActiveBytes,
					"db_trash", rep.DBTrashBytes,
					"minio", rep.MinioBytes,
					"orphans", rep.OrphanObjects,
					"missing", rep.MissingObjects,
					"sample", rep.OrphanSample)
			}
		}
		if processed {
			r.setMetaValue(reconcileActiveCursorKey, strconv.FormatInt(lastUID, 10))
		}
		if ctx.Err() != nil {
			break
		}
		if len(uids) < page {
			r.setMetaValue(reconcileActiveCursorKey, "0")
			break
		}
	}
	return seen
}

// OrphanObject — one completed object with no cloud_files row (report shape
// for the administrator endpoint).
type OrphanObject struct {
	UID          int64     `json:"uid"`
	UploadUUID   string    `json:"upload_uuid"`
	Key          string    `json:"key"`
	Size         int64     `json:"size"`
	LastModified time.Time `json:"last_modified"`
}

// scanOrphans walks the bucket (bounded), collects completed cloud-upload
// objects with no DB row older than olderThan, and optionally deletes them.
// Keys that do not match the cloud-upload shape are never touched.
func (r *Reconciler) scanOrphansAfter(ctx context.Context, olderThan time.Time, maxScan, limit int, doDelete bool, startAfter string) ([]OrphanObject, int, string, error) {
	found := make([]OrphanObject, 0)
	deleted := 0
	scanned := 0
	lastKey := startAfter
	truncated := false
	candidates := make([]OrphanObject, 0, 64)
	for obj := range r.minio.ListPrefixAfter(ctx, "", startAfter) {
		if ctx.Err() != nil {
			return found, deleted, "", ctx.Err()
		}
		if maxScan > 0 && scanned >= maxScan {
			truncated = true
			break
		}
		scanned++
		lastKey = obj.Key
		if obj.LastModified.IsZero() || obj.LastModified.After(olderThan) {
			continue
		}
		uid, uploadUUID, ok := ParseUploadObjectKey(obj.Key)
		if !ok {
			continue
		}
		candidates = append(candidates, OrphanObject{
			UID: uid, UploadUUID: uploadUUID, Key: obj.Key,
			Size: obj.Size, LastModified: obj.LastModified,
		})
	}
	// Batch the ledger lookup: one query per 500 candidates instead of one
	// query per listed object.
	for start := 0; start < len(candidates); start += 500 {
		end := start + 500
		if end > len(candidates) {
			end = len(candidates)
		}
		chunk := candidates[start:end]
		keys := make([]string, 0, len(chunk))
		for _, c := range chunk {
			keys = append(keys, c.Key)
		}
		existing, err := r.files.ExistingObjectKeys(r.db, keys)
		if err != nil {
			return found, deleted, "", err
		}
		for _, c := range chunk {
			if existing[c.Key] {
				continue
			}
			found = append(found, c)
			if doDelete {
				if err := r.minio.DeleteObject(ctx, c.Key); err != nil {
					slog.Warn("[RECONCILE] orphan delete failed", "key", c.Key, "err", err)
					continue
				}
				deleted++
				slog.Warn("[RECONCILE] orphan object deleted", "key", c.Key, "size", c.Size)
			}
			if !doDelete && limit > 0 && len(found) >= limit {
				return found, deleted, lastKey, nil
			}
		}
	}
	next := ""
	if truncated {
		next = lastKey
	}
	return found, deleted, next, nil
}

// scanOrphans is the non-resumable convenience wrapper used by the admin
// read-only listing.
func (r *Reconciler) scanOrphans(ctx context.Context, olderThan time.Time, maxScan, limit int, doDelete bool) ([]OrphanObject, int, error) {
	found, deleted, _, err := r.scanOrphansAfter(ctx, olderThan, maxScan, limit, doDelete, "")
	return found, deleted, err
}

// ListOrphans returns orphans for administrator review (read-only).
func (r *Reconciler) ListOrphans(ctx context.Context, olderThan time.Time, maxScan, limit int) ([]OrphanObject, error) {
	found, _, err := r.scanOrphans(ctx, olderThan, maxScan, limit, false)
	return found, err
}

// ReconcileOrphanObjects runs the daily sweep. It only REPORTS by default
// (autoDelete=false): deleting is an explicit administrator action via the
// /internal/cloud/orphans/delete endpoint. Returns (found, deleted).
func (r *Reconciler) ReconcileOrphanObjects(ctx context.Context, olderThan time.Time, maxScan int, autoDelete bool) (int, int, error) {
	cursor := r.metaValue(orphanScanCursorKey)
	found, deleted, next, err := r.scanOrphansAfter(ctx, olderThan, maxScan, 0, autoDelete, cursor)
	if err == nil {
		r.setMetaValue(orphanScanCursorKey, next)
	}
	return len(found), deleted, err
}

// DeleteOrphan deletes one object after re-verifying it is still an orphan
// (key shape + no DB row + object exists). Returns true when deleted.
func (r *Reconciler) DeleteOrphan(ctx context.Context, key string) (bool, error) {
	if _, _, ok := ParseUploadObjectKey(key); !ok {
		return false, nil
	}
	exists, err := r.files.ExistsByObjectKey(r.db, key)
	if err != nil {
		return false, err
	}
	if exists {
		return false, nil
	}
	if !r.minio.Exists(ctx, key) {
		return false, nil
	}
	if err := r.minio.DeleteObject(ctx, key); err != nil {
		return false, err
	}
	slog.Warn("[RECONCILE] orphan object deleted by administrator", "key", key)
	return true, nil
}

func itoa64(v int64) string {
	if v == 0 {
		return "0"
	}
	var buf [20]byte
	pos := len(buf)
	for v > 0 {
		pos--
		buf[pos] = byte('0' + v%10)
		v /= 10
	}
	return string(buf[pos:])
}
