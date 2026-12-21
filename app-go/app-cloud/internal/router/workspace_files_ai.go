// Internal research-workspace file upload/download. app-ts submits experiment
// artifacts and generated manuscripts here; the cloud-drive owner (app-cloud)
// remains the only component holding MinIO credentials.
package router

import (
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"strconv"
	"strings"

	"app-cloud/internal/middleware"
	"app-cloud/internal/model"
	"app-cloud/internal/pipeline"
	"app-cloud/internal/service"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
)

const maxInternalFileBytes = 256 * 1024 * 1024

// stageInternalBody streams the request body to a temp file while computing
// its sha256, so a 256MB artifact never sits in the API process's heap. The
// caller must os.Remove the returned path.
func stageInternalBody(c *gin.Context) (path string, size int64, hash string, err error) {
	c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, maxInternalFileBytes+1)
	tmp, err := os.CreateTemp("", "cloud-internal-*")
	if err != nil {
		return "", 0, "", err
	}
	path = tmp.Name()
	digest := sha256.New()
	written, copyErr := io.Copy(io.MultiWriter(tmp, digest), c.Request.Body)
	closeErr := tmp.Close()
	if copyErr != nil || closeErr != nil || written == 0 || written > maxInternalFileBytes {
		_ = os.Remove(path)
		return "", 0, "", fmt.Errorf("empty or oversized file")
	}
	return path, written, fmt.Sprintf("%x", digest.Sum(nil)), nil
}

func internalUploadFile(d Deps) gin.HandlerFunc {
	return func(c *gin.Context) {
		uid := middleware.UIDFrom(c)
		folderID, _ := strconv.ParseInt(strings.TrimSpace(c.Query("folder_id")), 10, 64)
		name := strings.TrimSpace(c.Query("name"))
		mimeType := strings.TrimSpace(c.Query("mime_type"))
		if name == "" {
			name = "artifact.bin"
		}
		if mimeType == "" {
			mimeType = "application/octet-stream"
		}
		if folderID > 0 {
			folder, err := d.Folders.GetByID(d.DB, folderID, uid)
			if err != nil || folder == nil {
				apiErr(c, http.StatusBadRequest, "目标文件夹不存在")
				return
			}
		}
		if d.Minio == nil {
			apiErr(c, http.StatusServiceUnavailable, "对象存储不可用")
			return
		}
		path, size, hash, err := stageInternalBody(c)
		if err != nil {
			apiErr(c, http.StatusBadRequest, "空文件或文件过大")
			return
		}
		defer os.Remove(path)
		uploadUUID := uuid.NewString()
		objectKey := fmt.Sprintf("%d/%s/file%s", uid, uploadUUID, extForMime(mimeType))
		if d.Quota != nil {
			if qerr := d.Quota.ReserveUpload(c.Request.Context(), uid, uploadUUID, size); qerr != nil {
				if _, isQuota := qerr.(*service.QuotaExceededError); isQuota {
					apiErr(c, http.StatusRequestEntityTooLarge, qerr.Error())
					return
				}
				if errors.Is(qerr, service.ErrUploadConcurrency) {
					apiErr(c, http.StatusTooManyRequests, qerr.Error())
					return
				}
				apiErr(c, http.StatusInternalServerError, "配额校验失败")
				return
			}
			defer d.Quota.ReleaseUpload(c.Request.Context(), uid, uploadUUID)
		}
		if err := d.Minio.UploadFile(c.Request.Context(), objectKey, path, mimeType); err != nil {
			apiErr(c, http.StatusServiceUnavailable, "对象存储写入失败")
			return
		}
		row := &model.CloudFile{
			UploadUUID:   uploadUUID,
			UID:          uid,
			OriginalName: name,
			FileSize:     size,
			MimeType:     mimeType,
			Bucket:       d.Minio.Bucket(),
			ObjectKey:    objectKey,
			ContentHash:  &hash,
			UploadStatus: strPtr("completed"),
			AsrStatus:    strPtr("not_supported"),
			VectorStatus: strPtr("not_supported"),
			Vectorizable: false,
		}
		if folderID > 0 {
			row.FolderID = &folderID
		}
		if err := d.Files.Create(d.DB, row); err != nil {
			_ = d.Minio.DeleteObject(c.Request.Context(), objectKey)
			apiErr(c, http.StatusInternalServerError, "文件元数据写入失败")
			return
		}
		invalidateFolderCache(d, c)
		if d.HLS != nil && d.Cfg.HLS.EagerEnqueueOnUpload() {
			d.HLS.Enqueue(c.Request.Context(), uid, uploadUUID)
		}
		c.JSON(http.StatusCreated, gin.H{
			"upload_uuid": uploadUUID,
			"id":          row.ID,
			"name":        name,
			"size":        size,
			"mime_type":   mimeType,
			"sha256":      hash,
			"folder_id":   folderID,
		})
	}
}

func internalDownloadFile(d Deps) gin.HandlerFunc {
	return func(c *gin.Context) {
		uid := middleware.UIDFrom(c)
		uploadUUID := strings.TrimSpace(c.Param("upload_uuid"))
		row, err := d.Files.GetByUUID(d.DB, uploadUUID, uid)
		if err != nil || row == nil {
			apiErr(c, http.StatusNotFound, "文件不存在")
			return
		}
		if d.Minio == nil {
			apiErr(c, http.StatusServiceUnavailable, "对象存储不可用")
			return
		}
		if row.FileSize > maxInternalFileBytes {
			apiErr(c, http.StatusRequestEntityTooLarge, "文件超过 256MB 读取限制")
			return
		}
		reader, size, contentType, err := d.Minio.OpenObject(c.Request.Context(), row.ObjectKey)
		if err != nil {
			apiErr(c, http.StatusServiceUnavailable, "对象存储读取失败")
			return
		}
		defer reader.Close()
		if size > maxInternalFileBytes {
			apiErr(c, http.StatusRequestEntityTooLarge, "文件超过 256MB 读取限制")
			return
		}
		if contentType == "" {
			contentType = row.MimeType
		}
		c.DataFromReader(http.StatusOK, size, contentType, reader, map[string]string{
			"Content-Disposition": fmt.Sprintf("attachment; filename=%q", row.OriginalName),
		})
	}
}

func internalListFiles(d Deps) gin.HandlerFunc {
	return func(c *gin.Context) {
		uid := middleware.UIDFrom(c)
		var folderID *int64
		if raw := strings.TrimSpace(c.Query("folder_id")); raw != "" {
			id, err := strconv.ParseInt(raw, 10, 64)
			if err != nil {
				apiErr(c, http.StatusUnprocessableEntity, "folder_id 不合法")
				return
			}
			folderID = &id
		}
		offset := clampInt(c.DefaultQuery("offset", "0"), 0, 1<<30)
		limit := clampInt(c.DefaultQuery("limit", "100"), 1, 500)
		rows, total, err := d.Files.ListByFolderOffset(d.DB, uid, folderID, offset, limit, "created_at", "desc")
		if err != nil {
			apiErr(c, http.StatusInternalServerError, "文件列表读取失败")
			return
		}
		items := make([]gin.H, 0, len(rows))
		for _, row := range rows {
			items = append(items, gin.H{
				"upload_uuid": row.UploadUUID,
				"name":        row.OriginalName,
				"size":        row.FileSize,
				"mime_type":   row.MimeType,
				"folder_id":   row.FolderID,
				"sha256":      row.ContentHash,
				"created_at":  row.CreatedAt,
			})
		}
		var nextOffset *int
		if int64(offset+len(rows)) < total {
			n := offset + len(rows)
			nextOffset = &n
		}
		c.JSON(http.StatusOK, gin.H{"items": items, "total": total, "next_offset": nextOffset})
	}
}

func internalDeleteFile(d Deps) gin.HandlerFunc {
	return func(c *gin.Context) {
		uid := middleware.UIDFrom(c)
		uploadUUID := strings.TrimSpace(c.Param("upload_uuid"))
		row, err := d.Files.GetByUUID(d.DB, uploadUUID, uid)
		if err != nil || row == nil {
			apiErr(c, http.StatusNotFound, "文件不存在")
			return
		}
		if err := d.Files.SoftDelete(d.DB, uploadUUID, uid); err != nil {
			apiErr(c, http.StatusInternalServerError, "文件删除失败")
			return
		}
		if d.Share != nil {
			_ = d.Share.RevokeAllForFile(row.ID)
		}
		if d.HLS != nil {
			d.HLS.RevokeTokens(c.Request.Context(), uploadUUID)
		}
		c.JSON(http.StatusOK, gin.H{"deleted": uploadUUID})
	}
}

// internalReplaceFile overwrites an existing file content in place while
// keeping its upload_uuid. office_export uses this to iterate on ONE document
// (revision of the same file) instead of piling up timestamped copies: chat
// cards, drive links and share refs keep pointing at the same file.
func internalReplaceFile(d Deps) gin.HandlerFunc {
	return func(c *gin.Context) {
		uid := middleware.UIDFrom(c)
		uploadUUID := strings.TrimSpace(c.Param("upload_uuid"))
		if uploadUUID == "" {
			apiErr(c, http.StatusBadRequest, "缺少 upload_uuid")
			return
		}
		row, err := d.Files.GetByUUID(d.DB, uploadUUID, uid)
		if err != nil {
			apiErr(c, http.StatusInternalServerError, "文件元数据读取失败")
			return
		}
		if row == nil {
			apiErr(c, http.StatusNotFound, "文件不存在")
			return
		}
		if d.Minio == nil {
			apiErr(c, http.StatusServiceUnavailable, "对象存储不可用")
			return
		}
		mimeType := strings.TrimSpace(c.Query("mime_type"))
		if mimeType == "" {
			mimeType = row.MimeType
		}
		mimeType = strings.ToLower(mimeType)
		name := strings.TrimSpace(c.Query("name"))
		if name == "" {
			name = row.OriginalName
		}
		path, newSize, hash, err := stageInternalBody(c)
		if err != nil {
			apiErr(c, http.StatusBadRequest, "空文件或文件过大")
			return
		}
		defer os.Remove(path)
		delta := newSize - row.FileSize
		if delta > 0 && d.Quota != nil {
			reserveID := "replace:" + uploadUUID
			if qerr := d.Quota.ReserveUpload(c.Request.Context(), uid, reserveID, delta); qerr != nil {
				if _, isQuota := qerr.(*service.QuotaExceededError); isQuota {
					apiErr(c, http.StatusRequestEntityTooLarge, qerr.Error())
					return
				}
				if errors.Is(qerr, service.ErrUploadConcurrency) {
					apiErr(c, http.StatusTooManyRequests, qerr.Error())
					return
				}
				apiErr(c, http.StatusInternalServerError, "配额校验失败")
				return
			}
			defer d.Quota.ReleaseUpload(c.Request.Context(), uid, reserveID)
		}
		if err := d.Minio.UploadFile(c.Request.Context(), row.ObjectKey, path, mimeType); err != nil {
			apiErr(c, http.StatusServiceUnavailable, "对象存储写入失败")
			return
		}
		vectorizable := pipeline.VectorizableMime(mimeType, name)
		vectorStatus := "not_supported"
		if vectorizable {
			vectorStatus = "pending"
		}
		if err := d.Files.UpdateMetaWithQuota(d.DB, uploadUUID, uid, map[string]any{
			"file_size":          newSize,
			"mime_type":          mimeType,
			"original_name":      name,
			"content_hash":       hash,
			"etag":               nil,
			"vectorizable":       vectorizable,
			"vector_status":      vectorStatus,
			"vector_chunk_count": 0,
			"asr_status":         "not_supported",
		}, delta); err != nil {
			apiErr(c, http.StatusInternalServerError, "文件元数据更新失败")
			return
		}
		// Invalidate the old AI index/HLS derivatives asynchronously: the
		// request must not wait on app-ts or MinIO listings. HLS is only
		// touched when the old or new content is a video; Office/document
		// revisions should not pay for an empty HLS prefix list.
		if d.Cleanup != nil {
			_ = d.Cleanup.Enqueue(c.Request.Context(), uid, uploadUUID)
		}
		isVideo := strings.HasPrefix(strings.ToLower(row.MimeType), "video/") ||
			strings.HasPrefix(strings.ToLower(mimeType), "video/")
		if isVideo && d.HLS != nil {
			_ = d.HLS.DeleteAssets(c.Request.Context(), uid, uploadUUID)
		}
		invalidateFolderCache(d, c)
		c.JSON(http.StatusOK, gin.H{
			"upload_uuid": uploadUUID,
			"name":        name,
			"size":        newSize,
			"mime_type":   mimeType,
			"sha256":      hash,
			"revision":    true,
		})
	}
}
func extForMime(mime string) string {
	mime = strings.ToLower(strings.TrimSpace(mime))
	exts := map[string]string{
		"application/json": ".json",
		"text/csv":         ".csv",
		"text/markdown":    ".md",
		"text/plain":       ".txt",
		"application/pdf":  ".pdf",
		"image/png":        ".png",
		"image/jpeg":       ".jpg",
		"application/zip":  ".zip",
	}
	if ext, ok := exts[mime]; ok {
		return ext
	}
	return ".bin"
}

func strPtr(v string) *string { return &v }
