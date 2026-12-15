// Package appts is the app-cloud → app-ts AI-core HTTP client.
//
// The AI core (chunking, embedding, vector writes into PostgreSQL/pgvector, semantic
// retrieval) lives in app-ts; app-cloud only parses documents, stores the full
// text in Mongo and drives the cloud_vector_tasks state machine. This package
// is the single place that talks to app-ts's internal RAG API:
//
//	POST /internal/rag/ingest  {uid, uploadUuid, sourceType} -> {uploadUuid, chunks}
//	POST /internal/rag/delete  {uploadUuid}                  -> {deleted: true}
//	POST /internal/rag/search  {uid, query, limit, uploadUuids?, excludeUploadUuid?}
//	                           -> {hits: [{uploadUuid, chunkId, text, score, rerankScore}]}
//
// Wire detail: app-ts parses identity fields as STRINGS (its internal routes
// validate uid with a string check), so the numeric uid is serialized as a
// decimal string in both ingest and search payloads. X-Uid is forwarded too,
// for tracing.
//
// Authentication is the shared APISIX consumer key in the apikey header
// (app-ts internal routes validate only the key; identity travels in the body).
// Outbound TLS trusts the shared CA via SSL_CERT_FILE — there is deliberately
// no InsecureSkipVerify here.
package appts

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"

	"app-cloud/internal/config"
)

// Internal paths served by app-ts (see app-go/app-cloud/README.md).
const (
	pathIngest = "/internal/rag/ingest"
	pathDelete = "/internal/rag/delete"
	pathSearch = "/internal/rag/search"

	// maxResponseBytes caps one response body read. Search pages are small
	// (limit <= 100 chunk texts); the cap only guards against a runaway
	// downstream and never truncates a legitimate answer.
	maxResponseBytes = 8 << 20
)

// ErrNotConfigured is returned by a nil (disabled) client. Callers normally
// keep the AI features off when the client cannot be built, so this is a
// defensive guard rather than an expected path.
var ErrNotConfigured = errors.New("app-ts client not configured (APPCLOUD__APP_TS__BASE_URL / API_KEY)")

// ChunkHit — one vector match returned by app-ts semantic search. RerankScore
// is set when the AI core reranked the hits; callers prefer it when present.
type ChunkHit struct {
	UploadUUID  string  `json:"uploadUuid"`
	ChunkID     string  `json:"chunkId"`
	Text        string  `json:"text"`
	Score       float64 `json:"score"`
	RerankScore float64 `json:"rerankScore"`
}

// Error is a non-2xx answer from app-ts. StatusCode lets callers classify the
// failure (document problem vs downstream unavailable).
type Error struct {
	StatusCode int
	Detail     string
}

func (e *Error) Error() string {
	if e.Detail == "" {
		return fmt.Sprintf("app-ts http %d", e.StatusCode)
	}
	return fmt.Sprintf("app-ts http %d: %s", e.StatusCode, e.Detail)
}

// StatusCodeOf returns the app-ts HTTP status carried by err, or 0 for
// transport/decode failures (app-ts could not be reached at all).
func StatusCodeOf(err error) int {
	var apiErr *Error
	if errors.As(err, &apiErr) {
		return apiErr.StatusCode
	}
	return 0
}

// IsDocumentProblem reports whether err means the request itself can never
// succeed for this content (HTTP 4xx), so the caller should stop retrying and
// mark the document not_supported.
//
// Authentication/rate answers (401/403/429) are deliberately excluded: they
// are deployment or quota problems, not document problems, and must stay
// retryable so a fixed key/capacity heals the backlog. 5xx and
// transport/timeout errors are downstream unavailability (retry later).
func IsDocumentProblem(err error) bool {
	switch StatusCodeOf(err) {
	case http.StatusBadRequest, http.StatusNotFound, http.StatusConflict,
		http.StatusRequestEntityTooLarge, http.StatusUnsupportedMediaType,
		http.StatusUnprocessableEntity:
		return true
	default:
		return false
	}
}

// Client calls app-ts's internal RAG API.
type Client struct {
	baseURL string
	apiKey  string
	// ingestTimeout bounds chunk+embed+write for one document (default 120s);
	// timeout bounds delete/search (default 15s).
	ingestTimeout time.Duration
	timeout       time.Duration
	// Separate http.Clients so one call's budget never leaks into another's;
	// they share a transport so connections are pooled.
	ingestClient *http.Client
	client       *http.Client
}

// New builds the client from the app_ts config. A disabled config (no origin
// or no shared key) yields a nil client: the caller keeps the AI features off
// instead of issuing doomed calls.
func New(cfg config.AppTSConfig) *Client {
	if !cfg.Enabled() {
		return nil
	}
	ingestTimeout := time.Duration(cfg.IngestTimeoutMs) * time.Millisecond
	if ingestTimeout <= 0 {
		ingestTimeout = time.Duration(config.DefaultAppTSIngestTimeoutMs) * time.Millisecond
	}
	timeout := time.Duration(cfg.TimeoutMs) * time.Millisecond
	if timeout <= 0 {
		timeout = time.Duration(config.DefaultAppTSTimeoutMs) * time.Millisecond
	}
	transport := &http.Transport{Proxy: http.ProxyFromEnvironment}
	return &Client{
		baseURL:       strings.TrimRight(strings.TrimSpace(cfg.BaseURL), "/"),
		apiKey:        strings.TrimSpace(cfg.APIKey),
		ingestTimeout: ingestTimeout,
		timeout:       timeout,
		ingestClient:  &http.Client{Timeout: ingestTimeout, Transport: transport},
		client:        &http.Client{Timeout: timeout, Transport: transport},
	}
}

// Ingest asks app-ts to chunk, embed and store one parsed drive document and
// returns the number of chunks written. app-ts pulls the body text from
// app-cloud's /internal/cloud/document-text, so the payload carries identity
// only.
func (c *Client) Ingest(ctx context.Context, uid int64, uploadUUID, sourceType string) (int, error) {
	if c == nil {
		return 0, ErrNotConfigured
	}
	payload := struct {
		UID        string `json:"uid"`
		UploadUUID string `json:"uploadUuid"`
		SourceType string `json:"sourceType"`
	}{UID: identity(uid), UploadUUID: uploadUUID, SourceType: sourceType}
	var out struct {
		UploadUUID string `json:"uploadUuid"`
		Chunks     int    `json:"chunks"`
	}
	if err := c.post(ctx, c.ingestClient, c.ingestTimeout, pathIngest, uid, payload, &out); err != nil {
		return 0, err
	}
	return out.Chunks, nil
}

// Delete removes every vector of one file from the AI core. Idempotent on the
// app-ts side: deleting an unknown upload_uuid is a success.
func (c *Client) Delete(ctx context.Context, uploadUUID string) error {
	if c == nil {
		return ErrNotConfigured
	}
	payload := struct {
		UploadUUID string `json:"uploadUuid"`
	}{UploadUUID: uploadUUID}
	return c.post(ctx, c.client, c.timeout, pathDelete, 0, payload, nil)
}

// Search runs a semantic query scoped to one uid and returns the ranked chunk
// hits. uploadUUIDs limits the search to a set of files (folder scope);
// excludeUploadUUID keeps one file out of the answer (similar-files path).
func (c *Client) Search(ctx context.Context, uid int64, query string, limit int,
	uploadUUIDs []string, excludeUploadUUID string) ([]ChunkHit, error) {
	if c == nil {
		return nil, ErrNotConfigured
	}
	payload := struct {
		UID               string   `json:"uid"`
		Query             string   `json:"query"`
		Limit             int      `json:"limit"`
		UploadUUIDs       []string `json:"uploadUuids,omitempty"`
		ExcludeUploadUUID string   `json:"excludeUploadUuid,omitempty"`
	}{UID: identity(uid), Query: query, Limit: limit,
		UploadUUIDs: uploadUUIDs, ExcludeUploadUUID: excludeUploadUUID}
	var out struct {
		Hits []ChunkHit `json:"hits"`
	}
	if err := c.post(ctx, c.client, c.timeout, pathSearch, uid, payload, &out); err != nil {
		return nil, err
	}
	if out.Hits == nil {
		return []ChunkHit{}, nil
	}
	return out.Hits, nil
}

// identity renders the numeric uid as the decimal string app-ts expects in
// request bodies (its routes parse identity with a strictly-typed string
// reader; a JSON number would be rejected as a malformed request).
func identity(uid int64) string {
	return strconv.FormatInt(uid, 10)
}

// post marshals payload, calls one internal path with the shared M2M headers
// and decodes a 2xx answer into out (nil out skips decoding).
func (c *Client) post(ctx context.Context, client *http.Client, timeout time.Duration,
	path string, uid int64, payload, out any) error {
	raw, err := json.Marshal(payload)
	if err != nil {
		return fmt.Errorf("app-ts %s: encode request: %w", path, err)
	}
	callCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(callCtx, http.MethodPost, c.baseURL+path, bytes.NewReader(raw))
	if err != nil {
		return fmt.Errorf("app-ts %s: build request: %w", path, err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("apikey", c.apiKey)
	if uid > 0 {
		req.Header.Set("X-Uid", strconv.FormatInt(uid, 10))
	}
	resp, err := client.Do(req)
	if err != nil {
		return fmt.Errorf("app-ts %s: %w", path, err)
	}
	defer resp.Body.Close()
	body, readErr := io.ReadAll(io.LimitReader(resp.Body, maxResponseBytes))
	if readErr != nil {
		return fmt.Errorf("app-ts %s: read response: %w", path, readErr)
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return &Error{StatusCode: resp.StatusCode, Detail: errorDetail(body)}
	}
	if out == nil {
		return nil
	}
	if err := json.Unmarshal(body, out); err != nil {
		return fmt.Errorf("app-ts %s: decode response: %w", path, err)
	}
	return nil
}

// errorDetail extracts the human detail from an app-ts error body
// ({detail} / {message} / {error}) and bounds it so one bad document cannot
// flood logs or the last_error column.
func errorDetail(body []byte) string {
	var envelope struct {
		Detail  string `json:"detail"`
		Message string `json:"message"`
		Error   string `json:"error"`
	}
	if err := json.Unmarshal(body, &envelope); err == nil {
		for _, candidate := range []string{envelope.Detail, envelope.Message, envelope.Error} {
			if s := strings.TrimSpace(candidate); s != "" {
				return truncateRunes(s, 300)
			}
		}
	}
	return truncateRunes(strings.TrimSpace(string(body)), 300)
}

// truncateRunes cuts s to at most max runes (never splits a UTF-8 sequence).
func truncateRunes(s string, max int) string {
	if max <= 0 {
		return ""
	}
	count := 0
	for i := range s {
		if count == max {
			return s[:i]
		}
		count++
	}
	return s
}
