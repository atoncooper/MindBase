package router

// M2M parsed-document body for the app-ts AI core.
//
// app-cloud owns parsing: the full text of every vectorizable upload lands in
// Mongo (cloud_drive_documents). Chunking/embedding/vector writes are the AI
// core in app-ts, which pulls the body from this endpoint during ingest
// (POST /internal/rag/ingest → GET /internal/cloud/document-text).
//
// This is deliberately separate from the KG document read (/kg/document),
// which truncates to an LLM extraction budget: ingestion needs the whole body,
// bounded only by a defensive 8 MiB safety cap.
//
// Auth: RequireInternalKey (shared apikey) + RequireInternalUID (?uid=).

import (
	"context"
	"net/http"
	"strings"

	"app-cloud/internal/dto"
	"app-cloud/internal/infra/mongostore"
	"app-cloud/internal/middleware"
	"app-cloud/internal/model"
	"app-cloud/internal/pipeline"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

// DocumentTextReader is the parsed-body read port (implemented by
// *mongostore.MongoStore). Available() distinguishes "Mongo not configured or
// down" (503) from "no parsed document" (404): the nil-safe GetParsedDocument
// alone cannot tell those apart.
type DocumentTextReader interface {
	Available() bool
	GetParsedDocument(ctx context.Context, uid int64, uploadUUID string) (*mongostore.ParsedDocument, error)
}

// DocumentTextFileReader is the owner-scoped metadata read port (implemented
// by *repo.FileRepo). The parsed document holds the text; the file row holds
// the live display identity (filename/title/mime) app-ts labels chunks with.
type DocumentTextFileReader interface {
	GetByUUID(db *gorm.DB, uploadUUID string, uid int64) (*model.CloudFile, error)
}

// DocumentTextHandler — GET /internal/cloud/document-text?uid=&upload_uuid=
//
// Returns {upload_uuid, uid, filename, title, mime_type, content_hash?, text}
// for one parsed document. 404 when the file or its parsed body is absent/empty
// (app-ts treats both as "not ingestable"), 503 when Mongo is unavailable.
func DocumentTextHandler(reader DocumentTextReader, files DocumentTextFileReader, db *gorm.DB) gin.HandlerFunc {
	return func(c *gin.Context) {
		uid := middleware.UIDFrom(c)
		uploadUUID := trim(c.Query("upload_uuid"))
		if uploadUUID == "" {
			apiErr(c, http.StatusUnprocessableEntity, "缺少 upload_uuid 参数")
			return
		}
		// Mongo is the authority for parsed text: without it this endpoint
		// cannot answer "missing" truthfully, so fail as unavailable instead of
		// a misleading 404.
		if reader == nil || !reader.Available() || db == nil {
			apiErr(c, http.StatusServiceUnavailable, "文档存储暂不可用")
			return
		}
		f, err := files.GetByUUID(db, uploadUUID, uid)
		if err != nil {
			apiErr(c, http.StatusInternalServerError, "服务异常，请稍后重试")
			return
		}
		doc, err := reader.GetParsedDocument(c.Request.Context(), uid, uploadUUID)
		if err != nil {
			apiErr(c, http.StatusInternalServerError, "服务异常，请稍后重试")
			return
		}
		if doc == nil || f == nil || strings.TrimSpace(doc.Text) == "" {
			// Absent body, empty body, or no live file row (hard-deleted file /
			// purge race) — all "nothing to ingest" for an owner-scoped read.
			apiErr(c, http.StatusNotFound, "Document not found")
			return
		}
		// One shared cap with the pipeline: text above it is a permanent skip,
		// never truncated (a truncated body would be indexed as the whole file).
		if len(doc.Text) > pipeline.MaxParsedTextBytes {
			apiErr(c, http.StatusRequestEntityTooLarge, "文档正文超过单次入库上限")
			return
		}
		title := ""
		if f.Title != nil {
			title = strings.TrimSpace(*f.Title)
		}
		if title == "" {
			title = strings.TrimSpace(doc.Title)
		}
		contentHash := strings.TrimSpace(doc.ContentHash)
		if contentHash == "" && f.ContentHash != nil {
			contentHash = strings.TrimSpace(*f.ContentHash)
		}
		c.JSON(http.StatusOK, dto.DocumentTextResponse{
			UploadUUID:  uploadUUID,
			UID:         uid,
			Filename:    f.OriginalName,
			Title:       title,
			MimeType:    f.MimeType,
			ContentHash: contentHash,
			Text:        doc.Text,
		})
	}
}
