// Package artifact defines the object-storage contract used by sandbox services.
package artifact

import (
	"context"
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
// short-lived download URLs. Implementations live in internal/infra/storage.
type ArtifactStore interface {
	// Snapshot records matching file metadata before an execution. Failure must
	// prevent collection so old output is never presented as newly generated.
	Snapshot(ctx context.Context, sandboxID string, globs []string) (map[string]string, error)
	// Collect returns the files matching the declared globs (best effort).
	// keyPrefix is the object-key root of the execution:
	// sandbox/{uid}/{yyyy}/{mm}/{executionId}.
	Collect(ctx context.Context, sandboxID string, globs []string, keyPrefix string, before map[string]string) ([]ArtifactCandidate, error)
	// Presign returns a short-lived download URL for a stored object key.
	Presign(ctx context.Context, objectKey string, ttl time.Duration) (string, error)
	// Read returns up to maxBytes of a stored object (artifact content tools).
	Read(ctx context.Context, objectKey string, maxBytes int64) ([]byte, error)
	// Delete removes one object (TTL/LRU/over-quota reclaim). Missing = nil.
	Delete(ctx context.Context, objectKey string) error
	// List returns the stored objects under prefix (orphan reconciliation).
	List(ctx context.Context, prefix string) ([]StoredObject, error)
}
