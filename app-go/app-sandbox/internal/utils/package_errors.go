package utils

// TruncatePackageError bounds a persisted job error to the column width.
func TruncatePackageError(s string) string {
	const max = 512
	if len(s) <= max {
		return s
	}
	return s[:max]
}
