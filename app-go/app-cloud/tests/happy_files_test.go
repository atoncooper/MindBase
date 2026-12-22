package tests

// Video/file endpoints through real HTTP: list pagination + folder filter,
// owner-scoped detail, metadata update (title/description/tags/filename/
// folder), name search (LIKE fallback included), raw presign + inline text,
// on-demand preview extraction/pagination, trash-soft delete and the
// process/reprocess queue hand-off.

import (
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"app-cloud/internal/model"
)

func TestVideosListDetailUpdateDeleteHTTP(t *testing.T) {
	env := newCloudEnv(t)
	f1 := env.seedFolder(testUID, "Folder One", nil)
	env.seedFile(&model.CloudFile{
		UploadUUID: "vid-root-a", OriginalName: "Alpha Report.pdf", MimeType: "application/pdf", FileSize: 2048,
		Title: envStr("季度总结"), Description: envStr("first desc"), Tags: model.StringList{"finance", "q4"},
		Vectorizable: true, VectorStatus: envStr("done"), VectorChunkCount: envInt(7),
	})
	rawText := "# Hello raw\nbody"
	rootB := env.seedFile(&model.CloudFile{
		UploadUUID: "vid-root-b", OriginalName: "Beta Notes.md", MimeType: "text/markdown", FileSize: int64(len(rawText)),
		Vectorizable: true, VectorStatus: envStr("pending"),
	})
	env.S3.put(rootB.ObjectKey, []byte(rawText), "text/markdown", time.Now().UTC())
	env.seedFile(&model.CloudFile{
		UploadUUID: "vid-folder", OriginalName: "Gamma.txt", MimeType: "text/plain", FileSize: 100,
		FolderID: &f1.ID, Vectorizable: true, VectorStatus: envStr("processing"), VectorChunkCount: envInt(2),
	})
	toDelete := env.seedFile(&model.CloudFile{
		UploadUUID: "vid-del", OriginalName: "ToDelete.txt", MimeType: "text/plain", FileSize: 50,
	})
	env.S3.put(toDelete.ObjectKey, []byte("delete me later"), "text/plain", time.Now().UTC())
	// Another user owns a file whose name would match common searches.
	env.seedFile(&model.CloudFile{UploadUUID: "vid-foreign", UID: 8, OriginalName: "Alpha Secret.pdf", MimeType: "application/pdf", FileSize: 99})

	// ── list: root only, owner scoped, pagination ──
	list := env.asUID(testUID, http.MethodGet, "/cloud/videos", nil)
	if list.Code != http.StatusOK {
		t.Fatalf("list videos = %d %s", list.Code, string(list.Body))
	}
	if list.JSON["total"] != float64(3) || list.JSON["page"] != float64(1) || list.JSON["pageSize"] != float64(50) || list.JSON["hasMore"] != false {
		t.Fatalf("list envelope = %v", list.JSON)
	}
	videos, _ := list.JSON["videos"].([]any)
	if len(videos) != 3 {
		t.Fatalf("root videos = %v, want 3", list.JSON["videos"])
	}
	seen := map[string]bool{}
	for _, raw := range videos {
		v := raw.(map[string]any)
		seen[v["upload_uuid"].(string)] = true
	}
	if !seen["vid-root-a"] || !seen["vid-root-b"] || !seen["vid-del"] || seen["vid-folder"] || seen["vid-foreign"] {
		t.Fatalf("root list membership = %v", seen)
	}

	// Folder filter returns only that folder; foreign owner sees only own file.
	byFolder := env.asUID(testUID, http.MethodGet, fmt.Sprintf("/cloud/videos?folderId=%d", f1.ID), nil)
	if byFolder.Code != http.StatusOK || byFolder.JSON["total"] != float64(1) {
		t.Fatalf("folder list = %d %v", byFolder.Code, byFolder.JSON)
	}
	if got := byFolder.JSON["videos"].([]any)[0].(map[string]any); got["upload_uuid"] != "vid-folder" || got["vector_status"] != "processing" {
		t.Fatalf("folder video = %v", got)
	}
	if r := env.asUID(testUID, http.MethodGet, "/cloud/videos?folderId=abc", nil); r.Code != http.StatusUnprocessableEntity || r.detail() != "folderId 不合法" {
		t.Fatalf("bad folderId = %d %q, want 422", r.Code, r.detail())
	}
	foreignList := env.asUID(8, http.MethodGet, "/cloud/videos", nil)
	if foreignList.Code != http.StatusOK || foreignList.JSON["total"] != float64(1) {
		t.Fatalf("foreign list = %d %v, want own 1 file", foreignList.Code, foreignList.JSON)
	}

	// Pagination: page 1 of size 2 has more, page 2 has the remaining one.
	p1 := env.asUID(testUID, http.MethodGet, "/cloud/videos?page=1&pageSize=2", nil)
	if p1.Code != http.StatusOK || p1.JSON["total"] != float64(3) || p1.JSON["hasMore"] != true || len(p1.JSON["videos"].([]any)) != 2 {
		t.Fatalf("page 1 = %d %v", p1.Code, p1.JSON)
	}
	p2 := env.asUID(testUID, http.MethodGet, "/cloud/videos?page=2&pageSize=2", nil)
	if p2.Code != http.StatusOK || p2.JSON["total"] != float64(3) || p2.JSON["hasMore"] != false || len(p2.JSON["videos"].([]any)) != 1 {
		t.Fatalf("page 2 = %d %v", p2.Code, p2.JSON)
	}
	// Out-of-range page/pageSize are clamped, not rejected.
	clamp := env.asUID(testUID, http.MethodGet, "/cloud/videos?page=0&pageSize=9999", nil)
	if clamp.Code != http.StatusOK || clamp.JSON["page"] != float64(1) || clamp.JSON["pageSize"] != float64(200) {
		t.Fatalf("clamped paging = %d %v", clamp.Code, clamp.JSON)
	}

	// ── detail ──
	det := env.asUID(testUID, http.MethodGet, "/cloud/video/vid-root-a", nil)
	if det.Code != http.StatusOK {
		t.Fatalf("detail = %d %s", det.Code, string(det.Body))
	}
	if det.JSON["upload_uuid"] != "vid-root-a" || det.JSON["original_name"] != "Alpha Report.pdf" ||
		det.JSON["title"] != "季度总结" || det.JSON["description"] != "first desc" ||
		det.JSON["vector_status"] != "done" || det.JSON["vector_chunk_count"] != float64(7) ||
		det.JSON["asr_status"] != "not_supported" || det.JSON["folder_id"] != nil || det.JSON["folderName"] != "" {
		t.Fatalf("detail payload = %v", det.JSON)
	}
	tags, _ := det.JSON["tags"].([]any)
	if len(tags) != 2 || tags[0] != "finance" || tags[1] != "q4" {
		t.Fatalf("detail tags = %v", det.JSON["tags"])
	}
	if det.JSON["created_at"] == nil {
		t.Fatalf("detail created_at missing: %v", det.JSON)
	}
	// Folder name is resolved for a file inside a folder.
	detF := env.asUID(testUID, http.MethodGet, "/cloud/video/vid-folder", nil)
	if detF.Code != http.StatusOK || detF.JSON["folder_id"] != float64(f1.ID) || detF.JSON["folderName"] != "Folder One" {
		t.Fatalf("folder file detail = %d %v", detF.Code, detF.JSON)
	}
	if r := env.asUID(8, http.MethodGet, "/cloud/video/vid-root-a", nil); r.Code != http.StatusNotFound {
		t.Fatalf("foreign detail = %d, want 404", r.Code)
	}
	if r := env.asUID(testUID, http.MethodGet, "/cloud/video/ghost", nil); r.Code != http.StatusNotFound {
		t.Fatalf("missing detail = %d, want 404", r.Code)
	}

	// ── update validation ──
	badCases := []struct {
		body   string
		code   int
		detail string
	}{
		{`{`, http.StatusUnprocessableEntity, "请求参数不合法"},
		{`{"tags":"x"}`, http.StatusUnprocessableEntity, "tags 不合法"},
		{`{"tags":[1,2]}`, http.StatusUnprocessableEntity, "tags 不合法"},
		{`{"folderId":"abc"}`, http.StatusUnprocessableEntity, "folderId 不合法"},
		{`{"originalName":null}`, http.StatusUnprocessableEntity, "文件名不能为空"},
		{`{"originalName":"   "}`, http.StatusUnprocessableEntity, "文件名需为 1-255 个字符"},
		{`{"originalName":"` + strings.Repeat("a", 256) + `"}`, http.StatusUnprocessableEntity, "文件名需为 1-255 个字符"},
		{`{"folderId":99999}`, http.StatusBadRequest, "目标文件夹不存在"},
	}
	for _, tc := range badCases {
		if r := env.asUID(testUID, http.MethodPatch, "/cloud/video/vid-root-a", tc.body); r.Code != tc.code || r.detail() != tc.detail {
			t.Fatalf("patch %s = %d %q, want %d %q", tc.body, r.Code, r.detail(), tc.code, tc.detail)
		}
	}
	if r := env.asUID(testUID, http.MethodPatch, "/cloud/video/ghost", `{"title":"x"}`); r.Code != http.StatusNotFound || r.detail() != "File not found" {
		t.Fatalf("patch missing = %d %q, want 404", r.Code, r.detail())
	}

	// ── update metadata: filename sanitises path separators; explicit title wins
	// over the title||filename sync; tags replace; folder moves; folderName set.
	upd := env.asUID(testUID, http.MethodPatch, "/cloud/video/vid-root-a", fmt.Sprintf(`{"title":"新标题","description":"new desc","folderId":%d,"originalName":"a/b\\c.md"}`, f1.ID))
	if upd.Code != http.StatusOK {
		t.Fatalf("update = %d %s", upd.Code, string(upd.Body))
	}
	if upd.JSON["original_name"] != "a_b_c.md" || upd.JSON["title"] != "新标题" || upd.JSON["description"] != "new desc" ||
		upd.JSON["folder_id"] != float64(f1.ID) || upd.JSON["folderName"] != "Folder One" {
		t.Fatalf("update response = %v", upd.JSON)
	}
	// Persisted.
	det = env.asUID(testUID, http.MethodGet, "/cloud/video/vid-root-a", nil)
	if det.JSON["original_name"] != "a_b_c.md" || det.JSON["title"] != "新标题" || det.JSON["folder_id"] != float64(f1.ID) || det.JSON["folderName"] != "Folder One" {
		t.Fatalf("persisted update = %v", det.JSON)
	}

	// Filename-only update syncs the display title to the new name.
	upd2 := env.asUID(testUID, http.MethodPatch, "/cloud/video/vid-root-a", `{"originalName":"Only Name.txt"}`)
	if upd2.Code != http.StatusOK || upd2.JSON["original_name"] != "Only Name.txt" || upd2.JSON["title"] != "Only Name.txt" || upd2.JSON["description"] != "new desc" {
		t.Fatalf("filename-only update = %d %v", upd2.Code, upd2.JSON)
	}

	// Explicit nulls clear title/description and move the file to the root.
	upd3 := env.asUID(testUID, http.MethodPatch, "/cloud/video/vid-root-a", `{"title":null,"description":null,"folderId":null}`)
	if upd3.Code != http.StatusOK || upd3.JSON["title"] != nil || upd3.JSON["description"] != nil || upd3.JSON["folder_id"] != nil || upd3.JSON["folderName"] != "" || upd3.JSON["original_name"] != "Only Name.txt" {
		t.Fatalf("nulling update = %d %v", upd3.Code, upd3.JSON)
	}

	// ── search (substring LIKE fallback; owner scoped) ──
	for _, tc := range []struct {
		q    string
		want int
	}{
		{"Only", 1},
		{"Gamma", 1},
		{"Alpha", 0}, // renamed away above
		{"季度", 0},    // title was explicitly cleared above
		{"新标题", 0},
		{"zzz-nothing", 0},
	} {
		r := env.asUID(testUID, http.MethodGet, "/cloud/search?q="+tc.q, nil)
		if r.Code != http.StatusOK {
			t.Fatalf("search %q = %d %s", tc.q, r.Code, string(r.Body))
		}
		res, ok := r.JSON["results"].([]any)
		if !ok || len(res) != tc.want || r.JSON["total"] != float64(tc.want) {
			t.Fatalf("search %q = %v, want %d results (array)", tc.q, r.JSON, tc.want)
		}
	}
	// Foreign files never surface in another user search.
	if r := env.asUID(testUID, http.MethodGet, "/cloud/search?q=Secret", nil); r.Code != http.StatusOK || r.JSON["total"] != float64(0) {
		t.Fatalf("search foreign leak = %d %v", r.Code, r.JSON)
	}
	if r := env.asUID(8, http.MethodGet, "/cloud/search?q=Alpha", nil); r.Code != http.StatusOK || r.JSON["total"] != float64(1) {
		t.Fatalf("foreign search = %d %v", r.Code, r.JSON)
	}
	if r := env.asUID(testUID, http.MethodGet, "/cloud/search?q=%20%20", nil); r.Code != http.StatusUnprocessableEntity || r.detail() != "缺少搜索关键词 q" {
		t.Fatalf("blank search = %d %q, want 422", r.Code, r.detail())
	}

	// ── raw: presigned URL, inline content only for text-like files ──
	raw := env.asUID(testUID, http.MethodGet, "/cloud/video/vid-root-b/raw", nil)
	if raw.Code != http.StatusOK {
		t.Fatalf("raw text = %d %s", raw.Code, string(raw.Body))
	}
	if raw.JSON["viewMode"] != "markdown" || raw.JSON["mimeType"] != "text/markdown" || raw.JSON["fileName"] != "Beta Notes.md" || raw.JSON["content"] != rawText || raw.JSON["expiresIn"] != float64(900) {
		t.Fatalf("raw text payload = %v", raw.JSON)
	}
	rawURL, _ := raw.JSON["url"].(string)
	if !strings.HasPrefix(rawURL, "/minio-proxy/cloud-test/"+rootB.ObjectKey+"?") || !strings.Contains(rawURL, "X-Amz-Signature=") {
		t.Fatalf("raw text url = %q", rawURL)
	}
	// PDF: presigned preview URL, never inline content.
	rawPDF := env.asUID(testUID, http.MethodGet, "/cloud/video/vid-root-a/raw", nil)
	if rawPDF.Code != http.StatusOK || rawPDF.JSON["viewMode"] != "pdf" || rawPDF.JSON["content"] != nil || rawPDF.JSON["mimeType"] != "application/pdf" || rawPDF.JSON["fileName"] != "Only Name.txt" {
		t.Fatalf("raw pdf payload = %d %v", rawPDF.Code, rawPDF.JSON)
	}
	if u, _ := rawPDF.JSON["url"].(string); !strings.Contains(u, "response-content-type=application%2Fpdf") || !strings.Contains(u, "X-Amz-Signature=") {
		t.Fatalf("raw pdf url = %q", u)
	}
	if r := env.asUID(8, http.MethodGet, "/cloud/video/vid-root-b/raw", nil); r.Code != http.StatusNotFound {
		t.Fatalf("foreign raw = %d, want 404", r.Code)
	}

	// ── preview: on-demand extraction from the raw object + rune pagination ──
	prev := env.asUID(testUID, http.MethodGet, "/cloud/video/vid-root-b/preview?limit=5", nil)
	if prev.Code != http.StatusOK {
		t.Fatalf("preview = %d %s", prev.Code, string(prev.Body))
	}
	if prev.JSON["upload_uuid"] != "vid-root-b" || prev.JSON["fileName"] != "Beta Notes.md" || prev.JSON["mime_type"] != "text/markdown" ||
		prev.JSON["vectorizable"] != true || prev.JSON["preview"] != "# Hel" || prev.JSON["totalChars"] != float64(len(rawText)) ||
		prev.JSON["hasMore"] != true || prev.JSON["nextOffset"] != float64(5) || prev.JSON["offset"] != float64(0) || prev.JSON["limit"] != float64(5) {
		t.Fatalf("preview first page = %v", prev.JSON)
	}
	prev2 := env.asUID(testUID, http.MethodGet, "/cloud/video/vid-root-b/preview?offset=5&limit=100", nil)
	if prev2.Code != http.StatusOK || prev2.JSON["preview"] != rawText[5:] || prev2.JSON["hasMore"] != false || prev2.JSON["nextOffset"] != nil {
		t.Fatalf("preview second page = %d %v", prev2.Code, prev2.JSON)
	}
	// Defaults: offset 0, limit 5000 → whole text in one page.
	prevAll := env.asUID(testUID, http.MethodGet, "/cloud/video/vid-root-b/preview", nil)
	if prevAll.Code != http.StatusOK || prevAll.JSON["preview"] != rawText || prevAll.JSON["hasMore"] != false || prevAll.JSON["limit"] != float64(5000) {
		t.Fatalf("preview default = %d %v", prevAll.Code, prevAll.JSON)
	}
	// Missing/unparsable object degrades to an empty 200 preview, never 5xx.
	prevEmpty := env.asUID(testUID, http.MethodGet, "/cloud/video/vid-root-a/preview", nil)
	if prevEmpty.Code != http.StatusOK || prevEmpty.JSON["preview"] != "" || prevEmpty.JSON["totalChars"] != float64(0) || prevEmpty.JSON["hasMore"] != false || prevEmpty.JSON["nextOffset"] != nil {
		t.Fatalf("preview missing object = %d %v", prevEmpty.Code, prevEmpty.JSON)
	}
	if r := env.asUID(testUID, http.MethodGet, "/cloud/video/ghost/preview", nil); r.Code != http.StatusNotFound {
		t.Fatalf("preview missing file = %d, want 404", r.Code)
	}

	// ── delete: trash semantics (soft delete; object survives for restore) ──
	if r := env.asUID(8, http.MethodDelete, "/cloud/video/vid-del", nil); r.Code != http.StatusNotFound {
		t.Fatalf("foreign delete = %d, want 404", r.Code)
	}
	del := env.asUID(testUID, http.MethodDelete, "/cloud/video/vid-del", nil)
	if del.Code != http.StatusOK || del.JSON["deleted"] != true || del.JSON["uploadUuid"] != "vid-del" {
		t.Fatalf("delete = %d %v", del.Code, del.JSON)
	}
	if row, _ := env.Files.GetByUUID(env.DB, "vid-del", testUID); row != nil {
		t.Fatalf("soft-deleted file still reads as active: %+v", row)
	}
	if env.S3.object(toDelete.ObjectKey) == nil {
		t.Fatal("soft delete must leave the S3 object for the trash window")
	}
	if r := env.asUID(testUID, http.MethodDelete, "/cloud/video/vid-del", nil); r.Code != http.StatusNotFound {
		t.Fatalf("second delete = %d, want 404", r.Code)
	}
	trash := env.asUID(testUID, http.MethodGet, "/cloud/trash", nil)
	if trash.Code != http.StatusOK || trash.JSON["total"] != float64(1) {
		t.Fatalf("trash after delete = %d %v", trash.Code, trash.JSON)
	}
	if got := trash.JSON["items"].([]any)[0].(map[string]any); got["upload_uuid"] != "vid-del" || got["original_name"] != "ToDelete.txt" {
		t.Fatalf("trash item = %v", got)
	}
}

func TestProcessAndReprocessHTTP(t *testing.T) {
	env := newCloudEnv(t)
	env.seedFile(&model.CloudFile{UploadUUID: "proc-1", OriginalName: "paper.txt", MimeType: "text/plain", FileSize: 100, Vectorizable: false, VectorStatus: envStr("not_supported")})

	// Missing / foreign files read as 404.
	if r := env.asUID(testUID, http.MethodPost, "/cloud/video/ghost/process", nil); r.Code != http.StatusNotFound || r.detail() != "File not found" {
		t.Fatalf("process missing = %d %q, want 404", r.Code, r.detail())
	}
	if r := env.asUID(8, http.MethodPost, "/cloud/video/proc-1/process", nil); r.Code != http.StatusNotFound {
		t.Fatalf("process foreign = %d, want 404", r.Code)
	}
	if r := env.asUID(testUID, http.MethodPost, "/cloud/video/ghost/reprocess", nil); r.Code != http.StatusNotFound {
		t.Fatalf("reprocess missing = %d, want 404", r.Code)
	}

	// First trigger: marks the row pending (and re-enables vectorizable) and
	// writes the durable outbox task with the tier-derived priority.
	proc := env.asUID(testUID, http.MethodPost, "/cloud/video/proc-1/process", nil)
	if proc.Code != http.StatusOK || proc.JSON["uploadUuid"] != "proc-1" {
		t.Fatalf("process = %d %s", proc.Code, string(proc.Body))
	}
	row, err := env.Files.GetByUUID(env.DB, "proc-1", testUID)
	if err != nil || row == nil {
		t.Fatalf("row after process: %v (err %v)", row, err)
	}
	if row.Vectorizable != true || row.VectorStatus == nil || *row.VectorStatus != "pending" {
		t.Fatalf("row after process = vectorizable %v status %v", row.Vectorizable, row.VectorStatus)
	}
	var task model.CloudVectorTask
	if err := env.DB.Where("upload_uuid = ?", "proc-1").First(&task).Error; err != nil {
		t.Fatalf("vector task after process: %v", err)
	}
	if task.Status != "pending_low" || task.UID != testUID || task.Attempts != 0 {
		t.Fatalf("vector task = %+v, want pending_low/free priority", task)
	}
	// Client status endpoint reflects the queued state.
	status := env.asUID(testUID, http.MethodGet, "/cloud/video/proc-1/status", nil)
	if status.Code != http.StatusOK || status.JSON["vector_status"] != "pending" || status.JSON["vectorChunkCount"] != float64(0) {
		t.Fatalf("status = %d %v", status.Code, status.JSON)
	}

	// Duplicate trigger while pending is rejected with 409 and no second task.
	if r := env.asUID(testUID, http.MethodPost, "/cloud/video/proc-1/process", nil); r.Code != http.StatusConflict || r.detail() != "该文件正在入库中，请等待完成后再试" {
		t.Fatalf("duplicate process = %d %q, want 409", r.Code, r.detail())
	}
	if r := env.asUID(testUID, http.MethodGet, "/cloud/video/proc-1/status", nil); r.Code != http.StatusOK || r.JSON["vector_status"] != "pending" {
		t.Fatalf("status after duplicate = %d %v", r.Code, r.JSON)
	}

	// Once the file is done, process answers the "already ingested" 409.
	if err := env.DB.Model(&model.CloudFile{}).Where("upload_uuid = ?", "proc-1").Updates(map[string]any{"vector_status": "done", "vector_chunk_count": 4}).Error; err != nil {
		t.Fatalf("mark done: %v", err)
	}
	if r := env.asUID(testUID, http.MethodPost, "/cloud/video/proc-1/process", nil); r.Code != http.StatusConflict || r.detail() != "该文件已入库，如需重新生成请使用「重新入库」" {
		t.Fatalf("process done file = %d %q, want 409", r.Code, r.detail())
	}
	status = env.asUID(testUID, http.MethodGet, "/cloud/video/proc-1/status", nil)
	if status.Code != http.StatusOK || status.JSON["vector_status"] != "done" || status.JSON["vectorChunkCount"] != float64(4) {
		t.Fatalf("status after done = %d %v", status.Code, status.JSON)
	}

	// Reprocess on a finished file re-arms it for a fresh run. Age the task row
	// past the 30s cooldown so the request is accepted deterministically.
	if err := env.DB.Model(&model.CloudVectorTask{}).Where("upload_uuid = ?", "proc-1").Update("updated_at", time.Now().UTC().Add(-time.Hour)).Error; err != nil {
		t.Fatalf("age task row: %v", err)
	}
	re := env.asUID(testUID, http.MethodPost, "/cloud/video/proc-1/reprocess", nil)
	if re.Code != http.StatusOK {
		t.Fatalf("reprocess = %d %s", re.Code, string(re.Body))
	}
	if re.JSON["uploadUuid"] != "proc-1" {
		t.Fatalf("reprocess response = %v", re.JSON)
	}
	if id, _ := re.JSON["taskId"].(string); !strings.HasPrefix(id, "proc-1:") {
		t.Fatalf("reprocess taskId = %q", id)
	}
	row, _ = env.Files.GetByUUID(env.DB, "proc-1", testUID)
	if row == nil || row.VectorStatus == nil || *row.VectorStatus != "pending" {
		t.Fatalf("row after reprocess = %+v", row)
	}
	// Immediately asking again is rejected as already in-flight.
	if r := env.asUID(testUID, http.MethodPost, "/cloud/video/proc-1/reprocess", nil); r.Code != http.StatusConflict || r.detail() != "该文件正在入库中，请等待完成后再试" {
		t.Fatalf("immediate reprocess = %d %q, want 409", r.Code, r.detail())
	}
	// Foreign owner cannot reprocess.
	if err := env.DB.Model(&model.CloudFile{}).Where("upload_uuid = ?", "proc-1").Update("vector_status", "failed").Error; err != nil {
		t.Fatalf("mark failed: %v", err)
	}
	if r := env.asUID(8, http.MethodPost, "/cloud/video/proc-1/reprocess", nil); r.Code != http.StatusNotFound {
		t.Fatalf("foreign reprocess = %d, want 404", r.Code)
	}
}

// TestUpdateVideoTagsPersists pins the fixed tags contract: PATCH
// /cloud/video/{uuid} with {"tags":[...]} stores a JSON array (model.StringList)
// instead of the GORM row-value assignment tags=(?,?) that MySQL rejected, and
// an explicit empty array clears the column to [] (not null / not "unchanged").
func TestUpdateVideoTagsPersists(t *testing.T) {
	env := newCloudEnv(t)
	env.seedFile(&model.CloudFile{UploadUUID: "tag-fixed", OriginalName: "t.txt", MimeType: "text/plain", Tags: model.StringList{"old"}})

	// Replace with a two-element list.
	r := env.asUID(testUID, http.MethodPatch, "/cloud/video/tag-fixed", `{"tags":["new1","new2"]}`)
	if r.Code != http.StatusOK {
		t.Fatalf("tags update = %d %s", r.Code, string(r.Body))
	}
	if got, ok := r.JSON["tags"].([]any); !ok || len(got) != 2 || got[0] != "new1" || got[1] != "new2" {
		t.Fatalf("update response tags = %v, want [new1 new2]", r.JSON["tags"])
	}
	// Persisted on the detail read and in the raw column as a JSON array.
	det := env.asUID(testUID, http.MethodGet, "/cloud/video/tag-fixed", nil)
	if det.Code != http.StatusOK {
		t.Fatalf("detail after tags update = %d %s", det.Code, string(det.Body))
	}
	if got, ok := det.JSON["tags"].([]any); !ok || len(got) != 2 || got[0] != "new1" || got[1] != "new2" {
		t.Fatalf("detail tags = %v, want [new1 new2]", det.JSON["tags"])
	}
	var raw string
	if err := env.DB.Raw("SELECT tags FROM cloud_files WHERE upload_uuid = ?", "tag-fixed").Scan(&raw).Error; err != nil {
		t.Fatalf("read raw tags: %v", err)
	}
	if raw != `["new1","new2"]` {
		t.Fatalf("stored tags column = %q, want JSON array [\"new1\",\"new2\"]", raw)
	}

	// Empty array explicitly clears tags to [] (still a JSON array, not null).
	clear := env.asUID(testUID, http.MethodPatch, "/cloud/video/tag-fixed", `{"tags":[]}`)
	if clear.Code != http.StatusOK {
		t.Fatalf("clear tags = %d %s", clear.Code, string(clear.Body))
	}
	got, ok := clear.JSON["tags"].([]any)
	if !ok || len(got) != 0 {
		t.Fatalf("cleared response tags = %v (present=%v), want empty array []", clear.JSON["tags"], ok)
	}
	det = env.asUID(testUID, http.MethodGet, "/cloud/video/tag-fixed", nil)
	got, ok = det.JSON["tags"].([]any)
	if !ok || len(got) != 0 {
		t.Fatalf("cleared detail tags = %v (present=%v), want []", det.JSON["tags"], ok)
	}
	if err := env.DB.Raw("SELECT tags FROM cloud_files WHERE upload_uuid = ?", "tag-fixed").Scan(&raw).Error; err != nil || raw != "[]" {
		t.Fatalf("stored cleared tags = %q (err %v), want []", raw, err)
	}

	// A later update that does not send tags leaves the cleared list untouched.
	keep := env.asUID(testUID, http.MethodPatch, "/cloud/video/tag-fixed", `{"title":" renamed "}`)
	if keep.Code != http.StatusOK || keep.JSON["title"] != " renamed " {
		t.Fatalf("title-only update = %d %v", keep.Code, keep.JSON)
	}
	if got, ok := keep.JSON["tags"].([]any); !ok || len(got) != 0 {
		t.Fatalf("tags changed by title-only patch: %v", keep.JSON["tags"])
	}

	// Set again after clearing (column accepts repeated replacements), including
	// non-ASCII tags.
	set := env.asUID(testUID, http.MethodPatch, "/cloud/video/tag-fixed", `{"tags":["研究","2026"]}`)
	if set.Code != http.StatusOK {
		t.Fatalf("re-set tags = %d %s", set.Code, string(set.Body))
	}
	if got, ok := set.JSON["tags"].([]any); !ok || len(got) != 2 || got[0] != "研究" || got[1] != "2026" {
		t.Fatalf("re-set tags = %v, want [研究 2026]", set.JSON["tags"])
	}
}

// TestUpdateVideoDBErrorIsNot404: a real storage failure on PATCH must surface
// as 500 (not the old misleading 404 "File not found"), while a genuinely
// missing file still reads 404 - including for an empty no-op patch body.
func TestUpdateVideoDBErrorIsNot404(t *testing.T) {
	env := newCloudEnv(t)
	env.seedFile(&model.CloudFile{UploadUUID: "db-err", OriginalName: "e.txt", MimeType: "text/plain"})

	// Missing file: both a real patch and an empty {} no-op patch are 404.
	for _, body := range []string{`{"title":"x"}`, `{}`} {
		if r := env.asUID(testUID, http.MethodPatch, "/cloud/video/ghost", body); r.Code != http.StatusNotFound || r.detail() != "File not found" {
			t.Fatalf("patch missing file with %s = %d %q, want 404 File not found", body, r.Code, r.detail())
		}
	}

	// Force a genuine DB failure: closing the pool makes UpdateMeta return an
	// infrastructure error instead of gorm.ErrRecordNotFound.
	sqlDB, err := env.DB.DB()
	if err != nil {
		t.Fatalf("sql handle: %v", err)
	}
	if err := sqlDB.Close(); err != nil {
		t.Fatalf("close sql db: %v", err)
	}
	r := env.asUID(testUID, http.MethodPatch, "/cloud/video/db-err", `{"title":"x"}`)
	if r.Code != http.StatusInternalServerError || r.detail() != "服务异常，请稍后重试" {
		t.Fatalf("patch with broken DB = %d %q, want 500 服务异常，请稍后重试", r.Code, r.detail())
	}
}
