// Package db owns the app-quiz schema (CREATE TABLE IF NOT EXISTS only). The
// process-wide MySQL pool lives in internal/infra/mysql.
//
// Migration policy: CREATE TABLE IF NOT EXISTS only — never ALTER. The quiz
// tables already exist with live data (created by the Python backend via
// db/system.sql and Base.metadata.create_all); GORM AutoMigrate is
// deliberately NOT used because it issues ALTERs that could drift a shared,
// in-production schema. The DDL below mirrors db/system.sql verbatim
// (quiz_questions mirrors the historical Python ORM that created it before
// question content moved to MongoDB — the table is still joined by the
// wrong-answer notebook and export queries, so a fresh deployment needs it).
package db

import (
	"fmt"

	"gorm.io/gorm"
)

// ownedTables is the full set of tables app-quiz may touch with DDL. The
// guard test pins Migrate to exactly this list.
var ownedTables = []string{
	"quiz_sets",
	"quiz_submissions",
	"quiz_answers",
	"quiz_questions",
}

// Migrate creates the quiz schema if (and only if) it does not exist yet.
func Migrate(db *gorm.DB) error {
	for _, ddl := range schemaDDL() {
		if err := db.Exec(ddl).Error; err != nil {
			return fmt.Errorf("exec ddl: %w", err)
		}
	}
	return nil
}

func schemaDDL() []string {
	return []string{
		`create table if not exists quiz_sets (
			id                int auto_increment primary key,
			quiz_uuid         varchar(64)  not null,
			title             varchar(200) not null,
			description       text         null,
			question_count    int          null,
			type_distribution json         null,
			difficulty        varchar(20)  null,
			folder_ids        json         null,
			source_type       varchar(20)  null,
			source_pages      json         null,
			chat_session_id   varchar(64)  null,
			bvid_count        int          null,
			status            varchar(20)  null,
			error_message     text         null,
			total_score       int          null,
			passing_score     int          null,
			completed_at      datetime     null,
			share_token       varchar(32)  null,
			shared_at         datetime     null,
			share_expires_at  datetime     null,
			quality_metrics   json         null,
			created_at        datetime     null,
			updated_at        datetime     null,
			uid               bigint       null,
			constraint ix_quiz_sets_quiz_uuid unique (quiz_uuid),
			constraint uq_quiz_sets_share_token unique (share_token),
			index ix_quiz_sets_chat_session_id (chat_session_id)
		)`,
		`create table if not exists quiz_submissions (
			id                   int auto_increment primary key,
			submission_uuid      varchar(64) not null,
			quiz_uuid            varchar(64) not null,
			total_score          int         null,
			auto_score           int         null,
			manual_score         int         null,
			passing_score        int         null,
			is_complete          tinyint(1)  null,
			is_passed            tinyint(1)  null,
			correct_count        int         null,
			total_question_count int         null,
			time_spent_seconds   int         null,
			started_at           datetime    null,
			submitted_at         datetime    null,
			graded_at            datetime    null,
			uid                  bigint      null,
			constraint ix_quiz_submissions_submission_uuid unique (submission_uuid),
			index ix_quiz_submissions_quiz_uuid (quiz_uuid)
		)`,
		`create table if not exists quiz_answers (
			id                      int auto_increment primary key,
			submission_uuid         varchar(64) not null,
			question_uuid           varchar(64) not null,
			question_type           varchar(20) not null,
			user_answer             json        not null,
			user_answer_text        text        null,
			is_correct              tinyint(1)  null,
			auto_score              int         null,
			manual_score            int         null,
			final_score             int         null,
			correct_answer_snapshot json        not null,
			matched_keywords        json        null,
			keyword_match_rate      float       null,
			grading_detail          json        null,
			submitted_at            datetime    null,
			graded_at               datetime    null,
			index ix_quiz_answers_question_uuid (question_uuid),
			index ix_quiz_answers_submission_uuid (submission_uuid)
		)`,
		// Legacy mirror of question content (pre-MongoDB layout). Nothing
		// writes it anymore; kept so the wrong-answer notebook and export
		// joins keep working against historical rows.
		`create table if not exists quiz_questions (
			id             int auto_increment primary key,
			quiz_uuid      varchar(64) not null,
			question_uuid  varchar(64) not null,
			bvid           varchar(20) null,
			chunk_id       varchar(20) null,
			source_segment text        null,
			question_type  varchar(20) not null,
			difficulty     varchar(20) null default 'medium',
			question_text  text        not null,
			options        json        null,
			correct_answer json        not null,
			explanation    text        null,
			keywords       json        null,
			answer_template text       null,
			scoring_rubric json        null,
			model_answer   text        null,
			metadata_extra json        null,
			is_valid       tinyint(1)  null default 1,
			invalid_reason text        null,
			created_at     datetime    null,
			constraint uq_quiz_questions_question_uuid unique (question_uuid),
			index ix_quiz_questions_quiz_uuid (quiz_uuid)
		)`,
		
	}
}

// SchemaDDL returns a copy of the CREATE-only statements Migrate executes.
// Exposed for schema guard tests and operational introspection.
func SchemaDDL() []string { return append([]string(nil), schemaDDL()...) }

// OwnedTables returns a copy of the tables this package owns (app-quiz).
func OwnedTables() []string { return append([]string(nil), ownedTables...) }
