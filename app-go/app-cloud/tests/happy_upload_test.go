package tests

// Happy-path HTTP lifecycle for chunked uploads: init → presign → heartbeat →
// resume → complete, plus the MinIO webhook settlement race and the validation
// and quota error branches. Everything is exercised through router.New over
// SQLite + miniredis + the real MinIO SDK against the in-process fake S3.

import (
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"app-cloud/internal/config"
)

func TestUploadInitValidationHTTP(t *testing.T) {
	env := newCloudEnv(t)
	cases := []struct {
		name   string
		body   string
		code   int
		detail string // substring match
	}{
		{"empty body", "", http.StatusUnprocessableEntity, "请求参数不合法"},
		{"bad json", "{", http.StatusUnprocessableEntity, "请求参数不合法"},
		{"missing filename", `{"fileSize":10,"mimeType":"text/plain"}`, http.StatusUnprocessableEntity, "请求参数不合法"},
		{"missing mime", `{"filename":"a.txt","fileSize":10}`, http.StatusUnprocessableEntity, "请求参数不合法"},
		{"missing size", `{"filename":"a.txt","mimeType":"text/plain"}`, http.StatusUnprocessableEntity, "请求参数不合法"},
		{"blank filename", `{"filename":"   ","fileSize":10,"mimeType":"text/plain"}`, http.StatusBadRequest, "文件名需为 1-255 个字符"},
		{"dot-dot filename", `{"filename":"..","fileSize":10,"mimeType":"text/plain"}`, http.StatusBadRequest, "文件名需为 1-255 个字符"},
		{"unsupported mime", `{"filename":"a.exe","fileSize":10,"mimeType":"application/x-msdownload"}`, http.StatusBadRequest, "Unsupported mime_type"},
		{"negative size", `{"filename":"a.txt","fileSize":-5,"mimeType":"text/plain"}`, http.StatusBadRequest, "file_size must be positive"},
		{"too large", `{"filename":"a.txt","fileSize":99999999,"mimeType":"text/plain"}`, http.StatusBadRequest, "File too large"},
		{"missing folder", `{"filename":"a.txt","fileSize":10,"mimeType":"text/plain","folderId":99999}`, http.StatusBadRequest, "目标文件夹不存在"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			r := env.asUID(testUID, http.MethodPost, "/cloud/upload/init", tc.body)
			if r.Code != tc.code {
				t.Fatalf("status = %d, want %d (body=%s)", r.Code, tc.code, string(r.Body))
			}
			if !strings.Contains(r.detail(), tc.detail) {
				t.Fatalf("detail = %q, want substring %q", r.detail(), tc.detail)
			}
		})
	}
	// Rejected inits must not leave upload sessions or pending quota behind.
	q := env.asUID(testUID, http.MethodGet, "/cloud/quota", nil)
	if q.Code != http.StatusOK || q.JSON["used"] != float64(0) || q.JSON["pending"] != float64(0) || q.JSON["tier"] != "free" {
		t.Fatalf("quota after rejected inits = %d %v", q.Code, q.JSON)
	}
	if n := env.MR.Keys(); len(n) != 0 {
		t.Fatalf("rejected inits left Redis keys: %v", n)
	}
}

func TestUploadLifecycleHTTP(t *testing.T) {
	env := newCloudEnv(t)

	// A destination folder (created through the real folder endpoint).
	fres := env.asUID(testUID, http.MethodPost, "/cloud/folders", `{"name":"报告"}`)
	if fres.Code != http.StatusCreated {
		t.Fatalf("create folder = %d %s", fres.Code, string(fres.Body))
	}
	folderID := int64(fres.JSON["id"].(float64))

	// 1. init: 10 bytes at 4-byte chunks → 3 chunks; all presigned URLs returned.
	initBody := fmt.Sprintf(`{"filename":"report-2026.txt","fileSize":10,"mimeType":"text/plain","folderId":%d}`, folderID)
	init := env.asUID(testUID, http.MethodPost, "/cloud/upload/init", initBody)
	if init.Code != http.StatusOK {
		t.Fatalf("init = %d %s", init.Code, string(init.Body))
	}
	uploadUUID, _ := init.JSON["uploadUuid"].(string)
	sessionUUID, _ := init.JSON["sessionUuid"].(string)
	minioUploadID, _ := init.JSON["minioUploadId"].(string)
	if uploadUUID == "" || sessionUUID == "" || minioUploadID == "" {
		t.Fatalf("init ids missing: %v", init.JSON)
	}
	if init.JSON["chunkCount"] != float64(3) || init.JSON["chunkSize"] != float64(4) {
		t.Fatalf("chunk plan = %v, want 3 x 4", init.JSON)
	}
	urls, _ := init.JSON["presignedUrls"].([]any)
	if len(urls) != 3 {
		t.Fatalf("presignedUrls = %v, want 3", init.JSON["presignedUrls"])
	}
	objKey := objectKey(testUID, uploadUUID, "text/plain")
	for i, raw := range urls {
		item, _ := raw.(map[string]any)
		u, _ := item["url"].(string)
		if item["chunkIndex"] != float64(i) || item["chunkSize"] != float64(4) {
			t.Fatalf("chunk %d descriptor = %v", i, item)
		}
		if !strings.HasPrefix(u, "/minio-proxy/cloud-test/"+objKey+"?") {
			t.Fatalf("chunk %d url = %q, want browser-reachable /minio-proxy prefix", i, u)
		}
		if !strings.Contains(u, "uploadId="+minioUploadID) || !strings.Contains(u, fmt.Sprintf("partNumber=%d", i+1)) {
			t.Fatalf("chunk %d url = %q, missing uploadId/partNumber", i, u)
		}
		if !strings.Contains(u, "X-Amz-Signature=") {
			t.Fatalf("chunk %d url = %q, not presigned", i, u)
		}
	}

	// In-flight bytes are visible in quota as pending, not used.
	q := env.asUID(testUID, http.MethodGet, "/cloud/quota", nil)
	if q.Code != http.StatusOK || q.JSON["used"] != float64(0) || q.JSON["pending"] != float64(10) || q.JSON["quota"] != float64(1<<30) {
		t.Fatalf("quota during upload = %d %v", q.Code, q.JSON)
	}

	// 2. presign: batch fetch, dedupe, validation.
	pre := env.asUID(testUID, http.MethodPost, "/cloud/upload/"+uploadUUID+"/presign", `{"chunks":[0,2,2]}`)
	if pre.Code != http.StatusOK {
		t.Fatalf("presign = %d %s", pre.Code, string(pre.Body))
	}
	chunks, _ := pre.JSON["chunks"].([]any)
	if len(chunks) != 2 || pre.JSON["uploadUuid"] != uploadUUID {
		t.Fatalf("presign response = %v", pre.JSON)
	}
	for i, wantIdx := range []float64{0, 2} {
		item := chunks[i].(map[string]any)
		if item["chunkIndex"] != wantIdx {
			t.Fatalf("presign chunk %d index = %v, want %v", i, item["chunkIndex"], wantIdx)
		}
		if !strings.Contains(item["url"].(string), fmt.Sprintf("partNumber=%d", int(wantIdx)+1)) {
			t.Fatalf("presign chunk %d url = %v", i, item["url"])
		}
	}
	if r := env.asUID(testUID, http.MethodPost, "/cloud/upload/"+uploadUUID+"/presign", `{"chunks":[]}`); r.Code != http.StatusUnprocessableEntity {
		t.Fatalf("empty chunks = %d, want 422", r.Code)
	}
	big := make([]int64, 65)
	bigBody := fmt.Sprintf(`{"chunks":%v}`, big)
	if r := env.asUID(testUID, http.MethodPost, "/cloud/upload/"+uploadUUID+"/presign", bigBody); r.Code != http.StatusUnprocessableEntity {
		t.Fatalf("65 chunks = %d, want 422", r.Code)
	}
	if r := env.asUID(testUID, http.MethodPost, "/cloud/upload/"+uploadUUID+"/presign", `{"chunks":[3]}`); r.Code != http.StatusBadRequest || !strings.Contains(r.detail(), "chunk index 3 out of range") {
		t.Fatalf("out-of-range chunk = %d %q", r.Code, r.detail())
	}
	if r := env.asUID(8, http.MethodPost, "/cloud/upload/"+uploadUUID+"/presign", `{"chunks":[0]}`); r.Code != http.StatusBadRequest || !strings.Contains(r.detail(), "does not belong to user") {
		t.Fatalf("foreign presign = %d %q", r.Code, r.detail())
	}

	// 3. heartbeat: acks the owner, refuses a foreign uid, unknown session and
	// malformed body (200 ack:false, never an error status).
	hb := env.asUID(testUID, http.MethodPost, "/cloud/upload/heartbeat", fmt.Sprintf(`{"sessionUuid":%q}`, sessionUUID))
	if hb.Code != http.StatusOK || hb.JSON["ack"] != true {
		t.Fatalf("heartbeat owner = %d %s", hb.Code, string(hb.Body))
	}
	for _, tc := range []struct {
		name string
		uid  int64
		body string
	}{
		{"foreign uid", 8, fmt.Sprintf(`{"sessionUuid":%q}`, sessionUUID)},
		{"unknown session", testUID, `{"sessionUuid":"no-such-session"}`},
		{"invalid body", testUID, `{`},
	} {
		r := env.asUID(tc.uid, http.MethodPost, "/cloud/upload/heartbeat", tc.body)
		if r.Code != http.StatusOK || r.JSON["ack"] != false {
			t.Fatalf("heartbeat %s = %d %s, want 200 ack:false", tc.name, r.Code, string(r.Body))
		}
	}

	// 4. resume: re-issues a presigned URL for every chunk.
	resume := env.asUID(testUID, http.MethodPost, "/cloud/upload/"+uploadUUID+"/resume", nil)
	if resume.Code != http.StatusOK {
		t.Fatalf("resume = %d %s", resume.Code, string(resume.Body))
	}
	if resume.JSON["uploadUuid"] != uploadUUID || resume.JSON["minioUploadId"] != minioUploadID {
		t.Fatalf("resume identity = %v", resume.JSON)
	}
	pendingChunks, _ := resume.JSON["pendingChunks"].([]any)
	if len(pendingChunks) != 3 {
		t.Fatalf("pendingChunks = %v, want 3", resume.JSON["pendingChunks"])
	}
	p1 := pendingChunks[1].(map[string]any)
	if p1["chunkIndex"] != float64(1) || p1["chunkSize"] != float64(4) || !strings.Contains(p1["url"].(string), "partNumber=2") {
		t.Fatalf("resume chunk 1 = %v", p1)
	}
	if r := env.asUID(8, http.MethodPost, "/cloud/upload/"+uploadUUID+"/resume", nil); r.Code != http.StatusBadRequest || !strings.Contains(r.detail(), "does not belong to user") {
		t.Fatalf("foreign resume = %d %q", r.Code, r.detail())
	}
	if r := env.asUID(testUID, http.MethodPost, "/cloud/upload/no-such-upload/resume", nil); r.Code != http.StatusBadRequest || !strings.Contains(r.detail(), "expired or not found") {
		t.Fatalf("missing resume = %d %q", r.Code, r.detail())
	}

	// 5. complete: the object landed in S3 at the declared size → row created,
	// quota charged, Redis session + pending reservation released.
	env.S3.put(objKey, []byte("0123456789"), "text/plain", time.Now().UTC())
	comp := env.asUID(testUID, http.MethodPost, "/cloud/upload/"+uploadUUID+"/complete", `{"parts":[{"PartNumber":1,"ETag":"\"e1\""}]}`)
	if comp.Code != http.StatusOK {
		t.Fatalf("complete = %d %s", comp.Code, string(comp.Body))
	}
	if comp.JSON["uploadUuid"] != uploadUUID || comp.JSON["status"] != "completed" || comp.JSON["etag"] == "" {
		t.Fatalf("complete response = %v", comp.JSON)
	}
	row, err := env.Files.GetByUUID(env.DB, uploadUUID, testUID)
	if err != nil || row == nil {
		t.Fatalf("file row after complete: %v (err %v)", row, err)
	}
	if row.OriginalName != "report-2026.txt" || row.FileSize != 10 || row.MimeType != "text/plain" ||
		row.FolderID == nil || *row.FolderID != folderID || row.UploadStatus == nil || *row.UploadStatus != "completed" {
		t.Fatalf("persisted row = %+v", row)
	}
	if row.Vectorizable != true || row.VectorStatus == nil || *row.VectorStatus != "pending" || row.AsrStatus == nil || *row.AsrStatus != "not_supported" {
		t.Fatalf("vector/asr initial state = vectorizable %v status %v asr %v", row.Vectorizable, row.VectorStatus, row.AsrStatus)
	}
	if env.S3.object(objKey) == nil {
		t.Fatal("completed upload object missing from S3")
	}
	// Quota: pending released, used charged once via the cloud_quota counter.
	q = env.asUID(testUID, http.MethodGet, "/cloud/quota", nil)
	if q.Code != http.StatusOK || q.JSON["used"] != float64(10) || q.JSON["pending"] != float64(0) {
		t.Fatalf("quota after complete = %d %v", q.Code, q.JSON)
	}
	var counter int64
	if err := env.DB.Raw("SELECT used_bytes FROM cloud_quota WHERE uid = ?", testUID).Scan(&counter).Error; err != nil || counter != 10 {
		t.Fatalf("cloud_quota counter = %d (err %v), want 10", counter, err)
	}
	// Folder tree now reports the file in its video_count; videos list returns it.
	tree := env.asUID(testUID, http.MethodGet, "/cloud/folders", nil)
	if tree.Code != http.StatusOK {
		t.Fatalf("folders = %d %s", tree.Code, string(tree.Body))
	}
	folders, _ := tree.JSON["folders"].([]any)
	if len(folders) != 1 {
		t.Fatalf("folders = %v", tree.JSON)
	}
	root := folders[0].(map[string]any)
	if root["name"] != "报告" || root["video_count"] != float64(1) {
		t.Fatalf("folder node = %v, want name 报告 video_count 1", root)
	}
	vids := env.asUID(testUID, http.MethodGet, fmt.Sprintf("/cloud/videos?folderId=%d", folderID), nil)
	if vids.Code != http.StatusOK || vids.JSON["total"] != float64(1) || vids.JSON["hasMore"] != false {
		t.Fatalf("videos in folder = %d %v", vids.Code, vids.JSON)
	}
	list, _ := vids.JSON["videos"].([]any)
	if len(list) != 1 || list[0].(map[string]any)["upload_uuid"] != uploadUUID {
		t.Fatalf("videos = %v", vids.JSON["videos"])
	}

	// A second complete is idempotent: the session is gone but the settled DB
	// row lets the handler answer "completed" without double-charging quota.
	again := env.asUID(testUID, http.MethodPost, "/cloud/upload/"+uploadUUID+"/complete", `{"parts":[{"PartNumber":1,"ETag":"e1"}]}`)
	if again.Code != http.StatusOK || again.JSON["status"] != "completed" {
		t.Fatalf("idempotent complete = %d %s", again.Code, string(again.Body))
	}
	q = env.asUID(testUID, http.MethodGet, "/cloud/quota", nil)
	if q.JSON["used"] != float64(10) {
		t.Fatalf("quota after duplicate complete = %v, want used 10", q.JSON)
	}
}

func TestUploadCompleteRejectsSizeMismatchAndSpoofedType(t *testing.T) {
	env := newCloudEnv(t)

	// ── declared size vs landed object size: reject, delete object, no row ──
	init := env.asUID(testUID, http.MethodPost, "/cloud/upload/init", `{"filename":"size.txt","fileSize":10,"mimeType":"text/plain"}`)
	if init.Code != http.StatusOK {
		t.Fatalf("init = %d %s", init.Code, string(init.Body))
	}
	uploadUUID := init.JSON["uploadUuid"].(string)
	key := objectKey(testUID, uploadUUID, "text/plain")
	env.S3.put(key, []byte(strings.Repeat("x", 99)), "text/plain", time.Now().UTC())
	r := env.asUID(testUID, http.MethodPost, "/cloud/upload/"+uploadUUID+"/complete", `{"parts":[{"PartNumber":1,"ETag":"e"}]}`)
	if r.Code != http.StatusBadRequest || !strings.Contains(r.detail(), "Uploaded size mismatch") {
		t.Fatalf("size mismatch = %d %q", r.Code, r.detail())
	}
	if env.S3.object(key) != nil {
		t.Fatal("size-mismatched object must be removed from S3")
	}
	if row, _ := env.Files.GetByUUID(env.DB, uploadUUID, testUID); row != nil {
		t.Fatalf("size-mismatched upload must not create a DB row: %+v", row)
	}
	q := env.asUID(testUID, http.MethodGet, "/cloud/quota", nil)
	if q.JSON["used"] != float64(0) || q.JSON["pending"] != float64(0) {
		t.Fatalf("quota after size mismatch = %v", q.JSON)
	}

	// ── declared image/png whose bytes are HTML: reject and clean up ──
	init = env.asUID(testUID, http.MethodPost, "/cloud/upload/init", `{"filename":"evil.png","fileSize":10,"mimeType":"image/png"}`)
	if init.Code != http.StatusOK {
		t.Fatalf("init png = %d %s", init.Code, string(init.Body))
	}
	uploadUUID = init.JSON["uploadUuid"].(string)
	key = objectKey(testUID, uploadUUID, "image/png")
	env.S3.put(key, []byte("<html>bad!"), "image/png", time.Now().UTC())
	r = env.asUID(testUID, http.MethodPost, "/cloud/upload/"+uploadUUID+"/complete", `{"parts":[{"PartNumber":1,"ETag":"e"}]}`)
	if r.Code != http.StatusBadRequest || !strings.Contains(r.detail(), "文件内容与声明的类型") {
		t.Fatalf("content-type spoof = %d %q", r.Code, r.detail())
	}
	if env.S3.object(key) != nil {
		t.Fatal("spoofed-type object must be removed from S3")
	}
	if row, _ := env.Files.GetByUUID(env.DB, uploadUUID, testUID); row != nil {
		t.Fatalf("spoofed-type upload must not create a DB row: %+v", row)
	}
	q = env.asUID(testUID, http.MethodGet, "/cloud/quota", nil)
	if q.JSON["used"] != float64(0) || q.JSON["pending"] != float64(0) {
		t.Fatalf("quota after spoofed type = %v", q.JSON)
	}
}

func TestUploadQuotaExceededIsHTTP413(t *testing.T) {
	// Membership upstream unavailable → fail-closed to free, whose configured
	// quota is 100 bytes here. A 101-byte init must be rejected with 413.
	env := newCloudEnvWith(t, func(cfg *config.Config) {
		cfg.Quota.MembershipBaseURL = ""
		cfg.Quota.Free = 100
	})
	r := env.asUID(testUID, http.MethodPost, "/cloud/upload/init", `{"filename":"big.txt","fileSize":101,"mimeType":"text/plain"}`)
	if r.Code != http.StatusRequestEntityTooLarge || !strings.Contains(r.detail(), "存储空间不足") {
		t.Fatalf("quota exceeded init = %d %q, want 413 存储空间不足", r.Code, r.detail())
	}
	if len(env.MR.Keys()) != 0 {
		t.Fatalf("rejected init left Redis keys: %v", env.MR.Keys())
	}
}

func TestUploadMinioEventSettlesAndIsIdempotent(t *testing.T) {
	env := newCloudEnv(t)
	init := env.asUID(testUID, http.MethodPost, "/cloud/upload/init", `{"filename":"event.txt","fileSize":6,"mimeType":"text/plain"}`)
	if init.Code != http.StatusOK {
		t.Fatalf("init = %d %s", init.Code, string(init.Body))
	}
	uploadUUID := init.JSON["uploadUuid"].(string)
	key := objectKey(testUID, uploadUUID, "text/plain")
	env.S3.put(key, []byte("abcdef"), "text/plain", time.Now().UTC())

	event := fmt.Sprintf(`{"EventName":"s3:ObjectCreated:CompleteMultipartUpload","Records":[{"eventName":"s3:ObjectCreated:CompleteMultipartUpload","s3":{"bucket":{"name":"cloud-test"},"object":{"key":%q,"size":6,"eTag":"etag-event"}}}]}`, key)
	auth := map[string]string{"Authorization": "Bearer " + testEventToken}
	r := env.do(http.MethodPost, "/internal/cloud/minio/events", event, auth)
	if r.Code != http.StatusOK || r.JSON["processed"] != float64(1) {
		t.Fatalf("event settlement = %d %s", r.Code, string(r.Body))
	}
	row, err := env.Files.GetByUUID(env.DB, uploadUUID, testUID)
	if err != nil || row == nil {
		t.Fatalf("row after event settlement: %v (err %v)", row, err)
	}
	if row.OriginalName != "event.txt" || row.FileSize != 6 || row.ETag == nil || *row.ETag != "etag-event" {
		t.Fatalf("event-settled row = %+v", row)
	}

	// Duplicate delivery (at-least-once) must not double-charge quota or fail.
	r = env.do(http.MethodPost, "/internal/cloud/minio/events", event, auth)
	if r.Code != http.StatusOK || r.JSON["processed"] != float64(1) {
		t.Fatalf("duplicate event = %d %s", r.Code, string(r.Body))
	}
	q := env.asUID(testUID, http.MethodGet, "/cloud/quota", nil)
	if q.JSON["used"] != float64(6) || q.JSON["pending"] != float64(0) {
		t.Fatalf("quota after event + duplicate = %v, want used 6 pending 0", q.JSON)
	}

	// The client complete that raced the webhook still succeeds: the DB row
	// exists, so it reports the settled result instead of "session expired".
	comp := env.asUID(testUID, http.MethodPost, "/cloud/upload/"+uploadUUID+"/complete", `{"parts":[{"PartNumber":1,"ETag":"etag-event"}]}`)
	if comp.Code != http.StatusOK || comp.JSON["status"] != "completed" || comp.JSON["etag"] != "etag-event" {
		t.Fatalf("complete after webhook = %d %s", comp.Code, string(comp.Body))
	}
	q = env.asUID(testUID, http.MethodGet, "/cloud/quota", nil)
	if q.JSON["used"] != float64(6) {
		t.Fatalf("quota after complete+webhook = %v, want used 6", q.JSON)
	}
}

func TestUploadLazyInitDefersPresign(t *testing.T) {
	env := newCloudEnv(t)
	init := env.asUID(testUID, http.MethodPost, "/cloud/upload/init", `{"filename":"lazy.txt","fileSize":8,"mimeType":"text/plain","lazyPresign":true}`)
	if init.Code != http.StatusOK {
		t.Fatalf("lazy init = %d %s", init.Code, string(init.Body))
	}
	if init.JSON["chunkCount"] != float64(2) {
		t.Fatalf("lazy chunkCount = %v, want 2", init.JSON["chunkCount"])
	}
	if urls, ok := init.JSON["presignedUrls"].([]any); !ok || len(urls) != 0 {
		t.Fatalf("lazy presignedUrls = %v, want []", init.JSON["presignedUrls"])
	}
	uploadUUID := init.JSON["uploadUuid"].(string)
	pre := env.asUID(testUID, http.MethodPost, "/cloud/upload/"+uploadUUID+"/presign", `{"chunks":[1]}`)
	if pre.Code != http.StatusOK {
		t.Fatalf("lazy presign = %d %s", pre.Code, string(pre.Body))
	}
	chunks, _ := pre.JSON["chunks"].([]any)
	if len(chunks) != 1 || !strings.Contains(chunks[0].(map[string]any)["url"].(string), "partNumber=2") {
		t.Fatalf("lazy presign chunks = %v", pre.JSON)
	}
}
