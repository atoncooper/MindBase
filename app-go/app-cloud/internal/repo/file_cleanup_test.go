package repo

import "testing"

func TestShouldCleanupVectors(t *testing.T) {
	str := func(s string) *string { return &s }
	num := func(n int) *int { return &n }
	cases := []struct {
		status *string
		chunks *int
		want   bool
	}{
		{nil, nil, false},
		{str("pending"), nil, false},
		{str("not_supported"), nil, false},
		{str("done"), nil, true},
		{str("processing"), nil, true},
		{str("failed"), nil, true},
		{str("pending"), num(3), true},
	}
	for _, c := range cases {
		if got := shouldCleanupVectors(c.status, c.chunks); got != c.want {
			t.Fatalf("shouldCleanupVectors(%v,%v)=%v want %v", c.status, c.chunks, got, c.want)
		}
	}
}
