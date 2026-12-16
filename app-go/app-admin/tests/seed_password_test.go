// Seed-password fail-closed guards: default.yaml ships no password, and
// Validate must refuse a missing / blank / whitespace-only / known-weak
// APPADMIN__SEED__PASSWORD while accepting an explicit strong value. This is
// the code-side half of the manifest hardening (K8s/Compose also require the
// secret and drop the historical "app-admin" default).
package tests

import (
	"os"
	"path/filepath"
	"testing"

	"app-admin/internal/config"
)

func TestValidateSeedPasswordFailClosed(t *testing.T) {
	const dsn = "mysql+aiomysql://u:p@mysql:3306/mind_base"
	cases := []struct {
		name  string
		seed  config.SeedConfig
		valid bool
	}{
		{name: "missing seed block", seed: config.SeedConfig{}, valid: false},
		{name: "blank username", seed: config.SeedConfig{Username: " ", Password: "S3cure-Random-Seed-9f2a"}, valid: false},
		{name: "empty password", seed: config.SeedConfig{Username: "admin", Password: ""}, valid: false},
		{name: "whitespace-only password", seed: config.SeedConfig{Username: "admin", Password: "  \t\n "}, valid: false},
		{name: "known weak default", seed: config.SeedConfig{Username: "admin", Password: "app-admin"}, valid: false},
		{name: "known weak default padded", seed: config.SeedConfig{Username: "admin", Password: "  app-admin  "}, valid: false},
		{name: "known weak default different case", seed: config.SeedConfig{Username: "admin", Password: "App-Admin"}, valid: false},
		{name: "explicit strong password", seed: config.SeedConfig{Username: "admin", Password: "S3cure-Random-Seed-9f2a"}, valid: true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			err := config.Validate(&config.Config{
				RDBMS: config.RDBMSConfig{URL: dsn},
				Seed:  tc.seed,
			})
			if tc.valid {
				if err != nil {
					t.Fatalf("explicit strong seed password rejected: %v", err)
				}
				return
			}
			if err == nil {
				t.Fatal("insecure seed configuration accepted; Validate must fail closed")
			}
		})
	}
}

// End-to-end through the embedded-default loader: the absent/empty/
// whitespace-only/weak env cases must all fail Validate, while an explicit
// strong APPADMIN__SEED__PASSWORD is accepted.
func TestLoadDefaultYAMLSeedPasswordFailClosed(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "default.yaml"))
	if err != nil {
		t.Fatalf("read default.yaml: %v", err)
	}
	cases := []struct {
		name   string
		setEnv func(t *testing.T)
		valid  bool
	}{
		{
			name: "no env",
			setEnv: func(t *testing.T) {
				t.Helper()
				t.Setenv("APPADMIN__SEED__PASSWORD", "")
				if err := os.Unsetenv("APPADMIN__SEED__PASSWORD"); err != nil {
					t.Fatalf("unset APPADMIN__SEED__PASSWORD: %v", err)
				}
			},
			valid: false,
		},
		{name: "empty env", setEnv: func(t *testing.T) { t.Setenv("APPADMIN__SEED__PASSWORD", "") }, valid: false},
		{name: "whitespace env", setEnv: func(t *testing.T) { t.Setenv("APPADMIN__SEED__PASSWORD", "   \t ") }, valid: false},
		{name: "weak env", setEnv: func(t *testing.T) { t.Setenv("APPADMIN__SEED__PASSWORD", "app-admin") }, valid: false},
		{name: "strong env", setEnv: func(t *testing.T) { t.Setenv("APPADMIN__SEED__PASSWORD", "S3cure-Random-Seed-9f2a") }, valid: true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			// Run from an empty temp dir so loadDotenv cannot pick up a local
			// project-root .env and mask the missing-env case.
			t.Chdir(t.TempDir())
			t.Setenv("APPADMIN__RDBMS__URL", "mysql+aiomysql://u:p@mysql:3306/mind_base")
			tc.setEnv(t)

			cfg, err := config.Load(raw, "")
			if err != nil {
				t.Fatalf("config.Load: %v", err)
			}
			err = config.Validate(cfg)
			if tc.valid {
				if err != nil {
					t.Fatalf("explicit strong seed password rejected: %v", err)
				}
				if cfg.Seed.Password != "S3cure-Random-Seed-9f2a" {
					t.Fatalf("seed password env override lost: %q", cfg.Seed.Password)
				}
				return
			}
			if err == nil {
				t.Fatalf("startup validation passed with seed password %q; must fail closed", cfg.Seed.Password)
			}
		})
	}
}
