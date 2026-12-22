package tests

// Per-binding workspace includeSubfolders semantics, pinned after the fix:
// false selects only files directly inside the bound folder; true expands the
// whole recursive subtree. Mixed bindings in one workspace are independent.

import (
	"fmt"
	"net/http"
	"testing"

	"app-cloud/internal/model"
)

func TestWorkspaceIncludeSubfoldersSemantics(t *testing.T) {
	env := newCloudEnv(t)
	// Tree A: parentA (a-direct) -> childA (a-child).
	parentA := env.seedFolder(testUID, "ParentA", nil)
	childA := env.seedFolder(testUID, "ChildA", &parentA.ID)
	env.seedFile(&model.CloudFile{UploadUUID: "a-direct", OriginalName: "a-direct.txt", MimeType: "text/plain", FileSize: 10, FolderID: &parentA.ID, Vectorizable: true, VectorStatus: envStr("done"), VectorChunkCount: envInt(2)})
	env.seedFile(&model.CloudFile{UploadUUID: "a-child", OriginalName: "a-child.txt", MimeType: "text/plain", FileSize: 10, FolderID: &childA.ID, Vectorizable: true, VectorStatus: envStr("done"), VectorChunkCount: envInt(5)})
	// Tree B: parentB (b-direct) -> childB (b-child).
	parentB := env.seedFolder(testUID, "ParentB", nil)
	childB := env.seedFolder(testUID, "ChildB", &parentB.ID)
	env.seedFile(&model.CloudFile{UploadUUID: "b-direct", OriginalName: "b-direct.txt", MimeType: "text/plain", FileSize: 10, FolderID: &parentB.ID, Vectorizable: true, VectorStatus: envStr("done"), VectorChunkCount: envInt(3)})
	env.seedFile(&model.CloudFile{UploadUUID: "b-child", OriginalName: "b-child.txt", MimeType: "text/plain", FileSize: 10, FolderID: &childB.ID, Vectorizable: true, VectorStatus: envStr("done"), VectorChunkCount: envInt(4)})

	ws := env.asUID(testUID, http.MethodPost, "/workspaces", `{"name":"MixedScopes"}`)
	if ws.Code != http.StatusCreated {
		t.Fatalf("create ws = %d %s", ws.Code, string(ws.Body))
	}
	wsID := int64(ws.JSON["id"].(float64))
	bindPath := fmt.Sprintf("/workspaces/%d/bindings", wsID)
	filesPath := fmt.Sprintf("/workspaces/%d/files", wsID)
	nameSet := func() map[string]bool {
		t.Helper()
		r := env.asUID(testUID, http.MethodGet, filesPath, nil)
		if r.Code != http.StatusOK {
			t.Fatalf("workspace files = %d %s", r.Code, string(r.Body))
		}
		var items []map[string]any
		if err := jsonUnmarshal(r.Body, &items); err != nil {
			t.Fatalf("decode files: %v", err)
		}
		out := map[string]bool{}
		for _, it := range items {
			out[it["uploadUuid"].(string)] = true
		}
		return out
	}

	// 1. includeSubfolders=false: only the directly-bound folder file.
	bindOff := env.asUID(testUID, http.MethodPost, bindPath, fmt.Sprintf(`{"bindType":"folder","folderId":%d,"includeSubfolders":false}`, parentA.ID))
	if bindOff.Code != http.StatusOK {
		t.Fatalf("bind false = %d %s", bindOff.Code, string(bindOff.Body))
	}
	if bindOff.JSON["fileCount"] != float64(1) || bindOff.JSON["chunkCount"] != float64(2) {
		t.Fatalf("includeSubfolders=false: fileCount=%v chunkCount=%v, want 1/2 (a-direct only)", bindOff.JSON["fileCount"], bindOff.JSON["chunkCount"])
	}
	if bs := bindOff.JSON["bindings"].([]any); len(bs) != 1 || bs[0].(map[string]any)["includeSubfolders"] != false {
		t.Fatalf("binding flag not stored: %v", bindOff.JSON["bindings"])
	}
	if got := nameSet(); len(got) != 1 || !got["a-direct"] {
		t.Fatalf("includeSubfolders=false files = %v, want [a-direct] only (no descendant a-child)", got)
	}
	var offID int64
	if bs := bindOff.JSON["bindings"].([]any); len(bs) == 1 {
		offID = int64(bs[0].(map[string]any)["id"].(float64))
	}

	// 2. Add a second folder binding with includeSubfolders=true: it expands
	// its own subtree (b-direct + b-child) while the false binding stays direct.
	bindOn := env.asUID(testUID, http.MethodPost, bindPath, fmt.Sprintf(`{"bindType":"folder","folderId":%d,"includeSubfolders":true}`, parentB.ID))
	if bindOn.Code != http.StatusOK {
		t.Fatalf("bind true = %d %s", bindOn.Code, string(bindOn.Body))
	}
	if bindOn.JSON["fileCount"] != float64(3) || bindOn.JSON["chunkCount"] != float64(9) {
		t.Fatalf("mixed bindings: fileCount=%v chunkCount=%v, want 3/9 (a-direct + b-direct + b-child; not a-child)", bindOn.JSON["fileCount"], bindOn.JSON["chunkCount"])
	}
	if got := nameSet(); len(got) != 3 || !got["a-direct"] || !got["b-direct"] || !got["b-child"] || got["a-child"] {
		t.Fatalf("mixed binding files = %v, want a-direct + b-direct + b-child only", got)
	}

	// 3. Removing the false binding leaves only the recursive true subtree.
	if offID == 0 {
		t.Fatal("missing false-binding id")
	}
	rem := env.asUID(testUID, http.MethodDelete, fmt.Sprintf("%s/%d", bindPath, offID), nil)
	if rem.Code != http.StatusOK || rem.JSON["deleted"] != true {
		t.Fatalf("remove false binding = %d %s", rem.Code, string(rem.Body))
	}
	get := env.asUID(testUID, http.MethodGet, fmt.Sprintf("/workspaces/%d", wsID), nil)
	if get.Code != http.StatusOK || get.JSON["fileCount"] != float64(2) || get.JSON["chunkCount"] != float64(7) {
		t.Fatalf("after removing false binding: fileCount=%v chunkCount=%v, want 2/7 (b-direct + b-child)", get.JSON["fileCount"], get.JSON["chunkCount"])
	}
	if got := nameSet(); len(got) != 2 || !got["b-direct"] || !got["b-child"] {
		t.Fatalf("files after removing false binding = %v, want b-direct + b-child", got)
	}

	// 4. A fresh workspace binding the same parent with false again never
	// inherits another workspace recursive expansion.
	ws2 := env.asUID(testUID, http.MethodPost, "/workspaces", `{"name":"DirectOnly"}`)
	if ws2.Code != http.StatusCreated {
		t.Fatalf("create ws2 = %d %s", ws2.Code, string(ws2.Body))
	}
	ws2ID := int64(ws2.JSON["id"].(float64))
	bind2 := env.asUID(testUID, http.MethodPost, fmt.Sprintf("/workspaces/%d/bindings", ws2ID), fmt.Sprintf(`{"bindType":"folder","folderId":%d,"includeSubfolders":false}`, parentB.ID))
	if bind2.Code != http.StatusOK || bind2.JSON["fileCount"] != float64(1) || bind2.JSON["chunkCount"] != float64(3) {
		t.Fatalf("fresh false-only workspace = %d %v, want 1 file / 3 chunks (b-direct only)", bind2.Code, bind2.JSON)
	}
}
