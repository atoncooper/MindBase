package settings

import (
	"context"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strings"
	"time"
)

// OAuth endpoints are user-influenced (protected-resource metadata, AS
// metadata, token and registration endpoints). They must be validated against
// forbidden address ranges and then PINNED: the same address that was
// validated is the one dialed, so a DNS answer that changes between validation
// and connect (rebinding) cannot redirect the request to an internal target.
// Redirects are denied; the original hostname stays in the URL so Host and TLS
// SNI/certificate verification still use it.
//
// The small exported helpers below are the seam used by tests/ (app-user keeps
// all Go tests outside internal/); production callers go through MCPService
// (assertOAuthURL / oauthDo).

// OAuthLookupFunc resolves an OAuth endpoint hostname. Tests inject a fake
// resolver to simulate DNS rebinding and mixed public/private answers.
type OAuthLookupFunc func(ctx context.Context, host string) ([]netip.Addr, error)

func defaultOAuthLookup(ctx context.Context, host string) ([]netip.Addr, error) {
	return net.DefaultResolver.LookupNetIP(ctx, "ip", host)
}

var forbiddenOAuthV4 = []netip.Prefix{
	netip.MustParsePrefix("0.0.0.0/8"),
	netip.MustParsePrefix("10.0.0.0/8"),
	netip.MustParsePrefix("100.64.0.0/10"),
	netip.MustParsePrefix("127.0.0.0/8"),
	netip.MustParsePrefix("169.254.0.0/16"),
	netip.MustParsePrefix("168.63.129.16/32"),
	netip.MustParsePrefix("172.16.0.0/12"),
	netip.MustParsePrefix("192.0.0.0/24"),
	netip.MustParsePrefix("192.0.2.0/24"),
	netip.MustParsePrefix("192.88.99.0/24"),
	netip.MustParsePrefix("192.168.0.0/16"),
	netip.MustParsePrefix("198.18.0.0/15"),
	netip.MustParsePrefix("198.51.100.0/24"),
	netip.MustParsePrefix("203.0.113.0/24"),
	netip.MustParsePrefix("224.0.0.0/4"),
	netip.MustParsePrefix("240.0.0.0/4"),
}

var forbiddenOAuthV6 = []netip.Prefix{
	netip.MustParsePrefix("::/96"),          // unspecified, loopback and deprecated IPv4-compatible
	netip.MustParsePrefix("100::/64"),       // discard-only
	netip.MustParsePrefix("2001::/23"),      // IETF protocol assignments (Teredo, benchmarking, ORCHID, ...)
	netip.MustParsePrefix("2001:db8::/32"),  // documentation
	netip.MustParsePrefix("2002::/16"),      // 6to4 (deprecated; embedded IPv4 cannot be trusted)
	netip.MustParsePrefix("3fff::/20"),      // documentation (RFC 9637)
	netip.MustParsePrefix("64:ff9b::/96"),   // NAT64 well-known
	netip.MustParsePrefix("64:ff9b:1::/48"), // NAT64 local-use
	netip.MustParsePrefix("fc00::/7"),       // unique local
	netip.MustParsePrefix("fe80::/10"),      // link-local
	netip.MustParsePrefix("fec0::/10"),      // deprecated site-local
	netip.MustParsePrefix("ff00::/8"),       // multicast
}

// isForbiddenOAuthAddr reports whether an address is unsafe for user-influenced
// OAuth egress. IPv4-mapped IPv6 is rejected unconditionally to avoid ambiguity.
func isForbiddenOAuthAddr(addr netip.Addr) bool {
	if !addr.IsValid() {
		return true
	}
	if addr.Is4In6() {
		return true
	}
	addr = addr.Unmap()
	if addr.Is4() {
		for _, p := range forbiddenOAuthV4 {
			if p.Contains(addr) {
				return true
			}
		}
		return false
	}
	for _, p := range forbiddenOAuthV6 {
		if p.Contains(addr) {
			return true
		}
	}
	return false
}

func oauthBlockedHostname(host string) bool {
	host = strings.TrimSuffix(strings.ToLower(strings.TrimSpace(host)), ".")
	if host == "" {
		return true
	}
	if _, err := netip.ParseAddr(host); err == nil {
		return false
	}
	return host == "localhost" || host == "host.docker.internal" ||
		host == "metadata.google.internal" || host == "metadata.goog" ||
		strings.HasSuffix(host, ".localhost") || strings.HasSuffix(host, ".local") ||
		strings.HasSuffix(host, ".internal")
}

// ValidateOAuthURL performs the static policy checks (scheme, embedded
// credentials, local hostname denylist, forbidden literal IP ranges). DNS is
// deliberately not resolved here; ResolveOAuthPinnedIP does that once.
func ValidateOAuthURL(raw string, allowPrivate bool) (*url.URL, error) {
	raw = strings.TrimSpace(raw)
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" {
		return nil, mcpInvalid("OAuth 端点地址不合法")
	}
	if u.User != nil {
		return nil, mcpInvalid("OAuth 端点地址不能包含用户名或密码")
	}
	if u.Scheme != "https" && !(u.Scheme == "http" && allowPrivate) {
		return nil, mcpInvalid("OAuth 端点必须是 https")
	}
	if allowPrivate {
		return u, nil
	}
	host := strings.TrimSuffix(strings.ToLower(strings.TrimSpace(u.Hostname())), ".")
	if host == "" {
		return nil, mcpInvalid("OAuth 端点地址不合法")
	}
	if oauthBlockedHostname(host) {
		return nil, mcpInvalid("OAuth 端点不能指向私网地址")
	}
	if addr, perr := netip.ParseAddr(host); perr == nil {
		if isForbiddenOAuthAddr(addr) {
			return nil, mcpInvalid("OAuth 端点不能指向私网地址")
		}
		return u, nil
	}
	return u, nil
}

// ResolveOAuthPinnedIP validates every DNS answer and returns the one address
// the connection will be pinned to. Mixed public+private answer sets are
// rejected as a whole.
func ResolveOAuthPinnedIP(ctx context.Context, u *url.URL, allowPrivate bool, lookup OAuthLookupFunc) (netip.Addr, error) {
	if u == nil {
		return netip.Addr{}, mcpInvalid("OAuth 端点地址不合法")
	}
	host := strings.TrimSuffix(strings.ToLower(strings.TrimSpace(u.Hostname())), ".")
	if host == "" {
		return netip.Addr{}, mcpInvalid("OAuth 端点地址不合法")
	}
	if addr, err := netip.ParseAddr(host); err == nil {
		if !allowPrivate && isForbiddenOAuthAddr(addr) {
			return netip.Addr{}, mcpInvalid("OAuth 端点不能指向私网/保留地址")
		}
		return addr.Unmap(), nil
	}
	if !allowPrivate && oauthBlockedHostname(host) {
		return netip.Addr{}, mcpInvalid("OAuth 端点不能指向私网地址")
	}
	if lookup == nil {
		lookup = defaultOAuthLookup
	}
	addrs, err := lookup(ctx, host)
	if err != nil || len(addrs) == 0 {
		return netip.Addr{}, mcpInvalid("OAuth 端点域名无法解析")
	}
	for _, addr := range addrs {
		if !addr.IsValid() || (!allowPrivate && isForbiddenOAuthAddr(addr)) {
			return netip.Addr{}, mcpInvalid("OAuth 端点解析到私网/保留地址，已拒绝")
		}
	}
	chosen := addrs[0]
	for _, addr := range addrs {
		if addr.Unmap().Is4() {
			chosen = addr
			break
		}
	}
	return chosen.Unmap(), nil
}

// DoOAuthRequest sends one OAuth-related request to a validated, pinned
// endpoint. Redirects are not followed (an OAuth discovery/token request must
// not become an open redirect to an internal address).
func DoOAuthRequest(ctx context.Context, req *http.Request, allowPrivate bool, timeout time.Duration, lookup OAuthLookupFunc) (*http.Response, error) {
	if req == nil || req.URL == nil {
		return nil, mcpInvalid("OAuth 端点地址不合法")
	}
	u, err := ValidateOAuthURL(req.URL.String(), allowPrivate)
	if err != nil {
		return nil, err
	}
	pin, err := ResolveOAuthPinnedIP(ctx, u, allowPrivate, lookup)
	if err != nil {
		return nil, err
	}
	if timeout <= 0 {
		timeout = oauthDefaultTTL
	}
	transport := &http.Transport{
		// Never route user-influenced OAuth traffic through a proxy that would
		// bypass the pinned destination check.
		Proxy: nil,
		DialContext: func(dctx context.Context, network, addr string) (net.Conn, error) {
			_, port, splitErr := net.SplitHostPort(addr)
			if splitErr != nil {
				return nil, fmt.Errorf("invalid OAuth endpoint port: %w", splitErr)
			}
			dialer := &net.Dialer{Timeout: 5 * time.Second, KeepAlive: -1}
			return dialer.DialContext(dctx, network, net.JoinHostPort(pin.String(), port))
		},
		TLSHandshakeTimeout:   5 * time.Second,
		ResponseHeaderTimeout: timeout,
		DisableKeepAlives:     true,
		ForceAttemptHTTP2:     true,
	}
	client := &http.Client{
		Timeout:   timeout,
		Transport: transport,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
	resp, err := client.Do(req)
	transport.CloseIdleConnections()
	if err != nil {
		return nil, err
	}
	if resp.StatusCode >= 300 && resp.StatusCode < 400 {
		_ = resp.Body.Close()
		return nil, fmt.Errorf("OAuth 端点返回重定向（HTTP %d），默认禁止跟随", resp.StatusCode)
	}
	return resp, nil
}

func (s *MCPService) oauthTimeout() time.Duration {
	timeout := time.Duration(s.oauthCfg.TimeoutMs) * time.Millisecond
	if timeout <= 0 {
		timeout = oauthDefaultTTL
	}
	return timeout
}

func (s *MCPService) oauthDo(ctx context.Context, req *http.Request) (*http.Response, error) {
	return DoOAuthRequest(ctx, req, s.oauthCfg.AllowPrivateHosts, s.oauthTimeout(), s.oauthLookup)
}
