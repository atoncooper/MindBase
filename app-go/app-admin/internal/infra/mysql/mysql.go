// Package mysql is app-admin's MySQL middleware package: it initializes the
// TWO GORM MySQL connections and owns the schema of the admin plane's tables.
//
//   - DB    — the SHARED mind_base database (app-user / app-cloud schema);
//   - PayDB — the app_pay database on app-pay-mysql (Java-owned schema), used
//     only by the payment-operations console. It is optional: when
//     pay_rdbms.url is unset or unreachable, main() leaves PayDB nil and every
//     /api/pay/** route answers 503 while the rest of the console keeps working.
//
// Infra layout (app-go/app-admin/README.md): middleware clients live under
// internal/infra/<middleware> — mysql today; a future redis / rabbitmq client
// would join this directory as internal/infra/redis / internal/infra/rabbitmq.
// Infra depends only on leaf packages (model / logger) and must NEVER import
// the service or router packages (dependency direction is
// router -> service -> repo -> infra, never the reverse).
//
// Migration policy: create the five admin-owned tables (admin_user /
// admin_session / admin_audit / admin_invite / mcp_api_keys) if they do not
// exist; then run an ADDITIVE AutoMigrate on the extended models (admin_user,
// admin_invite, mcp_api_keys) so columns introduced after the initial release
// are added in place. NEVER touch anything else: cloud_shares / cloud_files /
// cloud_folders / users / rbac_* tables are owned by app-cloud / app-user (live
// data), and the pay_* tables are owned by app-pay (Flyway) — this service must
// NEVER AutoMigrate or ALTER either of them (the guard test pins schemaDDL).
// The only write onto shared tables is the four moderation columns on
// cloud_shares via UPDATE; the only pay-domain writes are the controlled
// membership grant (pay_membership + pay_membership_event).
package mysql

import (
	"fmt"
	"os"
	"strings"
	"time"

	"app-admin/internal/logger"
	"app-admin/internal/model"

	gormmysql "gorm.io/driver/mysql"
	"gorm.io/gorm"
)

var (
	// DB is the shared mind_base connection (main console + admin_* own tables).
	DB *gorm.DB
	// PayDB is the app_pay connection (payment console). nil = pay module
	// disabled: /api/pay/** answers 503 and /health reports pay=disabled.
	PayDB *gorm.DB
)

// Init opens the shared mind_base MySQL. dsn may be SQLAlchemy-style
// (mysql+aiomysql://user:pass@host:port/db).
func Init(dsn string, maxOpen, maxIdle, maxLife int, debug bool) error {
	d, err := open(dsn, maxOpen, maxIdle, maxLife, debug)
	if err != nil {
		return err
	}
	DB = d
	return nil
}

// PayInit opens the SECOND connection: app_pay on the app-pay-mysql instance.
//
// The schema belongs to app-pay (Java Flyway); this package never migrates it.
// The connection is pinged once so "initialized" really means reachable: main()
// then degrades to pay disabled instead of failing the whole console, exactly
// the contract's "PayDB 初始化失败 -> /api/pay/** 503" behavior.
func PayInit(dsn string, maxOpen, maxIdle, maxLife int, debug bool) error {
	d, err := open(dsn, maxOpen, maxIdle, maxLife, debug)
	if err != nil {
		return err
	}
	sqlDB, err := d.DB()
	if err != nil {
		return fmt.Errorf("get pay *sql.DB: %w", err)
	}
	if err := sqlDB.Ping(); err != nil {
		_ = sqlDB.Close()
		return fmt.Errorf("ping pay mysql: %w", err)
	}
	PayDB = d
	return nil
}

// open is the shared GORM MySQL opener used by both connections.
func open(dsn string, maxOpen, maxIdle, maxLife int, debug bool) (*gorm.DB, error) {
	gormDSN := toGormDSN(dsn)
	d, err := gorm.Open(gormmysql.Open(gormDSN), &gorm.Config{Logger: logger.NewGORMLogger(debug)})
	if err != nil {
		return nil, fmt.Errorf("open mysql: %w", err)
	}
	sqlDB, err := d.DB()
	if err != nil {
		return nil, fmt.Errorf("get *sql.DB: %w", err)
	}
	sqlDB.SetMaxOpenConns(maxOpen)
	sqlDB.SetMaxIdleConns(maxIdle)
	sqlDB.SetConnMaxLifetime(time.Duration(maxLife) * time.Second)
	return d, nil
}

func Close() error {
	return closeDB(DB)
}

// PayClose closes the app_pay connection (graceful shutdown).
func PayClose() error {
	return closeDB(PayDB)
}

func closeDB(d *gorm.DB) error {
	if d == nil {
		return nil
	}
	sqlDB, err := d.DB()
	if err != nil {
		return err
	}
	return sqlDB.Close()
}

// Ping checks the main DB connection is actually usable — /health must
// truthfully probe it (SELECT 1; failure -> 503), not just report that the
// process runs.
func Ping() error {
	return pingDB(DB)
}

// PayPing probes the app_pay connection (SELECT 1). PayAvailable()==false is
// reported separately: /health distinguishes "not configured" from "broken".
func PayPing() error {
	return pingDB(PayDB)
}

// PayAvailable reports whether the payment console has a live connection.
func PayAvailable() bool { return PayDB != nil }

func pingDB(d *gorm.DB) error {
	if d == nil {
		return fmt.Errorf("db not initialized")
	}
	var one int
	if err := d.Raw("SELECT 1").Scan(&one).Error; err != nil {
		return err
	}
	return nil
}

// Migrate creates ONLY the admin-owned tables (CREATE TABLE IF NOT EXISTS),
// runs an ADDITIVE AutoMigrate on the admin-owned models so post-release
// columns are added to pre-existing tables, and upgrades admin_session in
// place. The mcp_api_keys table backs the admin-issued inbound MCP API keys
// and belongs to app-admin like the admin_* tables. NEVER add a
// shared / pay_* model here: GORM would silently ALTER a live schema that this
// service does not own.
func Migrate() error {
	for _, ddl := range schemaDDL() {
		if err := DB.Exec(ddl).Error; err != nil {
			return fmt.Errorf("exec ddl: %w", err)
		}
	}
	// Additive only: GORM compares the live columns/indexes against these model
	// tags and adds what is missing. Shared mind_base tables and the app_pay
	// schema are deliberately absent.
	if err := DB.AutoMigrate(&model.AdminUser{}, &model.AdminInvite{}, &model.McpAPIKey{}); err != nil {
		return fmt.Errorf("auto migrate admin tables: %w", err)
	}
	if err := ensureSessionColumns(); err != nil {
		return err
	}
	if err := ensureAuditIPColumn(); err != nil {
		return err
	}
	return EnsureSuperAdminConstraint()
}

// Add only the new audit column; do not let AutoMigrate rewrite ledger fields.
func ensureAuditIPColumn() error {
	var count int64
	if DB.Dialector.Name() == "mysql" {
		if err := DB.Raw("SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ?", "admin_audit", "client_ip").Scan(&count).Error; err != nil {
			return fmt.Errorf("inspect audit columns: %w", err)
		}
	} else {
		var columns []struct {
			Name string `gorm:"column:name"`
		}
		if err := DB.Raw("PRAGMA table_info(admin_audit)").Scan(&columns).Error; err != nil {
			return fmt.Errorf("inspect audit columns: %w", err)
		}
		for _, column := range columns {
			if column.Name == "client_ip" {
				count++
			}
		}
	}
	if count == 0 {
		if err := DB.Exec("ALTER TABLE admin_audit ADD COLUMN client_ip varchar(64) NULL").Error; err != nil {
			return fmt.Errorf("add audit client_ip: %w", err)
		}
	}
	return nil
}

// EnsureSuperAdminConstraint enforces at most one admin role at the database
// level, including disabled/invited rows. Existing conflicts require an
// explicit operator decision; migration never silently changes privileges.
func EnsureSuperAdminConstraint() error {
	var count int64
	if err := DB.Model(&model.AdminUser{}).Where("role = ?", "admin").Count(&count).Error; err != nil {
		return fmt.Errorf("inspect super administrators: %w", err)
	}
	if count > 1 {
		return fmt.Errorf("存在多个超级管理员，请先确定唯一管理员并处理其余账户后再升级")
	}
	if DB.Dialector.Name() == "mysql" {
		var columnCount int64
		if err := DB.Raw("SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'admin_user' AND column_name = 'super_admin_guard'").Scan(&columnCount).Error; err != nil {
			return err
		}
		if columnCount == 0 {
			if err := DB.Exec("ALTER TABLE admin_user ADD COLUMN super_admin_guard TINYINT GENERATED ALWAYS AS (CASE WHEN role = 'admin' THEN 1 ELSE NULL END) STORED").Error; err != nil {
				return fmt.Errorf("add super admin guard: %w", err)
			}
		}
		var indexCount int64
		if err := DB.Raw("SELECT COUNT(*) FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = 'admin_user' AND index_name = 'uq_admin_user_single_super_admin'").Scan(&indexCount).Error; err != nil {
			return err
		}
		if indexCount == 0 {
			if err := DB.Exec("CREATE UNIQUE INDEX uq_admin_user_single_super_admin ON admin_user (super_admin_guard)").Error; err != nil {
				return fmt.Errorf("enforce single super admin: %w", err)
			}
		}
		return nil
	}
	if DB.Dialector.Name() == "sqlite" {
		return DB.Exec("CREATE UNIQUE INDEX IF NOT EXISTS uq_admin_user_single_super_admin ON admin_user (CASE WHEN role = 'admin' THEN 1 ELSE NULL END)").Error
	}
	return fmt.Errorf("unsupported database for super admin constraint: %s", DB.Dialector.Name())
}

// ensureSessionColumns brings a pre-existing admin_session table up to date.
// CREATE TABLE IF NOT EXISTS does not touch an existing table, so a deployment
// running since before device binding existed would otherwise miss the column
// and every session write would fail. Only admin_session is altered.
func ensureSessionColumns() error {
	exists, err := sessionColumnExists("device_hash")
	if err != nil {
		return fmt.Errorf("inspect admin_session columns: %w", err)
	}
	if exists {
		return nil
	}
	ddl := "ALTER TABLE admin_session ADD COLUMN device_hash varchar(64) NOT NULL DEFAULT ''"
	if DB.Dialector.Name() == "mysql" {
		ddl += " AFTER user_agent"
	}
	if err := DB.Exec(ddl).Error; err != nil {
		return fmt.Errorf("add admin_session.device_hash: %w", err)
	}
	return nil
}

// sessionColumnExists checks admin_session for one column. MySQL is asked
// through information_schema; the SQLite test database through PRAGMA.
func sessionColumnExists(column string) (bool, error) {
	if DB.Dialector.Name() == "mysql" {
		var n int64
		err := DB.Raw(
			"SELECT COUNT(*) FROM information_schema.columns "+
				"WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ?",
			"admin_session", column).Scan(&n).Error
		return n > 0, err
	}
	var cols []struct {
		Name string `gorm:"column:name"`
	}
	if err := DB.Raw("PRAGMA table_info(admin_session)").Scan(&cols).Error; err != nil {
		return false, err
	}
	for _, col := range cols {
		if col.Name == column {
			return true, nil
		}
	}
	return false, nil
}

func schemaDDL() []string {
	return []string{
		`create table if not exists admin_user (
			id                   bigint auto_increment primary key,
			username             varchar(64)  not null,
			password_hash        varchar(100) not null,
			role                 varchar(20)  not null default 'viewer',
			must_change_password tinyint(1)   not null default 1,
			last_login_at        datetime     null,
			created_at           datetime     null,
			updated_at           datetime     null,
			display_name         varchar(64)  not null default '',
			avatar               longtext     null,
			email                varchar(255) null,
			phone                varchar(32)  not null default '',
			department           varchar(64)  not null default '',
			title                varchar(64)  not null default '',
			location             varchar(128) not null default '',
			bio                  varchar(255) not null default '',
			status               varchar(16)  not null default 'active',
			password_updated_at  datetime     null,
			failed_logins        int          not null default 0,
			locked_until         datetime     null,
			created_by           varchar(64)  not null default '',
			last_login_ip        varchar(64)  not null default '',
			remark               varchar(255) not null default '',
			constraint uq_admin_user_username unique (username),
			constraint uq_admin_user_email unique (email)
		)`,
		`create table if not exists admin_session (
			session_token varchar(128) not null primary key,
			admin_user_id int          not null,
			expires_at    datetime     not null,
			ip            varchar(64)  null,
			user_agent    varchar(500) null,
			device_hash   varchar(64)  not null default '',
			created_at    datetime     null,
			index ix_admin_session_user (admin_user_id),
			index ix_admin_session_expires (expires_at)
		)`,
		`create table if not exists admin_audit (
			id          bigint auto_increment primary key,
			admin_name  varchar(64)  not null,
			action      varchar(32)  not null,
			target_type varchar(32)  null,
			target_id   varchar(64)  null,
			detail      varchar(500) null,
			client_ip   varchar(64)  null,
			created_at  datetime     null,
			index ix_admin_audit_time (created_at),
			index ix_admin_audit_admin (admin_name, id)
		)`,
		`create table if not exists admin_invite (
			id            bigint auto_increment primary key,
			admin_user_id bigint       not null,
			token_hash    char(64)     not null,
			email         varchar(255) not null default '',
			role          varchar(20)  not null default 'viewer',
			expires_at    datetime     not null,
			used_at       datetime     null,
			created_by    varchar(64)  not null default '',
			created_at    datetime     null,
			constraint uq_admin_invite_token unique (token_hash),
			index ix_admin_invite_user (admin_user_id)
		)`,
		// Inbound MCP API keys issued by the console or the internal issue API:
		// only the SHA-256 digest and the display prefix of the raw key are
		// stored, never the raw key itself.
		`create table if not exists mcp_api_keys (
			id            bigint auto_increment primary key,
			key_id        varchar(32)  not null,
			name          varchar(64)  not null,
			caller_type   varchar(16)  not null,
			caller_name   varchar(64)  not null default '',
			key_prefix    varchar(24)  not null,
			key_hash      char(64)     not null,
			allowed_tools text         not null,
			bound_uid     bigint       null,
			owner_uid     bigint       null,
			status        varchar(16)  not null default 'active',
			expires_at    datetime     null,
			rotated_from  varchar(32)  null,
			last_used_at  datetime     null,
			created_by    varchar(64)  not null default '',
			created_at    datetime     null,
			updated_at    datetime     null,
			revoked_at    datetime     null,
			revoke_reason varchar(255) not null default '',
			constraint uq_mcp_api_keys_key_id unique (key_id),
			constraint uq_mcp_api_keys_key_hash unique (key_hash),
			index ix_mcp_api_keys_status (status),
			index ix_mcp_api_keys_caller (caller_type, caller_name),
			index ix_mcp_api_keys_owner (owner_uid),
			index ix_mcp_api_keys_created (created_at)
		)`,
	}
}

// toGormDSN converts mysql+aiomysql://user:pass@host:port/db
// to user:pass@tcp(host:port)/db?charset=utf8mb4&parseTime=True&loc=Local.
// loc=Local keeps DATETIME wall-clock semantics aligned with the rest of the
// Go fleet (Asia/Shanghai pinned via time.Local in main.go).
func toGormDSN(sqlalchemyURL string) string {
	tlsParam := ""
	if v := os.Getenv("MYSQL_TLS_MODE"); v != "" {
		tlsParam = "&tls=" + v
	}
	s := sqlalchemyURL
	for _, p := range []string{"mysql+aiomysql://", "mysql+pymysql://", "mysql://"} {
		s = strings.TrimPrefix(s, p)
	}
	// s = user:pass@host:port/db[?params]
	atIdx := strings.LastIndex(s, "@")
	if atIdx < 0 {
		return s + "?charset=utf8mb4&parseTime=True&loc=Local" + tlsParam
	}
	userPass := s[:atIdx]
	hostDB := s[atIdx+1:]
	// split "host:port" and "/db[?params]"
	slashIdx := strings.Index(hostDB, "/")
	if slashIdx < 0 {
		// no db specified
		return userPass + "@tcp(" + hostDB + ")/?charset=utf8mb4&parseTime=True&loc=Local" + tlsParam
	}
	hostPort := hostDB[:slashIdx]
	rest := hostDB[slashIdx+1:] // db[?params]
	// drop any existing query string (we add our own)
	if qIdx := strings.Index(rest, "?"); qIdx >= 0 {
		rest = rest[:qIdx]
	}
	return userPass + "@tcp(" + hostPort + ")/" + rest + "?charset=utf8mb4&parseTime=True&loc=Local" + tlsParam
}
