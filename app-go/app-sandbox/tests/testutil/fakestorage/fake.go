package fakestorage

import (
	"app-sandbox/internal/contracts/artifact"
	"context"
	"fmt"
	"sync"
	"time"
)

// FakeArtifactStore returns canned candidates and fake:// presigned URLs. It
// also keeps a small object index so lifecycle tests can assert deletions.
type FakeArtifactStore struct {
	mu         sync.Mutex
	candidates []artifact.ArtifactCandidate
	objects    map[string]int64
	deleted    []string
}

// NewFakeArtifactStore builds a fake store returning the given candidates.
func NewFakeArtifactStore(candidates ...artifact.ArtifactCandidate) *FakeArtifactStore {
	return &FakeArtifactStore{candidates: candidates, objects: make(map[string]int64)}
}

// SetCandidates replaces the canned candidates (tests).
func (f *FakeArtifactStore) SetCandidates(candidates ...artifact.ArtifactCandidate) {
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
func (f *FakeArtifactStore) Snapshot(_ context.Context, _ string, _ []string) (map[string]string, error) {
	return map[string]string{}, nil
}

func (f *FakeArtifactStore) Collect(_ context.Context, _ string, _ []string, keyPrefix string, _ map[string]string) ([]artifact.ArtifactCandidate, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make([]artifact.ArtifactCandidate, 0, len(f.candidates))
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
func (f *FakeArtifactStore) List(_ context.Context, prefix string) ([]artifact.StoredObject, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make([]artifact.StoredObject, 0, len(f.objects))
	for key, size := range f.objects {
		if prefix != "" && len(key) >= len(prefix) && key[:len(prefix)] == prefix {
			out = append(out, artifact.StoredObject{Key: key, SizeBytes: size})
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
