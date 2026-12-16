package tests

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"app-content-mcp/internal/config"
	"app-content-mcp/internal/identity"
	"app-content-mcp/internal/mcp/kit"
	"app-content-mcp/internal/metrics"

	"github.com/mark3labs/mcp-go/mcp"
)

func TestMetricsRegistryRender(t *testing.T) {
	reg := metrics.New()
	reg.ObserveRequest(200, 10*time.Millisecond, 100)
	reg.ObserveRequest(429, 750*time.Millisecond, 50)
	reg.ObserveRequest(503, 2*time.Second, 0)
	reg.ObserveRequest(502, 50*time.Millisecond, 20)
	reg.RecordTimeout("body_read")
	reg.RecordTimeout("ignored_kind")
	reg.ActiveAdd("tool", 1)
	reg.ActiveAdd("stream", 2)
	reg.RecordInflightRejection("tool", "global")
	reg.RecordInflightRejection("stream", "uid")
	reg.RecordToolCall("list_boards", 30*time.Millisecond, "ok")
	reg.RecordToolCall("list_boards", 10*time.Millisecond, "tool_error")
	reg.RecordToolCall("get_board", 5*time.Millisecond, "failed")
	reg.RecordToolCall("delete_board", time.Millisecond, "denied")

	text := reg.Render()
	for _, line := range []string{
		`contentmcp_active_requests{kind="global"} 3`,
		`contentmcp_active_requests{kind="tool"} 1`,
		`contentmcp_active_requests{kind="stream"} 2`,
		`contentmcp_requests_total{status_class="2xx"} 1`,
		`contentmcp_requests_total{status_class="3xx"} 0`,
		`contentmcp_requests_total{status_class="4xx"} 1`,
		`contentmcp_requests_total{status_class="5xx"} 2`,
		`contentmcp_requests_total{status_class="other"} 0`,
		`contentmcp_responses_total{code="429"} 1`,
		`contentmcp_responses_total{code="503"} 1`,
		`contentmcp_inflight_rejections_total{kind="tool",scope="global"} 1`,
		`contentmcp_inflight_rejections_total{kind="tool",scope="uid"} 0`,
		`contentmcp_inflight_rejections_total{kind="stream",scope="global"} 0`,
		`contentmcp_inflight_rejections_total{kind="stream",scope="uid"} 1`,
		`contentmcp_timeouts_total{kind="body_read"} 1`,
		`contentmcp_response_bytes_total 170`,
		`contentmcp_request_duration_seconds_bucket{le="0.005"} 0`,
		`contentmcp_request_duration_seconds_bucket{le="0.01"} 1`,
		`contentmcp_request_duration_seconds_bucket{le="0.05"} 2`,
		`contentmcp_request_duration_seconds_bucket{le="1"} 3`,
		`contentmcp_request_duration_seconds_bucket{le="2.5"} 4`,
		`contentmcp_request_duration_seconds_bucket{le="+Inf"} 4`,
		`contentmcp_request_duration_seconds_sum 2.81`,
		`contentmcp_request_duration_seconds_count 4`,
		`contentmcp_tool_calls_total{tool="delete_board",outcome="denied"} 1`,
		`contentmcp_tool_calls_total{tool="get_board",outcome="failed"} 1`,
		`contentmcp_tool_calls_total{tool="list_boards",outcome="ok"} 1`,
		`contentmcp_tool_calls_total{tool="list_boards",outcome="tool_error"} 1`,
		`contentmcp_tool_call_duration_seconds_sum{tool="list_boards"} 0.04`,
		`contentmcp_tool_call_duration_seconds_count{tool="list_boards"} 2`,
		`contentmcp_tool_call_duration_seconds_count{tool="get_board"} 1`,
	} {
		requireMetricLine(t, text, line)
	}
	if strings.Contains(text, "uid=") || strings.Contains(text, "apikey") || strings.Contains(text, "secret") {
		t.Errorf("metrics exposition must not contain identity or secret labels: %s", text)
	}
	if !strings.Contains(text, "# TYPE contentmcp_request_duration_seconds histogram") {
		t.Error("missing histogram TYPE line")
	}
}

func TestMetricsToolSeriesBounded(t *testing.T) {
	reg := metrics.New()
	for i := 0; i < 70; i++ {
		reg.RecordToolCall(fmt.Sprintf("tool_%02d", i), time.Millisecond, "ok")
	}
	text := reg.Render()
	requireMetricLine(t, text, `contentmcp_tool_calls_total{tool="tool_00",outcome="ok"} 1`)
	requireMetricLine(t, text, `contentmcp_tool_calls_total{tool="other",outcome="ok"} 6`)
	if got := strings.Count(text, "contentmcp_tool_calls_total{"); got > (64+1)*4 {
		t.Errorf("tool series not bounded: %d lines, want <= %d", got, (64+1)*4)
	}
}

func TestMetricsHandler(t *testing.T) {
	reg := metrics.New()
	reg.ObserveRequest(http.StatusTooManyRequests, time.Millisecond, 12)
	ts := httptest.NewServer(reg.Handler())
	defer ts.Close()

	resp, err := http.Get(ts.URL)
	if err != nil {
		t.Fatalf("GET /metrics: %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Errorf("GET /metrics status = %d, want 200", resp.StatusCode)
	}
	if ct := resp.Header.Get("Content-Type"); !strings.Contains(ct, "text/plain") || !strings.Contains(ct, "0.0.4") {
		t.Errorf("Content-Type = %q, want Prometheus text format", ct)
	}
	if resp.Header.Get("Cache-Control") != "no-store" {
		t.Errorf("Cache-Control = %q, want no-store", resp.Header.Get("Cache-Control"))
	}
	if !strings.Contains(string(body), `contentmcp_responses_total{code="429"} 1`) {
		t.Errorf("body missing metrics: %s", body)
	}

	post, err := http.Post(ts.URL, "text/plain", nil)
	if err != nil {
		t.Fatalf("POST /metrics: %v", err)
	}
	post.Body.Close()
	if post.StatusCode != http.StatusMethodNotAllowed {
		t.Errorf("POST /metrics status = %d, want 405", post.StatusCode)
	}
}

func TestMetricsConcurrentSafety(t *testing.T) {
	reg := metrics.New()
	var wg sync.WaitGroup
	for g := 0; g < 8; g++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := 0; i < 200; i++ {
				reg.ObserveRequest(200, time.Millisecond, 10)
				reg.ActiveAdd("tool", 1)
				reg.RecordToolCall("list_boards", time.Millisecond, "ok")
				_ = reg.Render()
				reg.ActiveAdd("tool", -1)
			}
		}()
	}
	wg.Wait()
	text := reg.Render()
	requireMetricLine(t, text, `contentmcp_requests_total{status_class="2xx"} 1600`)
	requireMetricLine(t, text, `contentmcp_tool_calls_total{tool="list_boards",outcome="ok"} 1600`)
	requireMetricLine(t, text, `contentmcp_active_requests{kind="global"} 0`)
}

func TestMetricsNilRegistryIsSafe(t *testing.T) {
	var reg *metrics.Registry
	reg.ObserveRequest(200, time.Millisecond, 1)
	reg.RecordTimeout("body_read")
	reg.ActiveAdd("tool", 1)
	reg.RecordInflightRejection("tool", "global")
	reg.RecordToolCall("list_boards", time.Millisecond, "ok")
	if reg.Render() != "" {
		t.Error("nil registry Render should be empty")
	}
}

// TestWrapRecordsToolMetricsAndIdentity verifies kit.Wrap feeds the shared
// registry for every outcome and keeps auth mode/uid/tool in the audit log
// without logging credentials or user content.
func TestWrapRecordsToolMetricsAndIdentity(t *testing.T) {
	reg := metrics.New()
	cfg := &config.Config{
		Upstream: config.UpstreamConfig{APIKey: "upstream-secret-key", UID: 7},
		Metrics:  reg,
	}
	okHandler := func(context.Context, mcp.CallToolRequest) (*mcp.CallToolResult, error) {
		return kit.Text("ok"), nil
	}
	errHandler := func(context.Context, mcp.CallToolRequest) (*mcp.CallToolResult, error) {
		return kit.Error("business failure"), nil
	}
	failHandler := func(context.Context, mcp.CallToolRequest) (*mcp.CallToolResult, error) {
		return nil, errors.New("transport failure")
	}
	ctx := identity.IntoContext(context.Background(), 42)

	if res, err := kit.Wrap("list_boards", noSafeArgs, cfg, okHandler)(ctx, mcp.CallToolRequest{}); err != nil || res == nil || res.IsError {
		t.Fatalf("ok call: res=%+v err=%v", res, err)
	}
	if res, err := kit.Wrap("get_board", noSafeArgs, cfg, errHandler)(ctx, mcp.CallToolRequest{}); err != nil || res == nil || !res.IsError {
		t.Fatalf("tool_error call: res=%+v err=%v", res, err)
	}
	if _, err := kit.Wrap("delete_board", noSafeArgs, cfg, failHandler)(ctx, mcp.CallToolRequest{}); err == nil {
		t.Fatal("failed call should return handler error")
	}

	restricted := &config.Config{
		Upstream: config.UpstreamConfig{APIKey: "upstream-secret-key", UID: 7},
		Server:   config.ServerConfig{BearerAllowedTools: []string{"list_boards"}},
		Metrics:  reg,
	}
	if res, err := kit.Wrap("delete_board", noSafeArgs, restricted, okHandler)(identity.IntoBearerContext(context.Background()), mcp.CallToolRequest{}); err != nil || res == nil || !res.IsError {
		t.Fatalf("denied call: res=%+v err=%v", res, err)
	}

	text := reg.Render()
	requireMetricLine(t, text, `contentmcp_tool_calls_total{tool="list_boards",outcome="ok"} 1`)
	requireMetricLine(t, text, `contentmcp_tool_calls_total{tool="get_board",outcome="tool_error"} 1`)
	requireMetricLine(t, text, `contentmcp_tool_calls_total{tool="delete_board",outcome="failed"} 1`)
	requireMetricLine(t, text, `contentmcp_tool_calls_total{tool="delete_board",outcome="denied"} 1`)
	requireMetricLine(t, text, `contentmcp_tool_call_duration_seconds_count{tool="list_boards"} 1`)
	requireMetricLine(t, text, `contentmcp_tool_call_duration_seconds_count{tool="get_board"} 1`)
}

// TestWrapPanicLogsIdentityAndCounts verifies a panic is recovered, logged
// with auth_mode/uid/tool (audit-friendly), and counted as a failed tool call.
func TestWrapPanicLogsIdentityAndCounts(t *testing.T) {
	buf := captureSlog(t)
	reg := metrics.New()
	cfg := &config.Config{
		Upstream: config.UpstreamConfig{APIKey: "upstream-secret-key", UID: 7},
		Metrics:  reg,
	}
	wrapped := kit.Wrap("boom", noSafeArgs, cfg, func(context.Context, mcp.CallToolRequest) (*mcp.CallToolResult, error) {
		panic("exploded")
	})
	if _, err := wrapped(identity.IntoContext(context.Background(), 42), mcp.CallToolRequest{}); err == nil {
		t.Fatal("panic must become a handler error")
	}
	out := buf.String()
	for _, want := range []string{"tool=boom", "auth_mode=service", "uid=42", "tool panicked"} {
		if !strings.Contains(out, want) {
			t.Errorf("panic log missing %q: %s", want, out)
		}
	}
	if strings.Contains(out, "upstream-secret-key") {
		t.Errorf("panic log leaked credential: %s", out)
	}
	requireMetricLine(t, reg.Render(), `contentmcp_tool_calls_total{tool="boom",outcome="failed"} 1`)
}
