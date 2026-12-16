package tests

import (
	"net/http"
	"strings"
	"testing"

	"app-content-mcp/internal/metrics"
	"app-content-mcp/internal/serve"

	"golang.org/x/time/rate"
)

// TestConcurrencySeparatesStreamsToolsAndTenants pins the separated in-flight
// gates: GET /mcp streams and short tool calls have independent global and
// per-uid budgets, a tenant at its own cap is rejected without consuming a
// global slot, and releasing a handler frees every slot again.
func TestConcurrencySeparatesStreamsToolsAndTenants(t *testing.T) {
	bh := newBlockingHandler()
	t.Cleanup(bh.close)
	reg := metrics.New()
	h := serve.Chain(
		serve.Metrics(reg),
		serve.Concurrency(serve.ConcurrencyOptions{
			MaxTool:         2,
			MaxToolPerUID:   1,
			MaxStream:       2,
			MaxStreamPerUID: 1,
			DefaultUID:      42,
			Metrics:         reg,
		}),
	)(bh)

	// GET uid=1 holds the first stream slot.
	stream1 := startServeCall(h, http.MethodGet, 1)
	waitEntered(t, bh.entered)

	// A second stream for the same uid is rejected by the per-uid cap even
	// though the global stream pool still has a free slot.
	rec, ok := fastServe(h, http.MethodGet, 1)
	if !ok {
		t.Fatal("per-uid stream reject did not complete")
	}
	if rec.Code != http.StatusServiceUnavailable || rec.Header().Get("Retry-After") != "1" || !strings.Contains(rec.Body.String(), "this user") {
		t.Errorf("per-uid stream reject: code=%d retry=%q body=%s", rec.Code, rec.Header().Get("Retry-After"), rec.Body.String())
	}

	// A tool call for the same uid uses the separate tool gate and is admitted.
	tool1 := startServeCall(h, http.MethodPost, 1)
	waitEntered(t, bh.entered)

	// A second tool call for uid=1 hits the per-uid tool cap.
	rec, ok = fastServe(h, http.MethodPost, 1)
	if !ok {
		t.Fatal("per-uid tool reject did not complete")
	}
	if rec.Code != http.StatusServiceUnavailable || !strings.Contains(rec.Body.String(), "this user") {
		t.Errorf("per-uid tool reject: code=%d body=%s", rec.Code, rec.Body.String())
	}

	// uid=2 takes the second stream slot and the second tool slot.
	stream2 := startServeCall(h, http.MethodGet, 2)
	waitEntered(t, bh.entered)
	tool2 := startServeCall(h, http.MethodPost, 2)
	waitEntered(t, bh.entered)

	// uid=3 is under both per-uid caps but both global pools are full.
	rec, ok = fastServe(h, http.MethodGet, 3)
	if !ok {
		t.Fatal("global stream reject did not complete")
	}
	if rec.Code != http.StatusServiceUnavailable || rec.Header().Get("Retry-After") != "1" || !strings.Contains(rec.Body.String(), "server busy") {
		t.Errorf("global stream reject: code=%d retry=%q body=%s", rec.Code, rec.Header().Get("Retry-After"), rec.Body.String())
	}
	rec, ok = fastServe(h, http.MethodPost, 3)
	if !ok {
		t.Fatal("global tool reject did not complete")
	}
	if rec.Code != http.StatusServiceUnavailable || !strings.Contains(rec.Body.String(), "server busy") {
		t.Errorf("global tool reject: code=%d body=%s", rec.Code, rec.Body.String())
	}

	// Active gauges and rejection counters reflect admitted vs rejected work.
	text := reg.Render()
	requireMetricLine(t, text, `contentmcp_active_requests{kind="global"} 4`)
	requireMetricLine(t, text, `contentmcp_active_requests{kind="tool"} 2`)
	requireMetricLine(t, text, `contentmcp_active_requests{kind="stream"} 2`)
	requireMetricLine(t, text, `contentmcp_inflight_rejections_total{kind="tool",scope="global"} 1`)
	requireMetricLine(t, text, `contentmcp_inflight_rejections_total{kind="tool",scope="uid"} 1`)
	requireMetricLine(t, text, `contentmcp_inflight_rejections_total{kind="stream",scope="global"} 1`)
	requireMetricLine(t, text, `contentmcp_inflight_rejections_total{kind="stream",scope="uid"} 1`)
	requireMetricLine(t, text, `contentmcp_responses_total{code="503"} 4`)

	// Release everything: all held requests succeed and gauges drain to zero.
	bh.close()
	for _, call := range []*serveCall{stream1, tool1, stream2, tool2} {
		waitDone(t, call)
		if call.rec.Code != http.StatusOK {
			t.Errorf("held request finished with %d, want 200", call.rec.Code)
		}
	}
	awaitMetricLine(t, reg, `contentmcp_active_requests{kind="global"} 0`)
	text = reg.Render()
	requireMetricLine(t, text, `contentmcp_active_requests{kind="tool"} 0`)
	requireMetricLine(t, text, `contentmcp_active_requests{kind="stream"} 0`)
	requireMetricLine(t, text, `contentmcp_requests_total{status_class="2xx"} 4`)

	// Freed slots are reusable.
	reuse := startServeCall(h, http.MethodGet, 1)
	waitDone(t, reuse)
	if reuse.rec.Code != http.StatusOK {
		t.Errorf("reused slot request = %d, want 200", reuse.rec.Code)
	}
}

// TestConcurrencyBearerUsesDefaultUID pins bearer-mode keying: requests with
// no uid in ctx share the configured default uid bucket, while service-mode
// uids remain isolated.
func TestConcurrencyBearerUsesDefaultUID(t *testing.T) {
	bh := newBlockingHandler()
	t.Cleanup(bh.close)
	h := serve.Concurrency(serve.ConcurrencyOptions{
		MaxTool:         3,
		MaxToolPerUID:   1,
		MaxStream:       2,
		MaxStreamPerUID: 1,
		DefaultUID:      42,
	})(bh)

	bearer := startServeCall(h, http.MethodPost, 0)
	waitEntered(t, bh.entered)

	rec, ok := fastServe(h, http.MethodPost, 0)
	if !ok {
		t.Fatal("second bearer reject did not complete")
	}
	if rec.Code != http.StatusServiceUnavailable || !strings.Contains(rec.Body.String(), "this user") {
		t.Errorf("bearer default-uid cap: code=%d body=%s", rec.Code, rec.Body.String())
	}

	// A service-mode uid distinct from the default still gets its own slot.
	service := startServeCall(h, http.MethodPost, 7)
	waitEntered(t, bh.entered)

	bh.close()
	waitDone(t, bearer)
	waitDone(t, service)
}

// TestConcurrencyDefaultOptionsAreBounded verifies zero-value options fall back
// to fail-safe defaults (tool global 8 / per-uid 4): one tenant can hold at
// most 4 slots, and a ninth request from another tenant is rejected globally.
func TestConcurrencyDefaultOptionsAreBounded(t *testing.T) {
	bh := newBlockingHandler()
	t.Cleanup(bh.close)
	h := serve.Concurrency(serve.ConcurrencyOptions{})(bh)

	held := make([]*serveCall, 0, 8)
	for i := 0; i < 4; i++ {
		held = append(held, startServeCall(h, http.MethodPost, 1))
		waitEntered(t, bh.entered)
	}
	rec, ok := fastServe(h, http.MethodPost, 1)
	if !ok {
		t.Fatal("fifth uid=1 request did not complete")
	}
	if rec.Code != http.StatusServiceUnavailable || !strings.Contains(rec.Body.String(), "this user") {
		t.Errorf("default per-uid cap: code=%d body=%s", rec.Code, rec.Body.String())
	}

	for i := 0; i < 4; i++ {
		held = append(held, startServeCall(h, http.MethodPost, 2))
		waitEntered(t, bh.entered)
	}
	rec, ok = fastServe(h, http.MethodPost, 3)
	if !ok {
		t.Fatal("ninth global request did not complete")
	}
	if rec.Code != http.StatusServiceUnavailable || !strings.Contains(rec.Body.String(), "server busy") {
		t.Errorf("default global cap: code=%d body=%s", rec.Code, rec.Body.String())
	}

	bh.close()
	for _, call := range held {
		waitDone(t, call)
	}
}

// TestMetricsCountsRateLimit429 pins the 429 counter through the real Metrics
// middleware wrapping the global token bucket.
func TestMetricsCountsRateLimit429(t *testing.T) {
	reg := metrics.New()
	limiter := rate.NewLimiter(rate.Limit(0.001), 1)
	h := serve.Chain(serve.Metrics(reg), serve.RateLimit(limiter))(serveOKHandler())

	if rec, ok := fastServe(h, http.MethodPost, 0); !ok || rec.Code != http.StatusOK {
		t.Fatalf("first request: ok=%v code=%d, want 200", ok, rec.Code)
	}
	rec, ok := fastServe(h, http.MethodPost, 0)
	if !ok || rec.Code != http.StatusTooManyRequests {
		t.Fatalf("second request: ok=%v code=%d, want 429", ok, rec.Code)
	}
	if rec.Header().Get("Retry-After") == "" {
		t.Error("429 must carry Retry-After")
	}

	text := reg.Render()
	requireMetricLine(t, text, `contentmcp_requests_total{status_class="2xx"} 1`)
	requireMetricLine(t, text, `contentmcp_requests_total{status_class="4xx"} 1`)
	requireMetricLine(t, text, `contentmcp_responses_total{code="429"} 1`)
	requireMetricLine(t, text, `contentmcp_responses_total{code="503"} 0`)
}
