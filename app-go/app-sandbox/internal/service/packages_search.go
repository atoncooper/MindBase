package service

// Admin "安装依赖" PyPI search (docs/smart-sandbox.md §4/§11).
//
// The admin console must not make users type raw requirements: it searches the
// PyPI project names, lets the operator pick a distribution, then a version.
// Both reads are served by app-sandbox so the console needs no egress of its
// own and the sandbox proxy/timeout policy stays in one place.
//
// Index strategy: the PEP 691 JSON simple index (/simple/, a few MB of project
// names) is fetched once, cached in memory and persisted as one name per line.
// The file mtime anchors searchIndexTtlSeconds, so a restart reuses a fresh
// cache instead of re-downloading. Searches never touch the network after the
// first load; the per-package version lookup is a separate cached call.

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	// defaultSearchIndexURL is the upstream fallback when config leaves it empty.
	defaultSearchIndexURL = "https://pypi.org/simple/"
	// simpleIndexAccept asks for the PEP 691 JSON document instead of HTML.
	simpleIndexAccept = "application/vnd.pypi.simple.v1+json"
	// maxSimpleIndexBytes caps the index download (defensive: a misconfigured
	// URL could point at an arbitrarily large resource).
	maxSimpleIndexBytes = 64 << 20
	// maxSimpleIndexProjects caps the parsed project list.
	maxSimpleIndexProjects = 1 << 21
	// maxPyPIPayloadBytes caps one /pypi/{name}/json response.
	maxPyPIPayloadBytes = 8 << 20
	// Search window: the console shows at most 20 hits.
	defaultSearchLimit = 20
	maxSearchLimit     = 20
	// maxSearchQueryRunes bounds the search keyword.
	maxSearchQueryRunes = 64
	// maxPackageVersions caps the version list returned to the console.
	maxPackageVersions = 100
	// packageVersionsTTL is the in-process version cache lifetime.
	packageVersionsTTL = 5 * time.Minute
	// maxVersionCacheEntries bounds the version cache (old map dropped).
	maxVersionCacheEntries = 256
)

// packageNamePattern is the PEP 503-ish distribution-name shape accepted by the
// version lookup (and re-checked for every search hit).
var packageNamePattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`)

// ValidPackageName reports whether name is a PEP 503-ish distribution name
// (1..128 chars, starts alphanumeric, then letters/digits/./_/-).
func ValidPackageName(name string) bool {
	return packageNamePattern.MatchString(strings.TrimSpace(name))
}

// PackageSearchHit is one search result (name only: no per-result network call).
type PackageSearchHit struct {
	Name string `json:"name"`
}

// PackageVersionInfo is the version listing of one distribution.
type PackageVersionInfo struct {
	Name          string   `json:"name"`
	LatestVersion string   `json:"latest_version"`
	Summary       string   `json:"summary"`
	Versions      []string `json:"versions"`
}

// packageSearchState is the lazy search state of PackageService (mutex-guarded;
// the network calls happen outside the lock).
type packageSearchState struct {
	mu            sync.Mutex
	names         []string
	loadedAt      time.Time
	loading       bool
	loadDone      chan struct{}
	versionsCache map[string]packageVersionsCacheEntry
	httpClient    *http.Client
	httpClientErr error
}

// packageVersionsCacheEntry is one cached version listing.
type packageVersionsCacheEntry struct {
	info PackageVersionInfo
	at   time.Time
}

// SearchPackages filters the cached PyPI project names: prefix matches first,
// then substring matches, case-insensitively, names containing "--" excluded
// (PEP 503 normalization artifacts). The first call loads the index
// synchronously (bounded by packages.searchTimeoutSeconds).
func (s *PackageService) SearchPackages(ctx context.Context, query string, limit int) ([]PackageSearchHit, error) {
	if s == nil || s.cfg == nil {
		return nil, packageSearchError(ErrPackageIndexUnavailable, "包索引不可用，请检查沙箱出口网络/代理")
	}
	query = strings.TrimSpace(query)
	if query == "" {
		return nil, errValidation("搜索关键词不能为空")
	}
	if len([]rune(query)) > maxSearchQueryRunes {
		return nil, errValidation("搜索关键词不能超过 %d 字符", maxSearchQueryRunes)
	}
	if limit <= 0 {
		limit = defaultSearchLimit
	}
	if limit > maxSearchLimit {
		limit = maxSearchLimit
	}
	names, err := s.ensureIndex(ctx)
	if err != nil {
		return nil, err
	}

	needle := strings.ToLower(query)
	prefix := make([]string, 0, limit)
	substring := make([]string, 0, limit)
	seen := make(map[string]struct{}, limit*2)
	for _, name := range names {
		if strings.Contains(name, "--") {
			continue
		}
		lowered := strings.ToLower(name)
		key := canonicalDistribution(name)
		if _, ok := seen[key]; ok {
			continue
		}
		if strings.HasPrefix(lowered, needle) {
			seen[key] = struct{}{}
			prefix = append(prefix, name)
			continue
		}
		if strings.Contains(lowered, needle) {
			seen[key] = struct{}{}
			substring = append(substring, name)
		}
	}
	sortPackageNames(prefix)
	sortPackageNames(substring)
	hits := make([]PackageSearchHit, 0, limit)
	for _, group := range [][]string{prefix, substring} {
		for _, name := range group {
			if len(hits) >= limit {
				break
			}
			hits = append(hits, PackageSearchHit{Name: name})
		}
	}
	return hits, nil
}

// PackageVersions returns the release list of one distribution from the PyPI
// JSON API (info.name/version/summary + non-empty release keys), sorted newest
// first. Successful lookups are cached for five minutes.
func (s *PackageService) PackageVersions(ctx context.Context, name string) (*PackageVersionInfo, error) {
	if s == nil || s.cfg == nil {
		return nil, packageSearchError(ErrPackageIndexUnavailable, "PyPI 版本接口不可用，请检查沙箱出口网络/代理")
	}
	name = strings.TrimSpace(name)
	if !packageNamePattern.MatchString(name) {
		return nil, errValidation("包名无效（只接受 1..128 位字母/数字/./_/-，且以字母或数字开头）")
	}
	key := strings.ToLower(name)
	s.search.mu.Lock()
	if entry, ok := s.search.versionsCache[key]; ok {
		if s.now().Sub(entry.at) < packageVersionsTTL {
			info := entry.info
			s.search.mu.Unlock()
			return &info, nil
		}
	}
	s.search.mu.Unlock()

	info, err := s.fetchVersions(ctx, name)
	if err != nil {
		return nil, err
	}
	s.search.mu.Lock()
	if s.search.versionsCache == nil || len(s.search.versionsCache) >= maxVersionCacheEntries {
		s.search.versionsCache = make(map[string]packageVersionsCacheEntry, maxVersionCacheEntries)
	}
	s.search.versionsCache[key] = packageVersionsCacheEntry{info: *info, at: s.now()}
	s.search.mu.Unlock()
	return info, nil
}

// ── index loading ────────────────────────────────────────────────────

// ensureIndex returns the project-name index, loading it on demand. Concurrent
// callers wait for the in-flight load (or fail fast when their ctx expires) so
// one search never triggers a second full download.
func (s *PackageService) ensureIndex(ctx context.Context) ([]string, error) {
	for {
		s.search.mu.Lock()
		if len(s.search.names) > 0 && s.now().Sub(s.search.loadedAt) < s.cfg.PackageSearchIndexTTL() {
			names := s.search.names
			s.search.mu.Unlock()
			return names, nil
		}
		if !s.search.loading {
			s.search.loading = true
			done := make(chan struct{})
			s.search.loadDone = done
			s.search.mu.Unlock()

			names, err := s.loadIndex(ctx)

			s.search.mu.Lock()
			if err == nil && len(names) > 0 {
				s.search.names = names
				s.search.loadedAt = s.now()
			}
			s.search.loading = false
			s.search.loadDone = nil
			close(done)
			s.search.mu.Unlock()
			if err != nil {
				return nil, err
			}
			continue
		}
		done := s.search.loadDone
		s.search.mu.Unlock()
		select {
		case <-done:
			continue
		case <-ctx.Done():
			return nil, packageSearchError(ErrPackageIndexUnavailable, "包索引正在加载，请稍后重试")
		}
	}
}

// loadIndex prefers the persisted cache (fresh mtime) and falls back to a
// network download followed by a best-effort cache refresh.
func (s *PackageService) loadIndex(ctx context.Context) ([]string, error) {
	if names, ok := s.readIndexCache(); ok {
		return names, nil
	}
	names, err := s.fetchIndex(ctx)
	if err != nil {
		return nil, err
	}
	if err := s.persistIndexCache(names); err != nil {
		// A cache write failure must not fail the search: the in-memory copy is
		// still good for this process.
		slog.Warn("[PACKAGES] persist search index cache failed", "path", s.cfg.Packages.SearchCachePath, "err", err)
	}
	return names, nil
}

// readIndexCache returns the persisted names when the file is younger than the
// configured TTL.
func (s *PackageService) readIndexCache() ([]string, bool) {
	path := strings.TrimSpace(s.cfg.Packages.SearchCachePath)
	if path == "" {
		return nil, false
	}
	info, err := os.Stat(path)
	if err != nil {
		return nil, false
	}
	age := s.now().Sub(info.ModTime())
	if age > s.cfg.PackageSearchIndexTTL() {
		return nil, false
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, false
	}
	lines := strings.Split(string(raw), "\n")
	names := make([]string, 0, len(lines))
	for _, line := range lines {
		line = strings.TrimSpace(line)
		if line == "" || !packageNamePattern.MatchString(line) {
			continue
		}
		names = append(names, line)
	}
	if len(names) == 0 {
		return nil, false
	}
	return names, true
}

// persistIndexCache atomically writes one name per line (temp file + rename).
func (s *PackageService) persistIndexCache(names []string) error {
	path := strings.TrimSpace(s.cfg.Packages.SearchCachePath)
	if path == "" || len(names) == 0 {
		return nil
	}
	dir := filepath.Dir(path)
	if dir != "" && dir != "." {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			return err
		}
	}
	tmp, err := os.CreateTemp(dir, "mindbase-pypi-index-*.tmp")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	defer os.Remove(tmpName)
	if _, err := tmp.WriteString(strings.Join(names, "\n") + "\n"); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	_ = os.Chmod(tmpName, 0o644)
	return os.Rename(tmpName, path)
}

// fetchIndex downloads and parses the PEP 691 JSON simple index.
func (s *PackageService) fetchIndex(ctx context.Context) ([]string, error) {
	endpoint := strings.TrimSpace(s.cfg.Packages.SearchIndexURL)
	if endpoint == "" {
		endpoint = defaultSearchIndexURL
	}
	client, err := s.searchHTTPClient()
	if err != nil {
		return nil, err
	}
	reqCtx, cancel := context.WithTimeout(ctx, s.cfg.PackageSearchTimeout())
	defer cancel()
	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, packageSearchError(ErrPackageIndexUnavailable, "包索引地址无效，请检查 packages.searchIndexUrl")
	}
	req.Header.Set("Accept", simpleIndexAccept)
	resp, err := client.Do(req)
	if err != nil {
		return nil, packageSearchError(ErrPackageIndexUnavailable, "包索引不可用，请检查沙箱出口网络/代理（%v）", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, packageSearchError(ErrPackageIndexUnavailable, "包索引不可用，请检查沙箱出口网络/代理（HTTP %d）", resp.StatusCode)
	}
	names, err := decodeSimpleIndex(resp.Body)
	if err != nil {
		return nil, packageSearchError(ErrPackageIndexUnavailable, "包索引响应无法解析：%v", err)
	}
	if len(names) == 0 {
		return nil, packageSearchError(ErrPackageIndexUnavailable, "包索引为空，请检查 packages.searchIndexUrl 是否指向 PEP 691 JSON 索引")
	}
	return names, nil
}

// decodeSimpleIndex streams {"projects":[{"name":...}]} and keeps only names.
// Streaming keeps peak memory near the result slice (the real index has ~600k
// entries) instead of also materializing the whole JSON document.
func decodeSimpleIndex(body io.Reader) ([]string, error) {
	decoder := json.NewDecoder(io.LimitReader(body, maxSimpleIndexBytes))
	token, err := decoder.Token()
	if err != nil {
		return nil, err
	}
	if delim, ok := token.(json.Delim); !ok || delim != '{' {
		return nil, errors.New("期望 JSON 对象（PEP 691 simple index）")
	}
	names := make([]string, 0, 4096)
	for decoder.More() {
		keyToken, err := decoder.Token()
		if err != nil {
			return nil, err
		}
		key, _ := keyToken.(string)
		if key != "projects" {
			var skip json.RawMessage
			if err := decoder.Decode(&skip); err != nil {
				return nil, err
			}
			continue
		}
		arrayToken, err := decoder.Token()
		if err != nil {
			return nil, err
		}
		if delim, ok := arrayToken.(json.Delim); !ok || delim != '[' {
			return nil, errors.New("projects 不是数组")
		}
		for decoder.More() {
			var project struct {
				Name string `json:"name"`
			}
			if err := decoder.Decode(&project); err != nil {
				return nil, err
			}
			name := strings.TrimSpace(project.Name)
			if name == "" || !packageNamePattern.MatchString(name) {
				continue
			}
			names = append(names, name)
			if len(names) >= maxSimpleIndexProjects {
				return names, nil
			}
		}
		if _, err := decoder.Token(); err != nil { // closing "]"
			return nil, err
		}
	}
	return names, nil
}

// ── version lookup ───────────────────────────────────────────────────

// pypiProjectJSON is the subset of /pypi/{name}/json the console needs.
type pypiProjectJSON struct {
	Info struct {
		Name    string `json:"name"`
		Version string `json:"version"`
		Summary string `json:"summary"`
	} `json:"info"`
	Releases map[string][]json.RawMessage `json:"releases"`
}

// fetchVersions calls the PyPI JSON API and normalizes the release list.
func (s *PackageService) fetchVersions(ctx context.Context, name string) (*PackageVersionInfo, error) {
	client, err := s.searchHTTPClient()
	if err != nil {
		return nil, err
	}
	target := strings.TrimRight(s.cfg.PackageVersionsBaseURL(), "/") + "/" + url.PathEscape(name) + "/json"
	reqCtx, cancel := context.WithTimeout(ctx, s.cfg.PackageSearchTimeout())
	defer cancel()
	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, target, nil)
	if err != nil {
		return nil, packageSearchError(ErrPackageIndexUnavailable, "PyPI 版本接口地址无效")
	}
	req.Header.Set("Accept", "application/json")
	resp, err := client.Do(req)
	if err != nil {
		return nil, packageSearchError(ErrPackageIndexUnavailable, "PyPI 版本接口不可用，请检查沙箱出口网络/代理（%v）", err)
	}
	defer resp.Body.Close()
	switch {
	case resp.StatusCode == http.StatusNotFound:
		return nil, packageSearchError(ErrPackageNotFound, "包 %s 不存在，请检查包名", name)
	case resp.StatusCode != http.StatusOK:
		return nil, packageSearchError(ErrPackageIndexUnavailable, "PyPI 版本接口不可用，请检查沙箱出口网络/代理（HTTP %d）", resp.StatusCode)
	}
	raw, err := io.ReadAll(io.LimitReader(resp.Body, maxPyPIPayloadBytes))
	if err != nil {
		return nil, packageSearchError(ErrPackageIndexUnavailable, "PyPI 版本接口响应读取失败：%v", err)
	}
	var payload pypiProjectJSON
	if err := json.Unmarshal(raw, &payload); err != nil {
		return nil, packageSearchError(ErrPackageIndexUnavailable, "PyPI 版本接口响应无法解析：%v", err)
	}
	versions := make([]string, 0, len(payload.Releases))
	for version, files := range payload.Releases {
		version = strings.TrimSpace(version)
		// A release with no files is a yanked/placeholder entry (and cannot be
		// installed), so it is hidden from the picker.
		if version == "" || len(files) == 0 {
			continue
		}
		versions = append(versions, version)
	}
	sort.SliceStable(versions, func(i, j int) bool {
		left := parsePackageVersionKey(versions[i])
		right := parsePackageVersionKey(versions[j])
		if cmp := comparePackageVersionKeys(left, right); cmp != 0 {
			return cmp > 0
		}
		return versions[i] > versions[j]
	})
	if len(versions) > maxPackageVersions {
		versions = versions[:maxPackageVersions]
	}
	resolvedName := strings.TrimSpace(payload.Info.Name)
	if resolvedName == "" {
		resolvedName = name
	}
	latest := strings.TrimSpace(payload.Info.Version)
	if latest == "" && len(versions) > 0 {
		latest = versions[0]
	}
	return &PackageVersionInfo{
		Name:          resolvedName,
		LatestVersion: latest,
		Summary:       strings.TrimSpace(payload.Info.Summary),
		Versions:      versions,
	}, nil
}

// searchHTTPClient lazily builds the outbound client with the configured
// timeout and optional proxy. The proxy is never taken from the environment:
// the sandbox service owns its egress policy explicitly.
func (s *PackageService) searchHTTPClient() (*http.Client, error) {
	s.search.mu.Lock()
	defer s.search.mu.Unlock()
	if s.search.httpClient != nil {
		return s.search.httpClient, nil
	}
	if s.search.httpClientErr != nil {
		return nil, s.search.httpClientErr
	}
	transport, ok := http.DefaultTransport.(*http.Transport)
	var cloned *http.Transport
	if ok {
		cloned = transport.Clone()
	} else {
		cloned = &http.Transport{}
	}
	cloned.Proxy = nil
	if raw := strings.TrimSpace(s.cfg.Packages.SearchProxy); raw != "" {
		parsed, err := url.Parse(raw)
		if err != nil || parsed.Scheme == "" || parsed.Host == "" {
			s.search.httpClientErr = packageSearchError(ErrPackageIndexUnavailable,
				"包索引代理配置无效（searchProxy），请检查 SANDBOX__PACKAGES__SEARCH_PROXY")
			return nil, s.search.httpClientErr
		}
		cloned.Proxy = http.ProxyURL(parsed)
	}
	s.search.httpClient = &http.Client{Timeout: s.cfg.PackageSearchTimeout(), Transport: cloned}
	return s.search.httpClient, nil
}

// ── version ordering ─────────────────────────────────────────────────

// packageVersionKey is the sortable form of a Python version string: numeric
// segments plus a prerelease/post rank so "non-prerelease before prerelease"
// holds for equal numeric cores (2.0.0 > 2.0.0rc1).
type packageVersionKey struct {
	nums    []int
	preRank int
	preNum  int
}

// Version ranks (larger = newer for equal numeric segments).
const (
	packageVersionRankDev   = 0
	packageVersionRankAlpha = 1
	packageVersionRankBeta  = 2
	packageVersionRankRC    = 3
	packageVersionRankFinal = 4
	packageVersionRankPost  = 5
)

// parsePackageVersionKey splits a version into its numeric segments and the
// first non-numeric tag (dev/alpha/beta/rc/post).
func parsePackageVersionKey(version string) packageVersionKey {
	key := packageVersionKey{preRank: packageVersionRankFinal}
	raw := strings.ToLower(strings.TrimSpace(version))
	raw = strings.TrimPrefix(raw, "v")
	if idx := strings.IndexByte(raw, '!'); idx > 0 {
		if epoch, err := strconv.Atoi(raw[:idx]); err == nil {
			key.nums = append(key.nums, epoch)
		}
		raw = raw[idx+1:]
	}
	fields := strings.FieldsFunc(raw, func(r rune) bool {
		return r == '.' || r == '-' || r == '_' || r == '+'
	})
	sawTag := false
	for _, field := range fields {
		if field == "" {
			continue
		}
		digits, rest := splitNumericPrefix(field)
		if digits != "" {
			if value, err := strconv.Atoi(digits); err == nil {
				key.nums = append(key.nums, value)
			}
		}
		if rest == "" || sawTag {
			continue
		}
		sawTag = true
		tag, number := splitTrailingDigits(rest)
		key.preRank = packageVersionRankOf(tag)
		key.preNum = number
	}
	return key
}

// splitNumericPrefix splits "0rc1" into ("0", "rc1").
func splitNumericPrefix(field string) (digits, rest string) {
	i := 0
	for i < len(field) && field[i] >= '0' && field[i] <= '9' {
		i++
	}
	return field[:i], field[i:]
}

// splitTrailingDigits splits "rc12" into ("rc", 12).
func splitTrailingDigits(tag string) (string, int) {
	i := len(tag)
	for i > 0 && tag[i-1] >= '0' && tag[i-1] <= '9' {
		i--
	}
	if i == len(tag) {
		return tag, 0
	}
	value, err := strconv.Atoi(tag[i:])
	if err != nil {
		return tag, 0
	}
	return tag[:i], value
}

// packageVersionRankOf maps a tag prefix onto its ordering rank.
func packageVersionRankOf(tag string) int {
	switch {
	case strings.HasPrefix(tag, "dev"):
		return packageVersionRankDev
	case strings.HasPrefix(tag, "a"):
		return packageVersionRankAlpha
	case strings.HasPrefix(tag, "b"):
		return packageVersionRankBeta
	case strings.HasPrefix(tag, "rc"):
		return packageVersionRankRC
	case strings.HasPrefix(tag, "post"), strings.HasPrefix(tag, "r"):
		return packageVersionRankPost
	default:
		// Unknown suffix: treat as a prerelease so a real final release wins.
		return packageVersionRankRC
	}
}

// comparePackageVersionKeys returns -1/0/1 for a<b, a==b, a>b.
func comparePackageVersionKeys(left, right packageVersionKey) int {
	count := len(left.nums)
	if len(right.nums) > count {
		count = len(right.nums)
	}
	for i := 0; i < count; i++ {
		leftValue, rightValue := 0, 0
		if i < len(left.nums) {
			leftValue = left.nums[i]
		}
		if i < len(right.nums) {
			rightValue = right.nums[i]
		}
		if leftValue != rightValue {
			if leftValue < rightValue {
				return -1
			}
			return 1
		}
	}
	if left.preRank != right.preRank {
		if left.preRank < right.preRank {
			return -1
		}
		return 1
	}
	if left.preNum != right.preNum {
		if left.preNum < right.preNum {
			return -1
		}
		return 1
	}
	return 0
}

// sortPackageNames sorts names case-insensitively (stable for equal names).
func sortPackageNames(names []string) {
	sort.SliceStable(names, func(i, j int) bool {
		left, right := strings.ToLower(names[i]), strings.ToLower(names[j])
		if left == right {
			return names[i] < names[j]
		}
		return left < right
	})
}
