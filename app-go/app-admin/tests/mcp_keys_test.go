package tests

// MCP API key management tests: console lifecycle (create / list / update /
// disable / enable / rotate / revoke) with audit and secret-leak assertions,
// rotation grace rules, the internal digest verification endpoint (auth,
// failure reasons, fail-closed configuration) and validation / authorization.
// Everything runs against in-memory SQLite through the shared console harness.

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"regexp"
	"strings"
	"testing"
	"time"

	"app-admin/internal/config"
	"app-admin/internal/infra/mysql"
	"app-admin/internal/model"
	"app-admin/internal/repo"
	"app-admin/internal/router"
	"app-admin/internal/service"

	"github.com/gin-gonic/gin"
)

var (
	mcpKeyIDPattern  = regexp.MustCompile(`^mcpk_[0-9a-f]{16}$`)
	mcpRawKeyPattern = regexp.MustCompile(`^mcm_[A-Za-z0-9_-]{43}$`)
)

// ── test environment ─────────────────────────────────────────────────────

type mcpKeyEnv struct {
	engine *gin.Engine
	admin  map[string]string
	viewer map[string]string
	cfg    *config.Config
}

func newMcpKeyEnv(t *testing.T, verifyKey string) *mcpKeyEnv {
	t.Helper()
	setupTestDBs(t)
	if err := repo.EnsureSeedAdmin("admin", "app-admin"); err != nil {
		t.Fatalf("seed admin: %v", err)
	}
	cfg := &config.Config{}
	cfg.MCP.VerifyKey = verifyKey
	e := router.New(cfg, router.Deps{
		Auth:    service.NewAuthService(0),
		Console: service.NewConsoleUserService(),
		McpKeys: service.NewMcpKeyService(),
	})
	admin := loginAs(t, e, "admin", "app-admin")
	w := apiDo(e, http.MethodPost, "/api/console/users",
		`{"username":"viewer","mode":"password","password":"Viewer-Pass-123","role":"viewer"}`, admin)
	if w.Code != http.StatusOK {
		t.Fatalf("seed viewer: got %d, body %s", w.Code, w.Body.String())
	}
	viewer := loginAs(t, e, "viewer", "Viewer-Pass-123")
	return &mcpKeyEnv{engine: e, admin: admin, viewer: viewer, cfg: cfg}
}

func (env *mcpKeyEnv) adminDo(t *testing.T, method, path, body string) *httptest.ResponseRecorder {
	t.Helper()
	return apiDo(env.engine, method, path, body, env.admin)
}

func (env *mcpKeyEnv) viewerDo(t *testing.T, method, path, body string) *httptest.ResponseRecorder {
	t.Helper()
	return apiDo(env.engine, method, path, body, env.viewer)
}

// internalVerify posts to the internal verify endpoint with NO admin session
// and NO Origin header, proving the endpoint sits outside the /api session and
// CSRF gates and relies on X-Internal-Key alone.
func internalVerify(e http.Handler, internalKey, body string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(http.MethodPost, "/internal/mcp-keys/verify", bytes.NewBufferString(body))
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	if internalKey != "" {
		req.Header.Set("X-Internal-Key", internalKey)
	}
	rec := httptest.NewRecorder()
	e.ServeHTTP(rec, req)
	return rec
}

func (env *mcpKeyEnv) verifyRaw(t *testing.T, rawSecret string) *httptest.ResponseRecorder {
	t.Helper()
	return internalVerify(env.engine, env.cfg.MCP.VerifyKey, fmt.Sprintf(`{"digest":%q}`, mcpSHA256Hex(rawSecret)))
}

func (env *mcpKeyEnv) mustVerifyValid(t *testing.T, rawSecret string) mcpKeyVerifyValid {
	t.Helper()
	rec := env.verifyRaw(t, rawSecret)
	mcpRequireStatus(t, rec, http.StatusOK, "verify valid")
	var out mcpKeyVerifyValid
	decodeJSON(t, rec.Body.String(), &out)
	if !out.Valid {
		t.Fatalf("verify expected valid, got %s", rec.Body.String())
	}
	return out
}

func (env *mcpKeyEnv) mustVerifyInvalid(t *testing.T, rawSecret, reason string) {
	t.Helper()
	rec := env.verifyRaw(t, rawSecret)
	mcpRequireStatus(t, rec, http.StatusOK, "verify invalid")
	want := fmt.Sprintf(`{"valid":false,"reason":%q}`, reason)
	if rec.Body.String() != want {
		t.Fatalf("verify: got %s, want %s", rec.Body.String(), want)
	}
}

func (env *mcpKeyEnv) mustCreate(t *testing.T, body string) (mcpKeyView, string) {
	t.Helper()
	w := env.adminDo(t, http.MethodPost, "/api/mcp-keys", body)
	mcpRequireStatus(t, w, http.StatusCreated, "create mcp key")
	var out mcpKeyCreated
	decodeJSON(t, w.Body.String(), &out)
	return out.Key, out.Secret
}

func (env *mcpKeyEnv) mustList(t *testing.T, query string) mcpKeyList {
	t.Helper()
	path := "/api/mcp-keys"
	if query != "" {
		path += "?" + query
	}
	w := env.adminDo(t, http.MethodGet, path, "")
	mcpRequireStatus(t, w, http.StatusOK, "list mcp keys "+query)
	var out mcpKeyList
	decodeJSON(t, w.Body.String(), &out)
	return out
}

// ── wire shapes decoded by the tests ─────────────────────────────────────

type mcpKeyView struct {
	KeyID        string   `json:"keyId"`
	Name         string   `json:"name"`
	CallerType   string   `json:"callerType"`
	CallerName   string   `json:"callerName"`
	KeyPrefix    string   `json:"keyPrefix"`
	AllowedTools []string `json:"allowedTools"`
	BoundUID     *string  `json:"boundUid"`
	Status       string   `json:"status"`
	ExpiresAt    *string  `json:"expiresAt"`
	RotatedFrom  *string  `json:"rotatedFrom"`
	LastUsedAt   *string  `json:"lastUsedAt"`
	CreatedBy    string   `json:"createdBy"`
	CreatedAt    *string  `json:"createdAt"`
	UpdatedAt    *string  `json:"updatedAt"`
	RevokedAt    *string  `json:"revokedAt"`
}

type mcpKeyList struct {
	Items []mcpKeyView `json:"items"`
}

type mcpKeyCreated struct {
	Key    mcpKeyView `json:"key"`
	Secret string     `json:"secret"`
}

type mcpKeyRotated struct {
	Key    mcpKeyView `json:"key"`
	Secret string     `json:"secret"`
	OldKey mcpKeyView `json:"oldKey"`
}

type mcpKeyLifecycle struct {
	Key mcpKeyView `json:"key"`
}

type mcpKeyVerifyValid struct {
	Valid        bool     `json:"valid"`
	KeyID        string   `json:"keyId"`
	CallerType   string   `json:"callerType"`
	CallerName   string   `json:"callerName"`
	AllowedTools []string `json:"allowedTools"`
	BoundUID     *string  `json:"boundUid"`
	ExpiresAt    *string  `json:"expiresAt"`
	LastUsedAt   *string  `json:"lastUsedAt"`
}

type mcpErrBody struct {
	Detail string `json:"detail"`
}

// ── assertion helpers ────────────────────────────────────────────────────

func mcpRequireStatus(t *testing.T, rec *httptest.ResponseRecorder, want int, what string) {
	t.Helper()
	if rec.Code != want {
		t.Fatalf("%s: got %d, want %d, body=%s", what, rec.Code, want, rec.Body.String())
	}
}

func mcpRequireDetail(t *testing.T, rec *httptest.ResponseRecorder, wantStatus int, wantDetail, what string) {
	t.Helper()
	mcpRequireStatus(t, rec, wantStatus, what)
	var body mcpErrBody
	decodeJSON(t, rec.Body.String(), &body)
	if body.Detail != wantDetail {
		t.Fatalf("%s: detail = %q, want %q", what, body.Detail, wantDetail)
	}
}

func mcpSHA256Hex(raw string) string {
	sum := sha256.Sum256([]byte(raw))
	return hex.EncodeToString(sum[:])
}

func mcpAuditDetail(row model.AdminAudit) string {
	if row.Detail == nil {
		return ""
	}
	return *row.Detail
}

func mcpAuditRows(t *testing.T, action string) []model.AdminAudit {
	t.Helper()
	var rows []model.AdminAudit
	if err := mysql.DB.Where("action = ?", action).Order("id ASC").Find(&rows).Error; err != nil {
		t.Fatalf("query %s audits: %v", action, err)
	}
	return rows
}

func mcpAuditRowsLike(t *testing.T, pattern string) []model.AdminAudit {
	t.Helper()
	var rows []model.AdminAudit
	if err := mysql.DB.Where("action LIKE ?", pattern).Order("id ASC").Find(&rows).Error; err != nil {
		t.Fatalf("query %s audits: %v", pattern, err)
	}
	return rows
}

func mcpKeyCount(t *testing.T) int64 {
	t.Helper()
	var n int64
	if err := mysql.DB.Model(&model.McpAPIKey{}).Count(&n).Error; err != nil {
		t.Fatalf("count mcp keys: %v", err)
	}
	return n
}

func mcpLoadKey(t *testing.T, keyID string) model.McpAPIKey {
	t.Helper()
	var row model.McpAPIKey
	if err := mysql.DB.Where("key_id = ?", keyID).First(&row).Error; err != nil {
		t.Fatalf("load mcp key %s: %v", keyID, err)
	}
	return row
}

func mcpApproxTime(t *testing.T, label string, got *string, want time.Time, tolerance time.Duration) {
	t.Helper()
	if got == nil {
		t.Fatalf("%s: expected a timestamp, got null", label)
	}
	parsed, err := time.Parse(time.RFC3339, *got)
	if err != nil {
		t.Fatalf("%s: unparsable timestamp %q: %v", label, *got, err)
	}
	if delta := parsed.Sub(want); delta < -tolerance || delta > tolerance {
		t.Fatalf("%s: got %s, want within %s of %s", label, *got, tolerance, want.Format(time.RFC3339))
	}
}

func mcpAssertExpiryEqual(t *testing.T, label string, got *string, want time.Time) {
	t.Helper()
	if got == nil {
		t.Fatalf("%s: expected expiry %s, got null", label, want.Format(time.RFC3339))
	}
	parsed, err := time.Parse(time.RFC3339, *got)
	if err != nil {
		t.Fatalf("%s: unparsable timestamp %q: %v", label, *got, err)
	}
	if !parsed.Equal(want) {
		t.Fatalf("%s: expiry = %s, want %s", label, *got, want.Format(time.RFC3339))
	}
}

func mcpToolsJSON(n int) string {
	tools := make([]string, 0, n)
	for i := 0; i < n; i++ {
		tools = append(tools, fmt.Sprintf("t%d", i))
	}
	encoded, _ := json.Marshal(tools)
	return string(encoded)
}

// ── lifecycle ────────────────────────────────────────────────────────────

func TestMcpKeysLifecycleAndAudit(t *testing.T) {
	env := newMcpKeyEnv(t, "internal-verify-secret")
	secrets := make([]string, 0, 8)
	hashes := make([]string, 0, 8)

	// Viewer can read the empty list but cannot create.
	w := env.viewerDo(t, http.MethodGet, "/api/mcp-keys", "")
	mcpRequireStatus(t, w, http.StatusOK, "viewer list empty")
	if w.Body.String() != `{"items":[]}` {
		t.Fatalf("empty list body = %s", w.Body.String())
	}
	w = env.viewerDo(t, http.MethodPost, "/api/mcp-keys",
		`{"name":"x","callerType":"service","callerName":"svc","allowedTools":["list_boards"]}`)
	mcpRequireDetail(t, w, http.StatusForbidden, "admin role required", "viewer create")

	// Create an external key bound to a uid above 2^53 (must travel as a string).
	w = env.adminDo(t, http.MethodPost, "/api/mcp-keys",
		`{"name":"Partner Key","callerType":"external","allowedTools":["list_boards","get_board","list_boards"],"boundUid":"9007199254740993"}`)
	mcpRequireStatus(t, w, http.StatusCreated, "create external key")
	createBody := w.Body.String()
	var created mcpKeyCreated
	decodeJSON(t, createBody, &created)
	ext, extSecret := created.Key, created.Secret
	secrets = append(secrets, extSecret)
	if !mcpKeyIDPattern.MatchString(ext.KeyID) {
		t.Fatalf("keyId format: %q", ext.KeyID)
	}
	if !mcpRawKeyPattern.MatchString(extSecret) {
		t.Fatalf("secret format: %q", extSecret)
	}
	if ext.KeyPrefix != extSecret[:12] {
		t.Fatalf("keyPrefix = %q, want first 12 chars of secret", ext.KeyPrefix)
	}
	if ext.Name != "Partner Key" || ext.CallerType != "external" || ext.CallerName != "external" {
		t.Fatalf("external key metadata: %+v", ext)
	}
	if len(ext.AllowedTools) != 2 || ext.AllowedTools[0] != "list_boards" || ext.AllowedTools[1] != "get_board" {
		t.Fatalf("allowedTools must be trimmed/deduped: %+v", ext.AllowedTools)
	}
	if ext.BoundUID == nil || *ext.BoundUID != "9007199254740993" {
		t.Fatalf("boundUid must round-trip as a string: %+v", ext.BoundUID)
	}
	if ext.Status != "active" || ext.ExpiresAt != nil || ext.RotatedFrom != nil ||
		ext.LastUsedAt != nil || ext.RevokedAt != nil {
		t.Fatalf("new key state: %+v", ext)
	}
	if ext.CreatedBy != "admin" || ext.CreatedAt == nil || ext.UpdatedAt == nil {
		t.Fatalf("new key provenance: %+v", ext)
	}
	extHash := mcpSHA256Hex(extSecret)
	hashes = append(hashes, extHash)
	if strings.Count(createBody, extSecret) != 1 {
		t.Fatalf("raw secret must appear exactly once (the secret field): %s", createBody)
	}
	if strings.Contains(createBody, extHash) || strings.Contains(createBody, "keyHash") ||
		strings.Contains(createBody, "key_hash") {
		t.Fatalf("create response leaked digest material: %s", createBody)
	}
	// Only the digest and prefix are persisted; the raw key is never stored.
	row := mcpLoadKey(t, ext.KeyID)
	if row.KeyHash != extHash || row.KeyPrefix != ext.KeyPrefix {
		t.Fatalf("stored credential material mismatch: hash=%q prefix=%q", row.KeyHash, row.KeyPrefix)
	}
	if row.BoundUID == nil || *row.BoundUID != 9007199254740993 {
		t.Fatalf("stored bound_uid = %+v", row.BoundUID)
	}
	if row.AllowedTools != `["list_boards","get_board"]` {
		t.Fatalf("stored allowed_tools = %q", row.AllowedTools)
	}
	if strings.Contains(row.Name, extSecret) || strings.Contains(row.AllowedTools, extSecret) ||
		strings.Contains(row.CallerName, extSecret) || strings.Contains(row.CreatedBy, extSecret) {
		t.Fatal("raw secret was persisted in a non-credential column")
	}
	creates := mcpAuditRows(t, "mcp_key_create")
	if len(creates) != 1 {
		t.Fatalf("create audits = %d, want 1", len(creates))
	}
	createAudit := creates[0]
	if createAudit.AdminName != "admin" || createAudit.TargetType == nil || *createAudit.TargetType != "mcp_key" ||
		createAudit.TargetID == nil || *createAudit.TargetID != ext.KeyID {
		t.Fatalf("create audit shape: %+v", createAudit)
	}
	createDetail := mcpAuditDetail(createAudit)
	for _, want := range []string{
		"name=Partner Key", "callerType=external", "callerName=external",
		"boundUid=9007199254740993", "keyPrefix=" + ext.KeyPrefix,
		"allowedTools=list_boards,get_board",
	} {
		if !strings.Contains(createDetail, want) {
			t.Fatalf("create audit detail %q missing %q", createDetail, want)
		}
	}
	for _, leak := range []string{extSecret, extHash} {
		if strings.Contains(createDetail, leak) {
			t.Fatalf("create audit detail leaked credential material: %s", createDetail)
		}
	}

	// Create a service key: numeric boundUid is accepted and returned as a string.
	w = env.adminDo(t, http.MethodPost, "/api/mcp-keys",
		`{"name":"Service Key","callerType":"service","callerName":"content-mcp","allowedTools":["list_boards","get_quiz"],"boundUid":12345}`)
	mcpRequireStatus(t, w, http.StatusCreated, "create service key")
	var svcCreated mcpKeyCreated
	decodeJSON(t, w.Body.String(), &svcCreated)
	svc, svcSecret := svcCreated.Key, svcCreated.Secret
	secrets = append(secrets, svcSecret)
	hashes = append(hashes, mcpSHA256Hex(svcSecret))
	if svc.CallerType != "service" || svc.CallerName != "content-mcp" || svc.BoundUID == nil || *svc.BoundUID != "12345" {
		t.Fatalf("service key metadata: %+v", svc)
	}

	// List: newest first, arrays present, no secret/digest anywhere.
	w = env.adminDo(t, http.MethodGet, "/api/mcp-keys", "")
	mcpRequireStatus(t, w, http.StatusOK, "admin list")
	listBody := w.Body.String()
	var list mcpKeyList
	decodeJSON(t, listBody, &list)
	if len(list.Items) != 2 {
		t.Fatalf("list items = %d, want 2", len(list.Items))
	}
	if list.Items[0].KeyID != svc.KeyID || list.Items[1].KeyID != ext.KeyID {
		t.Fatalf("list must be newest first (created_at desc, id desc): %+v", list.Items)
	}
	for _, leak := range append(append([]string{}, secrets...), hashes...) {
		if strings.Contains(listBody, leak) {
			t.Fatalf("list body leaked credential material %q: %s", leak, listBody)
		}
	}
	if strings.Contains(listBody, "keyHash") || strings.Contains(listBody, "key_hash") ||
		strings.Contains(listBody, `"secret"`) {
		t.Fatalf("list body must not carry secret/hash fields: %s", listBody)
	}
	// Viewer may list too.
	w = env.viewerDo(t, http.MethodGet, "/api/mcp-keys", "")
	mcpRequireStatus(t, w, http.StatusOK, "viewer list")

	// Verify (first valid call): metadata returned, lastUsedAt persisted.
	vv := env.mustVerifyValid(t, extSecret)
	if vv.KeyID != ext.KeyID || vv.CallerType != "external" || vv.CallerName != "external" {
		t.Fatalf("verify metadata: %+v", vv)
	}
	if len(vv.AllowedTools) != 2 || vv.AllowedTools[0] != "list_boards" || vv.AllowedTools[1] != "get_board" {
		t.Fatalf("verify allowedTools: %+v", vv.AllowedTools)
	}
	if vv.BoundUID == nil || *vv.BoundUID != "9007199254740993" || vv.ExpiresAt != nil || vv.LastUsedAt == nil {
		t.Fatalf("verify nullable fields: %+v", vv)
	}
	firstLastUsed := *vv.LastUsedAt
	afterFirst := mcpLoadKey(t, ext.KeyID)
	if afterFirst.LastUsedAt == nil {
		t.Fatal("first valid verify must persist last_used_at")
	}
	// A second verify inside the 60s throttle window must not move lastUsedAt.
	vvRepeat := env.mustVerifyValid(t, extSecret)
	if vvRepeat.LastUsedAt == nil || *vvRepeat.LastUsedAt != firstLastUsed {
		t.Fatalf("throttled lastUsedAt = %v, want %q", vvRepeat.LastUsedAt, firstLastUsed)
	}
	afterSecond := mcpLoadKey(t, ext.KeyID)
	if afterSecond.LastUsedAt == nil || !afterSecond.LastUsedAt.Equal(*afterFirst.LastUsedAt) {
		t.Fatalf("throttle must not rewrite last_used_at: first=%v second=%v", afterFirst.LastUsedAt, afterSecond.LastUsedAt)
	}
	// Service key verify reports boundUid as a string too.
	svcVerify := env.mustVerifyValid(t, svcSecret)
	if svcVerify.KeyID != svc.KeyID || svcVerify.BoundUID == nil || *svcVerify.BoundUID != "12345" {
		t.Fatalf("service verify metadata: %+v", svcVerify)
	}

	// PATCH: rename + retool + set expiry in one call.
	firstExpiry := time.Now().Add(2 * time.Hour).Truncate(time.Second)
	firstExpiryText := firstExpiry.Format(time.RFC3339)
	w = env.adminDo(t, http.MethodPatch, "/api/mcp-keys/"+ext.KeyID,
		fmt.Sprintf(`{"name":"Renamed Key","allowedTools":["get_board"],"expiresAt":%q}`, firstExpiryText))
	mcpRequireStatus(t, w, http.StatusOK, "patch key")
	var patched mcpKeyLifecycle
	decodeJSON(t, w.Body.String(), &patched)
	if patched.Key.Name != "Renamed Key" || len(patched.Key.AllowedTools) != 1 ||
		patched.Key.AllowedTools[0] != "get_board" {
		t.Fatalf("patched key fields: %+v", patched.Key)
	}
	mcpAssertExpiryEqual(t, "patched expiry", patched.Key.ExpiresAt, firstExpiry)
	if patched.Key.LastUsedAt == nil || patched.Key.Status != "active" {
		t.Fatalf("patch must preserve status/lastUsedAt: %+v", patched.Key)
	}
	updates := mcpAuditRows(t, "mcp_key_update")
	if len(updates) != 1 {
		t.Fatalf("update audits after first patch = %d, want 1", len(updates))
	}
	if updates[0].TargetType == nil || *updates[0].TargetType != "mcp_key" || updates[0].TargetID == nil ||
		*updates[0].TargetID != ext.KeyID || updates[0].AdminName != "admin" {
		t.Fatalf("update audit shape: %+v", updates[0])
	}
	updateDetail := mcpAuditDetail(updates[0])
	for _, want := range []string{"fields=name,allowedTools,expiresAt", "name=Renamed Key", "allowedTools=get_board", "expiresAt=" + firstExpiryText} {
		if !strings.Contains(updateDetail, want) {
			t.Fatalf("update audit detail %q missing %q", updateDetail, want)
		}
	}
	for _, leak := range []string{extSecret, extHash} {
		if strings.Contains(updateDetail, leak) {
			t.Fatalf("update audit detail leaked credential material: %s", updateDetail)
		}
	}

	// PATCH omitting expiresAt keeps it; empty string and null both clear it.
	w = env.adminDo(t, http.MethodPatch, "/api/mcp-keys/"+ext.KeyID, `{"name":"Renamed Key 2"}`)
	mcpRequireStatus(t, w, http.StatusOK, "patch rename only")
	var renamed mcpKeyLifecycle
	decodeJSON(t, w.Body.String(), &renamed)
	mcpAssertExpiryEqual(t, "omitted expiry keeps current value", renamed.Key.ExpiresAt, firstExpiry)
	if renamed.Key.Name != "Renamed Key 2" {
		t.Fatalf("rename patch name = %q", renamed.Key.Name)
	}
	w = env.adminDo(t, http.MethodPatch, "/api/mcp-keys/"+ext.KeyID, `{"expiresAt":""}`)
	mcpRequireStatus(t, w, http.StatusOK, "patch clear expiry empty string")
	var cleared mcpKeyLifecycle
	decodeJSON(t, w.Body.String(), &cleared)
	if cleared.Key.ExpiresAt != nil {
		t.Fatalf("empty expiresAt must clear expiry: %v", cleared.Key.ExpiresAt)
	}
	secondExpiry := time.Now().Add(3 * time.Hour).Truncate(time.Second)
	w = env.adminDo(t, http.MethodPatch, "/api/mcp-keys/"+ext.KeyID,
		fmt.Sprintf(`{"expiresAt":%q}`, secondExpiry.Format(time.RFC3339)))
	mcpRequireStatus(t, w, http.StatusOK, "patch set expiry again")
	w = env.adminDo(t, http.MethodPatch, "/api/mcp-keys/"+ext.KeyID, `{"expiresAt":null}`)
	mcpRequireStatus(t, w, http.StatusOK, "patch clear expiry null")
	var clearedNull mcpKeyLifecycle
	decodeJSON(t, w.Body.String(), &clearedNull)
	if clearedNull.Key.ExpiresAt != nil {
		t.Fatalf("null expiresAt must clear expiry: %v", clearedNull.Key.ExpiresAt)
	}
	updates = mcpAuditRows(t, "mcp_key_update")
	if len(updates) != 5 {
		t.Fatalf("update audits = %d, want 5", len(updates))
	}
	for _, idx := range []int{2, 4} {
		if !strings.Contains(mcpAuditDetail(updates[idx]), "expiresAt=null") {
			t.Fatalf("clear-expiry audit detail [%d] = %q", idx, mcpAuditDetail(updates[idx]))
		}
	}

	// Disable: active -> disabled; repeated disable is idempotent and not re-audited.
	w = env.adminDo(t, http.MethodPost, "/api/mcp-keys/"+ext.KeyID+"/disable", "")
	mcpRequireStatus(t, w, http.StatusOK, "disable key")
	var disabled mcpKeyLifecycle
	decodeJSON(t, w.Body.String(), &disabled)
	if disabled.Key.Status != "disabled" {
		t.Fatalf("disable status = %q", disabled.Key.Status)
	}
	disables := mcpAuditRows(t, "mcp_key_disable")
	if len(disables) != 1 || disables[0].TargetID == nil || *disables[0].TargetID != ext.KeyID {
		t.Fatalf("disable audits: %+v", disables)
	}
	disableDetail := mcpAuditDetail(disables[0])
	if !strings.Contains(disableDetail, "name=Renamed Key 2 callerType=external callerName=external keyPrefix="+ext.KeyPrefix) {
		t.Fatalf("disable audit detail = %q", disableDetail)
	}
	w = env.adminDo(t, http.MethodPost, "/api/mcp-keys/"+ext.KeyID+"/disable", "")
	mcpRequireStatus(t, w, http.StatusOK, "disable key idempotent")
	if n := len(mcpAuditRows(t, "mcp_key_disable")); n != 1 {
		t.Fatalf("idempotent disable must not add an audit row, got %d", n)
	}
	env.mustVerifyInvalid(t, extSecret, "disabled")

	// Enable: disabled -> active; repeated enable is idempotent; verify works again.
	w = env.adminDo(t, http.MethodPost, "/api/mcp-keys/"+ext.KeyID+"/enable", "")
	mcpRequireStatus(t, w, http.StatusOK, "enable key")
	var enabled mcpKeyLifecycle
	decodeJSON(t, w.Body.String(), &enabled)
	if enabled.Key.Status != "active" {
		t.Fatalf("enable status = %q", enabled.Key.Status)
	}
	enables := mcpAuditRows(t, "mcp_key_enable")
	if len(enables) != 1 || enables[0].TargetID == nil || *enables[0].TargetID != ext.KeyID {
		t.Fatalf("enable audits: %+v", enables)
	}
	if !strings.Contains(mcpAuditDetail(enables[0]), "name=Renamed Key 2 callerType=external callerName=external keyPrefix="+ext.KeyPrefix) {
		t.Fatalf("enable audit detail = %q", mcpAuditDetail(enables[0]))
	}
	w = env.adminDo(t, http.MethodPost, "/api/mcp-keys/"+ext.KeyID+"/enable", "")
	mcpRequireStatus(t, w, http.StatusOK, "enable key idempotent")
	if n := len(mcpAuditRows(t, "mcp_key_enable")); n != 1 {
		t.Fatalf("idempotent enable must not add an audit row, got %d", n)
	}
	if got := env.mustVerifyValid(t, extSecret); got.KeyID != ext.KeyID {
		t.Fatalf("re-enabled key verify keyId = %q", got.KeyID)
	}

	// Set an expiry that must be inherited by the rotated replacement, then
	// rotate with a 60s grace window.
	thirdExpiry := time.Now().Add(4 * time.Hour).Truncate(time.Second)
	thirdExpiryText := thirdExpiry.Format(time.RFC3339)
	w = env.adminDo(t, http.MethodPatch, "/api/mcp-keys/"+ext.KeyID,
		fmt.Sprintf(`{"expiresAt":%q}`, thirdExpiryText))
	mcpRequireStatus(t, w, http.StatusOK, "patch expiry before rotate")
	var preRotate mcpKeyLifecycle
	decodeJSON(t, w.Body.String(), &preRotate)
	mcpAssertExpiryEqual(t, "pre-rotate expiry", preRotate.Key.ExpiresAt, thirdExpiry)
	if n := len(mcpAuditRows(t, "mcp_key_update")); n != 6 {
		t.Fatalf("update audits before rotate = %d, want 6", n)
	}

	rotateBefore := time.Now()
	w = env.adminDo(t, http.MethodPost, "/api/mcp-keys/"+ext.KeyID+"/rotate", `{"graceSeconds":60}`)
	mcpRequireStatus(t, w, http.StatusOK, "rotate key")
	var rotated mcpKeyRotated
	decodeJSON(t, w.Body.String(), &rotated)
	newKey, newSecret := rotated.Key, rotated.Secret
	secrets = append(secrets, newSecret)
	hashes = append(hashes, mcpSHA256Hex(newSecret))
	if newKey.KeyID == ext.KeyID || !mcpKeyIDPattern.MatchString(newKey.KeyID) {
		t.Fatalf("rotated keyId = %q", newKey.KeyID)
	}
	if !mcpRawKeyPattern.MatchString(newSecret) || newKey.KeyPrefix != newSecret[:12] {
		t.Fatalf("rotated secret/prefix: %q / %q", newSecret, newKey.KeyPrefix)
	}
	if newKey.RotatedFrom == nil || *newKey.RotatedFrom != ext.KeyID {
		t.Fatalf("rotatedFrom = %+v, want %q", newKey.RotatedFrom, ext.KeyID)
	}
	if newKey.Name != "Renamed Key 2" || newKey.CallerType != "external" || newKey.CallerName != "external" ||
		newKey.BoundUID == nil || *newKey.BoundUID != "9007199254740993" {
		t.Fatalf("rotated metadata not inherited: %+v", newKey)
	}
	if len(newKey.AllowedTools) != 1 || newKey.AllowedTools[0] != "get_board" {
		t.Fatalf("rotated allowedTools = %+v", newKey.AllowedTools)
	}
	if newKey.Status != "active" || newKey.CreatedBy != "admin" || newKey.RevokedAt != nil || newKey.LastUsedAt != nil {
		t.Fatalf("rotated key state: %+v", newKey)
	}
	mcpAssertExpiryEqual(t, "rotated replacement inherits old expiry", newKey.ExpiresAt, thirdExpiry)
	if rotated.OldKey.KeyID != ext.KeyID || rotated.OldKey.Status != "active" || rotated.OldKey.RotatedFrom != nil {
		t.Fatalf("old key view: %+v", rotated.OldKey)
	}
	mcpApproxTime(t, "old key grace expiry", rotated.OldKey.ExpiresAt, rotateBefore.Add(60*time.Second), 10*time.Second)
	oldRow := mcpLoadKey(t, ext.KeyID)
	if oldRow.Status != "active" || oldRow.ExpiresAt == nil {
		t.Fatalf("old key row after rotate: status=%q expires=%v", oldRow.Status, oldRow.ExpiresAt)
	}
	newRow := mcpLoadKey(t, newKey.KeyID)
	if newRow.KeyHash != mcpSHA256Hex(newSecret) || newRow.RotatedFrom == nil || *newRow.RotatedFrom != ext.KeyID {
		t.Fatalf("new key row after rotate: %+v", newRow)
	}
	rotates := mcpAuditRows(t, "mcp_key_rotate")
	if len(rotates) != 1 {
		t.Fatalf("rotate audits = %d, want 1", len(rotates))
	}
	if rotates[0].TargetType == nil || *rotates[0].TargetType != "mcp_key" || rotates[0].TargetID == nil ||
		*rotates[0].TargetID != newKey.KeyID {
		t.Fatalf("rotate audit target: %+v", rotates[0])
	}
	rotateDetail := mcpAuditDetail(rotates[0])
	for _, want := range []string{"old=" + ext.KeyID, "new=" + newKey.KeyID, "graceSeconds=60", "name=Renamed Key 2", "keyPrefix=" + newKey.KeyPrefix} {
		if !strings.Contains(rotateDetail, want) {
			t.Fatalf("rotate audit detail %q missing %q", rotateDetail, want)
		}
	}

	// Both keys verify during the grace window; the replacement survives revoke.
	if got := env.mustVerifyValid(t, newSecret); got.KeyID != newKey.KeyID {
		t.Fatalf("new key verify keyId = %q", got.KeyID)
	} else {
		mcpAssertExpiryEqual(t, "verify expiry", got.ExpiresAt, thirdExpiry)
	}
	if got := env.mustVerifyValid(t, extSecret); got.KeyID != ext.KeyID {
		t.Fatalf("old key must stay valid during grace, got keyId %q", got.KeyID)
	}

	// Revoke the old key: any non-revoked key is revocable; revocation is
	// irreversible and the key becomes immutable.
	w = env.adminDo(t, http.MethodPost, "/api/mcp-keys/"+ext.KeyID+"/revoke", `{"reason":"rotated out"}`)
	mcpRequireStatus(t, w, http.StatusOK, "revoke old key")
	var revoked mcpKeyLifecycle
	decodeJSON(t, w.Body.String(), &revoked)
	if revoked.Key.Status != "revoked" || revoked.Key.RevokedAt == nil {
		t.Fatalf("revoked key view: %+v", revoked.Key)
	}
	if row := mcpLoadKey(t, ext.KeyID); row.Status != "revoked" || row.RevokeReason != "rotated out" || row.RevokedAt == nil {
		t.Fatalf("revoked key row: %+v", row)
	}
	env.mustVerifyInvalid(t, extSecret, "revoked")
	revokes := mcpAuditRows(t, "mcp_key_revoke")
	if len(revokes) != 1 || revokes[0].TargetID == nil || *revokes[0].TargetID != ext.KeyID {
		t.Fatalf("revoke audits: %+v", revokes)
	}
	revokeDetail := mcpAuditDetail(revokes[0])
	for _, want := range []string{"name=Renamed Key 2", "reason=rotated out", "keyPrefix=" + ext.KeyPrefix} {
		if !strings.Contains(revokeDetail, want) {
			t.Fatalf("revoke audit detail %q missing %q", revokeDetail, want)
		}
	}
	mcpRequireDetail(t, env.adminDo(t, http.MethodPost, "/api/mcp-keys/"+ext.KeyID+"/revoke", `{}`),
		http.StatusConflict, "MCP API key is already revoked", "repeat revoke")
	mcpRequireDetail(t, env.adminDo(t, http.MethodPost, "/api/mcp-keys/"+ext.KeyID+"/enable", ""),
		http.StatusConflict, "revoked MCP API key cannot be modified", "enable revoked")
	mcpRequireDetail(t, env.adminDo(t, http.MethodPost, "/api/mcp-keys/"+ext.KeyID+"/disable", ""),
		http.StatusConflict, "revoked MCP API key cannot be modified", "disable revoked")
	mcpRequireDetail(t, env.adminDo(t, http.MethodPatch, "/api/mcp-keys/"+ext.KeyID, `{"name":"nope"}`),
		http.StatusConflict, "revoked MCP API key cannot be modified", "patch revoked")
	mcpRequireDetail(t, env.adminDo(t, http.MethodPost, "/api/mcp-keys/"+ext.KeyID+"/rotate", `{}`),
		http.StatusConflict, "revoked MCP API key cannot be modified", "rotate revoked")
	// The replacement key is unaffected by the old key revocation.
	if got := env.mustVerifyValid(t, newSecret); got.KeyID != newKey.KeyID {
		t.Fatalf("replacement key verify keyId = %q", got.KeyID)
	}

	// Every ledger row for the whole lifecycle: target type mcp_key, target id
	// present, all six actions covered, and no raw secret or SHA-256 digest ever
	// written to detail.
	allAudits := mcpAuditRowsLike(t, "mcp_key_%")
	seenActions := make(map[string]bool, 6)
	for _, row := range allAudits {
		if row.TargetType == nil || *row.TargetType != "mcp_key" || row.TargetID == nil || *row.TargetID == "" {
			t.Fatalf("audit row shape: %+v", row)
		}
		if row.AdminName != "admin" {
			t.Fatalf("audit admin = %q, want admin", row.AdminName)
		}
		seenActions[row.Action] = true
		detail := mcpAuditDetail(row)
		for _, leak := range append(append([]string{}, secrets...), hashes...) {
			if leak != "" && strings.Contains(detail, leak) {
				t.Fatalf("audit %s leaked credential material %q: %s", row.Action, leak, detail)
			}
		}
	}
	for _, action := range []string{
		"mcp_key_create", "mcp_key_update", "mcp_key_disable",
		"mcp_key_enable", "mcp_key_rotate", "mcp_key_revoke",
	} {
		if !seenActions[action] {
			t.Fatalf("missing %s audit row; seen=%v", action, seenActions)
		}
	}
	if n := len(mcpAuditRows(t, "mcp_key_create")); n != 2 {
		t.Fatalf("create audits = %d, want 2", n)
	}
	if n := len(mcpAuditRows(t, "mcp_key_update")); n != 6 {
		t.Fatalf("update audits = %d, want 6", n)
	}
}

// ── rotate grace rules ───────────────────────────────────────────────────

func TestMcpKeyRotateGraceRules(t *testing.T) {
	env := newMcpKeyEnv(t, "internal-verify-secret")

	// Default grace (300s): the old key expires at now+300 and the replacement
	// has no expiry (the old key had none).
	keyA, secretA := env.mustCreate(t, `{"name":"Default Grace","callerType":"service","callerName":"svc-default","allowedTools":["list_boards"]}`)
	before := time.Now()
	w := env.adminDo(t, http.MethodPost, "/api/mcp-keys/"+keyA.KeyID+"/rotate", `{}`)
	mcpRequireStatus(t, w, http.StatusOK, "rotate default grace")
	var rotA mcpKeyRotated
	decodeJSON(t, w.Body.String(), &rotA)
	mcpApproxTime(t, "default grace old expiry", rotA.OldKey.ExpiresAt, before.Add(300*time.Second), 10*time.Second)
	if rotA.Key.ExpiresAt != nil {
		t.Fatalf("replacement expiry must be null when old key had none: %v", rotA.Key.ExpiresAt)
	}
	if rotA.Key.RotatedFrom == nil || *rotA.Key.RotatedFrom != keyA.KeyID {
		t.Fatalf("rotatedFrom = %+v", rotA.Key.RotatedFrom)
	}
	if got := env.mustVerifyValid(t, rotA.Secret); got.KeyID != rotA.Key.KeyID {
		t.Fatalf("replacement verify keyId = %q", got.KeyID)
	}
	if got := env.mustVerifyValid(t, secretA); got.KeyID != keyA.KeyID {
		t.Fatalf("old key must verify during default grace, got %q", got.KeyID)
	}

	// graceSeconds=0: old key expires immediately; replacement inherits the old
	// expiry because it still lies beyond now+0.
	expB := time.Now().Add(1 * time.Hour).Truncate(time.Second)
	keyB, secretB := env.mustCreate(t, fmt.Sprintf(`{"name":"Zero Grace","callerType":"service","callerName":"svc-zero","allowedTools":["list_boards"],"expiresAt":%q}`, expB.Format(time.RFC3339)))
	w = env.adminDo(t, http.MethodPost, "/api/mcp-keys/"+keyB.KeyID+"/rotate", `{"graceSeconds":0}`)
	mcpRequireStatus(t, w, http.StatusOK, "rotate grace 0")
	var rotB mcpKeyRotated
	decodeJSON(t, w.Body.String(), &rotB)
	if rotB.OldKey.ExpiresAt == nil {
		t.Fatal("grace 0 old key must carry an expiry")
	}
	oldB, err := time.Parse(time.RFC3339, *rotB.OldKey.ExpiresAt)
	if err != nil {
		t.Fatalf("parse grace-0 old expiry: %v", err)
	}
	if oldB.After(time.Now().Add(2 * time.Second)) {
		t.Fatalf("grace 0 old expiry %v must be immediate", rotB.OldKey.ExpiresAt)
	}
	mcpAssertExpiryEqual(t, "grace 0 replacement inherits old expiry", rotB.Key.ExpiresAt, expB)
	env.mustVerifyInvalid(t, secretB, "expired")
	if got := env.mustVerifyValid(t, rotB.Secret); got.KeyID != rotB.Key.KeyID {
		t.Fatalf("grace-0 replacement verify keyId = %q", got.KeyID)
	}

	// Negative grace clamps to 0.
	keyC, secretC := env.mustCreate(t, `{"name":"Negative Grace","callerType":"service","callerName":"svc-neg","allowedTools":["list_boards"]}`)
	before = time.Now()
	w = env.adminDo(t, http.MethodPost, "/api/mcp-keys/"+keyC.KeyID+"/rotate", `{"graceSeconds":-5}`)
	mcpRequireStatus(t, w, http.StatusOK, "rotate negative grace")
	var rotC mcpKeyRotated
	decodeJSON(t, w.Body.String(), &rotC)
	if rotC.OldKey.ExpiresAt == nil {
		t.Fatal("negative grace old key must carry an expiry")
	}
	oldC, err := time.Parse(time.RFC3339, *rotC.OldKey.ExpiresAt)
	if err != nil {
		t.Fatalf("parse negative-grace old expiry: %v", err)
	}
	if oldC.After(time.Now().Add(2*time.Second)) || oldC.Before(before.Add(-2*time.Second)) {
		t.Fatalf("negative grace must clamp to 0, got expiry %v", rotC.OldKey.ExpiresAt)
	}
	if rotC.Key.ExpiresAt != nil {
		t.Fatalf("negative-grace replacement expiry must be null: %v", rotC.Key.ExpiresAt)
	}
	env.mustVerifyInvalid(t, secretC, "expired")

	// An existing expiry earlier than now+grace is kept on the old key, and the
	// replacement has no expiry.
	expD := time.Now().Add(30 * time.Second).Truncate(time.Second)
	keyD, secretD := env.mustCreate(t, fmt.Sprintf(`{"name":"Earlier Expiry","callerType":"service","callerName":"svc-earlier","allowedTools":["list_boards"],"expiresAt":%q}`, expD.Format(time.RFC3339)))
	w = env.adminDo(t, http.MethodPost, "/api/mcp-keys/"+keyD.KeyID+"/rotate", `{"graceSeconds":300}`)
	mcpRequireStatus(t, w, http.StatusOK, "rotate earlier expiry")
	var rotD mcpKeyRotated
	decodeJSON(t, w.Body.String(), &rotD)
	mcpAssertExpiryEqual(t, "earlier old expiry kept", rotD.OldKey.ExpiresAt, expD)
	if rotD.Key.ExpiresAt != nil {
		t.Fatalf("replacement expiry must be null when old expiry is inside grace: %v", rotD.Key.ExpiresAt)
	}
	if got := env.mustVerifyValid(t, secretD); got.KeyID != keyD.KeyID {
		t.Fatalf("earlier-expiry old key should still verify now, got %q", got.KeyID)
	}
	if got := env.mustVerifyValid(t, rotD.Secret); got.KeyID != rotD.Key.KeyID {
		t.Fatalf("replacement verify keyId = %q", got.KeyID)
	}

	// graceSeconds above the cap clamps to 86400.
	keyE, _ := env.mustCreate(t, `{"name":"High Grace","callerType":"service","callerName":"svc-high","allowedTools":["list_boards"]}`)
	before = time.Now()
	w = env.adminDo(t, http.MethodPost, "/api/mcp-keys/"+keyE.KeyID+"/rotate", `{"graceSeconds":999999}`)
	mcpRequireStatus(t, w, http.StatusOK, "rotate clamped grace")
	var rotE mcpKeyRotated
	decodeJSON(t, w.Body.String(), &rotE)
	mcpApproxTime(t, "clamped grace old expiry", rotE.OldKey.ExpiresAt, before.Add(86400*time.Second), 10*time.Second)
	if rotE.Key.ExpiresAt != nil {
		t.Fatalf("clamped-grace replacement expiry must be null: %v", rotE.Key.ExpiresAt)
	}
	rotates := mcpAuditRows(t, "mcp_key_rotate")
	if len(rotates) != 5 {
		t.Fatalf("rotate audits = %d, want 5", len(rotates))
	}
	if !strings.Contains(mcpAuditDetail(rotates[4]), "graceSeconds=86400") {
		t.Fatalf("clamped rotate audit detail = %q", mcpAuditDetail(rotates[4]))
	}
}

// ── internal verify endpoint security ────────────────────────────────────

func TestMcpKeyVerifyEndpointSecurity(t *testing.T) {
	env := newMcpKeyEnv(t, "internal-verify-secret")
	key, secret := env.mustCreate(t, `{"name":"Verify Target","callerType":"service","callerName":"svc-verify","allowedTools":["list_boards","get_board"]}`)
	digest := mcpSHA256Hex(secret)
	goodBody := fmt.Sprintf(`{"digest":%q}`, digest)

	// X-Internal-Key alone (no admin session, no Origin header) is sufficient.
	rec := internalVerify(env.engine, env.cfg.MCP.VerifyKey, goodBody)
	mcpRequireStatus(t, rec, http.StatusOK, "internal verify")
	if strings.Contains(rec.Body.String(), digest) {
		t.Fatalf("verify response must not echo the digest: %s", rec.Body.String())
	}
	var vv mcpKeyVerifyValid
	decodeJSON(t, rec.Body.String(), &vv)
	if !vv.Valid || vv.KeyID != key.KeyID || vv.CallerType != "service" || vv.CallerName != "svc-verify" {
		t.Fatalf("verify payload: %+v", vv)
	}
	if len(vv.AllowedTools) != 2 || vv.AllowedTools[0] != "list_boards" || vv.AllowedTools[1] != "get_board" {
		t.Fatalf("verify allowedTools: %+v", vv.AllowedTools)
	}
	if vv.BoundUID != nil || vv.ExpiresAt != nil || vv.LastUsedAt == nil {
		t.Fatalf("verify nullable fields: %+v", vv)
	}

	// Header authentication failures: missing / wrong / truncated secret.
	for _, tc := range []struct{ name, header string }{
		{"missing", ""},
		{"wrong", "not-the-key"},
		{"truncated", env.cfg.MCP.VerifyKey[:len(env.cfg.MCP.VerifyKey)-1]},
	} {
		rec := internalVerify(env.engine, tc.header, goodBody)
		mcpRequireDetail(t, rec, http.StatusUnauthorized, "invalid internal key", "verify header "+tc.name)
	}
	// Authentication runs before body parsing: a wrong header plus malformed
	// JSON is still 401.
	rec = internalVerify(env.engine, "wrong", `{`)
	mcpRequireDetail(t, rec, http.StatusUnauthorized, "invalid internal key", "verify wrong header malformed body")

	// Malformed digest / body -> 400.
	for _, tc := range []struct{ name, body string }{
		{"empty digest", `{"digest":""}`},
		{"short digest", `{"digest":"abc"}`},
		{"63 hex", fmt.Sprintf(`{"digest":%q}`, strings.Repeat("a", 63))},
		{"65 hex", fmt.Sprintf(`{"digest":%q}`, strings.Repeat("a", 65))},
		{"uppercase hex", fmt.Sprintf(`{"digest":%q}`, strings.ToUpper(digest))},
		{"non hex", fmt.Sprintf(`{"digest":%q}`, strings.Repeat("g", 64))},
		{"leading space", fmt.Sprintf(`{"digest":%q}`, " "+digest)},
		{"missing field", `{}`},
		{"numeric digest", `{"digest":123}`},
		{"malformed json", `{"digest":`},
		{"empty body", ``},
	} {
		rec := internalVerify(env.engine, env.cfg.MCP.VerifyKey, tc.body)
		mcpRequireStatus(t, rec, http.StatusBadRequest, "verify malformed: "+tc.name)
		var body mcpErrBody
		decodeJSON(t, rec.Body.String(), &body)
		if body.Detail == "" {
			t.Fatalf("verify malformed %s: empty detail in %s", tc.name, rec.Body.String())
		}
	}

	// A well-formed digest that matches no key -> not_found.
	rec = internalVerify(env.engine, env.cfg.MCP.VerifyKey, fmt.Sprintf(`{"digest":%q}`, strings.Repeat("a", 64)))
	mcpRequireStatus(t, rec, http.StatusOK, "verify not_found")
	if rec.Body.String() != `{"valid":false,"reason":"not_found"}` {
		t.Fatalf("not_found body = %s", rec.Body.String())
	}

	// Expired key: active status but past expires_at -> expired. It can still be
	// disabled and re-enabled (status transitions), yet verification stays expired.
	expiredKey, expiredSecret := env.mustCreate(t, `{"name":"Expired Key","callerType":"service","callerName":"svc-expired","allowedTools":["list_boards"]}`)
	if err := mysql.DB.Model(&model.McpAPIKey{}).Where("key_id = ?", expiredKey.KeyID).
		Update("expires_at", time.Now().Add(-time.Minute)).Error; err != nil {
		t.Fatalf("set past expiry: %v", err)
	}
	env.mustVerifyInvalid(t, expiredSecret, "expired")
	w := env.adminDo(t, http.MethodPost, "/api/mcp-keys/"+expiredKey.KeyID+"/disable", "")
	mcpRequireStatus(t, w, http.StatusOK, "disable expired key")
	w = env.adminDo(t, http.MethodPost, "/api/mcp-keys/"+expiredKey.KeyID+"/enable", "")
	mcpRequireStatus(t, w, http.StatusOK, "enable expired key")
	var reenabled mcpKeyLifecycle
	decodeJSON(t, w.Body.String(), &reenabled)
	if reenabled.Key.Status != "active" {
		t.Fatalf("expired key enable status = %q, want active", reenabled.Key.Status)
	}
	env.mustVerifyInvalid(t, expiredSecret, "expired")

	// Disabled key -> disabled.
	disabledKey, disabledSecret := env.mustCreate(t, `{"name":"Disabled Key","callerType":"service","callerName":"svc-disabled","allowedTools":["list_boards"]}`)
	w = env.adminDo(t, http.MethodPost, "/api/mcp-keys/"+disabledKey.KeyID+"/disable", "")
	mcpRequireStatus(t, w, http.StatusOK, "disable verify target")
	env.mustVerifyInvalid(t, disabledSecret, "disabled")

	// Revoked key -> revoked.
	revokedKey, revokedSecret := env.mustCreate(t, `{"name":"Revoked Key","callerType":"service","callerName":"svc-revoked","allowedTools":["list_boards"]}`)
	w = env.adminDo(t, http.MethodPost, "/api/mcp-keys/"+revokedKey.KeyID+"/revoke", `{"reason":"compromised"}`)
	mcpRequireStatus(t, w, http.StatusOK, "revoke verify target")
	env.mustVerifyInvalid(t, revokedSecret, "revoked")

	// Verify must not write audit rows (valid or invalid), and a valid verify
	// must not change the stored configuration timestamp semantic beyond last use.
	auditKey, auditSecret := env.mustCreate(t, `{"name":"Audit Quiet","callerType":"service","callerName":"svc-audit","allowedTools":["list_boards"]}`)
	beforeAudits := len(mcpAuditRowsLike(t, "mcp_key_%"))
	env.mustVerifyValid(t, auditSecret)
	env.mustVerifyInvalid(t, disabledSecret, "disabled")
	if after := len(mcpAuditRowsLike(t, "mcp_key_%")); after != beforeAudits {
		t.Fatalf("verify must not write audit rows: before=%d after=%d", beforeAudits, after)
	}
	_ = auditKey
}

// ── fail-closed configuration ────────────────────────────────────────────

func TestMcpKeyVerifyNotConfigured(t *testing.T) {
	env := newMcpKeyEnv(t, "")
	digest := strings.Repeat("a", 64)
	for _, header := range []string{"", "whatever"} {
		rec := internalVerify(env.engine, header, fmt.Sprintf(`{"digest":%q}`, digest))
		mcpRequireDetail(t, rec, http.StatusServiceUnavailable, "MCP key verification not configured",
			"verify unconfigured header="+header)
	}
	// The console keeps working when the verify key is intentionally empty.
	w := env.adminDo(t, http.MethodGet, "/api/mcp-keys", "")
	mcpRequireStatus(t, w, http.StatusOK, "list with verify key unconfigured")
}

// ── validation, filters and authorization ────────────────────────────────

func TestMcpKeyValidationAndAccess(t *testing.T) {
	env := newMcpKeyEnv(t, "internal-verify-secret")

	invalidCreates := []struct{ name, body string }{
		{"empty object", `{}`},
		{"blank name", `{"name":"   ","callerType":"service","callerName":"svc-a","allowedTools":["list_boards"]}`},
		{"name too long", fmt.Sprintf(`{"name":%q,"callerType":"service","callerName":"svc-a","allowedTools":["list_boards"]}`, strings.Repeat("a", 65))},
		{"missing callerType", `{"name":"K","callerName":"svc-a","allowedTools":["list_boards"]}`},
		{"bad callerType", `{"name":"K","callerType":"user","callerName":"svc-a","allowedTools":["list_boards"]}`},
		{"service without callerName", `{"name":"K","callerType":"service","allowedTools":["list_boards"]}`},
		{"service uppercase callerName", `{"name":"K","callerType":"service","callerName":"Svc-A","allowedTools":["list_boards"]}`},
		{"service dash-leading callerName", `{"name":"K","callerType":"service","callerName":"-svc","allowedTools":["list_boards"]}`},
		{"service space callerName", `{"name":"K","callerType":"service","callerName":"svc a","allowedTools":["list_boards"]}`},
		{"service slash callerName", `{"name":"K","callerType":"service","callerName":"svc/a","allowedTools":["list_boards"]}`},
		{"service callerName too long", fmt.Sprintf(`{"name":"K","callerType":"service","callerName":%q,"allowedTools":["list_boards"]}`, strings.Repeat("a", 65))},
		{"external without boundUid", `{"name":"K","callerType":"external","allowedTools":["list_boards"]}`},
		{"external null boundUid", `{"name":"K","callerType":"external","allowedTools":["list_boards"],"boundUid":null}`},
		{"external zero boundUid", `{"name":"K","callerType":"external","allowedTools":["list_boards"],"boundUid":0}`},
		{"external negative boundUid", `{"name":"K","callerType":"external","allowedTools":["list_boards"],"boundUid":-5}`},
		{"external text boundUid", `{"name":"K","callerType":"external","allowedTools":["list_boards"],"boundUid":"abc"}`},
		{"external decimal boundUid", `{"name":"K","callerType":"external","allowedTools":["list_boards"],"boundUid":1.5}`},
		{"external bool boundUid", `{"name":"K","callerType":"external","allowedTools":["list_boards"],"boundUid":true}`},
		{"external empty string boundUid", `{"name":"K","callerType":"external","allowedTools":["list_boards"],"boundUid":""}`},
		{"service negative boundUid", `{"name":"K","callerType":"service","callerName":"svc-a","allowedTools":["list_boards"],"boundUid":-1}`},
		{"external callerName too long", fmt.Sprintf(`{"name":"K","callerType":"external","callerName":%q,"allowedTools":["list_boards"],"boundUid":1}`, strings.Repeat("x", 65))},
		{"missing allowedTools", `{"name":"K","callerType":"service","callerName":"svc-a"}`},
		{"empty allowedTools", `{"name":"K","callerType":"service","callerName":"svc-a","allowedTools":[]}`},
		{"null allowedTools", `{"name":"K","callerType":"service","callerName":"svc-a","allowedTools":null}`},
		{"uppercase tool", `{"name":"K","callerType":"service","callerName":"svc-a","allowedTools":["List_boards"]}`},
		{"digit-leading tool", `{"name":"K","callerType":"service","callerName":"svc-a","allowedTools":["1tool"]}`},
		{"dash tool", `{"name":"K","callerType":"service","callerName":"svc-a","allowedTools":["bad-tool"]}`},
		{"empty tool", `{"name":"K","callerType":"service","callerName":"svc-a","allowedTools":[""]}`},
		{"space tool", `{"name":"K","callerType":"service","callerName":"svc-a","allowedTools":["a b"]}`},
		{"tool too long", fmt.Sprintf(`{"name":"K","callerType":"service","callerName":"svc-a","allowedTools":[%q]}`, "t"+strings.Repeat("a", 64))},
		{"too many tools", fmt.Sprintf(`{"name":"K","callerType":"service","callerName":"svc-a","allowedTools":%s}`, mcpToolsJSON(65))},
		{"invalid expiresAt", `{"name":"K","callerType":"service","callerName":"svc-a","allowedTools":["list_boards"],"expiresAt":"not-a-date"}`},
		{"date-only expiresAt", `{"name":"K","callerType":"service","callerName":"svc-a","allowedTools":["list_boards"],"expiresAt":"2030-01-01"}`},
		{"past expiresAt", `{"name":"K","callerType":"service","callerName":"svc-a","allowedTools":["list_boards"],"expiresAt":"2020-01-01T00:00:00Z"}`},
		{"numeric expiresAt", `{"name":"K","callerType":"service","callerName":"svc-a","allowedTools":["list_boards"],"expiresAt":12345}`},
		{"malformed json", `{"name":`},
	}
	for _, tc := range invalidCreates {
		w := env.adminDo(t, http.MethodPost, "/api/mcp-keys", tc.body)
		mcpRequireStatus(t, w, http.StatusBadRequest, "invalid create: "+tc.name)
		var body mcpErrBody
		decodeJSON(t, w.Body.String(), &body)
		if body.Detail == "" {
			t.Fatalf("invalid create %s: empty detail in %s", tc.name, w.Body.String())
		}
	}
	if n := mcpKeyCount(t); n != 0 {
		t.Fatalf("rejected creates must not insert rows, got %d", n)
	}

	// Valid service key: trimmed fields, deduped tools, a pattern-valid but
	// unknown tool name accepted, boundUid accepted as a padded string.
	keySvc, _ := env.mustCreate(t, `{"name":"  Service Key  ","callerType":"service","callerName":" svc-a ","allowedTools":["list_boards","future_tool_1","list_boards"],"boundUid":" 42 "}`)
	if keySvc.Name != "Service Key" || keySvc.CallerName != "svc-a" || keySvc.BoundUID == nil || *keySvc.BoundUID != "42" {
		t.Fatalf("service key normalization: %+v", keySvc)
	}
	if len(keySvc.AllowedTools) != 2 || keySvc.AllowedTools[0] != "list_boards" || keySvc.AllowedTools[1] != "future_tool_1" {
		t.Fatalf("service key tools: %+v", keySvc.AllowedTools)
	}

	// Valid external keys: custom callerName, default callerName, numeric uid.
	keyExt, _ := env.mustCreate(t, `{"name":"Partner A Key","callerType":"external","callerName":"Partner A","allowedTools":["get_board"],"boundUid":9007199254740993}`)
	if keyExt.CallerName != "Partner A" || keyExt.BoundUID == nil || *keyExt.BoundUID != "9007199254740993" {
		t.Fatalf("external key with custom callerName: %+v", keyExt)
	}
	keyExtDefault, extDefaultSecret := env.mustCreate(t, `{"name":"External Default","callerType":"external","allowedTools":["list_boards"],"boundUid":"7"}`)
	if keyExtDefault.CallerName != "external" || keyExtDefault.BoundUID == nil || *keyExtDefault.BoundUID != "7" {
		t.Fatalf("external default callerName/boundUid: %+v", keyExtDefault)
	}

	// 64-character name, 64 tools and a future expiry are accepted.
	exp64 := time.Now().Add(24 * time.Hour).Truncate(time.Second)
	key64, _ := env.mustCreate(t, fmt.Sprintf(`{"name":%q,"callerType":"service","callerName":"svc-64","allowedTools":%s,"expiresAt":%q}`,
		strings.Repeat("a", 64), mcpToolsJSON(64), exp64.Format(time.RFC3339)))
	if len(key64.AllowedTools) != 64 {
		t.Fatalf("64-tool key tools = %d", len(key64.AllowedTools))
	}
	mcpAssertExpiryEqual(t, "64-tool key expiry", key64.ExpiresAt, exp64)

	// A local (zone-less) ISO8601 timestamp is interpreted in time.Local.
	localExp := time.Now().Add(2 * time.Hour).Truncate(time.Second)
	keyLocal, _ := env.mustCreate(t, fmt.Sprintf(`{"name":"Local Expiry","callerType":"service","callerName":"svc-local","allowedTools":["list_boards"],"expiresAt":%q}`,
		localExp.Format("2006-01-02T15:04:05")))
	mcpAssertExpiryEqual(t, "local expiry", keyLocal.ExpiresAt, localExp)

	// ── PATCH validation ──
	target := keyExt.KeyID
	invalidPatches := []struct{ name, body string }{
		{"empty name", `{"name":""}`},
		{"blank name", `{"name":"   "}`},
		{"name too long", fmt.Sprintf(`{"name":%q}`, strings.Repeat("x", 65))},
		{"empty tools", `{"allowedTools":[]}`},
		{"invalid tool", `{"allowedTools":["Bad-Tool"]}`},
		{"too many tools", fmt.Sprintf(`{"allowedTools":%s}`, mcpToolsJSON(65))},
		{"past expiry", `{"expiresAt":"2020-01-01T00:00:00Z"}`},
		{"bad expiry", `{"expiresAt":"tomorrow"}`},
		{"date-only expiry", `{"expiresAt":"2030-01-01"}`},
		{"numeric expiry", `{"expiresAt":12345}`},
		{"array expiry", `{"expiresAt":[]}`},
		{"malformed json", `{"name":`},
		{"empty body", ``},
	}
	for _, tc := range invalidPatches {
		w := env.adminDo(t, http.MethodPatch, "/api/mcp-keys/"+target, tc.body)
		mcpRequireStatus(t, w, http.StatusBadRequest, "invalid patch: "+tc.name)
	}
	mcpRequireDetail(t, env.adminDo(t, http.MethodPatch, "/api/mcp-keys/mcpk_0000000000000000", `{"name":"x"}`),
		http.StatusNotFound, "MCP API key not found", "patch unknown key")

	// ── list filters ──
	all := env.mustList(t, "")
	if len(all.Items) != 5 || all.Items[0].KeyID != keyLocal.KeyID {
		t.Fatalf("list must be newest first with 5 keys: %+v", all.Items)
	}
	extList := env.mustList(t, "callerType=external")
	if len(extList.Items) != 2 || extList.Items[0].KeyID != keyExtDefault.KeyID || extList.Items[1].KeyID != keyExt.KeyID {
		t.Fatalf("callerType=external filter: %+v", extList.Items)
	}
	if got := env.mustList(t, "callerType=service"); len(got.Items) != 3 {
		t.Fatalf("callerType=service filter count = %d, want 3", len(got.Items))
	}
	if got := env.mustList(t, "status=active"); len(got.Items) != 5 {
		t.Fatalf("status=active filter count = %d, want 5", len(got.Items))
	}
	if got := env.mustList(t, "status=revoked"); len(got.Items) != 0 {
		t.Fatalf("status=revoked filter count = %d, want 0", len(got.Items))
	}
	// tool is exact membership in allowedTools (not a substring match).
	if got := env.mustList(t, "tool=get_board"); len(got.Items) != 1 || got.Items[0].KeyID != keyExt.KeyID {
		t.Fatalf("tool=get_board filter: %+v", got.Items)
	}
	if got := env.mustList(t, "tool=list_boards"); len(got.Items) != 3 {
		t.Fatalf("tool=list_boards filter count = %d, want 3", len(got.Items))
	}
	if got := env.mustList(t, "tool=t0"); len(got.Items) != 1 || got.Items[0].KeyID != key64.KeyID {
		t.Fatalf("tool=t0 filter: %+v", got.Items)
	}
	if got := env.mustList(t, "tool=t"); len(got.Items) != 0 {
		t.Fatalf("tool filter must be exact, got %d items", len(got.Items))
	}
	// q is a case-insensitive substring over name / callerName / keyId / keyPrefix.
	if got := env.mustList(t, "q=PARTNER"); len(got.Items) != 1 || got.Items[0].KeyID != keyExt.KeyID {
		t.Fatalf("q=PARTNER filter: %+v", got.Items)
	}
	if got := env.mustList(t, "q=svc-64"); len(got.Items) != 1 || got.Items[0].KeyID != key64.KeyID {
		t.Fatalf("q=svc-64 filter: %+v", got.Items)
	}
	if got := env.mustList(t, "q="+keyExtDefault.KeyID); len(got.Items) != 1 || got.Items[0].KeyID != keyExtDefault.KeyID {
		t.Fatalf("q=keyId filter: %+v", got.Items)
	}
	if got := env.mustList(t, "q="+keySvc.KeyPrefix); len(got.Items) != 1 || got.Items[0].KeyID != keySvc.KeyID {
		t.Fatalf("q=keyPrefix filter: %+v", got.Items)
	}
	if got := env.mustList(t, "callerType=service&tool=list_boards"); len(got.Items) != 2 {
		t.Fatalf("combined filters count = %d, want 2", len(got.Items))
	}
	if got := env.mustList(t, "callerType=&status=&tool=&q="); len(got.Items) != 5 {
		t.Fatalf("empty filters must be ignored, got %d items", len(got.Items))
	}
	for _, query := range []string{"callerType=user", "status=deleted", "tool=Bad-Tool", "tool=1tool"} {
		w := env.adminDo(t, http.MethodGet, "/api/mcp-keys?"+query, "")
		mcpRequireStatus(t, w, http.StatusBadRequest, "invalid filter "+query)
	}

	// ── viewer is read-only ──
	w := env.viewerDo(t, http.MethodGet, "/api/mcp-keys", "")
	mcpRequireStatus(t, w, http.StatusOK, "viewer list")
	var viewerList mcpKeyList
	decodeJSON(t, w.Body.String(), &viewerList)
	if len(viewerList.Items) != 5 {
		t.Fatalf("viewer list count = %d, want 5", len(viewerList.Items))
	}
	for _, tc := range []struct{ method, path, body string }{
		{http.MethodPost, "/api/mcp-keys", `{"name":"x","callerType":"service","callerName":"svc-a","allowedTools":["list_boards"]}`},
		{http.MethodPatch, "/api/mcp-keys/" + keySvc.KeyID, `{"name":"hacked"}`},
		{http.MethodPost, "/api/mcp-keys/" + keySvc.KeyID + "/disable", ""},
		{http.MethodPost, "/api/mcp-keys/" + keySvc.KeyID + "/enable", ""},
		{http.MethodPost, "/api/mcp-keys/" + keySvc.KeyID + "/revoke", `{"reason":"x"}`},
		{http.MethodPost, "/api/mcp-keys/" + keySvc.KeyID + "/rotate", `{}`},
	} {
		w := env.viewerDo(t, tc.method, tc.path, tc.body)
		mcpRequireDetail(t, w, http.StatusForbidden, "admin role required", "viewer "+tc.method+" "+tc.path)
	}
	if row := mcpLoadKey(t, keySvc.KeyID); row.Status != "active" || row.Name != "Service Key" {
		t.Fatalf("viewer mutation changed the key: %+v", row)
	}

	// ── unknown key ids -> 404 ──
	for _, tc := range []struct{ method, path, body string }{
		{http.MethodPatch, "/api/mcp-keys/mcpk_0000000000000000", `{"name":"x"}`},
		{http.MethodPost, "/api/mcp-keys/mcpk_0000000000000000/disable", ""},
		{http.MethodPost, "/api/mcp-keys/mcpk_0000000000000000/enable", ""},
		{http.MethodPost, "/api/mcp-keys/mcpk_0000000000000000/revoke", `{}`},
		{http.MethodPost, "/api/mcp-keys/mcpk_0000000000000000/rotate", `{}`},
	} {
		w := env.adminDo(t, tc.method, tc.path, tc.body)
		mcpRequireDetail(t, w, http.StatusNotFound, "MCP API key not found", "unknown key "+tc.method+" "+tc.path)
	}

	// ── state conflicts and idempotency ──
	// Disabled keys can be revoked; the resulting revoked key rejects every
	// transition and verifies as revoked.
	w = env.adminDo(t, http.MethodPost, "/api/mcp-keys/"+keyExtDefault.KeyID+"/disable", "")
	mcpRequireStatus(t, w, http.StatusOK, "disable before revoke")
	w = env.adminDo(t, http.MethodPost, "/api/mcp-keys/"+keyExtDefault.KeyID+"/revoke", "")
	mcpRequireStatus(t, w, http.StatusOK, "revoke disabled key")
	var revokedDisabled mcpKeyLifecycle
	decodeJSON(t, w.Body.String(), &revokedDisabled)
	if revokedDisabled.Key.Status != "revoked" {
		t.Fatalf("revoke disabled key status = %q", revokedDisabled.Key.Status)
	}
	env.mustVerifyInvalid(t, extDefaultSecret, "revoked")

	// Disabled key cannot be rotated; PATCH is allowed on a disabled key.
	w = env.adminDo(t, http.MethodPost, "/api/mcp-keys/"+keyExt.KeyID+"/disable", "")
	mcpRequireStatus(t, w, http.StatusOK, "disable external key")
	mcpRequireDetail(t, env.adminDo(t, http.MethodPost, "/api/mcp-keys/"+keyExt.KeyID+"/rotate", `{}`),
		http.StatusConflict, "only active MCP API keys can be rotated", "rotate disabled key")
	w = env.adminDo(t, http.MethodPatch, "/api/mcp-keys/"+keyExt.KeyID, `{"name":"Disabled Rename"}`)
	mcpRequireStatus(t, w, http.StatusOK, "patch disabled key")
	var disabledPatched mcpKeyLifecycle
	decodeJSON(t, w.Body.String(), &disabledPatched)
	if disabledPatched.Key.Name != "Disabled Rename" || disabledPatched.Key.Status != "disabled" {
		t.Fatalf("patch disabled key result: %+v", disabledPatched.Key)
	}

	// No-op patches and idempotent enable do not add audit rows.
	beforeUpdates := len(mcpAuditRows(t, "mcp_key_update"))
	w = env.adminDo(t, http.MethodPatch, "/api/mcp-keys/"+keySvc.KeyID, `{}`)
	mcpRequireStatus(t, w, http.StatusOK, "no-op patch")
	w = env.adminDo(t, http.MethodPatch, "/api/mcp-keys/"+keySvc.KeyID, `{"name":"Service Key"}`)
	mcpRequireStatus(t, w, http.StatusOK, "same-value patch")
	w = env.adminDo(t, http.MethodPatch, "/api/mcp-keys/"+keySvc.KeyID, `{"expiresAt":null}`)
	mcpRequireStatus(t, w, http.StatusOK, "clear-null on key without expiry")
	if after := len(mcpAuditRows(t, "mcp_key_update")); after != beforeUpdates {
		t.Fatalf("no-op patches must not add audit rows: before=%d after=%d", beforeUpdates, after)
	}
	beforeEnables := len(mcpAuditRows(t, "mcp_key_enable"))
	w = env.adminDo(t, http.MethodPost, "/api/mcp-keys/"+keyLocal.KeyID+"/enable", "")
	mcpRequireStatus(t, w, http.StatusOK, "enable already active key")
	var activeEnable mcpKeyLifecycle
	decodeJSON(t, w.Body.String(), &activeEnable)
	if activeEnable.Key.Status != "active" {
		t.Fatalf("idempotent enable status = %q", activeEnable.Key.Status)
	}
	if after := len(mcpAuditRows(t, "mcp_key_enable")); after != beforeEnables {
		t.Fatalf("idempotent enable must not add audit rows: before=%d after=%d", beforeEnables, after)
	}
}
