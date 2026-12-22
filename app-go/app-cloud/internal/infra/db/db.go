// Package db initializes the GORM MySQL connection against the SHARED mind_base
// database and applies app-cloud's schema ownership.
//
// Migration policy: CREATE TABLE IF NOT EXISTS — never schema drift. The
// cloud tables already exist with live data (created by the Python backend
// via db/system.sql); GORM AutoMigrate is deliberately NOT used because it
// issues ALTERs that could drift a shared, in-production schema. The DDL
// below mirrors db/system.sql verbatim (plus the tables owned by app-cloud
// from day one, incl. cloud_shares / cloud_refs). Indexes are declared
// inline (MySQL 8 has no CREATE INDEX IF NOT EXISTS).
//
// Exception 1: cloud_shares is app-cloud's OWN table, so a PINNED idempotent
// ALTER set is allowed for exactly the moderation/target columns + one index
// below (ensureShareColumns) plus one width-only MODIFY widening
// extraction_code to varchar(255) (ensureShareExtractionCodeWidth).
// infra/db/guard_test.go pins that whole list.
// Exception 2: extraIndexAlters() only ADDs INDEXes on owned tables (the
// retired shared cloud_files included) for sweeper/reconciler queries; the
// guard test pins that every statement is an 'alter table <owned> add index'.
package db

import (
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"time"

	"app-cloud/internal/logger"

	"gorm.io/driver/mysql"
	"gorm.io/gorm"
	"os"
)

var DB *gorm.DB

// Init opens MySQL. dsn may be SQLAlchemy-style (mysql+aiomysql://...).
func Init(dsn string, maxOpen, maxIdle, maxLife int, debug bool) error {
	gormDSN := toGormDSN(dsn)
	d, err := gorm.Open(mysql.Open(gormDSN), &gorm.Config{Logger: logger.NewGORMLogger(debug)})
	if err != nil {
		return fmt.Errorf("open mysql: %w", err)
	}
	sqlDB, err := d.DB()
	if err != nil {
		return fmt.Errorf("get *sql.DB: %w", err)
	}
	sqlDB.SetMaxOpenConns(maxOpen)
	sqlDB.SetMaxIdleConns(maxIdle)
	sqlDB.SetConnMaxLifetime(time.Duration(maxLife) * time.Second)
	DB = d
	return nil
}

func Close() error {
	if DB == nil {
		return nil
	}
	sqlDB, err := DB.DB()
	if err != nil {
		return err
	}
	return sqlDB.Close()
}

// ownedTables is the full set of tables app-cloud may touch with DDL. The
// guard test pins Migrate to exactly this list.
var ownedTables = []string{
	"cloud_folders",
	"cloud_files",
	"cloud_shares",
	"cloud_vector_tasks",
	"cloud_ai_cleanup",
	"cloud_derived_usage",
	"cloud_meta",
	"cloud_refs",
	"cloud_quota",
	"workspaces",
	"workspace_bindings",
}

// Migrate creates the cloud schema if (and only if) it does not exist yet,
// then applies the pinned idempotent ALTER set for cloud_shares.
func Migrate() error {
	for _, ddl := range schemaDDL() {
		if err := DB.Exec(ddl).Error; err != nil {
			return fmt.Errorf("exec ddl: %w", err)
		}
	}
	if err := ensureShareColumns(); err != nil {
		return fmt.Errorf("ensure cloud_shares columns: %w", err)
	}
	if err := ensureShareExtractionCodeWidth(); err != nil {
		return fmt.Errorf("ensure cloud_shares extraction_code width: %w", err)
	}
	if err := ensureExtraIndexes(); err != nil {
		return fmt.Errorf("ensure extra indexes: %w", err)
	}
	if err := ensureQuotaIncludesTrash(); err != nil {
		return fmt.Errorf("quota includes-trash backfill: %w", err)
	}
	return nil
}

type indexAlter struct {
	table string
	name  string
	stmt  string
}

// extraIndexAlters adds query-supporting indexes to app-cloud-owned tables
// (and the retired shared cloud_files table) after the original schema was
// created. Each entry is idempotent via information_schema; a duplicate-index
// race between replicas is ignored.
func extraIndexAlters() []indexAlter {
	return []indexAlter{
		{"cloud_files", "ix_cloud_files_deleted_at", "alter table cloud_files add index ix_cloud_files_deleted_at (deleted_at, id)"},
		{"cloud_files", "ix_cloud_files_updated_at", "alter table cloud_files add index ix_cloud_files_updated_at (updated_at)"},
		{"cloud_vector_tasks", "ix_cvt_uid_status", "alter table cloud_vector_tasks add index ix_cvt_uid_status (uid, status)"},
		{"cloud_refs", "ix_cloud_refs_lookup", "alter table cloud_refs add index ix_cloud_refs_lookup (uid, share_id, source_file_id, status)"},
		{"cloud_folders", "ix_cloud_folders_uid_parent_deleted", "alter table cloud_folders add index ix_cloud_folders_uid_parent_deleted (uid, parent_id, deleted_at)"},
		{"cloud_files", "ft_cloud_files_name", "alter table cloud_files add fulltext index ft_cloud_files_name (original_name, title) with parser ngram"},
	}
}

func ensureExtraIndexes() error {
	for _, idx := range extraIndexAlters() {
		var n int64
		if err := DB.Raw(
			"SELECT COUNT(*) FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = ? AND index_name = ?",
			idx.table, idx.name).Scan(&n).Error; err != nil {
			return fmt.Errorf("probe index %s: %w", idx.name, err)
		}
		if n > 0 {
			continue
		}
		if err := DB.Exec(idx.stmt).Error; err != nil && !strings.Contains(err.Error(), "Duplicate key name") {
			return fmt.Errorf("add index %s: %w", idx.name, err)
		}
	}
	return nil
}

// ensureQuotaIncludesTrash performs a one-time backfill after the quota
// semantics changed to count trashed bytes (soft delete no longer decrements
// cloud_quota). A cloud_meta marker makes it idempotent; GET_LOCK serializes
// replicas booting at the same time. The daily reconciler heals drift after
// this point without re-running the full table pass.
func ensureQuotaIncludesTrash() error {
	var got int
	if err := DB.Raw("SELECT GET_LOCK('app_cloud_quota_backfill', 10)").Scan(&got).Error; err != nil {
		return err
	}
	if got != 1 {
		// Another replica is running the backfill; let it finish and serve.
		return nil
	}
	defer DB.Exec("SELECT RELEASE_LOCK('app_cloud_quota_backfill')")

	var marker string
	if err := DB.Raw("SELECT v FROM cloud_meta WHERE k = 'quota_includes_trash_v1'").Scan(&marker).Error; err == nil && marker != "" {
		return nil
	}
	if err := DB.Exec(
		"INSERT INTO cloud_quota (uid, used_bytes, updated_at) " +
			"SELECT cf.uid, SUM(cf.file_size), NOW() FROM cloud_files cf " +
			"LEFT JOIN cloud_quota q ON q.uid = cf.uid WHERE q.uid IS NULL GROUP BY cf.uid " +
			"ON DUPLICATE KEY UPDATE used_bytes = VALUES(used_bytes), updated_at = NOW()",
	).Error; err != nil {
		return err
	}
	if err := DB.Exec(
		"UPDATE cloud_quota q LEFT JOIN " +
			"(SELECT uid, SUM(file_size) AS total FROM cloud_files GROUP BY uid) s ON s.uid = q.uid " +
			"SET q.used_bytes = COALESCE(s.total, 0), q.updated_at = NOW()",
	).Error; err != nil {
		return err
	}
	return DB.Exec(
		"INSERT INTO cloud_meta (k, v, updated_at) VALUES ('quota_includes_trash_v1', '1', NOW()) " +
			"ON DUPLICATE KEY UPDATE v = VALUES(v), updated_at = NOW()",
	).Error
}

// shareColumnAlter is one pinned idempotent ALTER: DDL is issued only when
// information_schema shows the column missing (see ensureShareColumns).
type shareColumnAlter struct {
	column string
	ddl    string
}

// shareColumnAlters is THE pinned ALTER set for cloud_shares. The guard test
// in this package compares it against an exact literal whitelist: any
// addition/removal here MUST also update that whitelist and the contract.
// Nothing else in the codebase may ALTER.
func shareColumnAlters() []shareColumnAlter {
	return []shareColumnAlter{
		{column: "target_type", ddl: "alter table cloud_shares add column target_type varchar(10) not null default 'file'"},
		{column: "folder_id", ddl: "alter table cloud_shares add column folder_id int null"},
		{column: "legal_ack", ddl: "alter table cloud_shares add column legal_ack tinyint(1) not null default 0"},
		{column: "content_review_ack", ddl: "alter table cloud_shares add column content_review_ack tinyint(1) not null default 0"},
		{column: "content_review_policy_version", ddl: "alter table cloud_shares add column content_review_policy_version varchar(32) null"},
		{column: "content_review_ack_at", ddl: "alter table cloud_shares add column content_review_ack_at datetime null"},
		{column: "moderation_status", ddl: "alter table cloud_shares add column moderation_status varchar(10) not null default 'active'"},
		{column: "moderation_reason", ddl: "alter table cloud_shares add column moderation_reason varchar(500) null"},
		{column: "moderation_time", ddl: "alter table cloud_shares add column moderation_time datetime null"},
		{column: "moderation_by", ddl: "alter table cloud_shares add column moderation_by varchar(64) null"},
	}
}

// shareIndexDDL — the one pinned index ALTER for cloud_shares
// (moderation listing scans in app-admin; moderation_status/cardinality, id).
const shareIndexDDL = "alter table cloud_shares add index idx_cloud_shares_moderation (moderation_status, id)"

const shareIndexName = "idx_cloud_shares_moderation"

// shareExtractionCodeMaxLen is the widened width of cloud_shares.extraction_code.
// Stored codes are one of: legacy SHA-256 hex (64 chars), the PBKDF2 fallback
// "p1:" + 22-char salt + ":" + 43-char key (69 chars), or AES-GCM
// "enc:v1:" + base64(nonce|ciphertext|tag) (66 chars for a 16-char code).
// The historical varchar(64) rejected the PBKDF2 format and long encrypted
// codes with MySQL error 1406 (Data too long) whenever the encryption key was
// unset/invalid at share-create time.
const shareExtractionCodeMaxLen int64 = 255

// shareExtractionCodeWidenDDL is the single pinned width-only ALTER allowed on
// cloud_shares (own table). It never touches nullability/defaults/indexes.
const shareExtractionCodeWidenDDL = "alter table cloud_shares modify column extraction_code varchar(255) null"

// needsExtractionCodeWiden reports whether an information_schema width probe
// shows extraction_code narrower than the widened width. Missing/NULL metadata
// (no column row) is left to the CREATE phase and never triggers an ALTER.
func needsExtractionCodeWiden(width sql.NullInt64) bool {
	return width.Valid && width.Int64 < shareExtractionCodeMaxLen
}

// ensureShareExtractionCodeWidth widens an existing cloud_shares.extraction_code
// column to varchar(255) when its information_schema.character_maximum_length
// is below 255. Fresh schemas are already born at 255 and skip the ALTER;
// concurrent replicas converge because MODIFY to the same width is idempotent.
// Only app-cloud's own cloud_shares table is ever touched.
func ensureShareExtractionCodeWidth() error {
	var width sql.NullInt64
	err := DB.Raw(
		"SELECT character_maximum_length FROM information_schema.columns " +
			"WHERE table_schema = DATABASE() AND table_name = 'cloud_shares' AND column_name = 'extraction_code'",
	).Row().Scan(&width)
	if errors.Is(err, sql.ErrNoRows) {
		return nil // no column to widen; fresh CREATE DDL creates it at 255
	}
	if err != nil {
		return fmt.Errorf("probe extraction_code width: %w", err)
	}
	if !needsExtractionCodeWiden(width) {
		return nil
	}
	if err := DB.Exec(shareExtractionCodeWidenDDL).Error; err != nil {
		return fmt.Errorf("widen extraction_code: %w", err)
	}
	return nil
}

// ensureShareColumns applies shareColumnAlters() + shareIndexDDL idempotently:
// each statement runs only if information_schema proves its column/index is
// missing for THIS database (table_schema = DATABASE()). Racing replicas may
// both pass the check and both ALTER; MySQL serializes the two ADD COLUMN
// statements and the second one fails with a duplicate-column error, which is
// surfaced here (a restart is then a no-op). Keep the statements one-per-call
// so each failure names its exact change.
func ensureShareColumns() error {
	for _, alt := range shareColumnAlters() {
		var n int64
		if err := DB.Raw(
			"SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'cloud_shares' AND column_name = ?",
			alt.column).Scan(&n).Error; err != nil {
			return fmt.Errorf("probe column %s: %w", alt.column, err)
		}
		if n > 0 {
			continue
		}
		if err := DB.Exec(alt.ddl).Error; err != nil {
			return fmt.Errorf("add column %s: %w", alt.column, err)
		}
	}
	var in int64
	if err := DB.Raw(
		"SELECT COUNT(*) FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = 'cloud_shares' AND index_name = ?",
		shareIndexName).Scan(&in).Error; err != nil {
		return fmt.Errorf("probe index %s: %w", shareIndexName, err)
	}
	if in == 0 {
		if err := DB.Exec(shareIndexDDL).Error; err != nil {
			return fmt.Errorf("add index %s: %w", shareIndexName, err)
		}
	}
	return nil
}

func schemaDDL() []string {
	return []string{
		`create table if not exists cloud_folders (
			id         int auto_increment primary key,
			uid        bigint       not null,
			parent_id  int          null,
			name       varchar(200) not null,
			video_count int         null,
			sort_order int          null,
			created_at datetime     null,
			updated_at datetime     null,
			deleted_at datetime     null,
			index ix_cloud_folders_uid (uid),
			index ix_cloud_folders_uid_deleted (uid, deleted_at),
			index ix_cloud_folders_uid_parent_deleted (uid, parent_id, deleted_at),
			constraint cloud_folders_ibfk_1 foreign key (uid) references users (uid),
			constraint cloud_folders_ibfk_2 foreign key (parent_id) references cloud_folders (id)
		)`,
		`create table if not exists cloud_files (
			id                 int auto_increment primary key,
			upload_uuid        varchar(64)  not null,
			uid                bigint       not null,
			folder_id          int          null,
			original_name      varchar(500) not null,
			file_size          bigint       not null,
			mime_type          varchar(128) not null,
			duration           int          null,
			bucket             varchar(64)  not null,
			object_key         varchar(500) not null,
			etag               varchar(64)  null,
			upload_status      varchar(20)  null,
			asr_status         varchar(20)  null,
			vector_status      varchar(20)  null,
			vector_chunk_count int          null,
			title              varchar(500) null,
			description        text         null,
			cover_url          varchar(500) null,
			tags               json         null,
			vectorizable       tinyint(1)   not null default 1,
			doc_parser         varchar(20)  null,
			doc_meta           json         null,
			content_hash       varchar(128) null,
			created_at         datetime     null,
			updated_at         datetime     null,
			deleted_at         datetime     null,
			index ix_cloud_files_uid (uid),
			index ix_cloud_files_upload_uuid (upload_uuid),
			-- list-page index: uid + active + folder + created_at (covers count/page queries)
			index ix_cloud_files_uid_deleted_folder_created (uid, deleted_at, folder_id, created_at, id),
			-- trash-page index: uid + deleted_at (covers non-null filter/order)
			index ix_cloud_files_uid_deleted (uid, deleted_at),
			index ix_cloud_files_deleted_at (deleted_at, id),
			index ix_cloud_files_updated_at (updated_at),
			fulltext index ft_cloud_files_name (original_name, title) with parser ngram,
			constraint uq_cloud_files_uuid unique (upload_uuid),
			constraint cloud_files_ibfk_1 foreign key (uid) references users (uid),
			constraint cloud_files_ibfk_2 foreign key (folder_id) references cloud_folders (id)
		)`,
		// New table — app-cloud owned from day one (Baidu-style shares).
		// The share-contract columns + idx_cloud_shares_moderation are mirrored here
		// verbatim so FRESH deployments are born complete; the pinned idempotent
		// ALTER set (ensureShareColumns) covers live deployments created before
		// those columns existed. Keep both in lockstep — guard_test.go pins both.
		`create table if not exists cloud_shares (
			id             int auto_increment primary key,
			share_token    varchar(64) not null,
			uid            bigint      not null,
			file_id        int         not null,
			extraction_code varchar(255) null,
			expires_at     datetime    null,
			max_downloads  int         null,
			view_count     int         not null default 0,
			download_count int         not null default 0,
			is_revoked     tinyint(1)  not null default 0,
			target_type    varchar(10) not null default 'file',
			folder_id      int         null,
			legal_ack      tinyint(1)  not null default 0,
			content_review_ack tinyint(1) not null default 0,
			content_review_policy_version varchar(32) null,
			content_review_ack_at datetime null,
			moderation_status varchar(10) not null default 'active',
			moderation_reason varchar(500) null,
			moderation_time   datetime     null,
			moderation_by     varchar(64)  null,
			created_at     datetime    null,
			updated_at     datetime    null,
			index idx_cloud_shares_uid (uid),
			index idx_cloud_shares_file (file_id),
			index idx_cloud_shares_moderation (moderation_status, id),
			constraint uq_cloud_shares_token unique (share_token)
		)`,
		// "Save to my drive" references — no object copy, no
		// quota. app-cloud owned from day one; refs resolve against the
		// ORIGINAL cloud_files row at read time.
		`create table if not exists cloud_refs (
			id                 bigint auto_increment primary key,
			uid                bigint       not null,
			share_id           int          not null,
			source_file_id     int          not null,
			source_uid         bigint       not null,
			source_upload_uuid varchar(64)  not null,
			name               varchar(500) not null,
			file_size          bigint       not null,
			mime_type          varchar(128) not null,
			folder_id          int          null,
			status             varchar(10)  not null default 'alive',
			created_at         datetime     null,
			updated_at         datetime     null,
			deleted_at         datetime     null,
			index ix_cloud_refs_uid (uid),
			index ix_cloud_refs_share (share_id),
			index ix_cloud_refs_source (source_file_id),
			index ix_cloud_refs_folder (uid, folder_id)
			,index ix_cloud_refs_lookup (uid, share_id, source_file_id, status)
		)`,
		// Durable outbox for the vectorize pipeline (multi-replica hardening):
		// one row per upload_uuid, claimed FOR UPDATE SKIP LOCKED,
		// stale claims requeued by the janitor. Created once, never ALTERed.
		`create table if not exists cloud_vector_tasks (
			id          bigint auto_increment primary key,
			upload_uuid varchar(64)  not null,
			uid         bigint       not null,
			status      varchar(20)  not null default 'pending',
			attempts    int          not null default 0,
			last_error  varchar(500) null,
			claimed_by  varchar(128) null,
			claimed_at  datetime     null,
			created_at  datetime     null,
			updated_at  datetime     null,
			constraint uq_cloud_vector_tasks_uuid unique (upload_uuid),
			index ix_cvt_status (status, id)
			,index ix_cvt_uid_status (uid, status)
		)`,
		// Durable AI-derivative cleanup outbox (soft delete -> vector delete retry).
		`create table if not exists cloud_ai_cleanup (
			id            bigint auto_increment primary key,
			upload_uuid   varchar(64)  not null,
			uid           bigint       not null,
			attempts      int          not null default 0,
			next_retry_at datetime     null,
			last_error    varchar(500) null,
			created_at    datetime     null,
			updated_at    datetime     null,
			constraint uq_cloud_ai_cleanup_uuid unique (upload_uuid),
			index ix_cac_due (next_retry_at, id)
		)`,
		// Small app-cloud-owned key/value table for one-time migration markers.
		`create table if not exists cloud_meta (
			k          varchar(64) not null primary key,
			v          varchar(512) not null,
			updated_at datetime null
		)`,
		// Per-file derived (HLS) storage charged to the owner's quota.
		`create table if not exists cloud_derived_usage (
			upload_uuid varchar(64) not null primary key,
			uid         bigint      not null,
			bytes       bigint      not null default 0,
			updated_at  datetime    null,
			index ix_cdu_uid (uid)
		)`,
		// Maintained usage counter (multi-replica hardening): O(1)
		// quota reads instead of a per-request SUM over cloud_files. Every
		// FileRepo mutation adjusts it in the same transaction; the daily
		// reconciler heals drift — the SUM stays the accounting authority.
		`create table if not exists cloud_quota (
			uid        bigint primary key,
			used_bytes bigint   not null default 0,
			updated_at datetime null,
			constraint cloud_quota_ibfk_1 foreign key (uid) references users (uid)
		)`,
		`create table if not exists workspaces (
			id          int auto_increment primary key,
			uid         bigint       not null,
			name        varchar(200) not null,
			description text         null,
			icon        varchar(50)  null,
			color       varchar(20)  null,
			file_count  int          default 0,
			chunk_count int          default 0,
			created_at  datetime     null,
			updated_at  datetime     null,
			deleted_at  datetime     null,
			index ix_workspaces_uid (uid),
			index ix_workspaces_active (uid, deleted_at)
		)`,
		`create table if not exists workspace_bindings (
			id                int auto_increment primary key,
			workspace_id      int          not null,
			uid               bigint       not null,
			bind_type         varchar(10)  not null,
			folder_id         int          null,
			upload_uuid       varchar(64)  null,
			include_subfolders tinyint(1)  default 1,
			created_at        datetime     null,
			index ix_wb_workspace (workspace_id),
			index ix_wb_uid (uid),
			index ix_wb_folder (folder_id),
			index ix_wb_upload_uuid (upload_uuid)
		)`,
	}
}

// toGormDSN converts mysql+aiomysql://user:pass@host:port/db
// to user:pass@tcp(host:port)/db?charset=utf8mb4&parseTime=True&loc=Local.
func toGormDSN(sqlalchemyURL string) string {
	tlsParam := ""
	if v := os.Getenv("MYSQL_TLS_MODE"); v != "" {
		tlsParam = "&tls=" + v
	}
	s := sqlalchemyURL
	for _, p := range []string{"mysql+aiomysql://", "mysql+pymysql://", "mysql://"} {
		s = strings.TrimPrefix(s, p)
	}
	atIdx := strings.LastIndex(s, "@")
	if atIdx < 0 {
		return s + "?charset=utf8mb4&parseTime=True&loc=Local" + tlsParam
	}
	userPass := s[:atIdx]
	hostDB := s[atIdx+1:]
	slashIdx := strings.Index(hostDB, "/")
	if slashIdx < 0 {
		return userPass + "@tcp(" + hostDB + ")/?charset=utf8mb4&parseTime=True&loc=Local" + tlsParam
	}
	hostPort := hostDB[:slashIdx]
	rest := hostDB[slashIdx+1:]
	if qIdx := strings.Index(rest, "?"); qIdx >= 0 {
		rest = rest[:qIdx]
	}
	return userPass + "@tcp(" + hostPort + ")/" + rest + "?charset=utf8mb4&parseTime=True&loc=Local" + tlsParam
}
