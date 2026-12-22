package tests

// Real HLS enabled-path HTTP tests: the actual HLSService worker (ffmpeg +
// ffprobe) runs against the in-process fake S3 and miniredis, driven through
// GET /cloud/video/{uuid}/hls (lazy enqueue → ready descriptor + cookies) and
// POST /cloud/video/{uuid}/hls/retry. Tests skip when ffmpeg/ffprobe are not
// installed on PATH.

import (
	"bytes"
	"encoding/hex"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"app-cloud/internal/config"
	"app-cloud/internal/model"
)

func hlsBoolPtr(v bool) *bool { return &v }

// requireFFmpegTools skips the HLS packaging tests when the media toolchain
// is unavailable so the suite stays portable; the default dev image has both.
func requireFFmpegTools(t *testing.T) (string, string) {
	t.Helper()
	ffmpeg, err := exec.LookPath("ffmpeg")
	if err != nil {
		t.Skip("ffmpeg not on PATH; skipping real HLS packaging HTTP test")
	}
	probe, err := exec.LookPath("ffprobe")
	if err != nil {
		t.Skip("ffprobe not on PATH; skipping real HLS packaging HTTP test")
	}
	return ffmpeg, probe
}

// hlsTestConfig points the real HLS service at the discovered binaries with a
// fast single-rendition pipeline (1s segments, no ABR ladder, thumbnails on for
// cover.jpg / posterUrl), lazy enqueue on, eager off.
func hlsTestConfig(ffmpeg, probe string) func(*config.Config) {
	return func(cfg *config.Config) {
		cfg.HLS.Enabled = true
		cfg.HLS.FFmpeg = ffmpeg
		cfg.HLS.Probe = probe
		cfg.HLS.Workers = 1
		cfg.HLS.SegmentSeconds = 1
		cfg.HLS.TimeoutSeconds = 60
		cfg.HLS.Prefix = "hls"
		cfg.HLS.MaxAttempts = 2
		cfg.HLS.TokenTTLSeconds = 3600
		cfg.HLS.ABR = hlsBoolPtr(false)
		cfg.HLS.Thumbnails = hlsBoolPtr(true)
		cfg.HLS.LazyEnqueue = hlsBoolPtr(true)
		cfg.HLS.EagerEnqueue = hlsBoolPtr(false)
		cfg.HLS.AllowedSourceCIDRs = []string{"127.0.0.1/32"}
	}
}

// makeTinyMP4 generates a deterministic ~2s H.264/AAC test clip with ffmpeg.
func makeTinyMP4(t *testing.T, ffmpeg string) []byte {
	t.Helper()
	out := filepath.Join(t.TempDir(), "source.mp4")
	cmd := exec.Command(ffmpeg, "-y", "-hide_banner", "-loglevel", "error",
		"-f", "lavfi", "-i", "testsrc=size=160x120:rate=10:duration=2",
		"-f", "lavfi", "-i", "sine=frequency=440:duration=2:sample_rate=44100",
		"-c:v", "libx264", "-pix_fmt", "yuv420p", "-preset", "ultrafast", "-g", "10",
		"-c:a", "aac", "-b:a", "64k", "-shortest", "-movflags", "+faststart", out)
	if b, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("ffmpeg generate test clip: %v\n%s", err, string(b))
	}
	data, err := os.ReadFile(out)
	if err != nil || len(data) == 0 {
		t.Fatalf("read generated clip: %v (len %d)", err, len(data))
	}
	return data
}

// seedHLSVideo inserts a file row of the given bytes and stores its object.
func seedHLSVideo(env *cloudEnv, uid int64, uploadUUID, name, mime string, data []byte) *model.CloudFile {
	env.T.Helper()
	f := env.seedFile(&model.CloudFile{UID: uid, UploadUUID: uploadUUID, OriginalName: name, MimeType: mime, FileSize: int64(len(data))})
	env.S3.put(f.ObjectKey, data, mime, time.Now().UTC())
	return f
}

// waitHLS polls GET /hls until the status reaches want. Polling also exercises
// the idempotent repeated-view path.
func waitHLSStatus(t *testing.T, env *cloudEnv, uid int64, uploadUUID, want string, timeout time.Duration) reqResult {
	t.Helper()
	deadline := time.Now().Add(timeout)
	var last reqResult
	for {
		last = env.asUID(uid, http.MethodGet, "/cloud/video/"+uploadUUID+"/hls", nil)
		if last.Code != http.StatusOK {
			t.Fatalf("poll hls %s = %d %s", uploadUUID, last.Code, string(last.Body))
		}
		st, _ := last.JSON["status"].(string)
		if st == want {
			return last
		}
		if st == "failed" && want != "failed" {
			t.Fatalf("hls %s failed while waiting for %q: %s", uploadUUID, want, string(last.Body))
		}
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for hls %s status %q; last = %s", uploadUUID, want, string(last.Body))
		}
		time.Sleep(40 * time.Millisecond)
	}
}

// respCookies parses the Set-Cookie headers of a recorded response.
func respCookies(r reqResult) map[string]*http.Cookie {
	resp := http.Response{Header: r.Header}
	out := map[string]*http.Cookie{}
	for _, c := range resp.Cookies() {
		out[c.Name] = c
	}
	return out
}

func isHexLen(s string, n int) bool {
	if len(s) != n {
		return false
	}
	_, err := hex.DecodeString(s)
	return err == nil
}

func s3KeysWithPrefix(env *cloudEnv, prefix string) []string {
	var out []string
	for _, k := range env.S3.keys() {
		if strings.HasPrefix(k, prefix) {
			out = append(out, k)
		}
	}
	return out
}

func TestHLSEnabledWatchLifecycleHTTP(t *testing.T) {
	ffmpeg, probe := requireFFmpegTools(t)
	env := newCloudEnvInternal(t, hlsTestConfig(ffmpeg, probe), true)
	source := makeTinyMP4(t, ffmpeg)
	seedHLSVideo(env, testUID, "vid-hls", "watch.mp4", "video/mp4", source)

	// Bootstrap quota: the source file already occupies its own bytes.
	q := env.asUID(testUID, http.MethodGet, "/cloud/quota", nil)
	if q.Code != http.StatusOK || q.JSON["used"] != float64(len(source)) {
		t.Fatalf("initial quota = %d %v, want used %d", q.Code, q.JSON, len(source))
	}

	// ── 1. first view: lazy enqueue, non-ready descriptor, no cookies yet ──
	first := env.asUID(testUID, http.MethodGet, "/cloud/video/vid-hls/hls", nil)
	if first.Code != http.StatusOK {
		t.Fatalf("first /hls = %d %s", first.Code, string(first.Body))
	}
	if first.JSON["ready"] != false {
		t.Fatalf("first /hls already ready: %s", string(first.Body))
	}
	firstStatus, _ := first.JSON["status"].(string)
	if firstStatus != "queued" && firstStatus != "processing" {
		t.Fatalf("first /hls status = %q, want queued/processing from lazy enqueue (body=%s)", firstStatus, string(first.Body))
	}
	if got := first.Header.Values("Set-Cookie"); len(got) != 0 {
		t.Fatalf("non-ready /hls must not set cookies, got %v", got)
	}
	if strings.Contains(string(first.Body), "playlistUrl") {
		t.Fatalf("non-ready descriptor leaked playlistUrl: %s", string(first.Body))
	}

	// ── 2. worker packages with ffmpeg → ready descriptor + edge cookies ──
	ready := waitHLSStatus(t, env, testUID, "vid-hls", "ready", 90*time.Second)
	if ready.JSON["ready"] != true || ready.JSON["status"] != "ready" {
		t.Fatalf("ready descriptor = %s", string(ready.Body))
	}
	playlistURL, _ := ready.JSON["playlistUrl"].(string)
	if !strings.HasPrefix(playlistURL, "/hls/7/vid-hls/v") || !strings.HasSuffix(playlistURL, "/index.m3u8") {
		t.Fatalf("playlistUrl = %q, want versioned /hls/7/vid-hls/v.../index.m3u8", playlistURL)
	}
	rel := strings.TrimSuffix(strings.TrimPrefix(playlistURL, "/hls/"), "/index.m3u8")
	if strings.Count(rel, "/") != 2 {
		t.Fatalf("playlist path %q is not uid/uuid/version", rel)
	}
	version := rel[strings.LastIndex(rel, "/")+1:]
	if len(version) != 13 || version[0] != 'v' {
		t.Fatalf("output version = %q, want v + 12 hex", version)
	}
	if ready.JSON["posterUrl"] != "/hls/"+rel+"/cover.jpg" {
		t.Fatalf("posterUrl = %v, want /hls/%s/cover.jpg", ready.JSON["posterUrl"], rel)
	}
	if ready.JSON["expiresIn"] != float64(3600) {
		t.Fatalf("expiresIn = %v, want 3600", ready.JSON["expiresIn"])
	}

	// Edge cookies: HttpOnly, /hls scoped, 1h lifetime, token != session bind.
	cookies := respCookies(ready)
	tok, ctxCookie := cookies["hls_token"], cookies["hls_ctx"]
	if tok == nil || !isHexLen(tok.Value, 64) {
		t.Fatalf("hls_token cookie = %+v, want 64 hex chars", tok)
	}
	if ctxCookie == nil || !isHexLen(ctxCookie.Value, 64) {
		t.Fatalf("hls_ctx cookie = %+v, want 64 hex chars", ctxCookie)
	}
	if tok.Value == ctxCookie.Value {
		t.Fatal("hls_token must not equal the hls_ctx binding")
	}
	for _, c := range []*http.Cookie{tok, ctxCookie} {
		if c.Path != "/hls" || !c.HttpOnly || c.MaxAge != 3600 || c.SameSite != http.SameSiteLaxMode || c.Secure {
			t.Fatalf("cookie %s attributes = path=%q httponly=%v maxage=%d samesite=%v secure=%v", c.Name, c.Path, c.HttpOnly, c.MaxAge, c.SameSite, c.Secure)
		}
	}

	// Redis: capability token + status + token set are live with a TTL.
	var tokenKey, statusKey, tokenSetKey bool
	for _, k := range env.MR.Keys() {
		switch k {
		case "cloud:hls:token:" + tok.Value:
			tokenKey = true
		case "cloud:hls:status:vid-hls":
			statusKey = true
		case "cloud:hls:tokset:vid-hls":
			tokenSetKey = true
		}
	}
	if !tokenKey || !statusKey || !tokenSetKey {
		t.Fatalf("redis keys missing: token=%v status=%v tokset=%v", tokenKey, statusKey, tokenSetKey)
	}
	if ttl := env.MR.TTL("cloud:hls:token:" + tok.Value); ttl <= 0 || ttl > time.Hour {
		t.Fatalf("hls token TTL = %v, want (0, 1h]", ttl)
	}

	// ── 3. MinIO output: versioned playlist, segments, cover (real bytes) ──
	prefix := "hls/" + rel + "/"
	keysOf := s3KeysWithPrefix(env, prefix)
	haveKey := func(keys []string, k string) bool {
		for _, x := range keys {
			if x == k {
				return true
			}
		}
		return false
	}
	if !haveKey(keysOf, prefix+"index.m3u8") || !haveKey(keysOf, prefix+"cover.jpg") {
		t.Fatalf("version prefix %s objects = %v, want index.m3u8 + cover.jpg", prefix, keysOf)
	}
	playlist := env.S3.object(prefix + "index.m3u8")
	if playlist == nil {
		t.Fatal("playlist object missing")
	}
	if playlist.contentType != "application/vnd.apple.mpegurl" {
		t.Fatalf("playlist content-type = %q, want application/vnd.apple.mpegurl", playlist.contentType)
	}
	plText := string(playlist.data)
	for _, marker := range []string{"#EXTM3U", "#EXT-X-TARGETDURATION", "#EXT-X-ENDLIST"} {
		if !strings.Contains(plText, marker) {
			t.Fatalf("playlist missing %q:\n%s", marker, plText)
		}
	}
	var segments []string
	for _, line := range strings.Split(plText, "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		segments = append(segments, line)
	}
	if len(segments) == 0 {
		t.Fatalf("playlist references no segments:\n%s", plText)
	}
	for _, seg := range segments {
		obj := env.S3.object(prefix + seg)
		if obj == nil || len(obj.data) == 0 {
			t.Fatalf("playlist segment %q missing/empty in S3 (keys=%v)", seg, keysOf)
		}
		if obj.contentType != "video/mp2t" {
			t.Fatalf("segment %q content-type = %q, want video/mp2t", seg, obj.contentType)
		}
		if obj.data[0] != 0x47 {
			t.Fatalf("segment %q is not MPEG-TS (first byte 0x%02x)", seg, obj.data[0])
		}
	}
	cover := env.S3.object(prefix + "cover.jpg")
	if cover == nil || len(cover.data) < 100 || cover.contentType != "image/jpeg" || !bytes.HasPrefix(cover.data, []byte{0xFF, 0xD8}) {
		t.Fatalf("cover.jpg = %+v, want non-empty JPEG", cover)
	}

	// Derived usage = bytes of the packaged output; quota = source + derived.
	var derivedSum int64
	for _, k := range keysOf {
		if obj := env.S3.object(k); obj != nil {
			derivedSum += int64(len(obj.data))
		}
	}
	var derivedRow int64
	if err := env.DB.Raw("SELECT COALESCE(SUM(bytes), 0) FROM cloud_derived_usage WHERE upload_uuid = ?", "vid-hls").Scan(&derivedRow).Error; err != nil || derivedRow != derivedSum {
		t.Fatalf("cloud_derived_usage bytes = %d (err %v), want %d (packaged output bytes)", derivedRow, err, derivedSum)
	}
	q = env.asUID(testUID, http.MethodGet, "/cloud/quota", nil)
	if q.Code != http.StatusOK || q.JSON["used"] != float64(int64(len(source))+derivedSum) || q.JSON["pending"] != float64(0) {
		t.Fatalf("quota after HLS = %d %v, want used %d (source %d + derived %d)", q.Code, q.JSON, int64(len(source))+derivedSum, len(source), derivedSum)
	}

	// ── 4. repeat view with the ctx cookie: same bind, fresh token, no re-encode ──
	second := env.do(http.MethodGet, "/cloud/video/vid-hls/hls", nil, map[string]string{"X-Uid": "7", "Cookie": "hls_ctx=" + ctxCookie.Value})
	if second.Code != http.StatusOK || second.JSON["ready"] != true || second.JSON["playlistUrl"] != playlistURL {
		t.Fatalf("repeat view = %d %s, want same ready playlist %s", second.Code, string(second.Body), playlistURL)
	}
	cookies2 := respCookies(second)
	if cookies2["hls_ctx"] == nil || cookies2["hls_ctx"].Value != ctxCookie.Value {
		t.Fatalf("hls_ctx not reused: %+v, want %s", cookies2["hls_ctx"], ctxCookie.Value)
	}
	if cookies2["hls_token"] == nil || cookies2["hls_token"].Value == tok.Value || !isHexLen(cookies2["hls_token"].Value, 64) {
		t.Fatalf("hls_token not refreshed: %+v", cookies2["hls_token"])
	}
	if got := s3KeysWithPrefix(env, prefix); len(got) != len(keysOf) {
		t.Fatalf("repeat ready view changed output objects: before=%d after=%d", len(keysOf), len(got))
	}

	// ── 5. POST .../hls/retry on a ready video forces a fresh package ──
	retry := env.asUID(testUID, http.MethodPost, "/cloud/video/vid-hls/hls/retry", nil)
	if retry.Code != http.StatusOK || retry.JSON["ready"] != false || retry.JSON["status"] != "queued" {
		t.Fatalf("retry ready video = %d %s, want 200 queued", retry.Code, string(retry.Body))
	}
	if got := respCookies(retry); len(got) != 0 {
		t.Fatalf("non-ready retry must not mint cookies: %+v", got)
	}
	ready2 := waitHLSStatus(t, env, testUID, "vid-hls", "ready", 90*time.Second)
	pl2, _ := ready2.JSON["playlistUrl"].(string)
	if pl2 == "" || pl2 == playlistURL {
		t.Fatalf("retry did not publish a new version: old=%q new=%q (body=%s)", playlistURL, pl2, string(ready2.Body))
	}
	if !strings.HasPrefix(pl2, "/hls/7/vid-hls/v") || !strings.HasSuffix(pl2, "/index.m3u8") {
		t.Fatalf("re-packaged playlistUrl = %q", pl2)
	}
	rel2 := strings.TrimSuffix(strings.TrimPrefix(pl2, "/hls/"), "/index.m3u8")
	if rel2 == rel {
		t.Fatal("retry reused the immutable version prefix")
	}
	prefix2 := "hls/" + rel2 + "/"
	keys2 := s3KeysWithPrefix(env, prefix2)
	if !haveKey(keys2, prefix2+"index.m3u8") || !haveKey(keys2, prefix2+"cover.jpg") {
		t.Fatalf("re-packaged prefix %s objects = %v, want playlist + cover", prefix2, keys2)
	}
	pl2Obj := env.S3.object(prefix2 + "index.m3u8")
	if pl2Obj == nil || !strings.Contains(string(pl2Obj.data), "#EXT-X-ENDLIST") {
		t.Fatalf("re-packaged playlist missing ENDLIST: %+v", pl2Obj)
	}
	for _, line := range strings.Split(string(pl2Obj.data), "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		if env.S3.object(prefix2+line) == nil {
			t.Fatalf("re-packaged playlist segment %q missing from S3", line)
		}
	}
	if ready2.JSON["posterUrl"] != "/hls/"+rel2+"/cover.jpg" {
		t.Fatalf("re-packaged posterUrl = %v, want /hls/%s/cover.jpg", ready2.JSON["posterUrl"], rel2)
	}
	cookiesRe := respCookies(ready2)
	if cookiesRe["hls_token"] == nil || cookiesRe["hls_token"].Value == tok.Value || isHexLen(cookiesRe["hls_token"].Value, 64) == false {
		t.Fatalf("re-package did not mint a fresh token: %+v", cookiesRe["hls_token"])
	}
	// ── 5. deleting the video revokes every minted playback token ──
	del := env.asUID(testUID, http.MethodDelete, "/cloud/video/vid-hls", nil)
	if del.Code != http.StatusOK || del.JSON["deleted"] != true {
		t.Fatalf("delete watched video = %d %s", del.Code, string(del.Body))
	}
	for _, k := range env.MR.Keys() {
		if strings.HasPrefix(k, "cloud:hls:token:") {
			t.Fatalf("playback token key %q survived file delete", k)
		}
	}
	if env.MR.Exists("cloud:hls:tokset:vid-hls") {
		t.Fatal("token set survived file delete")
	}
	if env.S3.object(prefix+"index.m3u8") == nil {
		t.Fatal("soft delete must leave HLS objects for the trash window")
	}
	if r := env.asUID(testUID, http.MethodGet, "/cloud/video/vid-hls/hls", nil); r.Code != http.StatusOK || r.JSON["ready"] != false || r.JSON["status"] != "unsupported" {
		t.Fatalf("trashed video /hls = %d %s, want 200 unsupported (no descriptor leak)", r.Code, string(r.Body))
	}
	if r := env.asUID(testUID, http.MethodPost, "/cloud/video/vid-hls/hls/retry", nil); r.Code != http.StatusNotFound || r.detail() != "File not found" {
		t.Fatalf("trashed video retry = %d %q, want 404", r.Code, r.detail())
	}
}

func TestHLSFailureUnsupportedAndOwnershipHTTP(t *testing.T) {
	ffmpeg, probe := requireFFmpegTools(t)
	env := newCloudEnvInternal(t, hlsTestConfig(ffmpeg, probe), true)

	// ── corrupt video: lazy enqueue → terminal failed, retryable, zero output ──
	seedHLSVideo(env, testUID, "bad-hls", "broken.mp4", "video/mp4", []byte("this is definitely not a playable mp4 container"))
	first := env.asUID(testUID, http.MethodGet, "/cloud/video/bad-hls/hls", nil)
	if first.Code != http.StatusOK || first.JSON["ready"] != false {
		t.Fatalf("corrupt first view = %d %s", first.Code, string(first.Body))
	}
	if st, _ := first.JSON["status"].(string); st != "queued" && st != "processing" {
		t.Fatalf("corrupt first view status = %q, want queued/processing", st)
	}
	failed := waitHLSStatus(t, env, testUID, "bad-hls", "failed", 30*time.Second)
	if failed.JSON["ready"] != false || failed.JSON["retryable"] != true {
		t.Fatalf("failed descriptor = %s, want ready=false retryable=true", string(failed.Body))
	}
	if _, has := failed.JSON["playlistUrl"]; has {
		t.Fatalf("failed descriptor leaked playlistUrl: %s", string(failed.Body))
	}
	if got := s3KeysWithPrefix(env, "hls/7/bad-hls/"); len(got) != 0 {
		t.Fatalf("failed packaging left output objects: %v", got)
	}

	// A failed status within the cooldown is not auto-retried on every view.
	again := env.asUID(testUID, http.MethodGet, "/cloud/video/bad-hls/hls", nil)
	if again.Code != http.StatusOK || again.JSON["status"] != "failed" || again.JSON["retryable"] != true {
		t.Fatalf("cooldown re-view = %d %s, want still failed/retryable", again.Code, string(again.Body))
	}

	// Manual retry: accepted as queued, the worker re-runs, source still fails.
	retry := env.asUID(testUID, http.MethodPost, "/cloud/video/bad-hls/hls/retry", nil)
	if retry.Code != http.StatusOK || retry.JSON["ready"] != false {
		t.Fatalf("retry failed job = %d %s", retry.Code, string(retry.Body))
	}
	if retry.JSON["status"] != "queued" {
		t.Fatalf("retry accepted status = %v, want queued", retry.JSON["status"])
	}
	if got := respCookies(retry); len(got) != 0 {
		t.Fatalf("non-ready retry must not set cookies: %+v", got)
	}
	refailed := waitHLSStatus(t, env, testUID, "bad-hls", "failed", 30*time.Second)
	if refailed.JSON["ready"] != false || refailed.JSON["retryable"] != true {
		t.Fatalf("retry outcome = %s, want failed/retryable again", string(refailed.Body))
	}
	if got := s3KeysWithPrefix(env, "hls/7/bad-hls/"); len(got) != 0 {
		t.Fatalf("retry of corrupt source left output objects: %v", got)
	}

	// ── unsupported (non-video) + missing + cross-owner behavior ──
	seedHLSVideo(env, testUID, "txt-hls", "notes.txt", "text/plain", []byte("just text"))
	if r := env.asUID(testUID, http.MethodGet, "/cloud/video/txt-hls/hls", nil); r.Code != http.StatusOK || r.JSON["ready"] != false || r.JSON["status"] != "unsupported" {
		t.Fatalf("text /hls = %d %s, want 200 unsupported", r.Code, string(r.Body))
	}
	if r := env.asUID(testUID, http.MethodPost, "/cloud/video/txt-hls/hls/retry", nil); r.Code != http.StatusOK || r.JSON["ready"] != false || r.JSON["status"] != "unsupported" {
		t.Fatalf("text retry = %d %s, want 200 unsupported", r.Code, string(r.Body))
	}
	if got := s3KeysWithPrefix(env, "hls/7/txt-hls/"); len(got) != 0 {
		t.Fatalf("unsupported file produced HLS objects: %v", got)
	}

	// A foreign caller sees no descriptor/status for someone else video and
	// cannot trigger a retry (404 on the ownership-checked path).
	foreignGet := env.asUID(8, http.MethodGet, "/cloud/video/bad-hls/hls", nil)
	if foreignGet.Code != http.StatusOK || foreignGet.JSON["ready"] != false || foreignGet.JSON["status"] != "unsupported" {
		t.Fatalf("foreign /hls = %d %s, want 200 unsupported (no status leak)", foreignGet.Code, string(foreignGet.Body))
	}
	for _, p := range []struct {
		uid  int64
		uuid string
	}{
		{8, "bad-hls"},
		{testUID, "ghost-hls"},
		{8, "ghost-hls"},
	} {
		path := "/cloud/video/" + p.uuid + "/hls/retry"
		if r := env.asUID(p.uid, http.MethodPost, path, nil); r.Code != http.StatusNotFound || r.detail() != "File not found" {
			t.Fatalf("retry uid=%d uuid=%s = %d %q, want 404 File not found", p.uid, p.uuid, r.Code, r.detail())
		}
	}
	// Missing files also answer the truthful unsupported shape on GET.
	if r := env.asUID(testUID, http.MethodGet, "/cloud/video/ghost-hls/hls", nil); r.Code != http.StatusOK || r.JSON["ready"] != false || r.JSON["status"] != "unsupported" {
		t.Fatalf("missing /hls = %d %s, want 200 unsupported", r.Code, string(r.Body))
	}
	// Gateway identity is still mandatory on the enabled HLS routes.
	for _, m := range []string{http.MethodGet, http.MethodPost} {
		path := "/cloud/video/txt-hls/hls"
		if m == http.MethodPost {
			path += "/retry"
		}
		if code, _ := doJSON(t, env.Engine, m, path, "", nil); code != http.StatusUnauthorized {
			t.Fatalf("%s %s without X-Uid = %d, want 401", m, path, code)
		}
	}
	_ = fmt.Sprintf
}
