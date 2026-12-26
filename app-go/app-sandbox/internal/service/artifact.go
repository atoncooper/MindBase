package service

import "app-sandbox/internal/contracts/artifact"

// ArtifactCandidate is a runtime output to persist as metadata.
type ArtifactCandidate = artifact.ArtifactCandidate

// StoredObject describes an object found during reconciliation.
type StoredObject = artifact.StoredObject

// ArtifactStore is the sandbox artifact storage port.
type ArtifactStore = artifact.ArtifactStore
