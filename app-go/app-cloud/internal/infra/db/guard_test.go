package db

import (
	"database/sql"
	"os"
	"strings"
	"testing"
)

func allowMap() map[string]bool {
	allowed := make(map[string]bool, len(ownedTables))
	for _, name := range ownedTables {
		allowed[name] = true
	}
	return allowed
}

// Guard: Migrate's CREATE phase may only issue DDL against tables app-cloud
// owns. Every CREATE statement must start with "create table if not exists
// <name>" where <name> is in ownedTables. Any drift (ALTER/DROP/new table)
// fails here before it can damage the shared mind_base database.
func TestSchemaDDLOnlyTouchesOwnedTables(t *testing.T) {
	allowed := allowMap()
	seen := make(map[string]bool)
	for _, ddl := range schemaDDL() {
		const prefix = "create table if not exists "
		if !strings.HasPrefix(strings.ToLower(ddl), prefix) {
			t.Fatalf("non-CREATE-TABLE DDL is forbidden in Migrate (ALTERs can drift the shared schema): %.80s", ddl)
		}
		rest := ddl[len(prefix):]
		name := rest
		if i := strings.IndexAny(rest, " \t\n("); i >= 0 {
			name = rest[:i]
		}
		if !allowed[name] {
			t.Fatalf("table %q is not in ownedTables", name)
		}
		seen[name] = true
	}
	for _, name := range ownedTables {
		if !seen[name] {
			t.Fatalf("owned table %q has no DDL", name)
		}
	}
}

// Guard: no statement may contain ALTER / DROP / MODIFY / CHANGE.
func TestSchemaDDLHasNoMutatingStatements(t *testing.T) {
	for _, ddl := range schemaDDL() {
		lower := strings.ToLower(ddl)
		for _, bad := range []string{"alter ", "drop ", "modify ", "change "} {
			if strings.Contains(lower, bad) {
				t.Fatalf("mutating keyword %q found in DDL: %.80s", bad, ddl)
			}
		}
	}
}

// Guard: the ONLY mutating DDL app-cloud may
// ever issue is this exact pinned ALTER whitelist — share contract/disclosure
// columns + one index
// on app-cloud's own cloud_shares table, each applied idempotently via
// ensureShareColumns (probe information_schema, add only when missing).
// Adding/removing one entry here is a contract event: update this literal, the
// mirrored CREATE-TABLE DDL in db.go in lockstep. NOTHING ELSE
// may ever ALTER a shared table — not for other tables, not for other columns.
var pinnedShareAlterWhitelist = []string{
	"alter table cloud_shares add column target_type varchar(10) not null default 'file'",
	"alter table cloud_shares add column folder_id int null",
	"alter table cloud_shares add column legal_ack tinyint(1) not null default 0",
	"alter table cloud_shares add column content_review_ack tinyint(1) not null default 0",
	"alter table cloud_shares add column content_review_policy_version varchar(32) null",
	"alter table cloud_shares add column content_review_ack_at datetime null",
	"alter table cloud_shares add column moderation_status varchar(10) not null default 'active'",
	"alter table cloud_shares add column moderation_reason varchar(500) null",
	"alter table cloud_shares add column moderation_time datetime null",
	"alter table cloud_shares add column moderation_by varchar(64) null",
	shareIndexDDL,
	shareExtractionCodeWidenDDL,
}

func TestShareAlterWhitelistPinned(t *testing.T) {
	var got []string
	for _, alt := range shareColumnAlters() {
		got = append(got, alt.ddl)
	}
	got = append(got, shareIndexDDL)
	got = append(got, shareExtractionCodeWidenDDL)
	if len(got) != len(pinnedShareAlterWhitelist) {
		t.Fatalf("ALTER set changed: got %d statements, whitelist has %d — update the pinned whitelist", len(got), len(pinnedShareAlterWhitelist))
	}
	for i, want := range pinnedShareAlterWhitelist {
		if got[i] != want {
			t.Fatalf("ALTER %d drifted:\n got: %s\nwant: %s", i, got[i], want)
		}
	}
}

// Guard: every pinned ALTER targets cloud_shares and only ADDs a column/index,
// except the one deliberate width-only MODIFY of extraction_code (no drop /
// change / other table / other column may ever sneak into the whitelist).
func TestShareAlterWhitelistShape(t *testing.T) {
	modifyCount := 0
	for _, ddl := range pinnedShareAlterWhitelist {
		if ddl == shareExtractionCodeWidenDDL {
			modifyCount++
			continue
		}
		if !strings.HasPrefix(ddl, "alter table cloud_shares add ") {
			t.Fatalf("pinned ALTER outside 'alter table cloud_shares add': %s", ddl)
		}
	}
	if modifyCount != 1 {
		t.Fatalf("pinned ALTER set must include exactly one extraction_code width MODIFY, got %d", modifyCount)
	}
}

// Guard: the single non-ADD ALTER is pinned verbatim — own table only, one
// varchar column widened to 255, nullable, no drop/change or extra clauses.
func TestShareExtractionCodeWidenDDLShape(t *testing.T) {
	want := "alter table cloud_shares modify column extraction_code varchar(255) null"
	if shareExtractionCodeWidenDDL != want {
		t.Fatalf("widen DDL drifted:\n got: %s\nwant: %s", shareExtractionCodeWidenDDL, want)
	}
	lower := strings.ToLower(shareExtractionCodeWidenDDL)
	for _, bad := range []string{"drop ", "change ", "modify column extraction_code varchar(64)", "modify column share_token", "modify column moderation"} {
		if strings.Contains(lower, bad) {
			t.Fatalf("widen DDL contains forbidden fragment %q: %s", bad, shareExtractionCodeWidenDDL)
		}
	}
	if !strings.HasPrefix(lower, "alter table cloud_shares modify column extraction_code varchar(255) null") {
		t.Fatalf("widen DDL must only widen cloud_shares.extraction_code: %s", shareExtractionCodeWidenDDL)
	}
}

// Guard: a fresh deployment must be born with the widened column so the
// PBKDF2 (69 chars) and AES-GCM (up to 65 chars) formats fit without ALTER.
func TestFreshDDLWidensShareExtractionCode(t *testing.T) {
	var sharesDDL string
	for _, ddl := range schemaDDL() {
		if strings.HasPrefix(strings.ToLower(ddl), "create table if not exists cloud_shares") {
			sharesDDL = ddl
			break
		}
	}
	if sharesDDL == "" {
		t.Fatal("cloud_shares CREATE TABLE missing from schemaDDL")
	}
	lower := strings.ToLower(sharesDDL)
	if !strings.Contains(lower, "extraction_code varchar(255) null") {
		t.Fatalf("fresh cloud_shares DDL must declare extraction_code varchar(255) null: %s", sharesDDL)
	}
	if strings.Contains(lower, "extraction_code varchar(64)") {
		t.Fatalf("fresh cloud_shares DDL still declares the old varchar(64) width: %s", sharesDDL)
	}
	if got := strings.Count(lower, "extraction_code"); got != 1 {
		t.Fatalf("cloud_shares DDL mentions extraction_code %d times, want exactly 1", got)
	}
}

// Unit guard for the migration probe decision: only a present width below 255
// triggers the widening ALTER; fresh 255, wider columns and missing metadata
// (e.g. no column row on an unexpected legacy table) are skipped.
func TestNeedsExtractionCodeWiden(t *testing.T) {
	cases := []struct {
		name  string
		width sql.NullInt64
		want  bool
	}{
		{"missing metadata", sql.NullInt64{}, false},
		{"zero width", sql.NullInt64{Int64: 0, Valid: true}, true},
		{"old 64", sql.NullInt64{Int64: 64, Valid: true}, true},
		{"just below", sql.NullInt64{Int64: 254, Valid: true}, true},
		{"fresh 255", sql.NullInt64{Int64: 255, Valid: true}, false},
		{"wider 256", sql.NullInt64{Int64: 256, Valid: true}, false},
		{"text 65535", sql.NullInt64{Int64: 65535, Valid: true}, false},
	}
	for _, tc := range cases {
		if got := needsExtractionCodeWiden(tc.width); got != tc.want {
			t.Fatalf("%s: needsExtractionCodeWiden(%+v) = %v, want %v", tc.name, tc.width, got, tc.want)
		}
	}
}

// Guard: the extra performance indexes only ever ADD INDEX on tables app-cloud
// owns (cloud_files is in ownedTables); no other DDL shape is allowed.
func TestExtraIndexAltersShape(t *testing.T) {
	allowed := allowMap()
	for _, idx := range extraIndexAlters() {
		if !allowed[idx.table] {
			t.Fatalf("extra index table %q is not owned by app-cloud", idx.table)
		}
		prefix := "alter table " + idx.table + " add index " + idx.name + " "
		fulltextPrefix := "alter table " + idx.table + " add fulltext index " + idx.name + " "
		if !strings.HasPrefix(idx.stmt, prefix) && !strings.HasPrefix(idx.stmt, fulltextPrefix) {
			t.Fatalf("extra index statement has unexpected shape: %s", idx.stmt)
		}
	}
}

// Runtime guard (graceful skip): against a REAL MySQL (set
// APPCLOUD_TEST_MYSQL_DSN, e.g.
// root:pass@tcp(127.0.0.1:3306)/mind_base_test) Migrate must be re-runnable:
// fresh run creates the schema, second run is a no-op (the pinned ALTERs
// only fire when information_schema still shows the column missing).
func TestMigrateIdempotentAgainstRealMySQL(t *testing.T) {
	dsn := os.Getenv("APPCLOUD_TEST_MYSQL_DSN")
	if dsn == "" {
		t.Skip("APPCLOUD_TEST_MYSQL_DSN not set — runtime migration guard needs a disposable MySQL")
	}
	if err := Init(dsn, 2, 2, 60, false); err != nil {
		t.Skipf("test MySQL unreachable (%v) — graceful skip", err)
	}
	defer Close()
	for pass := 1; pass <= 2; pass++ {
		if err := Migrate(); err != nil {
			t.Fatalf("Migrate pass %d failed: %v", pass, err)
		}
	}
	for _, alt := range shareColumnAlters() {
		var n int64
		if err := DB.Raw(
			"SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'cloud_shares' AND column_name = ?",
			alt.column).Scan(&n).Error; err != nil {
			t.Fatalf("probe %s: %v", alt.column, err)
		}
		if n != 1 {
			t.Fatalf("column %s missing after two Migrate passes", alt.column)
		}
	}
	var in int64
	if err := DB.Raw(
		"SELECT COUNT(*) FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = 'cloud_shares' AND index_name = ?",
		shareIndexName).Scan(&in).Error; err != nil {
		t.Fatalf("probe index: %v", err)
	}
	if in == 0 {
		t.Fatal("index idx_cloud_shares_moderation missing after two Migrate passes")
	}
	assertRealMySQLShareCodeWidth(t)
}

// assertRealMySQLShareCodeWidth checks the live column width observed through
// information_schema is at least the widened width.
func assertRealMySQLShareCodeWidth(t *testing.T) {
	t.Helper()
	var width sql.NullInt64
	if err := DB.Raw(
		"SELECT character_maximum_length FROM information_schema.columns " +
			"WHERE table_schema = DATABASE() AND table_name = 'cloud_shares' AND column_name = 'extraction_code'",
	).Row().Scan(&width); err != nil {
		t.Fatalf("probe cloud_shares.extraction_code width: %v", err)
	}
	if !width.Valid || width.Int64 < shareExtractionCodeMaxLen {
		t.Fatalf("cloud_shares.extraction_code width = %+v, want >= %d", width, shareExtractionCodeMaxLen)
	}
}

// Runtime guard (graceful skip): on a disposable MySQL, simulate a legacy
// varchar(64) cloud_shares.extraction_code (the width that produced MySQL 1406
// for PBKDF2/encrypted codes), then run the real Migrate: it must widen the
// column to >= 255 and stay re-runnable.
func TestMigrateWidensLegacyExtractionCodeAgainstRealMySQL(t *testing.T) {
	dsn := os.Getenv("APPCLOUD_TEST_MYSQL_DSN")
	if dsn == "" {
		t.Skip("APPCLOUD_TEST_MYSQL_DSN not set — legacy-width migration guard needs a disposable MySQL")
	}
	if err := Init(dsn, 2, 2, 60, false); err != nil {
		t.Skipf("test MySQL unreachable (%v) — graceful skip", err)
	}
	defer Close()
	// Ensure the table exists, then force the historical narrow width.
	if err := Migrate(); err != nil {
		t.Fatalf("seed Migrate failed: %v", err)
	}
	if err := DB.Exec("alter table cloud_shares modify column extraction_code varchar(64) null").Error; err != nil {
		t.Fatalf("simulate legacy width: %v", err)
	}
	var before sql.NullInt64
	if err := DB.Raw(
		"SELECT character_maximum_length FROM information_schema.columns " +
			"WHERE table_schema = DATABASE() AND table_name = 'cloud_shares' AND column_name = 'extraction_code'",
	).Row().Scan(&before); err != nil || !before.Valid || before.Int64 != 64 {
		t.Fatalf("legacy width setup = %+v (err %v), want 64", before, err)
	}
	if err := Migrate(); err != nil {
		t.Fatalf("Migrate over legacy width failed: %v", err)
	}
	assertRealMySQLShareCodeWidth(t)
	// Second pass is a no-op (probe sees >= 255).
	if err := Migrate(); err != nil {
		t.Fatalf("idempotent Migrate after widening failed: %v", err)
	}
	assertRealMySQLShareCodeWidth(t)
	// A 69-char value (same length as PBKDF2 p1:<22>:<43>) now round-trips
	// through the real varchar(255) column.
	long := "p1:" + strings.Repeat("a", 66) // 69 chars
	if err := DB.Exec("INSERT INTO cloud_shares (share_token, uid, file_id, extraction_code) VALUES (?, ?, ?, ?)",
		"__code_width_probe__", 1, 1, long).Error; err != nil {
		t.Fatalf("inserting 69-char extraction_code into widened column failed: %v", err)
	}
	var stored string
	if err := DB.Raw("SELECT extraction_code FROM cloud_shares WHERE share_token = ?", "__code_width_probe__").Scan(&stored).Error; err != nil || stored != long {
		t.Fatalf("69-char extraction_code round-trip = %q (len %d, err %v), want %d chars", stored, len(stored), err, len(long))
	}
	_ = DB.Exec("DELETE FROM cloud_shares WHERE share_token = ?", "__code_width_probe__").Error
}
