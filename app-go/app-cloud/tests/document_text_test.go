package tests

// HTTP-level guards for the M2M parsed-document read
// (GET /internal/cloud/document-text) that the app-ts AI core pulls during
// ingest: auth, uid/upload_uuid validation, wire shape, the "no truncation"
// contract, the 8 MiB safety cap and the 404/503 split between "no parsed
// document" and "Mongo unavailable".
//
// The handler takes read ports, so no live Mongo/MySQL is needed — the whole
// contract is exercised through the real Gin middleware chain.

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"testing"

	"app-cloud/internal/config"
	"app-cloud/internal/infra/mongostore"
	"app-cloud/internal/middleware"
	"app-cloud/internal/model"
	"app-cloud/internal/repo"
	"app-cloud/internal/router"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

// fakeDocumentTextReader is an in-memory router.DocumentTextReader.
type fakeDocumentTextReader struct {
	available bool
	doc       *mongostore.ParsedDocument
	err       error

	calls   int
	gotUID  int64
	gotUUID string
}

func (f *fakeDocumentTextReader) Available() bool { return f.available }

func (f *fakeDocumentTextReader) GetParsedDocument(_ context.Context, uid int64,
	uploadUUID string) (*mongostore.ParsedDocument, error) {
	f.calls++
	f.gotUID, f.gotUUID = uid, uploadUUID
	if f.err != nil {
		return nil, f.err
	}
	return f.doc, nil
}

// fakeDocumentFileReader is an in-memory router.DocumentTextFileReader; the
// *gorm.DB argument is ignored (the handler passes Deps.DB through untouched).
type fakeDocumentFileReader struct {
	file *model.CloudFile
	err  error

	calls   int
	gotUID  int64
	gotUUID string
}

func (f *fakeDocumentFileReader) GetByUUID(_ *gorm.DB, uploadUUID string, uid int64) (*model.CloudFile, error) {
	f.calls++
	f.gotUID, f.gotUUID = uid, uploadUUID
	if f.err != nil {
		return nil, f.err
	}
	return f.file, nil
}

// newDocumentTextEngine mounts the handler on the real /internal/cloud
// middleware chain (apikey + ?uid= validation) without booting the service.
func newDocumentTextEngine(internalKey string, reader router.DocumentTextReader,
	files router.DocumentTextFileReader) *gin.Engine {
	gin.SetMode(gin.TestMode)
	cfg := &config.Config{}
	cfg.Internal.APIKey = internalKey
	e := gin.New()
	internal := e.Group("/internal/cloud")
	internal.Use(middleware.RequireInternalKey(cfg), middleware.RequireInternalUID())
	// A non-nil (empty) *gorm.DB keeps the handler's "db == nil" 503 guard
	// honest while the fake file reader ignores it.
	internal.GET("/document-text", router.DocumentTextHandler(reader, files, &gorm.DB{}))
	return e
}

func documentTextFile() *model.CloudFile {
	return &model.CloudFile{
		UploadUUID: "u1", UID: 7, OriginalName: "年度报告.pdf",
		Title: strPtr("2026 年度报告"), MimeType: "application/pdf",
		ContentHash: strPtr("file-hash"),
	}
}

func documentTextReader(text string) *fakeDocumentTextReader {
	return &fakeDocumentTextReader{available: true, doc: &mongostore.ParsedDocument{
		UploadUUID: "u1", Title: "解析标题", ContentHash: "doc-hash", SizeChars: len(text), Text: text,
	}}
}

func docTextHeaders() map[string]string { return map[string]string{"apikey": "internal-secret"} }

const documentTextPath = "/internal/cloud/document-text?uid=7&upload_uuid=u1"

// ── auth / validation ──────────────────────────────────────────────

func TestDocumentTextAuthAndUIDValidation(t *testing.T) {
	// Unconfigured key fails closed before any credential comparison.
	noKey := newDocumentTextEngine("", documentTextReader("正文"), &fakeDocumentFileReader{file: documentTextFile()})
	if code, _ := doJSON(t, noKey, http.MethodGet, documentTextPath, "", nil); code != http.StatusServiceUnavailable {
		t.Fatalf("unconfigured internal key must be 503, got %d", code)
	}

	reader := documentTextReader("正文")
	files := &fakeDocumentFileReader{file: documentTextFile()}
	e := newDocumentTextEngine("internal-secret", reader, files)
	if code, _ := doJSON(t, e, http.MethodGet, documentTextPath, "", nil); code != http.StatusUnauthorized {
		t.Fatalf("missing apikey must be 401, got %d", code)
	}
	if code, _ := doJSON(t, e, http.MethodGet, documentTextPath, "",
		map[string]string{"apikey": "wrong"}); code != http.StatusUnauthorized {
		t.Fatalf("wrong apikey must be 401, got %d", code)
	}
	if code, body := doJSON(t, e, http.MethodGet,
		"/internal/cloud/document-text?upload_uuid=u1", "", docTextHeaders()); code != http.StatusUnprocessableEntity || body["detail"] != "缺少 uid 参数" {
		t.Fatalf("missing uid must be 422, got %d %v", code, body)
	}
	if code, body := doJSON(t, e, http.MethodGet,
		"/internal/cloud/document-text?uid=abc&upload_uuid=u1", "", docTextHeaders()); code != http.StatusUnprocessableEntity || body["detail"] != "uid 不合法" {
		t.Fatalf("invalid uid must be 422, got %d %v", code, body)
	}
	if code, body := doJSON(t, e, http.MethodGet,
		"/internal/cloud/document-text?uid=7", "", docTextHeaders()); code != http.StatusUnprocessableEntity || body["detail"] != "缺少 upload_uuid 参数" {
		t.Fatalf("missing upload_uuid must be 422, got %d %v", code, body)
	}
	if reader.calls != 0 || files.calls != 0 {
		t.Fatalf("handlers must not run before auth/param validation, calls = %d/%d",
			reader.calls, files.calls)
	}
	// Bearer form is accepted like the other internal endpoints.
	bearer := map[string]string{"Authorization": "Bearer internal-secret"}
	if code, _ := doJSON(t, e, http.MethodGet, documentTextPath, "", bearer); code != http.StatusOK {
		t.Fatalf("Bearer apikey must pass, got %d", code)
	}
}

// ── success payload ────────────────────────────────────────────────

func TestDocumentTextServesFullBodyAndIdentity(t *testing.T) {
	// Deliberately large (and CJK) body: the endpoint must not truncate.
	body := strings.Repeat("云计算文档正文。", 20000) // 120000 runes
	reader := documentTextReader(body)
	files := &fakeDocumentFileReader{file: documentTextFile()}
	e := newDocumentTextEngine("internal-secret", reader, files)

	code, resp := doJSON(t, e, http.MethodGet, documentTextPath, "", docTextHeaders())
	if code != http.StatusOK {
		t.Fatalf("status = %d, body = %v", code, resp)
	}
	assertKeys(t, resp, "upload_uuid", "uid", "filename", "title", "mime_type", "content_hash", "text")
	if resp["upload_uuid"] != "u1" || resp["uid"] != float64(7) {
		t.Fatalf("identity wrong: %v", resp)
	}
	if resp["filename"] != "年度报告.pdf" || resp["mime_type"] != "application/pdf" {
		t.Fatalf("file metadata wrong: %v", resp)
	}
	// The user-set display title wins over the parser-recorded one.
	if resp["title"] != "2026 年度报告" {
		t.Fatalf("title = %v, want the drive display title", resp["title"])
	}
	if resp["content_hash"] != "doc-hash" {
		t.Fatalf("content_hash = %v, want the parsed-document hash", resp["content_hash"])
	}
	if resp["text"] != body {
		t.Fatalf("text truncated or mutated: got %d runes, want %d",
			len(resp["text"].(string)), len(body))
	}
	if reader.gotUID != 7 || reader.gotUUID != "u1" {
		t.Fatalf("parsed-doc args = uid %d uuid %q", reader.gotUID, reader.gotUUID)
	}
	if files.gotUID != 7 || files.gotUUID != "u1" {
		t.Fatalf("file args = uid %d uuid %q", files.gotUID, files.gotUUID)
	}
}

func TestDocumentTextTitleAndHashFallbacks(t *testing.T) {
	doc := &mongostore.ParsedDocument{UploadUUID: "u1", Title: "解析标题", Text: "正文"}
	file := &model.CloudFile{UploadUUID: "u1", UID: 7, OriginalName: "a.txt",
		MimeType: "text/plain", Title: nil, ContentHash: strPtr("file-hash")}
	e := newDocumentTextEngine("internal-secret", &fakeDocumentTextReader{available: true, doc: doc},
		&fakeDocumentFileReader{file: file})
	code, resp := doJSON(t, e, http.MethodGet, documentTextPath, "", docTextHeaders())
	if code != http.StatusOK {
		t.Fatalf("status = %d, body = %v", code, resp)
	}
	if resp["title"] != "解析标题" {
		t.Fatalf("title must fall back to the parsed title: %v", resp["title"])
	}
	if resp["content_hash"] != "file-hash" {
		t.Fatalf("content_hash must fall back to cloud_files: %v", resp["content_hash"])
	}

	// Neither source carries a title: an empty string (never omitted/null).
	doc.Title = ""
	file.Title = nil
	file.ContentHash = nil
	_, resp = doJSON(t, e, http.MethodGet, documentTextPath, "", docTextHeaders())
	if resp["title"] != "" {
		t.Fatalf("title must be an empty string when unknown: %v", resp["title"])
	}
	if _, present := resp["content_hash"]; present {
		t.Fatalf("absent content_hash must be omitted (not null): %v", resp["content_hash"])
	}
}

// ── failure taxonomy ───────────────────────────────────────────────

func TestDocumentTextNotFoundAndUnavailable(t *testing.T) {
	// No parsed document for that uid → 404.
	e := newDocumentTextEngine("internal-secret", &fakeDocumentTextReader{available: true},
		&fakeDocumentFileReader{file: documentTextFile()})
	if code, body := doJSON(t, e, http.MethodGet, documentTextPath, "", docTextHeaders()); code != http.StatusNotFound || body["detail"] != "Document not found" {
		t.Fatalf("missing parsed document = %d %v", code, body)
	}

	// Parsed row with empty/whitespace body → 404 (nothing to ingest).
	blank := &fakeDocumentTextReader{available: true, doc: &mongostore.ParsedDocument{UploadUUID: "u1", Text: "   "}}
	e = newDocumentTextEngine("internal-secret", blank, &fakeDocumentFileReader{file: documentTextFile()})
	if code, _ := doJSON(t, e, http.MethodGet, documentTextPath, "", docTextHeaders()); code != http.StatusNotFound {
		t.Fatalf("blank body must be 404, got %d", code)
	}

	// Parsed text without a live cloud_files row (hard delete / purge race) → 404.
	e = newDocumentTextEngine("internal-secret", documentTextReader("正文"), &fakeDocumentFileReader{})
	if code, _ := doJSON(t, e, http.MethodGet, documentTextPath, "", docTextHeaders()); code != http.StatusNotFound {
		t.Fatalf("missing file row must be 404, got %d", code)
	}

	// Mongo unavailable (not configured / boot-time failure) → 503, never a
	// misleading 404: app-ts must be able to tell "retry later" apart.
	e = newDocumentTextEngine("internal-secret", &fakeDocumentTextReader{available: false},
		&fakeDocumentFileReader{file: documentTextFile()})
	if code, body := doJSON(t, e, http.MethodGet, documentTextPath, "", docTextHeaders()); code != http.StatusServiceUnavailable {
		t.Fatalf("disabled Mongo must be 503, got %d %v", code, body)
	}

	// Read errors are 500s (genuine backend failure, not a missing document).
	e = newDocumentTextEngine("internal-secret",
		&fakeDocumentTextReader{available: true, err: errors.New("mongo read failed")},
		&fakeDocumentFileReader{file: documentTextFile()})
	if code, _ := doJSON(t, e, http.MethodGet, documentTextPath, "", docTextHeaders()); code != http.StatusInternalServerError {
		t.Fatalf("store failure must be 500, got %d", code)
	}
	e = newDocumentTextEngine("internal-secret", documentTextReader("正文"),
		&fakeDocumentFileReader{err: errors.New("db read failed")})
	if code, _ := doJSON(t, e, http.MethodGet, documentTextPath, "", docTextHeaders()); code != http.StatusInternalServerError {
		t.Fatalf("db failure must be 500, got %d", code)
	}
}

func TestDocumentTextRejectsOversizeBody(t *testing.T) {
	// 8 MiB + 1 byte: over the documented safety cap (never a normal document).
	huge := strings.Repeat("x", (8<<20)+1)
	e := newDocumentTextEngine("internal-secret", documentTextReader(huge),
		&fakeDocumentFileReader{file: documentTextFile()})
	if code, body := doJSON(t, e, http.MethodGet, documentTextPath, "", docTextHeaders()); code != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversize body = %d %v, want 413", code, body)
	}
}

// ── registration on the production engine ──────────────────────────

func TestDocumentTextRouteRegistered(t *testing.T) {
	cfg := &config.Config{}
	cfg.Internal.APIKey = "internal-secret"
	// nil-safe Mongo store → the handler answers 503 (Mongo unavailable), and
	// a nil DB is caught by the same guard.
	e := router.New(router.Deps{Cfg: cfg, Files: repo.NewFileRepo()})

	code, body := doJSON(t, e, http.MethodGet,
		"/internal/cloud/document-text?uid=7&upload_uuid=u1", "", docTextHeaders())
	if code != http.StatusServiceUnavailable {
		t.Fatalf("disabled store = %d %v, want 503", code, body)
	}
	code, body = doJSON(t, e, http.MethodGet,
		"/internal/cloud/document-text?uid=7", "", docTextHeaders())
	if code != http.StatusUnprocessableEntity || body["detail"] != "缺少 upload_uuid 参数" {
		t.Fatalf("missing upload_uuid = %d %v", code, body)
	}
}
