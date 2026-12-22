package router

import (
	"errors"
	"net/http"
	"strconv"
	"strings"
	"time"

	"app-cloud/internal/dto"
	"app-cloud/internal/middleware"
	"app-cloud/internal/model"
	"app-cloud/internal/service"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

func registerCloud(e *gin.Engine, d Deps) {
	g := e.Group("/cloud")
	g.Use(middleware.RequireUID())
	registerShareRoutes(e, d, g)
	registerRefRoutes(g, d) // /cloud/refs 引用面

	// ── upload ──
	g.POST("/upload/init", initUpload(d))
	g.POST("/upload/:upload_uuid/presign", presignUpload(d))
	g.POST("/upload/heartbeat", heartbeat(d))
	g.POST("/upload/:upload_uuid/complete", completeUpload(d))
	g.POST("/upload/:upload_uuid/resume", resumeUpload(d))

	// ── folders ──
	g.GET("/folders", listFolders(d))
	g.POST("/folders", createFolder(d))
	g.PATCH("/folders/:folder_id", updateFolder(d))
	g.DELETE("/folders/:folder_id", deleteFolder(d))

	// ── files (list / detail / update / delete) ──
	g.GET("/videos", listVideos(d))
	g.GET("/video/:upload_uuid", getVideoDetail(d))
	g.PATCH("/video/:upload_uuid", updateVideo(d))
	g.DELETE("/video/:upload_uuid", deleteVideo(d))
	g.POST("/video/:upload_uuid/process", middleware.RequireCapability(d.Process != nil, "处理管线未启用"), triggerProcess(d))
	g.POST("/video/:upload_uuid/reprocess", middleware.RequireCapability(d.Process != nil, "处理管线未启用"), reprocess(d))
	g.GET("/video/:upload_uuid/status", getVideoStatus(d))
	g.GET("/video/:upload_uuid/preview", getDocumentPreview(d))
	g.GET("/video/:upload_uuid/raw", getVideoRaw(d))
	g.GET("/video/:upload_uuid/hls", getHLS(d))
	g.POST("/video/:upload_uuid/hls/retry", retryHLS(d))

	// ── quota / search (new) ──
	g.GET("/quota", getQuota(d))
	g.GET("/search", searchFiles(d))

	// ── document intelligence: summary / semantic search / similar files ──
	registerCloudAI(g, d)

	// ── trash (new) ──
	g.GET("/trash", listTrash(d))
	g.POST("/trash/:upload_uuid/restore", restoreTrash(d))
	g.DELETE("/trash/:upload_uuid", purgeTrashItem(d))
	g.DELETE("/trash", emptyTrash(d))
}

// ── upload ───────────────────────────────────────────────────────────

func initUpload(d Deps) gin.HandlerFunc {
	return func(c *gin.Context) {
		uid := middleware.UIDFrom(c)
		var req dto.UploadInitRequest
		if err := c.ShouldBindJSON(&req); err != nil {
			apiErr(c, http.StatusUnprocessableEntity, "请求参数不合法")
			return
		}
		var res *service.UploadInitResult
		var err error
		if req.LazyPresign {
			res, err = d.Upload.InitUploadLazy(c.Request.Context(), uid,
				req.Filename, req.FileSize, req.MimeType, req.FolderID)
		} else {
			res, err = d.Upload.InitUpload(c.Request.Context(), uid,
				req.Filename, req.FileSize, req.MimeType, req.FolderID)
		}
		if err != nil {
			if errors.Is(err, service.ErrUploadConcurrency) {
				apiErr(c, http.StatusTooManyRequests, err.Error())
				return
			}
			if _, isQuota := err.(*service.QuotaExceededError); isQuota {
				apiErr(c, http.StatusRequestEntityTooLarge, err.Error())
				return
			}
			apiErr(c, http.StatusBadRequest, err.Error())
			return
		}
		c.JSON(http.StatusOK, uploadInitResponse(res))
	}
}

func presignUpload(d Deps) gin.HandlerFunc {
	return func(c *gin.Context) {
		uid := middleware.UIDFrom(c)
		var req dto.UploadPresignRequest
		if err := c.ShouldBindJSON(&req); err != nil || len(req.Chunks) == 0 || len(req.Chunks) > 64 {
			apiErr(c, http.StatusUnprocessableEntity, "请求参数不合法")
			return
		}
		items, err := d.Upload.PresignChunks(c.Request.Context(), c.Param("upload_uuid"), uid, req.Chunks)
		if err != nil {
			apiErr(c, http.StatusBadRequest, err.Error())
			return
		}
		out := make([]dto.UploadPresignedItem, 0, len(items))
		for _, p := range items {
			out = append(out, dto.UploadPresignedItem{ChunkIndex: p.ChunkIndex, ChunkSize: p.ChunkSize, URL: p.URL})
		}
		c.JSON(http.StatusOK, dto.UploadPresignResponse{UploadUUID: c.Param("upload_uuid"), Chunks: out})
	}
}

func uploadInitResponse(res *service.UploadInitResult) dto.UploadInitResponse {
	presigned := make([]dto.UploadPresignedItem, 0, len(res.PresignedURLs))
	for _, p := range res.PresignedURLs {
		presigned = append(presigned, dto.UploadPresignedItem{
			ChunkIndex: p.ChunkIndex,
			ChunkSize:  p.ChunkSize,
			URL:        p.URL,
		})
	}
	return dto.UploadInitResponse{
		UploadUUID:    res.UploadUUID,
		SessionUUID:   res.SessionUUID,
		MinioUploadID: res.MinioUploadID,
		ChunkCount:    res.ChunkCount,
		ChunkSize:     res.ChunkSize,
		PresignedURLs: presigned,
	}
}

func heartbeat(d Deps) gin.HandlerFunc {
	return func(c *gin.Context) {
		uid := middleware.UIDFrom(c)
		var req dto.UploadHeartbeatRequest
		if err := c.ShouldBindJSON(&req); err != nil {
			c.JSON(http.StatusOK, dto.UploadHeartbeatResponse{Ack: false})
			return
		}
		c.JSON(http.StatusOK, dto.UploadHeartbeatResponse{
			Ack: d.Upload.Heartbeat(c.Request.Context(), req.SessionUUID, uid),
		})
	}
}

func completeUpload(d Deps) gin.HandlerFunc {
	return func(c *gin.Context) {
		uid := middleware.UIDFrom(c)
		var req dto.UploadCompleteRequest
		if err := c.ShouldBindJSON(&req); err != nil {
			apiErr(c, http.StatusUnprocessableEntity, "请求参数不合法")
			return
		}
		parts := make([]service.UploadPart, 0, len(req.Parts))
		for _, p := range req.Parts {
			parts = append(parts, service.UploadPart{PartNumber: p.PartNumber, ETag: p.ETag})
		}
		res, err := d.Upload.CompleteUpload(c.Request.Context(), c.Param("upload_uuid"), parts, uid)
		if err != nil {
			apiErr(c, http.StatusBadRequest, err.Error())
			return
		}
		invalidateFolderCache(d, c)
		if d.HLS != nil && d.Cfg.HLS.EagerEnqueueOnUpload() {
			d.HLS.Enqueue(c.Request.Context(), uid, c.Param("upload_uuid"))
		}
		c.JSON(http.StatusOK, dto.UploadCompleteResponse{
			UploadUUID: res.UploadUUID,
			ETag:       res.ETag,
			Status:     res.Status,
		})
	}
}

func resumeUpload(d Deps) gin.HandlerFunc {
	return func(c *gin.Context) {
		uid := middleware.UIDFrom(c)
		res, err := d.Upload.ResumeUpload(c.Request.Context(), c.Param("upload_uuid"), uid)
		if err != nil {
			apiErr(c, http.StatusBadRequest, err.Error())
			return
		}
		pending := make([]dto.UploadResumeChunk, 0, len(res.PendingChunks))
		for _, p := range res.PendingChunks {
			pending = append(pending, dto.UploadResumeChunk{
				ChunkIndex: p.ChunkIndex,
				ChunkSize:  p.ChunkSize,
				URL:        p.URL,
			})
		}
		c.JSON(http.StatusOK, dto.UploadResumeResponse{
			UploadUUID:    res.UploadUUID,
			MinioUploadID: res.MinioUploadID,
			PendingChunks: pending,
		})
	}
}

// ── folders ──────────────────────────────────────────────────────────

func listFolders(d Deps) gin.HandlerFunc {
	return func(c *gin.Context) {
		uid := middleware.UIDFrom(c)
		var rows []model.CloudFolder
		var err error
		if d.FolderService != nil {
			rows, err = d.FolderService.List(c.Request.Context(), uid)
		} else {
			// Fallback for tests/wire-only routers without a cache.
			if err = d.Folders.UpdateCounts(d.DB, uid); err != nil {
				_ = err
			}
			rows, err = d.Folders.ListByUID(d.DB, uid)
		}
		if err != nil {
			apiErr(c, http.StatusInternalServerError, "服务异常，请稍后重试")
			return
		}
		c.JSON(http.StatusOK, dto.FolderTreeResponse{Folders: buildFolderTree(rows, nil)})
	}
}

// invalidateFolderCache is best-effort: a stale tree must never fail the write.
func invalidateFolderCache(d Deps, c *gin.Context) {
	uid := middleware.UIDFrom(c)
	if d.FolderService != nil {
		d.FolderService.Invalidate(c.Request.Context(), uid)
	}
	// File list/search caches depend on file rows and folder counts too.
	if d.FileQuery != nil {
		d.FileQuery.Invalidate(uid)
	}
}

// buildFolderTree assembles the FolderItem forest from a flat list in O(n).
// The previous implementation re-scanned every row per node (O(n²)) and had no
// depth guard. parent=nil builds the root forest; a non-nil parent builds that
// folder's children (kept for callers/tests).
func buildFolderTree(rows []model.CloudFolder, parent *int64) []dto.FolderItem {
	children := make(map[int64][]model.CloudFolder)
	roots := make([]model.CloudFolder, 0)
	for i := range rows {
		row := rows[i]
		if row.ParentID == nil {
			roots = append(roots, row)
			continue
		}
		children[*row.ParentID] = append(children[*row.ParentID], row)
	}
	var build func([]model.CloudFolder, int) []dto.FolderItem
	build = func(list []model.CloudFolder, depth int) []dto.FolderItem {
		items := make([]dto.FolderItem, 0, len(list))
		if depth > 64 {
			return items
		}
		for i := range list {
			row := list[i]
			count := 0
			if row.VideoCount != nil {
				count = *row.VideoCount
			}
			items = append(items, dto.FolderItem{
				ID:         row.ID,
				ParentID:   row.ParentID,
				Name:       row.Name,
				VideoCount: count,
				Children:   build(children[row.ID], depth+1),
			})
		}
		return items
	}
	if parent == nil {
		return build(roots, 0)
	}
	return build(children[*parent], 0)
}

// isDescendantFolder reports whether candidate is folderID itself or lies
// below it. Walking the parent chain (depth-capped) is O(depth) and also
// terminates on legacy cyclic data.
func isDescendantFolder(d Deps, uid, folderID, candidate int64) (bool, error) {
	cur := candidate
	for depth := 0; depth < 64 && cur > 0; depth++ {
		if cur == folderID {
			return true, nil
		}
		folder, err := d.Folders.GetByID(d.DB, cur, uid)
		if err != nil {
			return false, err
		}
		if folder == nil || folder.ParentID == nil {
			return false, nil
		}
		cur = *folder.ParentID
	}
	return false, nil
}

func createFolder(d Deps) gin.HandlerFunc {
	return func(c *gin.Context) {
		uid := middleware.UIDFrom(c)
		var req dto.FolderCreateRequest
		if err := c.ShouldBindJSON(&req); err != nil {
			apiErr(c, http.StatusUnprocessableEntity, "请求参数不合法")
			return
		}
		if req.ParentID != nil {
			parent, err := d.Folders.GetByID(d.DB, *req.ParentID, uid)
			if err != nil {
				apiErr(c, http.StatusInternalServerError, "服务异常，请稍后重试")
				return
			}
			if parent == nil {
				apiErr(c, http.StatusBadRequest, "父文件夹不存在")
				return
			}
		}
		row := &model.CloudFolder{UID: uid, ParentID: req.ParentID, Name: req.Name}
		if err := d.Folders.Create(d.DB, row); err != nil {
			apiErr(c, http.StatusInternalServerError, "服务异常，请稍后重试")
			return
		}
		invalidateFolderCache(d, c)
		c.JSON(http.StatusCreated, dto.FolderResponse{
			ID: row.ID, ParentID: row.ParentID, Name: row.Name, VideoCount: 0,
		})
	}
}

func updateFolder(d Deps) gin.HandlerFunc {
	return func(c *gin.Context) {
		uid := middleware.UIDFrom(c)
		folderID, ok2 := parseID(c)
		if !ok2 {
			return
		}
		var req dto.FolderUpdateRequest
		if err := c.ShouldBindJSON(&req); err != nil {
			apiErr(c, http.StatusUnprocessableEntity, "请求参数不合法")
			return
		}
		if req.ParentInvalid {
			apiErr(c, http.StatusUnprocessableEntity, "parentId 不合法")
			return
		}
		fields := map[string]any{}
		if req.NameSet && req.Name != nil {
			fields["name"] = *req.Name
		}
		if req.ParentSet {
			// explicit null moves to root; otherwise validate the target
			if req.ParentID == nil {
				fields["parent_id"] = nil
			} else {
				pid := *req.ParentID
				if pid == folderID {
					apiErr(c, http.StatusBadRequest, "不能将文件夹移动到自己")
					return
				}
				parent, err := d.Folders.GetByID(d.DB, pid, uid)
				if err != nil {
					apiErr(c, http.StatusInternalServerError, "服务异常，请稍后重试")
					return
				}
				if parent == nil {
					apiErr(c, http.StatusBadRequest, "目标文件夹不存在")
					return
				}
				// Moving a folder into one of its descendants would create a cycle;
				// recursive subtree queries would then explode/stop working.
				descendant, derr := isDescendantFolder(d, uid, folderID, pid)
				if derr != nil {
					apiErr(c, http.StatusInternalServerError, "服务异常，请稍后重试")
					return
				}
				if descendant {
					apiErr(c, http.StatusBadRequest, "不能将文件夹移动到其子文件夹中")
					return
				}
				fields["parent_id"] = pid
			}
		}
		if err := d.Folders.Update(d.DB, folderID, uid, fields); err != nil {
			apiErr(c, http.StatusBadRequest, "文件夹不存在或已删除")
			return
		}
		invalidateFolderCache(d, c)
		folder, fetchErr := d.Folders.GetByID(d.DB, folderID, uid)
		if fetchErr != nil || folder == nil {
			apiErr(c, http.StatusInternalServerError, "服务异常，请稍后重试")
			return
		}
		count := 0
		if folder.VideoCount != nil {
			count = *folder.VideoCount
		}
		c.JSON(http.StatusOK, dto.FolderResponse{
			ID: folder.ID, ParentID: folder.ParentID, Name: folder.Name, VideoCount: count,
		})
	}
}

func deleteFolder(d Deps) gin.HandlerFunc {
	return func(c *gin.Context) {
		uid := middleware.UIDFrom(c)
		folderID, ok := parseID(c)
		if !ok {
			return
		}
		force := c.Query("force") == "true"
		// Always resolve the full subtree: a non-force delete must not strand
		// children under a soft-deleted parent (they would become invisible).
		ids, err := d.Folders.SubtreeIDs(d.DB, folderID, uid, true)
		if err != nil || len(ids) == 0 {
			apiErr(c, http.StatusForbidden, "文件夹不存在")
			return
		}
		if !force {
			var children, files int64
			if err := d.DB.Model(&model.CloudFolder{}).
				Where("uid = ? AND parent_id IN ? AND deleted_at IS NULL", uid, ids).
				Count(&children).Error; err != nil {
				apiErr(c, http.StatusInternalServerError, "服务异常，请稍后重试")
				return
			}
			if err := d.DB.Model(&model.CloudFile{}).
				Where("uid = ? AND folder_id IN ? AND deleted_at IS NULL", uid, ids).
				Count(&files).Error; err != nil {
				apiErr(c, http.StatusInternalServerError, "服务异常，请稍后重试")
				return
			}
			if children > 0 || files > 0 {
				apiErr(c, http.StatusBadRequest, "文件夹非空，请先清空或使用 force=true 递归删除")
				return
			}
		}
		// Snapshot the affected files before the cascade so their HLS tokens and
		// per-file shares can be revoked as well (folder deletes are subtree
		// deletes now; there is no folder-restore API).
		var affectedFiles []model.CloudFile
		if err := d.DB.Select("id, upload_uuid").
			Where("uid = ? AND folder_id IN ? AND deleted_at IS NULL", uid, ids).
			Find(&affectedFiles).Error; err != nil {
			apiErr(c, http.StatusInternalServerError, "服务异常，请稍后重试")
			return
		}
		// Trash semantics: soft-delete folder subtree; files inside are
		// soft-deleted too so they land in the trash (restorable).
		affected, err := d.Files.SoftDeleteByFolderIDs(d.DB, uid, ids)
		if err != nil {
			apiErr(c, http.StatusInternalServerError, "服务异常，请稍后重试")
			return
		}
		if _, err := d.Folders.SoftDeleteTree(d.DB, ids, uid); err != nil {
			apiErr(c, http.StatusInternalServerError, "服务异常，请稍后重试")
			return
		}
		invalidateFolderCache(d, c)
		// Revoke every share for the subtree/files. A trashed file must not
		// resurrect a previously issued link when restored.
		_ = d.Share.RevokeAllForFolders(ids)
		for i := range affectedFiles {
			_ = d.Share.RevokeAllForFile(affectedFiles[i].ID)
			if d.HLS != nil {
				d.HLS.RevokeTokens(c.Request.Context(), affectedFiles[i].UploadUUID)
			}
		}
		c.JSON(http.StatusOK, dto.FolderDeleteResponse{Deleted: true, AffectedFiles: affected})
	}
}

// ── files ────────────────────────────────────────────────────────────

func listVideos(d Deps) gin.HandlerFunc {
	return func(c *gin.Context) {
		uid := middleware.UIDFrom(c)
		var folderID *int64
		if v := c.Query("folderId"); v != "" {
			id, err := parseInt64(v)
			if err != nil {
				apiErr(c, http.StatusUnprocessableEntity, "folderId 不合法")
				return
			}
			folderID = &id
		}
		page := clampInt(c.DefaultQuery("page", "1"), 1, 1<<31)
		pageSize := clampInt(c.DefaultQuery("pageSize", "50"), 1, 200)
		var rows []model.CloudFile
		var total int64
		var err error
		if d.FileQuery != nil {
			rows, total, err = d.FileQuery.List(c.Request.Context(), uid, folderID, page, pageSize,
				c.DefaultQuery("sort", "created_at"), c.DefaultQuery("order", "desc"))
		} else {
			rows, total, err = d.Files.ListByFolder(d.DB, uid, folderID, page, pageSize,
				c.DefaultQuery("sort", "created_at"), c.DefaultQuery("order", "desc"))
		}
		if err != nil {
			apiErr(c, http.StatusInternalServerError, "服务异常，请稍后重试")
			return
		}
		videos := make([]dto.VideoItem, 0, len(rows))
		for i := range rows {
			videos = append(videos, toVideoItem(&rows[i]))
		}
		c.JSON(http.StatusOK, dto.VideoListResponse{
			Videos:   videos,
			Total:    total,
			Page:     page,
			PageSize: pageSize,
			HasMore:  int64(page*pageSize) < total,
		})
	}
}

func toVideoItem(f *model.CloudFile) dto.VideoItem {
	return dto.VideoItem{
		UploadUUID:   f.UploadUUID,
		OriginalName: f.OriginalName,
		FileSize:     f.FileSize,
		MimeType:     f.MimeType,
		Duration:     f.Duration,
		AsrStatus:    statusOrDefault(f.AsrStatus),
		VectorStatus: statusOrDefault(f.VectorStatus),
		Title:        f.Title,
		CoverURL:     f.CoverURL,
		CreatedAt:    f.CreatedAt,
	}
}

func statusOrDefault(s *string) string {
	if s == nil || *s == "" {
		return "pending"
	}
	return *s
}

func getVideoDetail(d Deps) gin.HandlerFunc {
	return func(c *gin.Context) {
		uid := middleware.UIDFrom(c)
		var f *model.CloudFile
		if d.FileQuery != nil {
			file, found, err := d.FileQuery.Detail(c.Request.Context(), uid, c.Param("upload_uuid"))
			if err != nil {
				apiErr(c, http.StatusInternalServerError, "服务异常，请稍后重试")
				return
			}
			if found {
				copy := file
				f = &copy
			}
		} else {
			file, err := d.Files.GetByUUID(d.DB, c.Param("upload_uuid"), uid)
			if err != nil {
				apiErr(c, http.StatusInternalServerError, "服务异常，请稍后重试")
				return
			}
			f = file
		}
		if f == nil {
			apiErr(c, http.StatusNotFound, "File not found")
			return
		}
		if d.Process != nil {
			// Stale reconcile so the detail view stops spinning on a zombie
			// "processing" row (crash / panic / hang mid-run).
			d.Process.ReconcileStaleProcessing(f)
		}
		resp := toVideoDetail(f)
		if f.FolderID != nil {
			if folder, err := d.Folders.GetByID(d.DB, *f.FolderID, uid); err == nil && folder != nil {
				resp.FolderName = folder.Name
			}
		}
		c.JSON(http.StatusOK, resp)
	}
}

func toVideoDetail(f *model.CloudFile) dto.VideoDetailResponse {
	return dto.VideoDetailResponse{
		UploadUUID:       f.UploadUUID,
		OriginalName:     f.OriginalName,
		FileSize:         f.FileSize,
		MimeType:         f.MimeType,
		Duration:         f.Duration,
		AsrStatus:        statusOrDefault(f.AsrStatus),
		VectorStatus:     statusOrDefault(f.VectorStatus),
		Title:            f.Title,
		CoverURL:         f.CoverURL,
		CreatedAt:        f.CreatedAt,
		Description:      f.Description,
		Tags:             f.Tags,
		FolderID:         f.FolderID,
		FolderName:       "",
		VectorChunkCount: intFromPtr(f.VectorChunkCount),
	}
}

func updateVideo(d Deps) gin.HandlerFunc {
	return func(c *gin.Context) {
		uid := middleware.UIDFrom(c)
		var req dto.VideoUpdateRequest
		if err := c.ShouldBindJSON(&req); err != nil {
			apiErr(c, http.StatusUnprocessableEntity, "请求参数不合法")
			return
		}
		if req.TagsInvalid {
			apiErr(c, http.StatusUnprocessableEntity, "tags 不合法")
			return
		}
		if req.FolderInvalid {
			apiErr(c, http.StatusUnprocessableEntity, "folderId 不合法")
			return
		}
		fields := map[string]any{}
		if req.TitleSet {
			if req.Title == nil {
				fields["title"] = nil
			} else {
				fields["title"] = *req.Title
			}
		}
		if req.DescriptionSet {
			if req.Description == nil {
				fields["description"] = nil
			} else {
				fields["description"] = *req.Description
			}
		}
		if req.OriginalNameSet {
			if req.OriginalName == nil {
				apiErr(c, http.StatusUnprocessableEntity, "文件名不能为空")
				return
			}
			name := strings.TrimSpace(*req.OriginalName)
			// Keep the flat cloud layout: path separators are not valid in a name.
			name = strings.NewReplacer("/", "_", "\\", "_").Replace(name)
			if name == "" || name == "." || name == ".." || len([]rune(name)) > 255 {
				apiErr(c, http.StatusUnprocessableEntity, "文件名需为 1-255 个字符")
				return
			}
			fields["original_name"] = name
			// Display name = title || original_name; keep them in sync unless the
			// caller explicitly changed the title in the same request.
			if !req.TitleSet {
				fields["title"] = name
			}
		}
		if req.TagsSet {
			// model.StringList implements driver.Valuer (JSON array). Passing the
			// raw []string here made GORM render `tags=(?,?)` (a row-value
			// assignment) which MySQL rejects; an empty selection persists as [].
			fields["tags"] = model.StringList(req.Tags)
		}
		if req.FolderSet {
			if req.FolderID == nil {
				fields["folder_id"] = nil
			} else {
				fid := *req.FolderID
				folder, err := d.Folders.GetByID(d.DB, fid, uid)
				if err != nil {
					apiErr(c, http.StatusInternalServerError, "服务异常，请稍后重试")
					return
				}
				if folder == nil {
					apiErr(c, http.StatusBadRequest, "目标文件夹不存在")
					return
				}
				fields["folder_id"] = fid
			}
		}
		if err := d.Files.UpdateMeta(d.DB, c.Param("upload_uuid"), uid, fields); err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				apiErr(c, http.StatusNotFound, "File not found")
				return
			}
			// A real storage failure must not masquerade as a missing file.
			apiErr(c, http.StatusInternalServerError, "服务异常，请稍后重试")
			return
		}
		invalidateFolderCache(d, c)
		f, err := d.Files.GetByUUID(d.DB, c.Param("upload_uuid"), uid)
		if err != nil {
			apiErr(c, http.StatusInternalServerError, "服务异常，请稍后重试")
			return
		}
		if f == nil {
			// An empty PATCH ({}) is a no-op in the repo; the file must still
			// exist for the caller to read it back.
			apiErr(c, http.StatusNotFound, "File not found")
			return
		}
		resp := toVideoDetail(f)
		if f.FolderID != nil {
			if folder, err := d.Folders.GetByID(d.DB, *f.FolderID, uid); err == nil && folder != nil {
				resp.FolderName = folder.Name
			}
		}
		c.JSON(http.StatusOK, resp)
	}
}

// deleteVideo — trash semantics: soft-delete only; MinIO/Mongo objects stay
// until the sweeper purges them (deleted_at + purge_after_days).
func deleteVideo(d Deps) gin.HandlerFunc {
	return func(c *gin.Context) {
		uid := middleware.UIDFrom(c)
		f, err := d.Files.GetByUUID(d.DB, c.Param("upload_uuid"), uid)
		if err != nil {
			apiErr(c, http.StatusInternalServerError, "服务异常，请稍后重试")
			return
		}
		if f == nil {
			apiErr(c, http.StatusNotFound, "File not found")
			return
		}
		if err := d.Files.SoftDelete(d.DB, c.Param("upload_uuid"), uid); err != nil {
			apiErr(c, http.StatusNotFound, "File not found")
			return
		}
		invalidateFolderCache(d, c)
		// A trashed file must not stay shareable or playable: kill every
		// outstanding HLS playback token (new ones cannot be minted because the
		// file row is soft-deleted). Restoring the file mints fresh tokens.
		if d.HLS != nil {
			d.HLS.RevokeTokens(c.Request.Context(), c.Param("upload_uuid"))
		}
		// A trashed file must not stay shareable.
		_ = d.Share.RevokeAllForFile(f.ID)
		c.JSON(http.StatusOK, dto.VideoDeleteResponse{
			Deleted: true, UploadUUID: c.Param("upload_uuid"),
		})
	}
}

// triggerProcess — marks processing and returns; the pipeline runs in the
// background goroutine (status updates arrive via the WS bridge).
func triggerProcess(d Deps) gin.HandlerFunc {
	return func(c *gin.Context) {
		uid := middleware.UIDFrom(c)
		if err := d.Process.Trigger(c.Request.Context(), c.Param("upload_uuid"), uid); err != nil {
			if errors.Is(err, service.ErrNotFound) {
				apiErr(c, http.StatusNotFound, "File not found")
				return
			}
			if errors.Is(err, service.ErrAlreadyProcessing) || errors.Is(err, service.ErrAlreadyDone) {
				apiErr(c, http.StatusConflict, err.Error())
				return
			}
			if errors.Is(err, service.ErrTooManyUserTasks) || errors.Is(err, service.ErrQueueFull) {
				// Admission control (capacity layer): shed load as 429 with the
				// user-facing reason, never 500.
				apiErr(c, http.StatusTooManyRequests, err.Error())
				return
			}
			apiErr(c, http.StatusInternalServerError, "服务异常，请稍后重试")
			return
		}
		c.JSON(http.StatusOK, dto.VideoProcessResponse{UploadUUID: c.Param("upload_uuid")})
	}
}

// reprocess — delete old vectors → re-parse → re-vectorize.
func reprocess(d Deps) gin.HandlerFunc {
	return func(c *gin.Context) {
		uid := middleware.UIDFrom(c)
		taskID, err := d.Process.Reprocess(c.Request.Context(), c.Param("upload_uuid"), uid)
		if err != nil {
			switch {
			case errors.Is(err, service.ErrNotFound):
				apiErr(c, http.StatusNotFound, "File not found")
			case errors.Is(err, service.ErrAlreadyProcessing):
				apiErr(c, http.StatusConflict, err.Error())
			case errors.Is(err, service.ErrReprocessTooSoon):
				apiErr(c, http.StatusTooManyRequests, err.Error())
			default:
				apiErr(c, http.StatusInternalServerError, "服务异常，请稍后重试")
			}
			return
		}
		c.JSON(http.StatusOK, dto.VideoReprocessResponse{
			UploadUUID: c.Param("upload_uuid"), TaskID: taskID,
		})
	}
}

func getVideoStatus(d Deps) gin.HandlerFunc {
	return func(c *gin.Context) {
		uid := middleware.UIDFrom(c)
		f, err := d.Files.GetByUUID(d.DB, c.Param("upload_uuid"), uid)
		if err != nil {
			apiErr(c, http.StatusInternalServerError, "服务异常，请稍后重试")
			return
		}
		if f == nil {
			apiErr(c, http.StatusNotFound, "File not found")
			return
		}
		count := intFromPtr(f.VectorChunkCount)
		if d.Process != nil {
			// Stale reconcile: a row stuck in "processing" past the deadline
			// (crash / panic / hang) flips to failed so the user can retry.
			d.Process.ReconcileStaleProcessing(f)
		}
		// The persisted chunk count is authoritative: vectors live in the
		// app-ts AI core now, and the count written by the ingest answer is the
		// only local record (an explicit reprocess repairs a lost index).
		c.JSON(http.StatusOK, dto.VideoStatusResponse{
			AsrStatus:        statusOrDefault(f.AsrStatus),
			AsrProgress:      0,
			VectorStatus:     statusOrDefault(f.VectorStatus),
			VectorChunkCount: count,
		})
	}
}

func getDocumentPreview(d Deps) gin.HandlerFunc {
	return func(c *gin.Context) {
		uid := middleware.UIDFrom(c)
		f, err := d.Files.GetByUUID(d.DB, c.Param("upload_uuid"), uid)
		if err != nil {
			apiErr(c, http.StatusInternalServerError, "服务异常，请稍后重试")
			return
		}
		if f == nil {
			apiErr(c, http.StatusNotFound, "File not found")
			return
		}
		offset := clampInt(c.DefaultQuery("offset", "0"), 0, 10_000_000)
		limit := clampInt(c.DefaultQuery("limit", "5000"), 1, 20000)

		preview, total, docMeta := d.DocumentPreview(c.Request.Context(), uid, f.UploadUUID, offset, limit)
		nextOffset := offset + len(preview)
		hasMore := nextOffset < total
		var next *int
		if hasMore {
			next = &nextOffset
		}
		// On-demand fallback: files that never ran through the pipeline (e.g. an
		// AI-generated docx) have no Mongo parsed document, so the preview above is
		// empty. Extract the raw object instead; every failure keeps the empty 200
		// answer (size/parse guards live in preview_extract.go).
		if preview == "" && total == 0 {
			var fetch objectFetcher
			if d.Minio != nil {
				fetch = d.Minio.GetObject
			}
			if text, ok := extractPreviewFromObject(c.Request.Context(), f, fetch); ok {
				preview, total, hasMore, next = previewPage(text, offset, limit)
			}
		}
		c.JSON(http.StatusOK, dto.DocumentPreviewResponse{
			UploadUUID:   f.UploadUUID,
			FileName:     f.OriginalName,
			MimeType:     f.MimeType,
			Vectorizable: f.Vectorizable,
			Preview:      preview,
			DocMeta:      docMeta,
			Offset:       offset,
			Limit:        limit,
			TotalChars:   total,
			HasMore:      hasMore,
			NextOffset:   next,
		})
	}
}

// getVideoRaw — presigned GET (+ inline text content for text-like files).
func getVideoRaw(d Deps) gin.HandlerFunc {
	return func(c *gin.Context) {
		uid := middleware.UIDFrom(c)
		f, err := d.Files.GetByUUID(d.DB, c.Param("upload_uuid"), uid)
		if err != nil {
			apiErr(c, http.StatusInternalServerError, "服务异常，请稍后重试")
			return
		}
		if f == nil {
			apiErr(c, http.StatusNotFound, "File not found")
			return
		}
		viewMode := classifyViewMode(f.MimeType)
		ct := ""
		if viewMode == "pdf" || viewMode == "video" || viewMode == "audio" || viewMode == "image" {
			ct = f.MimeType
		}
		url, err := d.Minio.PresignGet(c.Request.Context(), f.ObjectKey, ct, "", 0)
		if err != nil {
			apiErr(c, http.StatusInternalServerError, "Raw file unavailable")
			return
		}
		var content *string
		// Inline text content for text-like files (≤5 MB) to avoid a
		// cross-origin fetch against MinIO (parity).
		if (viewMode == "text" || viewMode == "markdown" || viewMode == "html") && f.FileSize <= 5_000_000 {
			if data, err := d.Minio.GetObject(c.Request.Context(), f.ObjectKey); err == nil {
				s := string(data)
				content = &s
			}
		}
		expiresIn := d.Cfg.Minio.PresignExpire
		if expiresIn <= 0 {
			expiresIn = 3600
		}
		c.JSON(http.StatusOK, dto.RawFileResponse{
			URL:       url,
			Content:   content,
			MimeType:  f.MimeType,
			FileName:  f.OriginalName,
			FileSize:  f.FileSize,
			ViewMode:  viewMode,
			ExpiresIn: expiresIn,
		})
	}
}

// classifyViewMode — parity with the Python _classify_view_mode.
func classifyViewMode(mime string) string {
	m := lower(mime)
	switch {
	case hasPrefix(m, "video/"):
		return "video"
	case hasPrefix(m, "audio/"):
		return "audio"
	case hasPrefix(m, "image/"):
		return "image"
	case m == "application/pdf":
		return "pdf"
	case m == "text/html":
		return "html"
	case contains(m, "markdown") || m == "text/x-markdown":
		return "markdown"
	case hasPrefix(m, "text/") || m == "application/json" ||
		m == "application/xml" || m == "application/javascript" ||
		m == "application/x-yaml":
		return "text"
	default:
		return "unsupported"
	}
}

// ── quota / search ───────────────────────────────────────────────────

func getQuota(d Deps) gin.HandlerFunc {
	return func(c *gin.Context) {
		uid := middleware.UIDFrom(c)
		used, quota, tier, pending, err := d.Quota.Usage(c.Request.Context(), uid)
		if err != nil {
			// Still answer with the fail-closed values + error flag.
			c.JSON(http.StatusOK, dto.QuotaResponse{
				Used: used, Quota: quota, Tier: tier, Pending: pending, Error: err.Error(),
			})
			return
		}
		c.JSON(http.StatusOK, dto.QuotaResponse{
			Used: used, Quota: quota, Tier: tier, Pending: pending,
		})
	}
}

func searchFiles(d Deps) gin.HandlerFunc {
	return func(c *gin.Context) {
		uid := middleware.UIDFrom(c)
		q := trim(c.Query("q"))
		if q == "" {
			apiErr(c, http.StatusUnprocessableEntity, "缺少搜索关键词 q")
			return
		}
		var rows []model.CloudFile
		var err error
		if d.FileQuery != nil {
			rows, err = d.FileQuery.Search(c.Request.Context(), uid, q, 50)
		} else {
			rows, err = d.Files.SearchByName(d.DB, uid, q, 50)
		}
		if err != nil {
			apiErr(c, http.StatusInternalServerError, "服务异常，请稍后重试")
			return
		}
		items := make([]dto.VideoItem, 0, len(rows))
		for i := range rows {
			items = append(items, toVideoItem(&rows[i]))
		}
		c.JSON(http.StatusOK, dto.SearchFilesResponse{Results: items, Total: len(items)})
	}
}

// ── trash ────────────────────────────────────────────────────────────

func listTrash(d Deps) gin.HandlerFunc {
	return func(c *gin.Context) {
		uid := middleware.UIDFrom(c)
		page := clampInt(c.DefaultQuery("page", "1"), 1, 1<<31)
		pageSize := clampInt(c.DefaultQuery("pageSize", "100"), 1, 200)
		rows, total, err := d.Files.ListTrashPage(d.DB, uid, page, pageSize)
		if err != nil {
			apiErr(c, http.StatusInternalServerError, "服务异常，请稍后重试")
			return
		}
		items := make([]dto.TrashItem, 0, len(rows))
		for i := range rows {
			f := &rows[i]
			var purgeAt *time.Time
			if f.DeletedAt != nil {
				purge := f.DeletedAt.Add(time.Duration(d.Cfg.Trash.PurgeAfterDays) * 24 * time.Hour)
				purgeAt = &purge
			}
			items = append(items, dto.TrashItem{
				UploadUUID:   f.UploadUUID,
				OriginalName: f.OriginalName,
				FileSize:     f.FileSize,
				MimeType:     f.MimeType,
				DeletedAt:    f.DeletedAt,
				PurgeAt:      purgeAt,
			})
		}
		c.JSON(http.StatusOK, dto.TrashListResponse{Items: items, Total: int(total)})
	}
}

func restoreTrash(d Deps) gin.HandlerFunc {
	return func(c *gin.Context) {
		uid := middleware.UIDFrom(c)
		if err := d.Files.Restore(d.DB, c.Param("upload_uuid"), uid); err != nil {
			apiErr(c, http.StatusNotFound, "文件不在回收站中")
			return
		}
		invalidateFolderCache(d, c)
		c.JSON(http.StatusOK, dto.TrashRestoreResponse{
			Restored: true, UploadUUID: c.Param("upload_uuid"),
		})
	}
}

// purgeTrashItem — immediate physical delete (MinIO + pipeline stores).
func purgeTrashItem(d Deps) gin.HandlerFunc {
	return func(c *gin.Context) {
		uid := middleware.UIDFrom(c)
		if err := d.Purge.PurgeFile(c.Request.Context(), c.Param("upload_uuid"), uid); err != nil {
			if err == service.ErrNotFound {
				apiErr(c, http.StatusNotFound, "文件不在回收站中")
				return
			}
			apiErr(c, http.StatusInternalServerError, "服务异常，请稍后重试")
			return
		}
		c.JSON(http.StatusOK, dto.TrashPurgeResponse{
			Purged: true, UploadUUID: c.Param("upload_uuid"),
		})
	}
}

func emptyTrash(d Deps) gin.HandlerFunc {
	return func(c *gin.Context) {
		uid := middleware.UIDFrom(c)
		count, err := d.Purge.PurgeAllForUser(c.Request.Context(), uid)
		if err != nil {
			apiErr(c, http.StatusInternalServerError, "服务异常，请稍后重试")
			return
		}
		c.JSON(http.StatusOK, dto.EmptyTrashResponse{Purged: count})
	}
}

// ── small helpers ────────────────────────────────────────────────────

func parseID(c *gin.Context) (int64, bool) {
	id, err := parseInt64(c.Param("folder_id"))
	if err != nil {
		apiErr(c, http.StatusUnprocessableEntity, "路径参数不合法")
		return 0, false
	}
	return id, true
}

func parseInt64(s string) (int64, error) {
	return strconv.ParseInt(trim(s), 10, 64)
}

func clampInt(s string, lo, hi int) int {
	n, err := strconv.Atoi(trim(s))
	if err != nil {
		return lo
	}
	if n < lo {
		return lo
	}
	if n > hi {
		return hi
	}
	return n
}

func intFromPtr(p *int) int {
	if p == nil {
		return 0
	}
	return *p
}

func trim(s string) string        { return strings.TrimSpace(s) }
func lower(s string) string       { return strings.ToLower(s) }
func hasPrefix(s, p string) bool  { return strings.HasPrefix(s, p) }
func contains(s, sub string) bool { return strings.Contains(s, sub) }
func minStr(a, b int) int {
	if a < b {
		return a
	}
	return b
}
