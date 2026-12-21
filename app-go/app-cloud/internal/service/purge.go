package service

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"time"

	"app-cloud/internal/infra/minio"
	"app-cloud/internal/infra/mongostore"
	"app-cloud/internal/model"
	"app-cloud/internal/repo"

	"gorm.io/gorm"
)

func logErr(msg, op, uploadUUID string, v any) {
	slog.Error(msg, "op", op, "upload_uuid", uploadUUID, "detail", v)
}

// PurgeService — physical deletion across all stores (MinIO object, Mongo
// parsed text, app-ts AI-core vectors) + hard DB row delete. Used by the trash
// sweeper (deleted_at older than purge_after_days) and the explicit purge
// endpoints.
type PurgeService struct {
	db       *gorm.DB
	minio    *minio.Client
	mongo    *mongostore.MongoStore
	files    *repo.FileRepo
	pipeline *Pipeline   // nil-tolerant: AI-core vector delete skipped when absent
	hls      *HLSService // nil-tolerant: HLS assets/state cleanup skipped when absent
}

func NewPurgeService(db *gorm.DB, mc *minio.Client, mongo *mongostore.MongoStore, pipeline *Pipeline) *PurgeService {
	return &PurgeService{db: db, minio: mc, mongo: mongo, files: repo.NewFileRepo(), pipeline: pipeline}
}

// SetHLS wires the HLS derived-asset cleanup (optional). Without it a purged
// video would leave its playlists/segments and playback tokens behind.
func (s *PurgeService) SetHLS(h *HLSService) { s.hls = h }

// PurgeFile physically deletes one soft-deleted file (owner-checked).
func (s *PurgeService) PurgeFile(ctx context.Context, uploadUUID string, uid int64) error {
	var f model.CloudFile
	err := s.db.Where("upload_uuid = ? AND uid = ? AND deleted_at IS NOT NULL", uploadUUID, uid).
		First(&f).Error
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return ErrNotFound
		}
		return err
	}
	return s.purgeRow(ctx, &f)
}

// PurgeAllForUser empties the user's trash; returns the purged count.
func (s *PurgeService) PurgeAllForUser(ctx context.Context, uid int64) (int, error) {
	count := 0
	lastID := int64(0)
	for {
		if err := ctx.Err(); err != nil {
			return count, err
		}
		var rows []model.CloudFile
		if err := s.db.Where("uid = ? AND deleted_at IS NOT NULL AND id > ?", uid, lastID).
			Order("id").Limit(200).Find(&rows).Error; err != nil {
			return count, err
		}
		if len(rows) == 0 {
			break
		}
		for i := range rows {
			lastID = rows[i].ID
			if err := s.purgeRow(ctx, &rows[i]); err == nil {
				count++
			}
		}
	}
	return count, nil
}

// PurgeExpired is the sweeper entry: physically deletes rows soft-deleted
// more than `olderThan` ago. Returns the number purged.
func (s *PurgeService) PurgeExpired(ctx context.Context, olderThan time.Time, batch int) (int, error) {
	var rows []model.CloudFile
	if err := s.db.Where("deleted_at IS NOT NULL AND deleted_at < ?", olderThan).
		Order("deleted_at").Limit(batch).Find(&rows).Error; err != nil {
		return 0, err
	}
	count := 0
	for i := range rows {
		if err := s.purgeRow(ctx, &rows[i]); err == nil {
			count++
		}
	}
	return count, nil
}

func (s *PurgeService) purgeRow(ctx context.Context, f *model.CloudFile) error {
	// Erasure must be verified before the ledger row disappears. Any failure
	// keeps the soft-deleted row so the sweeper/user can retry — hard-deleting
	// first would leave vectors or parsed text with no retry handle forever.
	// 1. AI-core vectors (app-ts /internal/rag/delete)
	if s.pipeline != nil {
		if err := s.pipeline.DeleteVectors(ctx, f.UploadUUID); err != nil {
			slog.Warn("[CLOUD_PURGE] vector delete failed", "upload_uuid", f.UploadUUID, "err", err)
			return fmt.Errorf("delete vectors: %w", err)
		}
	}
	// 2. Mongo parsed text
	if err := s.mongo.DeleteParsedDocument(ctx, f.UploadUUID); err != nil {
		slog.Warn("[CLOUD_PURGE] mongo delete failed", "upload_uuid", f.UploadUUID, "err", err)
		return fmt.Errorf("delete parsed document: %w", err)
	}
	// 3. HLS derived assets + Redis state + playback tokens
	if s.hls != nil {
		if err := s.hls.DeleteAssets(ctx, f.UID, f.UploadUUID); err != nil {
			slog.Warn("[CLOUD_PURGE] HLS delete failed", "upload_uuid", f.UploadUUID, "err", err)
			return fmt.Errorf("delete HLS assets: %w", err)
		}
	}
	// 4. MinIO source object
	if err := s.minio.DeleteObject(ctx, f.ObjectKey); err != nil {
		slog.Warn("[CLOUD_PURGE] minio delete failed", "upload_uuid", f.UploadUUID, "err", err)
		return fmt.Errorf("delete object: %w", err)
	}
	// 5. DB row + quota release + cleanup/task rows, in one transaction
	if err := s.files.HardDelete(s.db, f); err != nil {
		slog.Warn("[CLOUD_PURGE] db hard delete failed", "upload_uuid", f.UploadUUID, "err", err)
		return err
	}
	slog.Info("[CLOUD_PURGE] purged", "upload_uuid", f.UploadUUID, "uid", f.UID)
	return nil
}
