package tests

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"app-content-mcp/internal/bootstrap"
	"app-content-mcp/internal/config"
	"app-content-mcp/internal/metrics"
	"app-content-mcp/internal/serve"
)

const handlerTestToken = "handler-test-token"

func handlerTestConfig(reg *metrics.Registry) *config.Config {
	return &config.Config{
		Upstream: config.UpstreamConfig{
			// Tool calls are not exercised here; keep an unreachable upstream
			// so discovery-only traffic never leaves the process.
			BaseURL: "http://127.0.0.1:1",
			APIKey:  "upstream-test-key",
			UID:     42,
		},
		Server:  config.ServerConfig{AuthToken: handlerTestToken},
		Metrics: reg,
	}
}

func startMCPHTTP(t *testing.T, cfg *config.Config) *httptest.Server {
	t.Helper()
	ts := httptest.NewServer(serve.NewHandler(cfg, bootstrap.NewServer(cfg)))
	t.Cleanup(ts.Close)
	return ts
}

// TestHandlerHealthMetricsAndAuth pins the public surface of NewHandler:
// /health and /metrics are unauthenticated (internal-only like before), while
// /mcp still requires a credential.
func TestHandlerHealthMetricsAndAuth(t *testing.T) {
	reg := metrics.New()
	ts := startMCPHTTP(t, handlerTestConfig(reg))

	health, err := http.Get(ts.URL + "/health")
	if err != nil {
		t.Fatalf("GET /health: %v", err)
	}
	healthBody, _ := io.ReadAll(health.Body)
	health.Body.Close()
	if health.StatusCode != http.StatusOK || string(healthBody) != `{"status":"healthy","service":"app-content-mcp","domains":"board,note,quiz"}` {
		t.Errorf("/health = %d %q", health.StatusCode, healthBody)
	}

	metricsResp, err := http.Get(ts.URL + "/metrics")
	if err != nil {
		t.Fatalf("GET /metrics: %v", err)
	}
	metricsBody, _ := io.ReadAll(metricsResp.Body)
	metricsResp.Body.Close()
	if metricsResp.StatusCode != http.StatusOK {
		t.Errorf("GET /metrics status = %d, want 200", metricsResp.StatusCode)
	}
	if ct := metricsResp.Header.Get("Content-Type"); !strings.Contains(ct, "text/plain") {
		t.Errorf("/metrics Content-Type = %q", ct)
	}
	if !strings.Contains(string(metricsBody), "contentmcp_requests_total") {
		t.Errorf("/metrics body missing counters: %s", metricsBody)
	}

	unauth, err := http.Post(ts.URL+"/mcp", "application/json", strings.NewReader("{}"))
	if err != nil {
		t.Fatalf("POST /mcp unauthenticated: %v", err)
	}
	unauthBody, _ := io.ReadAll(unauth.Body)
	unauth.Body.Close()
	if unauth.StatusCode != http.StatusUnauthorized || !strings.Contains(string(unauthBody), "missing bearer token") {
		t.Errorf("unauthenticated /mcp = %d %q, want 401", unauth.StatusCode, unauthBody)
	}

	requireMetricLine(t, reg.Render(), `contentmcp_requests_total{status_class="4xx"} 1`)
}

// TestHandlerPOSTInitialize drives a real JSON-RPC initialize through the full
// chain (rate limit → auth → per-uid rate limit → concurrency → body deadline →
// body cap → mcp-go) and confirms the protocol response is unchanged.
func TestHandlerPOSTInitialize(t *testing.T) {
	reg := metrics.New()
	ts := startMCPHTTP(t, handlerTestConfig(reg))
	body := `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"handler-test","version":"1.0"}}}`
	req, err := http.NewRequest(http.MethodPost, ts.URL+"/mcp", strings.NewReader(body))
	if err != nil {
		t.Fatalf("new request: %v", err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json, text/event-stream")
	req.Header.Set("Authorization", "Bearer "+handlerTestToken)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("initialize: %v", err)
	}
	raw, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("initialize status = %d body=%s, want 200", resp.StatusCode, raw)
	}
	if !strings.Contains(string(raw), "app-content-mcp") {
		t.Errorf("initialize response missing serverInfo: %s", raw)
	}
	requireMetricLine(t, reg.Render(), `contentmcp_requests_total{status_class="2xx"} 1`)
}

// TestHandlerSSEActiveAndStreamCap opens a real GET /mcp stream, verifies it is
// counted as an active stream (and that the stream survives past the body read
// deadline), then checks a second stream is rejected by the stream gate while
// recording the 503 in /metrics.
func TestHandlerSSEActiveAndStreamCap(t *testing.T) {
	reg := metrics.New()
	cfg := handlerTestConfig(reg)
	cfg.Server.MaxStreamInflight = 1
	cfg.Server.MaxStreamInflightPerUID = 1
	ts := startMCPHTTP(t, cfg)

	client := &http.Client{Transport: &http.Transport{DisableKeepAlives: true}}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, ts.URL+"/mcp", nil)
	if err != nil {
		t.Fatalf("new stream request: %v", err)
	}
	req.Header.Set("Authorization", "Bearer "+handlerTestToken)
	req.Header.Set("Accept", "text/event-stream")
	streamResp, err := client.Do(req)
	if err != nil {
		t.Fatalf("GET /mcp stream: %v", err)
	}
	if streamResp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(streamResp.Body)
		streamResp.Body.Close()
		t.Fatalf("GET /mcp stream status=%d body=%s, want 200", streamResp.StatusCode, body)
	}
	if ct := streamResp.Header.Get("Content-Type"); !strings.HasPrefix(ct, "text/event-stream") {
		t.Errorf("stream Content-Type = %q, want text/event-stream", ct)
	}
	awaitMetricLine(t, reg, `contentmcp_active_requests{kind="stream"} 1`)
	awaitMetricLine(t, reg, `contentmcp_active_requests{kind="global"} 1`)

	// Second stream while the first is open: rejected by the stream gate.
	second, err := http.NewRequest(http.MethodGet, ts.URL+"/mcp", nil)
	if err != nil {
		t.Fatalf("new second stream: %v", err)
	}
	second.Header.Set("Authorization", "Bearer "+handlerTestToken)
	second.Header.Set("Accept", "text/event-stream")
	secondResp, err := client.Do(second)
	if err != nil {
		t.Fatalf("second GET /mcp: %v", err)
	}
	secondBody, _ := io.ReadAll(secondResp.Body)
	secondResp.Body.Close()
	if secondResp.StatusCode != http.StatusServiceUnavailable || secondResp.Header.Get("Retry-After") != "1" {
		t.Errorf("second stream = %d retry=%q body=%s, want 503", secondResp.StatusCode, secondResp.Header.Get("Retry-After"), secondBody)
	}
	if !strings.Contains(string(secondBody), "this user") {
		t.Errorf("second stream rejection = %s, want per-uid detail", secondBody)
	}

	// Close the stream; the gate releases and metrics settle.
	cancel()
	streamResp.Body.Close()
	awaitMetricLine(t, reg, `contentmcp_active_requests{kind="stream"} 0`)
	awaitMetricLine(t, reg, `contentmcp_requests_total{status_class="2xx"} 1`)
	text := reg.Render()
	requireMetricLine(t, text, `contentmcp_responses_total{code="503"} 1`)
	requireMetricLine(t, text, `contentmcp_requests_total{status_class="5xx"} 1`)
	requireMetricLine(t, text, `contentmcp_inflight_rejections_total{kind="stream",scope="uid"} 1`)
}

// TestHandlerSlowBodyTimesOut pins the explicit body-read deadline through the
// real mcp-go handler: a partial upload is cut off and answered with mcp-go's
// existing JSON-RPC parse error, while the timeout counter increments.
func TestHandlerSlowBodyTimesOut(t *testing.T) {
	reg := metrics.New()
	cfg := handlerTestConfig(reg)
	cfg.Server.ReadTimeout = 150 * time.Millisecond
	ts := startMCPHTTP(t, cfg)

	raw, elapsed := rawHTTP(t, ts.Listener.Addr().String(), http.MethodPost, "/mcp",
		map[string]string{
			"Authorization":  "Bearer " + handlerTestToken,
			"Content-Type":   "application/json",
			"Content-Length": "100",
		},
		`{"jsonrpc":`, 3*time.Second)
	if !strings.Contains(raw, "400 Bad Request") {
		t.Errorf("slow body HTTP response = %q, want 400", raw)
	}
	if !strings.Contains(raw, "read request body error") {
		t.Errorf("slow body response missing read error: %q", raw)
	}
	if elapsed >= 2*time.Second {
		t.Errorf("slow body held for %v, want near 150ms", elapsed)
	}
	text := reg.Render()
	requireMetricLine(t, text, `contentmcp_timeouts_total{kind="body_read"} 1`)
	requireMetricLine(t, text, `contentmcp_requests_total{status_class="4xx"} 1`)
}

// TestHandlerRateLimit429Metrics drives the global token bucket through the
// full handler and confirms 429 responses carry Retry-After and are counted.
func TestHandlerRateLimit429Metrics(t *testing.T) {
	reg := metrics.New()
	cfg := handlerTestConfig(reg)
	cfg.Server.RateLimitRPS = 0.001
	cfg.Server.RateLimitBurst = 1
	ts := startMCPHTTP(t, cfg)

	first, err := http.Post(ts.URL+"/mcp", "application/json", strings.NewReader("{}"))
	if err != nil {
		t.Fatalf("first /mcp: %v", err)
	}
	firstBody, _ := io.ReadAll(first.Body)
	first.Body.Close()
	if first.StatusCode != http.StatusUnauthorized {
		t.Fatalf("first /mcp = %d %q, want 401 (auth still enforced)", first.StatusCode, firstBody)
	}

	second, err := http.Post(ts.URL+"/mcp", "application/json", strings.NewReader("{}"))
	if err != nil {
		t.Fatalf("second /mcp: %v", err)
	}
	secondBody, _ := io.ReadAll(second.Body)
	second.Body.Close()
	if second.StatusCode != http.StatusTooManyRequests || second.Header.Get("Retry-After") == "" {
		t.Fatalf("second /mcp = %d retry=%q body=%s, want 429", second.StatusCode, second.Header.Get("Retry-After"), secondBody)
	}

	text := reg.Render()
	requireMetricLine(t, text, `contentmcp_responses_total{code="429"} 1`)
	requireMetricLine(t, text, `contentmcp_requests_total{status_class="4xx"} 2`)
}
