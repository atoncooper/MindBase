package tests

import (
	"app-sandbox/internal/utils"
	"testing"
)

func TestArtifactObjectKeyContract(t *testing.T) {
	cases := []struct{ prefix, sha, name, want string }{
		{"sandbox/7/2026/12/e", "0123456789abcdef1234", "report 1.txt", "sandbox/7/2026/12/e/0123456789abcdef-report_1.txt"},
		{"", "abc", "../x.pdf", "sandbox-artifacts/abc-x.pdf"},
	}
	for _, tc := range cases {
		if got := utils.ArtifactObjectKey(tc.prefix, tc.sha, tc.name); got != tc.want {
			t.Errorf("key = %q, want %q", got, tc.want)
		}
	}
}

func TestShellQuotePath(t *testing.T) {
	if got, want := utils.ShellQuote("/workspace/a'b"), "'/workspace/a'\\''b'"; got != want {
		t.Fatalf("quote = %q, want %q", got, want)
	}
}
