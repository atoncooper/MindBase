package service

import (
	"strings"
	"testing"

	"app-sandbox/internal/config"
)

func TestOutputScopeSeparatesSessionsAndKeepsStablePaths(t *testing.T) {
	s := &ExecutionService{cfg: &config.Config{}}
	a := CreateRequest{UID: 7, SessionID: "chat-a"}
	b := CreateRequest{UID: 7, SessionID: "chat-b"}
	rootA, globsA := s.outputScope(a)
	rootAgain, _ := s.outputScope(a)
	rootB, _ := s.outputScope(b)
	if rootA != rootAgain || rootA == rootB || globsA[0] != rootA+"/**" {
		t.Fatalf("unexpected output scopes: %q %q %q %v", rootA, rootAgain, rootB, globsA)
	}
	a.ArtifactGlobs = []string{"/output/*.pdf"}
	_, globs := s.outputScope(a)
	if globs[0] != rootA+"/*.pdf" || strings.Contains(rootA, "chat-a") {
		t.Fatalf("unexpected mapped glob: %v", globs)
	}
}
