// Guard test (migrated from the former inline internal/db package, now
// internal/infra/mysql): Migrate must
// ONLY create the five admin-owned tables (admin_user / admin_session /
// admin_audit / admin_invite / admin_showcase_item). The shared bilirag
// tables (cloud_*, users, rbac_*) belong to app-cloud / app-user — if this test
// ever fails, a shared-table DDL leaked into the admin plane and a live schema
// is at risk of drift (red line).
package tests

import (
	"strings"
	"testing"

	"app-admin/internal/infra/mysql"
	"app-admin/internal/model"

	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
)

func TestSchemaDDLOnlyContainsOwnTables(t *testing.T) {
	ddl := mysql.SchemaDDL()
	if len(ddl) != 5 {
		t.Fatalf("Migrate must create exactly the 5 admin tables, got %d statements", len(ddl))
	}
	allowed := map[string]bool{
		"admin_user":          false,
		"admin_session":       false,
		"admin_audit":         false,
		"admin_invite":        false,
		"admin_showcase_item": false,
	}
	for _, s := range ddl {
		low := strings.ToLower(s)
		if !strings.Contains(low, "if not exists") {
			t.Fatalf("DDL must be CREATE TABLE IF NOT EXISTS (idempotent), got: %s", s)
		}
		if !strings.Contains(low, "create table") {
			t.Fatalf("only CREATE TABLE DDL is allowed, got: %s", s)
		}
		matched := false
		for name := range allowed {
			if strings.Contains(low, "exists "+name+" (") || strings.Contains(low, "exists "+name+"(") {
				if allowed[name] {
					t.Fatalf("table %s appears twice in schemaDDL", name)
				}
				allowed[name] = true
				matched = true
			}
		}
		if !matched {
			t.Fatalf("unknown table DDL leaked into schemaDDL: %s", s)
		}
	}
	for name, seen := range allowed {
		if !seen {
			t.Fatalf("own table %s missing from schemaDDL", name)
		}
	}
	// admin_session must carry the device fingerprint column that binds a
	// session to the device that created it.
	sessionDDL := ""
	for _, s := range ddl {
		if strings.Contains(strings.ToLower(s), "exists admin_session") {
			sessionDDL = s
		}
	}
	if !strings.Contains(strings.ToLower(sessionDDL), "device_hash") {
		t.Fatalf("admin_session DDL must declare device_hash: %s", sessionDDL)
	}
	// admin_user must declare the enterprise lifecycle columns; admin_invite the
	// digest/expiry columns the activation flow depends on.
	userDDL, inviteDDL, showcaseDDL := "", "", ""
	for _, s := range ddl {
		low := strings.ToLower(s)
		switch {
		case strings.Contains(low, "exists admin_user "):
			userDDL = low
		case strings.Contains(low, "exists admin_invite "):
			inviteDDL = low
		case strings.Contains(low, "exists admin_showcase_item "):
			showcaseDDL = low
		}
	}
	for _, column := range []string{
		"display_name", "email", "phone", "department", "title", "status",
		"password_updated_at", "failed_logins", "locked_until", "created_by",
		"last_login_ip", "remark",
	} {
		if !strings.Contains(userDDL, column) {
			t.Fatalf("admin_user DDL must declare %s: %s", column, userDDL)
		}
	}
	for _, column := range []string{"token_hash", "char(64)", "expires_at", "used_at", "admin_user_id"} {
		if !strings.Contains(inviteDDL, column) {
			t.Fatalf("admin_invite DDL must declare %s: %s", column, inviteDDL)
		}
	}
	for _, column := range []string{"eyebrow", "bullets_json", "visual_key", "cta_label", "sort_order", "enabled"} {
		if !strings.Contains(showcaseDDL, column) {
			t.Fatalf("admin_showcase_item DDL must declare %s: %s", column, showcaseDDL)
		}
	}
	for _, forbidden := range []string{
		"cloud_shares", "cloud_files", "cloud_folders",
		"users", "rbac_role", "rbac_user_role", "user_profile",
		// app_pay tables belong to app-pay (Java Flyway): the console only maps
		// them for reads + the controlled grant write. A DDL leak here would
		// drift a money schema — pin it.
		"pay_order", "pay_membership", "pay_membership_event",
		"pay_callback_log", "pay_product", "pay_refund_approval",
	} {
		for _, s := range ddl {
			if strings.Contains(strings.ToLower(s), "exists "+forbidden) {
				t.Fatalf("Migrate must never create shared table %s", forbidden)
			}
		}
	}
}

// A deployment whose admin_session table predates device binding must be
// upgraded in place: ensureSessionColumns adds the column once and is idempotent.
func TestEnsureSessionColumnsAddsDeviceHash(t *testing.T) {
	prev := mysql.DB
	gdb, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{})
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	sqlDB, err := gdb.DB()
	if err != nil {
		t.Fatalf("sqlite handle: %v", err)
	}
	sqlDB.SetMaxOpenConns(1)
	mysql.DB = gdb
	t.Cleanup(func() { mysql.DB = prev })

	// Legacy table without the fingerprint column.
	if err := mysql.DB.Exec(`create table admin_session (
		session_token varchar(128) not null primary key,
		admin_user_id int          not null,
		expires_at    datetime     not null,
		ip            varchar(64)  null,
		user_agent    varchar(500) null,
		created_at    datetime     null
	)`).Error; err != nil {
		t.Fatalf("create legacy table: %v", err)
	}
	if exists, err := mysql.SessionColumnExists("device_hash"); err != nil || exists {
		t.Fatalf("column must be missing before migration: exists=%v err=%v", exists, err)
	}
	if err := mysql.EnsureSessionColumns(); err != nil {
		t.Fatalf("add device_hash: %v", err)
	}
	if exists, err := mysql.SessionColumnExists("device_hash"); err != nil || !exists {
		t.Fatalf("device_hash must exist after migration: exists=%v err=%v", exists, err)
	}
	// Existing rows get the empty default, so they can be recognized as
	// pre-binding sessions and rejected.
	if err := mysql.DB.Exec("insert into admin_session (session_token, admin_user_id, expires_at) values (?, ?, datetime('now'))",
		"legacy-token", 1).Error; err != nil {
		t.Fatalf("insert legacy row: %v", err)
	}
	var deviceHash string
	if err := mysql.DB.Raw("select device_hash from admin_session where session_token = ?", "legacy-token").
		Scan(&deviceHash).Error; err != nil {
		t.Fatalf("read device_hash: %v", err)
	}
	if deviceHash != "" {
		t.Fatalf("legacy rows must default to an empty device hash, got %q", deviceHash)
	}
	// Running it again must be a no-op (no duplicate-column error).
	if err := mysql.EnsureSessionColumns(); err != nil {
		t.Fatalf("ensureSessionColumns must be idempotent: %v", err)
	}
}

func TestToGormDSN(t *testing.T) {
	// The conversion appends an optional &tls= from the process env; pin it
	// empty so a developer shell with MYSQL_TLS_MODE set cannot fail the guard.
	t.Setenv("MYSQL_TLS_MODE", "")
	cases := []struct{ in, want string }{
		{
			"mysql+aiomysql://mind_base:pw@mysql:3306/mind_base",
			"mind_base:pw@tcp(mysql:3306)/mind_base?charset=utf8mb4&parseTime=True&loc=Local",
		},
		{
			"mysql+pymysql://u:p@127.0.0.1:3306/mind_base?extra=1",
			"u:p@tcp(127.0.0.1:3306)/mind_base?charset=utf8mb4&parseTime=True&loc=Local",
		},
		{
			"mysql://u@host/db",
			"u@tcp(host)/db?charset=utf8mb4&parseTime=True&loc=Local",
		},
	}
	for _, tc := range cases {
		if got := mysql.ToGormDSN(tc.in); got != tc.want {
			t.Fatalf("mysql.ToGormDSN(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}
}

// PayInit/PayAvailable are the payment module's availability switch: the
// console must degrade to 503 instead of crashing when app_pay is absent, so
// the nil/initialized states are pinned here.
func TestPayConnectionAvailability(t *testing.T) {
	prev := mysql.PayDB
	mysql.PayDB = nil
	defer func() { mysql.PayDB = prev }()

	if mysql.PayAvailable() {
		t.Fatal("PayAvailable must be false when the pay connection is not initialized")
	}
	if err := mysql.PayPing(); err == nil {
		t.Fatal("PayPing must fail when the pay connection is not initialized")
	}
	if err := mysql.PayClose(); err != nil {
		t.Fatalf("PayClose on an uninitialized connection must be a no-op: %v", err)
	}
}

// The landing showcase is seeded on migration: six default sections matching the
// current landing copy, and the seed is idempotent (never overwrites edits).
func TestSeedShowcaseDefaults(t *testing.T) {
	prev := mysql.DB
	gdb, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{})
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	sqlDB, err := gdb.DB()
	if err != nil {
		t.Fatalf("sqlite handle: %v", err)
	}
	sqlDB.SetMaxOpenConns(1)
	if err := gdb.AutoMigrate(&model.ShowcaseItem{}); err != nil {
		t.Fatalf("migrate showcase: %v", err)
	}
	mysql.DB = gdb
	t.Cleanup(func() { mysql.DB = prev })

	if err := mysql.SeedShowcaseDefaults(); err != nil {
		t.Fatalf("seed showcase defaults: %v", err)
	}
	// Second call must be a no-op.
	if err := mysql.SeedShowcaseDefaults(); err != nil {
		t.Fatalf("seed idempotency: %v", err)
	}

	var items []model.ShowcaseItem
	if err := gdb.Order("sort_order ASC, id ASC").Find(&items).Error; err != nil {
		t.Fatalf("load seeded showcase: %v", err)
	}
	if len(items) != 6 {
		t.Fatalf("expected 6 seeded showcase sections, got %d", len(items))
	}
	wantKeys := []string{"chat", "pipeline", "organize", "review", "cloud", "graph"}
	wantVisual := []string{"chat", "pipeline", "mindmap", "quiz", "cloud", "graph"}
	wantHref := []string{"/chat", "/favorites", "/notes", "/quiz", "/cloud-drive", "/graph"}
	for i, item := range items {
		if item.Key != wantKeys[i] || item.VisualKey != wantVisual[i] || item.CTAHref != wantHref[i] {
			t.Fatalf("seeded item %d mismatch: %+v", i, item)
		}
		if !item.Enabled {
			t.Fatalf("seeded item %s must be enabled", item.Key)
		}
		if item.SortOrder != i+1 {
			t.Fatalf("seeded item %s sortOrder = %d, want %d", item.Key, item.SortOrder, i+1)
		}
		wantTone, wantFlip := "light", false
		if i%2 == 1 {
			wantTone, wantFlip = "gray", true
		}
		if item.Tone != wantTone || item.Flip != wantFlip {
			t.Fatalf("seeded item %s tone/flip = %s/%v, want %s/%v", item.Key, item.Tone, item.Flip, wantTone, wantFlip)
		}
		if item.BulletsJSON == "" || item.Title == "" {
			t.Fatalf("seeded item %s missing copy: %+v", item.Key, item)
		}
	}
}
