package tests

// Black-box tests for the app-cloud review-preview client that now lives in
// app-admin/internal/integration/cloud. The httptest upstream pins the wire
// contract: preview URL shape, Bearer token header, 4xx {detail} echo (typed
// UpstreamError), legacy 409 disclosure mapping, 5xx/transport folding and JSON
// decode failures.

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"app-admin/internal/integration/cloud"
)

// cloudCall is one request the fake app-cloud received.
type cloudCall struct {
	Method        string
	Path          string
	Authorization string
	RequestID     string
}

// newCloudUpstream starts a fake app-cloud review endpoint answering with one
// canned status/body and recording every call.
func newCloudUpstream(t *testing.T, status int, body string) (*httptest.Server, func() []cloudCall) {
	t.Helper()
	var mu sync.Mutex
	var calls []cloudCall
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		calls = append(calls, cloudCall{
			Method:        r.Method,
			Path:          r.URL.Path,
			Authorization: r.Header.Get("Authorization"),
			RequestID:     r.Header.Get("X-Request-Id"),
		})
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_, _ = w.Write([]byte(body))
	}))
	t.Cleanup(srv.Close)
	return srv, func() []cloudCall {
		mu.Lock()
		defer mu.Unlock()
		return append([]cloudCall(nil), calls...)
	}
}

func TestCloudClientEnabled(t *testing.T) {
	cases := []struct {
		base, token string
		want        bool
	}{
		{"http://app-cloud:8007", "t", true},
		{"", "t", false},
		{"http://app-cloud:8007", "", false},
		{"", "", false},
	}
	for _, tc := range cases {
		if got := cloud.NewClient(tc.base, tc.token).Enabled(); got != tc.want {
			t.Fatalf("NewClient(%q,%q).Enabled() = %v, want %v", tc.base, tc.token, got, tc.want)
		}
	}
	if (*cloud.Client)(nil).Enabled() {
		t.Fatal("nil client must not be enabled")
	}
	if _, err := cloud.NewClient("", "").PreviewFile(1, 2); err == nil {
		t.Fatal("disabled client must reject PreviewFile")
	}
}

func TestCloudClientPreviewRequestAndGrant(t *testing.T) {
	srv, calls := newCloudUpstream(t, http.StatusOK,
		`{"url":"https://minio.example/inline?x=1","viewMode":"inline","mimeType":"application/pdf","fileName":"a.pdf","fileSize":123,"expiresIn":300}`)
	client := cloud.NewClient(srv.URL+"/", " review-token ")

	grant, err := client.PreviewFile(17, 42)
	if err != nil {
		t.Fatalf("PreviewFile: %v", err)
	}
	if grant.URL == "" || grant.ViewMode != "inline" || grant.MimeType != "application/pdf" ||
		grant.FileName != "a.pdf" || grant.FileSize != 123 || grant.ExpiresIn != 300 {
		t.Fatalf("grant decode: %+v", grant)
	}
	got := calls()
	if len(got) != 1 {
		t.Fatalf("expected 1 upstream call, got %d: %+v", len(got), got)
	}
	if got[0].Method != http.MethodGet || got[0].Path != "/internal/cloud/admin-review/shares/17/files/42/preview" {
		t.Fatalf("preview must hit GET .../shares/17/files/42/preview, got %s %s", got[0].Method, got[0].Path)
	}
	if got[0].Authorization != "Bearer review-token" {
		t.Fatalf("Authorization must carry the trimmed token, got %q", got[0].Authorization)
	}
	if got[0].RequestID == "" {
		t.Fatal("every preview call must carry an X-Request-Id correlation id")
	}
}

func TestCloudClientTextPreview(t *testing.T) {
	srv, _ := newCloudUpstream(t, http.StatusOK, `{"viewMode":"text","text":"docx body","fileName":"a.docx"}`)
	grant, err := cloud.NewClient(srv.URL, "t").PreviewFile(1, 2)
	if err != nil {
		t.Fatalf("text preview: %v", err)
	}
	if grant.ViewMode != "text" || grant.Text != "docx body" {
		t.Fatalf("text grant: %+v", grant)
	}

	// A text preview without text and a media preview without a URL are
	// malformed payloads, not empty successes.
	for _, body := range []string{
		`{"viewMode":"text","text":"   "}`,
		`{"viewMode":"inline"}`,
	} {
		srv, _ := newCloudUpstream(t, http.StatusOK, body)
		if _, err := cloud.NewClient(srv.URL, "t").PreviewFile(1, 2); err == nil {
			t.Fatalf("malformed grant %s must be rejected", body)
		}
	}
}

func TestCloudClientUpstream4xxDetailEcho(t *testing.T) {
	srv, _ := newCloudUpstream(t, http.StatusUnprocessableEntity, `{"detail":"文档无法提取文本"}`)
	_, err := cloud.NewClient(srv.URL, "t").PreviewFile(1, 2)
	var upstream *cloud.UpstreamError
	if !errors.As(err, &upstream) {
		t.Fatalf("4xx must surface as *cloud.UpstreamError, got %T %v", err, err)
	}
	if upstream.Status != http.StatusUnprocessableEntity || upstream.Detail != "文档无法提取文本" {
		t.Fatalf("upstream error shape: %+v", upstream)
	}
	// Non-JSON body keeps the raw text as the detail.
	srv2, _ := newCloudUpstream(t, http.StatusBadRequest, "boom")
	_, err = cloud.NewClient(srv2.URL, "t").PreviewFile(1, 2)
	if !errors.As(err, &upstream) || upstream.Detail != "boom" {
		t.Fatalf("plain-text 4xx detail: %v", err)
	}
}

func TestCloudClientDisclosureConflictIsTyped(t *testing.T) {
	srv, _ := newCloudUpstream(t, http.StatusConflict, `{"detail":"该分享未确认内容审核告知"}`)
	_, err := cloud.NewClient(srv.URL, "t").PreviewFile(1, 2)
	if !errors.Is(err, cloud.ErrDisclosureRequired) {
		t.Fatalf("409 must map to ErrDisclosureRequired, got %v", err)
	}
}

func TestCloudClientUpstreamFailureFolds(t *testing.T) {
	// 5xx: plain error carrying status + detail (never UpstreamError: that type
	// is reserved for caller-side 4xx reasons).
	srv, _ := newCloudUpstream(t, http.StatusBadGateway, `{"detail":"app-cloud down"}`)
	_, err := cloud.NewClient(srv.URL, "t").PreviewFile(1, 2)
	if err == nil || !strings.Contains(err.Error(), "502") || !strings.Contains(err.Error(), "app-cloud down") {
		t.Fatalf("5xx must fold into a descriptive error, got %v", err)
	}
	var upstream *cloud.UpstreamError
	if errors.As(err, &upstream) {
		t.Fatalf("5xx must not surface as UpstreamError: %v", err)
	}

	// Unreachable upstream (connection refused).
	dead, _ := newCloudUpstream(t, http.StatusOK, "{}")
	deadURL := dead.URL
	dead.Close()
	_, err = cloud.NewClient(deadURL, "t").PreviewFile(1, 2)
	if err == nil || !strings.Contains(err.Error(), "unreachable") {
		t.Fatalf("transport failure must fold into 'unreachable', got %v", err)
	}

	// Malformed 2xx JSON payload.
	bad, _ := newCloudUpstream(t, http.StatusOK, "<html>gateway</html>")
	_, err = cloud.NewClient(bad.URL, "t").PreviewFile(1, 2)
	if err == nil || !strings.Contains(err.Error(), "bad payload") {
		t.Fatalf("malformed JSON must fold into 'bad payload', got %v", err)
	}
	if json.Valid([]byte("<html>gateway</html>")) {
		t.Fatal("test fixture is unexpectedly valid JSON")
	}
}
