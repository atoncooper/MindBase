// admin_audit ledger: every console operation (login / logout /
// change_password / ban / unban / approve) lands here — the moderation writes
// apppend inside the moderation transaction, the auth flows append directly.
package repo

import (
	"errors"
	"time"

	"app-admin/internal/infra/mysql"
	"app-admin/internal/model"
)

// RecordAudit appends one ledger row. Failures surface to the caller instead
// of being swallowed: an audit gap on a moderation write is unacceptable.
func RecordAudit(adminName, action, targetType, targetID, detail string) error {
	return RecordAuditWithIP("", adminName, action, targetType, targetID, detail)
}

// RecordAuditWithIP records the address resolved at the trusted HTTP boundary.
func RecordAuditWithIP(ip, adminName, action, targetType, targetID, detail string) error {
	if mysql.DB == nil {
		return errors.New("admin database not initialized")
	}
	a := &model.AdminAudit{
		AdminName:  adminName,
		Action:     action,
		TargetType: strPtr(targetType),
		TargetID:   strPtr(targetID),
		Detail:     strPtr(truncate(detail, 500)),
		ClientIP:   strPtr(truncate(ip, 64)),
		CreatedAt:  ptrToday(time.Now()),
	}
	return mysql.DB.Create(a).Error
}

// HasAuditDetail reports whether the ledger already holds an entry for
// (adminName, action) whose detail contains substring. The login flow uses it
// to tell a repeat device / address from a first sighting. Callers pass literal
// fragments (no wildcard characters), so no LIKE escaping is needed.
func HasAuditDetail(adminName, action, substring string) (bool, error) {
	if mysql.DB == nil {
		return false, errors.New("admin database not initialized")
	}
	var n int64
	err := mysql.DB.Model(&model.AdminAudit{}).
		Where("admin_name = ? AND action = ? AND detail LIKE ?", adminName, action, "%"+substring+"%").
		Count(&n).Error
	return n > 0, err
}

// AuditItem is one row for the /api/audit list.
type AuditItem struct {
	ID         int64
	AdminName  string
	Action     string
	TargetType *string
	TargetID   *string
	Detail     *string
	ClientIP   *string
	CreatedAt  *time.Time
}

// ListAudits pages the ledger newest-first, optionally filtered by action
// (exact) and admin name (exact). Returns one page plus the total.
func ListAudits(action, admin string, limit, offset int) ([]AuditItem, int64, error) {
	where := " WHERE 1=1"
	var args []any
	if action != "" {
		where += " AND action = ?"
		args = append(args, action)
	}
	if admin != "" {
		where += " AND admin_name = ?"
		args = append(args, admin)
	}

	var total int64
	if err := mysql.DB.Raw("SELECT COUNT(*) FROM admin_audit"+where, args...).Scan(&total).Error; err != nil {
		return nil, 0, err
	}

	rows, err := mysql.DB.Raw(
		"SELECT id, admin_name, action, target_type, target_id, detail, client_ip, created_at "+
			"FROM admin_audit"+where+" ORDER BY id DESC LIMIT ? OFFSET ?",
		append(append([]any{}, args...), limit, offset)...).Rows()
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()

	var items []AuditItem
	for rows.Next() {
		var it AuditItem
		if err := mysql.DB.ScanRows(rows, &it); err != nil {
			return nil, 0, err
		}
		items = append(items, it)
	}
	return items, total, rows.Err()
}

func ptrToday(t time.Time) *time.Time { return &t }
