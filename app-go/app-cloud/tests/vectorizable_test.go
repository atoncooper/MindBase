package tests

import (
	"testing"

	"app-cloud/internal/pipeline"
)

func TestVectorizableMime(t *testing.T) {
	cases := []struct {
		mime, name string
		want       bool
	}{
		{"application/pdf", "a.pdf", true},
		{"application/octet-stream", "a.pdf", true},
		{"application/vnd.openxmlformats-officedocument.wordprocessingml.document", "a.docx", true},
		{"text/markdown", "a.md", true},
		{"image/png", "a.png", true},
		{"application/zip", "a.zip", false},
		{"video/mp4", "a.mp4", false},
		{"application/octet-stream", "a.bin", false},
	}
	for _, tc := range cases {
		if got := pipeline.VectorizableMime(tc.mime, tc.name); got != tc.want {
			t.Fatalf("VectorizableMime(%q,%q)=%v want %v", tc.mime, tc.name, got, tc.want)
		}
	}
}
