// Package utils contains shared path and object-key formatting.
package utils

import (
	"path"
	"strings"
)

func ShellQuote(value string) string {
	return "'" + strings.ReplaceAll(value, "'", "'\\''") + "'"
}

// artifactObjectKey builds the documented object key:
// {prefix}/{sha16}-{sanitized name}. A missing prefix falls back to the
// legacy sandbox-artifacts root so old call sites keep working.
func ArtifactObjectKey(prefix, sha, name string) string {
	if prefix == "" {
		prefix = "sandbox-artifacts"
	}
	short := sha
	if len(short) > 16 {
		short = short[:16]
	}
	return strings.TrimRight(prefix, "/") + "/" + short + "-" + sanitizeName(path.Base(name))
}

func sanitizeName(name string) string {
	var b strings.Builder
	for _, r := range name {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '.' || r == '_' || r == '-' {
			b.WriteRune(r)
		} else {
			b.WriteByte('_')
		}
	}
	if b.Len() == 0 {
		return "artifact"
	}
	return b.String()
}
