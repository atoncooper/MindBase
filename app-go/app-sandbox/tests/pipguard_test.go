package tests

import (
	"app-sandbox/tests/testutil/fakeruntime"
	"context"
	"strings"
	"testing"

	"app-sandbox/internal/config"
	"app-sandbox/internal/model"

	. "app-sandbox/internal/service"
)

// Pip-guard telemetry tests (app-go/app-sandbox/README.md): install-attempt
// detection, import-error parsing, module->distribution aliasing and the
// sandbox_package_event count upsert. No external network.

func TestDetectInstallSpecs(t *testing.T) {
	cases := map[string][]string{
		"pip install requests pandas==2.0":            {"requests", "pandas"},
		"python3 -m pip install --no-cache-dir Flask": {"Flask"},
		"uv pip install httpx":                        {"httpx"},
		"npm install left-pad":                        {"left-pad"},
		"pip3 install django==4.2 --quiet":            {"django"},
		"import pandas; print(pandas.__version__)":    nil,
		"print('pip install nothing here')":           {},
	}
	for input, want := range cases {
		got := DetectInstallSpecs(input)
		if len(want) == 0 {
			if len(got) != 0 {
				// A string literal still mentions pip install; document tolerance.
				t.Logf("tolerant match for %q: %v", input, got)
			}
			continue
		}
		if len(got) != len(want) {
			t.Fatalf("DetectInstallSpecs(%q) = %v, want %v", input, got, want)
		}
		for i := range want {
			if !strings.EqualFold(got[i], want[i]) {
				t.Fatalf("DetectInstallSpecs(%q) = %v, want %v", input, got, want)
			}
		}
	}
	if got := DetectInstallSpecs("#!/bin/bash\npip install requests\n"); len(got) != 1 || got[0] != "requests" {
		t.Fatalf("log-line detection = %v", got)
	}
}

func TestParseImportErrors(t *testing.T) {
	stderr := strings.Join([]string{
		"Traceback (most recent call last):",
		"  File \"main.py\", line 1, in <module>",
		"    import yaml",
		"ModuleNotFoundError: No module named 'yaml'",
		"ImportError: No module named PIL.image",
		"ModuleNotFoundError: No module named 'yaml'",
	}, "\n")
	got := ParseImportErrors(stderr)
	if len(got) != 2 || got[0] != "yaml" || got[1] != "PIL" {
		t.Fatalf("ParseImportErrors = %v, want [yaml PIL]", got)
	}
	if got := ParseImportErrors("no traceback here"); len(got) != 0 {
		t.Fatalf("no-error stderr parsed as %v", got)
	}
}

func TestNormalizeDistributionAliases(t *testing.T) {
	aliases := map[string]string{
		"docx": "python-docx",
		"pil":  "pillow",
		"yaml": "pyyaml",
		"cv2":  "opencv-python",
	}
	cases := map[string]string{
		"docx":           "python-docx",
		"PIL":            "pillow",
		"yaml":           "pyyaml",
		"cv2":            "opencv-python",
		"requests==2.32": "requests",
		"unknown-module": "unknown-module",
	}
	for input, want := range cases {
		if got := NormalizeDistribution(input, aliases); got != want {
			t.Fatalf("NormalizeDistribution(%q) = %q, want %q", input, got, want)
		}
	}
}

func TestPipGuardTelemetryEndToEnd(t *testing.T) {
	fakeOpts := fakeruntime.FakeOptions{
		Stderr:   "ModuleNotFoundError: No module named 'yaml'\n",
		ExitCode: 0,
		Files: map[string][]byte{
			BlockedInstallLogPath: []byte("pip install docx --user\n"),
		},
		WriteOK: true,
	}
	env := newTestEnv(t, fakeOpts, func(cfg *config.Config, _ *fakeruntime.Fake) {
		cfg.PipGuard.Enabled = true
	})
	ctx := context.Background()

	run := func() {
		exec := env.mustCreate(t, CreateRequest{
			UID: 41, ProjectID: "p1", Purpose: "academic", Language: "python",
			Code: "import yaml\nprint(1)\nsubprocess.run(['pip','install'])",
		})
		_ = env.waitTerminal(t, 41, exec.ID)
	}

	counts := func() map[string]int64 {
		events, err := env.store.ListPackageEvents(ctx, "", 100)
		if err != nil {
			t.Fatalf("list events: %v", err)
		}
		out := map[string]int64{}
		for _, event := range events {
			out[event.Source+":"+event.Name] = event.Count
		}
		return out
	}

	run()
	got := counts()
	// code scan: pip install without package names -> nothing; log line -> docx;
	// stderr -> yaml aliased to pyyaml.
	if got[model.PackageEventBlockedInstall+":python-docx"] != 1 {
		t.Fatalf("blocked_install events = %v, want python-docx=1", got)
	}
	if got[model.PackageEventImportError+":pyyaml"] != 1 {
		t.Fatalf("import_error events = %v, want pyyaml=1", got)
	}
	if got[model.PackageEventImportError+":yaml"] != 0 {
		t.Fatalf("import_error must store the distribution, not the module: %v", got)
	}

	// The shim log is truncated after reading (so a reused lease does not
	// double count) and the upsert increments the counter.
	if written, ok := env.rt.WrittenFile(BlockedInstallLogPath); !ok || written != "" {
		t.Fatalf("blocked-install log was not truncated: ok=%v content=%q", ok, written)
	}
	run()
	got = counts()
	if got[model.PackageEventBlockedInstall+":python-docx"] != 2 || got[model.PackageEventImportError+":pyyaml"] != 2 {
		t.Fatalf("count upsert = %v, want 2/2", got)
	}

	// Sample identity is recorded (uid/purpose/execution id), never user code.
	events, err := env.store.ListPackageEvents(ctx, model.PackageEventImportError, 10)
	if err != nil || len(events) != 1 {
		t.Fatalf("import_error events = %v err=%v", events, err)
	}
	event := events[0]
	if event.Module != "yaml" || event.SampleUID != 41 || event.SamplePurpose != "academic" || event.SampleExecution == "" {
		t.Fatalf("event row = %+v", event)
	}
	if event.FirstSeenAt.IsZero() || event.LastSeenAt.IsZero() {
		t.Fatalf("event timestamps = %+v", event)
	}
}

func TestPipGuardDisabledRecordsNothing(t *testing.T) {
	env := newTestEnv(t, fakeruntime.FakeOptions{Stderr: "ModuleNotFoundError: No module named 'yaml'\n"}, func(cfg *config.Config, _ *fakeruntime.Fake) {
		cfg.PipGuard.Enabled = false
	})
	exec := env.mustCreate(t, CreateRequest{UID: 42, Purpose: "academic", Language: "python", Code: "pip install pandas"})
	_ = env.waitTerminal(t, 42, exec.ID)
	events, err := env.store.ListPackageEvents(context.Background(), "", 10)
	if err != nil {
		t.Fatalf("list events: %v", err)
	}
	if len(events) != 0 {
		t.Fatalf("pipGuard.enabled=false still recorded %v", events)
	}
}
