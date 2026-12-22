package tests

// Test-only fakes for the external infrastructure app-cloud talks to:
//   - fakeS3: an in-process S3-compatible endpoint (httptest) that answers the
//     handful of MinIO calls the real *minio.Client makes (multipart create /
//     complete, stat, put/get, delete, ListObjectsV2, batch delete). Presigned
//     URLs are signed locally by the SDK and never hit this server.
//   - sqlite compatibility driver: wraps the pure-Go SQLite driver with a tiny
//     translator for the MySQL-specific upsert statements the production repos
//     execute (cloud_quota / cloud_meta / cloud_ai_cleanup /
//     cloud_derived_usage / cloud_vector_tasks). Anything unrecognised reaches
//     SQLite unchanged and fails loudly — nothing is silently faked.

import (
	"bytes"
	"context"
	"crypto/md5"
	"database/sql"
	"database/sql/driver"
	"encoding/hex"
	"encoding/xml"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"app-cloud/internal/model"

	gosqlite "github.com/glebarez/go-sqlite"
	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"
)

// ── fake S3 / MinIO ─────────────────────────────────────────────────

type fakeS3Object struct {
	data        []byte
	contentType string
	modified    time.Time
	etag        string
}

type fakeS3 struct {
	mu      sync.Mutex
	bucket  string
	objects map[string]*fakeS3Object
	uploads int
	policy  string
	server  *httptest.Server
}

func newFakeS3(bucket string) *fakeS3 {
	f := &fakeS3{bucket: bucket, objects: make(map[string]*fakeS3Object)}
	f.server = httptest.NewServer(f)
	return f
}

// put seeds one object directly (no network round-trip).
func (f *fakeS3) put(key string, data []byte, contentType string, modified time.Time) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if contentType == "" {
		contentType = "application/octet-stream"
	}
	sum := md5.Sum(data)
	f.objects[key] = &fakeS3Object{
		data:        append([]byte(nil), data...),
		contentType: contentType,
		modified:    modified,
		etag:        hex.EncodeToString(sum[:]),
	}
}

func (f *fakeS3) object(key string) *fakeS3Object {
	f.mu.Lock()
	defer f.mu.Unlock()
	if o := f.objects[key]; o != nil {
		cp := *o
		return &cp
	}
	return nil
}

func (f *fakeS3) keys() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make([]string, 0, len(f.objects))
	for k := range f.objects {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

func (f *fakeS3) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	path := strings.TrimPrefix(r.URL.Path, "/")
	key := ""
	switch {
	case path == f.bucket || path == f.bucket+"/":
	case strings.HasPrefix(path, f.bucket+"/"):
		key = strings.TrimPrefix(path, f.bucket+"/")
	default:
		http.NotFound(w, r)
		return
	}
	q := r.URL.Query()

	// Bucket policy (HLS Start installs a public-prefix policy; best effort).
	if key == "" && q.Has("policy") {
		f.mu.Lock()
		cur := f.policy
		f.mu.Unlock()
		switch r.Method {
		case http.MethodGet:
			if cur == "" {
				w.WriteHeader(http.StatusNotFound)
				_, _ = io.WriteString(w, "<Error><Code>NoSuchBucketPolicy</Code><Message>The bucket policy does not exist</Message></Error>")
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, cur)
		case http.MethodPut:
			body, _ := io.ReadAll(r.Body)
			f.mu.Lock()
			f.policy = string(body)
			f.mu.Unlock()
			w.WriteHeader(http.StatusNoContent)
		default:
			w.WriteHeader(http.StatusMethodNotAllowed)
		}
		return
	}

	// Bucket location probe (SDK region resolution).
	if key == "" && r.Method == http.MethodGet && q.Has("location") {
		w.Header().Set("Content-Type", "application/xml")
		_, _ = io.WriteString(w, `<?xml version="1.0" encoding="UTF-8"?><LocationConstraint xmlns="http://s3.amazonaws.com/doc/2006-03-01/">us-east-1</LocationConstraint>`)
		return
	}

	// Multipart create.
	if key != "" && r.Method == http.MethodPost && q.Has("uploads") {
		f.mu.Lock()
		f.uploads++
		id := fmt.Sprintf("upload-%d", f.uploads)
		f.mu.Unlock()
		w.Header().Set("Content-Type", "application/xml")
		_, _ = io.WriteString(w, `<InitiateMultipartUploadResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">`+
			"<Bucket>"+xmlEscape(f.bucket)+"</Bucket><Key>"+xmlEscape(key)+"</Key><UploadId>"+id+"</UploadId></InitiateMultipartUploadResult>")
		return
	}

	// Multipart complete.
	if key != "" && r.Method == http.MethodPost && q.Get("uploadId") != "" {
		f.mu.Lock()
		obj := f.objects[key]
		f.mu.Unlock()
		etag := "\"fake-etag\""
		if obj != nil && obj.etag != "" {
			etag = "\"" + obj.etag + "\""
		}
		w.Header().Set("Content-Type", "application/xml")
		_, _ = io.WriteString(w, `<CompleteMultipartUploadResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">`+
			"<Location>http://"+r.Host+"/"+f.bucket+"/"+xmlEscape(key)+"</Location>"+
			"<Bucket>"+xmlEscape(f.bucket)+"</Bucket><Key>"+xmlEscape(key)+"</Key><ETag>"+xmlEscape(etag)+"</ETag></CompleteMultipartUploadResult>")
		return
	}

	// Multipart abort.
	if key != "" && r.Method == http.MethodDelete && q.Get("uploadId") != "" {
		w.WriteHeader(http.StatusNoContent)
		return
	}

	// Batch delete (POST /{bucket}?delete).
	if key == "" && r.Method == http.MethodPost && q.Has("delete") {
		var req struct {
			Objects []struct {
				Key string `xml:"Key"`
			} `xml:"Object"`
		}
		_ = xml.NewDecoder(r.Body).Decode(&req)
		var out strings.Builder
		out.WriteString(`<DeleteResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">`)
		f.mu.Lock()
		for _, o := range req.Objects {
			delete(f.objects, o.Key)
			out.WriteString("<Deleted><Key>" + xmlEscape(o.Key) + "</Key></Deleted>")
		}
		f.mu.Unlock()
		out.WriteString("</DeleteResult>")
		w.Header().Set("Content-Type", "application/xml")
		_, _ = io.WriteString(w, out.String())
		return
	}

	// ListObjectsV2 (and the legacy list form used by ListObjects).
	if key == "" && r.Method == http.MethodGet && (q.Get("list-type") == "2" || q.Has("prefix") || q.Has("delimiter") || q.Has("marker")) {
		f.handleList(w, r)
		return
	}

	if key == "" {
		http.NotFound(w, r)
		return
	}

	switch r.Method {
	case http.MethodPut:
		data, _ := io.ReadAll(r.Body)
		// MinIO SDK streams PutObject bodies with AWS chunked-signature framing
		// (Content-Encoding: aws-chunked). Decode it so tests observe the object
		// bytes the real server would store.
		if strings.Contains(strings.ToLower(r.Header.Get("Content-Encoding")), "aws-chunked") ||
			strings.HasPrefix(r.Header.Get("X-Amz-Content-Sha256"), "STREAMING-") {
			data = decodeAWSChunked(data)
		}
		ct := r.Header.Get("Content-Type")
		if ct == "" {
			ct = "application/octet-stream"
		}
		f.put(key, data, ct, time.Now().UTC())
		sum := md5.Sum(data)
		w.Header().Set("ETag", "\""+hex.EncodeToString(sum[:])+"\"")
		w.WriteHeader(http.StatusOK)
	case http.MethodHead:
		obj := f.object(key)
		if obj == nil {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		w.Header().Set("Content-Type", obj.contentType)
		w.Header().Set("Content-Length", strconv.Itoa(len(obj.data)))
		w.Header().Set("ETag", "\""+obj.etag+"\"")
		w.Header().Set("Last-Modified", obj.modified.UTC().Format(http.TimeFormat))
		w.WriteHeader(http.StatusOK)
	case http.MethodGet:
		obj := f.object(key)
		if obj == nil {
			w.WriteHeader(http.StatusNotFound)
			_, _ = io.WriteString(w, "<Error><Code>NoSuchKey</Code><Message>not found</Message></Error>")
			return
		}
		w.Header().Set("Content-Type", obj.contentType)
		w.Header().Set("ETag", "\""+obj.etag+"\"")
		w.Header().Set("Last-Modified", obj.modified.UTC().Format(http.TimeFormat))
		http.ServeContent(w, r, key, obj.modified, bytes.NewReader(obj.data))
	case http.MethodDelete:
		f.mu.Lock()
		delete(f.objects, key)
		f.mu.Unlock()
		w.WriteHeader(http.StatusNoContent)
	default:
		w.WriteHeader(http.StatusMethodNotAllowed)
	}
}

func (f *fakeS3) handleList(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	prefix := q.Get("prefix")
	startAfter := q.Get("start-after")
	maxKeys := 1000
	if raw := q.Get("max-keys"); raw != "" {
		if n, err := strconv.Atoi(raw); err == nil && n >= 0 {
			maxKeys = n
		}
	}
	f.mu.Lock()
	keys := make([]string, 0, len(f.objects))
	for k := range f.objects {
		if !strings.HasPrefix(k, prefix) {
			continue
		}
		if startAfter != "" && k <= startAfter {
			continue
		}
		keys = append(keys, k)
	}
	sort.Strings(keys)
	truncated := len(keys) > maxKeys
	if truncated {
		keys = keys[:maxKeys]
	}
	type entry struct {
		Key          string
		LastModified string
		ETag         string
		Size         int64
	}
	entries := make([]entry, 0, len(keys))
	for _, k := range keys {
		o := f.objects[k]
		entries = append(entries, entry{
			Key:          k,
			LastModified: o.modified.UTC().Format("2006-01-02T15:04:05.000Z"),
			ETag:         "\"" + o.etag + "\"",
			Size:         int64(len(o.data)),
		})
	}
	f.mu.Unlock()
	var b strings.Builder
	b.WriteString(`<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">`)
	b.WriteString("<Name>" + xmlEscape(f.bucket) + "</Name>")
	b.WriteString("<Prefix>" + xmlEscape(prefix) + "</Prefix>")
	b.WriteString("<KeyCount>" + strconv.Itoa(len(entries)) + "</KeyCount>")
	b.WriteString("<MaxKeys>" + strconv.Itoa(maxKeys) + "</MaxKeys>")
	b.WriteString("<IsTruncated>" + strconv.FormatBool(truncated) + "</IsTruncated>")
	for _, e := range entries {
		b.WriteString("<Contents><Key>" + xmlEscape(e.Key) + "</Key><LastModified>" + e.LastModified +
			"</LastModified><ETag>" + xmlEscape(e.ETag) + "</ETag><Size>" + strconv.FormatInt(e.Size, 10) +
			"</Size><StorageClass>STANDARD</StorageClass></Contents>")
	}
	b.WriteString("</ListBucketResult>")
	w.Header().Set("Content-Type", "application/xml")
	_, _ = io.WriteString(w, b.String())
}

// decodeAWSChunked unwraps an S3 aws-chunked streaming body:
// "<hex-size>;chunk-signature=<sig>\r\n<data>\r\n" repeated, ending with a
// zero-size chunk. Non-conforming input is returned unchanged.
func decodeAWSChunked(raw []byte) []byte {
	out := make([]byte, 0, len(raw))
	rest := raw
	for len(rest) > 0 {
		idx := bytes.Index(rest, []byte("\r\n"))
		if idx < 0 {
			return raw
		}
		header := string(rest[:idx])
		if semi := strings.IndexByte(header, ';'); semi >= 0 {
			header = header[:semi]
		}
		size, err := strconv.ParseInt(strings.TrimSpace(header), 16, 64)
		if err != nil || size < 0 {
			return raw
		}
		rest = rest[idx+2:]
		if size == 0 {
			return out
		}
		if int64(len(rest)) < size {
			return raw
		}
		out = append(out, rest[:size]...)
		rest = rest[size:]
		if bytes.HasPrefix(rest, []byte("\r\n")) {
			rest = rest[2:]
		}
	}
	return out
}

func xmlEscape(s string) string {
	var b bytes.Buffer
	_ = xml.EscapeText(&b, []byte(s))
	return b.String()
}

// ── SQLite compatibility driver ─────────────────────────────────────

const compatSQLiteDriver = "cloudtest-sqlite"

func init() {
	sql.Register(compatSQLiteDriver, &compatDriver{inner: &gosqlite.Driver{}})
}

type compatDriver struct{ inner driver.Driver }

func (d *compatDriver) Open(name string) (driver.Conn, error) {
	c, err := d.inner.Open(name)
	if err != nil {
		return nil, err
	}
	return &compatConn{Conn: c}, nil
}

type compatConn struct{ driver.Conn }

func (c *compatConn) ExecContext(ctx context.Context, query string, args []driver.NamedValue) (driver.Result, error) {
	ex, ok := c.Conn.(driver.ExecerContext)
	if !ok {
		return nil, driver.ErrSkip
	}
	q, a := rewriteCompatSQL(query, args)
	return ex.ExecContext(ctx, q, a)
}

func (c *compatConn) QueryContext(ctx context.Context, query string, args []driver.NamedValue) (driver.Rows, error) {
	qe, ok := c.Conn.(driver.QueryerContext)
	if !ok {
		return nil, driver.ErrSkip
	}
	q, a := rewriteCompatSQL(query, args)
	return qe.QueryContext(ctx, q, a)
}

func (c *compatConn) PrepareContext(ctx context.Context, query string) (driver.Stmt, error) {
	pc, ok := c.Conn.(driver.ConnPrepareContext)
	if !ok {
		return c.Conn.Prepare(query)
	}
	// Only argument-count-preserving rewrites are safe for prepared statements;
	// the production repos execute their upserts directly, not via Prepare.
	q, _ := rewriteCompatSQL(query, nil)
	return pc.PrepareContext(ctx, q)
}

func dropLastArg(args []driver.NamedValue) []driver.NamedValue {
	if len(args) == 0 {
		return args
	}
	return args[:len(args)-1]
}

// rewriteCompatSQL translates only the production MySQL-specific upsert
// statements into their SQLite ON CONFLICT equivalents. Every other statement
// is passed through verbatim (after NOW() → CURRENT_TIMESTAMP).
func rewriteCompatSQL(query string, args []driver.NamedValue) (string, []driver.NamedValue) {
	// FolderRepo.UpdateCounts: MySQL UPDATE ... LEFT JOIN aggregate → SQLite
	// correlated-subquery UPDATE. Same two uid args, same semantics.
	if strings.Contains(query, "UPDATE cloud_folders f") && strings.Contains(query, "LEFT JOIN") {
		query = "UPDATE cloud_folders SET video_count = COALESCE((SELECT COUNT(*) FROM cloud_files cf " +
			"WHERE cf.folder_id = cloud_folders.id AND cf.uid = ? AND cf.deleted_at IS NULL AND cf.folder_id IS NOT NULL), 0) " +
			"WHERE uid = ? AND deleted_at IS NULL"
		return query, args
	}
	if strings.Contains(query, "ON DUPLICATE KEY UPDATE") {
		switch {
		case strings.Contains(query, "INSERT INTO cloud_quota") && strings.Contains(query, "used_bytes = used_bytes + ?"):
			// FileRepo.applyUsageDelta: 3 args (uid, delta, delta) → 2 (uid, delta).
			query = "INSERT INTO cloud_quota (uid, used_bytes, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP) " +
				"ON CONFLICT(uid) DO UPDATE SET used_bytes = cloud_quota.used_bytes + excluded.used_bytes, updated_at = CURRENT_TIMESTAMP"
			args = dropLastArg(args)
		case strings.Contains(query, "INSERT INTO cloud_quota"):
			// Reconciler quota heal: 3 args (uid, total, total) → 2 (uid, total).
			query = "INSERT INTO cloud_quota (uid, used_bytes, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP) " +
				"ON CONFLICT(uid) DO UPDATE SET used_bytes = excluded.used_bytes, updated_at = CURRENT_TIMESTAMP"
			args = dropLastArg(args)
		case strings.Contains(query, "INSERT INTO cloud_meta"):
			query = "INSERT INTO cloud_meta (k, v, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP) " +
				"ON CONFLICT(k) DO UPDATE SET v = excluded.v, updated_at = CURRENT_TIMESTAMP"
		case strings.Contains(query, "INSERT INTO cloud_ai_cleanup"):
			query = strings.Replace(query,
				"ON DUPLICATE KEY UPDATE uid = VALUES(uid), attempts = 0, next_retry_at = NULL, last_error = NULL, updated_at = NOW()",
				"ON CONFLICT(upload_uuid) DO UPDATE SET uid = excluded.uid, attempts = 0, next_retry_at = NULL, last_error = NULL, updated_at = CURRENT_TIMESTAMP", 1)
		case strings.Contains(query, "INSERT INTO cloud_derived_usage"):
			query = strings.Replace(query,
				"ON DUPLICATE KEY UPDATE uid = VALUES(uid), bytes = VALUES(bytes), updated_at = NOW()",
				"ON CONFLICT(upload_uuid) DO UPDATE SET uid = excluded.uid, bytes = excluded.bytes, updated_at = CURRENT_TIMESTAMP", 1)
		case strings.Contains(query, "INSERT INTO cloud_vector_tasks"):
			// 4 args (upload_uuid, uid, status, status) → 3 (upload_uuid, uid, status).
			query = "INSERT INTO cloud_vector_tasks (upload_uuid, uid, status, created_at, updated_at) " +
				"VALUES (?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP) " +
				"ON CONFLICT(upload_uuid) DO UPDATE SET " +
				"status = CASE WHEN status = 'processing' THEN status ELSE excluded.status END, " +
				"attempts = CASE WHEN status = 'processing' THEN attempts ELSE 0 END, " +
				"claimed_by = CASE WHEN status = 'processing' THEN claimed_by ELSE NULL END, " +
				"claimed_at = CASE WHEN status = 'processing' THEN claimed_at ELSE NULL END, " +
				"last_error = NULL, updated_at = CURRENT_TIMESTAMP"
			args = dropLastArg(args)
		}
	}
	query = strings.ReplaceAll(query, "NOW()", "CURRENT_TIMESTAMP")
	// Raw locking clauses (SetDerivedBytes reads cloud_derived_usage FOR UPDATE)
	// are meaningful on MySQL; the single-connection SQLite test harness runs
	// without row locks, so drop just the locking clause.
	query = strings.Replace(query, " FOR UPDATE", "", 1)
	return query, args
}

// openCompatSQLite opens one in-memory SQLite database (single connection so
// the :memory: database is shared by every query) and migrates the cloud
// schema. cloud_quota / cloud_meta have no GORM model in production (raw SQL
// only) and are created with the same columns the MySQL DDL uses.
func openCompatSQLite(t interface {
	Helper()
	Fatalf(format string, args ...any)
}) *gorm.DB {
	t.Helper()
	gdb, err := gorm.Open(sqlite.Dialector{DriverName: compatSQLiteDriver, DSN: ":memory:"}, &gorm.Config{
		Logger: logger.Default.LogMode(logger.Silent),
	})
	if err != nil {
		t.Fatalf("open compat sqlite: %v", err)
	}
	sqlDB, err := gdb.DB()
	if err != nil {
		t.Fatalf("sqlite handle: %v", err)
	}
	sqlDB.SetMaxOpenConns(1)
	if err := gdb.AutoMigrate(
		&model.CloudFolder{}, &model.CloudFile{}, &model.CloudShare{}, &model.CloudRef{},
		&model.CloudVectorTask{}, &model.CloudAICleanup{}, &model.CloudDerivedUsage{},
		&model.Workspace{}, &model.WorkspaceBinding{},
	); err != nil {
		t.Fatalf("migrate cloud schema: %v", err)
	}
	for _, ddl := range []string{
		`CREATE TABLE cloud_quota (uid INTEGER PRIMARY KEY, used_bytes INTEGER NOT NULL DEFAULT 0, updated_at DATETIME)`,
		`CREATE TABLE cloud_meta (k TEXT PRIMARY KEY, v TEXT, updated_at DATETIME)`,
		// Production DDL makes cloud_ai_cleanup.upload_uuid unique; the model
		// has no GORM uniqueIndex tag, so add it for ON CONFLICT(upload_uuid).
		`CREATE UNIQUE INDEX idx_cloud_ai_cleanup_upload_uuid ON cloud_ai_cleanup(upload_uuid)`,
	} {
		if err := gdb.Exec(ddl).Error; err != nil {
			t.Fatalf("create raw table: %v", err)
		}
	}
	return gdb
}
