// Black-box test seams.
//
// Project convention keeps ALL test files in the top-level tests/ package
// (app-go/app-admin/README.md), so the migration/DSN guards can no longer call the
// package-private helpers directly. These thin aliases exist ONLY for those
// guards — no logic, no behavior change, and production call sites keep using
// the lowercase helpers.
package mysql

// SchemaDDL exposes the admin-owned DDL list to the black-box migration guard
// (it pins "only the five own tables, never a shared/pay_* table").
func SchemaDDL() []string { return schemaDDL() }

// EnsureSessionColumns exposes the in-place admin_session upgrade to the
// black-box migration guard (idempotent device_hash backfill).
func EnsureSessionColumns() error { return ensureSessionColumns() }

// SessionColumnExists exposes the admin_session column probe to the black-box
// migration guard.
func SessionColumnExists(column string) (bool, error) { return sessionColumnExists(column) }

// ToGormDSN exposes the SQLAlchemy-URL → GORM DSN conversion to the black-box
// DSN guard.
func ToGormDSN(sqlalchemyURL string) string { return toGormDSN(sqlalchemyURL) }
