package service

import (
	"context"
	"fmt"
	"sync"
	"time"
)

// ArtifactCandidate is one output file reported by the runtime. The control
// plane turns it into a metadata row; the bytes live in object storage.
type ArtifactCandidate struct {
	Name        string
	SizeBytes   int64
	SHA256      string
	ContentType string
	ObjectKey   string
}

// StoredObject is one object reported by List (orphan reconciliation).
type StoredObject struct {
	Key       string
	SizeBytes int64
}

// ArtifactStore collects declared output files from a sandbox and hands out
// short-lived download URLs. The fake below keeps the pipeline testable; the
// production implementation reads files through the execd API and uploads them
// to MinIO for presigned downloads.
type ArtifactStore interface {
	// Collect returns the files matching the declared globs (best effort).
	// keyPrefix is the object-key root of the execution:
	// sandbox/{uid}/{yyyy}/{mm}/{executionId}.
	Collect(ctx context.Context, sandboxID string, globs []string, keyPrefix string) ([]ArtifactCandidate, error)
	// Presign returns a short-lived download URL for a stored object key.
	Presign(ctx context.Context, objectKey string, ttl time.Duration) (string, error)
	// Read returns up to maxBytes of a stored object (artifact content tools).
	Read(ctx context.Context, objectKey string, maxBytes int64) ([]byte, error)
	// Delete removes one object (TTL/LRU/over-quota reclaim). Missing = nil.
	Delete(ctx context.Context, objectKey string) error
	// List returns the stored objects under prefix (orphan reconciliation).
	List(ctx context.Context, prefix string) ([]StoredObject, error)
}

// FakeArtifactStore returns canned candidates and fake:// presigned URLs. It
// also keeps a small object index so lifecycle tests can assert deletions.
type FakeArtifactStore struct {
	mu         sync.Mutex
	candidates []ArtifactCandidate
	objects    map[string]int64
	deleted    []string
}

// NewFakeArtifactStore builds a fake store returning the given candidates.
func NewFakeArtifactStore(candidates ...ArtifactCandidate) *FakeArtifactStore {
	return &FakeArtifactStore{candidates: candidates, objects: make(map[string]int64)}
}

// SetCandidates replaces the canned candidates (tests).
func (f *FakeArtifactStore) SetCandidates(candidates ...ArtifactCandidate) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.candidates = candidates
}

// SeedObject registers an existing object (lifecycle tests).
func (f *FakeArtifactStore) SeedObject(key string, size int64) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.objects[key] = size
}

// DeletedKeys returns the object keys Delete was called with.
func (f *FakeArtifactStore) DeletedKeys() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.deleted...)
}

// Collect implements ArtifactStore.
func (f *FakeArtifactStore) Collect(_ context.Context, _ string, _ []string, keyPrefix string) ([]ArtifactCandidate, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make([]ArtifactCandidate, 0, len(f.candidates))
	for _, cand := range f.candidates {
		if cand.ObjectKey == "" && keyPrefix != "" {
			cand.ObjectKey = keyPrefix + "/" + cand.SHA256[:min(len(cand.SHA256), 16)] + "-" + cand.Name
		}
		f.objects[cand.ObjectKey] = cand.SizeBytes
		out = append(out, cand)
	}
	return out, nil
}

// Presign implements ArtifactStore.
func (f *FakeArtifactStore) Presign(_ context.Context, objectKey string, _ time.Duration) (string, error) {
	return fmt.Sprintf("fake://sandbox-artifacts/%s", objectKey), nil
}

// Read implements ArtifactStore (fake store has no object bytes).
func (f *FakeArtifactStore) Read(_ context.Context, _ string, _ int64) ([]byte, error) {
	return nil, fmt.Errorf("fake artifact store: object bytes are unavailable")
}

// Delete implements ArtifactStore.
func (f *FakeArtifactStore) Delete(_ context.Context, objectKey string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	delete(f.objects, objectKey)
	f.deleted = append(f.deleted, objectKey)
	return nil
}

// List implements ArtifactStore.
func (f *FakeArtifactStore) List(_ context.Context, prefix string) ([]StoredObject, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make([]StoredObject, 0, len(f.objects))
	for key, size := range f.objects {
		if prefix != "" && len(key) >= len(prefix) && key[:len(prefix)] == prefix {
			out = append(out, StoredObject{Key: key, SizeBytes: size})
		}
	}
	return out, nil
}

func min(a, b int) int {
	if a < b {
		return a
	}
	return b
}
