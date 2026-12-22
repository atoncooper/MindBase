package tests

// RAG workspace endpoints (camelCase wire contract) through real HTTP: CRUD,
// binding validation/ownership, recursive folder expansion (includeSubfolders
// on/off), chunk/file counts, expanded files listing, binding removal and
// workspace soft delete.

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"

	"app-cloud/internal/model"
)

func TestWorkspacesCRUDBindingsAndFilesHTTP(t *testing.T) {
	env := newCloudEnv(t)

	// Owner folders (created through the real endpoints).
	f1Res := env.asUID(testUID, http.MethodPost, "/cloud/folders", `{"name":"WsFolder"}`)
	if f1Res.Code != http.StatusCreated {
		t.Fatalf("create f1 = %d %s", f1Res.Code, string(f1Res.Body))
	}
	f1 := int64(f1Res.JSON["id"].(float64))
	f2Res := env.asUID(testUID, http.MethodPost, "/cloud/folders", fmt.Sprintf(`{"name":"Child","parentId":%d}`, f1))
	if f2Res.Code != http.StatusCreated {
		t.Fatalf("create f2 = %d %s", f2Res.Code, string(f2Res.Body))
	}
	f2 := int64(f2Res.JSON["id"].(float64))
	foreignFolder := env.seedFolder(8, "ForeignFolder", nil)

	// Files: vectorizable files are expanded; non-vectorizable files are not.
	env.seedFile(&model.CloudFile{UploadUUID: "wf1", OriginalName: "wf1.txt", MimeType: "text/plain", FileSize: 10, FolderID: &f1, Vectorizable: true, VectorStatus: envStr("done"), VectorChunkCount: envInt(3)})
	env.seedFile(&model.CloudFile{UploadUUID: "wf2", OriginalName: "wf2.pdf", MimeType: "application/pdf", FileSize: 20, FolderID: &f2, Vectorizable: true, VectorStatus: envStr("pending"), VectorChunkCount: envInt(0)})
	env.seedFile(&model.CloudFile{UploadUUID: "wf3", OriginalName: "wf3.bin", MimeType: "application/octet-stream", FileSize: 30, FolderID: &f1, Vectorizable: false, VectorStatus: envStr("not_supported")})
	env.seedFile(&model.CloudFile{UploadUUID: "wf-root", OriginalName: "root.txt", MimeType: "text/plain", FileSize: 40, Vectorizable: true, VectorStatus: envStr("done"), VectorChunkCount: envInt(1)})
	env.seedFile(&model.CloudFile{UploadUUID: "wf-foreign", UID: 8, OriginalName: "foreign.txt", MimeType: "text/plain", FileSize: 50, Vectorizable: true, VectorStatus: envStr("done"), VectorChunkCount: envInt(9), FolderID: &foreignFolder.ID})

	// ── empty state + create validation ──
	list := env.asUID(testUID, http.MethodGet, "/workspaces", nil)
	if list.Code != http.StatusOK {
		t.Fatalf("empty workspace list = %d %s", list.Code, string(list.Body))
	}
	if arr, ok := list.JSON["workspaces"]; ok {
		_ = arr // the response is a bare JSON array, not an envelope
	}
	if !strings.HasPrefix(strings.TrimSpace(string(list.Body)), "[") || strings.TrimSpace(string(list.Body)) != "[]" {
		t.Fatalf("empty workspace list body = %s, want []", string(list.Body))
	}
	for _, tc := range []struct {
		body   string
		code   int
		detail string
	}{
		{`{}`, http.StatusBadRequest, "name 必填"},
		{`{"name":"   "}`, http.StatusBadRequest, "name 必填"},
		{`{`, http.StatusBadRequest, "name 必填"},
		{`{"name":"` + strings.Repeat("a", 201) + `"}`, http.StatusBadRequest, "name 长度须在 1-200 之间"},
	} {
		if r := env.asUID(testUID, http.MethodPost, "/workspaces", tc.body); r.Code != tc.code || r.detail() != tc.detail {
			t.Fatalf("create workspace %s = %d %q, want %d %q", tc.body, r.Code, r.detail(), tc.code, tc.detail)
		}
	}

	// ── create + read ──
	created := env.asUID(testUID, http.MethodPost, "/workspaces", `{"name":"Research","description":"my ws","icon":"book","color":"#ffffff"}`)
	if created.Code != http.StatusCreated {
		t.Fatalf("create workspace = %d %s", created.Code, string(created.Body))
	}
	wsID := int64(created.JSON["id"].(float64))
	if wsID <= 0 || created.JSON["name"] != "Research" || created.JSON["description"] != "my ws" || created.JSON["icon"] != "book" || created.JSON["color"] != "#ffffff" {
		t.Fatalf("created workspace = %v", created.JSON)
	}
	if created.JSON["fileCount"] != float64(0) || created.JSON["chunkCount"] != float64(0) {
		t.Fatalf("created workspace counts = %v", created.JSON)
	}
	if b, ok := created.JSON["bindings"].([]any); !ok || len(b) != 0 {
		t.Fatalf("created workspace bindings = %v, want []", created.JSON["bindings"])
	}
	if ca, _ := created.JSON["createdAt"].(string); ca == "" || strings.Contains(ca, "Z") {
		t.Fatalf("createdAt = %q, want non-empty naive-UTC isoformat", ca)
	}
	if ua, _ := created.JSON["updatedAt"].(string); ua == "" {
		t.Fatalf("updatedAt missing: %v", created.JSON)
	}
	for _, k := range []string{"fileCount", "chunkCount", "bindings", "createdAt", "updatedAt"} {
		if _, ok := created.JSON[k]; !ok {
			t.Fatalf("workspace wire shape missing camelCase key %q: %v", k, created.JSON)
		}
	}
	if _, ok := created.JSON["file_count"]; ok {
		t.Fatalf("workspace must not expose snake_case keys: %v", created.JSON)
	}

	list = env.asUID(testUID, http.MethodGet, "/workspaces", nil)
	if list.Code != http.StatusOK || len(list.JSON) != 0 {
		t.Fatalf("list is not a JSON array: %s", string(list.Body))
	}
	var wsList []map[string]any
	if err := jsonUnmarshal([]byte(string(list.Body)), &wsList); err != nil || len(wsList) != 1 || int64(wsList[0]["id"].(float64)) != wsID {
		t.Fatalf("workspace list = %s (err %v), want [%d]", string(list.Body), err, wsID)
	}
	// Other users do not see the workspace.
	if r := env.asUID(8, http.MethodGet, "/workspaces", nil); r.Code != http.StatusOK || strings.TrimSpace(string(r.Body)) != "[]" {
		t.Fatalf("foreign workspace list = %d %s, want []", r.Code, string(r.Body))
	}
	get := env.asUID(testUID, http.MethodGet, fmt.Sprintf("/workspaces/%d", wsID), nil)
	if get.Code != http.StatusOK || get.JSON["name"] != "Research" || get.JSON["description"] != "my ws" {
		t.Fatalf("get workspace = %d %v", get.Code, get.JSON)
	}
	for _, bad := range []string{"abc", "0", "-1"} {
		path := "/workspaces/" + bad
		if r := env.asUID(testUID, http.MethodGet, path, nil); r.Code != http.StatusBadRequest || r.detail() != "invalid workspace_id" {
			t.Fatalf("get workspace id %s = %d %q, want 400 invalid workspace_id", bad, r.Code, r.detail())
		}
		if r := env.asUID(testUID, http.MethodPatch, path, `{"name":"x"}`); r.Code != http.StatusBadRequest || r.detail() != "invalid workspace_id" {
			t.Fatalf("patch workspace id %s = %d %q, want 400", bad, r.Code, r.detail())
		}
		if r := env.asUID(testUID, http.MethodDelete, path, nil); r.Code != http.StatusBadRequest || r.detail() != "invalid workspace_id" {
			t.Fatalf("delete workspace id %s = %d %q, want 400", bad, r.Code, r.detail())
		}
	}
	if r := env.asUID(testUID, http.MethodGet, "/workspaces/99999", nil); r.Code != http.StatusNotFound || r.detail() != "工作区不存在" {
		t.Fatalf("missing workspace = %d %q, want 404", r.Code, r.detail())
	}
	if r := env.asUID(8, http.MethodGet, fmt.Sprintf("/workspaces/%d", wsID), nil); r.Code != http.StatusNotFound {
		t.Fatalf("foreign workspace = %d, want 404", r.Code)
	}

	// ── update ──
	if r := env.asUID(testUID, http.MethodPatch, fmt.Sprintf("/workspaces/%d", wsID), `{`); r.Code != http.StatusBadRequest || r.detail() != "请求体格式错误" {
		t.Fatalf("patch bad json = %d %q, want 400", r.Code, r.detail())
	}
	if r := env.asUID(8, http.MethodPatch, fmt.Sprintf("/workspaces/%d", wsID), `{"name":"Hijack"}`); r.Code != http.StatusNotFound {
		t.Fatalf("foreign patch = %d, want 404", r.Code)
	}
	if r := env.asUID(testUID, http.MethodPatch, "/workspaces/99999", `{"name":"x"}`); r.Code != http.StatusNotFound {
		t.Fatalf("patch missing = %d, want 404", r.Code)
	}
	upd := env.asUID(testUID, http.MethodPatch, fmt.Sprintf("/workspaces/%d", wsID), `{"name":"Renamed","description":"new desc","icon":"star","color":"#000000"}`)
	if upd.Code != http.StatusOK || upd.JSON["name"] != "Renamed" || upd.JSON["description"] != "new desc" || upd.JSON["icon"] != "star" || upd.JSON["color"] != "#000000" {
		t.Fatalf("patch workspace = %d %v", upd.Code, upd.JSON)
	}
	// Partial patch keeps untouched fields.
	partial := env.asUID(testUID, http.MethodPatch, fmt.Sprintf("/workspaces/%d", wsID), `{"name":"OnlyName"}`)
	if partial.Code != http.StatusOK || partial.JSON["name"] != "OnlyName" || partial.JSON["description"] != "new desc" || partial.JSON["icon"] != "star" {
		t.Fatalf("partial patch = %d %v", partial.Code, partial.JSON)
	}

	// ── binding validation ──
	bindPath := fmt.Sprintf("/workspaces/%d/bindings", wsID)
	for _, tc := range []struct {
		path   string
		body   string
		code   int
		detail string
	}{
		{"/workspaces/abc/bindings", `{"bindType":"file","uploadUuid":"wf-root"}`, http.StatusBadRequest, "invalid workspace_id"},
		{"/workspaces/99999/bindings", `{"bindType":"file","uploadUuid":"wf-root"}`, http.StatusNotFound, "工作区不存在"},
		{bindPath, `{`, http.StatusBadRequest, "请求体格式错误"},
		{bindPath, `{"bindType":"weird","folderId":1}`, http.StatusBadRequest, "bindType 必须是 folder 或 file"},
		{bindPath, `{"bindType":"folder"}`, http.StatusBadRequest, "folderId 必填"},
		{bindPath, `{"bindType":"folder","folderId":0}`, http.StatusBadRequest, "folderId 必填"},
		{bindPath, `{"bindType":"folder","folderId":99999}`, http.StatusForbidden, "文件夹不存在或不属于你"},
		{bindPath, fmt.Sprintf(`{"bindType":"folder","folderId":%d}`, foreignFolder.ID), http.StatusForbidden, "文件夹不存在或不属于你"},
		{bindPath, `{"bindType":"file"}`, http.StatusBadRequest, "uploadUuid 必填"},
		{bindPath, `{"bindType":"file","uploadUuid":"   "}`, http.StatusBadRequest, "uploadUuid 必填"},
		{bindPath, `{"bindType":"file","uploadUuid":"ghost"}`, http.StatusForbidden, "文件不存在或不属于你"},
		{bindPath, `{"bindType":"file","uploadUuid":"wf-foreign"}`, http.StatusForbidden, "文件不存在或不属于你"},
	} {
		if r := env.asUID(testUID, http.MethodPost, tc.path, tc.body); r.Code != tc.code || r.detail() != tc.detail {
			t.Fatalf("bind %s %s = %d %q, want %d %q", tc.path, tc.body, r.Code, r.detail(), tc.code, tc.detail)
		}
	}
	// Foreign user cannot bind to someone else workspace.
	if r := env.asUID(8, http.MethodPost, bindPath, `{"bindType":"file","uploadUuid":"wf-foreign"}`); r.Code != http.StatusNotFound {
		t.Fatalf("foreign bind = %d, want 404", r.Code)
	}

	// ── bind folder f1 (default includeSubfolders=true): expands wf1 + wf2 ──
	bind1 := env.asUID(testUID, http.MethodPost, bindPath, fmt.Sprintf(`{"bindType":"folder","folderId":%d}`, f1))
	if bind1.Code != http.StatusOK {
		t.Fatalf("bind folder = %d %s", bind1.Code, string(bind1.Body))
	}
	if bind1.JSON["fileCount"] != float64(2) || bind1.JSON["chunkCount"] != float64(3) {
		t.Fatalf("after folder bind: fileCount=%v chunkCount=%v, want 2/3", bind1.JSON["fileCount"], bind1.JSON["chunkCount"])
	}
	bindings, _ := bind1.JSON["bindings"].([]any)
	if len(bindings) != 1 {
		t.Fatalf("bindings = %v, want 1", bind1.JSON["bindings"])
	}
	b1 := bindings[0].(map[string]any)
	if b1["bindType"] != "folder" || b1["folderId"] != float64(f1) || b1["includeSubfolders"] != true || b1["folderName"] != nil || b1["uploadUuid"] != nil || b1["fileName"] != nil {
		t.Fatalf("folder binding = %v", b1)
	}
	binding1ID := int64(b1["id"].(float64))

	files := env.asUID(testUID, http.MethodGet, fmt.Sprintf("/workspaces/%d/files", wsID), nil)
	if files.Code != http.StatusOK {
		t.Fatalf("workspace files = %d %s", files.Code, string(files.Body))
	}
	var fileItems []map[string]any
	if err := jsonUnmarshal(files.Body, &fileItems); err != nil || len(fileItems) != 2 {
		t.Fatalf("workspace files = %s (err %v), want 2 items", string(files.Body), err)
	}
	byUUID := map[string]map[string]any{}
	for _, it := range fileItems {
		byUUID[it["uploadUuid"].(string)] = it
	}
	if it := byUUID["wf1"]; it == nil || it["originalName"] != "wf1.txt" || it["mimeType"] != "text/plain" || it["vectorizable"] != true || it["vectorStatus"] != "done" || it["vectorChunkCount"] != float64(3) {
		t.Fatalf("wf1 item = %v", it)
	}
	if it := byUUID["wf2"]; it == nil || it["vectorStatus"] != "pending" || it["vectorChunkCount"] != float64(0) {
		t.Fatalf("wf2 item = %v", it)
	}
	if _, leaked := byUUID["wf3"]; leaked {
		t.Fatal("non-vectorizable wf3 must not be expanded")
	}
	if _, leaked := byUUID["wf-root"]; leaked {
		t.Fatal("unbound root file must not be expanded")
	}
	// A non-existent workspace files listing is 404; foreign is 404.
	if r := env.asUID(testUID, http.MethodGet, "/workspaces/99999/files", nil); r.Code != http.StatusNotFound {
		t.Fatalf("missing workspace files = %d, want 404", r.Code)
	}
	if r := env.asUID(8, http.MethodGet, fmt.Sprintf("/workspaces/%d/files", wsID), nil); r.Code != http.StatusNotFound {
		t.Fatalf("foreign workspace files = %d, want 404", r.Code)
	}

	// ── bind a single file: adds wf-root (1 chunk) ──
	bind2 := env.asUID(testUID, http.MethodPost, bindPath, `{"bindType":"file","uploadUuid":"wf-root"}`)
	if bind2.Code != http.StatusOK || bind2.JSON["fileCount"] != float64(3) || bind2.JSON["chunkCount"] != float64(4) {
		t.Fatalf("after file bind = %d %v, want 3 files / 4 chunks", bind2.Code, bind2.JSON)
	}
	bindings, _ = bind2.JSON["bindings"].([]any)
	if len(bindings) != 2 {
		t.Fatalf("bindings after file bind = %v, want 2", bind2.JSON["bindings"])
	}
	var fileBinding map[string]any
	for _, raw := range bindings {
		b := raw.(map[string]any)
		if b["bindType"] == "file" {
			fileBinding = b
		}
	}
	if fileBinding == nil || fileBinding["uploadUuid"] != "wf-root" || fileBinding["includeSubfolders"] != true || fileBinding["folderId"] != nil {
		t.Fatalf("file binding = %v", fileBinding)
	}
	fileBindingID := int64(fileBinding["id"].(float64))

	// ── remove folder binding: only the file binding remains ──
	if r := env.asUID(testUID, http.MethodDelete, fmt.Sprintf("/workspaces/%d/bindings/abc", wsID), nil); r.Code != http.StatusBadRequest || r.detail() != "invalid binding_id" {
		t.Fatalf("bad binding id = %d %q, want 400", r.Code, r.detail())
	}
	if r := env.asUID(testUID, http.MethodDelete, fmt.Sprintf("/workspaces/%d/bindings/99999", wsID), nil); r.Code != http.StatusNotFound || r.detail() != "绑定不存在" {
		t.Fatalf("missing binding = %d %q, want 404", r.Code, r.detail())
	}
	if r := env.asUID(8, http.MethodDelete, fmt.Sprintf("/workspaces/%d/bindings/%d", wsID, binding1ID), nil); r.Code != http.StatusNotFound || r.detail() != "绑定不存在" {
		t.Fatalf("foreign remove binding = %d %q, want 404", r.Code, r.detail())
	}
	rem := env.asUID(testUID, http.MethodDelete, fmt.Sprintf("/workspaces/%d/bindings/%d", wsID, binding1ID), nil)
	if rem.Code != http.StatusOK || rem.JSON["deleted"] != true {
		t.Fatalf("remove folder binding = %d %s", rem.Code, string(rem.Body))
	}
	get = env.asUID(testUID, http.MethodGet, fmt.Sprintf("/workspaces/%d", wsID), nil)
	if get.Code != http.StatusOK || get.JSON["fileCount"] != float64(1) || get.JSON["chunkCount"] != float64(1) || len(get.JSON["bindings"].([]any)) != 1 {
		t.Fatalf("after removing folder binding = %d %v, want 1 file / 1 chunk / 1 binding", get.Code, get.JSON)
	}

	// ── bind non-vectorizable wf3: stored binding, no expansion effect ──
	bind3 := env.asUID(testUID, http.MethodPost, bindPath, `{"bindType":"file","uploadUuid":"wf3"}`)
	if bind3.Code != http.StatusOK || bind3.JSON["fileCount"] != float64(1) || bind3.JSON["chunkCount"] != float64(1) || len(bind3.JSON["bindings"].([]any)) != 2 {
		t.Fatalf("bind non-vectorizable = %d %v", bind3.Code, bind3.JSON)
	}

	// ── a second workspace with an explicit includeSubfolders=true binding ──
	ws2 := env.asUID(testUID, http.MethodPost, "/workspaces", `{"name":"WithSub"}`)
	if ws2.Code != http.StatusCreated {
		t.Fatalf("create ws2 = %d %s", ws2.Code, string(ws2.Body))
	}
	ws2ID := int64(ws2.JSON["id"].(float64))
	bindWithSub := env.asUID(testUID, http.MethodPost, fmt.Sprintf("/workspaces/%d/bindings", ws2ID), fmt.Sprintf(`{"bindType":"folder","folderId":%d,"includeSubfolders":true}`, f1))
	if bindWithSub.Code != http.StatusOK || bindWithSub.JSON["fileCount"] != float64(2) || bindWithSub.JSON["chunkCount"] != float64(3) {
		t.Fatalf("bind includeSubfolders=true = %d %v, want 2 files / 3 chunks (wf1 + wf2)", bindWithSub.Code, bindWithSub.JSON)
	}
	if bs := bindWithSub.JSON["bindings"].([]any); len(bs) != 1 || bs[0].(map[string]any)["includeSubfolders"] != true {
		t.Fatalf("includeSubfolders=true binding = %v", bindWithSub.JSON["bindings"])
	}
	files2 := env.asUID(testUID, http.MethodGet, fmt.Sprintf("/workspaces/%d/files", ws2ID), nil)
	var items2 []map[string]any
	if err := jsonUnmarshal(files2.Body, &items2); err != nil || len(items2) != 2 {
		t.Fatalf("includeSubfolders=true files = %s, want 2 items", string(files2.Body))
	}
	got2 := map[string]bool{}
	for _, it := range items2 {
		got2[it["uploadUuid"].(string)] = true
	}
	if !got2["wf1"] || !got2["wf2"] || len(got2) != 2 {
		t.Fatalf("includeSubfolders=true files = %v, want wf1 + wf2", got2)
	}

	// ── soft delete: workspace + bindings gone; foreign delete is 404 ──
	if r := env.asUID(8, http.MethodDelete, fmt.Sprintf("/workspaces/%d", wsID), nil); r.Code != http.StatusNotFound {
		t.Fatalf("foreign delete = %d, want 404", r.Code)
	}
	del := env.asUID(testUID, http.MethodDelete, fmt.Sprintf("/workspaces/%d", wsID), nil)
	if del.Code != http.StatusOK || del.JSON["deleted"] != true {
		t.Fatalf("delete workspace = %d %s", del.Code, string(del.Body))
	}
	if r := env.asUID(testUID, http.MethodDelete, fmt.Sprintf("/workspaces/%d", wsID), nil); r.Code != http.StatusNotFound {
		t.Fatalf("second delete = %d, want 404", r.Code)
	}
	if r := env.asUID(testUID, http.MethodGet, fmt.Sprintf("/workspaces/%d", wsID), nil); r.Code != http.StatusNotFound {
		t.Fatalf("get after delete = %d, want 404", r.Code)
	}
	var bindingRows int64
	if err := env.DB.Model(&model.WorkspaceBinding{}).Where("workspace_id = ?", wsID).Count(&bindingRows).Error; err != nil || bindingRows != 0 {
		t.Fatalf("bindings after workspace delete = %d (err %v), want 0", bindingRows, err)
	}
	list = env.asUID(testUID, http.MethodGet, "/workspaces", nil)
	if err := jsonUnmarshal(list.Body, &wsList); err != nil || len(wsList) != 1 || int64(wsList[0]["id"].(float64)) != ws2ID {
		t.Fatalf("workspace list after delete = %s, want [%d]", string(list.Body), ws2ID)
	}
	// The remaining workspace still expands its two folder files.
	remFiles := env.asUID(testUID, http.MethodGet, fmt.Sprintf("/workspaces/%d/files", ws2ID), nil)
	var remItems []map[string]any
	if err := jsonUnmarshal(remFiles.Body, &remItems); err != nil || len(remItems) != 2 {
		t.Fatalf("remaining workspace files = %s, want 2 items", string(remFiles.Body))
	}
	_ = fileBindingID
}

// jsonUnmarshal is a tiny decoder shim for the bare-array workspace responses.
func jsonUnmarshal(data []byte, v any) error { return json.Unmarshal(data, v) }
