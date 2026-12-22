package tests

// Share endpoints end to end through real HTTP: owner create/list/revoke/
// set-code, public info (locked/unlocked), browser device attestation, public
// access with extraction codes and download caps, folder-share listing/access,
// expiry/ban rejection, and admin-review previews (any share state).

import (
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"app-cloud/internal/model"
)

const testFingerprint = "abcdef0123456789"

// attestFor performs the public challenge → attest handshake for token and
// returns the short-lived ticket bound to testFingerprint.
func attestFor(t *testing.T, env *cloudEnv, token, fingerprint string) string {
	t.Helper()
	info := env.do(http.MethodGet, "/cloud/s/"+token, nil, nil)
	if info.Code != http.StatusOK {
		t.Fatalf("share info for attest = %d %s", info.Code, string(info.Body))
	}
	challenge, _ := info.JSON["challenge"].(string)
	if challenge == "" {
		t.Fatalf("share info missing challenge: %s", string(info.Body))
	}
	r := env.do(http.MethodPost, "/cloud/s/"+token+"/attest", map[string]string{"fingerprint": fingerprint, "challenge": challenge}, nil)
	if r.Code != http.StatusOK {
		t.Fatalf("attest = %d %s", r.Code, string(r.Body))
	}
	if r.JSON["expiresIn"] != float64(900) {
		t.Fatalf("attest expiresIn = %v, want 900", r.JSON["expiresIn"])
	}
	ticket, _ := r.JSON["ticket"].(string)
	if ticket == "" {
		t.Fatalf("attest returned empty ticket: %s", string(r.Body))
	}
	return ticket
}

// accessShare calls POST /cloud/s/{token}/access with the attestation headers.
func accessShare(env *cloudEnv, token, fingerprint, ticket string, body any) reqResult {
	return env.do(http.MethodPost, "/cloud/s/"+token+"/access", body, map[string]string{"X-Fp": fingerprint, "X-Ticket": ticket})
}

func shareToken(t *testing.T, res reqResult) string {
	t.Helper()
	token, _ := res.JSON["share_token"].(string)
	if token == "" {
		t.Fatalf("share response missing share_token: %s", string(res.Body))
	}
	if res.JSON["share_url"] != "/cloud/s/"+token {
		t.Fatalf("share_url = %v, want /cloud/s/%s", res.JSON["share_url"], token)
	}
	return token
}

func TestFileShareLifecycleHTTP(t *testing.T) {
	env := newCloudEnv(t)
	content := "share file body"
	sf1 := env.seedFile(&model.CloudFile{UploadUUID: "sf1", OriginalName: "sf1.txt", MimeType: "text/plain", FileSize: int64(len(content))})
	env.S3.put(sf1.ObjectKey, []byte(content), "text/plain", time.Now().UTC())
	sf2 := env.seedFile(&model.CloudFile{UploadUUID: "sf2", OriginalName: "sf2.pdf", MimeType: "application/pdf", FileSize: 2048})
	_ = sf2
	env.seedFile(&model.CloudFile{UploadUUID: "foreign-file", UID: 8, OriginalName: "x.txt", MimeType: "text/plain", FileSize: 5})

	// ── create validation ──
	bad := []struct {
		path   string
		body   string
		code   int
		detail string
	}{
		{"/cloud/video/sf1/share", `{}`, http.StatusUnprocessableEntity, "请先阅读并同意分享规范"},
		{"/cloud/video/sf1/share", `{"legalAck":true}`, http.StatusUnprocessableEntity, "请单独确认管理员内容审核告知"},
		{"/cloud/video/sf1/share", `{"legalAck":true,"contentReviewAck":true,"code":"ab"}`, http.StatusUnprocessableEntity, "提取码需为 3-16 位字母或数字"},
		{"/cloud/video/sf1/share", `{"legalAck":true,"contentReviewAck":true,"code":"abc!"}`, http.StatusUnprocessableEntity, "提取码需为 3-16 位字母或数字"},
		{"/cloud/video/sf1/share", `{"legalAck":true,"contentReviewAck":true,"expiresInDays":-1}`, http.StatusUnprocessableEntity, "分享参数不合法: 有效期需为 0-3650 天"},
		{"/cloud/video/sf1/share", `{"legalAck":true,"contentReviewAck":true,"expiresInDays":3651}`, http.StatusUnprocessableEntity, "分享参数不合法: 有效期需为 0-3650 天"},
		{"/cloud/video/sf1/share", `{"legalAck":true,"contentReviewAck":true,"maxDownloads":0}`, http.StatusUnprocessableEntity, "分享参数不合法: 下载次数上限必须大于 0"},
		{"/cloud/video/ghost/share", `{"legalAck":true,"contentReviewAck":true}`, http.StatusNotFound, "File not found"},
		{"/cloud/video/foreign-file/share", `{"legalAck":true,"contentReviewAck":true}`, http.StatusNotFound, "File not found"},
	}
	for _, tc := range bad {
		if r := env.asUID(testUID, http.MethodPost, tc.path, tc.body); r.Code != tc.code || r.detail() != tc.detail {
			t.Fatalf("create share %s %s = %d %q, want %d %q", tc.path, tc.body, r.Code, r.detail(), tc.code, tc.detail)
		}
	}

	// ── create with extraction code, expiry and download cap ──
	created := env.asUID(testUID, http.MethodPost, "/cloud/video/sf1/share", `{"legalAck":true,"contentReviewAck":true,"code":"ab-12","expiresInDays":7,"maxDownloads":2}`)
	if created.Code != http.StatusCreated {
		t.Fatalf("create share = %d %s", created.Code, string(created.Body))
	}
	shareA := int64(created.JSON["id"].(float64))
	tokenA := shareToken(t, created)
	if created.JSON["file_id"] != float64(sf1.ID) || created.JSON["target_type"] != "file" || created.JSON["folder_id"] != nil {
		t.Fatalf("created share target = %v", created.JSON)
	}
	if created.JSON["has_code"] != true || created.JSON["extraction_code"] != "AB12" || created.JSON["max_downloads"] != float64(2) {
		t.Fatalf("created share code/cap = %v", created.JSON)
	}
	if created.JSON["legal_ack"] != true || created.JSON["content_review_ack"] != true || created.JSON["moderation_status"] != "active" || created.JSON["is_revoked"] != false {
		t.Fatalf("created share compliance fields = %v", created.JSON)
	}
	if created.JSON["expires_at"] == nil || created.JSON["created_at"] == nil || created.JSON["content_review_policy_version"] == nil || created.JSON["content_review_ack_at"] == nil {
		t.Fatalf("created share timestamps/policy = %v", created.JSON)
	}
	if created.JSON["view_count"] != float64(0) || created.JSON["download_count"] != float64(0) {
		t.Fatalf("created share counters = %v", created.JSON)
	}

	// A second share on the same file without a code.
	created2 := env.asUID(testUID, http.MethodPost, "/cloud/video/sf1/share", `{"legalAck":true,"contentReviewAck":true}`)
	if created2.Code != http.StatusCreated {
		t.Fatalf("create second share = %d %s", created2.Code, string(created2.Body))
	}
	tokenC := shareToken(t, created2)
	shareC := int64(created2.JSON["id"].(float64))
	if created2.JSON["has_code"] != false || created2.JSON["extraction_code"] != "" || created2.JSON["expires_at"] != nil || created2.JSON["max_downloads"] != nil {
		t.Fatalf("second share defaults = %v", created2.JSON)
	}

	// ── owner list (token + plaintext code visible; newest first) ──
	list := env.asUID(testUID, http.MethodGet, "/cloud/video/sf1/shares", nil)
	if list.Code != http.StatusOK || list.JSON["total"] != float64(2) {
		t.Fatalf("owner share list = %d %s", list.Code, string(list.Body))
	}
	shares, _ := list.JSON["shares"].([]any)
	if len(shares) != 2 {
		t.Fatalf("shares = %v, want 2", list.JSON["shares"])
	}
	byID := map[int64]map[string]any{}
	for _, raw := range shares {
		s := raw.(map[string]any)
		byID[int64(s["id"].(float64))] = s
	}
	if a := byID[shareA]; a == nil || a["share_token"] != tokenA || a["extraction_code"] != "AB12" || a["has_code"] != true {
		t.Fatalf("listed share A = %v", a)
	}
	if c := byID[shareC]; c == nil || c["share_token"] != tokenC || c["extraction_code"] != "" || c["has_code"] != false {
		t.Fatalf("listed share C = %v", c)
	}
	// Lists are owner-scoped and missing files read 404.
	if r := env.asUID(8, http.MethodGet, "/cloud/video/sf1/shares", nil); r.Code != http.StatusNotFound {
		t.Fatalf("foreign share list = %d, want 404", r.Code)
	}
	if r := env.asUID(testUID, http.MethodGet, "/cloud/video/ghost/shares", nil); r.Code != http.StatusNotFound {
		t.Fatalf("missing-file share list = %d, want 404", r.Code)
	}

	// ── public info: locked without code, wrong code, then correct code ──
	info := env.do(http.MethodGet, "/cloud/s/"+tokenA, nil, nil)
	if info.Code != http.StatusOK || info.JSON["targetType"] != "file" || info.JSON["requiresCode"] != true || info.JSON["authorized"] != false {
		t.Fatalf("locked share info = %d %s", info.Code, string(info.Body))
	}
	if info.JSON["challenge"] == "" || info.JSON["createdAt"] == nil || info.JSON["expiresAt"] == nil {
		t.Fatalf("locked share info envelope = %v", info.JSON)
	}
	for _, hidden := range []string{"fileName", "fileSize", "mimeType"} {
		if _, present := info.JSON[hidden]; present {
			t.Fatalf("locked share leaked %s: %v", hidden, info.JSON)
		}
	}
	if r := env.do(http.MethodGet, "/cloud/s/"+tokenA+"?code=NOPE", nil, nil); r.Code != http.StatusForbidden || r.detail() != "提取码不正确" {
		t.Fatalf("wrong code info = %d %q, want 403", r.Code, r.detail())
	}
	infoOK := env.do(http.MethodGet, "/cloud/s/"+tokenA+"?code=ab12", nil, nil)
	if infoOK.Code != http.StatusOK || infoOK.JSON["authorized"] != true || infoOK.JSON["requiresCode"] != true {
		t.Fatalf("unlocked share info = %d %s", infoOK.Code, string(infoOK.Body))
	}
	if infoOK.JSON["fileName"] != "sf1.txt" || infoOK.JSON["fileSize"] != float64(len(content)) || infoOK.JSON["mimeType"] != "text/plain" || infoOK.JSON["targetType"] != "file" {
		t.Fatalf("unlocked share info metadata = %v", infoOK.JSON)
	}
	// A share without a code unlocks the metadata with no query param.
	infoFree := env.do(http.MethodGet, "/cloud/s/"+tokenC, nil, nil)
	if infoFree.Code != http.StatusOK || infoFree.JSON["requiresCode"] != false || infoFree.JSON["authorized"] != true || infoFree.JSON["fileName"] != "sf1.txt" {
		t.Fatalf("no-code share info = %d %v", infoFree.Code, infoFree.JSON)
	}

	// ── attestation: challenge is token-bound; ticket is fingerprint-bound ──
	fp := testFingerprint
	ticketA := attestFor(t, env, tokenA, fp)
	if r := env.do(http.MethodPost, "/cloud/s/"+tokenA+"/attest", map[string]string{"fingerprint": fp, "challenge": infoFree.JSON["challenge"].(string)}, nil); r.Code != http.StatusPreconditionFailed {
		t.Fatalf("challenge from another share = %d %s, want 412", r.Code, string(r.Body))
	}
	if r := env.do(http.MethodPost, "/cloud/s/"+tokenA+"/access", map[string]string{"code": "AB12"}, nil); r.Code != http.StatusPreconditionFailed {
		t.Fatalf("access without attestation = %d, want 412", r.Code)
	}
	if r := accessShare(env, tokenA, "fedcba9876543210", ticketA, map[string]string{"code": "AB12"}); r.Code != http.StatusPreconditionFailed {
		t.Fatalf("access with ticket bound to another fingerprint = %d, want 412", r.Code)
	}

	// ── access with extraction code + download cap ──
	if r := accessShare(env, tokenA, fp, ticketA, map[string]any{}); r.Code != http.StatusUnauthorized || r.detail() != "此分享需要提取码" {
		t.Fatalf("access without code = %d %q, want 401", r.Code, r.detail())
	}
	if r := accessShare(env, tokenA, fp, ticketA, map[string]any{"code": "BAD1"}); r.Code != http.StatusForbidden || r.detail() != "提取码不正确" {
		t.Fatalf("access wrong code = %d %q, want 403", r.Code, r.detail())
	}
	// Preview (download=false): presigned GET, no download counter movement.
	prev := accessShare(env, tokenA, fp, ticketA, map[string]any{"code": "AB12"})
	if prev.Code != http.StatusOK {
		t.Fatalf("preview access = %d %s", prev.Code, string(prev.Body))
	}
	if prev.JSON["viewMode"] != "text" || prev.JSON["mimeType"] != "text/plain" || prev.JSON["fileName"] != "sf1.txt" || prev.JSON["fileSize"] != float64(len(content)) || prev.JSON["expiresIn"] != float64(900) {
		t.Fatalf("preview grant = %v", prev.JSON)
	}
	url, _ := prev.JSON["url"].(string)
	if !strings.HasPrefix(url, "/minio-proxy/cloud-test/"+sf1.ObjectKey+"?") || !strings.Contains(url, "X-Amz-Signature=") {
		t.Fatalf("preview url = %q", url)
	}
	// Text is not inline-previewable: even a preview grant forces attachment.
	if !strings.Contains(url, "response-content-disposition=") || !strings.Contains(url, "attachment") {
		t.Fatalf("text preview url must force attachment: %q", url)
	}
	var shA model.CloudShare
	if err := env.DB.First(&shA, shareA).Error; err != nil {
		t.Fatalf("load share A: %v", err)
	}
	if shA.DownloadCount != 0 {
		t.Fatalf("preview bumped download_count to %d", shA.DownloadCount)
	}

	// Download #1 and #2 succeed and increment the counter.
	for i := 1; i <= 2; i++ {
		dl := accessShare(env, tokenA, fp, ticketA, map[string]any{"code": "AB12", "download": true})
		if dl.Code != http.StatusOK {
			t.Fatalf("download %d = %d %s", i, dl.Code, string(dl.Body))
		}
		if u, _ := dl.JSON["url"].(string); !strings.Contains(u, "response-content-disposition=") {
			t.Fatalf("download %d url not attachment: %q", i, u)
		}
		if err := env.DB.First(&shA, shareA).Error; err != nil || shA.DownloadCount != i {
			t.Fatalf("download_count after #%d = %d (err %v)", i, shA.DownloadCount, err)
		}
	}
	// Cap exhausted: both access and info read as uniform 404.
	if r := accessShare(env, tokenA, fp, ticketA, map[string]any{"code": "AB12", "download": true}); r.Code != http.StatusNotFound || r.detail() != "分享不存在或已失效" {
		t.Fatalf("capped download = %d %q, want 404", r.Code, r.detail())
	}
	if r := env.do(http.MethodGet, "/cloud/s/"+tokenA+"?code=AB12", nil, nil); r.Code != http.StatusNotFound {
		t.Fatalf("info after cap = %d, want 404", r.Code)
	}

	// ── no-code PDF share: inline preview grant, unlimited downloads ──
	pdfShare := env.asUID(testUID, http.MethodPost, "/cloud/video/sf2/share", `{"legalAck":true,"contentReviewAck":true}`)
	if pdfShare.Code != http.StatusCreated {
		t.Fatalf("create pdf share = %d %s", pdfShare.Code, string(pdfShare.Body))
	}
	tokenB := shareToken(t, pdfShare)
	ticketB := attestFor(t, env, tokenB, fp)
	pdfPrev := accessShare(env, tokenB, fp, ticketB, map[string]any{})
	if pdfPrev.Code != http.StatusOK {
		t.Fatalf("pdf preview = %d %s", pdfPrev.Code, string(pdfPrev.Body))
	}
	if pdfPrev.JSON["viewMode"] != "pdf" || pdfPrev.JSON["mimeType"] != "application/pdf" || pdfPrev.JSON["fileName"] != "sf2.pdf" || pdfPrev.JSON["fileSize"] != float64(2048) {
		t.Fatalf("pdf preview grant = %v", pdfPrev.JSON)
	}
	pdfURL, _ := pdfPrev.JSON["url"].(string)
	if !strings.Contains(pdfURL, "response-content-type=application%2Fpdf") {
		t.Fatalf("pdf preview url missing inline content-type: %q", pdfURL)
	}
	if strings.Contains(pdfURL, "response-content-disposition") {
		t.Fatalf("pdf preview url must not force attachment: %q", pdfURL)
	}
	pdfDL := accessShare(env, tokenB, fp, ticketB, map[string]any{"download": true})
	if pdfDL.Code != http.StatusOK || !strings.Contains(pdfDL.JSON["url"].(string), "attachment") {
		t.Fatalf("pdf download = %d %v", pdfDL.Code, pdfDL.JSON)
	}

	// ── set extraction code on share C ──
	if r := env.asUID(testUID, http.MethodPatch, fmt.Sprintf("/cloud/shares/%d/code", shareC), `{}`); r.Code != http.StatusUnprocessableEntity || r.detail() != "参数不合法" {
		t.Fatalf("set code empty body = %d %q, want 422", r.Code, r.detail())
	}
	if r := env.asUID(testUID, http.MethodPatch, fmt.Sprintf("/cloud/shares/%d/code", shareC), `{"code":""}`); r.Code != http.StatusUnprocessableEntity {
		t.Fatalf("set code empty string = %d %q, want 422 (binding required)", r.Code, r.detail())
	}
	if r := env.asUID(testUID, http.MethodPatch, fmt.Sprintf("/cloud/shares/%d/code", shareC), `{"code":"ab"}`); r.Code != http.StatusBadRequest || r.detail() != "提取码需为 3-16 位字母或数字" {
		t.Fatalf("set short code = %d %q, want 400", r.Code, r.detail())
	}
	if r := env.asUID(testUID, http.MethodPatch, fmt.Sprintf("/cloud/shares/%d/code", shareC), `{"code":"bad!"}`); r.Code != http.StatusBadRequest || r.detail() != "提取码需为 3-16 位字母或数字" {
		t.Fatalf("set illegal code = %d %q, want 400", r.Code, r.detail())
	}
	if r := env.asUID(8, http.MethodPatch, fmt.Sprintf("/cloud/shares/%d/code", shareC), `{"code":"new99"}`); r.Code != http.StatusBadRequest {
		t.Fatalf("foreign set code = %d %q, want 400", r.Code, r.detail())
	}
	set := env.asUID(testUID, http.MethodPatch, fmt.Sprintf("/cloud/shares/%d/code", shareC), `{"code":"new-99"}`)
	if set.Code != http.StatusOK || set.JSON["updated"] != true {
		t.Fatalf("set code = %d %s", set.Code, string(set.Body))
	}
	// Token is unchanged, the new code is required, owner list shows plaintext.
	if r := env.do(http.MethodGet, "/cloud/s/"+tokenC, nil, nil); r.Code != http.StatusOK || r.JSON["requiresCode"] != true || r.JSON["authorized"] != false {
		t.Fatalf("share C after set code = %d %v", r.Code, r.JSON)
	}
	if r := env.do(http.MethodGet, "/cloud/s/"+tokenC+"?code=NEW99", nil, nil); r.Code != http.StatusOK || r.JSON["authorized"] != true {
		t.Fatalf("share C with new code = %d %v", r.Code, r.JSON)
	}
	var shC model.CloudShare
	if err := env.DB.First(&shC, shareC).Error; err != nil || shC.ShareToken != tokenC {
		t.Fatalf("set code changed token: %q vs %q (err %v)", shC.ShareToken, tokenC, err)
	}
	list = env.asUID(testUID, http.MethodGet, "/cloud/video/sf1/shares", nil)
	for _, raw := range list.JSON["shares"].([]any) {
		s := raw.(map[string]any)
		if int64(s["id"].(float64)) == shareC && s["extraction_code"] != "NEW99" {
			t.Fatalf("owner list code after reset = %v, want NEW99", s["extraction_code"])
		}
	}

	// ── revoke ──
	if r := env.asUID(testUID, http.MethodDelete, "/cloud/shares/abc", nil); r.Code != http.StatusUnprocessableEntity || r.detail() != "share_id 不合法" {
		t.Fatalf("revoke bad id = %d %q, want 422", r.Code, r.detail())
	}
	if r := env.asUID(testUID, http.MethodDelete, "/cloud/shares/99999", nil); r.Code != http.StatusNotFound || r.detail() != "分享不存在" {
		t.Fatalf("revoke missing = %d %q, want 404", r.Code, r.detail())
	}
	if r := env.asUID(8, http.MethodDelete, fmt.Sprintf("/cloud/shares/%d", shareC), nil); r.Code != http.StatusNotFound || r.detail() != "分享不存在" {
		t.Fatalf("foreign revoke = %d %q, want 404", r.Code, r.detail())
	}
	ticketC := attestFor(t, env, tokenC, fp)
	rev := env.asUID(testUID, http.MethodDelete, fmt.Sprintf("/cloud/shares/%d", shareC), nil)
	if rev.Code != http.StatusOK || rev.JSON["revoked"] != true {
		t.Fatalf("revoke = %d %s", rev.Code, string(rev.Body))
	}
	if r := env.do(http.MethodGet, "/cloud/s/"+tokenC, nil, nil); r.Code != http.StatusNotFound || r.detail() != "分享不存在或已失效" {
		t.Fatalf("info after revoke = %d %q, want 404", r.Code, r.detail())
	}
	if r := accessShare(env, tokenC, fp, ticketC, map[string]any{"code": "NEW99"}); r.Code != http.StatusNotFound {
		t.Fatalf("access after revoke = %d, want 404", r.Code)
	}
	list = env.asUID(testUID, http.MethodGet, "/cloud/video/sf1/shares", nil)
	if list.Code != http.StatusOK || list.JSON["total"] != float64(1) {
		t.Fatalf("owner list after revoke = %d %v, want 1 active share", list.Code, list.JSON)
	}

	// ── trashing the file revokes its remaining share ──
	if r := env.asUID(testUID, http.MethodDelete, "/cloud/video/sf1", nil); r.Code != http.StatusOK {
		t.Fatalf("delete sf1 = %d", r.Code)
	}
	if r := env.do(http.MethodGet, "/cloud/s/"+tokenA, nil, nil); r.Code != http.StatusNotFound {
		t.Fatalf("share of trashed file = %d, want 404", r.Code)
	}
	if err := env.DB.First(&shA, shareA).Error; err != nil || !shA.IsRevoked {
		t.Fatalf("share A after file trash: revoked=%v err=%v", shA.IsRevoked, err)
	}
}

func TestFolderShareHTTP(t *testing.T) {
	env := newCloudEnv(t)
	outer := env.seedFolder(9, "SharedDocs", nil)
	sub := env.seedFolder(9, "Sub", &outer.ID)
	elsewhere := env.seedFolder(9, "Elsewhere", nil)
	t0 := time.Now().UTC().Add(-time.Hour)
	t1 := t0.Add(time.Minute)
	rootFile := env.seedFile(&model.CloudFile{UID: 9, UploadUUID: "fs-root", OriginalName: "root.txt", MimeType: "text/plain", FileSize: 14, FolderID: &outer.ID, CreatedAt: &t0})
	env.S3.put(rootFile.ObjectKey, []byte("root file body"), "text/plain", time.Now().UTC())
	subFile := env.seedFile(&model.CloudFile{UID: 9, UploadUUID: "fs-sub", OriginalName: "sub.pdf", MimeType: "application/pdf", FileSize: 2048, FolderID: &sub.ID, CreatedAt: &t1})
	outsideFile := env.seedFile(&model.CloudFile{UID: 9, UploadUUID: "fs-out", OriginalName: "out.txt", MimeType: "text/plain", FileSize: 10, FolderID: &elsewhere.ID})
	foreignFile := env.seedFile(&model.CloudFile{UID: 8, UploadUUID: "fs-foreign", OriginalName: "foreign.txt", MimeType: "text/plain", FileSize: 10})

	// ── validation ──
	if r := env.asUID(9, http.MethodPost, "/cloud/folders/abc/share", `{"legalAck":true,"contentReviewAck":true}`); r.Code != http.StatusUnprocessableEntity || r.detail() != "folder_id 不合法" {
		t.Fatalf("bad folder id = %d %q, want 422", r.Code, r.detail())
	}
	if r := env.asUID(9, http.MethodPost, "/cloud/folders/99999/share", `{"legalAck":true,"contentReviewAck":true}`); r.Code != http.StatusNotFound || r.detail() != "文件夹不存在" {
		t.Fatalf("missing folder share = %d %q, want 404", r.Code, r.detail())
	}
	if r := env.asUID(9, http.MethodPost, fmt.Sprintf("/cloud/folders/%d/share", outer.ID), `{}`); r.Code != http.StatusUnprocessableEntity || r.detail() != "请先阅读并同意分享规范" {
		t.Fatalf("folder share without ack = %d %q, want 422", r.Code, r.detail())
	}
	if r := env.asUID(7, http.MethodPost, fmt.Sprintf("/cloud/folders/%d/share", outer.ID), `{"legalAck":true,"contentReviewAck":true}`); r.Code != http.StatusNotFound {
		t.Fatalf("foreign folder share = %d, want 404", r.Code)
	}

	// ── create ──
	created := env.asUID(9, http.MethodPost, fmt.Sprintf("/cloud/folders/%d/share", outer.ID), `{"legalAck":true,"contentReviewAck":true,"code":"f-123"}`)
	if created.Code != http.StatusCreated {
		t.Fatalf("create folder share = %d %s", created.Code, string(created.Body))
	}
	shareID := int64(created.JSON["id"].(float64))
	token := shareToken(t, created)
	if created.JSON["target_type"] != "folder" || created.JSON["folder_id"] != float64(outer.ID) || created.JSON["file_id"] != float64(0) {
		t.Fatalf("folder share target = %v", created.JSON)
	}
	if created.JSON["has_code"] != true || created.JSON["extraction_code"] != "F123" {
		t.Fatalf("folder share code = %v", created.JSON)
	}

	// Owner folder-share listing.
	list := env.asUID(9, http.MethodGet, fmt.Sprintf("/cloud/folders/%d/shares", outer.ID), nil)
	if list.Code != http.StatusOK || list.JSON["total"] != float64(1) {
		t.Fatalf("folder share list = %d %s", list.Code, string(list.Body))
	}
	if got := list.JSON["shares"].([]any)[0].(map[string]any); int64(got["id"].(float64)) != shareID || got["extraction_code"] != "F123" || got["target_type"] != "folder" {
		t.Fatalf("listed folder share = %v", got)
	}
	if r := env.asUID(7, http.MethodGet, fmt.Sprintf("/cloud/folders/%d/shares", outer.ID), nil); r.Code != http.StatusNotFound {
		t.Fatalf("foreign folder share list = %d, want 404", r.Code)
	}
	if r := env.asUID(9, http.MethodGet, "/cloud/folders/99999/shares", nil); r.Code != http.StatusNotFound {
		t.Fatalf("missing folder share list = %d, want 404", r.Code)
	}

	// ── public info: locked / wrong code / unlocked subtree listing ──
	locked := env.do(http.MethodGet, "/cloud/s/"+token, nil, nil)
	if locked.Code != http.StatusOK || locked.JSON["targetType"] != "folder" || locked.JSON["requiresCode"] != true || locked.JSON["authorized"] != false {
		t.Fatalf("locked folder info = %d %s", locked.Code, string(locked.Body))
	}
	for _, hidden := range []string{"folderName", "files", "truncated"} {
		if _, present := locked.JSON[hidden]; present {
			t.Fatalf("locked folder info leaked %s: %v", hidden, locked.JSON)
		}
	}
	if r := env.do(http.MethodGet, "/cloud/s/"+token+"?code=WRONG", nil, nil); r.Code != http.StatusForbidden || r.detail() != "提取码不正确" {
		t.Fatalf("folder info wrong code = %d %q, want 403", r.Code, r.detail())
	}
	unlocked := env.do(http.MethodGet, "/cloud/s/"+token+"?code=f123", nil, nil)
	if unlocked.Code != http.StatusOK || unlocked.JSON["authorized"] != true || unlocked.JSON["targetType"] != "folder" || unlocked.JSON["folderName"] != "SharedDocs" {
		t.Fatalf("unlocked folder info = %d %s", unlocked.Code, string(unlocked.Body))
	}
	if unlocked.JSON["truncated"] != false {
		t.Fatalf("truncated = %v, want false", unlocked.JSON["truncated"])
	}
	files, _ := unlocked.JSON["files"].([]any)
	if len(files) != 2 {
		t.Fatalf("folder share files = %v, want the 2 subtree files only", unlocked.JSON["files"])
	}
	byName := map[string]map[string]any{}
	for _, raw := range files {
		f := raw.(map[string]any)
		byName[f["name"].(string)] = f
	}
	if f := byName["sub.pdf"]; f == nil || f["fileId"] != float64(subFile.ID) || f["path"] != "Sub" || f["size"] != float64(2048) || f["mimeType"] != "application/pdf" {
		t.Fatalf("sub.pdf entry = %v", f)
	}
	if f := byName["root.txt"]; f == nil || f["fileId"] != float64(rootFile.ID) || f["path"] != "" || f["size"] != float64(14) {
		t.Fatalf("root.txt entry = %v", f)
	}
	if _, leaked := byName["out.txt"]; leaked {
		t.Fatalf("file outside shared subtree leaked: %v", files)
	}
	// Newest first (sub created one minute after root).
	if files[0].(map[string]any)["name"] != "sub.pdf" || files[1].(map[string]any)["name"] != "root.txt" {
		t.Fatalf("folder share file order = %v, want newest first", files)
	}

	// ── folder share access: fileId must be a live member of the subtree ──
	fp := testFingerprint
	ticket := attestFor(t, env, token, fp)
	if r := accessShare(env, token, fp, ticket, map[string]any{"code": "F123"}); r.Code != http.StatusNotFound || r.detail() != "分享不存在或已失效" {
		t.Fatalf("folder access without fileId = %d %q, want 404", r.Code, r.detail())
	}
	if r := accessShare(env, token, fp, ticket, map[string]any{"code": "F123", "fileId": outsideFile.ID}); r.Code != http.StatusNotFound {
		t.Fatalf("folder access outside subtree = %d, want 404", r.Code)
	}
	if r := accessShare(env, token, fp, ticket, map[string]any{"code": "F123", "fileId": foreignFile.ID}); r.Code != http.StatusNotFound {
		t.Fatalf("folder access foreign file = %d, want 404", r.Code)
	}
	if r := accessShare(env, token, fp, ticket, map[string]any{"fileId": subFile.ID}); r.Code != http.StatusUnauthorized || r.detail() != "此分享需要提取码" {
		t.Fatalf("folder access without code = %d %q, want 401", r.Code, r.detail())
	}
	if r := accessShare(env, token, fp, ticket, map[string]any{"fileId": subFile.ID, "code": "BAD1"}); r.Code != http.StatusForbidden || r.detail() != "提取码不正确" {
		t.Fatalf("folder access wrong code = %d %q, want 403", r.Code, r.detail())
	}
	subGrant := accessShare(env, token, fp, ticket, map[string]any{"fileId": subFile.ID, "code": "F123"})
	if subGrant.Code != http.StatusOK || subGrant.JSON["viewMode"] != "pdf" || subGrant.JSON["fileName"] != "sub.pdf" || subGrant.JSON["mimeType"] != "application/pdf" || subGrant.JSON["fileSize"] != float64(2048) {
		t.Fatalf("folder sub.pdf grant = %d %v", subGrant.Code, subGrant.JSON)
	}
	subURL, _ := subGrant.JSON["url"].(string)
	if !strings.HasPrefix(subURL, "/minio-proxy/cloud-test/"+subFile.ObjectKey+"?") || !strings.Contains(subURL, "response-content-type=application%2Fpdf") || strings.Contains(subURL, "response-content-disposition") {
		t.Fatalf("folder sub.pdf url = %q", subURL)
	}
	rootGrant := accessShare(env, token, fp, ticket, map[string]any{"fileId": rootFile.ID, "code": "F123", "download": true})
	if rootGrant.Code != http.StatusOK || rootGrant.JSON["viewMode"] != "text" || rootGrant.JSON["fileName"] != "root.txt" {
		t.Fatalf("folder root.txt download grant = %d %v", rootGrant.Code, rootGrant.JSON)
	}
	if u, _ := rootGrant.JSON["url"].(string); !strings.Contains(u, "response-content-disposition=") || !strings.Contains(u, "attachment") {
		t.Fatalf("folder text download url = %q, want attachment disposition", u)
	}
	var sh model.CloudShare
	if err := env.DB.First(&sh, shareID).Error; err != nil || sh.DownloadCount != 1 {
		t.Fatalf("folder share download_count = %d (err %v), want 1", sh.DownloadCount, err)
	}

	// ── force-deleting the folder revokes the folder share ──
	force := env.asUID(9, http.MethodDelete, fmt.Sprintf("/cloud/folders/%d?force=true", outer.ID), nil)
	if force.Code != http.StatusOK || force.JSON["deleted"] != true || force.JSON["affectedFiles"] != float64(2) {
		t.Fatalf("force delete shared folder = %d %s", force.Code, string(force.Body))
	}
	if err := env.DB.First(&sh, shareID).Error; err != nil || !sh.IsRevoked {
		t.Fatalf("folder share after delete: revoked=%v err=%v", sh.IsRevoked, err)
	}
	if r := env.do(http.MethodGet, "/cloud/s/"+token+"?code=F123", nil, nil); r.Code != http.StatusNotFound {
		t.Fatalf("revoked folder share info = %d, want 404", r.Code)
	}
	if r := env.asUID(9, http.MethodGet, fmt.Sprintf("/cloud/folders/%d/shares", outer.ID), nil); r.Code != http.StatusNotFound {
		t.Fatalf("deleted folder share list = %d, want 404", r.Code)
	}
}

func TestExpiredAndBannedSharesAreUniform404(t *testing.T) {
	env := newCloudEnv(t)
	f := env.seedFile(&model.CloudFile{UploadUUID: "exp-file", OriginalName: "exp.txt", MimeType: "text/plain", FileSize: 5})
	// Seed one expired share and one banned share directly (states only the
	// moderation plane / time can produce).
	past := time.Now().UTC().Add(-time.Hour)
	now := time.Now().UTC()
	seedShare := func(token, status string) int64 {
		row := &model.CloudShare{
			ShareToken: token, UID: testUID, FileID: f.ID, TargetType: model.ShareTargetFile,
			LegalAck: true, ContentReviewAck: true, ModerationStatus: status,
			CreatedAt: &now, UpdatedAt: &now,
		}
		if token == "expired-token-123" {
			row.ExpiresAt = &past
		}
		if err := env.DB.Create(row).Error; err != nil {
			t.Fatalf("seed share %s: %v", token, err)
		}
		return row.ID
	}
	expiredID := seedShare("expired-token-123", model.ModerationActive)
	bannedID := seedShare("banned-token-123", model.ModerationBanned)
	_ = expiredID
	_ = bannedID
	fp := testFingerprint
	for _, token := range []string{"expired-token-123", "banned-token-123"} {
		if r := env.do(http.MethodGet, "/cloud/s/"+token, nil, nil); r.Code != http.StatusNotFound || r.detail() != "分享不存在或已失效" {
			t.Fatalf("%s info = %d %q, want uniform 404", token, r.Code, r.detail())
		}
		// Even a valid attestation ticket cannot reach an invalid share.
		ticket := env.Attestor.IssueTicket(token, fp, time.Now())
		if r := accessShare(env, token, fp, ticket, map[string]any{}); r.Code != http.StatusNotFound || r.detail() != "分享不存在或已失效" {
			t.Fatalf("%s access = %d %q, want uniform 404", token, r.Code, r.detail())
		}
	}
}

func TestAdminReviewPreviewHappyPathHTTP(t *testing.T) {
	env := newCloudEnv(t)
	auth := map[string]string{"Authorization": "Bearer " + testReviewToken}

	// Text document: server-side extraction returns plain text (no URL).
	textBody := "review body text"
	txt := env.seedFile(&model.CloudFile{UploadUUID: "review-txt", OriginalName: "review.txt", MimeType: "text/plain", FileSize: int64(len(textBody))})
	env.S3.put(txt.ObjectKey, []byte(textBody), "text/plain", time.Now().UTC())
	shareTxt := env.asUID(testUID, http.MethodPost, "/cloud/video/review-txt/share", `{"legalAck":true,"contentReviewAck":true}`)
	if shareTxt.Code != http.StatusCreated {
		t.Fatalf("create review text share = %d %s", shareTxt.Code, string(shareTxt.Body))
	}
	txtShareID := int64(shareTxt.JSON["id"].(float64))
	url := fmt.Sprintf("/internal/cloud/admin-review/shares/%d/files/%d/preview", txtShareID, txt.ID)
	r := env.do(http.MethodGet, url, nil, auth)
	if r.Code != http.StatusOK {
		t.Fatalf("admin review text = %d %s", r.Code, string(r.Body))
	}
	if r.JSON["viewMode"] != "text" || r.JSON["mimeType"] != "text/plain" || r.JSON["fileName"] != "review.txt" || r.JSON["fileSize"] != float64(len(textBody)) || r.JSON["text"] != textBody || r.JSON["truncated"] != false {
		t.Fatalf("admin review text payload = %v", r.JSON)
	}
	if _, hasURL := r.JSON["url"]; hasURL {
		t.Fatalf("text review must not return a URL: %v", r.JSON)
	}

	// Reviewer access is independent of public share state: revoking the share
	// (or banning it) must still let the console inspect the content.
	if rv := env.asUID(testUID, http.MethodDelete, fmt.Sprintf("/cloud/shares/%d", txtShareID), nil); rv.Code != http.StatusOK {
		t.Fatalf("revoke review share = %d", rv.Code)
	}
	if r := env.do(http.MethodGet, url, nil, auth); r.Code != http.StatusOK || r.JSON["text"] != textBody {
		t.Fatalf("admin review after revoke = %d %s", r.Code, string(r.Body))
	}

	// PDF: inline presigned grant, no text rendition.
	pdf := env.seedFile(&model.CloudFile{UploadUUID: "review-pdf", OriginalName: "review.pdf", MimeType: "application/pdf", FileSize: 4096})
	sharePdf := env.asUID(testUID, http.MethodPost, "/cloud/video/review-pdf/share", `{"legalAck":true,"contentReviewAck":true}`)
	if sharePdf.Code != http.StatusCreated {
		t.Fatalf("create review pdf share = %d %s", sharePdf.Code, string(sharePdf.Body))
	}
	pdfShareID := int64(sharePdf.JSON["id"].(float64))
	pdfURL := fmt.Sprintf("/internal/cloud/admin-review/shares/%d/files/%d/preview", pdfShareID, pdf.ID)
	r = env.do(http.MethodGet, pdfURL, nil, auth)
	if r.Code != http.StatusOK || r.JSON["viewMode"] != "pdf" || r.JSON["mimeType"] != "application/pdf" || r.JSON["fileName"] != "review.pdf" || r.JSON["fileSize"] != float64(4096) || r.JSON["expiresIn"] != float64(900) {
		t.Fatalf("admin review pdf = %d %v", r.Code, r.JSON)
	}
	if u, _ := r.JSON["url"].(string); !strings.HasPrefix(u, "/minio-proxy/cloud-test/"+pdf.ObjectKey+"?") || !strings.Contains(u, "response-content-type=application%2Fpdf") || strings.Contains(u, "response-content-disposition") {
		t.Fatalf("admin review pdf url = %q", u)
	}
	if _, hasText := r.JSON["text"]; hasText {
		t.Fatalf("pdf review must not include text: %v", r.JSON)
	}

	// Target-scope enforcement: the share only covers its own target file.
	other := env.seedFile(&model.CloudFile{UploadUUID: "review-other", OriginalName: "other.txt", MimeType: "text/plain", FileSize: 3})
	_ = other
	if r := env.do(http.MethodGet, fmt.Sprintf("/internal/cloud/admin-review/shares/%d/files/%d/preview", pdfShareID, other.ID), nil, auth); r.Code != http.StatusNotFound || r.detail() != "分享或文件不存在" {
		t.Fatalf("admin review out-of-scope file = %d %q, want 404", r.Code, r.detail())
	}
}
