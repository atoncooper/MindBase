package tests

// Folder tree CRUD through the real HTTP endpoints: create (root/child),
// tree assembly + per-folder file counts, rename/move (including cycle and
// self-parent rejection), and soft-delete with the non-empty guard and
// force=true subtree cascade into the trash.

import (
	"fmt"
	"net/http"
	"testing"

	"app-cloud/internal/model"
)

func folderNodeByID(items []any, id int64) map[string]any {
	for _, raw := range items {
		node, _ := raw.(map[string]any)
		if node["id"] == float64(id) {
			return node
		}
	}
	return nil
}

func folderNodeByName(items []any, name string) map[string]any {
	for _, raw := range items {
		node, _ := raw.(map[string]any)
		if node["name"] == name {
			return node
		}
	}
	return nil
}

func TestFoldersCRUDAndTreeHTTP(t *testing.T) {
	env := newCloudEnv(t)

	// ── create validation ──
	if r := env.asUID(testUID, http.MethodPost, "/cloud/folders", `{}`); r.Code != http.StatusUnprocessableEntity || r.detail() != "请求参数不合法" {
		t.Fatalf("missing name = %d %q, want 422", r.Code, r.detail())
	}
	if r := env.asUID(testUID, http.MethodPost, "/cloud/folders", `{"name":"orphan","parentId":99999}`); r.Code != http.StatusBadRequest || r.detail() != "父文件夹不存在" {
		t.Fatalf("missing parent = %d %q, want 400 父文件夹不存在", r.Code, r.detail())
	}

	// ── create a 3-level tree + a second root ──
	create := func(body string) int64 {
		t.Helper()
		r := env.asUID(testUID, http.MethodPost, "/cloud/folders", body)
		if r.Code != http.StatusCreated {
			t.Fatalf("create %s = %d %s", body, r.Code, string(r.Body))
		}
		id := int64(r.JSON["id"].(float64))
		if id <= 0 || r.JSON["name"] == "" || r.JSON["video_count"] != float64(0) {
			t.Fatalf("create response %s = %v", body, r.JSON)
		}
		return id
	}
	docs := create(`{"name":"Docs"}`)
	y2026 := create(fmt.Sprintf(`{"name":"2026","parentId":%d}`, docs))
	q4 := create(fmt.Sprintf(`{"name":"Q4","parentId":%d}`, y2026))
	other := create(`{"name":"Other"}`)

	// Two files in 2026 and one directly in Docs (plus a root file, which does
	// not count toward any folder).
	env.seedFile(&model.CloudFile{UploadUUID: "f-2026-a", OriginalName: "a.txt", MimeType: "text/plain", FileSize: 10, FolderID: &y2026})
	env.seedFile(&model.CloudFile{UploadUUID: "f-2026-b", OriginalName: "b.txt", MimeType: "text/plain", FileSize: 20, FolderID: &y2026})
	env.seedFile(&model.CloudFile{UploadUUID: "f-docs", OriginalName: "c.txt", MimeType: "text/plain", FileSize: 30, FolderID: &docs})
	env.seedFile(&model.CloudFile{UploadUUID: "f-root", OriginalName: "root.txt", MimeType: "text/plain", FileSize: 40})

	// ── tree assembly ──
	list := env.asUID(testUID, http.MethodGet, "/cloud/folders", nil)
	if list.Code != http.StatusOK {
		t.Fatalf("list folders = %d %s", list.Code, string(list.Body))
	}
	roots, _ := list.JSON["folders"].([]any)
	if len(roots) != 2 {
		t.Fatalf("root folders = %v, want 2", list.JSON["folders"])
	}
	docsNode := folderNodeByID(roots, docs)
	if docsNode == nil || docsNode["parent_id"] != nil || docsNode["name"] != "Docs" {
		t.Fatalf("docs node = %v", docsNode)
	}
	if docsNode["video_count"] != float64(1) {
		t.Fatalf("docs video_count = %v, want 1 (its direct file only)", docsNode["video_count"])
	}
	docsChildren, _ := docsNode["children"].([]any)
	if len(docsChildren) != 1 {
		t.Fatalf("docs children = %v, want 1", docsNode["children"])
	}
	yNode := folderNodeByID(docsChildren, y2026)
	if yNode == nil || yNode["parent_id"] != float64(docs) || yNode["video_count"] != float64(2) {
		t.Fatalf("2026 node = %v, want parent docs + video_count 2", yNode)
	}
	yChildren, _ := yNode["children"].([]any)
	if len(yChildren) != 1 || yChildren[0].(map[string]any)["id"] != float64(q4) || yChildren[0].(map[string]any)["name"] != "Q4" {
		t.Fatalf("2026 children = %v, want [Q4]", yNode["children"])
	}
	otherNode := folderNodeByID(roots, other)
	if otherNode == nil || len(otherNode["children"].([]any)) != 0 {
		t.Fatalf("other node = %v, want empty children []", otherNode)
	}
	// Other users never see these folders.
	foreign := env.asUID(8, http.MethodGet, "/cloud/folders", nil)
	if foreign.Code != http.StatusOK || len(foreign.JSON["folders"].([]any)) != 0 {
		t.Fatalf("foreign folders = %d %v, want []", foreign.Code, foreign.JSON)
	}

	// ── rename + move validation ──
	if r := env.asUID(testUID, http.MethodPatch, fmt.Sprintf("/cloud/folders/%d", docs), `{"name":"Renamed"}`); r.Code != http.StatusOK || r.JSON["name"] != "Renamed" || r.JSON["video_count"] != float64(1) {
		t.Fatalf("rename folder = %d %v", r.Code, r.JSON)
	}
	if r := env.asUID(testUID, http.MethodPatch, "/cloud/folders/not-a-number", `{"name":"x"}`); r.Code != http.StatusUnprocessableEntity || r.detail() != "路径参数不合法" {
		t.Fatalf("bad folder id = %d %q, want 422", r.Code, r.detail())
	}
	// An empty patch is a no-op that still reports the current folder.
	if r := env.asUID(testUID, http.MethodPatch, fmt.Sprintf("/cloud/folders/%d", docs), `{}`); r.Code != http.StatusOK || r.JSON["name"] != "Renamed" {
		t.Fatalf("empty update = %d %v, want 200 unchanged", r.Code, r.JSON)
	}
	if r := env.asUID(testUID, http.MethodPatch, fmt.Sprintf("/cloud/folders/%d", docs), fmt.Sprintf(`{"parentId":%d}`, docs)); r.Code != http.StatusBadRequest || r.detail() != "不能将文件夹移动到自己" {
		t.Fatalf("self parent = %d %q, want 400", r.Code, r.detail())
	}
	if r := env.asUID(testUID, http.MethodPatch, fmt.Sprintf("/cloud/folders/%d", docs), fmt.Sprintf(`{"parentId":%d}`, q4)); r.Code != http.StatusBadRequest || r.detail() != "不能将文件夹移动到其子文件夹中" {
		t.Fatalf("descendant parent = %d %q, want 400", r.Code, r.detail())
	}
	if r := env.asUID(testUID, http.MethodPatch, fmt.Sprintf("/cloud/folders/%d", docs), `{"parentId":99999}`); r.Code != http.StatusBadRequest || r.detail() != "目标文件夹不存在" {
		t.Fatalf("missing target parent = %d %q, want 400", r.Code, r.detail())
	}
	if r := env.asUID(testUID, http.MethodPatch, fmt.Sprintf("/cloud/folders/%d", docs), `{"parentId":"abc"}`); r.Code != http.StatusUnprocessableEntity || r.detail() != "parentId 不合法" {
		t.Fatalf("malformed parentId = %d %q, want 422", r.Code, r.detail())
	}
	if r := env.asUID(testUID, http.MethodPatch, "/cloud/folders/99999", `{"name":"x"}`); r.Code != http.StatusBadRequest || r.detail() != "文件夹不存在或已删除" {
		t.Fatalf("update missing folder = %d %q, want 400", r.Code, r.detail())
	}

	// Move Q4 (empty leaf) to root via explicit parentId:null; then under Other.
	if r := env.asUID(testUID, http.MethodPatch, fmt.Sprintf("/cloud/folders/%d", q4), `{"parentId":null}`); r.Code != http.StatusOK || r.JSON["parent_id"] != nil || r.JSON["name"] != "Q4" {
		t.Fatalf("move leaf to root = %d %v", r.Code, r.JSON)
	}
	if r := env.asUID(testUID, http.MethodPatch, fmt.Sprintf("/cloud/folders/%d", q4), fmt.Sprintf(`{"parentId":%d}`, other)); r.Code != http.StatusOK || r.JSON["parent_id"] != float64(other) {
		t.Fatalf("move leaf under other = %d %v", r.Code, r.JSON)
	}

	// ── delete guards ──
	if r := env.asUID(testUID, http.MethodDelete, fmt.Sprintf("/cloud/folders/%d", docs), nil); r.Code != http.StatusBadRequest || r.detail() != "文件夹非空，请先清空或使用 force=true 递归删除" {
		t.Fatalf("non-empty delete = %d %q, want 400", r.Code, r.detail())
	}
	if r := env.asUID(testUID, http.MethodDelete, fmt.Sprintf("/cloud/folders/%d", y2026), nil); r.Code != http.StatusBadRequest {
		t.Fatalf("non-empty child delete = %d %q, want 400", r.Code, r.detail())
	}
	if r := env.asUID(testUID, http.MethodDelete, "/cloud/folders/99999", nil); r.Code != http.StatusForbidden || r.detail() != "文件夹不存在" {
		t.Fatalf("missing delete = %d %q, want 403", r.Code, r.detail())
	}
	// Foreign owner cannot delete.
	if r := env.asUID(8, http.MethodDelete, fmt.Sprintf("/cloud/folders/%d", q4), nil); r.Code != http.StatusForbidden {
		t.Fatalf("foreign delete = %d %q, want 403", r.Code, r.detail())
	}
	// A leaf with a file directly inside is still non-empty.
	leafWithFile := create(`{"name":"LeafWithFile"}`)
	env.seedFile(&model.CloudFile{UploadUUID: "f-leaf", OriginalName: "leaf.txt", MimeType: "text/plain", FileSize: 5, FolderID: &leafWithFile})
	if r := env.asUID(testUID, http.MethodDelete, fmt.Sprintf("/cloud/folders/%d", leafWithFile), nil); r.Code != http.StatusBadRequest {
		t.Fatalf("leaf-with-file delete = %d %q, want 400", r.Code, r.detail())
	}

	// Empty leaf deletes without force.
	empty := create(`{"name":"Empty"}`)
	if r := env.asUID(testUID, http.MethodDelete, fmt.Sprintf("/cloud/folders/%d", empty), nil); r.Code != http.StatusOK || r.JSON["deleted"] != true || r.JSON["affectedFiles"] != float64(0) {
		t.Fatalf("empty leaf delete = %d %v", r.Code, r.JSON)
	}
	// Deleting the same folder again reads as not found.
	if r := env.asUID(testUID, http.MethodDelete, fmt.Sprintf("/cloud/folders/%d", empty), nil); r.Code != http.StatusForbidden {
		t.Fatalf("second delete = %d, want 403", r.Code)
	}

	// ── force delete subtree: folders soft-deleted, files land in trash ──
	q4ID := q4
	force := env.asUID(testUID, http.MethodDelete, fmt.Sprintf("/cloud/folders/%d?force=true", docs), nil)
	if force.Code != http.StatusOK || force.JSON["deleted"] != true || force.JSON["affectedFiles"] != float64(3) {
		t.Fatalf("force delete = %d %s", force.Code, string(force.Body))
	}
	// Remaining tree: Other (with Q4 moved under it) + LeafWithFile.
	list = env.asUID(testUID, http.MethodGet, "/cloud/folders", nil)
	roots, _ = list.JSON["folders"].([]any)
	if len(roots) != 2 || folderNodeByID(roots, docs) != nil || folderNodeByID(roots, other) == nil {
		t.Fatalf("tree after force delete = %v", list.JSON["folders"])
	}
	otherAfter := folderNodeByID(roots, other)
	if kids, _ := otherAfter["children"].([]any); len(kids) != 1 || kids[0].(map[string]any)["id"] != float64(q4ID) {
		t.Fatalf("Other children after force delete = %v, want [Q4]", otherAfter["children"])
	}
	// The three files of the deleted subtree are now in the trash; the root file
	// and the leaf file are untouched.
	trash := env.asUID(testUID, http.MethodGet, "/cloud/trash", nil)
	if trash.Code != http.StatusOK || trash.JSON["total"] != float64(3) {
		t.Fatalf("trash after force delete = %d %v, want 3 items", trash.Code, trash.JSON)
	}
	items, _ := trash.JSON["items"].([]any)
	seen := map[string]bool{}
	for _, raw := range items {
		item := raw.(map[string]any)
		seen[item["upload_uuid"].(string)] = true
		if item["deleted_at"] == nil || item["purge_at"] == nil {
			t.Fatalf("trash item %v missing deleted_at/purge_at", item)
		}
	}
	if !seen["f-2026-a"] || !seen["f-2026-b"] || !seen["f-docs"] || seen["f-root"] || seen["f-leaf"] {
		t.Fatalf("trash membership = %v", seen)
	}
}
