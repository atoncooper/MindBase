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

func TestMcpKeyAdminRequiresUnboundService(t *testing.T) {
	env := newMcpKeyEnv(t, "internal-verify-secret")
	for _, body := range []string{
		`{"name":"Partner","callerType":"third_party","callerName":"partner","allowedTools":["list_notes"]}`,
		`{"name":"External","callerType":"external","boundUid":7,"allowedTools":["list_notes"]}`,
		`{"name":"Service","callerType":"service","callerName":"svc","boundUid":7,"allowedTools":["list_notes"]}`,
	} {
		mcpRequireStatus(t, env.adminDo(t, http.MethodPost, "/api/mcp-keys", body), http.StatusBadRequest, "reject non-service issuance")
	}
}

func TestMcpKeyInternalIssueEndpoint(t *testing.T) {
	env := newMcpKeyEnv(t, "internal-verify-secret")
	// Issuance has its OWN internal credential; the verify key must not mint keys.
	env.cfg.MCP.IssueKey = "internal-issue-secret"
	issueKey := env.cfg.MCP.IssueKey
	body := `{"name":"Issued Partner Key","callerType":"service","callerName":"partner-issued","allowedTools":["list_notes","get_note"]}`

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
	mcpRequireStatus(t, rec, http.StatusCreated, "issue service key")
	var created mcpKeyCreated
	decodeJSON(t, rec.Body.String(), &created)
	if created.Key.CallerType != "service" || created.Key.CallerName != "partner-issued" || created.Key.BoundUID != nil {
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
	if vv := env.mustVerifyValid(t, created.Secret); vv.KeyID != created.Key.KeyID || vv.CallerType != "service" {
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
	mcpRequireStatus(t, rec, http.StatusBadRequest, "reject external issuance")
	rec = internalIssue(env.engine, issueKey, "", body)
	mcpRequireStatus(t, rec, http.StatusCreated, "issue service without operator")
	var defaultCreated mcpKeyCreated
	decodeJSON(t, rec.Body.String(), &defaultCreated)
	if defaultCreated.Key.CreatedBy != "internal-api" || defaultCreated.Key.CallerType != "service" || defaultCreated.Key.BoundUID != nil {
		t.Fatalf("issued service key: %+v", defaultCreated.Key)
	}
	if defaultCreated.Key.KeyID == created.Key.KeyID || defaultCreated.Secret == created.Secret {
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
