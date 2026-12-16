package tests

import (
	"bufio"
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"app-content-mcp/internal/metrics"
	"app-content-mcp/internal/serve"
)

func timeoutProbeHandler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if _, err := io.ReadAll(r.Body); err != nil {
			w.WriteHeader(http.StatusRequestTimeout)
			_, _ = w.Write([]byte("body timeout"))
			return
		}
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("ok"))
	})
}

// TestBodyReadDeadlineTimesOutSlowUpload pins the request-body deadline: a
// client that sends headers plus only a partial body is cut off after the
// configured budget, the handler sees a read error promptly, and the timeout
// counter increments. AccessLog wraps the deadline middleware so the
// statusRecorder Unwrap path is exercised too.
func TestBodyReadDeadlineTimesOutSlowUpload(t *testing.T) {
	reg := metrics.New()
	h := serve.Chain(
		serve.RequestID(),
		serve.AccessLog(),
		serve.BodyReadDeadline(150*time.Millisecond, reg),
	)(timeoutProbeHandler())
	ts := httptest.NewServer(h)
	defer ts.Close()

	raw, elapsed := rawHTTP(t, ts.Listener.Addr().String(), http.MethodPost, "/mcp",
		map[string]string{"Content-Type": "application/json", "Content-Length": "100"},
		`{"partial":`, 3*time.Second)
	if !strings.Contains(raw, "408 Request Timeout") {
		t.Errorf("slow upload response = %q, want 408", raw)
	}
	if elapsed >= 2*time.Second {
		t.Errorf("slow upload held for %v, want timeout near 150ms", elapsed)
	}
	requireMetricLine(t, reg.Render(), `contentmcp_timeouts_total{kind="body_read"} 1`)
}

// TestBodyReadDeadlineAllowsCompleteBody is the happy path: a body that
// arrives within the budget is read intact and no timeout is counted.
func TestBodyReadDeadlineAllowsCompleteBody(t *testing.T) {
	reg := metrics.New()
	h := serve.Chain(
		serve.AccessLog(),
		serve.BodyReadDeadline(500*time.Millisecond, reg),
	)(timeoutProbeHandler())
	ts := httptest.NewServer(h)
	defer ts.Close()

	resp, err := http.Post(ts.URL+"/mcp", "application/json", strings.NewReader(`{"ok":true}`))
	if err != nil {
		t.Fatalf("post: %v", err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != http.StatusOK || string(body) != "ok" {
		t.Errorf("complete body: code=%d body=%q, want 200 ok", resp.StatusCode, body)
	}
	if strings.Contains(reg.Render(), `contentmcp_timeouts_total{kind="body_read"} 1`) {
		t.Error("complete body must not be counted as a timeout")
	}
}

// TestBodyReadDeadlineKeepsStreamsAndSlowHandlersAlive ensures the read
// deadline does not act as a write/request timeout:
//   - GET /mcp (bodyless SSE stream) is not given a read deadline, so the
//     server background read never times out/cancels the stream context;
//   - the AccessLog/Metrics wrappers preserve http.Flusher so chunks are
//     delivered while the handler is still running;
//   - a slow POST handler that already consumed its body is not cut off.
func TestBodyReadDeadlineKeepsStreamsAndSlowHandlersAlive(t *testing.T) {
	t.Run("GET stream survives read deadline and stays flushable", func(t *testing.T) {
		reg := metrics.New()
		release := make(chan struct{})
		var once sync.Once
		releaseFn := func() { once.Do(func() { close(release) }) }
		handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			flusher, ok := w.(http.Flusher)
			if !ok {
				http.Error(w, "response writer lost Flusher", http.StatusInternalServerError)
				return
			}
			w.Header().Set("Content-Type", "text/event-stream")
			w.WriteHeader(http.StatusOK)
			_, _ = io.WriteString(w, "data: first\n\n")
			flusher.Flush()

			<-release
			select {
			case <-r.Context().Done():
				_, _ = io.WriteString(w, "data: context-cancelled\n\n")
			default:
				_, _ = io.WriteString(w, "data: second\n\n")
			}
			flusher.Flush()
		})
		h := serve.Chain(
			serve.AccessLog(),
			serve.Metrics(reg),
			serve.BodyReadDeadline(80*time.Millisecond, reg),
		)(handler)
		ts := httptest.NewServer(h)
		defer ts.Close()
		defer releaseFn()

		ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
		defer cancel()
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, ts.URL+"/mcp", nil)
		if err != nil {
			t.Fatalf("new request: %v", err)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("GET stream: %v", err)
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			body, _ := io.ReadAll(resp.Body)
			t.Fatalf("GET stream status=%d body=%s, want 200", resp.StatusCode, body)
		}
		if ct := resp.Header.Get("Content-Type"); !strings.HasPrefix(ct, "text/event-stream") {
			t.Errorf("Content-Type = %q, want text/event-stream", ct)
		}

		br := bufio.NewReader(resp.Body)
		first, err := br.ReadString('\n')
		if err != nil || !strings.Contains(first, "data: first") {
			t.Fatalf("first chunk = %q err=%v, want data: first", first, err)
		}

		// Hold the stream far longer than the 80ms read deadline.
		time.Sleep(250 * time.Millisecond)
		releaseFn()

		var rest strings.Builder
		rest.WriteString(first)
		for {
			line, err := br.ReadString('\n')
			rest.WriteString(line)
			if err != nil {
				break
			}
		}
		if !strings.Contains(rest.String(), "data: second") {
			t.Errorf("stream did not deliver second chunk: %q", rest.String())
		}
		if strings.Contains(rest.String(), "context-cancelled") {
			t.Errorf("SSE stream context was cancelled by a read deadline: %q", rest.String())
		}
		if strings.Contains(reg.Render(), `contentmcp_timeouts_total{kind="body_read"} 1`) {
			t.Error("GET stream must not count a body_read timeout")
		}
	})

	t.Run("POST slow handler after body EOF survives", func(t *testing.T) {
		reg := metrics.New()
		handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if _, err := io.ReadAll(r.Body); err != nil {
				w.WriteHeader(http.StatusRequestTimeout)
				return
			}
			select {
			case <-time.After(250 * time.Millisecond):
			case <-r.Context().Done():
				w.WriteHeader(http.StatusRequestTimeout)
				return
			}
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte("done"))
		})
		h := serve.Chain(
			serve.AccessLog(),
			serve.Metrics(reg),
			serve.BodyReadDeadline(80*time.Millisecond, reg),
		)(handler)
		ts := httptest.NewServer(h)
		defer ts.Close()

		resp, err := http.Post(ts.URL+"/mcp", "application/json", strings.NewReader(`{"body":true}`))
		if err != nil {
			t.Fatalf("post: %v", err)
		}
		defer resp.Body.Close()
		body, _ := io.ReadAll(resp.Body)
		if resp.StatusCode != http.StatusOK || string(body) != "done" {
			t.Errorf("slow handler: code=%d body=%q, want 200 done", resp.StatusCode, body)
		}
		if strings.Contains(reg.Render(), `contentmcp_timeouts_total{kind="body_read"} 1`) {
			t.Error("body already at EOF must not count a body_read timeout")
		}
	})
}
