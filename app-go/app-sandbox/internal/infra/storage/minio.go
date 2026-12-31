package storage

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"log/slog"
	"mime"
	"net/url"
	"path"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"app-sandbox/internal/config"
	"app-sandbox/internal/contracts/artifact"
	"app-sandbox/internal/runtime"
	"app-sandbox/internal/utils"

	"github.com/minio/minio-go/v7"
	"github.com/minio/minio-go/v7/pkg/credentials"
)

// MinioArtifactStore collects declared output files through execd's file API,
// uploads the bytes to MinIO and hands out presigned download URLs.
//
// Collection is best effort: a missing glob/directory or one unreadable file
// never fails the execution; the caller still gets the files that succeeded.
type MinioArtifactStore struct {
	rt       runtime.Runtime
	sdk      *minio.Client
	bucket   string
	endpoint string
	public   string
	region   string
	maxFile  int64
}

const (
	maxArtifactFiles = 64
	artifactFindTime = 30 * time.Second
)

// NewMinioArtifactStore wires the MinIO client and ensures the bucket exists.
func NewMinioArtifactStore(cfg *config.Config, rt runtime.Runtime) (*MinioArtifactStore, error) {
	raw := strings.TrimSpace(cfg.Minio.Endpoint)
	if raw == "" {
		return nil, fmt.Errorf("minio endpoint is empty")
	}
	host := raw
	secure := cfg.Minio.Secure
	if u, err := url.Parse(raw); err == nil && u.Host != "" {
		host = u.Host
		if u.Scheme == "https" {
			secure = true
		}
	}
	host = strings.TrimRight(host, "/")
	sdk, err := minio.New(host, &minio.Options{
		Creds:  credentials.NewStaticV4(cfg.Minio.AccessKey, cfg.Minio.SecretKey, ""),
		Secure: secure,
		Region: strings.TrimSpace(cfg.Minio.Region),
	})
	if err != nil {
		return nil, fmt.Errorf("minio client: %w", err)
	}
	store := &MinioArtifactStore{
		rt:       rt,
		sdk:      sdk,
		bucket:   strings.TrimSpace(cfg.Minio.Bucket),
		endpoint: strings.TrimRight(raw, "/"),
		public:   strings.TrimRight(strings.TrimSpace(cfg.Minio.PublicEndpoint), "/"),
		region:   strings.TrimSpace(cfg.Minio.Region),
		maxFile:  cfg.Artifacts.MaxFileBytes,
	}
	if store.maxFile <= 0 {
		store.maxFile = 20 << 20
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	exists, err := sdk.BucketExists(ctx, store.bucket)
	if err != nil {
		return nil, fmt.Errorf("minio bucket check: %w", err)
	}
	if !exists {
		if err := sdk.MakeBucket(ctx, store.bucket, minio.MakeBucketOptions{Region: store.region}); err != nil {
			return nil, fmt.Errorf("minio bucket create: %w", err)
		}
		slog.Info("[ARTIFACTS] minio bucket created", "bucket", store.bucket)
	}
	slog.Info("[ARTIFACTS] minio store ready", "endpoint", host, "bucket", store.bucket, "secure", secure)
	return store, nil
}

// Collect implements ArtifactStore. The object key is the contract layout
// sandbox/{uid}/{yyyy}/{mm}/{executionId}/{sha16}-{name}; keyPrefix carries
// sandbox/{uid}/{yyyy}/{mm}/{executionId}.
func (m *MinioArtifactStore) Snapshot(ctx context.Context, sandboxID string, globs []string) (map[string]string, error) {
	files, err := m.listFiles(ctx, sandboxID, normalizeGlobs(globs))
	if err != nil {
		return nil, err
	}
	before := make(map[string]string, len(files))
	for _, file := range files {
		before[file.Path] = file.Fingerprint
	}
	return before, nil
}

func (m *MinioArtifactStore) Collect(ctx context.Context, sandboxID string, globs []string, keyPrefix string, before map[string]string) ([]artifact.ArtifactCandidate, error) {
	if before == nil {
		return nil, fmt.Errorf("artifact baseline unavailable")
	}
	globs = normalizeGlobs(globs)
	if len(globs) == 0 {
		return nil, nil
	}
	files, err := m.listFiles(ctx, sandboxID, globs)
	if err != nil {
		return nil, err
	}
	out := make([]artifact.ArtifactCandidate, 0, len(files))
	for _, file := range files {
		if fingerprint, exists := before[file.Path]; exists && fingerprint == file.Fingerprint {
			continue
		}
		if len(out) >= maxArtifactFiles {
			break
		}
		if file.Size <= 0 || file.Size > m.maxFileBytes() {
			continue
		}
		data, derr := m.rt.DownloadFile(ctx, sandboxID, file.Path, m.maxFileBytes())
		if derr != nil {
			slog.Warn("[ARTIFACTS] download failed", "sandbox", sandboxID, "path", file.Path, "err", derr)
			continue
		}
		sum := sha256.Sum256(data)
		sha := hex.EncodeToString(sum[:])
		name := path.Base(file.Path)
		key := utils.ArtifactObjectKey(keyPrefix, sha, name)
		contentType := mime.TypeByExtension(path.Ext(name))
		if contentType == "" {
			contentType = "application/octet-stream"
		}
		if _, perr := m.sdk.PutObject(ctx, m.bucket, key, bytes.NewReader(data), int64(len(data)), minio.PutObjectOptions{ContentType: contentType}); perr != nil {
			slog.Warn("[ARTIFACTS] upload failed", "key", key, "err", perr)
			continue
		}
		out = append(out, artifact.ArtifactCandidate{
			Name:        name,
			SizeBytes:   int64(len(data)),
			SHA256:      sha,
			ContentType: contentType,
			ObjectKey:   key,
		})
	}
	return out, nil
}

// Presign implements ArtifactStore.
// Read implements ArtifactStore by fetching the object bytes from MinIO.
func (m *MinioArtifactStore) Read(ctx context.Context, objectKey string, maxBytes int64) ([]byte, error) {
	if maxBytes <= 0 {
		maxBytes = 32 << 20
	}
	object, err := m.sdk.GetObject(ctx, m.bucket, objectKey, minio.GetObjectOptions{})
	if err != nil {
		return nil, err
	}
	defer object.Close()
	data, err := io.ReadAll(io.LimitReader(object, maxBytes+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > maxBytes {
		return nil, fmt.Errorf("artifact exceeds %d bytes", maxBytes)
	}
	return data, nil
}

// Delete implements ArtifactStore (a missing object is not an error).
func (m *MinioArtifactStore) Delete(ctx context.Context, objectKey string) error {
	if strings.TrimSpace(objectKey) == "" {
		return nil
	}
	err := m.sdk.RemoveObject(ctx, m.bucket, objectKey, minio.RemoveObjectOptions{})
	if err != nil && minio.ToErrorResponse(err).Code == "NoSuchKey" {
		return nil
	}
	return err
}

// List implements ArtifactStore: every object under prefix (recursive).
func (m *MinioArtifactStore) List(ctx context.Context, prefix string) ([]artifact.StoredObject, error) {
	ch := m.sdk.ListObjects(ctx, m.bucket, minio.ListObjectsOptions{Prefix: prefix, Recursive: true})
	out := make([]artifact.StoredObject, 0, 32)
	for object := range ch {
		if object.Err != nil {
			return nil, object.Err
		}
		if object.Key == "" || strings.HasSuffix(object.Key, "/") {
			continue
		}
		out = append(out, artifact.StoredObject{Key: object.Key, SizeBytes: object.Size})
	}
	return out, nil
}

func (m *MinioArtifactStore) Presign(ctx context.Context, objectKey string, ttl time.Duration) (string, error) {
	u, err := m.sdk.Presign(ctx, "GET", m.bucket, objectKey, ttl, url.Values{})
	if err != nil {
		return "", err
	}
	internal := u.String()
	if !strings.HasPrefix(internal, m.endpoint) {
		return internal, nil
	}
	base := m.public
	if base == "" {
		base = "/minio-proxy"
	}
	return base + internal[len(m.endpoint):], nil
}

type artifactFile struct {
	Path        string
	Size        int64
	Fingerprint string
}

func (m *MinioArtifactStore) listFiles(ctx context.Context, sandboxID string, globs []string) ([]artifactFile, error) {
	roots := make([]string, 0, len(globs))
	seen := map[string]bool{}
	for _, glob := range globs {
		root := globRoot(glob)
		if root == "" || seen[root] {
			continue
		}
		seen[root] = true
		roots = append(roots, root)
	}
	if len(roots) == 0 {
		return nil, nil
	}
	var quoted []string
	for _, root := range roots {
		quoted = append(quoted, utils.ShellQuote(root))
	}
	command := "for root in " + strings.Join(quoted, " ") + "; do if [ -d \"$root\" ]; then find \"$root\" -type f -exec stat -c '%s|%y|%z|%n' {} + || exit $?; fi; done"
	result, err := m.rt.Exec(ctx, runtime.ExecRequest{
		SandboxID: sandboxID,
		Language:  "bash",
		Code:      command,
		Timeout:   artifactFindTime,
	})
	if err != nil {
		return nil, fmt.Errorf("artifact find: %w", err)
	}
	if result == nil || result.ExitCode != 0 {
		return nil, fmt.Errorf("artifact find failed")
	}
	files := make([]artifactFile, 0, 16)
	seenPaths := map[string]bool{}
	for _, line := range strings.Split(result.Stdout, "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		parts := strings.SplitN(line, "|", 4)
		if len(parts) != 4 {
			return nil, fmt.Errorf("invalid artifact listing")
		}
		filePath := strings.TrimSpace(parts[3])
		size, perr := strconv.ParseInt(strings.TrimSpace(parts[0]), 10, 64)
		if perr != nil || filePath == "" {
			return nil, fmt.Errorf("invalid artifact metadata")
		}
		if seenPaths[filePath] {
			continue
		}
		if !matchesAnyGlob(filePath, globs) {
			continue
		}
		seenPaths[filePath] = true
		files = append(files, artifactFile{Path: filePath, Size: size, Fingerprint: strings.Join(parts[:3], "|")})
	}
	sort.Slice(files, func(i, j int) bool { return files[i].Path < files[j].Path })
	return files, nil
}

func (m *MinioArtifactStore) maxFileBytes() int64 {
	return m.maxFile
}

func normalizeGlobs(globs []string) []string {
	out := make([]string, 0, len(globs))
	for _, glob := range globs {
		glob = strings.TrimSpace(glob)
		if glob != "" {
			out = append(out, glob)
		}
	}
	return out
}

// globRoot returns the longest literal directory prefix of a glob.
func globRoot(glob string) string {
	i := strings.IndexAny(glob, "*?[")
	if i < 0 {
		return path.Dir(glob)
	}
	prefix := glob[:i]
	if slash := strings.LastIndex(prefix, "/"); slash > 0 {
		prefix = prefix[:slash]
	}
	if prefix == "" {
		return "/workspace"
	}
	return strings.TrimRight(prefix, "/")
}

func matchesAnyGlob(filePath string, globs []string) bool {
	for _, glob := range globs {
		if matchGlob(glob, filePath) {
			return true
		}
	}
	return false
}

func matchGlob(pattern, name string) bool {
	regex := globToRegex(pattern)
	ok, err := regexp.MatchString(regex, name)
	return err == nil && ok
}

func globToRegex(pattern string) string {
	var b strings.Builder
	b.WriteString("^")
	for i := 0; i < len(pattern); i++ {
		ch := pattern[i]
		switch ch {
		case '*':
			if i+1 < len(pattern) && pattern[i+1] == '*' {
				i++
				if i+1 < len(pattern) && pattern[i+1] == '/' {
					i++
					b.WriteString("(?:.*/)?")
				} else {
					b.WriteString(".*")
				}
			} else {
				b.WriteString("[^/]*")
			}
		case '?':
			b.WriteString("[^/]")
		default:
			b.WriteString(regexp.QuoteMeta(string(ch)))
		}
	}
	b.WriteString("$")
	return b.String()
}
