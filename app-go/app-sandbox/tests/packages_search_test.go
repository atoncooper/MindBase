package tests

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"testing"

	"app-sandbox/internal/config"
)

// Admin package-search API tests (docs/smart-sandbox.md §4/§11): the PyPI
// project-name index is served by a local httptest "PEP 691 JSON" endpoint and
// the version API by a fake /pypi/{name}/json, so nothing here touches the
// network. Pins the index Accept header, prefix/substring ordering, the 1..20
// limit, "--" exclusion, the one-name-per-line cache / mtime TTL, version
// parsing/sorting, in-process caching and the Chinese error mapping.

const fakeSimpleIndexJSON = `{
  "meta": {"api-version": "1.0"},
  "projects": [
    {"name": "numpy"},
    {"name": "numexpr"},
    {"name": "numba"},
    {"name": "pandas"},
    {"name": "python-num2"},
    {"name": "num--wheel"},
    {"name": "NumPy"},
    {"name": "pyyaml"},
    {"name": "requests"}
  ]
}`

const fakeNumpyJSON = `{
  "info": {"name": "numpy", "version": "2.0.0", "summary": "Fundamental package for array computing"},
  "releases": {
    "2.0.0": [{"filename": "numpy-2.0.0.tar.gz"}],
    "2.0.0rc1": [{"filename": "numpy-2.0.0rc1.tar.gz"}],
    "1.10.0": [{"filename": "numpy-1.10.0.tar.gz"}],
    "1.9.9": [{"filename": "numpy-1.9.9.tar.gz"}],
    "1.0.0": [{"filename": "numpy-1.0.0.tar.gz"}],
    "0.0.0": [],
    "v1.99": []
  }
}`

// fakePyPI is a local stand-in for pypi.org: /simple/ (PEP 691 JSON) plus
// /pypi/{name}/json. Counters make cache/tTL assertions possible.
type fakePyPI struct {
	mu              sync.Mutex
	indexBody       string
	indexStatus     int
	versions        map[string]string
	versionStatus   map[string]int
	indexRequests   int
	versionRequests map[string]int
	indexAccept     []string
	server          *httptest.Server
}

func newFakePyPI(t *testing.T) *fakePyPI {
	t.Helper()
	fake := &fakePyPI{
		indexBody:       fakeSimpleIndexJSON,
		indexStatus:     http.StatusOK,
		versions:        map[string]string{},
		versionStatus:   map[string]int{},
		versionRequests: map[string]int{},
	}
	fake.server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/simple/" {
			fake.mu.Lock()
			fake.indexRequests++
			fake.indexAccept = append(fake.indexAccept, r.Header.Get("Accept"))
			status, body := fake.indexStatus, fake.indexBody
			fake.mu.Unlock()
			w.Header().Set("Content-Type", "application/vnd.pypi.simple.v1+json")
			w.WriteHeader(status)
			_, _ = w.Write([]byte(body))
			return
		}
		if strings.HasPrefix(r.URL.Path, "/pypi/") && strings.HasSuffix(r.URL.Path, "/json") {
			name := strings.TrimSuffix(strings.TrimPrefix(r.URL.Path, "/pypi/"), "/json")
			fake.mu.Lock()
			fake.versionRequests[name]++
			body, ok := fake.versions[name]
			status := fake.versionStatus[name]
			fake.mu.Unlock()
			if !ok {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusNotFound)
				_, _ = w.Write([]byte(`{"detail":"not found"}`))
				return
			}
			if status == 0 {
				status = http.StatusOK
			}
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(status)
			_, _ = w.Write([]byte(body))
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	t.Cleanup(fake.server.Close)
	return fake
}

func (f *fakePyPI) indexRequestCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.indexRequests
}

func (f *fakePyPI) versionRequestCount(name string) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.versionRequests[name]
}

// searchHarness wires the admin console with the search config pointed at the
// fake PyPI and a per-test cache file.
func searchHarness(t *testing.T, fake *fakePyPI, cachePath string, tweak func(*config.Config)) *harness {
	t.Helper()
	return newAdminHarness(t, packageFakeOptions("1024", 0), func(cfg *config.Config) {
		cfg.Packages.SearchIndexURL = fake.server.URL + "/simple/"
		cfg.Packages.SearchCachePath = cachePath
		cfg.Packages.SearchIndexTTLSeconds = 3600
		cfg.Packages.SearchTimeoutSeconds = 5
		cfg.Packages.SearchProxy = ""
		if tweak != nil {
			tweak(cfg)
		}
	})
}

func searchNames(t *testing.T, body map[string]any) []string {
	t.Helper()
	items, _ := body["items"].([]any)
	names := make([]string, 0, len(items))
	for _, raw := range items {
		item, _ := raw.(map[string]any)
		name, _ := item["name"].(string)
		names = append(names, name)
	}
	return names
}

func TestAdminPackageSearchFilteringAndOrder(t *testing.T) {
	fake := newFakePyPI(t)
	cachePath := t.TempDir() + "/pypi-index.txt"
	h := searchHarness(t, fake, cachePath, nil)

	body := h.adminGet(t, "/internal/admin/packages/search?q=num")
	names := searchNames(t, body)
	// Prefix hits first (alphabetical), then substring hits; "--" names and the
	// case-insensitive duplicate are dropped.
	want := []string{"numba", "numexpr", "numpy", "python-num2"}
	if strings.Join(names, ",") != strings.Join(want, ",") {
		t.Fatalf("search num = %v, want %v", names, want)
	}
	if body["query"] != "num" || body["total"].(float64) != float64(len(want)) || body["index_ready"] != true {
		t.Fatalf("search envelope = %v", body)
	}
	if fake.indexRequestCount() != 1 {
		t.Fatalf("first search must load the index once, got %d", fake.indexRequestCount())
	}
	accepts := fake.indexAccept
	if len(accepts) == 0 || accepts[0] != "application/vnd.pypi.simple.v1+json" {
		t.Fatalf("index request must ask for the PEP 691 JSON document, got %v", accepts)
	}

	// Case-insensitive, prefix ordering, and the limit clamp.
	body = h.adminGet(t, "/internal/admin/packages/search?q=NUM&limit=2")
	if names := searchNames(t, body); strings.Join(names, ",") != "numba,numexpr" {
		t.Fatalf("limit/case search = %v", names)
	}
	body = h.adminGet(t, "/internal/admin/packages/search?q=py")
	// "py" is also a substring of numpy, so it follows the prefix group.
	if names := searchNames(t, body); strings.Join(names, ",") != "python-num2,pyyaml,numpy" {
		t.Fatalf("prefix search py = %v", names)
	}
	// A second search is served from the in-memory index: no extra download.
	if fake.indexRequestCount() != 1 {
		t.Fatalf("warm index must not be refetched, got %d requests", fake.indexRequestCount())
	}

	// The persisted cache is one name per line, "--" names included (the
	// filter happens at query time).
	raw, err := os.ReadFile(cachePath)
	if err != nil {
		t.Fatalf("read index cache: %v", err)
	}
	lines := strings.Split(strings.TrimSpace(string(raw)), "\n")
	if len(lines) != 9 || lines[0] != "numpy" || lines[5] != "num--wheel" {
		t.Fatalf("index cache shape = %q", string(raw))
	}
}

func TestAdminPackageSearchReusesFreshDiskCache(t *testing.T) {
	fake := newFakePyPI(t)
	cachePath := t.TempDir() + "/pypi-index.txt"
	first := searchHarness(t, fake, cachePath, nil)
	if names := searchNames(t, first.adminGet(t, "/internal/admin/packages/search?q=numpy")); len(names) != 1 {
		t.Fatalf("first search = %v", names)
	}
	if fake.indexRequestCount() != 1 {
		t.Fatalf("index requests = %d", fake.indexRequestCount())
	}

	// Kill the upstream, keep the cache file: a new process must answer from the
	// fresh on-disk cache instead of failing.
	deadURL := fake.server.URL
	fake.server.Close()
	second := newAdminHarness(t, packageFakeOptions("1024", 0), func(cfg *config.Config) {
		cfg.Packages.SearchIndexURL = deadURL + "/simple/"
		cfg.Packages.SearchCachePath = cachePath
		cfg.Packages.SearchIndexTTLSeconds = 3600
		cfg.Packages.SearchTimeoutSeconds = 5
	})
	if names := searchNames(t, second.adminGet(t, "/internal/admin/packages/search?q=num")); len(names) != 4 {
		t.Fatalf("cache-only search = %v, want 4 hits", names)
	}
}

func TestAdminPackageSearchValidation(t *testing.T) {
	fake := newFakePyPI(t)
	h := searchHarness(t, fake, t.TempDir()+"/idx.txt", nil)

	cases := []string{
		"/internal/admin/packages/search",
		"/internal/admin/packages/search?q=",
		"/internal/admin/packages/search?q=a",
		"/internal/admin/packages/search?q=" + strings.Repeat("a", 65),
		"/internal/admin/packages/search?q=num&limit=0",
		"/internal/admin/packages/search?q=num&limit=21",
		"/internal/admin/packages/search?q=num&limit=abc",
		"/internal/admin/packages/versions",
		"/internal/admin/packages/versions?name=",
		"/internal/admin/packages/versions?name=-numpy",
		"/internal/admin/packages/versions?name=bad/name",
		"/internal/admin/packages/versions?name=" + strings.Repeat("a", 129),
	}
	for _, path := range cases {
		rec := h.do(t, http.MethodGet, path, nil, adminHeaders())
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("%s = %d body=%s, want 400", path, rec.Code, rec.Body.String())
		}
		if !strings.Contains(rec.Body.String(), "\"detail\"") {
			t.Fatalf("%s must answer {detail}-shaped Chinese errors, got %s", path, rec.Body.String())
		}
	}
	if fake.indexRequestCount() != 0 || len(fake.versionRequests) != 0 {
		t.Fatalf("locally rejected requests must never hit the index/version API")
	}

	// Auth: the admin token gate applies like every other /internal/admin route.
	if rec := h.do(t, http.MethodGet, "/internal/admin/packages/search?q=num", nil, nil); rec.Code != http.StatusUnauthorized {
		t.Fatalf("search without the admin token = %d, want 401", rec.Code)
	}
}

func TestAdminPackageVersionsParsingAndSorting(t *testing.T) {
	fake := newFakePyPI(t)
	fake.versions["numpy"] = fakeNumpyJSON
	h := searchHarness(t, fake, t.TempDir()+"/idx.txt", nil)

	body := h.adminGet(t, "/internal/admin/packages/versions?name=numpy")
	if body["name"] != "numpy" || body["latest_version"] != "2.0.0" {
		t.Fatalf("version envelope = %v", body)
	}
	if !strings.Contains(body["summary"].(string), "array computing") {
		t.Fatalf("summary = %v", body["summary"])
	}
	items, _ := body["versions"].([]any)
	got := make([]string, 0, len(items))
	for _, item := range items {
		got = append(got, item.(string))
	}
	// Newest first; non-prerelease before prerelease on equal numeric cores;
	// releases without files are hidden.
	want := []string{"2.0.0", "2.0.0rc1", "1.10.0", "1.9.9", "1.0.0"}
	if strings.Join(got, ",") != strings.Join(want, ",") {
		t.Fatalf("versions = %v, want %v", got, want)
	}
	if fake.versionRequestCount("numpy") != 1 {
		t.Fatalf("version lookup requests = %d", fake.versionRequestCount("numpy"))
	}
	// Second call is served from the five-minute in-process cache.
	_ = h.adminGet(t, "/internal/admin/packages/versions?name=Numpy")
	if fake.versionRequestCount("numpy") != 1 {
		t.Fatalf("cached version lookup refetched: %d", fake.versionRequestCount("numpy"))
	}
}

func TestAdminPackageSearchUpstreamFailures(t *testing.T) {
	// Index 5xx -> 503 with an actionable Chinese detail.
	fake := newFakePyPI(t)
	fake.indexStatus = http.StatusBadGateway
	h := searchHarness(t, fake, t.TempDir()+"/idx.txt", nil)
	rec := h.do(t, http.MethodGet, "/internal/admin/packages/search?q=num", nil, adminHeaders())
	if rec.Code != http.StatusServiceUnavailable || !strings.Contains(rec.Body.String(), "包索引不可用") {
		t.Fatalf("index 502 = %d body=%s, want 503 包索引不可用", rec.Code, rec.Body.String())
	}

	// Malformed index JSON -> 503.
	bad := newFakePyPI(t)
	bad.indexBody = "<html>proxy error</html>"
	badHarness := searchHarness(t, bad, t.TempDir()+"/idx.txt", nil)
	rec = badHarness.do(t, http.MethodGet, "/internal/admin/packages/search?q=num", nil, adminHeaders())
	if rec.Code != http.StatusServiceUnavailable || !strings.Contains(rec.Body.String(), "包索引") {
		t.Fatalf("malformed index = %d body=%s", rec.Code, rec.Body.String())
	}

	// Invalid proxy config -> 503 before any network call.
	proxyHarness := searchHarness(t, newFakePyPI(t), t.TempDir()+"/idx.txt", func(cfg *config.Config) {
		cfg.Packages.SearchProxy = "://not-a-proxy"
	})
	rec = proxyHarness.do(t, http.MethodGet, "/internal/admin/packages/search?q=num", nil, adminHeaders())
	if rec.Code != http.StatusServiceUnavailable || !strings.Contains(rec.Body.String(), "代理") {
		t.Fatalf("bad proxy = %d body=%s", rec.Code, rec.Body.String())
	}

	// Version API 5xx -> 503; unknown package (404) -> 404 包不存在.
	versionFail := newFakePyPI(t)
	versionFail.versions["numpy"] = fakeNumpyJSON
	versionFail.versionStatus["numpy"] = http.StatusInternalServerError
	failHarness := searchHarness(t, versionFail, t.TempDir()+"/idx.txt", nil)
	rec = failHarness.do(t, http.MethodGet, "/internal/admin/packages/versions?name=numpy", nil, adminHeaders())
	if rec.Code != http.StatusServiceUnavailable || !strings.Contains(rec.Body.String(), "PyPI 版本接口不可用") {
		t.Fatalf("version 500 = %d body=%s", rec.Code, rec.Body.String())
	}
	rec = failHarness.do(t, http.MethodGet, "/internal/admin/packages/versions?name=ghost-pkg", nil, adminHeaders())
	if rec.Code != http.StatusNotFound || !strings.Contains(rec.Body.String(), "不存在") {
		t.Fatalf("version 404 = %d body=%s", rec.Code, rec.Body.String())
	}
}

// TestPackageVersionOrdering pins the semver-ish comparator directly through
// the fake JSON: numeric segments, rc/dev suffixes and post releases.
func TestPackageVersionOrdering(t *testing.T) {
	fake := newFakePyPI(t)
	fake.versions["demo"] = `{
	  "info": {"name": "demo", "version": "3.0.0", "summary": ""},
	  "releases": {
	    "3.0.0": [{}],
	    "3.0.0.post1": [{}],
	    "3.0.0rc2": [{}],
	    "3.0.0rc1": [{}],
	    "3.0.0b1": [{}],
	    "3.0.0a1": [{}],
	    "3.0.0.dev1": [{}],
	    "2.9.10": [{}],
	    "2.9.9": [{}]
	  }
	}`
	h := searchHarness(t, fake, t.TempDir()+"/idx.txt", nil)
	body := h.adminGet(t, "/internal/admin/packages/versions?name=demo")
	items, _ := body["versions"].([]any)
	got := make([]string, 0, len(items))
	for _, item := range items {
		got = append(got, fmt.Sprint(item))
	}
	want := "3.0.0.post1,3.0.0,3.0.0rc2,3.0.0rc1,3.0.0b1,3.0.0a1,3.0.0.dev1,2.9.10,2.9.9"
	if strings.Join(got, ",") != want {
		t.Fatalf("version order = %v\nwant %s", got, want)
	}
	if body["latest_version"] != "3.0.0" {
		t.Fatalf("latest_version must echo info.version, got %v", body["latest_version"])
	}
}
