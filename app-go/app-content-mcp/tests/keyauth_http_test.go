package tests

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"sort"
	"strings"
	"testing"

	"app-content-mcp/internal/bootstrap"
	"app-content-mcp/internal/config"
	"app-content-mcp/internal/keyauth"
	"app-content-mcp/internal/metrics"
	"app-content-mcp/internal/serve"

	mcpclient "github.com/mark3labs/mcp-go/client"
	"github.com/mark3labs/mcp-go/client/transport"
	"github.com/mark3labs/mcp-go/mcp"
)

type testKeyVerifier struct {
	enabled bool
	info    keyauth.KeyInfo
	err     error
}

func (v *testKeyVerifier) Enabled() bool { return v.enabled }

func (v *testKeyVerifier) Verify(_ context.Context, _ string) (keyauth.KeyInfo, error) {
	return v.info, v.err
}

func int64Ptr(v int64) *int64 { return &v }

func startKeyAuthHTTP(t *testing.T, verifier *testKeyVerifier) *httptest.Server {
	t.Helper()
	cfg := handlerTestConfig(metrics.New())
	cfg.Server.AuthToken = ""
	cfg.Server.ServiceAPIKey = ""
	cfg.KeyService = config.KeyServiceConfig{URL: "http://127.0.0.1:1", APIKey: "test"}
	ts := httptest.NewServer(serve.NewHandlerWithVerifier(cfg, bootstrap.NewServer(cfg), verifier))
	t.Cleanup(ts.Close)
	return ts
}

func newKeyAuthClient(t *testing.T, ts *httptest.Server, headers map[string]string) *mcpclient.Client {
	t.Helper()
	c, err := mcpclient.NewStreamableHttpClient(ts.URL+"/mcp", transport.WithHTTPHeaders(headers))
	if err != nil {
		t.Fatalf("new streamable client: %v", err)
	}
	t.Cleanup(func() { _ = c.Close() })
	if err := c.Start(context.Background()); err != nil {
		t.Fatalf("start client: %v", err)
	}
	initReq := mcp.InitializeRequest{}
	initReq.Params.ProtocolVersion = mcp.LATEST_PROTOCOL_VERSION
	initReq.Params.ClientInfo = mcp.Implementation{Name: "keyauth-tests", Version: "1.0.0"}
	if _, err := c.Initialize(context.Background(), initReq); err != nil {
		t.Fatalf("initialize: %v", err)
	}
	return c
}

func listedToolNames(t *testing.T, c *mcpclient.Client) []string {
	t.Helper()
	res, err := c.ListTools(context.Background(), mcp.ListToolsRequest{})
	if err != nil {
		t.Fatalf("list tools: %v", err)
	}
	names := make([]string, 0, len(res.Tools))
	for _, tool := range res.Tools {
		names = append(names, tool.Name)
	}
	sort.Strings(names)
	return names
}

func TestDynamicServiceKeyFiltersToolsAndDeniesOthers(t *testing.T) {
	v := &testKeyVerifier{enabled: true, info: keyauth.KeyInfo{
		Valid: true, KeyID: "mcpk_svc", CallerType: keyauth.CallerService, CallerName: "app-ts",
		AllowedTools: []string{"list_notes", "list_boards"},
	}}
	ts := startKeyAuthHTTP(t, v)
	c := newKeyAuthClient(t, ts, map[string]string{"apikey": "mcm_dynamic_service", "X-Uid": "42"})

	names := listedToolNames(t, c)
	if len(names) != 2 || names[0] != "list_boards" || names[1] != "list_notes" {
		t.Fatalf("tools/list = %v, want only allowed tools", names)
	}

	res, err := callTool(t, c, context.Background(), "delete_board", map[string]any{"board_uuid": "00000000-0000-0000-0000-000000000000"})
	if err != nil {
		t.Fatalf("denied call transport error: %v", err)
	}
	if res == nil || !res.IsError || !strings.Contains(toolResultText(t, res, nil), "无权调用工具 delete_board") {
		t.Fatalf("disallowed tool must be denied by allowlist: %+v", res)
	}

	// An allowed tool reaches its handler (upstream is unreachable, so the
	// failure is an upstream error, not an authorization denial).
	res, err = callTool(t, c, context.Background(), "list_notes", map[string]any{})
	if err != nil {
		t.Fatalf("allowed call transport error: %v", err)
	}
	if res == nil || !res.IsError {
		t.Fatalf("allowed tool should fail on unreachable upstream, got %+v", res)
	}
	if strings.Contains(toolResultText(t, res, nil), "无权调用工具") {
		t.Fatalf("allowed tool was denied by allowlist: %+v", res)
	}
}

func TestDynamicExternalKeyBindsUIDAndAllowlist(t *testing.T) {
	v := &testKeyVerifier{enabled: true, info: keyauth.KeyInfo{
		Valid: true, KeyID: "mcpk_ext", CallerType: keyauth.CallerExternal, CallerName: "cli",
		AllowedTools: []string{"list_boards"}, BoundUID: int64Ptr(77),
	}}
	ts := startKeyAuthHTTP(t, v)
	c := newKeyAuthClient(t, ts, map[string]string{"Authorization": "Bearer mcm_dynamic_external", "X-Uid": "999"})

	names := listedToolNames(t, c)
	if len(names) != 1 || names[0] != "list_boards" {
		t.Fatalf("tools/list = %v, want [list_boards]", names)
	}
	res, err := callTool(t, c, context.Background(), "list_notes", map[string]any{})
	if err != nil {
		t.Fatalf("denied external call transport error: %v", err)
	}
	if res == nil || !res.IsError || !strings.Contains(toolResultText(t, res, nil), "无权调用工具 list_notes") {
		t.Fatalf("disallowed external tool must be denied: %+v", res)
	}
}

func TestDynamicKeyVerificationOutageReturns503(t *testing.T) {
	v := &testKeyVerifier{enabled: true, err: errors.New("app-admin unreachable")}
	ts := startKeyAuthHTTP(t, v)
	req, err := http.NewRequest(http.MethodPost, ts.URL+"/mcp", strings.NewReader("{}"))
	if err != nil {
		t.Fatalf("new request: %v", err)
	}
	req.Header.Set("apikey", "mcm_dynamic")
	req.Header.Set("X-Uid", "42")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("post /mcp: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("outage status = %d, want 503", resp.StatusCode)
	}
}

// TestDynamicThirdPartyKeyUsesXUidAndAllowlist pins the third_party key flow:
// the caller names the acting user via X-Uid on every request, through either
// the Bearer or the apikey header, and the per-key tool allowlist still applies.
func TestDynamicThirdPartyKeyUsesXUidAndAllowlist(t *testing.T) {
	v := &testKeyVerifier{enabled: true, info: keyauth.KeyInfo{
		Valid: true, KeyID: "mcpk_tp", CallerType: keyauth.CallerThirdParty, CallerName: "partner-acme",
		AllowedTools: []string{"list_boards"},
	}}
	ts := startKeyAuthHTTP(t, v)

	// Bearer presentation + X-Uid (third-party service style).
	c := newKeyAuthClient(t, ts, map[string]string{"Authorization": "Bearer mcm_dynamic_third_party", "X-Uid": "88"})
	if names := listedToolNames(t, c); len(names) != 1 || names[0] != "list_boards" {
		t.Fatalf("third_party tools/list = %v, want [list_boards]", names)
	}
	res, err := callTool(t, c, context.Background(), "list_notes", map[string]any{})
	if err != nil {
		t.Fatalf("denied third_party call transport error: %v", err)
	}
	if res == nil || !res.IsError || !strings.Contains(toolResultText(t, res, nil), "无权调用工具 list_notes") {
		t.Fatalf("disallowed third_party tool must be denied: %+v", res)
	}

	// apikey presentation + X-Uid also works for the same third_party key.
	c2 := newKeyAuthClient(t, ts, map[string]string{"apikey": "mcm_dynamic_third_party", "X-Uid": "89"})
	if names := listedToolNames(t, c2); len(names) != 1 || names[0] != "list_boards" {
		t.Fatalf("third_party apikey tools/list = %v, want [list_boards]", names)
	}
}

// TestThirdPartyKeyRequiresXUid proves X-Uid is mandatory for third_party keys
// on both headers (unlike external keys, which use boundUid and ignore X-Uid).
func TestThirdPartyKeyRequiresXUid(t *testing.T) {
	v := &testKeyVerifier{enabled: true, info: keyauth.KeyInfo{
		Valid: true, KeyID: "mcpk_tp", CallerType: keyauth.CallerThirdParty, CallerName: "partner-acme",
		AllowedTools: []string{"list_boards"},
	}}
	ts := startKeyAuthHTTP(t, v)
	for _, headers := range []map[string]string{
		{"Authorization": "Bearer mcm_dynamic_third_party"},
		{"apikey": "mcm_dynamic_third_party"},
		{"Authorization": "Bearer mcm_dynamic_third_party", "X-Uid": "0"},
		{"apikey": "mcm_dynamic_third_party", "X-Uid": "-1"},
		{"Authorization": "Bearer mcm_dynamic_third_party", "X-Uid": "abc"},
	} {
		req, err := http.NewRequest(http.MethodPost, ts.URL+"/mcp", strings.NewReader("{}"))
		if err != nil {
			t.Fatalf("new request: %v", err)
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Accept", "application/json, text/event-stream")
		for k, val := range headers {
			req.Header.Set(k, val)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("post /mcp: %v", err)
		}
		raw, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		if resp.StatusCode != http.StatusUnauthorized || !strings.Contains(string(raw), "X-Uid") {
			t.Fatalf("third_party headers %v: status=%d body=%s, want 401 mentioning X-Uid", headers, resp.StatusCode, raw)
		}
	}
}
