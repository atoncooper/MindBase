package tests

// "Save to my drive" references through real HTTP: saving a file share (with
// extraction code), idempotent re-save, destination folder validation, listing
// by folder with live source names, presigned raw access, delete, and the
// uniform 404「引用已失效」when the source share or file disappears. Also the
// folder-share save that mirrors the shared subtree into the saver drive.

import (
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"app-cloud/internal/model"
)

func TestRefsSaveListRawDeleteHTTP(t *testing.T) {
	env := newCloudEnv(t)
	const sharer = int64(9)
	const saver = int64(7)

	// Source files owned by the sharer.
	txtBody := "ref content here"
	srcTxt := env.seedFile(&model.CloudFile{UID: sharer, UploadUUID: "ref-src", OriginalName: "ref-src.txt", MimeType: "text/plain", FileSize: int64(len(txtBody))})
	env.S3.put(srcTxt.ObjectKey, []byte(txtBody), "text/plain", time.Now().UTC())
	srcPdf := env.seedFile(&model.CloudFile{UID: sharer, UploadUUID: "ref-pdf", OriginalName: "ref-pdf.pdf", MimeType: "application/pdf", FileSize: 2048})
	env.seedFile(&model.CloudFile{UID: sharer, UploadUUID: "ref-doc", OriginalName: "ref-doc.txt", MimeType: "text/plain", FileSize: 12})

	// Shares created by the sharer through the real endpoints.
	share1 := env.asUID(sharer, http.MethodPost, "/cloud/video/ref-src/share", `{"legalAck":true,"contentReviewAck":true,"code":"R123"}`)
	if share1.Code != http.StatusCreated {
		t.Fatalf("create share1 = %d %s", share1.Code, string(share1.Body))
	}
	token1, shareID1 := shareToken(t, share1), int64(share1.JSON["id"].(float64))
	share2 := env.asUID(sharer, http.MethodPost, "/cloud/video/ref-pdf/share", `{"legalAck":true,"contentReviewAck":true}`)
	if share2.Code != http.StatusCreated {
		t.Fatalf("create share2 = %d %s", share2.Code, string(share2.Body))
	}
	token2, shareID2 := shareToken(t, share2), int64(share2.JSON["id"].(float64))
	share3 := env.asUID(sharer, http.MethodPost, "/cloud/video/ref-doc/share", `{"legalAck":true,"contentReviewAck":true}`)
	if share3.Code != http.StatusCreated {
		t.Fatalf("create share3 = %d %s", share3.Code, string(share3.Body))
	}
	token3 := shareToken(t, share3)

	// Saver destination folder.
	folderRes := env.asUID(saver, http.MethodPost, "/cloud/folders", `{"name":"Saved"}`)
	if folderRes.Code != http.StatusCreated {
		t.Fatalf("create saver folder = %d %s", folderRes.Code, string(folderRes.Body))
	}
	savedFolder := int64(folderRes.JSON["id"].(float64))

	// ── validation ──
	if r := env.asUID(saver, http.MethodPost, "/cloud/refs", `{}`); r.Code != http.StatusUnprocessableEntity || r.detail() != "参数不合法" {
		t.Fatalf("save ref empty body = %d %q, want 422", r.Code, r.detail())
	}
	if r := env.asUID(saver, http.MethodPost, "/cloud/refs", `{"token":"no-such-token"}`); r.Code != http.StatusNotFound || r.detail() != "分享不存在或已失效" {
		t.Fatalf("save ref unknown token = %d %q, want 404", r.Code, r.detail())
	}
	if r := env.asUID(saver, http.MethodPost, "/cloud/refs", fmt.Sprintf(`{"token":%q}`, token1)); r.Code != http.StatusUnauthorized || r.detail() != "此分享需要提取码" {
		t.Fatalf("save ref without code = %d %q, want 401", r.Code, r.detail())
	}
	if r := env.asUID(saver, http.MethodPost, "/cloud/refs", fmt.Sprintf(`{"token":%q,"code":"BAD1"}`, token1)); r.Code != http.StatusForbidden || r.detail() != "提取码不正确" {
		t.Fatalf("save ref wrong code = %d %q, want 403", r.Code, r.detail())
	}
	if r := env.asUID(saver, http.MethodPost, "/cloud/refs", fmt.Sprintf(`{"token":%q,"targetFolderId":99999}`, token2)); r.Code != http.StatusBadRequest || r.detail() != "目标文件夹不存在" {
		t.Fatalf("save ref missing dest = %d %q, want 400", r.Code, r.detail())
	}
	if r := env.asUID(8, http.MethodPost, "/cloud/refs", fmt.Sprintf(`{"token":%q,"targetFolderId":%d}`, token2, savedFolder)); r.Code != http.StatusBadRequest || r.detail() != "目标文件夹不存在" {
		t.Fatalf("save ref foreign dest = %d %q, want 400", r.Code, r.detail())
	}

	// ── save: root ref with extraction code ──
	save1 := env.asUID(saver, http.MethodPost, "/cloud/refs", fmt.Sprintf(`{"token":%q,"code":"r-123"}`, token1))
	if save1.Code != http.StatusOK || save1.JSON["saved"] != float64(1) {
		t.Fatalf("save ref1 = %d %s", save1.Code, string(save1.Body))
	}
	if _, hasRoot := save1.JSON["rootFolderId"]; hasRoot {
		t.Fatalf("file-share save must omit rootFolderId: %v", save1.JSON)
	}
	var refs []model.CloudRef
	if err := env.DB.Where("uid = ? AND share_id = ?", saver, shareID1).Find(&refs).Error; err != nil || len(refs) != 1 {
		t.Fatalf("ref1 rows = %v (err %v)", refs, err)
	}
	ref1 := refs[0]
	if ref1.SourceFileID != srcTxt.ID || ref1.SourceUID != sharer || ref1.SourceUploadUUID != "ref-src" || ref1.Name != "ref-src.txt" || ref1.FileSize != int64(len(txtBody)) || ref1.MimeType != "text/plain" || ref1.FolderID != nil || ref1.Status != "alive" {
		t.Fatalf("ref1 row = %+v", ref1)
	}
	// Idempotent re-save of the same share/file does not duplicate the row.
	if r := env.asUID(saver, http.MethodPost, "/cloud/refs", fmt.Sprintf(`{"token":%q,"code":"R123"}`, token1)); r.Code != http.StatusOK || r.JSON["saved"] != float64(0) {
		t.Fatalf("idempotent re-save = %d %s", r.Code, string(r.Body))
	}

	// ── save: PDF ref into a destination folder; doc ref at root ──
	save2 := env.asUID(saver, http.MethodPost, "/cloud/refs", fmt.Sprintf(`{"token":%q,"targetFolderId":%d}`, token2, savedFolder))
	if save2.Code != http.StatusOK || save2.JSON["saved"] != float64(1) {
		t.Fatalf("save ref2 = %d %s", save2.Code, string(save2.Body))
	}
	var ref2 model.CloudRef
	if err := env.DB.Where("uid = ? AND share_id = ?", saver, shareID2).First(&ref2).Error; err != nil {
		t.Fatalf("load ref2: %v", err)
	}
	if ref2.FolderID == nil || *ref2.FolderID != savedFolder || ref2.SourceFileID != srcPdf.ID || ref2.Name != "ref-pdf.pdf" {
		t.Fatalf("ref2 row = %+v", ref2)
	}
	save3 := env.asUID(saver, http.MethodPost, "/cloud/refs", fmt.Sprintf(`{"token":%q}`, token3))
	if save3.Code != http.StatusOK || save3.JSON["saved"] != float64(1) {
		t.Fatalf("save ref3 = %d %s", save3.Code, string(save3.Body))
	}
	var ref3 model.CloudRef
	if err := env.DB.Where("uid = ? AND source_upload_uuid = ?", saver, "ref-doc").First(&ref3).Error; err != nil {
		t.Fatalf("load ref3: %v", err)
	}

	// ── list by folder (root vs saved folder), live source names ──
	rootList := env.asUID(saver, http.MethodGet, "/cloud/refs", nil)
	if rootList.Code != http.StatusOK || rootList.JSON["total"] != float64(2) {
		t.Fatalf("root refs = %d %s", rootList.Code, string(rootList.Body))
	}
	items, _ := rootList.JSON["refs"].([]any)
	if len(items) != 2 {
		t.Fatalf("root refs items = %v, want 2", rootList.JSON["refs"])
	}
	found := map[int64]map[string]any{}
	for _, raw := range items {
		it := raw.(map[string]any)
		found[int64(it["id"].(float64))] = it
	}
	if it := found[ref1.ID]; it == nil || it["name"] != "ref-src.txt" || it["sourceUploadUuid"] != "ref-src" || it["sourceName"] != "ref-src.txt" || it["folderId"] != nil || it["status"] != "alive" || it["shareId"] != float64(shareID1) || it["isRef"] != true || it["createdAt"] == nil || it["size"] != float64(len(txtBody)) || it["mimeType"] != "text/plain" {
		t.Fatalf("ref1 list item = %v", it)
	}
	if it := found[ref3.ID]; it == nil || it["name"] != "ref-doc.txt" || it["sourceUploadUuid"] != "ref-doc" {
		t.Fatalf("ref3 list item = %v", it)
	}
	if _, inRoot := found[ref2.ID]; inRoot {
		t.Fatal("ref2 (in Saved folder) must not appear in the root listing")
	}
	folderList := env.asUID(saver, http.MethodGet, fmt.Sprintf("/cloud/refs?folderId=%d", savedFolder), nil)
	if folderList.Code != http.StatusOK || folderList.JSON["total"] != float64(1) {
		t.Fatalf("folder refs = %d %s", folderList.Code, string(folderList.Body))
	}
	if it := folderList.JSON["refs"].([]any)[0].(map[string]any); int64(it["id"].(float64)) != ref2.ID || it["folderId"] != float64(savedFolder) || it["name"] != "ref-pdf.pdf" {
		t.Fatalf("folder ref item = %v", it)
	}
	for _, badQ := range []string{"abc", "0", "-3"} {
		if r := env.asUID(saver, http.MethodGet, "/cloud/refs?folderId="+badQ, nil); r.Code != http.StatusUnprocessableEntity || r.detail() != "folderId 不合法" {
			t.Fatalf("bad folderId %s = %d %q, want 422", badQ, r.Code, r.detail())
		}
	}
	// Other users never see these refs.
	if r := env.asUID(8, http.MethodGet, "/cloud/refs", nil); r.Code != http.StatusOK || r.JSON["total"] != float64(0) {
		t.Fatalf("foreign ref list = %d %v, want empty", r.Code, r.JSON)
	}

	// The sharer renames the source: list shows the LIVE name, snapshot stays.
	if r := env.asUID(sharer, http.MethodPatch, "/cloud/video/ref-src", `{"originalName":"renamed-src.txt"}`); r.Code != http.StatusOK {
		t.Fatalf("rename source = %d %s", r.Code, string(r.Body))
	}
	rootList = env.asUID(saver, http.MethodGet, "/cloud/refs", nil)
	found = map[int64]map[string]any{}
	for _, raw := range rootList.JSON["refs"].([]any) {
		it := raw.(map[string]any)
		found[int64(it["id"].(float64))] = it
	}
	if it := found[ref1.ID]; it == nil || it["sourceName"] != "renamed-src.txt" || it["name"] != "ref-src.txt" {
		t.Fatalf("live source name = %v, want sourceName renamed-src.txt / snapshot name ref-src.txt", it)
	}

	// ── raw access: presigned URL over the ORIGINAL object ──
	raw1 := env.asUID(saver, http.MethodGet, fmt.Sprintf("/cloud/refs/%d/raw", ref1.ID), nil)
	if raw1.Code != http.StatusOK {
		t.Fatalf("raw ref1 = %d %s", raw1.Code, string(raw1.Body))
	}
	if raw1.JSON["viewMode"] != "text" || raw1.JSON["mimeType"] != "text/plain" || raw1.JSON["fileName"] != "renamed-src.txt" || raw1.JSON["fileSize"] != float64(len(txtBody)) || raw1.JSON["expiresIn"] != float64(900) {
		t.Fatalf("raw ref1 payload = %v", raw1.JSON)
	}
	if u, _ := raw1.JSON["url"].(string); !strings.HasPrefix(u, "/minio-proxy/cloud-test/"+srcTxt.ObjectKey+"?") || !strings.Contains(u, "response-content-disposition=") || !strings.Contains(u, "attachment") {
		t.Fatalf("raw ref1 url = %q", u)
	}
	raw2 := env.asUID(saver, http.MethodGet, fmt.Sprintf("/cloud/refs/%d/raw", ref2.ID), nil)
	if raw2.Code != http.StatusOK || raw2.JSON["viewMode"] != "pdf" || raw2.JSON["mimeType"] != "application/pdf" || raw2.JSON["fileName"] != "ref-pdf.pdf" {
		t.Fatalf("raw ref2 = %d %v", raw2.Code, raw2.JSON)
	}
	if u, _ := raw2.JSON["url"].(string); !strings.Contains(u, "response-content-type=application%2Fpdf") || strings.Contains(u, "response-content-disposition") {
		t.Fatalf("raw ref2 pdf preview url = %q", u)
	}
	raw2dl := env.asUID(saver, http.MethodGet, fmt.Sprintf("/cloud/refs/%d/raw?download=1", ref2.ID), nil)
	if raw2dl.Code != http.StatusOK || !strings.Contains(raw2dl.JSON["url"].(string), "response-content-disposition=") {
		t.Fatalf("raw ref2 download = %d %v", raw2dl.Code, raw2dl.JSON)
	}
	// Bad ids / foreign access.
	if r := env.asUID(saver, http.MethodGet, "/cloud/refs/abc/raw", nil); r.Code != http.StatusUnprocessableEntity || r.detail() != "ref_id 不合法" {
		t.Fatalf("raw bad id = %d %q, want 422", r.Code, r.detail())
	}
	if r := env.asUID(saver, http.MethodGet, "/cloud/refs/99999/raw", nil); r.Code != http.StatusNotFound || r.detail() != "引用不存在" {
		t.Fatalf("raw missing ref = %d %q, want 404", r.Code, r.detail())
	}
	if r := env.asUID(8, http.MethodGet, fmt.Sprintf("/cloud/refs/%d/raw", ref1.ID), nil); r.Code != http.StatusNotFound || r.detail() != "引用不存在" {
		t.Fatalf("raw foreign ref = %d %q, want 404", r.Code, r.detail())
	}
	if r := env.asUID(8, http.MethodDelete, fmt.Sprintf("/cloud/refs/%d", ref1.ID), nil); r.Code != http.StatusNotFound || r.detail() != "引用不存在" {
		t.Fatalf("delete foreign ref = %d %q, want 404", r.Code, r.detail())
	}

	// ── delete ref: only the ref row goes; source file untouched ──
	del := env.asUID(saver, http.MethodDelete, fmt.Sprintf("/cloud/refs/%d", ref1.ID), nil)
	if del.Code != http.StatusOK || del.JSON["deleted"] != true {
		t.Fatalf("delete ref1 = %d %s", del.Code, string(del.Body))
	}
	if r := env.asUID(saver, http.MethodGet, fmt.Sprintf("/cloud/refs/%d/raw", ref1.ID), nil); r.Code != http.StatusNotFound || r.detail() != "引用不存在" {
		t.Fatalf("raw deleted ref = %d %q, want 404", r.Code, r.detail())
	}
	if r := env.asUID(saver, http.MethodDelete, fmt.Sprintf("/cloud/refs/%d", ref1.ID), nil); r.Code != http.StatusNotFound {
		t.Fatalf("second delete ref = %d, want 404", r.Code)
	}
	if r := env.asUID(sharer, http.MethodGet, "/cloud/video/ref-src", nil); r.Code != http.StatusOK {
		t.Fatalf("deleting a ref must not touch the source file: %d", r.Code)
	}
	if r := env.asUID(saver, http.MethodGet, "/cloud/refs", nil); r.Code != http.StatusOK || r.JSON["total"] != float64(1) {
		t.Fatalf("root refs after delete = %d %v, want 1 (ref3)", r.Code, r.JSON)
	}

	// ── source share revoked → ref reads 404「引用已失效」and is flipped dead ──
	if r := env.asUID(sharer, http.MethodDelete, fmt.Sprintf("/cloud/shares/%d", shareID2), nil); r.Code != http.StatusOK {
		t.Fatalf("revoke share2 = %d", r.Code)
	}
	if r := env.asUID(saver, http.MethodGet, fmt.Sprintf("/cloud/refs/%d/raw", ref2.ID), nil); r.Code != http.StatusNotFound || r.detail() != "引用已失效" {
		t.Fatalf("raw ref2 after share revoke = %d %q, want 404 引用已失效", r.Code, r.detail())
	}
	var ref2After model.CloudRef
	if err := env.DB.First(&ref2After, ref2.ID).Error; err != nil || ref2After.Status != "dead" {
		t.Fatalf("ref2 status after share revoke = %q (err %v), want dead", ref2After.Status, err)
	}
	if r := env.asUID(saver, http.MethodGet, fmt.Sprintf("/cloud/refs/%d/raw", ref2.ID), nil); r.Code != http.StatusNotFound || r.detail() != "引用已失效" {
		t.Fatalf("second raw ref2 = %d %q, want 404 引用已失效", r.Code, r.detail())
	}
	if r := env.asUID(saver, http.MethodGet, fmt.Sprintf("/cloud/refs?folderId=%d", savedFolder), nil); r.Code != http.StatusOK || r.JSON["total"] != float64(0) {
		t.Fatalf("dead ref listed in folder = %d %v, want 0 alive", r.Code, r.JSON)
	}
	if r := env.asUID(saver, http.MethodPost, "/cloud/refs", fmt.Sprintf(`{"token":%q}`, token2)); r.Code != http.StatusNotFound {
		t.Fatalf("re-save revoked share = %d, want 404", r.Code)
	}

	// ── source file trashed → ref reads 404「引用已失效」 ──
	if r := env.asUID(sharer, http.MethodDelete, "/cloud/video/ref-doc", nil); r.Code != http.StatusOK {
		t.Fatalf("delete source ref-doc = %d", r.Code)
	}
	if r := env.asUID(saver, http.MethodGet, fmt.Sprintf("/cloud/refs/%d/raw", ref3.ID), nil); r.Code != http.StatusNotFound || r.detail() != "引用已失效" {
		t.Fatalf("raw ref3 after source delete = %d %q, want 404 引用已失效", r.Code, r.detail())
	}
	// Refs never count toward the saver quota.
	q := env.asUID(saver, http.MethodGet, "/cloud/quota", nil)
	if q.Code != http.StatusOK || q.JSON["used"] != float64(0) {
		t.Fatalf("saver quota after refs = %d %v, want used 0", q.Code, q.JSON)
	}
}

func TestFolderShareRefSaveMirrorsTreeHTTP(t *testing.T) {
	env := newCloudEnv(t)
	const sharer = int64(9)
	const saver = int64(7)

	// Sharer tree: Docs → Sub with one file at each level.
	docs := env.seedFolder(sharer, "Docs", nil)
	sub := env.seedFolder(sharer, "Sub", &docs.ID)
	rootFile := env.seedFile(&model.CloudFile{UID: sharer, UploadUUID: "mirror-root", OriginalName: "root.txt", MimeType: "text/plain", FileSize: 10, FolderID: &docs.ID})
	subFile := env.seedFile(&model.CloudFile{UID: sharer, UploadUUID: "mirror-sub", OriginalName: "sub.pdf", MimeType: "application/pdf", FileSize: 2048, FolderID: &sub.ID})
	_ = rootFile

	// Share the folder (no extraction code), saver creates a destination folder.
	share := env.asUID(sharer, http.MethodPost, fmt.Sprintf("/cloud/folders/%d/share", docs.ID), `{"legalAck":true,"contentReviewAck":true}`)
	if share.Code != http.StatusCreated {
		t.Fatalf("create folder share = %d %s", share.Code, string(share.Body))
	}
	token := shareToken(t, share)

	destRes := env.asUID(saver, http.MethodPost, "/cloud/folders", `{"name":"Dest"}`)
	if destRes.Code != http.StatusCreated {
		t.Fatalf("create dest folder = %d %s", destRes.Code, string(destRes.Body))
	}
	dest := int64(destRes.JSON["id"].(float64))

	// ── save: mirrors the subtree under Dest and creates one ref per file ──
	save := env.asUID(saver, http.MethodPost, "/cloud/refs", fmt.Sprintf(`{"token":%q,"targetFolderId":%d}`, token, dest))
	if save.Code != http.StatusOK || save.JSON["saved"] != float64(2) {
		t.Fatalf("save folder share = %d %s", save.Code, string(save.Body))
	}
	rootRaw, ok := save.JSON["rootFolderId"]
	if !ok || rootRaw == nil {
		t.Fatalf("folder save missing rootFolderId: %s", string(save.Body))
	}
	mirrorRoot := int64(rootRaw.(float64))

	// Mirror tree: Dest → Docs → Sub (owned by the saver).
	tree := env.asUID(saver, http.MethodGet, "/cloud/folders", nil)
	if tree.Code != http.StatusOK {
		t.Fatalf("saver folders = %d %s", tree.Code, string(tree.Body))
	}
	roots := tree.JSON["folders"].([]any)
	destNode := folderNodeByID(roots, dest)
	if destNode == nil {
		t.Fatalf("Dest missing from saver tree: %v", roots)
	}
	destKids, _ := destNode["children"].([]any)
	mirrorNode := folderNodeByID(destKids, mirrorRoot)
	if mirrorNode == nil || mirrorNode["name"] != "Docs" {
		t.Fatalf("mirror root = %v, want Docs under Dest", destKids)
	}
	mirrorKids, _ := mirrorNode["children"].([]any)
	if len(mirrorKids) != 1 || mirrorKids[0].(map[string]any)["name"] != "Sub" {
		t.Fatalf("mirror children = %v, want [Sub]", mirrorNode["children"])
	}
	mirrorSub := int64(mirrorKids[0].(map[string]any)["id"].(float64))
	if mirrorSub == mirrorRoot {
		t.Fatal("mirror child reused root id")
	}

	// One ref per file, placed in the mirrored folder that matches its source.
	var refs []model.CloudRef
	if err := env.DB.Where("uid = ? AND share_id = ? AND status = ?", saver, int64(share.JSON["id"].(float64)), "alive").Order("id").Find(&refs).Error; err != nil || len(refs) != 2 {
		t.Fatalf("mirror refs = %v (err %v), want 2", refs, err)
	}
	byUpload := map[string]model.CloudRef{}
	for _, r := range refs {
		byUpload[r.SourceUploadUUID] = r
	}
	rr := byUpload["mirror-root"]
	rs := byUpload["mirror-sub"]
	if rr.FolderID == nil || *rr.FolderID != mirrorRoot || rs.FolderID == nil || *rs.FolderID != mirrorSub || rr.SourceUID != sharer || rs.SourceFileID != subFile.ID {
		t.Fatalf("mirrored ref placement: root=%+v sub=%+v", rr, rs)
	}

	// List refs per mirror folder.
	rootRefs := env.asUID(saver, http.MethodGet, fmt.Sprintf("/cloud/refs?folderId=%d", mirrorRoot), nil)
	if rootRefs.Code != http.StatusOK || rootRefs.JSON["total"] != float64(1) {
		t.Fatalf("refs at mirror root = %d %s", rootRefs.Code, string(rootRefs.Body))
	}
	if it := rootRefs.JSON["refs"].([]any)[0].(map[string]any); it["name"] != "root.txt" || it["sourceUploadUuid"] != "mirror-root" {
		t.Fatalf("ref at mirror root = %v", it)
	}
	subRefs := env.asUID(saver, http.MethodGet, fmt.Sprintf("/cloud/refs?folderId=%d", mirrorSub), nil)
	if subRefs.Code != http.StatusOK || subRefs.JSON["total"] != float64(1) {
		t.Fatalf("refs at mirror sub = %d %s", subRefs.Code, string(subRefs.Body))
	}
	if it := subRefs.JSON["refs"].([]any)[0].(map[string]any); it["name"] != "sub.pdf" || it["sourceUploadUuid"] != "mirror-sub" {
		t.Fatalf("ref at mirror sub = %v", it)
	}
	// Raw access resolves through the original object (pdf inline preview).
	raw := env.asUID(saver, http.MethodGet, fmt.Sprintf("/cloud/refs/%d/raw", rs.ID), nil)
	if raw.Code != http.StatusOK || raw.JSON["viewMode"] != "pdf" || raw.JSON["fileName"] != "sub.pdf" {
		t.Fatalf("raw mirrored ref = %d %v", raw.Code, raw.JSON)
	}

	// ── idempotent re-save: no new refs, same root, no duplicated folders ──
	again := env.asUID(saver, http.MethodPost, "/cloud/refs", fmt.Sprintf(`{"token":%q,"targetFolderId":%d}`, token, dest))
	if again.Code != http.StatusOK || again.JSON["saved"] != float64(0) || int64(again.JSON["rootFolderId"].(float64)) != mirrorRoot {
		t.Fatalf("idempotent folder save = %d %s", again.Code, string(again.Body))
	}
	var refCount int64
	if err := env.DB.Model(&model.CloudRef{}).Where("uid = ? AND share_id = ?", saver, int64(share.JSON["id"].(float64))).Count(&refCount).Error; err != nil || refCount != 2 {
		t.Fatalf("ref count after re-save = %d (err %v), want 2", refCount, err)
	}
	var folderCount int64
	if err := env.DB.Model(&model.CloudFolder{}).Where("uid = ? AND deleted_at IS NULL", saver).Count(&folderCount).Error; err != nil || folderCount != 3 {
		t.Fatalf("saver folder count after re-save = %d (err %v), want 3 (Dest+Docs+Sub)", folderCount, err)
	}
}
