package tests

// Tests for the third_party MCP API key caller type and the internal programmable
// issuance endpoint. The existing console lifecycle/verify coverage lives in
// mcp_keys_test.go; this file pins only the extension behaviour.

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// internalIssue posts to the internal key issuance endpoint with no admin
// session and no Origin header (same internal trust boundary as verify).
func internalIssue(e http.Handler, internalKey, operator, body string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(http.MethodPost, "/internal/mcp-keys/issue", bytes.NewBufferString(body))
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	if internalKey != "" {
		req.Header.Set("X-Internal-Key", internalKey)
	}
	if operator != "" {
		req.Header.Set("X-Operator", operator)
	}
	rec := httptest.NewRecorder()
	e.ServeHTTP(rec, req)
	return rec
}

func TestMcpKeyThirdPartyCallerType(t *testing.T) {
	env := newMcpKeyEnv(t, "internal-verify-secret")

	key, secret := env.mustCreate(t, `{"name":"Partner Service","callerType":"third_party","callerName":"partner-acme","allowedTools":["list_notes","get_note"]}`)
	if key.CallerType != "third_party" || key.CallerName != "partner-acme" {
		t.Fatalf("third_party key identity: %+v", key)
	}
	if key.BoundUID != nil {
		t.Fatalf("third_party key must not bind a uid: %+v", key.BoundUID)
	}
	if key.CreatedBy != "admin" {
		t.Fatalf("createdBy = %q, want admin", key.CreatedBy)
	}
	if !mcpRawKeyPattern.MatchString(secret) {
		t.Fatalf("third_party secret shape = %q", secret)
	}

	// The digest verify path returns the third_party caller with no bound uid.
	vv := env.mustVerifyValid(t, secret)
	if vv.CallerType != "third_party" || vv.CallerName != "partner-acme" || vv.BoundUID != nil {
		t.Fatalf("verify third_party payload: %+v", vv)
	}
	if len(vv.AllowedTools) != 2 || vv.AllowedTools[0] != "list_notes" || vv.AllowedTools[1] != "get_note" {
		t.Fatalf("verify third_party allowedTools: %+v", vv.AllowedTools)
	}

	// Validation: third_party needs a service-style callerName and must not
	// carry a boundUid (the acting user arrives per request as X-Uid).
	invalid := []struct{ name, body string }{
		{"missing callerName", `{"name":"K","callerType":"third_party","allowedTools":["list_notes"]}`},
		{"uppercase callerName", `{"name":"K","callerType":"third_party","callerName":"Partner","allowedTools":["list_notes"]}`},
		{"space callerName", `{"name":"K","callerType":"third_party","callerName":"partner acme","allowedTools":["list_notes"]}`},
		{"boundUid with third_party", `{"name":"K","callerType":"third_party","callerName":"partner-acme","allowedTools":["list_notes"],"boundUid":7}`},
		{"boundUid string with third_party", `{"name":"K","callerType":"third_party","callerName":"partner-acme","allowedTools":["list_notes"],"boundUid":"7"}`},
		{"third_party without tools", `{"name":"K","callerType":"third_party","callerName":"partner-acme"}`},
	}
	for _, tc := range invalid {
		w := env.adminDo(t, http.MethodPost, "/api/mcp-keys", tc.body)
		mcpRequireStatus(t, w, http.StatusBadRequest, "invalid third_party create: "+tc.name)
	}
	if n := mcpKeyCount(t); n != 1 {
		t.Fatalf("rejected third_party creates must not insert rows, got %d", n)
	}

	// callerType=third_party is now a valid list filter and matches only itself.
	got := env.mustList(t, "callerType=third_party")
	if len(got.Items) != 1 || got.Items[0].KeyID != key.KeyID {
		t.Fatalf("callerType=third_party filter: %+v", got.Items)
	}
	if ext := env.mustList(t, "callerType=external"); len(ext.Items) != 0 {
		t.Fatalf("external filter should not match third_party: %+v", ext.Items)
	}

	// Rotation copies the caller type and keeps boundUid nil.
	w := env.adminDo(t, http.MethodPost, "/api/mcp-keys/"+key.KeyID+"/rotate", `{"graceSeconds":0}`)
	mcpRequireStatus(t, w, http.StatusOK, "rotate third_party key")
	var rotated mcpKeyRotated
	decodeJSON(t, w.Body.String(), &rotated)
	if rotated.Key.CallerType != "third_party" || rotated.Key.CallerName != "partner-acme" || rotated.Key.BoundUID != nil {
		t.Fatalf("rotated third_party key: %+v", rotated.Key)
	}
	if !mcpRawKeyPattern.MatchString(rotated.Secret) {
		t.Fatalf("rotated secret shape = %q", rotated.Secret)
	}
	if rv := env.mustVerifyValid(t, rotated.Secret); rv.CallerType != "third_party" || rv.KeyID != rotated.Key.KeyID {
		t.Fatalf("rotated third_party verify payload: %+v", rv)
	}
}

func TestMcpKeyInternalIssueEndpoint(t *testing.T) {
	env := newMcpKeyEnv(t, "internal-verify-secret")
	// Issuance has its OWN internal credential; the verify key must not mint keys.
	env.cfg.MCP.IssueKey = "internal-issue-secret"
	issueKey := env.cfg.MCP.IssueKey
	body := `{"name":"Issued Partner Key","callerType":"third_party","callerName":"partner-issued","allowedTools":["list_notes","get_note"]}`

	// Missing / wrong / truncated X-Internal-Key -> 401, before body parsing.
	for _, tc := range []struct{ name, key string }{
		{"missing", ""},
		{"wrong", "not-the-key"},
		{"truncated", issueKey[:len(issueKey)-1]},
	} {
		rec := internalIssue(env.engine, tc.key, "ops-bot", body)
		mcpRequireDetail(t, rec, http.StatusUnauthorized, "invalid internal key", "issue header "+tc.name)
	}
	rec := internalIssue(env.engine, "wrong", "ops-bot", `{`)
	mcpRequireDetail(t, rec, http.StatusUnauthorized, "invalid internal key", "issue wrong header malformed body")

	// The verification credential is deliberately not accepted for issuance:
	// leaking app-content-mcp's verify key must not allow minting new API keys.
	rec = internalIssue(env.engine, env.cfg.MCP.VerifyKey, "ops-bot", body)
	mcpRequireDetail(t, rec, http.StatusUnauthorized, "invalid internal key", "verify key must not authorize issue")

	// Valid issue credential, invalid payload -> 400.
	rec = internalIssue(env.engine, issueKey, "ops-bot", `{`)
	mcpRequireStatus(t, rec, http.StatusBadRequest, "issue malformed body")
	rec = internalIssue(env.engine, issueKey, "ops-bot", `{"name":"K","callerType":"user","allowedTools":["list_notes"]}`)
	mcpRequireStatus(t, rec, http.StatusBadRequest, "issue bad callerType")
	if n := mcpKeyCount(t); n != 0 {
		t.Fatalf("failed issues must not insert rows, got %d", n)
	}

	// Success: no admin session or Origin header is required; the raw secret is
	// returned once and the created key verifies through the internal digest API.
	rec = internalIssue(env.engine, issueKey, "ops-bot", body)
	mcpRequireStatus(t, rec, http.StatusCreated, "issue third_party key")
	var created mcpKeyCreated
	decodeJSON(t, rec.Body.String(), &created)
	if created.Key.CallerType != "third_party" || created.Key.CallerName != "partner-issued" || created.Key.BoundUID != nil {
		t.Fatalf("issued key view: %+v", created.Key)
	}
	if created.Key.CreatedBy != "internal:ops-bot" {
		t.Fatalf("issued key createdBy = %q, want internal:ops-bot", created.Key.CreatedBy)
	}
	if strings.Contains(rec.Body.String(), mcpSHA256Hex(created.Secret)) {
		t.Fatalf("issue response must not expose the digest: %s", rec.Body.String())
	}
	if !mcpRawKeyPattern.MatchString(created.Secret) {
		t.Fatalf("issued secret shape = %q", created.Secret)
	}
	if vv := env.mustVerifyValid(t, created.Secret); vv.KeyID != created.Key.KeyID || vv.CallerType != "third_party" {
		t.Fatalf("issued key verify payload: %+v", vv)
	}

	// Creation is audited with the internal actor label.
	rows := mcpAuditRows(t, "mcp_key_create")
	if len(rows) != 1 || rows[0].AdminName != "internal:ops-bot" {
		t.Fatalf("issue audit rows: %+v", rows)
	}
	if rows[0].TargetID == nil || *rows[0].TargetID != created.Key.KeyID {
		t.Fatalf("issue audit target = %v, want %s", rows[0].TargetID, created.Key.KeyID)
	}

	// Without X-Operator the actor defaults to internal-api.
	rec = internalIssue(env.engine, issueKey, "", `{"name":"Issued External","callerType":"external","callerName":"partner-ext","allowedTools":["list_notes"],"boundUid":77}`)
	mcpRequireStatus(t, rec, http.StatusCreated, "issue external key without operator")
	var extCreated mcpKeyCreated
	decodeJSON(t, rec.Body.String(), &extCreated)
	if extCreated.Key.CreatedBy != "internal-api" || extCreated.Key.CallerType != "external" || extCreated.Key.BoundUID == nil || *extCreated.Key.BoundUID != "77" {
		t.Fatalf("issued external key: %+v", extCreated.Key)
	}
	if extCreated.Key.KeyID == created.Key.KeyID || extCreated.Secret == created.Secret {
		t.Fatalf("issued keys must be distinct")
	}

	// X-Operator is sanitized and capped so created_by stays within varchar(64).
	longOp := strings.Repeat("x", 80)
	rec = internalIssue(env.engine, issueKey, longOp, `{"name":"Issued Service","callerType":"service","callerName":"svc-issued","allowedTools":["list_notes"]}`)
	mcpRequireStatus(t, rec, http.StatusCreated, "issue service key with long operator")
	var svcCreated mcpKeyCreated
	decodeJSON(t, rec.Body.String(), &svcCreated)
	if want := "internal:" + strings.Repeat("x", 55); svcCreated.Key.CreatedBy != want || len([]rune(svcCreated.Key.CreatedBy)) != 64 {
		t.Fatalf("long operator createdBy = %q, want %q", svcCreated.Key.CreatedBy, want)
	}

	// Console listing sees keys issued through the internal API.
	if all := env.mustList(t, ""); len(all.Items) != 3 {
		t.Fatalf("console list after internal issue = %d items, want 3", len(all.Items))
	}

	// Issuance fails closed (503) without its own issue key even though the
	// verification key is still configured and works for digest verification.
	env.cfg.MCP.IssueKey = ""
	rec = internalIssue(env.engine, issueKey, "", body)
	mcpRequireDetail(t, rec, http.StatusServiceUnavailable, "MCP key issuance not configured", "issue unconfigured")
	if vv := env.mustVerifyValid(t, created.Secret); vv.KeyID != created.Key.KeyID {
		t.Fatalf("verify must keep working when issue key is unset: %+v", vv)
	}
}
