package service

import "app-sandbox/internal/utils"

func shellQuotePath(value string) string { return utils.ShellQuote(value) }
func artifactObjectKey(prefix, sha, name string) string {
	return utils.ArtifactObjectKey(prefix, sha, name)
}
