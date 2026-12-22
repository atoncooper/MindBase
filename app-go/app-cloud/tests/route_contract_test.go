package tests

// Route-level authorization / contract matrix for EVERY route in the golden
// inventory. These tests never stub the router: they exercise the real Gin
// middleware chain built by router.New. The per-route valid-credential
// expectations below are the HTTP contract on a fresh, fully wired environment
// (real services over in-memory stores); happy paths with real data live in the
// happy_*_test.go files.

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sort"
	"strings"
	"testing"
	"time"

	"app-cloud/internal/config"
	"app-cloud/internal/model"
	"app-cloud/internal/router"

	"github.com/gin-gonic/gin"
)

type routeKind int

const (
	kindHealth routeKind = iota
	kindMetrics
	kindUser
	kindPublicShare
	kindInternal
	kindMinioEvent
	kindOrphanAdmin
	kindReconcile
	kindAdminReview
)

// splitRoute splits "METHOD /path".
func splitRoute(t *testing.T, key string) (string, string) {
	t.Helper()
	parts := strings.SplitN(key, " ", 2)
	if len(parts) != 2 {
		t.Fatalf("malformed route key %q", key)
	}
	return parts[0], parts[1]
}

// kindOf classifies a manifest route by its auth/contract shape.
func kindOf(t *testing.T, key string) routeKind {
	t.Helper()
	method, path := splitRoute(t, key)
	switch {
	case method == "GET" && path == "/health":
		return kindHealth
	case method == "GET" && path == "/metrics":
		return kindMetrics
	case strings.HasPrefix(path, "/cloud/s/"):
		return kindPublicShare
	case path == "/workspaces" || strings.HasPrefix(path, "/workspaces/"):
		return kindUser
	case strings.HasPrefix(path, "/cloud/"):
		return kindUser
	case path == "/internal/cloud/minio/events":
		return kindMinioEvent
	case path == "/internal/cloud/orphans" || path == "/internal/cloud/orphans/delete":
		return kindOrphanAdmin
	case path == "/internal/cloud/reconcile":
		return kindReconcile
	case strings.HasPrefix(path, "/internal/cloud/admin-review/"):
		return kindAdminReview
	case strings.HasPrefix(path, "/internal/cloud/"):
		return kindInternal
	default:
		t.Fatalf("unclassified manifest route %q — update the contract matrix", key)
		return -1
	}
}

// samplePath replaces every :param segment with "1" so the concrete URL still
// matches the registered route.
func samplePath(path string) string {
	segs := strings.Split(path, "/")
	for i, s := range segs {
		if strings.HasPrefix(s, ":") {
			segs[i] = "1"
		}
	}
	return strings.Join(segs, "/")
}

// withQuery appends the query string to a concrete path.
func withQuery(path, query string) string {
	if query == "" {
		return path
	}
	return path + "?" + query
}

// manifestByKind returns sorted "METHOD /path" keys of one kind.
func manifestByKind(t *testing.T, kind routeKind) []string {
	t.Helper()
	var out []string
	for _, k := range routeManifest {
		if kindOf(t, k) == kind {
			out = append(out, k)
		}
	}
	sort.Strings(out)
	return out
}

func bareEngine(cfg *config.Config) *gin.Engine {
	gin.SetMode(gin.TestMode)
	return router.New(router.Deps{Cfg: cfg})
}

func serveRaw(e *gin.Engine, req *http.Request) *httptest.ResponseRecorder {
	rec := httptest.NewRecorder()
	e.ServeHTTP(rec, req)
	return rec
}

func containsString(list []string, v string) bool {
	for _, s := range list {
		if s == v {
			return true
		}
	}
	return false
}

// ── 1. Protected /cloud/** and /workspaces/** routes ────────────────

// TestProtectedRoutesRejectMissingOrInvalidUID asserts every user-protected
// route sits behind RequireUID: missing X-Uid → 401 and malformed/non-positive
// X-Uid → 401, before any handler/service is touched.
func TestProtectedRoutesRejectMissingOrInvalidUID(t *testing.T) {
	e := bareEngine(&config.Config{})
	keys := manifestByKind(t, kindUser)
	if len(keys) != 50 {
		t.Fatalf("protected route count = %d, want 50", len(keys))
	}
	for _, key := range keys {
		method, path := splitRoute(t, key)
		t.Run(key, func(t *testing.T) {
			for _, tc := range []struct {
				name   string
				header string
				detail string
			}{
				{"missing", "", "未提供认证 token"},
				{"garbage", "not-a-number", "token 无效或已过期"},
				{"zero", "0", "token 无效或已过期"},
				{"negative", "-7", "token 无效或已过期"},
				{"float", "7.5", "token 无效或已过期"},
			} {
				req := httptest.NewRequest(method, samplePath(path), nil)
				if tc.header != "" {
					req.Header.Set("X-Uid", tc.header)
				}
				rec := serveRaw(e, req)
				if rec.Code != http.StatusUnauthorized {
					t.Fatalf("%s X-Uid: status = %d, want 401 (body=%s)", tc.name, rec.Code, rec.Body.String())
				}
				if !strings.Contains(rec.Body.String(), tc.detail) {
					t.Fatalf("%s X-Uid: body = %s, want detail %q", tc.name, rec.Body.String(), tc.detail)
				}
			}
		})
	}
}

// TestProtectedRoutesReachableWithValidUID drives every protected route with a
// valid gateway identity against the fully wired environment and asserts the
// documented contract status/detail for an empty drive (never a route-miss or
// 401). This catches broken wiring while the happy_* tests cover real data.
func TestProtectedRoutesReachableWithValidUID(t *testing.T) {
	env := newCloudEnv(t)
	type want struct {
		code   int
		detail string
	}
	expect := map[string]want{
		// upload
		"POST /cloud/upload/init":                  {http.StatusUnprocessableEntity, "请求参数不合法"},
		"POST /cloud/upload/:upload_uuid/presign":  {http.StatusUnprocessableEntity, "请求参数不合法"},
		"POST /cloud/upload/heartbeat":             {http.StatusOK, ""},
		"POST /cloud/upload/:upload_uuid/complete": {http.StatusUnprocessableEntity, "请求参数不合法"},
		"POST /cloud/upload/:upload_uuid/resume":   {http.StatusBadRequest, ""},
		// folders
		"GET /cloud/folders":               {http.StatusOK, ""},
		"POST /cloud/folders":              {http.StatusUnprocessableEntity, "请求参数不合法"},
		"PATCH /cloud/folders/:folder_id":  {http.StatusUnprocessableEntity, "请求参数不合法"},
		"DELETE /cloud/folders/:folder_id": {http.StatusForbidden, "文件夹不存在"},
		// files
		"GET /cloud/videos":                        {http.StatusOK, ""},
		"GET /cloud/video/:upload_uuid":            {http.StatusNotFound, "File not found"},
		"PATCH /cloud/video/:upload_uuid":          {http.StatusUnprocessableEntity, "请求参数不合法"},
		"DELETE /cloud/video/:upload_uuid":         {http.StatusNotFound, "File not found"},
		"POST /cloud/video/:upload_uuid/process":   {http.StatusNotFound, "File not found"},
		"POST /cloud/video/:upload_uuid/reprocess": {http.StatusNotFound, "File not found"},
		"GET /cloud/video/:upload_uuid/status":     {http.StatusNotFound, "File not found"},
		"GET /cloud/video/:upload_uuid/preview":    {http.StatusNotFound, "File not found"},
		"GET /cloud/video/:upload_uuid/raw":        {http.StatusNotFound, "File not found"},
		"GET /cloud/video/:upload_uuid/hls":        {http.StatusOK, ""},
		"POST /cloud/video/:upload_uuid/hls/retry": {http.StatusOK, ""},
		// quota / search / intelligence
		"GET /cloud/quota":                      {http.StatusOK, ""},
		"GET /cloud/search":                     {http.StatusUnprocessableEntity, "缺少搜索关键词 q"},
		"GET /cloud/video/:upload_uuid/summary": {http.StatusServiceUnavailable, "摘要服务暂不可用"},
		"GET /cloud/video/:upload_uuid/similar": {http.StatusServiceUnavailable, "语义检索暂不可用"},
		"GET /cloud/search/semantic":            {http.StatusServiceUnavailable, "语义检索暂不可用"},
		// trash
		"GET /cloud/trash":                       {http.StatusOK, ""},
		"POST /cloud/trash/:upload_uuid/restore": {http.StatusNotFound, "文件不在回收站中"},
		"DELETE /cloud/trash/:upload_uuid":       {http.StatusNotFound, "文件不在回收站中"},
		"DELETE /cloud/trash":                    {http.StatusOK, ""},
		// owner shares
		"POST /cloud/video/:upload_uuid/share": {http.StatusNotFound, "File not found"},
		"GET /cloud/video/:upload_uuid/shares": {http.StatusNotFound, "File not found"},
		"POST /cloud/folders/:folder_id/share": {http.StatusUnprocessableEntity, "请先阅读并同意分享规范"},
		"GET /cloud/folders/:folder_id/shares": {http.StatusNotFound, "文件夹不存在"},
		"PATCH /cloud/shares/:share_id/code":   {http.StatusUnprocessableEntity, "参数不合法"},
		"DELETE /cloud/shares/:share_id":       {http.StatusNotFound, "分享不存在"},
		// refs
		"POST /cloud/refs":            {http.StatusUnprocessableEntity, "参数不合法"},
		"GET /cloud/refs":             {http.StatusOK, ""},
		"DELETE /cloud/refs/:ref_id":  {http.StatusNotFound, "引用不存在"},
		"GET /cloud/refs/:ref_id/raw": {http.StatusNotFound, "引用不存在"},
		// batch
		"POST /cloud/videos/batch-delete": {http.StatusUnprocessableEntity, "请求参数不合法"},
		"POST /cloud/trash/batch-restore": {http.StatusUnprocessableEntity, "请求参数不合法"},
		"POST /cloud/trash/batch-purge":   {http.StatusUnprocessableEntity, "请求参数不合法"},
		// workspaces
		"GET /workspaces":                                       {http.StatusOK, ""},
		"POST /workspaces":                                      {http.StatusBadRequest, "name 必填"},
		"GET /workspaces/:workspace_id":                         {http.StatusNotFound, "工作区不存在"},
		"PATCH /workspaces/:workspace_id":                       {http.StatusBadRequest, "请求体格式错误"},
		"DELETE /workspaces/:workspace_id":                      {http.StatusNotFound, "工作区不存在"},
		"POST /workspaces/:workspace_id/bindings":               {http.StatusNotFound, "工作区不存在"},
		"DELETE /workspaces/:workspace_id/bindings/:binding_id": {http.StatusNotFound, "绑定不存在"},
		"GET /workspaces/:workspace_id/files":                   {http.StatusNotFound, "工作区不存在"},
	}
	keys := manifestByKind(t, kindUser)
	for _, k := range keys {
		if _, ok := expect[k]; !ok {
			t.Fatalf("protected route %q missing from valid-UID contract table", k)
		}
	}
	for k := range expect {
		if !containsString(keys, k) {
			t.Fatalf("contract table lists %q which is not a protected manifest route", k)
		}
	}
	for _, key := range keys {
		w := expect[key]
		method, path := splitRoute(t, key)
		t.Run(key, func(t *testing.T) {
			res := env.asUID(testUID, method, samplePath(path), nil)
			if res.Code != w.code {
				t.Fatalf("status = %d, want %d (body=%s)", res.Code, w.code, string(res.Body))
			}
			if w.detail != "" && res.detail() != w.detail {
				t.Fatalf("detail = %q, want %q (body=%s)", res.detail(), w.detail, string(res.Body))
			}
		})
	}
}

// ── 2. Internal M2M routes: apikey + ?uid= ─────────────────────────

// TestInternalRoutesRequireApiKeyAndUID exercises the middleware order on all
// 14 /internal/cloud routes behind RequireInternalKey + RequireInternalUID:
// fail-closed 503 when the key is unconfigured, 401 for missing/wrong apikey,
// then 422 for missing/invalid uid (apikey accepted first), and finally the
// documented handler contract with valid credentials.
func TestInternalRoutesRequireApiKeyAndUID(t *testing.T) {
	keys := manifestByKind(t, kindInternal)
	if len(keys) != 14 {
		t.Fatalf("guarded internal route count = %d, want 14", len(keys))
	}
	noKeyEngine := bareEngine(&config.Config{}) // empty internal.api_key → fail closed
	env := newCloudEnv(t)

	type want struct {
		code   int
		detail string
	}
	valid := map[string]want{
		"GET /internal/cloud/summary":               {http.StatusServiceUnavailable, "摘要服务暂不可用"},
		"GET /internal/cloud/similar":               {http.StatusServiceUnavailable, "语义检索暂不可用"},
		"GET /internal/cloud/document-text":         {http.StatusUnprocessableEntity, "缺少 upload_uuid 参数"},
		"GET /internal/cloud/kg/documents":          {http.StatusOK, ""},
		"GET /internal/cloud/kg/document":           {http.StatusUnprocessableEntity, "缺少 upload_uuid 参数"},
		"POST /internal/cloud/folders":              {http.StatusUnprocessableEntity, "请求参数不合法"},
		"GET /internal/cloud/folders":               {http.StatusOK, ""},
		"POST /internal/cloud/files":                {http.StatusBadRequest, "空文件或文件过大"},
		"PUT /internal/cloud/files/:upload_uuid":    {http.StatusNotFound, "文件不存在"},
		"GET /internal/cloud/files":                 {http.StatusOK, ""},
		"GET /internal/cloud/files/:upload_uuid":    {http.StatusNotFound, "文件不存在"},
		"DELETE /internal/cloud/files/:upload_uuid": {http.StatusNotFound, "文件不存在"},
		"POST /internal/cloud/avatar":               {http.StatusBadRequest, "仅支持 PNG / JPG / WebP 图片"},
		"GET /internal/cloud/avatar":                {http.StatusBadRequest, "missing key"},
	}
	for _, k := range keys {
		if _, ok := valid[k]; !ok {
			t.Fatalf("internal route %q missing from contract table", k)
		}
	}
	for k := range valid {
		if !containsString(keys, k) {
			t.Fatalf("contract table lists %q which is not a guarded internal manifest route", k)
		}
	}

	for _, key := range keys {
		w := valid[key]
		method, path := splitRoute(t, key)
		concrete := samplePath(path)
		t.Run(key, func(t *testing.T) {
			// (a) Unconfigured key fails closed before credential comparison.
			req := httptest.NewRequest(method, withQuery(concrete, "uid=7"), nil)
			req.Header.Set("apikey", "anything")
			rec := serveRaw(noKeyEngine, req)
			if rec.Code != http.StatusServiceUnavailable || !strings.Contains(rec.Body.String(), "internal api disabled") {
				t.Fatalf("unconfigured key: %d %s, want 503 internal api disabled", rec.Code, rec.Body.String())
			}
			// (b) Missing / wrong apikey → 401, even without uid (key checked first).
			for _, tc := range []struct {
				name string
				hdr  map[string]string
			}{
				{"missing apikey", nil},
				{"wrong apikey", map[string]string{"apikey": "wrong"}},
				{"wrong bearer", map[string]string{"Authorization": "Bearer wrong"}},
			} {
				r := env.do(method, withQuery(concrete, "uid=7"), nil, tc.hdr)
				if r.Code != http.StatusUnauthorized || r.detail() != "invalid apikey" {
					t.Fatalf("%s: %d %q, want 401 invalid apikey", tc.name, r.Code, r.detail())
				}
			}
			// (c) Valid apikey, missing uid → 422; invalid uid → 422.
			r := env.internal(method, concrete, nil)
			if r.Code != http.StatusUnprocessableEntity || r.detail() != "缺少 uid 参数" {
				t.Fatalf("missing uid: %d %q, want 422 缺少 uid 参数", r.Code, r.detail())
			}
			for _, bad := range []string{"abc", "0", "-3"} {
				r = env.internal(method, withQuery(concrete, "uid="+bad), nil)
				if r.Code != http.StatusUnprocessableEntity || r.detail() != "uid 不合法" {
					t.Fatalf("uid=%s: %d %q, want 422 uid 不合法", bad, r.Code, r.detail())
				}
			}
			// (d) Valid apikey + uid reaches the handler contract. The same call
			// authenticates with Authorization: Bearer (symmetry with apikey).
			for _, mode := range []string{"apikey", "bearer"} {
				var got reqResult
				if mode == "apikey" {
					got = env.internal(method, withQuery(concrete, "uid=7"), nil)
				} else {
					got = env.bearer(testInternalKey, method, withQuery(concrete, "uid=7"), nil)
				}
				if got.Code != w.code {
					t.Fatalf("%s valid creds: status = %d, want %d (body=%s)", mode, got.Code, w.code, string(got.Body))
				}
				if w.detail != "" && got.detail() != w.detail {
					t.Fatalf("%s valid creds: detail = %q, want %q (body=%s)", mode, got.detail(), w.detail, string(got.Body))
				}
			}
		})
	}
}

// ── 3. Public share routes (/cloud/s/*) ─────────────────────────────

// TestPublicShareRoutesContract asserts the public routes sit OUTSIDE
// RequireUID (no X-Uid needed) and enforce their own token/attestation/code
// semantics. Happy-path attestation + access lives in happy_share_test.go.
func TestPublicShareRoutesContract(t *testing.T) {
	env := newCloudEnv(t)
	keys := manifestByKind(t, kindPublicShare)
	if len(keys) != 3 {
		t.Fatalf("public share route count = %d, want 3", len(keys))
	}

	// GET /cloud/s/{token}: unknown token reads uniformly 404 (no auth needed).
	info := doContract(t, env.Engine, http.MethodGet, "/cloud/s/no-such-token", "", nil)
	if info.code != http.StatusNotFound || info.body["detail"] != "分享不存在或已失效" {
		t.Fatalf("unknown share info = %d %v, want 404", info.code, info.body)
	}

	// POST /cloud/s/{token}/attest: malformed body / invalid fingerprint → 422;
	// well-formed fingerprint with a bad/foreign challenge → 412.
	for _, tc := range []struct {
		name string
		body string
	}{
		{"empty body", ""},
		{"bad json", "{"},
		{"short fingerprint", `{"fingerprint":"abc","challenge":"x"}`},
		{"illegal fingerprint chars", `{"fingerprint":"!!!!!!!!!!!!!!!!","challenge":"x"}`},
		{"valid fingerprint no challenge", `{"fingerprint":"abcdef0123456789","challenge":""}`},
	} {
		res := env.do(http.MethodPost, "/cloud/s/no-such-token/attest", tc.body, nil)
		if res.Code != http.StatusUnprocessableEntity && res.Code != http.StatusPreconditionFailed {
			t.Fatalf("attest %s = %d %s", tc.name, res.Code, string(res.Body))
		}
	}
	res := env.do(http.MethodPost, "/cloud/s/no-such-token/attest", `{"fingerprint":"abcdef0123456789","challenge":"forged.challenge.value"}`, nil)
	if res.Code != http.StatusPreconditionFailed || res.detail() != "设备证明已过期，请刷新页面重试" {
		t.Fatalf("attest forged challenge = %d %q, want 412", res.Code, res.detail())
	}

	// POST /cloud/s/{token}/access: device-attestation gate runs first (412
	// without X-Fp/X-Ticket), even for an unknown token.
	for _, tc := range []struct {
		name string
		hdr  map[string]string
	}{
		{"no headers", nil},
		{"bad fingerprint", map[string]string{"X-Fp": "short", "X-Ticket": "x.y.z"}},
		{"valid fp forged ticket", map[string]string{"X-Fp": "abcdef0123456789", "X-Ticket": "aaaa.9999999999.bbbb"}},
	} {
		r := env.do(http.MethodPost, "/cloud/s/no-such-token/access", `{}`, tc.hdr)
		if r.Code != http.StatusPreconditionFailed || r.detail() != "请通过浏览器打开分享页后访问" {
			t.Fatalf("access %s = %d %q, want 412", tc.name, r.Code, r.detail())
		}
	}
}

// ── 4. MinIO event webhook ─────────────────────────────────────────

func TestMinioEventWebhookContract(t *testing.T) {
	m, path := "POST", "/internal/cloud/minio/events"

	// Unconfigured token → fail closed 503, before parsing anything.
	noTok := bareEngine(&config.Config{})
	rec := serveRaw(noTok, newReq(m, path, `{}`, nil))
	if rec.Code != http.StatusServiceUnavailable || !strings.Contains(rec.Body.String(), "minio event settlement disabled") {
		t.Fatalf("unconfigured token = %d %s, want 503", rec.Code, rec.Body.String())
	}

	// Configured token but no upload service wired → 503 after auth.
	noUploadCfg := &config.Config{}
	noUploadCfg.Minio.EventToken = testEventToken
	noUpload := bareEngine(noUploadCfg)
	for _, tc := range []struct {
		name   string
		header string
		code   int
	}{
		{"missing auth", "", http.StatusUnauthorized},
		{"wrong token", "Bearer nope", http.StatusUnauthorized},
		{"valid token", "Bearer " + testEventToken, http.StatusServiceUnavailable},
	} {
		r := doContract(t, noUpload, m, path, "", map[string]string{"Authorization": tc.header})
		if r.code != tc.code {
			t.Fatalf("%s = %d, want %d (body=%v)", tc.name, r.code, tc.code, r.body)
		}
	}

	// Fully wired env: auth → payload validation → idempotent no-op processing.
	env := newCloudEnv(t)
	if r := env.bearer("wrong", m, path, `{}`); r.Code != http.StatusUnauthorized || r.detail() != "unauthorized" {
		t.Fatalf("wrong token = %d %q, want 401 unauthorized", r.Code, r.detail())
	}
	if r := env.bearer(testEventToken, m, path, `{"Records":`); r.Code != http.StatusBadRequest || r.detail() != "invalid event payload" {
		t.Fatalf("invalid payload = %d %q, want 400 invalid event payload", r.Code, r.detail())
	}
	// Non-multipart events are ignored (200 processed: 0).
	r := env.bearer(testEventToken, m, path, `{"EventName":"s3:ObjectCreated:Put","Records":[{"eventName":"s3:ObjectCreated:Put","s3":{"object":{"key":"7/x/file.txt","size":1}}}]}`)
	if r.Code != http.StatusOK || r.JSON["processed"] != float64(0) {
		t.Fatalf("non-complete event = %d %s, want 200 processed 0", r.Code, string(r.Body))
	}
	// CompleteMultipartUpload for an unknown session settles as a no-op
	// (FinalizeFromEvent returns nil; the object is left to the orphan
	// reconciler). The webhook still counts the record as handled: processed 1.
	r = env.bearer(testEventToken, m, path, `{"EventName":"s3:ObjectCreated:CompleteMultipartUpload","Records":[{"eventName":"s3:ObjectCreated:CompleteMultipartUpload","s3":{"object":{"key":"7/11111111-1111-7111-8111-111111111111/file.txt","eTag":"etag"}}}]}`)
	if r.Code != http.StatusOK || r.JSON["processed"] != float64(1) {
		t.Fatalf("orphan complete event = %d %s, want 200 processed 1", r.Code, string(r.Body))
	}
}

// ── 5. Orphan admin routes ─────────────────────────────────────────

func TestOrphanAdminContract(t *testing.T) {
	// Unconfigured token (shared with the MinIO webhook) → fail closed.
	noTok := bareEngine(&config.Config{})
	for _, key := range manifestByKind(t, kindOrphanAdmin) {
		method, path := splitRoute(t, key)
		r := doContract(t, noTok, method, path, "", map[string]string{"Authorization": "Bearer anything"})
		if r.code != http.StatusServiceUnavailable || r.body["detail"] != "orphan admin disabled: token not configured" {
			t.Fatalf("%s unconfigured = %d %v", key, r.code, r.body)
		}
	}

	cfg := &config.Config{}
	cfg.Minio.EventToken = testEventToken
	noRecon := bareEngine(cfg)
	for _, key := range manifestByKind(t, kindOrphanAdmin) {
		method, path := splitRoute(t, key)
		if r := doContract(t, noRecon, method, path, "", nil); r.code != http.StatusUnauthorized || r.body["detail"] != "unauthorized" {
			t.Fatalf("%s missing bearer = %d %v, want 401", key, r.code, r.body)
		}
		if r := doContract(t, noRecon, method, path, "", map[string]string{"Authorization": "Bearer wrong"}); r.code != http.StatusUnauthorized {
			t.Fatalf("%s wrong bearer = %d %v, want 401", key, r.code, r.body)
		}
		r := doContract(t, noRecon, method, path, "", map[string]string{"Authorization": "Bearer " + testEventToken})
		if r.code != http.StatusServiceUnavailable || r.body["detail"] != "reconciler disabled" {
			t.Fatalf("%s no reconciler = %d %v, want 503 reconciler disabled", key, r.code, r.body)
		}
	}

	env := newCloudEnv(t)
	auth := map[string]string{"Authorization": "Bearer " + testEventToken}

	// Validation on the delete endpoint (before any deletion work).
	if r := env.do(http.MethodPost, "/internal/cloud/orphans/delete", `{}`, auth); r.Code != http.StatusUnprocessableEntity || r.detail() != "keys is required" {
		t.Fatalf("delete empty keys = %d %q, want 422", r.Code, r.detail())
	}
	if r := env.do(http.MethodPost, "/internal/cloud/orphans/delete", `{"keys":[]}`, auth); r.Code != http.StatusUnprocessableEntity || r.detail() != "keys is required" {
		t.Fatalf("delete empty array = %d %q, want 422", r.Code, r.detail())
	}
	tooMany, _ := json.Marshal(map[string]any{"keys": make([]string, 1001)})
	if r := env.do(http.MethodPost, "/internal/cloud/orphans/delete", tooMany, auth); r.Code != http.StatusUnprocessableEntity || r.detail() != "too many keys (max 1000 per call)" {
		t.Fatalf("delete >1000 keys = %d %q, want 422", r.Code, r.detail())
	}

	// Seed an old orphan object (72h old, no DB row) + a fresh object (not old
	// enough) + an owned object (DB row). Only the old orphan is reported.
	oldKey := "7/22222222-2222-7222-8222-222222222222/file.txt"
	freshKey := "7/33333333-3333-7333-8333-333333333333/file.txt"
	env.S3.put(oldKey, []byte("orphan-bytes"), "text/plain", time.Now().UTC().Add(-72*time.Hour))
	env.S3.put(freshKey, []byte("fresh-bytes"), "text/plain", time.Now().UTC())
	ownedKey := objectKey(testUID, "55555555-5555-7555-8555-555555555555", "text/plain")
	env.S3.put(ownedKey, []byte("owned-bytes"), "text/plain", time.Now().UTC().Add(-72*time.Hour))
	env.seedFile(&model.CloudFile{UploadUUID: "55555555-5555-7555-8555-555555555555", OriginalName: "owned.txt", MimeType: "text/plain", FileSize: 10, ObjectKey: ownedKey})

	r := env.do(http.MethodGet, "/internal/cloud/orphans?older_hours=48", nil, auth)
	if r.Code != http.StatusOK {
		t.Fatalf("list orphans = %d %s", r.Code, string(r.Body))
	}
	keysAny, _ := r.JSON["orphans"].([]any)
	if len(keysAny) != 1 {
		t.Fatalf("orphans = %v, want exactly the old orphan", r.JSON["orphans"])
	}
	item, _ := keysAny[0].(map[string]any)
	if item["key"] != oldKey || item["uid"] != float64(7) || item["upload_uuid"] != "22222222-2222-7222-8222-222222222222" {
		t.Fatalf("orphan item = %v", item)
	}
	if r.JSON["count"] != float64(1) || r.JSON["older_hours"] != float64(48) || r.JSON["auto_delete"] != false {
		t.Fatalf("orphan envelope = %v", r.JSON)
	}

	// Dry-run is the default: reports would_delete, deletes nothing.
	dry := env.do(http.MethodPost, "/internal/cloud/orphans/delete", `{"keys":["`+oldKey+`","not-a-cloud-key","`+freshKey+`"]}`, auth)
	if dry.Code != http.StatusOK || dry.JSON["dry_run"] != true || dry.JSON["deleted"] != float64(0) {
		t.Fatalf("dry-run delete = %d %s", dry.Code, string(dry.Body))
	}
	dryResults, _ := dry.JSON["results"].([]any)
	if len(dryResults) != 3 {
		t.Fatalf("dry-run results = %v, want 3", dry.JSON["results"])
	}
	if env.S3.object(oldKey) == nil {
		t.Fatal("dry-run must not delete the orphan object")
	}

	// Real deletion: the explicit admin action deletes every verified orphan
	// regardless of age (older_hours only bounds the read-only report); the
	// key-shape check and the DB-row ownership check still protect non-orphans.
	real := env.do(http.MethodPost, "/internal/cloud/orphans/delete", `{"keys":["`+oldKey+`","not-a-cloud-key","`+freshKey+`","`+ownedKey+`"],"dry_run":false}`, auth)
	if real.Code != http.StatusOK || real.JSON["dry_run"] != false || real.JSON["deleted"] != float64(2) {
		t.Fatalf("real delete = %d %s", real.Code, string(real.Body))
	}
	if env.S3.object(oldKey) != nil || env.S3.object(freshKey) != nil {
		t.Fatal("verified orphan objects were not deleted")
	}
	if env.S3.object(ownedKey) == nil {
		t.Fatal("owned object with a live DB row must not be deleted")
	}
	results, _ := real.JSON["results"].([]any)
	if len(results) != 4 {
		t.Fatalf("real delete results = %v, want 4 entries", real.JSON["results"])
	}
	byKey := map[string]map[string]any{}
	for _, raw := range results {
		item, _ := raw.(map[string]any)
		k, _ := item["key"].(string)
		byKey[k] = item
	}
	if byKey[oldKey]["deleted"] != true || byKey[freshKey]["deleted"] != true ||
		byKey["not-a-cloud-key"]["deleted"] != false || byKey[ownedKey]["deleted"] != false {
		t.Fatalf("real delete per-key outcomes = %v", byKey)
	}
}

// ── 6. Reconcile ops endpoint ──────────────────────────────────────

func TestReconcileEndpointContract(t *testing.T) {
	e := bareEngine(&config.Config{})
	if r := doContract(t, e, http.MethodGet, "/internal/cloud/reconcile", "", nil); r.code != http.StatusUnprocessableEntity || r.body["detail"] != "缺少 uid 参数" {
		t.Fatalf("missing uid = %d %v, want 422", r.code, r.body)
	}
	for _, bad := range []string{"abc", "0", "-2"} {
		if r := doContract(t, e, http.MethodGet, "/internal/cloud/reconcile?uid="+bad, "", nil); r.code != http.StatusUnprocessableEntity || r.body["detail"] != "uid 不合法" {
			t.Fatalf("uid=%s = %d %v, want 422", bad, r.code, r.body)
		}
	}

	env := newCloudEnv(t)
	// One active file with its object present + one old orphan object: the
	// report must classify both and stay read-only.
	owned := env.seedFile(&model.CloudFile{UploadUUID: "recon-1", OriginalName: "a.txt", MimeType: "text/plain", FileSize: 5})
	env.S3.put(owned.ObjectKey, []byte("12345"), "text/plain", time.Now().UTC())
	env.S3.put("7/44444444-4444-7444-8444-444444444444/file.txt", []byte("orphan"), "text/plain", time.Now().UTC())

	rep := doContract(t, env.Engine, http.MethodGet, "/internal/cloud/reconcile?uid=7", "", nil)
	if rep.code != http.StatusOK {
		t.Fatalf("reconcile = %d %v", rep.code, rep.body)
	}
	body := rep.body
	if body["uid"] != float64(7) || body["db_active_bytes"] != float64(5) || body["db_active_count"] != float64(1) {
		t.Fatalf("DB side report = %v", body)
	}
	if body["minio_bytes"] != float64(11) || body["minio_count"] != float64(2) {
		t.Fatalf("MinIO side report = %v", body)
	}
	if body["orphan_objects"] != float64(1) || body["missing_objects"] != float64(0) || body["drift_bytes"] != float64(6) {
		t.Fatalf("drift report = %v", body)
	}
	sample, _ := body["orphan_sample"].([]any)
	if len(sample) != 1 || sample[0] != "7/44444444-4444-7444-8444-444444444444/file.txt" {
		t.Fatalf("orphan_sample = %v", body["orphan_sample"])
	}
	// Read-only: the orphan object is still present after the report.
	if env.S3.object("7/44444444-4444-7444-8444-444444444444/file.txt") == nil {
		t.Fatal("reconcile report must not delete orphan objects")
	}
}

// ── 7. Admin review preview ────────────────────────────────────────

func TestAdminReviewPreviewContract(t *testing.T) {
	path := "/internal/cloud/admin-review/shares/1/files/1/preview"
	// Unconfigured token → fail closed 503.
	e := bareEngine(&config.Config{})
	if r := doContract(t, e, http.MethodGet, path, "", map[string]string{"Authorization": "Bearer x"}); r.code != http.StatusServiceUnavailable || r.body["detail"] != "content review preview disabled" {
		t.Fatalf("unconfigured token = %d %v, want 503", r.code, r.body)
	}
	env := newCloudEnv(t)
	for _, hdr := range []map[string]string{nil, {"Authorization": "Bearer wrong"}} {
		r := env.do(http.MethodGet, path, nil, hdr)
		if r.Code != http.StatusUnauthorized || r.detail() != "invalid review token" {
			t.Fatalf("bad review token = %d %q, want 401", r.Code, r.detail())
		}
	}
	auth := map[string]string{"Authorization": "Bearer " + testReviewToken}
	// Path parameter validation happens after auth.
	if r := env.do(http.MethodGet, "/internal/cloud/admin-review/shares/abc/files/1/preview", nil, auth); r.Code != http.StatusUnprocessableEntity || r.detail() != "share_id 不合法" {
		t.Fatalf("bad share_id = %d %q, want 422", r.Code, r.detail())
	}
	if r := env.do(http.MethodGet, "/internal/cloud/admin-review/shares/1/files/abc/preview", nil, auth); r.Code != http.StatusUnprocessableEntity || r.detail() != "file_id 不合法" {
		t.Fatalf("bad file_id = %d %q, want 422", r.Code, r.detail())
	}
	if r := env.do(http.MethodGet, path, nil, auth); r.Code != http.StatusNotFound || r.detail() != "分享或文件不存在" {
		t.Fatalf("unknown share = %d %q, want 404", r.Code, r.detail())
	}
}

// ── 8. Health & metrics ────────────────────────────────────────────

func TestHealthAndMetricsContract(t *testing.T) {
	e := bareEngine(&config.Config{})
	rec := serveRaw(e, httptest.NewRequest(http.MethodGet, "/health", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "\"service\":\"app-cloud\"") {
		t.Fatalf("health = %d %s", rec.Code, rec.Body.String())
	}
	// /metrics is cluster-internal Prometheus exposition (no auth middleware).
	rec = serveRaw(e, httptest.NewRequest(http.MethodGet, "/metrics", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Header().Get("Content-Type"), "text/plain") {
		t.Fatalf("metrics = %d content-type=%q", rec.Code, rec.Header().Get("Content-Type"))
	}
	if !strings.Contains(rec.Body.String(), "go_goroutines") && !strings.Contains(rec.Body.String(), "appcloud_") {
		t.Fatalf("metrics body does not look like Prometheus exposition (len=%d)", rec.Body.Len())
	}
}

// newReq builds a raw request with optional JSON body and headers.
func newReq(method, path, body string, headers map[string]string) *http.Request {
	var req *http.Request
	if body == "" {
		req = httptest.NewRequest(method, path, nil)
	} else {
		req = httptest.NewRequest(method, path, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	return req
}

// contractRes is the (status, parsed JSON) pair the contract table asserts.
type contractRes struct {
	code int
	body map[string]any
}

// doContract issues a body-less request and parses the JSON response.
func doContract(t *testing.T, e *gin.Engine, method, path, _ string, headers map[string]string) contractRes {
	t.Helper()
	code, body := doJSON(t, e, method, path, "", headers)
	return contractRes{code: code, body: body}
}
