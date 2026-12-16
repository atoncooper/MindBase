package tests

import (
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	"app-content-mcp/internal/identity"
	"app-content-mcp/internal/metrics"
)

// requireMetricLine asserts that a Prometheus exposition text contains the
// exact sample line.
func requireMetricLine(t *testing.T, text, line string) {
	t.Helper()
	if !strings.Contains(text, line+"\n") {
		t.Errorf("metrics missing %q\n--- exposition ---\n%s", line, text)
	}
}

// awaitMetricLine polls a registry until the sample line appears (for metrics
// updated by handler goroutines after the response has been written).
func awaitMetricLine(t *testing.T, reg *metrics.Registry, line string) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for {
		if strings.Contains(reg.Render(), line+"\n") {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for metric %q\n--- exposition ---\n%s", line, reg.Render())
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// blockingHandler signals on entered and blocks until release is closed; it
// lets concurrency tests hold slots deterministically.
type blockingHandler struct {
	entered chan struct{}
	release chan struct{}
	once    sync.Once
}

func newBlockingHandler() *blockingHandler {
	return &blockingHandler{
		entered: make(chan struct{}, 128),
		release: make(chan struct{}),
	}
}

func (b *blockingHandler) ServeHTTP(w http.ResponseWriter, _ *http.Request) {
	b.entered <- struct{}{}
	<-b.release
	w.WriteHeader(http.StatusOK)
}

func (b *blockingHandler) close() { b.once.Do(func() { close(b.release) }) }

type serveCall struct {
	rec  *httptest.ResponseRecorder
	done chan struct{}
}

func startServeCall(h http.Handler, method string, uid int64) *serveCall {
	req := httptest.NewRequest(method, "/mcp", nil)
	if uid > 0 {
		req = req.WithContext(identity.IntoContext(req.Context(), uid))
	}
	rec := httptest.NewRecorder()
	call := &serveCall{rec: rec, done: make(chan struct{})}
	go func() {
		defer close(call.done)
		h.ServeHTTP(rec, req)
	}()
	return call
}

func waitEntered(t *testing.T, ch <-chan struct{}) {
	t.Helper()
	select {
	case <-ch:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for blocked handler to be entered")
	}
}

func waitDone(t *testing.T, call *serveCall) {
	t.Helper()
	select {
	case <-call.done:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for request to finish")
	}
}

// fastServe runs one request expected to complete quickly (typically a
// rejection), returning ok=false if it did not finish within 2s.
func fastServe(h http.Handler, method string, uid int64) (*httptest.ResponseRecorder, bool) {
	call := startServeCall(h, method, uid)
	select {
	case <-call.done:
		return call.rec, true
	case <-time.After(2 * time.Second):
		return nil, false
	}
}

// rawHTTP sends one HTTP/1.1 request on a raw TCP connection and reads the
// response until the server closes or readTimeout elapses. It is used to
// simulate a stalled upload (headers plus a partial body) without the HTTP
// client trying to finish the body.
func rawHTTP(t *testing.T, addr, method, path string, headers map[string]string, body string, readTimeout time.Duration) (raw string, elapsed time.Duration) {
	t.Helper()
	conn, err := net.DialTimeout("tcp", addr, 2*time.Second)
	if err != nil {
		t.Fatalf("dial %s: %v", addr, err)
	}
	defer conn.Close()

	var req strings.Builder
	fmt.Fprintf(&req, "%s %s HTTP/1.1\r\nHost: %s\r\n", method, path, addr)
	keys := make([]string, 0, len(headers))
	for k := range headers {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		fmt.Fprintf(&req, "%s: %s\r\n", k, headers[k])
	}
	req.WriteString("\r\n")

	start := time.Now()
	if _, err := conn.Write([]byte(req.String())); err != nil {
		t.Fatalf("write request headers: %v", err)
	}
	if body != "" {
		if _, err := conn.Write([]byte(body)); err != nil {
			t.Fatalf("write partial body: %v", err)
		}
	}
	_ = conn.SetReadDeadline(time.Now().Add(readTimeout))
	data, _ := io.ReadAll(conn)
	return string(data), time.Since(start)
}
