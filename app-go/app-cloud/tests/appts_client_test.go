package tests

// Contract tests for the app-cloud → app-ts AI-core HTTP client
// (internal/clients/appts): paths, M2M headers, camelCase JSON field names,
// error classification and the ingest-vs-delete/search timeout split. All
// against httptest servers — no network, no AI core.

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"app-cloud/internal/clients/appts"
	"app-cloud/internal/config"
)

// capturedRequest is one request the fake app-ts received.
type capturedRequest struct {
	method string
	path   string
	apiKey string
	xUID   string
	body   map[string]any
}

// fakeAppTS is a scriptable app-ts: every request is recorded, then answered
// with the configured status/body after an optional delay.
type fakeAppTS struct {
	requests []capturedRequest
	status   int
	response string
	delay    time.Duration
}

func newFakeAppTS(t *testing.T) (*fakeAppTS, *httptest.Server) {
	t.Helper()
	f := &fakeAppTS{status: http.StatusOK}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		body := map[string]any{}
		_ = json.Unmarshal(raw, &body)
		f.requests = append(f.requests, capturedRequest{
			method: r.Method,
			path:   r.URL.Path,
			apiKey: r.Header.Get("apikey"),
			xUID:   r.Header.Get("X-Uid"),
			body:   body,
		})
		if f.delay > 0 {
			select {
			case <-time.After(f.delay):
			case <-r.Context().Done():
				return
			}
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(f.status)
		_, _ = w.Write([]byte(f.response))
	}))
	t.Cleanup(srv.Close)
	return f, srv
}

// apptsConfig points the client at the fake with a trailing slash on purpose:
// the client must trim it so paths never double up.
func apptsConfig(srv *httptest.Server) config.AppTSConfig {
	return config.AppTSConfig{
		BaseURL:         srv.URL + "/",
		APIKey:          "shared-key",
		TimeoutMs:       15000,
		IngestTimeoutMs: 120000,
	}
}

func TestAppTSIngestContract(t *testing.T) {
	fake, srv := newFakeAppTS(t)
	fake.response = `{"uploadUuid":"u1","chunks":7}`
	client := appts.New(apptsConfig(srv))
	if client == nil {
		t.Fatal("configured app_ts must yield a client")
	}

	chunks, err := client.Ingest(context.Background(), 42, "u1", "doc")
	if err != nil {
		t.Fatalf("ingest: %v", err)
	}
	if chunks != 7 {
		t.Fatalf("chunks = %d, want 7", chunks)
	}
	if len(fake.requests) != 1 {
		t.Fatalf("requests = %d", len(fake.requests))
	}
	req := fake.requests[0]
	if req.method != http.MethodPost || req.path != "/internal/rag/ingest" {
		t.Fatalf("call = %s %s, want POST /internal/rag/ingest", req.method, req.path)
	}
	if req.apiKey != "shared-key" {
		t.Fatalf("apikey header = %q", req.apiKey)
	}
	if req.xUID != "42" {
		t.Fatalf("X-Uid header = %q, want the caller uid", req.xUID)
	}
	// app-ts validates identity fields strictly as strings: the numeric uid must
	// travel as a decimal string or every ingest would be a malformed request.
	if req.body["uid"] != "42" || req.body["uploadUuid"] != "u1" ||
		req.body["sourceType"] != "doc" {
		t.Fatalf("ingest body = %v", req.body)
	}
}

func TestAppTSDeleteContract(t *testing.T) {
	fake, srv := newFakeAppTS(t)
	fake.response = `{"deleted":true}`
	client := appts.New(apptsConfig(srv))

	if err := client.Delete(context.Background(), "u1"); err != nil {
		t.Fatalf("delete: %v", err)
	}
	req := fake.requests[0]
	if req.method != http.MethodPost || req.path != "/internal/rag/delete" {
		t.Fatalf("call = %s %s", req.method, req.path)
	}
	if req.body["uploadUuid"] != "u1" {
		t.Fatalf("delete body = %v", req.body)
	}
	// Delete carries no uid: the AI core drops vectors by upload_uuid only.
	if req.xUID != "" {
		t.Fatalf("delete must not send X-Uid, got %q", req.xUID)
	}
}

func TestAppTSSearchContract(t *testing.T) {
	fake, srv := newFakeAppTS(t)
	fake.response = `{"hits":[
		{"uploadUuid":"u1","chunkId":"c1","text":"片段一","score":0.9,"rerankScore":0.95},
		{"uploadUuid":"u2","chunkId":"c2","text":"片段二","score":0.8}
	]}`
	client := appts.New(apptsConfig(srv))

	hits, err := client.Search(context.Background(), 42, "查询词", 5, []string{"u1", "u2"}, "self")
	if err != nil {
		t.Fatalf("search: %v", err)
	}
	if len(hits) != 2 {
		t.Fatalf("hits = %d", len(hits))
	}
	if hits[0].UploadUUID != "u1" || hits[0].ChunkID != "c1" || hits[0].Text != "片段一" ||
		hits[0].Score != 0.9 || hits[0].RerankScore != 0.95 {
		t.Fatalf("hit[0] = %+v", hits[0])
	}
	req := fake.requests[0]
	if req.method != http.MethodPost || req.path != "/internal/rag/search" {
		t.Fatalf("call = %s %s", req.method, req.path)
	}
	if req.xUID != "42" {
		t.Fatalf("X-Uid = %q", req.xUID)
	}
	if req.body["uid"] != "42" || req.body["query"] != "查询词" ||
		req.body["limit"] != float64(5) {
		t.Fatalf("search body = %v", req.body)
	}
	uuids, ok := req.body["uploadUuids"].([]any)
	if !ok || len(uuids) != 2 || uuids[0] != "u1" || uuids[1] != "u2" {
		t.Fatalf("uploadUuids = %v", req.body["uploadUuids"])
	}
	if req.body["excludeUploadUuid"] != "self" {
		t.Fatalf("excludeUploadUuid = %v", req.body["excludeUploadUuid"])
	}

	// Unscoped search omits the optional fields entirely (not null/empty).
	fake.response = `{"hits":[]}`
	hits, err = client.Search(context.Background(), 42, "q", 3, nil, "")
	if err != nil {
		t.Fatalf("unscoped search: %v", err)
	}
	if hits == nil || len(hits) != 0 {
		t.Fatalf("empty answer must be an empty slice, got %#v", hits)
	}
	req = fake.requests[1]
	if _, present := req.body["uploadUuids"]; present {
		t.Fatalf("empty scope must be omitted: %v", req.body)
	}
	if _, present := req.body["excludeUploadUuid"]; present {
		t.Fatalf("empty exclusion must be omitted: %v", req.body)
	}
}

// 4xx answers are document problems (permanent), except the auth/quota
// statuses which stay retryable deployment problems; 5xx and transport errors
// are downstream unavailability.
func TestAppTSErrorClassification(t *testing.T) {
	docProblem := []int{http.StatusBadRequest, http.StatusNotFound, http.StatusConflict,
		http.StatusRequestEntityTooLarge, http.StatusUnsupportedMediaType, http.StatusUnprocessableEntity}
	retryable := []int{http.StatusUnauthorized, http.StatusForbidden, http.StatusTooManyRequests,
		http.StatusInternalServerError, http.StatusBadGateway, http.StatusServiceUnavailable}

	for _, status := range append(append([]int{}, docProblem...), retryable...) {
		fake, srv := newFakeAppTS(t)
		fake.status = status
		fake.response = `{"detail":"文档无法解析"}`
		client := appts.New(apptsConfig(srv))

		_, err := client.Ingest(context.Background(), 42, "u1", "doc")
		if err == nil {
			t.Fatalf("status %d must fail", status)
		}
		if got := appts.StatusCodeOf(err); got != status {
			t.Fatalf("status %d carried as %d", status, got)
		}
		var apiErr *appts.Error
		if !errors.As(err, &apiErr) {
			t.Fatalf("status %d must be *appts.Error, got %T", status, err)
		}
		if !strings.Contains(apiErr.Error(), "文档无法解析") {
			t.Fatalf("error detail lost: %v", apiErr)
		}
		wantDocProblem := false
		for _, s := range docProblem {
			if s == status {
				wantDocProblem = true
			}
		}
		if got := appts.IsDocumentProblem(err); got != wantDocProblem {
			t.Fatalf("IsDocumentProblem(%d) = %v, want %v", status, got, wantDocProblem)
		}
	}

	// Transport failure: app-ts unreachable → unavailable, not a document
	// problem (the same document succeeds once the service is back).
	srv := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}))
	srv.Close()
	client := appts.New(config.AppTSConfig{BaseURL: srv.URL, APIKey: "k",
		TimeoutMs: 1000, IngestTimeoutMs: 1000})
	_, err := client.Ingest(context.Background(), 42, "u1", "doc")
	if err == nil || appts.IsDocumentProblem(err) || appts.StatusCodeOf(err) != 0 {
		t.Fatalf("transport failure classification wrong: %v", err)
	}

	// Malformed 2xx payload: a protocol problem, not a document problem.
	fake, srv2 := newFakeAppTS(t)
	fake.response = "not-json"
	client = appts.New(apptsConfig(srv2))
	if _, err := client.Ingest(context.Background(), 42, "u1", "doc"); err == nil ||
		appts.IsDocumentProblem(err) {
		t.Fatalf("decode failure classification wrong: %v", err)
	}
}

// The ingest call uses the 120s budget while delete/search use the shorter
// 15s one; a hung call must return (and stay retryable) instead of blocking
// the worker forever.
func TestAppTSTimeoutsAreBounded(t *testing.T) {
	fake, srv := newFakeAppTS(t)
	fake.delay = 2 * time.Second
	client := appts.New(config.AppTSConfig{BaseURL: srv.URL, APIKey: "k",
		TimeoutMs: 40, IngestTimeoutMs: 40})

	start := time.Now()
	_, err := client.Search(context.Background(), 42, "q", 5, nil, "")
	elapsed := time.Since(start)
	if err == nil {
		t.Fatal("hung app-ts must fail")
	}
	if elapsed > time.Second {
		t.Fatalf("timeout not enforced, elapsed = %s", elapsed)
	}
	if appts.IsDocumentProblem(err) {
		t.Fatalf("timeout must stay retryable, got %v", err)
	}
}

func TestAppTSDisabledClient(t *testing.T) {
	if client := appts.New(config.AppTSConfig{}); client != nil {
		t.Fatal("no origin/key must yield a nil client")
	}
	if client := appts.New(config.AppTSConfig{BaseURL: "https://app-ts:8000"}); client != nil {
		t.Fatal("no api key must yield a nil client (fail closed)")
	}
	var client *appts.Client // nil client is defensive-nil, never a panic
	if _, err := client.Ingest(context.Background(), 1, "u", "doc"); !errors.Is(err, appts.ErrNotConfigured) {
		t.Fatalf("nil client ingest = %v", err)
	}
	if err := client.Delete(context.Background(), "u"); !errors.Is(err, appts.ErrNotConfigured) {
		t.Fatalf("nil client delete = %v", err)
	}
	if _, err := client.Search(context.Background(), 1, "q", 1, nil, ""); !errors.Is(err, appts.ErrNotConfigured) {
		t.Fatalf("nil client search = %v", err)
	}
	if appts.IsDocumentProblem(appts.ErrNotConfigured) {
		t.Fatal("unconfigured client must not read as a document problem")
	}
}
