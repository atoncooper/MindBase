package tests

// Tests for the per-user (personal) MCP API key surface:
//   /internal/mcp-keys/user/:uid            GET list, POST create
//   /internal/mcp-keys/user/:uid/:keyId     PATCH update
//   .../:keyId/rotate, .../:keyId/revoke    POST
//
// The surface lives OUTSIDE the /api session gate and authenticates with its
// own X-Internal-Key (mcp.user_manage_key). These tests pin the fail-closed
// 503 / wrong-key 401 contract, uid validation, the personal key row shape
// (external / personal / bound_uid=uid / owner_uid=uid / created_by=user:<uid>),
// full lifecycle + audit, owner_uid isolation (other users AND admin-issued
// service keys), rotation preserving owner_uid/bound_uid, and
// admin-console interoperability.

import (
	"bytes"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"app-admin/internal/config"
)

const mcpUserManageSecret = "internal-user-manage-secret"

// Mirrors service.mcpPersonalMaxLiveKeys (a per-user active/disabled quota).
const mcpPersonalMaxLiveKeysForTest = 50

func newPersonalMcpKeyEnv(t *testing.T) *mcpKeyEnv {
	t.Helper()
	env := newMcpKeyEnv(t, "internal-verify-secret")
	env.cfg.MCP.UserManageKey = mcpUserManageSecret
	return env
}

// personalDo calls a personal-key internal endpoint with NO admin session and
// NO Origin header — the same server-to-server trust boundary as verify/issue.
func personalDo(e http.Handler, method, path, internalKey, body string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, path, bytes.NewBufferString(body))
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

func (env *mcpKeyEnv) personalCreate(t *testing.T, uid, body string) (mcpKeyView, string, *httptest.ResponseRecorder) {
	t.Helper()
	rec := personalDo(env.engine, http.MethodPost, "/internal/mcp-keys/user/"+uid, env.cfg.MCP.UserManageKey, body)
	mcpRequireStatus(t, rec, http.StatusCreated, "create personal key")
	var out mcpKeyCreated
	decodeJSON(t, rec.Body.String(), &out)
	return out.Key, out.Secret, rec
}

func (env *mcpKeyEnv) personalList(t *testing.T, uid string) mcpKeyList {
	t.Helper()
	rec := personalDo(env.engine, http.MethodGet, "/internal/mcp-keys/user/"+uid, env.cfg.MCP.UserManageKey, "")
	mcpRequireStatus(t, rec, http.StatusOK, "list personal keys for "+uid)
	var out mcpKeyList
	decodeJSON(t, rec.Body.String(), &out)
	return out
}

// ── auth / config / uid validation ────────────────────────────────────────

func TestMcpPersonalKeyAuthAndConfig(t *testing.T) {
	env := newPersonalMcpKeyEnv(t)
	// Start with the personal surface UNCONFIGURED while verify/issue are set.
	env.cfg.MCP.UserManageKey = ""
	env.cfg.MCP.IssueKey = "internal-issue-secret"

	endpoints := []struct{ method, path, body string }{
		{http.MethodGet, "/internal/mcp-keys/user/123", ""},
		{http.MethodPost, "/internal/mcp-keys/user/123", `{"name":"K","allowedTools":["list_notes"]}`},
		{http.MethodPatch, "/internal/mcp-keys/user/123/mcpk_0000000000000000", `{"name":"n"}`},
		{http.MethodPost, "/internal/mcp-keys/user/123/mcpk_0000000000000000/rotate", `{}`},
		{http.MethodPost, "/internal/mcp-keys/user/123/mcpk_0000000000000000/revoke", `{}`},
	}
	for _, tc := range endpoints {
		rec := personalDo(env.engine, tc.method, tc.path, "anything", tc.body)
		mcpRequireDetail(t, rec, http.StatusServiceUnavailable, "MCP personal key management not configured",
			"personal surface unconfigured "+tc.method+" "+tc.path)
	}
	// Even presenting the verify or issue credential cannot enable an
	// unconfigured personal surface.
	if rec := personalDo(env.engine, http.MethodGet, "/internal/mcp-keys/user/123", env.cfg.MCP.VerifyKey, ""); rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("verify key must not enable personal surface: %d %s", rec.Code, rec.Body.String())
	}
	if rec := personalDo(env.engine, http.MethodGet, "/internal/mcp-keys/user/123", env.cfg.MCP.IssueKey, ""); rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("issue key must not enable personal surface: %d %s", rec.Code, rec.Body.String())
	}
	if n := mcpKeyCount(t); n != 0 {
		t.Fatalf("unconfigured personal surface must not create rows, got %d", n)
	}

	// Configure the personal credential: wrong/missing/borrowed keys are 401
	// before uid or body parsing (malformed uid + malformed body).
	env.cfg.MCP.UserManageKey = mcpUserManageSecret
	for _, key := range []string{"", "wrong", mcpUserManageSecret[:len(mcpUserManageSecret)-1], env.cfg.MCP.VerifyKey, env.cfg.MCP.IssueKey} {
		rec := personalDo(env.engine, http.MethodPost, "/internal/mcp-keys/user/not-a-uid", key, `{`)
		mcpRequireDetail(t, rec, http.StatusUnauthorized, "invalid internal key", "personal auth key="+key)
	}
	// GET is guarded too.
	mcpRequireDetail(t, personalDo(env.engine, http.MethodGet, "/internal/mcp-keys/user/123", "", ""),
		http.StatusUnauthorized, "invalid internal key", "personal list missing key")

	// The personal credential is distinct: it must not authorize verify or issue.
	digest := strings.Repeat("a", 64)
	mcpRequireDetail(t, internalVerify(env.engine, env.cfg.MCP.UserManageKey, fmt.Sprintf(`{"digest":%q}`, digest)),
		http.StatusUnauthorized, "invalid internal key", "user manage key must not verify")
	mcpRequireDetail(t, internalIssue(env.engine, env.cfg.MCP.UserManageKey, "",
		`{"name":"K","callerType":"service","callerName":"svc","allowedTools":["list_notes"]}`),
		http.StatusUnauthorized, "invalid internal key", "user manage key must not issue")

	// :uid must be a positive int64 on every personal route.
	for _, uid := range []string{"0", "-1", "abc", "1.5", "9223372036854775808"} {
		cases := []struct{ method, path, body string }{
			{http.MethodGet, "/internal/mcp-keys/user/" + uid, ""},
			{http.MethodPost, "/internal/mcp-keys/user/" + uid, `{"name":"K","allowedTools":["list_notes"]}`},
			{http.MethodPatch, "/internal/mcp-keys/user/" + uid + "/mcpk_0000000000000000", `{"name":"n"}`},
			{http.MethodPost, "/internal/mcp-keys/user/" + uid + "/mcpk_0000000000000000/rotate", `{}`},
			{http.MethodPost, "/internal/mcp-keys/user/" + uid + "/mcpk_0000000000000000/revoke", `{}`},
		}
		for _, tc := range cases {
			rec := personalDo(env.engine, tc.method, tc.path, mcpUserManageSecret, tc.body)
			mcpRequireDetail(t, rec, http.StatusBadRequest, "uid must be a positive integer",
				"bad uid "+uid+" "+tc.method+" "+tc.path)
		}
	}
	if n := mcpKeyCount(t); n != 0 {
		t.Fatalf("rejected personal requests must not insert rows, got %d", n)
	}
}

// mcp.user_manage_key maps from APPADMIN__MCP__USER_MANAGE_KEY, stays distinct
// from verify/issue, and an empty value is allowed (endpoint fails closed 503).
func TestMcpUserManageKeyConfigEnv(t *testing.T) {
	t.Setenv("APPADMIN__RDBMS__URL", "mysql+aiomysql://u:p@mysql:3306/mind_base")
	t.Setenv("APPADMIN__SEED__USERNAME", "admin")
	t.Setenv("APPADMIN__SEED__PASSWORD", "Strong-Seed-Pass-123")
	t.Setenv("APPADMIN__MCP__USER_MANAGE_KEY", "user-manage-secret")

	cfg, err := config.Load(nil, "")
	if err != nil {
		t.Fatalf("config.Load with mcp user manage key: %v", err)
	}
	if cfg.MCP.UserManageKey != "user-manage-secret" {
		t.Fatalf("mcp.user_manage_key override lost: %q", cfg.MCP.UserManageKey)
	}
	if cfg.MCP.VerifyKey != "" || cfg.MCP.IssueKey != "" {
		t.Fatalf("user manage key must not populate verify/issue keys: %+v", cfg.MCP)
	}
	if err := config.Validate(cfg); err != nil {
		t.Fatalf("valid config with personal key secret rejected: %v", err)
	}

	t.Setenv("APPADMIN__MCP__USER_MANAGE_KEY", "")
	cfg, err = config.Load(nil, "")
	if err != nil {
		t.Fatalf("config.Load without mcp user manage key: %v", err)
	}
	if cfg.MCP.UserManageKey != "" {
		t.Fatalf("empty mcp.user_manage_key leaked: %q", cfg.MCP.UserManageKey)
	}
	if err := config.Validate(cfg); err != nil {
		t.Fatalf("empty mcp.user_manage_key must not fail Validate: %v", err)
	}
}

// ── lifecycle ─────────────────────────────────────────────────────────────

func TestMcpPersonalKeyLifecycleAndAudit(t *testing.T) {
	env := newPersonalMcpKeyEnv(t)
	const uid = "123"
	const target = "/internal/mcp-keys/user/" + uid

	// create A: the body tries to override callerType/callerName/boundUid/
	// ownerUid/createdBy — the server must ignore them and force the identity.
	keyA, secretA, rec := env.personalCreate(t, uid,
		`{"name":"My MCP Key","allowedTools":["list_notes","get_note","list_notes"],"callerType":"service","callerName":"hijack","boundUid":999,"ownerUid":999,"createdBy":"admin"}`)
	if !mcpKeyIDPattern.MatchString(keyA.KeyID) || !mcpRawKeyPattern.MatchString(secretA) {
		t.Fatalf("personal key shapes: keyId=%q secret=%q", keyA.KeyID, secretA)
	}
	if keyA.CallerType != "external" || keyA.CallerName != "personal" {
		t.Fatalf("personal key identity must be forced: %+v", keyA)
	}
	if keyA.BoundUID == nil || *keyA.BoundUID != uid || keyA.OwnerUID == nil || *keyA.OwnerUID != 123 {
		t.Fatalf("personal key binding: boundUid=%v ownerUid=%v", keyA.BoundUID, keyA.OwnerUID)
	}
	if keyA.CreatedBy != "user:123" || keyA.Status != "active" || keyA.ExpiresAt != nil {
		t.Fatalf("personal key metadata: %+v", keyA)
	}
	if len(keyA.AllowedTools) != 2 || keyA.AllowedTools[0] != "list_notes" || keyA.AllowedTools[1] != "get_note" {
		t.Fatalf("personal key allowedTools (deduped): %+v", keyA.AllowedTools)
	}
	if rec.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("create personal key Cache-Control = %q, want no-store", rec.Header().Get("Cache-Control"))
	}
	if strings.Contains(rec.Body.String(), mcpSHA256Hex(secretA)) {
		t.Fatalf("create response leaked digest: %s", rec.Body.String())
	}
	rowA := mcpLoadKey(t, keyA.KeyID)
	if rowA.OwnerUID == nil || *rowA.OwnerUID != 123 || rowA.BoundUID == nil || *rowA.BoundUID != 123 ||
		rowA.CallerType != "external" || rowA.CallerName != "personal" || rowA.CreatedBy != "user:123" {
		t.Fatalf("stored personal key row: %+v", rowA)
	}
	if rowA.KeyHash != mcpSHA256Hex(secretA) || rowA.KeyPrefix != secretA[:12] {
		t.Fatalf("stored credential material mismatch: hash=%q prefix=%q", rowA.KeyHash, rowA.KeyPrefix)
	}
	creates := mcpAuditRows(t, "mcp_key_create")
	if len(creates) != 1 || creates[0].AdminName != "user:123" || creates[0].TargetType == nil ||
		*creates[0].TargetType != "mcp_key" || creates[0].TargetID == nil || *creates[0].TargetID != keyA.KeyID {
		t.Fatalf("personal create audit shape: %+v", creates)
	}
	createDetail := mcpAuditDetail(creates[0])
	for _, want := range []string{"name=My MCP Key", "callerType=external", "callerName=personal", "boundUid=123",
		"ownerUid=123", "user=123", "keyPrefix=" + keyA.KeyPrefix, "allowedTools=list_notes,get_note"} {
		if !strings.Contains(createDetail, want) {
			t.Fatalf("personal create audit detail %q missing %q", createDetail, want)
		}
	}
	if strings.Contains(createDetail, secretA) || strings.Contains(createDetail, mcpSHA256Hex(secretA)) {
		t.Fatalf("personal create audit detail leaked credential material: %s", createDetail)
	}

	// create validation: nothing is inserted on any rejected payload.
	beforeInvalid := mcpKeyCount(t)
	for _, tc := range []struct{ name, body string }{
		{"missing name", `{"allowedTools":["list_notes"]}`},
		{"blank name", `{"name":"   ","allowedTools":["list_notes"]}`},
		{"too long name", fmt.Sprintf(`{"name":%q,"allowedTools":["list_notes"]}`, strings.Repeat("n", 65))},
		{"missing tools", `{"name":"K"}`},
		{"empty tools", `{"name":"K","allowedTools":[]}`},
		{"bad tool", `{"name":"K","allowedTools":["list notes"]}`},
		{"too many tools", fmt.Sprintf(`{"name":"K","allowedTools":%s}`, mcpToolsJSON(65))},
		{"bad expiry", `{"name":"K","allowedTools":["list_notes"],"expiresAt":"tomorrow"}`},
		{"past expiry", `{"name":"K","allowedTools":["list_notes"],"expiresAt":"2000-01-01T00:00:00Z"}`},
		{"malformed json", `{`},
		{"empty body", ``},
	} {
		rec := personalDo(env.engine, http.MethodPost, target, mcpUserManageSecret, tc.body)
		mcpRequireStatus(t, rec, http.StatusBadRequest, "invalid personal create: "+tc.name)
	}
	if after := mcpKeyCount(t); after != beforeInvalid {
		t.Fatalf("rejected personal creates inserted rows: before=%d after=%d", beforeInvalid, after)
	}

	// create B (with expiry) and C, plus another user's key and an admin-issued
	// internal service key (owner_uid NULL).
	expB := time.Now().Add(2 * time.Hour).Truncate(time.Second)
	keyB, secretB, _ := env.personalCreate(t, uid,
		fmt.Sprintf(`{"name":"Second Key","allowedTools":["search_notes"],"expiresAt":%q}`, expB.Format(time.RFC3339)))
	mcpAssertExpiryEqual(t, "personal create expiry", keyB.ExpiresAt, expB)
	keyC, secretC, _ := env.personalCreate(t, uid, `{"name":"Third Key","allowedTools":["list_boards"]}`)
	otherKey, _, _ := env.personalCreate(t, "456", `{"name":"Other User","allowedTools":["list_boards"]}`)
	w := env.adminDo(t, http.MethodPost, "/api/mcp-keys",
		`{"name":"Internal Service 123","callerType":"service","callerName":"app-ts","allowedTools":["list_boards"]}`)
	mcpRequireStatus(t, w, http.StatusCreated, "admin create service key")
	var adminCreated mcpKeyCreated
	decodeJSON(t, w.Body.String(), &adminCreated)
	adminKey := adminCreated.Key
	if adminKey.OwnerUID != nil {
		t.Fatalf("admin-issued key must keep ownerUid null: %+v", adminKey)
	}

	// list: owner_uid = uid only, all keys (admin key and the
	// other user's key are absent), newest first.
	list := env.personalList(t, uid)
	if len(list.Items) != 3 {
		t.Fatalf("personal list for %s = %d items, want 3: %+v", uid, len(list.Items), list.Items)
	}
	wantOrder := []string{keyC.KeyID, keyB.KeyID, keyA.KeyID}
	for i, wantID := range wantOrder {
		if list.Items[i].KeyID != wantID {
			t.Fatalf("personal list order[%d] = %s, want %s (newest first)", i, list.Items[i].KeyID, wantID)
		}
		if list.Items[i].OwnerUID == nil || *list.Items[i].OwnerUID != 123 {
			t.Fatalf("personal list item ownerUid: %+v", list.Items[i])
		}
	}
	listRec := personalDo(env.engine, http.MethodGet, target, mcpUserManageSecret, "")
	for _, leak := range []string{secretA, secretB, secretC, mcpSHA256Hex(secretA), adminKey.KeyID, otherKey.KeyID, `"secret"`, "keyHash"} {
		if strings.Contains(listRec.Body.String(), leak) {
			t.Fatalf("personal list leaked %q: %s", leak, listRec.Body.String())
		}
	}
	if got := env.personalList(t, "456"); len(got.Items) != 1 || got.Items[0].KeyID != otherKey.KeyID {
		t.Fatalf("personal list for 456 = %+v", got.Items)
	}
	emptyRec := personalDo(env.engine, http.MethodGet, "/internal/mcp-keys/user/789", mcpUserManageSecret, "")
	mcpRequireStatus(t, emptyRec, http.StatusOK, "list empty personal keys")
	if emptyRec.Body.String() != `{"items":[]}` {
		t.Fatalf("empty personal list body = %s", emptyRec.Body.String())
	}

	// update B: rename + retool + expiry; identity is untouched.
	newExpiry := time.Now().Add(3 * time.Hour).Truncate(time.Second)
	w = personalDo(env.engine, http.MethodPatch, target+"/"+keyB.KeyID, mcpUserManageSecret,
		fmt.Sprintf(`{"name":"Second Renamed","allowedTools":["get_board","list_boards"],"expiresAt":%q}`, newExpiry.Format(time.RFC3339)))
	mcpRequireStatus(t, w, http.StatusOK, "update personal key")
	var updated mcpKeyLifecycle
	decodeJSON(t, w.Body.String(), &updated)
	if updated.Key.Name != "Second Renamed" || len(updated.Key.AllowedTools) != 2 ||
		updated.Key.AllowedTools[0] != "get_board" || updated.Key.AllowedTools[1] != "list_boards" {
		t.Fatalf("updated personal key fields: %+v", updated.Key)
	}
	if updated.Key.OwnerUID == nil || *updated.Key.OwnerUID != 123 || updated.Key.BoundUID == nil || *updated.Key.BoundUID != "123" ||
		updated.Key.CreatedBy != "user:123" || updated.Key.CallerType != "external" || updated.Key.CallerName != "personal" {
		t.Fatalf("update must preserve personal identity: %+v", updated.Key)
	}
	mcpAssertExpiryEqual(t, "updated personal expiry", updated.Key.ExpiresAt, newExpiry)
	updates := mcpAuditRows(t, "mcp_key_update")
	if len(updates) != 1 || updates[0].AdminName != "user:123" || updates[0].TargetID == nil || *updates[0].TargetID != keyB.KeyID {
		t.Fatalf("personal update audit: %+v", updates)
	}
	updateDetail := mcpAuditDetail(updates[0])
	for _, want := range []string{"ownerUid=123", "user=123", "name=Second Renamed", "allowedTools=get_board,list_boards", "expiresAt="} {
		if !strings.Contains(updateDetail, want) {
			t.Fatalf("personal update audit detail %q missing %q", updateDetail, want)
		}
	}
	if strings.Contains(updateDetail, secretB) || strings.Contains(updateDetail, mcpSHA256Hex(secretB)) {
		t.Fatalf("personal update audit detail leaked credential material: %s", updateDetail)
	}
	// A no-op PATCH (empty object) must not write an audit row.
	w = personalDo(env.engine, http.MethodPatch, target+"/"+keyB.KeyID, mcpUserManageSecret, `{}`)
	mcpRequireStatus(t, w, http.StatusOK, "no-op personal patch")
	if n := len(mcpAuditRows(t, "mcp_key_update")); n != 1 {
		t.Fatalf("no-op personal patch wrote audit rows: %d", n)
	}
	// Validation on PATCH.
	for _, tc := range []struct{ name, body string }{
		{"bad name", `{"name":""}`},
		{"too long name", fmt.Sprintf(`{"name":%q}`, strings.Repeat("n", 65))},
		{"empty tools", `{"allowedTools":[]}`},
		{"bad tool", `{"allowedTools":["Bad Tool"]}`},
		{"too many tools", fmt.Sprintf(`{"allowedTools":%s}`, mcpToolsJSON(65))},
		{"bad expiry", `{"expiresAt":"tomorrow"}`},
		{"past expiry", `{"expiresAt":"2000-01-01T00:00:00Z"}`},
		{"malformed", `{`},
	} {
		rec := personalDo(env.engine, http.MethodPatch, target+"/"+keyB.KeyID, mcpUserManageSecret, tc.body)
		mcpRequireStatus(t, rec, http.StatusBadRequest, "invalid personal patch: "+tc.name)
	}
	if row := mcpLoadKey(t, keyB.KeyID); row.Name != "Second Renamed" {
		t.Fatalf("invalid patches modified key: name=%q", row.Name)
	}
	// The updated key still verifies; it is an external personal key bound to 123.
	if vv := env.mustVerifyValid(t, secretB); vv.KeyID != keyB.KeyID || vv.CallerType != "external" ||
		vv.CallerName != "personal" || vv.BoundUID == nil || *vv.BoundUID != "123" {
		t.Fatalf("updated personal key verify payload: %+v", vv)
	}

	// Ownership 404: unknown key, admin-issued key, and another user's key all
	// return the same 404 detail via PATCH (the same classification is reused
	// for rotate/revoke, asserted below).
	notFound := []struct{ name, path, body string }{
		{"unknown key", target + "/mcpk_0000000000000000", `{"name":"x"}`},
		{"admin-issued key", target + "/" + adminKey.KeyID, `{"name":"x"}`},
		{"another user's key", "/internal/mcp-keys/user/456/" + keyB.KeyID, `{"name":"x"}`},
	}
	for _, tc := range notFound {
		rec := personalDo(env.engine, http.MethodPatch, tc.path, mcpUserManageSecret, tc.body)
		mcpRequireDetail(t, rec, http.StatusNotFound, "MCP API key not found", "personal patch "+tc.name)
	}
	if row := mcpLoadKey(t, keyB.KeyID); row.Name != "Second Renamed" {
		t.Fatalf("cross-owner patch modified key: name=%q", row.Name)
	}
	// rotate/revoke reach the same 404 for another user's key and an admin key.
	mcpRequireDetail(t, personalDo(env.engine, http.MethodPost, "/internal/mcp-keys/user/456/"+keyB.KeyID+"/rotate", mcpUserManageSecret, `{}`),
		http.StatusNotFound, "MCP API key not found", "personal rotate another user's key")
	mcpRequireDetail(t, personalDo(env.engine, http.MethodPost, "/internal/mcp-keys/user/456/"+keyB.KeyID+"/revoke", mcpUserManageSecret, `{}`),
		http.StatusNotFound, "MCP API key not found", "personal revoke another user's key")
	mcpRequireDetail(t, personalDo(env.engine, http.MethodPost, target+"/"+adminKey.KeyID+"/rotate", mcpUserManageSecret, `{}`),
		http.StatusNotFound, "MCP API key not found", "personal rotate admin key")
	mcpRequireDetail(t, personalDo(env.engine, http.MethodPost, target+"/"+adminKey.KeyID+"/revoke", mcpUserManageSecret, `{}`),
		http.StatusNotFound, "MCP API key not found", "personal revoke admin key")
	if row := mcpLoadKey(t, adminKey.KeyID); row.Status != "active" || row.Name != "Internal Service 123" {
		t.Fatalf("personal routes modified admin-issued key: %+v", row)
	}

	// Admin console can still manage a personal key: disable C -> appears as
	// disabled in the owner's list (all statuses are returned).
	w = env.adminDo(t, http.MethodPost, "/api/mcp-keys/"+keyC.KeyID+"/disable", "")
	mcpRequireStatus(t, w, http.StatusOK, "admin disable personal key")
	var disabled mcpKeyLifecycle
	decodeJSON(t, w.Body.String(), &disabled)
	if disabled.Key.Status != "disabled" || disabled.Key.OwnerUID == nil || *disabled.Key.OwnerUID != 123 {
		t.Fatalf("admin-disabled personal key view: %+v", disabled.Key)
	}

	// rotate A: 60s grace, new key inherits metadata AND owner_uid/bound_uid.
	beforeRotate := time.Now()
	w = personalDo(env.engine, http.MethodPost, target+"/"+keyA.KeyID+"/rotate", mcpUserManageSecret, `{"graceSeconds":60}`)
	mcpRequireStatus(t, w, http.StatusOK, "rotate personal key")
	if w.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("rotate personal key Cache-Control = %q, want no-store", w.Header().Get("Cache-Control"))
	}
	var rotA mcpKeyRotated
	decodeJSON(t, w.Body.String(), &rotA)
	if rotA.Key.KeyID == keyA.KeyID || !mcpKeyIDPattern.MatchString(rotA.Key.KeyID) ||
		!mcpRawKeyPattern.MatchString(rotA.Secret) || rotA.Secret == secretA {
		t.Fatalf("rotated personal key shapes: %+v secret=%q", rotA.Key, rotA.Secret)
	}
	if rotA.Key.OwnerUID == nil || *rotA.Key.OwnerUID != 123 || rotA.Key.BoundUID == nil || *rotA.Key.BoundUID != "123" {
		t.Fatalf("rotated personal key must preserve owner_uid/bound_uid: %+v", rotA.Key)
	}
	if rotA.Key.CallerType != "external" || rotA.Key.CallerName != "personal" || rotA.Key.CreatedBy != "user:123" ||
		rotA.Key.Name != "My MCP Key" || len(rotA.Key.AllowedTools) != 2 ||
		rotA.Key.RotatedFrom == nil || *rotA.Key.RotatedFrom != keyA.KeyID || rotA.Key.Status != "active" {
		t.Fatalf("rotated personal key metadata: %+v", rotA.Key)
	}
	if rotA.OldKey.KeyID != keyA.KeyID || rotA.OldKey.Status != "active" ||
		rotA.OldKey.OwnerUID == nil || *rotA.OldKey.OwnerUID != 123 {
		t.Fatalf("old personal key view after rotate: %+v", rotA.OldKey)
	}
	mcpApproxTime(t, "old personal key grace expiry", rotA.OldKey.ExpiresAt, beforeRotate.Add(60*time.Second), 10*time.Second)
	if strings.Contains(w.Body.String(), mcpSHA256Hex(rotA.Secret)) {
		t.Fatalf("rotate personal key response leaked digest: %s", w.Body.String())
	}
	newRow := mcpLoadKey(t, rotA.Key.KeyID)
	if newRow.OwnerUID == nil || *newRow.OwnerUID != 123 || newRow.BoundUID == nil || *newRow.BoundUID != 123 ||
		newRow.KeyHash != mcpSHA256Hex(rotA.Secret) || newRow.RotatedFrom == nil || *newRow.RotatedFrom != keyA.KeyID {
		t.Fatalf("stored rotated personal key row: %+v", newRow)
	}
	if vv := env.mustVerifyValid(t, rotA.Secret); vv.KeyID != rotA.Key.KeyID || vv.CallerType != "external" ||
		vv.CallerName != "personal" || vv.BoundUID == nil || *vv.BoundUID != "123" {
		t.Fatalf("rotated personal key verify payload: %+v", vv)
	}
	if vvOld := env.mustVerifyValid(t, secretA); vvOld.KeyID != keyA.KeyID {
		t.Fatalf("old personal key must stay valid during grace: %+v", vvOld)
	}
	rotates := mcpAuditRows(t, "mcp_key_rotate")
	if len(rotates) != 1 || rotates[0].AdminName != "user:123" || rotates[0].TargetID == nil || *rotates[0].TargetID != rotA.Key.KeyID {
		t.Fatalf("personal rotate audit: %+v", rotates)
	}
	rotateDetail := mcpAuditDetail(rotates[0])
	for _, want := range []string{"ownerUid=123", "user=123", "old=" + keyA.KeyID, "new=" + rotA.Key.KeyID, "graceSeconds=60", "keyPrefix=" + rotA.Key.KeyPrefix} {
		if !strings.Contains(rotateDetail, want) {
			t.Fatalf("personal rotate audit detail %q missing %q", rotateDetail, want)
		}
	}
	for _, leak := range []string{secretA, rotA.Secret, mcpSHA256Hex(secretA), mcpSHA256Hex(rotA.Secret)} {
		if strings.Contains(rotateDetail, leak) {
			t.Fatalf("personal rotate audit detail leaked credential material: %s", rotateDetail)
		}
	}

	// A disabled personal key cannot be rotated (409, same as console).
	mcpRequireDetail(t, personalDo(env.engine, http.MethodPost, target+"/"+keyC.KeyID+"/rotate", mcpUserManageSecret, `{}`),
		http.StatusConflict, "only active MCP API keys can be rotated", "rotate disabled personal key")

	// revoke B (optional body reason).
	w = personalDo(env.engine, http.MethodPost, target+"/"+keyB.KeyID+"/revoke", mcpUserManageSecret, `{"reason":"lost laptop"}`)
	mcpRequireStatus(t, w, http.StatusOK, "revoke personal key")
	var revoked mcpKeyLifecycle
	decodeJSON(t, w.Body.String(), &revoked)
	if revoked.Key.Status != "revoked" || revoked.Key.RevokedAt == nil ||
		revoked.Key.OwnerUID == nil || *revoked.Key.OwnerUID != 123 {
		t.Fatalf("revoked personal key view: %+v", revoked.Key)
	}
	if row := mcpLoadKey(t, keyB.KeyID); row.Status != "revoked" || row.RevokeReason != "lost laptop" ||
		row.RevokedAt == nil || row.OwnerUID == nil || *row.OwnerUID != 123 {
		t.Fatalf("revoked personal key row: %+v", row)
	}
	env.mustVerifyInvalid(t, secretB, "revoked")
	revokes := mcpAuditRows(t, "mcp_key_revoke")
	if len(revokes) != 1 || revokes[0].AdminName != "user:123" || revokes[0].TargetID == nil || *revokes[0].TargetID != keyB.KeyID {
		t.Fatalf("personal revoke audit: %+v", revokes)
	}
	revokeDetail := mcpAuditDetail(revokes[0])
	for _, want := range []string{"ownerUid=123", "user=123", "name=Second Renamed", "reason=lost laptop", "keyPrefix=" + keyB.KeyPrefix} {
		if !strings.Contains(revokeDetail, want) {
			t.Fatalf("personal revoke audit detail %q missing %q", revokeDetail, want)
		}
	}
	if strings.Contains(revokeDetail, secretB) || strings.Contains(revokeDetail, mcpSHA256Hex(secretB)) {
		t.Fatalf("personal revoke audit detail leaked credential material: %s", revokeDetail)
	}

	// Revoked keys are immutable and a repeated revoke is a 409 conflict.
	mcpRequireDetail(t, personalDo(env.engine, http.MethodPost, target+"/"+keyB.KeyID+"/revoke", mcpUserManageSecret, `{}`),
		http.StatusConflict, "MCP API key is already revoked", "repeat personal revoke")
	mcpRequireDetail(t, personalDo(env.engine, http.MethodPatch, target+"/"+keyB.KeyID, mcpUserManageSecret, `{"name":"nope"}`),
		http.StatusConflict, "revoked MCP API key cannot be modified", "patch revoked personal key")
	mcpRequireDetail(t, personalDo(env.engine, http.MethodPost, target+"/"+keyB.KeyID+"/rotate", mcpUserManageSecret, `{}`),
		http.StatusConflict, "revoked MCP API key cannot be modified", "rotate revoked personal key")

	// Final list: live statuses only (active / disabled); revoked key B is
	// hidden from the user list (the admin console still lists it), newest
	// first, owner_uid=123 only. A_new > C > A by insertion order.
	final := env.personalList(t, uid)
	if len(final.Items) != 3 {
		t.Fatalf("final personal list = %d items, want 3: %+v", len(final.Items), final.Items)
	}
	finalOrder := []string{rotA.Key.KeyID, keyC.KeyID, keyA.KeyID}
	finalStatus := map[string]string{rotA.Key.KeyID: "active", keyC.KeyID: "disabled", keyA.KeyID: "active"}
	for i, wantID := range finalOrder {
		it := final.Items[i]
		if it.KeyID != wantID || it.Status != finalStatus[wantID] {
			t.Fatalf("final personal list[%d] = {%s %s}, want {%s %s}", i, it.KeyID, it.Status, wantID, finalStatus[wantID])
		}
		if it.OwnerUID == nil || *it.OwnerUID != 123 {
			t.Fatalf("final personal list[%d] missing ownerUid: %+v", i, it)
		}
	}

	// Audit sweep: no raw key or digest ever written; every personal action
	// carries admin_name user:123. The only admin-actor row is the console
	// disable of key C performed above.
	secrets := []string{secretA, secretB, secretC, rotA.Secret}
	hashes := []string{mcpSHA256Hex(secretA), mcpSHA256Hex(secretB), mcpSHA256Hex(secretC), mcpSHA256Hex(rotA.Secret)}
	for _, row := range mcpAuditRowsLike(t, "mcp_key_%") {
		allowed := row.AdminName == "user:123" ||
			(row.Action == "mcp_key_disable" && row.AdminName == "admin") ||
			(row.Action == "mcp_key_create" && row.AdminName == "admin" && row.TargetID != nil && *row.TargetID == adminKey.KeyID) ||
			(row.Action == "mcp_key_create" && row.AdminName == "user:456" && row.TargetID != nil && *row.TargetID == otherKey.KeyID)
		if !allowed {
			t.Fatalf("unexpected audit actor %q for %s", row.AdminName, row.Action)
		}
		detail := mcpAuditDetail(row)
		for _, leak := range append(append([]string{}, secrets...), hashes...) {
			if leak != "" && strings.Contains(detail, leak) {
				t.Fatalf("audit %s leaked credential material %q: %s", row.Action, leak, detail)
			}
		}
	}
}

// ── owner isolation + admin interoperability ──────────────────────────────

func TestMcpPersonalKeyOwnerIsolationAndAdminInterop(t *testing.T) {
	env := newPersonalMcpKeyEnv(t)

	// Personal key owned by 123, admin-issued service key (owner_uid NULL), and a personal key owned by 456.
	pKey, pSecret, _ := env.personalCreate(t, "123", `{"name":"Personal 123","allowedTools":["list_notes"]}`)
	w := env.adminDo(t, http.MethodPost, "/api/mcp-keys",
		`{"name":"Admin Service 123","callerType":"service","callerName":"app-ts","allowedTools":["list_notes"]}`)
	mcpRequireStatus(t, w, http.StatusCreated, "admin create service key")
	var adminCreated mcpKeyCreated
	decodeJSON(t, w.Body.String(), &adminCreated)
	aKey := adminCreated.Key
	if aKey.OwnerUID != nil {
		t.Fatalf("admin-issued key must keep ownerUid null: %+v", aKey)
	}
	otherKey, _, _ := env.personalCreate(t, "456", `{"name":"Personal 456","allowedTools":["list_notes"]}`)

	// The personal list is scoped by owner_uid, NOT bound_uid: the admin key
	// must not appear.
	list := env.personalList(t, "123")
	if len(list.Items) != 1 || list.Items[0].KeyID != pKey.KeyID {
		t.Fatalf("personal list must scope by owner_uid only: %+v", list.Items)
	}
	if list.Items[0].OwnerUID == nil || *list.Items[0].OwnerUID != 123 {
		t.Fatalf("personal list item ownerUid: %+v", list.Items[0])
	}

	// Admin-issued keys and other users' keys are unreachable through every
	// personal route and answer the identical 404.
	missing := []struct{ name, method, path, body string }{
		{"patch admin key", http.MethodPatch, "/internal/mcp-keys/user/123/" + aKey.KeyID, `{"name":"hijack"}`},
		{"rotate admin key", http.MethodPost, "/internal/mcp-keys/user/123/" + aKey.KeyID + "/rotate", `{}`},
		{"revoke admin key", http.MethodPost, "/internal/mcp-keys/user/123/" + aKey.KeyID + "/revoke", `{}`},
		{"patch other user key", http.MethodPatch, "/internal/mcp-keys/user/123/" + otherKey.KeyID, `{"name":"hijack"}`},
		{"rotate other user key", http.MethodPost, "/internal/mcp-keys/user/123/" + otherKey.KeyID + "/rotate", `{}`},
		{"revoke other user key", http.MethodPost, "/internal/mcp-keys/user/123/" + otherKey.KeyID + "/revoke", `{}`},
		{"missing key", http.MethodPatch, "/internal/mcp-keys/user/123/mcpk_0000000000000000", `{"name":"x"}`},
	}
	for _, tc := range missing {
		rec := personalDo(env.engine, tc.method, tc.path, mcpUserManageSecret, tc.body)
		mcpRequireDetail(t, rec, http.StatusNotFound, "MCP API key not found", tc.name)
	}
	if row := mcpLoadKey(t, aKey.KeyID); row.Status != "active" || row.Name != "Admin Service 123" || row.OwnerUID != nil {
		t.Fatalf("admin-issued key changed through personal routes: %+v", row)
	}
	if row := mcpLoadKey(t, otherKey.KeyID); row.Status != "active" || row.Name != "Personal 456" {
		t.Fatalf("other user's personal key changed through 123's routes: %+v", row)
	}
	if got := env.personalList(t, "456"); len(got.Items) != 1 || got.Items[0].KeyID != otherKey.KeyID {
		t.Fatalf("personal list for 456 = %+v", got.Items)
	}

	// Admin console sees every key; personal keys carry ownerUid while
	// admin-issued keys omit it (back-compatible response shape).
	adminListRec := env.adminDo(t, http.MethodGet, "/api/mcp-keys", "")
	mcpRequireStatus(t, adminListRec, http.StatusOK, "admin list all keys")
	body := adminListRec.Body.String()
	var adminList mcpKeyList
	decodeJSON(t, body, &adminList)
	if len(adminList.Items) != 3 {
		t.Fatalf("admin list = %d items, want 3", len(adminList.Items))
	}
	for _, it := range adminList.Items {
		switch it.KeyID {
		case pKey.KeyID, otherKey.KeyID:
			if it.OwnerUID == nil {
				t.Fatalf("admin list must expose ownerUid for personal key %s: %+v", it.KeyID, it)
			}
		case aKey.KeyID:
			if it.OwnerUID != nil {
				t.Fatalf("admin-issued key must keep ownerUid absent: %+v", it)
			}
		}
	}
	if strings.Contains(body, `"ownerUid":null`) {
		t.Fatalf("admin-issued keys must omit ownerUid rather than send null: %s", body)
	}

	// Admin can still manage a personal key: update keeps owner_uid.
	w = env.adminDo(t, http.MethodPatch, "/api/mcp-keys/"+pKey.KeyID, `{"name":"Admin Renamed Personal"}`)
	mcpRequireStatus(t, w, http.StatusOK, "admin patch personal key")
	var adminPatched mcpKeyLifecycle
	decodeJSON(t, w.Body.String(), &adminPatched)
	if adminPatched.Key.OwnerUID == nil || *adminPatched.Key.OwnerUID != 123 || adminPatched.Key.Name != "Admin Renamed Personal" {
		t.Fatalf("admin patch personal key view: %+v", adminPatched.Key)
	}
	// The console must never receive a replacement personal secret.
	w = env.adminDo(t, http.MethodPost, "/api/mcp-keys/"+pKey.KeyID+"/rotate", `{}`)
	mcpRequireStatus(t, w, http.StatusBadRequest, "admin cannot rotate personal key")
	env.mustVerifyValid(t, pSecret)
	// Large uids (> 2^53) survive the :uid path parse and round-trip: boundUid
	// is a JSON string, ownerUid is an int64 on the Go view.
	bigUID := "9007199254740993"
	bigKey, _, _ := env.personalCreate(t, bigUID, `{"name":"Big UID","allowedTools":["list_notes"]}`)
	if bigKey.OwnerUID == nil || *bigKey.OwnerUID != 9007199254740993 || bigKey.BoundUID == nil || *bigKey.BoundUID != bigUID {
		t.Fatalf("large uid personal key binding: %+v", bigKey)
	}
	if got := env.personalList(t, bigUID); len(got.Items) != 1 || got.Items[0].KeyID != bigKey.KeyID {
		t.Fatalf("large uid personal list: %+v", got.Items)
	}
	if got := env.personalList(t, "123"); len(got.Items) != 1 {
		t.Fatalf("large uid key must not leak into 123's list: %+v", got.Items)
	}
	_ = pSecret
}

func TestMcpPersonalKeyQuotaBoundsLiveKeys(t *testing.T) {
	env := newPersonalMcpKeyEnv(t)
	const uid = "777"
	for i := 0; i < mcpPersonalMaxLiveKeysForTest; i++ {
		_, _, rec := env.personalCreate(t, uid, fmt.Sprintf(`{"name":"key %d","allowedTools":["list_notes"]}`, i))
		if rec.Code != http.StatusCreated {
			t.Fatalf("create %d = %d %s", i, rec.Code, rec.Body.String())
		}
	}
	// The next one is rejected with a stable 409 detail. Use a raw request so
	// the helper does not insist on 201.
	rec := personalDo(env.engine, http.MethodPost, "/internal/mcp-keys/user/"+uid, env.cfg.MCP.UserManageKey, `{"name":"one too many","allowedTools":["list_notes"]}`)
	mcpRequireDetail(t, rec, http.StatusConflict, "personal MCP API key limit reached (max 50 active/disabled); revoke unused keys first", "personal key quota")
	list := env.personalList(t, uid)
	if len(list.Items) != mcpPersonalMaxLiveKeysForTest {
		t.Fatalf("list = %d, want %d", len(list.Items), mcpPersonalMaxLiveKeysForTest)
	}
	// Revoking one live key frees a slot for a replacement; the revoked key is
	// hidden from the user list.
	first := list.Items[len(list.Items)-1]
	rec = personalDo(env.engine, http.MethodPost, "/internal/mcp-keys/user/"+uid+"/"+first.KeyID+"/revoke", env.cfg.MCP.UserManageKey, `{}`)
	mcpRequireStatus(t, rec, http.StatusOK, "revoke to free quota")
	_, _, rec = env.personalCreate(t, uid, `{"name":"replacement","allowedTools":["get_note"]}`)
	if rec.Code != http.StatusCreated {
		t.Fatalf("create after revoke = %d %s", rec.Code, rec.Body.String())
	}
	after := env.personalList(t, uid)
	if len(after.Items) != mcpPersonalMaxLiveKeysForTest {
		t.Fatalf("list after replacement = %d, want %d", len(after.Items), mcpPersonalMaxLiveKeysForTest)
	}
	for _, it := range after.Items {
		if it.KeyID == first.KeyID {
			t.Fatalf("revoked key still present in user list: %+v", it)
		}
	}
}
