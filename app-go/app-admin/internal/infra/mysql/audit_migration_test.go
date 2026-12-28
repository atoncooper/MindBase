package mysql

import (
	"testing"

	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
)

func TestEnsureAuditIPColumnIsAdditiveAndIdempotent(t *testing.T) {
	previous := DB
	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	DB = db
	t.Cleanup(func() { DB = previous })
	if err := DB.Exec("CREATE TABLE admin_audit (id INTEGER PRIMARY KEY, created_at TEXT, detail TEXT)").Error; err != nil {
		t.Fatal(err)
	}
	if err := DB.Exec("INSERT INTO admin_audit (id, created_at, detail) VALUES (1, '2020-01-01', 'existing')").Error; err != nil {
		t.Fatal(err)
	}
	if err := ensureAuditIPColumn(); err != nil {
		t.Fatal(err)
	}
	if err := ensureAuditIPColumn(); err != nil {
		t.Fatal(err)
	}
	var row struct {
		CreatedAt string
		Detail    string
		ClientIP  *string
	}
	if err := DB.Raw("SELECT created_at, detail, client_ip FROM admin_audit WHERE id = 1").Scan(&row).Error; err != nil {
		t.Fatal(err)
	}
	if row.CreatedAt != "2020-01-01" || row.Detail != "existing" || row.ClientIP != nil {
		t.Fatalf("changed existing audit: %+v", row)
	}
}
