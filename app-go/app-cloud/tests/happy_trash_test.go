package tests

// Trash lifecycle + batch endpoints through real HTTP: soft delete → restore /
// purge / empty, quota released only on physical purge, per-item batch results
// (dedupe, ownership isolation, per-item failure reasons), and S3 object
// removal on purge.

import (
	"fmt"
	"net/http"
	"testing"
	"time"

	"app-cloud/internal/model"
)

func TestTrashRestorePurgeAndEmptyHTTP(t *testing.T) {
	env := newCloudEnv(t)
	f1 := env.seedFolder(testUID, "TrashFolder", nil)
	a := env.seedFile(&model.CloudFile{UploadUUID: "trash-a", OriginalName: "a.txt", MimeType: "text/plain", FileSize: 100, FolderID: &f1.ID})
	b := env.seedFile(&model.CloudFile{UploadUUID: "trash-b", OriginalName: "b.txt", MimeType: "text/plain", FileSize: 200})
	c := env.seedFile(&model.CloudFile{UploadUUID: "trash-c", OriginalName: "c.txt", MimeType: "text/plain", FileSize: 300})
	foreign := env.seedFile(&model.CloudFile{UploadUUID: "trash-foreign", UID: 8, OriginalName: "f.txt", MimeType: "text/plain", FileSize: 50})
	for _, f := range []*model.CloudFile{a, b, c, foreign} {
		env.S3.put(f.ObjectKey, []byte("payload"), f.MimeType, time.Now().UTC())
	}

	// Bootstrap the quota counter through the real endpoint: all files use 600B.
	q := env.asUID(testUID, http.MethodGet, "/cloud/quota", nil)
	if q.Code != http.StatusOK || q.JSON["used"] != float64(600) || q.JSON["pending"] != float64(0) {
		t.Fatalf("initial quota = %d %v, want used 600", q.Code, q.JSON)
	}

	// Empty trash is an empty array, not null.
	trash := env.asUID(testUID, http.MethodGet, "/cloud/trash", nil)
	if trash.Code != http.StatusOK || trash.JSON["total"] != float64(0) {
		t.Fatalf("initial trash = %d %s", trash.Code, string(trash.Body))
	}
	if items, ok := trash.JSON["items"].([]any); !ok || len(items) != 0 {
		t.Fatalf("initial trash items = %v, want []", trash.JSON["items"])
	}
	// Restoring / purging something that is not in the trash is 404.
	if r := env.asUID(testUID, http.MethodPost, "/cloud/trash/trash-a/restore", nil); r.Code != http.StatusNotFound || r.detail() != "文件不在回收站中" {
		t.Fatalf("restore active file = %d %q, want 404", r.Code, r.detail())
	}
	if r := env.asUID(testUID, http.MethodDelete, "/cloud/trash/trash-a", nil); r.Code != http.StatusNotFound || r.detail() != "文件不在回收站中" {
		t.Fatalf("purge active file = %d %q, want 404", r.Code, r.detail())
	}
	if r := env.asUID(testUID, http.MethodPost, "/cloud/trash/trash-foreign/restore", nil); r.Code != http.StatusNotFound {
		t.Fatalf("restore foreign file = %d, want 404", r.Code)
	}

	// ── soft delete → trash (quota unchanged while trashed) ──
	if r := env.asUID(testUID, http.MethodDelete, "/cloud/video/trash-a", nil); r.Code != http.StatusOK || r.JSON["deleted"] != true {
		t.Fatalf("delete trash-a = %d %s", r.Code, string(r.Body))
	}
	q = env.asUID(testUID, http.MethodGet, "/cloud/quota", nil)
	if q.JSON["used"] != float64(600) {
		t.Fatalf("quota after soft delete = %v, want still 600 (trash still counted)", q.JSON)
	}
	trash = env.asUID(testUID, http.MethodGet, "/cloud/trash", nil)
	items, _ := trash.JSON["items"].([]any)
	if trash.Code != http.StatusOK || trash.JSON["total"] != float64(1) || len(items) != 1 {
		t.Fatalf("trash after delete = %d %v", trash.Code, trash.JSON)
	}
	item := items[0].(map[string]any)
	if item["upload_uuid"] != "trash-a" || item["original_name"] != "a.txt" || item["file_size"] != float64(100) || item["mime_type"] != "text/plain" {
		t.Fatalf("trash item = %v", item)
	}
	if item["deleted_at"] == nil || item["purge_at"] == nil {
		t.Fatalf("trash item timestamps missing: %v", item)
	}
	// Trash is owner-scoped.
	if ft := env.asUID(8, http.MethodGet, "/cloud/trash", nil); ft.Code != http.StatusOK || ft.JSON["total"] != float64(0) {
		t.Fatalf("foreign trash = %d %v, want empty", ft.Code, ft.JSON)
	}
	if r := env.asUID(8, http.MethodPost, "/cloud/trash/trash-a/restore", nil); r.Code != http.StatusNotFound {
		t.Fatalf("foreign restore = %d, want 404", r.Code)
	}
	if r := env.asUID(8, http.MethodDelete, "/cloud/trash/trash-a", nil); r.Code != http.StatusNotFound {
		t.Fatalf("foreign purge = %d, want 404", r.Code)
	}

	// ── restore: returns to the original folder, quota unchanged ──
	if r := env.asUID(testUID, http.MethodPost, "/cloud/trash/trash-a/restore", nil); r.Code != http.StatusOK || r.JSON["restored"] != true || r.JSON["upload_uuid"] != "trash-a" {
		t.Fatalf("restore = %d %s", r.Code, string(r.Body))
	}
	det := env.asUID(testUID, http.MethodGet, "/cloud/video/trash-a", nil)
	if det.Code != http.StatusOK || det.JSON["folder_id"] != float64(f1.ID) || det.JSON["folderName"] != "TrashFolder" {
		t.Fatalf("restored detail = %d %v", det.Code, det.JSON)
	}
	if r := env.asUID(testUID, http.MethodGet, "/cloud/trash", nil); r.JSON["total"] != float64(0) {
		t.Fatalf("trash after restore = %v, want empty", r.JSON)
	}
	q = env.asUID(testUID, http.MethodGet, "/cloud/quota", nil)
	if q.JSON["used"] != float64(600) {
		t.Fatalf("quota after restore = %v, want 600", q.JSON)
	}

	// ── purge one item: row + S3 object gone, quota released ──
	if r := env.asUID(testUID, http.MethodDelete, "/cloud/video/trash-a", nil); r.Code != http.StatusOK {
		t.Fatalf("re-delete trash-a = %d", r.Code)
	}
	if r := env.asUID(testUID, http.MethodDelete, "/cloud/video/trash-b", nil); r.Code != http.StatusOK {
		t.Fatalf("delete trash-b = %d", r.Code)
	}
	purge := env.asUID(testUID, http.MethodDelete, "/cloud/trash/trash-b", nil)
	if purge.Code != http.StatusOK || purge.JSON["purged"] != true || purge.JSON["upload_uuid"] != "trash-b" {
		t.Fatalf("purge = %d %s", purge.Code, string(purge.Body))
	}
	if row, _ := env.Files.GetByUUID(env.DB, "trash-b", testUID); row != nil {
		t.Fatal("purged file row still present")
	}
	var rawCount int64
	if err := env.DB.Unscoped().Model(&model.CloudFile{}).Where("upload_uuid = ?", "trash-b").Count(&rawCount).Error; err != nil || rawCount != 0 {
		t.Fatalf("hard-deleted row count = %d (err %v), want 0", rawCount, err)
	}
	if env.S3.object(b.ObjectKey) != nil {
		t.Fatal("purged file object still present in S3")
	}
	q = env.asUID(testUID, http.MethodGet, "/cloud/quota", nil)
	if q.JSON["used"] != float64(400) {
		t.Fatalf("quota after purge = %v, want 400 (100 + 300)", q.JSON)
	}
	if r := env.asUID(testUID, http.MethodDelete, "/cloud/trash/trash-b", nil); r.Code != http.StatusNotFound {
		t.Fatalf("second purge = %d, want 404", r.Code)
	}

	// ── empty trash: purges every remaining trashed file for this uid only ──
	if r := env.asUID(testUID, http.MethodDelete, "/cloud/video/trash-c", nil); r.Code != http.StatusOK {
		t.Fatalf("delete trash-c = %d", r.Code)
	}
	empty := env.asUID(testUID, http.MethodDelete, "/cloud/trash", nil)
	if empty.Code != http.StatusOK || empty.JSON["purged"] != float64(2) {
		t.Fatalf("empty trash = %d %s, want purged 2 (trash-a + trash-c)", empty.Code, string(empty.Body))
	}
	if env.S3.object(a.ObjectKey) != nil || env.S3.object(c.ObjectKey) != nil {
		t.Fatal("empty trash left S3 objects behind")
	}
	q = env.asUID(testUID, http.MethodGet, "/cloud/quota", nil)
	if q.JSON["used"] != float64(0) {
		t.Fatalf("quota after empty trash = %v, want 0", q.JSON)
	}
	if env.S3.object(foreign.ObjectKey) == nil {
		t.Fatal("empty trash must not touch another user object")
	}
	if r := env.asUID(testUID, http.MethodDelete, "/cloud/trash", nil); r.Code != http.StatusOK || r.JSON["purged"] != float64(0) {
		t.Fatalf("empty already-empty trash = %d %v, want purged 0", r.Code, r.JSON)
	}
}

func TestBatchEndpointsLifecycleHTTP(t *testing.T) {
	env := newCloudEnv(t)
	f1 := env.seedFolder(testUID, "BatchFolder", nil)
	b1 := env.seedFile(&model.CloudFile{UploadUUID: "batch-1", OriginalName: "one.txt", MimeType: "text/plain", FileSize: 10, FolderID: &f1.ID})
	b2 := env.seedFile(&model.CloudFile{UploadUUID: "batch-2", OriginalName: "two.txt", MimeType: "text/plain", FileSize: 20})
	b3 := env.seedFile(&model.CloudFile{UploadUUID: "batch-3", OriginalName: "three.txt", MimeType: "text/plain", FileSize: 30})
	bForeign := env.seedFile(&model.CloudFile{UploadUUID: "batch-foreign", UID: 8, OriginalName: "foreign.txt", MimeType: "text/plain", FileSize: 40})
	for _, f := range []*model.CloudFile{b1, b2, b3, bForeign} {
		env.S3.put(f.ObjectKey, []byte("batch-payload"), f.MimeType, time.Now().UTC())
	}
	q := env.asUID(testUID, http.MethodGet, "/cloud/quota", nil)
	if q.JSON["used"] != float64(60) {
		t.Fatalf("initial quota = %v, want 60", q.JSON)
	}

	// ── batch delete: dedupe keeps request order, per-item ownership check ──
	del := env.asUID(testUID, http.MethodPost, "/cloud/videos/batch-delete", `{"uuids":["batch-1","batch-2","batch-1","ghost","batch-foreign"]}`)
	if del.Code != http.StatusOK {
		t.Fatalf("batch-delete = %d %s", del.Code, string(del.Body))
	}
	if del.JSON["succeeded"] != float64(2) || del.JSON["failed"] != float64(2) {
		t.Fatalf("batch-delete summary = %v", del.JSON)
	}
	results, _ := del.JSON["results"].([]any)
	if len(results) != 4 {
		t.Fatalf("batch-delete results = %v, want 4 (deduped)", del.JSON["results"])
	}
	expectResult := func(t *testing.T, got map[string]any, uuid string, ok bool, detail string) {
		t.Helper()
		if got["upload_uuid"] != uuid || got["ok"] != ok {
			t.Fatalf("result = %v, want uuid %s ok %v", got, uuid, ok)
		}
		if detail != "" && got["detail"] != detail {
			t.Fatalf("result %s detail = %v, want %q", uuid, got["detail"], detail)
		}
	}
	expectResult(t, results[0].(map[string]any), "batch-1", true, "")
	expectResult(t, results[1].(map[string]any), "batch-2", true, "")
	expectResult(t, results[2].(map[string]any), "ghost", false, "文件不存在或不属于当前账号")
	expectResult(t, results[3].(map[string]any), "batch-foreign", false, "文件不存在或不属于当前账号")
	// b1+b2 are in the trash, b3 and the foreign file are untouched.
	trash := env.asUID(testUID, http.MethodGet, "/cloud/trash", nil)
	if trash.JSON["total"] != float64(2) {
		t.Fatalf("trash after batch-delete = %v, want 2", trash.JSON)
	}
	if row, _ := env.Files.GetByUUID(env.DB, "batch-3", testUID); row == nil {
		t.Fatal("batch-3 must stay active")
	}
	if row, _ := env.Files.GetByUUID(env.DB, "batch-foreign", 8); row == nil {
		t.Fatal("another user file must stay active")
	}
	if env.S3.object(b2.ObjectKey) == nil {
		t.Fatal("batch delete is soft: object must stay for the trash window")
	}

	// ── batch restore: only trashed files owned by the caller ──
	res := env.asUID(testUID, http.MethodPost, "/cloud/trash/batch-restore", `{"uuids":["batch-1","ghost","batch-2"]}`)
	if res.Code != http.StatusOK || res.JSON["succeeded"] != float64(2) || res.JSON["failed"] != float64(1) {
		t.Fatalf("batch-restore = %d %s", res.Code, string(res.Body))
	}
	results, _ = res.JSON["results"].([]any)
	expectResult(t, results[0].(map[string]any), "batch-1", true, "")
	expectResult(t, results[1].(map[string]any), "ghost", false, "文件不在回收站中或不属于当前账号")
	expectResult(t, results[2].(map[string]any), "batch-2", true, "")
	// Restored file returns to its original folder.
	det := env.asUID(testUID, http.MethodGet, "/cloud/video/batch-1", nil)
	if det.Code != http.StatusOK || det.JSON["folder_id"] != float64(f1.ID) || det.JSON["folderName"] != "BatchFolder" {
		t.Fatalf("restored batch-1 detail = %d %v", det.Code, det.JSON)
	}
	// Another user cannot restore or delete this user files via batch.
	foreignRestore := env.asUID(8, http.MethodPost, "/cloud/trash/batch-restore", `{"uuids":["batch-2"]}`)
	if foreignRestore.Code != http.StatusOK || foreignRestore.JSON["succeeded"] != float64(0) || foreignRestore.JSON["failed"] != float64(1) {
		t.Fatalf("foreign batch-restore = %d %v", foreignRestore.Code, foreignRestore.JSON)
	}

	// ── batch purge: only trashed files; object + row removed, quota released ──
	if r := env.asUID(testUID, http.MethodDelete, "/cloud/video/batch-2", nil); r.Code != http.StatusOK {
		t.Fatalf("delete batch-2 = %d", r.Code)
	}
	purge := env.asUID(testUID, http.MethodPost, "/cloud/trash/batch-purge", `{"uuids":["batch-2","batch-3","ghost"]}`)
	if purge.Code != http.StatusOK || purge.JSON["succeeded"] != float64(1) || purge.JSON["failed"] != float64(2) {
		t.Fatalf("batch-purge = %d %s", purge.Code, string(purge.Body))
	}
	results, _ = purge.JSON["results"].([]any)
	expectResult(t, results[0].(map[string]any), "batch-2", true, "")
	expectResult(t, results[1].(map[string]any), "batch-3", false, "文件不在回收站中或不属于当前账号")
	expectResult(t, results[2].(map[string]any), "ghost", false, "文件不在回收站中或不属于当前账号")
	if env.S3.object(b2.ObjectKey) != nil {
		t.Fatal("batch purge must delete the trashed file object")
	}
	if env.S3.object(b3.ObjectKey) == nil || env.S3.object(b1.ObjectKey) == nil {
		t.Fatal("batch purge must not touch active files")
	}
	q = env.asUID(testUID, http.MethodGet, "/cloud/quota", nil)
	if q.JSON["used"] != float64(40) {
		t.Fatalf("quota after batch purge = %v, want 40 (10 + 30)", q.JSON)
	}
	// Foreign purge on the same uuid fails (not in that user trash).
	fp := env.asUID(8, http.MethodPost, "/cloud/trash/batch-purge", `{"uuids":["batch-3"]}`)
	if fp.Code != http.StatusOK || fp.JSON["succeeded"] != float64(0) || fp.JSON["failed"] != float64(1) {
		t.Fatalf("foreign batch-purge = %d %v", fp.Code, fp.JSON)
	}
	if env.S3.object(b3.ObjectKey) == nil {
		t.Fatal("foreign batch purge must not delete the object")
	}
}

var _ = fmt.Sprintf
