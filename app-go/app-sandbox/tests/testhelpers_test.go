package tests

import (
	"app-sandbox/tests/testutil/fakeruntime"
)

// RuntimeDefaults is the canned success behaviour used by most tests.
func RuntimeDefaults() fakeruntime.FakeOptions {
	return fakeruntime.FakeOptions{Stdout: "hello from sandbox\n", ExitCode: 0}
}
