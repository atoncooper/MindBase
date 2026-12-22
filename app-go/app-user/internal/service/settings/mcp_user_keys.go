// User personal MCP API key proxy client (settings domain).
//
// The signed-in user manages their own personal MCP keys through
// /settings/mcp/api-keys; the authoritative store and lifecycle live in
// app-admin (mcp_api_keys, owner_uid = caller uid). This client calls the
// per-user internal endpoints with the service credential X-Internal-Key.
//
// Secrecy rules: the admin key is only ever written to the X-Internal-Key
// header, and raw user key material (the one-time "secret" field) is passed
// straight through to the router without logging. Upstream error bodies only
// contribute their {"detail"} field to user-facing errors.
package settings

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"app-user/internal/config"
)

const (
	// defaultUserMCPKeysTimeout is used when timeout_ms is unset or invalid.
	defaultUserMCPKeysTimeout = 5 * time.Second
	// userMCPKeysMaxResponseBytes caps how much of an app-admin response we read.
	userMCPKeysMaxResponseBytes = 1 << 20
)

var (
	// ErrUserMCPKeysDisabled is returned when admin_base_url or admin_key is empty.
	ErrUserMCPKeysDisabled = errors.New("MCP 个人访问密钥功能未启用")
	// ErrUserMCPKeysUnavailable covers transport failures, timeouts and malformed
	// or unexpected upstream responses.
	ErrUserMCPKeysUnavailable = errors.New("MCP 个人访问密钥服务暂时不可用，请稍后重试")
)

// UserMCPKeysUpstreamError is a structured error answered by app-admin (4xx
// and 503). Status and Detail are passed through to the caller so the
// settings route can mirror the admin response. Error() deliberately omits
// the detail (and any key material) so logs stay clean.
type UserMCPKeysUpstreamError struct {
	Status int
	Detail string
}

func (e *UserMCPKeysUpstreamError) Error() string {
	return fmt.Sprintf("app-admin mcp user keys http %d", e.Status)
}

// UserMCPKeysService proxies personal MCP API key operations to app-admin.
// A nil receiver is a disabled client (safe for offline settings tests).
type UserMCPKeysService struct {
	baseURL  string
	adminKey string
	client   *http.Client
}

// NewUserMCPKeysService builds the client from settings.user_mcp_keys.
// An empty base URL or admin key leaves the feature disabled (Enabled=false).
func NewUserMCPKeysService(cfg config.UserMCPKeysConfig) *UserMCPKeysService {
	timeout := time.Duration(cfg.TimeoutMs) * time.Millisecond
	if timeout <= 0 {
		timeout = defaultUserMCPKeysTimeout
	}
	// The app-admin endpoint is internal; never send the management credential
	// through an environment HTTP proxy.
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.Proxy = nil
	return &UserMCPKeysService{
		baseURL:  strings.TrimRight(strings.TrimSpace(cfg.AdminBaseURL), "/"),
		adminKey: strings.TrimSpace(cfg.AdminKey),
		client: &http.Client{
			Timeout:   timeout,
			Transport: transport,
			// Never follow redirects: Go only strips Authorization/Cookie, so a
			// redirected request would forward our custom X-Internal-Key header
			// to the redirect target. A 3xx is treated as an unhealthy upstream.
			CheckRedirect: func(_ *http.Request, _ []*http.Request) error { return http.ErrUseLastResponse },
		},
	}
}

// Enabled reports whether both the admin base URL and internal key are configured.
func (s *UserMCPKeysService) Enabled() bool {
	return s != nil && s.baseURL != "" && s.adminKey != ""
}

// ListKeys returns app-admin GET /internal/mcp-keys/user/{uid} verbatim.
func (s *UserMCPKeysService) ListKeys(ctx context.Context, uid int64) ([]byte, error) {
	return s.call(ctx, http.MethodGet, userMCPKeysPath(uid), nil)
}

// CreateKey returns app-admin POST /internal/mcp-keys/user/{uid} verbatim.
// body is the router-whitelisted JSON object (name/allowedTools/expiresAt).
func (s *UserMCPKeysService) CreateKey(ctx context.Context, uid int64, body []byte) ([]byte, error) {
	return s.call(ctx, http.MethodPost, userMCPKeysPath(uid), body)
}

// UpdateKey returns app-admin PATCH /internal/mcp-keys/user/{uid}/{keyId} verbatim.
func (s *UserMCPKeysService) UpdateKey(ctx context.Context, uid int64, keyID string, body []byte) ([]byte, error) {
	return s.call(ctx, http.MethodPatch, userMCPKeysPath(uid)+"/"+url.PathEscape(keyID), body)
}

// RotateKey returns app-admin POST /internal/mcp-keys/user/{uid}/{keyId}/rotate
// verbatim (new key + one-time secret + oldKey).
func (s *UserMCPKeysService) RotateKey(ctx context.Context, uid int64, keyID string, body []byte) ([]byte, error) {
	return s.call(ctx, http.MethodPost, userMCPKeysPath(uid)+"/"+url.PathEscape(keyID)+"/rotate", body)
}

// RevokeKey returns app-admin POST /internal/mcp-keys/user/{uid}/{keyId}/revoke verbatim.
func (s *UserMCPKeysService) RevokeKey(ctx context.Context, uid int64, keyID string, body []byte) ([]byte, error) {
	return s.call(ctx, http.MethodPost, userMCPKeysPath(uid)+"/"+url.PathEscape(keyID)+"/revoke", body)
}

func userMCPKeysPath(uid int64) string {
	return "/internal/mcp-keys/user/" + strconv.FormatInt(uid, 10)
}

// call performs one internal request and maps app-admin responses:
//   - 2xx JSON object → returned raw (view shape passes through unchanged)
//   - 4xx or 503 JSON {"detail"} → *UserMCPKeysUpstreamError (passed through)
//   - transport/timeout, non-JSON or other upstream failures → ErrUserMCPKeysUnavailable
func (s *UserMCPKeysService) call(ctx context.Context, method, path string, body []byte) ([]byte, error) {
	if !s.Enabled() {
		return nil, ErrUserMCPKeysDisabled
	}
	var reader io.Reader
	if body != nil {
		reader = bytes.NewReader(body)
	}
	req, err := http.NewRequestWithContext(ctx, method, s.baseURL+path, reader)
	if err != nil {
		return nil, fmt.Errorf("%w: build request: %v", ErrUserMCPKeysUnavailable, err)
	}
	req.Header.Set("X-Internal-Key", s.adminKey)
	req.Header.Set("Accept", "application/json")
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := s.client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrUserMCPKeysUnavailable, err)
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, userMCPKeysMaxResponseBytes+1))
	if err != nil {
		return nil, fmt.Errorf("%w: read response: %v", ErrUserMCPKeysUnavailable, err)
	}
	if len(raw) > userMCPKeysMaxResponseBytes {
		return nil, fmt.Errorf("%w: response too large", ErrUserMCPKeysUnavailable)
	}
	if resp.StatusCode >= 200 && resp.StatusCode < 300 {
		var obj map[string]json.RawMessage
		if err := json.Unmarshal(raw, &obj); err != nil || obj == nil {
			return nil, fmt.Errorf("%w: malformed upstream success body (http %d)", ErrUserMCPKeysUnavailable, resp.StatusCode)
		}
		return raw, nil
	}
	// Error path: only a JSON object with a string detail can be passed through.
	var obj map[string]json.RawMessage
	if err := json.Unmarshal(raw, &obj); err != nil || obj == nil {
		return nil, fmt.Errorf("%w: non-JSON upstream error (http %d)", ErrUserMCPKeysUnavailable, resp.StatusCode)
	}
	var detail string
	if rawDetail, ok := obj["detail"]; ok {
		_ = json.Unmarshal(rawDetail, &detail)
	}
	detail = strings.TrimSpace(detail)
	if detail == "" {
		detail = userMCPKeysFallbackDetail(resp.StatusCode)
	}
	if (resp.StatusCode >= 400 && resp.StatusCode < 500) || resp.StatusCode == http.StatusServiceUnavailable {
		return nil, &UserMCPKeysUpstreamError{Status: resp.StatusCode, Detail: detail}
	}
	return nil, fmt.Errorf("%w: upstream http %d", ErrUserMCPKeysUnavailable, resp.StatusCode)
}

// userMCPKeysFallbackDetail supplies a Chinese message when app-admin omits
// the detail field (the status code is still passed through).
func userMCPKeysFallbackDetail(status int) string {
	switch status {
	case http.StatusBadRequest:
		return "请求参数不合法"
	case http.StatusUnauthorized:
		return "MCP 个人访问密钥服务认证失败"
	case http.StatusForbidden:
		return "无权访问 MCP 个人访问密钥"
	case http.StatusNotFound:
		return "MCP 个人访问密钥不存在"
	case http.StatusConflict:
		return "MCP 个人访问密钥状态冲突"
	case http.StatusTooManyRequests:
		return "操作过于频繁，请稍后重试"
	case http.StatusServiceUnavailable:
		return ErrUserMCPKeysUnavailable.Error()
	default:
		return "MCP 个人访问密钥请求失败"
	}
}
