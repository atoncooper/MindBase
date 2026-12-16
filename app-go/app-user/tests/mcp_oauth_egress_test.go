package tests

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	settings "app-user/internal/service/settings"
)

func oauthBracket(host string) string {
	if strings.Contains(host, ":") {
		return "[" + host + "]"
	}
	return host
}

func TestForbiddenOAuthAddresses(t *testing.T) {
	forbidden := []string{
		"0.0.0.0", "10.1.2.3", "100.64.0.1", "100.100.100.200", "127.0.0.1",
		"169.254.169.254", "168.63.129.16", "172.16.0.1", "192.0.0.192", "192.168.1.1",
		"198.18.0.1", "224.0.0.1", "255.255.255.255",
		"::", "::1", "fc00::1", "fd00:ec2::254", "fe80::1", "ff02::1",
		"2001:db8::1", "2001::1", "2002:7f00:1::1", "64:ff9b::7f00:1", "::ffff:127.0.0.1",
	}
	for _, host := range forbidden {
		raw := "https://" + oauthBracket(host) + "/meta"
		if _, err := settings.ValidateOAuthURL(raw, false); err == nil {
			t.Errorf("%s must be forbidden", host)
		}
	}
	for _, host := range []string{"93.184.216.34", "8.8.8.8", "2606:4700:4700::1111"} {
		raw := "https://" + oauthBracket(host) + "/meta"
		if _, err := settings.ValidateOAuthURL(raw, false); err != nil {
			t.Errorf("%s must be allowed: %v", host, err)
		}
	}
}

func TestOAuthStaticPolicy(t *testing.T) {
	for _, raw := range []string{
		"http://oauth.example.com/meta",
		"https://127.0.0.1/meta",
		"https://169.254.169.254/latest",
		"https://100.100.100.200/latest",
		"https://168.63.129.16/meta",
		"https://[::ffff:127.0.0.1]/meta",
		"https://[64:ff9b::7f00:1]/meta",
		"https://localhost/meta",
		"https://metadata.google.internal/meta",
		"https://user:pass@oauth.example.com/meta",
	} {
		if _, err := settings.ValidateOAuthURL(raw, false); err == nil {
			t.Errorf("ValidateOAuthURL(%q) must fail", raw)
		}
	}
	if _, err := settings.ValidateOAuthURL("https://oauth.example.com/meta", false); err != nil {
		t.Errorf("public https endpoint rejected: %v", err)
	}
	// The dev escape hatch must be explicit and allows private/http.
	if _, err := settings.ValidateOAuthURL("http://127.0.0.1:9999/meta", true); err != nil {
		t.Errorf("allow_private_hosts should allow local dev http: %v", err)
	}
}

func TestOAuthMixedDNSAnswersRejected(t *testing.T) {
	var calls atomic.Int32
	u, err := url.Parse("https://oauth.example.com/.well-known/oauth-protected-resource")
	if err != nil {
		t.Fatalf("parse URL: %v", err)
	}
	_, err = settings.ResolveOAuthPinnedIP(context.Background(), u, false, func(context.Context, string) ([]netip.Addr, error) {
		calls.Add(1)
		return []netip.Addr{netip.MustParseAddr("93.184.216.34"), netip.MustParseAddr("10.0.0.7")}, nil
	})
	if err == nil || !strings.Contains(err.Error(), "私网/保留地址") {
		t.Fatalf("mixed DNS answers must be rejected, got %v", err)
	}
	if calls.Load() != 1 {
		t.Fatalf("resolver calls = %d, want 1", calls.Load())
	}
}

func TestOAuthPinsAddressAndDeniesRedirects(t *testing.T) {
	var redirectTargetHits atomic.Int32
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		redirectTargetHits.Add(1)
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	defer target.Close()

	var seenHost atomic.Value
	var lookupCalls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seenHost.Store(r.Host)
		if r.URL.Path == "/redirect" {
			http.Redirect(w, r, target.URL+"/meta", http.StatusFound)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	defer server.Close()
	u, err := url.Parse(server.URL)
	if err != nil {
		t.Fatalf("parse test server URL: %v", err)
	}
	lookup := func(_ context.Context, host string) ([]netip.Addr, error) {
		lookupCalls.Add(1)
		// The answer is intentionally unrelated to the hostname; the transport
		// must dial this pinned address while keeping oauth.test as Host.
		if host != "oauth.test" {
			t.Errorf("unexpected lookup host %q", host)
		}
		return []netip.Addr{netip.MustParseAddr("127.0.0.1")}, nil
	}
	do := func(path string) (*http.Response, error) {
		req, rerr := http.NewRequestWithContext(context.Background(), http.MethodGet, "http://oauth.test:"+u.Port()+path, nil)
		if rerr != nil {
			t.Fatalf("new request: %v", rerr)
		}
		return settings.DoOAuthRequest(context.Background(), req, true, 2*time.Second, lookup)
	}

	resp, err := do("/meta")
	if err != nil {
		t.Fatalf("pinned OAuth request failed: %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if !strings.Contains(string(body), `"ok":true`) {
		t.Fatalf("unexpected response: %s", body)
	}
	if got := seenHost.Load(); got != "oauth.test:"+u.Port() {
		t.Fatalf("Host header = %v, want original hostname", got)
	}
	if lookupCalls.Load() != 1 {
		t.Fatalf("resolver calls = %d, want 1 (pinned)", lookupCalls.Load())
	}

	if _, err := do("/redirect"); err == nil || !strings.Contains(err.Error(), "重定向") {
		t.Fatalf("redirect must be denied with a clear error, got %v", err)
	}
	if redirectTargetHits.Load() != 0 {
		t.Fatalf("redirect target was contacted %d times", redirectTargetHits.Load())
	}
}

func TestOAuthFailClosedOnResolutionError(t *testing.T) {
	u, err := url.Parse("https://oauth.test/meta")
	if err != nil {
		t.Fatalf("parse URL: %v", err)
	}
	_, err = settings.ResolveOAuthPinnedIP(context.Background(), u, true, func(context.Context, string) ([]netip.Addr, error) {
		return nil, context.DeadlineExceeded
	})
	if err == nil {
		t.Fatal("resolution failure must deny the request")
	}
}
