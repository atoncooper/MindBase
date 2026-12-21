package service

import (
	"context"
	"crypto/pbkdf2"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"time"

	"app-cloud/internal/infra/minio"
	"app-cloud/internal/model"
	"app-cloud/internal/pipeline"
	"app-cloud/internal/repo"
	"app-cloud/internal/utils"

	"gorm.io/gorm"
)

// ShareService — Baidu-style share links: token URL + optional 4-digit
// extraction code (stored hashed), optional expiry + download cap, view/
// download counters. Invalid/expired/revoked shares read uniformly (404)
// to prevent state enumeration — same stance as the notes/quiz shares.
type ShareService struct {
	db          *gorm.DB
	shares      *repo.ShareRepo
	files       *repo.FileRepo
	folders     *repo.FolderRepo
	minio       *minio.Client
	shareExpire int // presigned URL lifetime for share access (seconds)
	viewCh      chan int64
	codeMu      sync.Mutex
	verified    map[string]time.Time
}

func NewShareService(db *gorm.DB, mc *minio.Client, presignExpire int) *ShareService {
	shareURLTTL := 900 // 15 minutes — short-lived access grants
	if presignExpire > 0 && presignExpire < shareURLTTL {
		shareURLTTL = presignExpire
	}
	s := &ShareService{
		db: db, shares: repo.NewShareRepo(), files: repo.NewFileRepo(),
		folders: repo.NewFolderRepo(), minio: mc, shareExpire: shareURLTTL,
		verified: make(map[string]time.Time),
	}
	if db != nil {
		s.viewCh = make(chan int64, 2048)
		go s.runViewCounter()
	}
	return s
}

// recordView queues a view increment; if the buffer is full under a bot/load
// burst we drop the count rather than adding a SQL write to the request path.
func (s *ShareService) recordView(shareID int64) {
	if s == nil || s.viewCh == nil {
		return
	}
	select {
	case s.viewCh <- shareID:
	default:
	}
}

// runViewCounter aggregates view increments per share and flushes once per
// second, replacing one row UPDATE per page load with one per active share.
func (s *ShareService) runViewCounter() {
	pending := make(map[int64]int64)
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	flush := func() {
		for id, n := range pending {
			if err := s.shares.IncrViewBy(s.db, id, n); err != nil {
				slog.Warn("[SHARE] view flush failed", "share_id", id, "err", err)
			}
			delete(pending, id)
		}
	}
	for {
		select {
		case id := <-s.viewCh:
			pending[id]++
			if len(pending) >= 256 {
				flush()
			}
		case <-ticker.C:
			flush()
		}
	}
}

// ErrShareNotFound — uniform "invalid share" (router maps to 404).
var ErrShareNotFound = errors.New("分享不存在或已失效")

// ErrShareCodeRequired / ErrShareCodeWrong — extraction code outcomes.
// ErrTargetShareBanned — an admin banned this target's existing share; a new
// link must not be mintable until the ban is lifted (router maps to 403).
var (
	ErrTargetShareBanned = errors.New("该文件已被管理员封禁分享，无法再次创建分享链接")
	ErrFolderShareBanned = errors.New("该目录或其内容已被管理员封禁分享，无法再次创建分享链接")
)

var (
	ErrShareCodeRequired   = errors.New("此分享需要提取码")
	ErrShareCodeWrong      = errors.New("提取码不正确")
	ErrShareDownloadCap    = errors.New("分享下载次数已达上限")
	ErrShareCodeInvalid    = errors.New("提取码需为 3-16 位字母或数字")
	ErrShareOptionsInvalid = errors.New("分享参数不合法")
	// ErrLegalAckRequired — the compliance warning was not
	// confirmed; the router maps it to 422. Backend-enforced, so no client can
	// create a share without the acknowledgment.
	ErrLegalAckRequired         = errors.New("请先阅读并同意分享规范")
	ErrContentReviewAckRequired = errors.New("请单独确认管理员内容审核告知")
)

// Admin-review preview outcomes. Reviewer access is deliberately independent of
// public liveness / disclosure state (see AdminReviewFile); these errors only
// describe renderability of the resolved file.
var (
	ErrPreviewUnsupported = errors.New("该文件类型暂不支持在线预览")
	ErrPreviewNoText      = errors.New("文档无可提取文本（扫描件或加密文件）")
	ErrPreviewTooLarge    = errors.New("文件过大，无法在线提取预览")
	ErrPreviewFailed      = errors.New("文档解析失败，无法在线预览")
)

const (
	// adminReviewTextMaxBytes bounds the object read for text extraction; the
	// console never needs a whole multi-hundred-MB video/archive.
	adminReviewTextMaxBytes = 32 << 20
	// adminReviewTextMaxRunes bounds the text returned to the console. The
	// app-admin client reads at most 4 MiB of the response, so the worst-case
	// JSON escaping of this cap stays well inside that budget.
	adminReviewTextMaxRunes = 120_000
)

// ContentReviewPolicyVersion changes whenever the user-facing disclosure
// about admin review of shared content changes materially.
const ContentReviewPolicyVersion = "2026-10-v1"

// CreateShare creates (or replaces) the owner's share for a file.
// code empty = no extraction code. expiresInDays 0 = permanent.
// legalAck MUST be true — the compliance warning is enforced
// server-side; anything else maps to 422 at the router.
func (s *ShareService) CreateShare(uid, fileID int64, code string,
	expiresInDays int, maxDownloads *int, legalAck, contentReviewAck bool) (*model.CloudShare, error) {
	if !legalAck {
		return nil, ErrLegalAckRequired
	}
	if !contentReviewAck {
		return nil, ErrContentReviewAckRequired
	}
	code, err := validateShareCode(code)
	if err != nil {
		return nil, err
	}
	if err := validateShareOptions(expiresInDays, maxDownloads); err != nil {
		return nil, err
	}
	// owner check: the file must belong to the caller
	f, err := s.files.GetByID(s.db, fileID, uid)
	if err != nil {
		return nil, err
	}
	if f == nil {
		return nil, ErrNotFound
	}
	if err := s.ensureFileShareAllowed(uid, f); err != nil {
		return nil, err
	}
	policyVersion := ContentReviewPolicyVersion
	ackAt := time.Now()
	row := &model.CloudShare{
		UID:                        uid,
		FileID:                     fileID,
		MaxDownloads:               maxDownloads,
		TargetType:                 model.ShareTargetFile,
		LegalAck:                   true,
		ContentReviewAck:           true,
		ContentReviewPolicyVersion: &policyVersion,
		ContentReviewAckAt:         &ackAt,
		// Explicit active: GORM inserts every column, so a zero value would
		// bypass the column DEFAULT and hide the share from "待审核" filters.
		ModerationStatus: model.ModerationActive,
	}
	return s.createShareRow(uid, code, expiresInDays, row, map[string]any{"file_id": fileID})
}

// CreateFolderShare creates the owner's share for a FOLDER.
// The public page then lists the folder subtree; access picks single files
// by fileId. Same body semantics as the file share.
func (s *ShareService) CreateFolderShare(uid, folderID int64, code string,
	expiresInDays int, maxDownloads *int, legalAck, contentReviewAck bool) (*model.CloudShare, error) {
	if !legalAck {
		return nil, ErrLegalAckRequired
	}
	if !contentReviewAck {
		return nil, ErrContentReviewAckRequired
	}
	code, err := validateShareCode(code)
	if err != nil {
		return nil, err
	}
	if err := validateShareOptions(expiresInDays, maxDownloads); err != nil {
		return nil, err
	}
	// owner check: folder must belong to the caller and not be trashed.
	folder, err := s.folders.GetByID(s.db, folderID, uid)
	if err != nil {
		return nil, err
	}
	if folder == nil {
		return nil, ErrNotFound
	}
	if err := s.ensureFolderShareAllowed(uid, folderID); err != nil {
		return nil, err
	}
	policyVersion := ContentReviewPolicyVersion
	ackAt := time.Now()
	row := &model.CloudShare{
		UID:                        uid,
		FolderID:                   &folderID,
		MaxDownloads:               maxDownloads,
		TargetType:                 model.ShareTargetFolder,
		LegalAck:                   true,
		ContentReviewAck:           true,
		ContentReviewPolicyVersion: &policyVersion,
		ContentReviewAckAt:         &ackAt,
		ModerationStatus:           model.ModerationActive, // see CreateShare
	}
	return s.createShareRow(uid, code, expiresInDays, row, map[string]any{"folder_id": folderID})
}

// createShareRow — shared tail of both share creators: token/code/expiry
// minting + insert + audit log.
func (s *ShareService) createShareRow(uid int64, code string, expiresInDays int,
	row *model.CloudShare, logFields map[string]any) (*model.CloudShare, error) {
	token, err := randomTokenURL(32)
	if err != nil {
		return nil, err
	}
	row.ShareToken = token
	if code != "" {
		stored, serr := s.storeExtractionCode(code)
		if serr != nil {
			return nil, serr
		}
		row.ExtractionCode = &stored
	}
	if expiresInDays > 0 {
		exp := time.Now().AddDate(0, 0, expiresInDays)
		row.ExpiresAt = &exp
	}
	if err := s.shares.Create(s.db, row); err != nil {
		return nil, err
	}
	fields := []any{"uid", uid, "share_id", row.ID, "target_type", row.TargetType,
		"has_code", code != "", "expires_days", expiresInDays}
	for k, v := range logFields {
		fields = append(fields, k, v)
	}
	slog.Info("[CLOUD_SHARE] created", fields...)
	return row, nil
}

// ListShares returns the owner's active shares for a file (codes hidden).
func (s *ShareService) ListShares(uid, fileID int64) ([]model.CloudShare, error) {
	return s.shares.ListByFile(s.db, uid, fileID)
}

// ListFolderShares returns the owner's active shares for a folder.
func (s *ShareService) ListFolderShares(uid, folderID int64) ([]model.CloudShare, error) {
	return s.shares.ListByFolder(s.db, uid, folderID)
}

// RevokeAllForFile revokes every active share of a file (called on delete).
func (s *ShareService) RevokeAllForFile(fileID int64) error {
	return s.shares.RevokeAllForFile(s.db, fileID)
}

// RevokeAllForFolders revokes every active folder share under the deleted
// subtree (force folder delete).
func (s *ShareService) RevokeAllForFolders(folderIDs []int64) error {
	return s.shares.RevokeAllForFolders(s.db, folderIDs)
}

// Revoke revokes one of the owner's shares.
func (s *ShareService) Revoke(uid, shareID int64) error {
	return s.shares.Revoke(s.db, shareID, uid)
}

// shareFile is the resolved view of a share. Exactly one of File/Folder is
// set: file shares carry the target file; folder shares carry the target
// folder (members are listed/picked separately).
type shareFile struct {
	Share  *model.CloudShare
	File   *model.CloudFile
	Folder *model.CloudFolder
}

// ResolveShare validates a token (not expired / not revoked / not banned /
// cap not exhausted / target alive) and returns the share + its target, or
// ErrShareNotFound (uniform 404 — no state enumeration). view=true bumps the
// view counter. Banned shares read exactly like revoked ones.
func (s *ShareService) ResolveShare(token string, countView bool) (*shareFile, error) {
	sh, err := s.shares.GetByToken(s.db, token)
	if err != nil {
		return nil, err
	}
	if sh == nil || sh.IsRevoked {
		return nil, ErrShareNotFound
	}
	if sh.ModerationStatus == model.ModerationBanned {
		return nil, ErrShareNotFound
	}
	if sh.ExpiresAt != nil && sh.ExpiresAt.Before(time.Now()) {
		return nil, ErrShareNotFound
	}
	if sh.MaxDownloads != nil && sh.DownloadCount >= *sh.MaxDownloads {
		return nil, ErrShareNotFound
	}
	if sh.IsFolderShare() {
		if sh.FolderID == nil {
			return nil, ErrShareNotFound
		}
		var fo model.CloudFolder
		if err := s.db.Where("id = ? AND deleted_at IS NULL", sh.FolderID).First(&fo).Error; err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return nil, ErrShareNotFound
			}
			return nil, err
		}
		if countView {
			s.recordView(sh.ID)
		}
		return &shareFile{Share: sh, Folder: &fo}, nil
	}
	var f model.CloudFile
	if err := s.db.Where("id = ? AND deleted_at IS NULL", sh.FileID).First(&f).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, ErrShareNotFound
		}
		return nil, err
	}
	if countView {
		s.recordView(sh.ID)
	}
	return &shareFile{Share: sh, File: &f}, nil
}

// sharedFileEntry — one live file of a folder share with its path relative
// to the shared folder root ("a/b"; "" = directly inside the root).
type sharedFileEntry struct {
	File model.CloudFile
	Path string
}

// storeExtractionCode — 密钥就绪存 AES-GCM 密文（属主可随时查看），
// 未配置密钥走带随机盐的 PBKDF2 哈希（不可查看，仅可校验/重设）。
// legacy SHA-256 哈希只在匹配时兼容读取。
func (s *ShareService) storeExtractionCode(code string) (string, error) {
	normalized := normalizeCode(code)
	if encryptionAvailable() {
		return encryptCode(normalized)
	}
	return hashExtractionCodePBKDF2(normalized)
}

// matchExtractionCode — 兼容三种存储格式（legacy 哈希 / v1 密文 / PBKDF2）。
func matchExtractionCode(code, stored string) bool {
	normalized := normalizeCode(code)
	if isEncryptedCode(stored) {
		plain, ok := decryptCode(stored)
		return ok && subtle.ConstantTimeCompare([]byte(plain), []byte(normalized)) == 1
	}
	if strings.HasPrefix(stored, pbkdf2Prefix) {
		return matchExtractionCodePBKDF2(normalized, stored)
	}
	legacy := hashExtractionCode(normalized)
	return subtle.ConstantTimeCompare([]byte(legacy), []byte(stored)) == 1
}

// CheckCode verifies an extraction code (legacy hash or v1 ciphertext).
func (s *ShareService) CheckCode(sh *model.CloudShare, code string) error {
	if sh.ExtractionCode == nil {
		return nil // no code required
	}
	if code == "" {
		return ErrShareCodeRequired
	}
	key := fmt.Sprintf("%d:%s:%s", sh.ID, *sh.ExtractionCode, normalizeCode(code))
	now := time.Now()
	if s != nil {
		s.codeMu.Lock()
		if exp, ok := s.verified[key]; ok && exp.After(now) {
			s.codeMu.Unlock()
			return nil
		}
		s.codeMu.Unlock()
	}
	if !matchExtractionCode(code, *sh.ExtractionCode) {
		return ErrShareCodeWrong
	}
	if s != nil {
		// Cache only successful verifications; the stored code hash is part
		// of the key so changing/resetting the code invalidates entries. The
		// PBKDF2 fallback (no encryption key configured) otherwise runs on
		// every preview/download access.
		s.codeMu.Lock()
		if s.verified == nil {
			s.verified = make(map[string]time.Time)
		}
		if len(s.verified) > 4096 {
			for k, exp := range s.verified {
				if !exp.After(now) {
					delete(s.verified, k)
				}
			}
		}
		s.verified[key] = now.Add(5 * time.Minute)
		s.codeMu.Unlock()
	}
	return nil
}

// ViewCode — 属主查看提取码明文。legacy 哈希行不可逆，返回空串
// （前端引导"重设提取码"）。
func (s *ShareService) ViewCode(sh *model.CloudShare) string {
	if sh.ExtractionCode == nil {
		return ""
	}
	if plain, ok := decryptCode(*sh.ExtractionCode); ok {
		return plain
	}
	return ""
}

// SetCode — 属主重设/新增提取码（链接与 token 保持不变，仅换码）。
func (s *ShareService) SetCode(uid, shareID int64, code string) error {
	normalized, err := validateShareCode(code)
	if err != nil {
		return err
	}
	if normalized == "" {
		return ErrShareCodeInvalid
	}
	sh, err := s.shares.GetOwned(s.db, shareID, uid)
	if err != nil {
		return err
	}
	if sh == nil {
		return ErrNotFound
	}
	stored, serr := s.storeExtractionCode(normalized)
	if serr != nil {
		return serr
	}
	return s.shares.UpdateExtractionCode(s.db, shareID, stored)
}

// AccessGrant is a presigned read grant for one cloud file.
type AccessGrant struct {
	URL       string
	ViewMode  string
	MimeType  string
	FileName  string
	FileSize  int64
	ExpiresIn int
}

// AdminReviewAccess is the review-plane payload: an inline presigned grant for
// media, or a bounded plain-text rendition for documents.
type AdminReviewAccess struct {
	Grant     *AccessGrant
	Text      string
	Truncated bool
}

// BuildAccess renders a presigned URL for the share's target file (preview
// or download) and bumps the download counter when requested.
func (s *ShareService) BuildAccess(ctx context.Context, sf *shareFile, download bool) (*AccessGrant, error) {
	return s.BuildAccessFor(ctx, sf, sf.File, download)
}

// BuildAccessFor renders a presigned URL for a SPECIFIC file of the share.
// File shares pass sf.File; folder shares pass the fileId-picked member
// (validated by FolderShareFile). The disposition/XSS/cap policy is one
// shared implementation — no fork between the two target types.
func (s *ShareService) BuildAccessFor(ctx context.Context, sf *shareFile, f *model.CloudFile, download bool) (*AccessGrant, error) {
	if f == nil {
		return nil, ErrShareNotFound
	}
	viewMode := classifyViewMode(f.MimeType)
	previewable := viewMode == "pdf" || viewMode == "video" || viewMode == "audio" || viewMode == "image"
	ct := ""
	if previewable {
		ct = f.MimeType
	}
	// 下载强制 attachment；不可在线预览的类型（html/text/svg 等）即便预览请求
	// 也强制 attachment —— 否则恶意上传的 HTML 会被浏览器在应用同源下渲染
	// （presigned URL 经 /minio-proxy 同源回源，存储型 XSS 面）。
	disposition := ""
	if download || !previewable {
		disposition = fmt.Sprintf("attachment; filename*=UTF-8''%s", urlEscape(f.OriginalName))
	}
	url, err := s.minio.PresignGet(ctx, f.ObjectKey, ct, disposition, s.shareExpire)
	if err != nil {
		return nil, err
	}
	if download {
		// Atomic cap gate: check + increment in one statement, before the
		// URL is handed out. Failure means the cap was just exhausted —
		// ErrShareDownloadCap maps to a uniform 404 at the router. (A presign
		// minted here but never returned simply expires with its 15-min TTL;
		// the cap is what must not be overshot.)
		ok, ierr := s.shares.TryIncrDownload(s.db, sf.Share.ID)
		if ierr != nil {
			return nil, ierr
		}
		if !ok {
			return nil, ErrShareDownloadCap
		}
	}
	return &AccessGrant{
		URL:       url,
		ViewMode:  viewMode,
		MimeType:  f.MimeType,
		FileName:  f.OriginalName,
		FileSize:  f.FileSize,
		ExpiresIn: s.shareExpire,
	}, nil
}

// BuildAdminReviewAccess renders a preview for the review plane:
//   - pdf / image / audio / video → the same short-lived INLINE presigned grant
//     as public sharing (never an attachment disposition, never a counter bump);
//   - every other document → server-side TEXT extraction with the existing
//     pipeline parsers (docx/xlsx/pptx/markdown/html/text). The console gets
//     plain text, never a URL and never rendered HTML — an attacker-uploaded
//     .html must not execute on the app origin (stored XSS).
func (s *ShareService) BuildAdminReviewAccess(ctx context.Context, share *model.CloudShare, file *model.CloudFile) (*AdminReviewAccess, error) {
	if file == nil {
		return nil, ErrShareNotFound
	}
	switch classifyViewMode(file.MimeType) {
	case "pdf", "video", "audio", "image":
		grant, err := s.BuildAccessFor(ctx, &shareFile{Share: share, File: file}, file, false)
		if err != nil {
			return nil, err
		}
		return &AdminReviewAccess{Grant: grant}, nil
	}
	text, truncated, err := s.adminReviewText(ctx, file)
	if err != nil {
		return nil, err
	}
	return &AdminReviewAccess{
		Grant: &AccessGrant{
			ViewMode: "text",
			MimeType: file.MimeType,
			FileName: file.OriginalName,
			FileSize: file.FileSize,
		},
		Text:      text,
		Truncated: truncated,
	}, nil
}

// adminReviewText extracts a bounded plain-text rendition of a document for
// content review. It reads the object through the existing MinIO client (the
// admin plane never holds storage credentials) and reuses the vectorization
// parsers, so no new dependency enters the image.
func (s *ShareService) adminReviewText(ctx context.Context, f *model.CloudFile) (string, bool, error) {
	if f.FileSize > adminReviewTextMaxBytes {
		return "", false, ErrPreviewTooLarge
	}
	raw, err := s.minio.GetObject(ctx, f.ObjectKey)
	if err != nil {
		return "", false, err
	}
	parsed, err := pipeline.Extract(f.MimeType, f.OriginalName, raw)
	if err != nil {
		switch {
		case errors.Is(err, pipeline.ErrNoParser):
			return "", false, ErrPreviewUnsupported
		case errors.Is(err, pipeline.ErrZipEntryTooLarge):
			return "", false, ErrPreviewTooLarge
		case errors.Is(err, pipeline.ErrEncryptedPDF), errors.Is(err, pipeline.ErrEmptyPDFText):
			return "", false, ErrPreviewNoText
		default:
			return "", false, ErrPreviewFailed
		}
	}
	text := strings.TrimSpace(parsed.Text)
	if text == "" {
		return "", false, ErrPreviewNoText
	}
	runes := []rune(text)
	truncated := len(runes) > adminReviewTextMaxRunes
	if truncated {
		text = strings.TrimSpace(string(runes[:adminReviewTextMaxRunes]))
	}
	return text, truncated, nil
}

// SharedFilesLimit — the public folder listing / ref saving enumeration cap:
// above 2000 members the payload is truncated
// (truncated: true) and saving the whole folder is rejected with 422.
const SharedFilesLimit = 2000

// SharedFolderFiles enumerates every live file under the shared folder's
// subtree (the SHARE OWNER's tree), labeled with paths relative to the
// shared root. Bounded by limit (contract cap = SharedFilesLimit);
// truncated reports whether the cap cut the list.
func (s *ShareService) SharedFolderFiles(sh *model.CloudShare, limit int) ([]sharedFileEntry, bool, error) {
	if sh.FolderID == nil {
		return nil, false, ErrShareNotFound
	}
	subIDs, err := s.folders.SubtreeIDs(s.db, *sh.FolderID, sh.UID, true)
	if err != nil {
		return nil, false, err
	}
	var files []model.CloudFile
	if err := s.db.Where("uid = ? AND folder_id IN ? AND deleted_at IS NULL", sh.UID, subIDs).
		Order("created_at DESC, id DESC").Limit(limit + 1).Find(&files).Error; err != nil {
		return nil, false, err
	}
	truncated := len(files) > limit
	if truncated {
		files = files[:limit]
	}
	paths, err := s.folderSubtreePaths(sh, subIDs)
	if err != nil {
		return nil, false, err
	}
	out := make([]sharedFileEntry, 0, len(files))
	for i := range files {
		p := ""
		if files[i].FolderID != nil {
			p = paths[*files[i].FolderID]
		}
		out = append(out, sharedFileEntry{File: files[i], Path: p})
	}
	return out, truncated, nil
}

// folderSubtreePaths — relative path label per subtree folder id, from the
// shared subtree only (one query; does not load the owner's other folders).
func (s *ShareService) folderSubtreePaths(sh *model.CloudShare, subIDs []int64) (map[int64]string, error) {
	rows, err := s.folders.ListByIDs(s.db, sh.UID, subIDs)
	if err != nil {
		return nil, err
	}
	byID := make(map[int64]model.CloudFolder, len(rows))
	for i := range rows {
		byID[rows[i].ID] = rows[i]
	}
	out := make(map[int64]string, len(subIDs))
	for _, id := range subIDs {
		out[id] = utils.FolderRelativePath(byID, *sh.FolderID, id)
	}
	return out, nil
}

// FolderShareFile — folder share access picker: fileID must be a LIVE file
// inside the shared folder tree. Anything else reads as ErrShareNotFound
// (uniform 404 — the tree structure stays non-enumerable).
func (s *ShareService) FolderShareFile(sh *model.CloudShare, fileID int64) (*model.CloudFile, error) {
	if sh.FolderID == nil {
		return nil, ErrShareNotFound
	}
	var f model.CloudFile
	err := s.db.Raw(`
		WITH RECURSIVE subtree AS (
			SELECT id, 0 AS depth FROM cloud_folders
				WHERE id = ? AND uid = ? AND deleted_at IS NULL
			UNION
			SELECT c.id, s.depth + 1 FROM cloud_folders c
				JOIN subtree s ON c.parent_id = s.id
				WHERE c.deleted_at IS NULL AND s.depth < 64
		)
		SELECT cf.* FROM cloud_files cf
		WHERE cf.id = ? AND cf.uid = ? AND cf.deleted_at IS NULL
			AND cf.folder_id IN (SELECT id FROM subtree)
		LIMIT 1`, *sh.FolderID, sh.UID, fileID, sh.UID).Scan(&f).Error
	if err != nil {
		return nil, err
	}
	if f.ID == 0 {
		return nil, ErrShareNotFound
	}
	return &f, nil
}

// AdminReviewFile resolves a single file for the app-admin review plane.
//
// REVIEWER ACCESS IS DELIBERATELY BROADER THAN PUBLIC ACCESS: moderation must
// be able to inspect any recorded share — including banned, revoked, expired
// and legacy shares created before the content-review disclosure existed —
// because reports frequently arrive after the owner revokes/expires a share.
// The share's target scope is still enforced (file-share target or live member
// of the shared folder tree); the admin plane can never reach an unshared file
// or a folder-tree sibling. Every preview is audited by app-admin BEFORE the
// grant is minted. The public path (/cloud/s/*) keeps its own liveness and
// disclosure semantics untouched.
func (s *ShareService) AdminReviewFile(shareID, fileID int64) (*model.CloudShare, *model.CloudFile, error) {
	if shareID <= 0 || fileID <= 0 {
		return nil, nil, ErrShareNotFound
	}
	share, err := s.shares.GetByIDAnyState(s.db, shareID)
	if err != nil {
		return nil, nil, err
	}
	if share == nil {
		return nil, nil, ErrShareNotFound
	}

	var file *model.CloudFile
	if share.IsFolderShare() {
		file, err = s.FolderShareFile(share, fileID)
	} else {
		if share.FileID != fileID {
			return nil, nil, ErrShareNotFound
		}
		file, err = s.files.GetByID(s.db, fileID, share.UID)
		if err == nil && file == nil {
			err = ErrShareNotFound
		}
	}
	if err != nil {
		return nil, nil, err
	}
	return share, file, nil
}

const (
	pbkdf2Prefix       = "p1:"
	pbkdf2Iterations   = 120_000
	pbkdf2SaltBytes    = 16
	pbkdf2DerivedBytes = 32
)

// validateShareCode normalizes and validates a user-supplied extraction code.
// Empty means "no code". New codes are restricted to 3-16 ASCII letters/digits
// so the storage format and normalization stay unambiguous (legacy codes keep
// matching through normalizeCode).
func validateShareCode(code string) (string, error) {
	var b strings.Builder
	for _, r := range code {
		if r == ' ' || r == '-' {
			continue
		}
		if r > 127 {
			return "", ErrShareCodeInvalid
		}
		if r >= 'a' && r <= 'z' {
			r = r - ('a' - 'A')
		}
		if !((r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9')) {
			return "", ErrShareCodeInvalid
		}
		b.WriteRune(r)
	}
	normalized := b.String()
	if normalized == "" {
		// Empty (or separators-only) means "no extraction code"; create-share
		// paths allow that. SetCode still rejects an empty replacement below.
		return "", nil
	}
	if len(normalized) < 3 || len(normalized) > 16 {
		return "", ErrShareCodeInvalid
	}
	return normalized, nil
}

func validateShareOptions(expiresInDays int, maxDownloads *int) error {
	if expiresInDays < 0 || expiresInDays > 3650 {
		return fmt.Errorf("%w: 有效期需为 0-3650 天", ErrShareOptionsInvalid)
	}
	if maxDownloads != nil && *maxDownloads <= 0 {
		return fmt.Errorf("%w: 下载次数上限必须大于 0", ErrShareOptionsInvalid)
	}
	return nil
}

// hashExtractionCode is the legacy fixed-pepper SHA-256 format. It remains
// verification-only for rows written before the salted PBKDF2 format.
func hashExtractionCode(code string) string {
	peppered := "mindbase:share:" + normalizeCode(code)
	sum := sha256Sum([]byte(peppered))
	return hex.EncodeToString(sum[:])
}

// hashExtractionCodePBKDF2 creates a salted PBKDF2-HMAC-SHA256 digest so a
// leaked database row cannot be brute-forced with a precomputed table (and a
// short numeric code costs a deliberate per-guess KDF).
func hashExtractionCodePBKDF2(code string) (string, error) {
	salt := make([]byte, pbkdf2SaltBytes)
	if _, err := rand.Read(salt); err != nil {
		return "", err
	}
	key, err := pbkdf2.Key(sha256.New, normalizeCode(code), salt, pbkdf2Iterations, pbkdf2DerivedBytes)
	if err != nil {
		return "", err
	}
	return pbkdf2Prefix + base64.RawURLEncoding.EncodeToString(salt) + ":" +
		base64.RawURLEncoding.EncodeToString(key), nil
}

func matchExtractionCodePBKDF2(code, stored string) bool {
	parts := strings.Split(strings.TrimPrefix(stored, pbkdf2Prefix), ":")
	if len(parts) != 2 {
		return false
	}
	salt, err1 := base64.RawURLEncoding.DecodeString(parts[0])
	want, err2 := base64.RawURLEncoding.DecodeString(parts[1])
	if err1 != nil || err2 != nil || len(salt) == 0 || len(want) != pbkdf2DerivedBytes {
		return false
	}
	got, err := pbkdf2.Key(sha256.New, normalizeCode(code), salt, pbkdf2Iterations, pbkdf2DerivedBytes)
	if err != nil {
		return false
	}
	return subtle.ConstantTimeCompare(got, want) == 1
}

func normalizeCode(code string) string {
	out := make([]byte, 0, len(code))
	for _, r := range code {
		if r != ' ' && r != '-' {
			out = append(out, byte(upperByte(byte(r))))
		}
	}
	return string(out)
}

func upperByte(b byte) byte {
	if b >= 'a' && b <= 'z' {
		return b - 32
	}
	return b
}

func randomTokenURL(n int) (string, error) {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return base64URLEncode(b), nil
}

// ensureFileShareAllowed rejects a file whose existing share was banned, or
// whose ancestor folder has a banned folder-share. Bans are read from
// cloud_shares.moderation_status so an admin unban immediately re-enables
// sharing (no extra table to keep in sync).
func (s *ShareService) ensureFileShareAllowed(uid int64, file *model.CloudFile) error {
	if file == nil {
		return ErrNotFound
	}
	banned, err := s.shares.BannedFileShareExists(s.db, uid, file.ID)
	if err != nil {
		return err
	}
	if banned {
		return ErrTargetShareBanned
	}
	if file.FolderID == nil {
		return nil
	}
	ancestors, err := s.folderAncestorIDs(uid, *file.FolderID)
	if err != nil {
		return err
	}
	banned, err = s.shares.BannedFolderShareExists(s.db, uid, ancestors)
	if err != nil {
		return err
	}
	if banned {
		return ErrTargetShareBanned
	}
	return nil
}

// ensureFolderShareAllowed rejects a folder share when the folder itself, any
// descendant folder, or a file inside the subtree already has a banned share.
// Otherwise a new folder link would expose exactly the banned content.
func (s *ShareService) ensureFolderShareAllowed(uid, folderID int64) error {
	subtree, err := s.folders.SubtreeIDs(s.db, folderID, uid, true)
	if err != nil {
		return err
	}
	if len(subtree) == 0 {
		subtree = []int64{folderID}
	}
	banned, err := s.shares.BannedTargetsInFolders(s.db, uid, subtree)
	if err != nil {
		return err
	}
	if banned {
		return ErrFolderShareBanned
	}
	return nil
}

// folderAncestorIDs walks from folderID to the root (owner-scoped, depth-capped)
// and returns the folder ids; missing/deleted ancestors stop the walk.
func (s *ShareService) folderAncestorIDs(uid, folderID int64) ([]int64, error) {
	ids := make([]int64, 0, 8)
	current := folderID
	for depth := 0; depth < 64 && current > 0; depth++ {
		folder, err := s.folders.GetByID(s.db, current, uid)
		if err != nil {
			return nil, err
		}
		if folder == nil {
			break
		}
		ids = append(ids, folder.ID)
		if folder.ParentID == nil {
			break
		}
		current = *folder.ParentID
	}
	return ids, nil
}
