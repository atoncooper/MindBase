package tests

// Internal M2M file/folder/avatar endpoints through real HTTP + apikey/?uid=
// auth: folder creation and one-level listing, artifact upload (SHA-256, quota,
// S3 object), list pagination, download stream, in-place replacement (metadata +
// vector state + quota delta), soft delete, and avatar upload/read plus bounds.

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"net/http"
	"strings"
	"testing"

	"app-cloud/internal/model"
)

func TestInternalFoldersCreateAndListHTTP(t *testing.T) {
	env := newCloudEnv(t)

	// Create a root folder for uid 7 through the M2M face.
	create := env.internal(http.MethodPost, "/internal/cloud/folders?uid=7", `{"name":"agent"}`)
	if create.Code != http.StatusCreated {
		t.Fatalf("internal create folder = %d %s", create.Code, string(create.Body))
	}
	if create.JSON["name"] != "agent" || create.JSON["parent_id"] != nil || create.JSON["video_count"] != float64(0) {
		t.Fatalf("created folder = %v", create.JSON)
	}
	rootID := int64(create.JSON["id"].(float64))
	row, err := env.Folders.GetByID(env.DB, rootID, 7)
	if err != nil || row == nil || row.Name != "agent" || row.UID != 7 {
		t.Fatalf("persisted internal folder = %+v (err %v)", row, err)
	}

	// Child in the same owner scope; other uid gets its own independent folder.
	child := env.internal(http.MethodPost, "/internal/cloud/folders?uid=7", fmt.Sprintf(`{"name":"docs","parentId":%d}`, rootID))
	if child.Code != http.StatusCreated || child.JSON["parent_id"] != float64(rootID) || child.JSON["name"] != "docs" {
		t.Fatalf("internal child folder = %d %s", child.Code, string(child.Body))
	}
	childID := int64(child.JSON["id"].(float64))
	foreign := env.internal(http.MethodPost, "/internal/cloud/folders?uid=8", `{"name":"agent"}`)
	if foreign.Code != http.StatusCreated {
		t.Fatalf("internal folder uid8 = %d %s", foreign.Code, string(foreign.Body))
	}
	if int64(foreign.JSON["id"].(float64)) == rootID {
		t.Fatal("folders for different uids collided")
	}

	// Validation: malformed body, missing parent, and parent owned by another uid.
	if r := env.internal(http.MethodPost, "/internal/cloud/folders?uid=7", `{}`); r.Code != http.StatusUnprocessableEntity || r.detail() != "请求参数不合法" {
		t.Fatalf("internal folder missing name = %d %q, want 422", r.Code, r.detail())
	}
	if r := env.internal(http.MethodPost, "/internal/cloud/folders?uid=7", `{"name":"x","parentId":99999}`); r.Code != http.StatusBadRequest || r.detail() != "父文件夹不存在" {
		t.Fatalf("internal folder missing parent = %d %q, want 400", r.Code, r.detail())
	}
	if r := env.internal(http.MethodPost, "/internal/cloud/folders?uid=7", fmt.Sprintf(`{"name":"x","parentId":%d}`, int64(foreign.JSON["id"].(float64)))); r.Code != http.StatusBadRequest {
		t.Fatalf("internal folder foreign parent = %d %q, want 400", r.Code, r.detail())
	}

	// Listing is one level per call, owner-scoped.
	rootList := env.internal(http.MethodGet, "/internal/cloud/folders?uid=7", nil)
	if rootList.Code != http.StatusOK {
		t.Fatalf("internal list root = %d %s", rootList.Code, string(rootList.Body))
	}
	items := rootList.JSON["items"].([]any)
	if len(items) != 1 || items[0].(map[string]any)["id"] != float64(rootID) || items[0].(map[string]any)["name"] != "agent" || items[0].(map[string]any)["parent_id"] != nil {
		t.Fatalf("internal root items = %v, want [agent]", rootList.JSON["items"])
	}
	childList := env.internal(http.MethodGet, fmt.Sprintf("/internal/cloud/folders?uid=7&parent_id=%d", rootID), nil)
	if childList.Code != http.StatusOK {
		t.Fatalf("internal list children = %d %s", childList.Code, string(childList.Body))
	}
	items = childList.JSON["items"].([]any)
	if len(items) != 1 || items[0].(map[string]any)["id"] != float64(childID) || items[0].(map[string]any)["parent_id"] != float64(rootID) {
		t.Fatalf("internal child items = %v, want [docs]", childList.JSON["items"])
	}
	foreignList := env.internal(http.MethodGet, "/internal/cloud/folders?uid=8", nil)
	if foreignList.Code != http.StatusOK || len(foreignList.JSON["items"].([]any)) != 1 || foreignList.JSON["items"].([]any)[0].(map[string]any)["name"] != "agent" {
		t.Fatalf("internal list uid8 = %d %v", foreignList.Code, foreignList.JSON)
	}
}

func sha256Hex(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])
}

func TestInternalFilesLifecycleHTTP(t *testing.T) {
	env := newCloudEnv(t)

	// Destination folder created via the M2M folder endpoint.
	fRes := env.internal(http.MethodPost, "/internal/cloud/folders?uid=7", `{"name":"artifacts"}`)
	if fRes.Code != http.StatusCreated {
		t.Fatalf("create internal folder = %d %s", fRes.Code, string(fRes.Body))
	}
	folderID := int64(fRes.JSON["id"].(float64))

	// ── upload: raw body streamed to S3, SHA-256 computed, quota + row written ──
	body := "hello artifact"
	up := env.internal(http.MethodPost, fmt.Sprintf("/internal/cloud/files?uid=7&name=artifact.txt&mime_type=text/plain&folder_id=%d", folderID), body)
	if up.Code != http.StatusCreated {
		t.Fatalf("internal upload = %d %s", up.Code, string(up.Body))
	}
	uploadUUID, _ := up.JSON["upload_uuid"].(string)
	if uploadUUID == "" || up.JSON["name"] != "artifact.txt" || up.JSON["size"] != float64(len(body)) || up.JSON["mime_type"] != "text/plain" || up.JSON["sha256"] != sha256Hex(body) || up.JSON["folder_id"] != float64(folderID) {
		t.Fatalf("internal upload response = %v", up.JSON)
	}
	row, err := env.Files.GetByUUID(env.DB, uploadUUID, 7)
	if err != nil || row == nil {
		t.Fatalf("uploaded row: %v (err %v)", row, err)
	}
	if row.OriginalName != "artifact.txt" || row.MimeType != "text/plain" || row.FileSize != int64(len(body)) || row.FolderID == nil || *row.FolderID != folderID || row.ContentHash == nil || *row.ContentHash != sha256Hex(body) {
		t.Fatalf("uploaded row metadata = %+v", row)
	}
	if row.ObjectKey != fmt.Sprintf("7/%s/file.txt", uploadUUID) || row.UploadStatus == nil || *row.UploadStatus != "completed" || row.Vectorizable != false || row.VectorStatus == nil || *row.VectorStatus != "not_supported" {
		t.Fatalf("uploaded row storage/vector state = %+v", row)
	}
	obj := env.S3.object(row.ObjectKey)
	if obj == nil || string(obj.data) != body || obj.contentType != "text/plain" {
		t.Fatalf("stored S3 object = %+v", obj)
	}
	// Quota charged for the artifact.
	q := env.asUID(7, http.MethodGet, "/cloud/quota", nil)
	if q.Code != http.StatusOK || q.JSON["used"] != float64(len(body)) || q.JSON["pending"] != float64(0) {
		t.Fatalf("quota after internal upload = %d %v", q.Code, q.JSON)
	}

	// Second upload with default name/mime and root placement (folder_id=0).
	up2 := env.internal(http.MethodPost, "/internal/cloud/files?uid=7", "xy")
	if up2.Code != http.StatusCreated || up2.JSON["name"] != "artifact.bin" || up2.JSON["mime_type"] != "application/octet-stream" || up2.JSON["size"] != float64(2) || up2.JSON["folder_id"] != float64(0) {
		t.Fatalf("defaulted internal upload = %d %v", up2.Code, up2.JSON)
	}
	secondUUID := up2.JSON["upload_uuid"].(string)
	row2, _ := env.Files.GetByUUID(env.DB, secondUUID, 7)
	if row2 == nil || row2.FolderID != nil || !strings.HasSuffix(row2.ObjectKey, "/file.bin") {
		t.Fatalf("defaulted upload row = %+v", row2)
	}

	// Validation before touching S3: unknown folder / empty body.
	if r := env.internal(http.MethodPost, "/internal/cloud/files?uid=7&folder_id=99999", "data"); r.Code != http.StatusBadRequest || r.detail() != "目标文件夹不存在" {
		t.Fatalf("upload to missing folder = %d %q, want 400", r.Code, r.detail())
	}
	if r := env.do(http.MethodPost, "/internal/cloud/files?uid=7", "", map[string]string{"apikey": testInternalKey}); r.Code != http.StatusBadRequest || r.detail() != "空文件或文件过大" {
		t.Fatalf("empty internal upload = %d %q, want 400", r.Code, r.detail())
	}

	// Third root upload so root listing has two rows for pagination.
	up3 := env.internal(http.MethodPost, "/internal/cloud/files?uid=7&name=root2.txt&mime_type=text/plain", "zzz")
	if up3.Code != http.StatusCreated {
		t.Fatalf("third internal upload = %d %s", up3.Code, string(up3.Body))
	}
	thirdUUID := up3.JSON["upload_uuid"].(string)

	// ── list: root scope (folder_id IS NULL), offset pagination, folder filter ──
	list := env.internal(http.MethodGet, "/internal/cloud/files?uid=7", nil)
	if list.Code != http.StatusOK || list.JSON["total"] != float64(2) || list.JSON["next_offset"] != nil {
		t.Fatalf("internal root list = %d %s, want 2 root items", list.Code, string(list.Body))
	}
	items := list.JSON["items"].([]any)
	if len(items) != 2 {
		t.Fatalf("internal root list items = %v, want 2", list.JSON["items"])
	}
	rootSeen := map[string]bool{}
	for _, raw := range items {
		it := raw.(map[string]any)
		rootSeen[it["upload_uuid"].(string)] = true
		if it["upload_uuid"] == secondUUID {
			if it["name"] != "artifact.bin" || it["size"] != float64(2) || it["mime_type"] != "application/octet-stream" || it["folder_id"] != nil || it["created_at"] == nil {
				t.Fatalf("listed internal item = %v", it)
			}
		}
	}
	if !rootSeen[secondUUID] || !rootSeen[thirdUUID] || rootSeen[uploadUUID] {
		t.Fatalf("root list membership = %v, want root files only (not the folder-bound one)", rootSeen)
	}
	page1 := env.internal(http.MethodGet, "/internal/cloud/files?uid=7&limit=1", nil)
	if page1.Code != http.StatusOK || len(page1.JSON["items"].([]any)) != 1 || page1.JSON["total"] != float64(2) || page1.JSON["next_offset"] != float64(1) {
		t.Fatalf("internal list page 1 = %d %s", page1.Code, string(page1.Body))
	}
	page2 := env.internal(http.MethodGet, "/internal/cloud/files?uid=7&limit=1&offset=1", nil)
	if page2.Code != http.StatusOK || len(page2.JSON["items"].([]any)) != 1 || page2.JSON["next_offset"] != nil {
		t.Fatalf("internal list page 2 = %d %s", page2.Code, string(page2.Body))
	}
	if page1.JSON["items"].([]any)[0].(map[string]any)["upload_uuid"] == page2.JSON["items"].([]any)[0].(map[string]any)["upload_uuid"] {
		t.Fatal("internal list pages returned the same row")
	}
	folderOnly := env.internal(http.MethodGet, fmt.Sprintf("/internal/cloud/files?uid=7&folder_id=%d", folderID), nil)
	if folderOnly.Code != http.StatusOK || folderOnly.JSON["total"] != float64(1) || folderOnly.JSON["items"].([]any)[0].(map[string]any)["upload_uuid"] != uploadUUID || folderOnly.JSON["items"].([]any)[0].(map[string]any)["name"] != "artifact.txt" {
		t.Fatalf("internal folder filter = %d %s", folderOnly.Code, string(folderOnly.Body))
	}
	if r := env.internal(http.MethodGet, "/internal/cloud/files?uid=7&folder_id=abc", nil); r.Code != http.StatusUnprocessableEntity || r.detail() != "folder_id 不合法" {
		t.Fatalf("internal list bad folder_id = %d %q, want 422", r.Code, r.detail())
	}
	if r := env.internal(http.MethodGet, "/internal/cloud/files?uid=8", nil); r.Code != http.StatusOK || r.JSON["total"] != float64(0) {
		t.Fatalf("foreign internal list = %d %v, want empty", r.Code, r.JSON)
	}
	// ── download: raw stream + attachment headers ──
	dl := env.do(http.MethodGet, "/internal/cloud/files/"+uploadUUID+"?uid=7", nil, map[string]string{"apikey": testInternalKey})
	if dl.Code != http.StatusOK || string(dl.Body) != body {
		t.Fatalf("internal download = %d %q", dl.Code, string(dl.Body))
	}
	if ct := dl.Header.Get("Content-Type"); ct != "text/plain" {
		t.Fatalf("download Content-Type = %q, want text/plain", ct)
	}
	if cd := dl.Header.Get("Content-Disposition"); !strings.Contains(cd, "attachment") || !strings.Contains(cd, "artifact.txt") {
		t.Fatalf("download Content-Disposition = %q", cd)
	}
	if r := env.internal(http.MethodGet, "/internal/cloud/files/"+uploadUUID+"?uid=8", nil); r.Code != http.StatusNotFound || r.detail() != "文件不存在" {
		t.Fatalf("foreign download = %d %q, want 404", r.Code, r.detail())
	}
	if r := env.internal(http.MethodGet, "/internal/cloud/files/ghost?uid=7", nil); r.Code != http.StatusNotFound {
		t.Fatalf("missing download = %d, want 404", r.Code)
	}

	// ── replace in place: same upload_uuid, new bytes/name/mime, vector reset, ──
	// ── quota delta, old derivative cleanup enqueued ──
	newBody := "# new body"
	rep := env.internal(http.MethodPut, "/internal/cloud/files/"+uploadUUID+"?uid=7&name=renamed.md&mime_type=text/markdown", newBody)
	if rep.Code != http.StatusOK {
		t.Fatalf("internal replace = %d %s", rep.Code, string(rep.Body))
	}
	if rep.JSON["upload_uuid"] != uploadUUID || rep.JSON["name"] != "renamed.md" || rep.JSON["mime_type"] != "text/markdown" || rep.JSON["size"] != float64(len(newBody)) || rep.JSON["sha256"] != sha256Hex(newBody) || rep.JSON["revision"] != true {
		t.Fatalf("internal replace response = %v", rep.JSON)
	}
	row, err = env.Files.GetByUUID(env.DB, uploadUUID, 7)
	if err != nil || row == nil {
		t.Fatalf("row after replace: %v (err %v)", row, err)
	}
	if row.OriginalName != "renamed.md" || row.MimeType != "text/markdown" || row.FileSize != int64(len(newBody)) || row.ContentHash == nil || *row.ContentHash != sha256Hex(newBody) {
		t.Fatalf("row after replace = %+v", row)
	}
	if row.Vectorizable != true || row.VectorStatus == nil || *row.VectorStatus != "pending" || row.VectorChunkCount == nil || *row.VectorChunkCount != 0 {
		t.Fatalf("vector state after replace = vectorizable %v status %v chunks %v", row.Vectorizable, row.VectorStatus, row.VectorChunkCount)
	}
	if obj := env.S3.object(row.ObjectKey); obj == nil || string(obj.data) != newBody || obj.contentType != "text/markdown" {
		t.Fatalf("object after replace = %+v", obj)
	}
	// Quota moved by the size delta: 14 + 2 → 10 + 2 = 12.
	q = env.asUID(7, http.MethodGet, "/cloud/quota", nil)
	if q.Code != http.StatusOK || q.JSON["used"] != float64(len(newBody)+2+3) || q.JSON["pending"] != float64(0) {
		t.Fatalf("quota after replace = %d %v, want used %d", q.Code, q.JSON, len(newBody)+2+3)
	}
	var cleanup int64
	if err := env.DB.Model(&model.CloudAICleanup{}).Where("upload_uuid = ?", uploadUUID).Count(&cleanup).Error; err != nil || cleanup != 1 {
		t.Fatalf("AI cleanup outbox rows after replace = %d (err %v), want 1", cleanup, err)
	}
	// Replace validation: missing/foreign/empty.
	if r := env.internal(http.MethodPut, "/internal/cloud/files/ghost?uid=7", "x"); r.Code != http.StatusNotFound || r.detail() != "文件不存在" {
		t.Fatalf("replace missing = %d %q, want 404", r.Code, r.detail())
	}
	if r := env.internal(http.MethodPut, "/internal/cloud/files/"+uploadUUID+"?uid=8", "x"); r.Code != http.StatusNotFound {
		t.Fatalf("replace foreign = %d, want 404", r.Code)
	}
	if r := env.do(http.MethodPut, "/internal/cloud/files/"+uploadUUID+"?uid=7", "", map[string]string{"apikey": testInternalKey}); r.Code != http.StatusBadRequest || r.detail() != "空文件或文件过大" {
		t.Fatalf("replace empty body = %d %q, want 400", r.Code, r.detail())
	}
	// Download now serves the replaced bytes with the new name.
	dl = env.do(http.MethodGet, "/internal/cloud/files/"+uploadUUID+"?uid=7", nil, map[string]string{"apikey": testInternalKey})
	if dl.Code != http.StatusOK || string(dl.Body) != newBody || dl.Header.Get("Content-Type") != "text/markdown" || !strings.Contains(dl.Header.Get("Content-Disposition"), "renamed.md") {
		t.Fatalf("download after replace = %d body=%q ct=%q cd=%q", dl.Code, string(dl.Body), dl.Header.Get("Content-Type"), dl.Header.Get("Content-Disposition"))
	}

	// ── delete: soft delete only, object stays for trash/sweeper ──
	if r := env.internal(http.MethodDelete, "/internal/cloud/files/"+uploadUUID+"?uid=8", nil); r.Code != http.StatusNotFound {
		t.Fatalf("foreign internal delete = %d, want 404", r.Code)
	}
	del := env.internal(http.MethodDelete, "/internal/cloud/files/"+uploadUUID+"?uid=7", nil)
	if del.Code != http.StatusOK || del.JSON["deleted"] != uploadUUID {
		t.Fatalf("internal delete = %d %s", del.Code, string(del.Body))
	}
	if row, _ := env.Files.GetByUUID(env.DB, uploadUUID, 7); row != nil {
		t.Fatalf("internal-deleted file still active: %+v", row)
	}
	if obj := env.S3.object(fmt.Sprintf("7/%s/file.txt", uploadUUID)); obj == nil {
		t.Fatal("soft delete must keep the S3 object for the trash window")
	}
	if r := env.internal(http.MethodDelete, "/internal/cloud/files/"+uploadUUID+"?uid=7", nil); r.Code != http.StatusNotFound {
		t.Fatalf("second internal delete = %d, want 404", r.Code)
	}
	list = env.internal(http.MethodGet, "/internal/cloud/files?uid=7", nil)
	if list.Code != http.StatusOK || list.JSON["total"] != float64(2) {
		t.Fatalf("internal list after delete = %d %s, want 2 remaining root files", list.Code, string(list.Body))
	}
}

func TestInternalAvatarUploadAndReadHTTP(t *testing.T) {
	env := newCloudEnv(t)
	png := []byte("\x89PNG\r\n\x1a\nfake-avatar-bytes")
	upload := env.do(http.MethodPost, "/internal/cloud/avatar?uid=7", png, map[string]string{"apikey": testInternalKey, "Content-Type": "image/png"})
	if upload.Code != http.StatusOK {
		t.Fatalf("avatar upload = %d %s", upload.Code, string(upload.Body))
	}
	key, _ := upload.JSON["key"].(string)
	if !strings.HasPrefix(key, "avatars/7/") || !strings.HasSuffix(key, ".png") || upload.JSON["content_type"] != "image/png" || upload.JSON["size"] != float64(len(png)) {
		t.Fatalf("avatar upload response = %v (key %q)", upload.JSON, key)
	}
	if obj := env.S3.object(key); obj == nil || !bytes.Equal(obj.data, png) || obj.contentType != "image/png" {
		t.Fatalf("stored avatar object = %+v", obj)
	}

	// Read back through the M2M face.
	get := env.do(http.MethodGet, "/internal/cloud/avatar?uid=7&key="+key, nil, map[string]string{"apikey": testInternalKey})
	if get.Code != http.StatusOK || !bytes.Equal(get.Body, png) {
		t.Fatalf("avatar read = %d body=%q", get.Code, string(get.Body))
	}
	if ct := get.Header.Get("Content-Type"); ct != "image/png" {
		t.Fatalf("avatar Content-Type = %q, want image/png", ct)
	}
	if cc := get.Header.Get("Cache-Control"); cc != "public, max-age=86400" {
		t.Fatalf("avatar Cache-Control = %q", cc)
	}

	// JPEG is accepted with the .jpg suffix.
	jpeg := []byte{0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46, 0x49, 0x46}
	upJ := env.do(http.MethodPost, "/internal/cloud/avatar?uid=7", jpeg, map[string]string{"apikey": testInternalKey, "Content-Type": "image/jpeg; charset=binary"})
	if upJ.Code != http.StatusOK || !strings.HasSuffix(upJ.JSON["key"].(string), ".jpg") || upJ.JSON["content_type"] != "image/jpeg" {
		t.Fatalf("avatar jpeg upload = %d %v", upJ.Code, upJ.JSON)
	}

	// Validation and ownership bounds.
	if r := env.do(http.MethodPost, "/internal/cloud/avatar?uid=7", png, map[string]string{"apikey": testInternalKey, "Content-Type": "image/gif"}); r.Code != http.StatusBadRequest || r.detail() != "仅支持 PNG / JPG / WebP 图片" {
		t.Fatalf("avatar gif = %d %q, want 400", r.Code, r.detail())
	}
	if r := env.do(http.MethodPost, "/internal/cloud/avatar?uid=7", nil, map[string]string{"apikey": testInternalKey, "Content-Type": "image/png"}); r.Code != http.StatusBadRequest || r.detail() != "空文件" {
		t.Fatalf("avatar empty = %d %q, want 400", r.Code, r.detail())
	}
	oversize := bytes.Repeat([]byte("x"), 2*1024*1024+1)
	if r := env.do(http.MethodPost, "/internal/cloud/avatar?uid=7", oversize, map[string]string{"apikey": testInternalKey, "Content-Type": "image/png"}); r.Code != http.StatusBadRequest || r.detail() != "头像大小超过 2MB 限制" {
		t.Fatalf("avatar oversize = %d %q, want 400", r.Code, r.detail())
	}
	if r := env.do(http.MethodGet, "/internal/cloud/avatar?uid=7", nil, map[string]string{"apikey": testInternalKey}); r.Code != http.StatusBadRequest || r.detail() != "missing key" {
		t.Fatalf("avatar read missing key = %d %q, want 400", r.Code, r.detail())
	}
	if r := env.do(http.MethodGet, "/internal/cloud/avatar?uid=8&key="+key, nil, map[string]string{"apikey": testInternalKey}); r.Code != http.StatusNotFound || r.detail() != "头像不存在" {
		t.Fatalf("avatar cross-user read = %d %q, want 404", r.Code, r.detail())
	}
	if r := env.do(http.MethodGet, "/internal/cloud/avatar?uid=7&key=avatars/7/missing.png", nil, map[string]string{"apikey": testInternalKey}); r.Code != http.StatusNotFound || r.detail() != "头像不存在" {
		t.Fatalf("avatar missing object = %d %q, want 404", r.Code, r.detail())
	}
}
