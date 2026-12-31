package tests

// Enterprise account lifecycle continued: password-mode create, email
// uniqueness, login rejections (disabled / invited / locked), the 5-failure
// 15-minute lockout + admin unlock, profile PATCH, status enable/disable with
// session revocation, revoke-all-sessions, self/last-admin guards and the
// password policy. Black-box HTTP unless a service rule needs a direct seam.

import (
	"errors"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"app-admin/internal/dto"
	"app-admin/internal/infra/mysql"
	"app-admin/internal/model"
	"app-admin/internal/repo"
	"app-admin/internal/service"
)

// createPasswordUser creates an ACTIVE account via the HTTP API and returns its id.
func createPasswordUser(t *testing.T, env *payTestEnv, username, password, role, extra string) int64 {
	t.Helper()
	body := fmt.Sprintf(`{"username":%q,"mode":"password","password":%q,"role":%q%s}`, username, password, role, extra)
	w := env.do(t, http.MethodPost, "/api/console/users", body)
	if w.Code != http.StatusOK {
		t.Fatalf("create %s: %d %s", username, w.Code, w.Body.String())
	}
	var created dto.ConsoleUserCreated
	decodeJSON(t, w.Body.String(), &created)
	if created.Status != model.AdminStatusActive || created.ActivationPath != "" {
		t.Fatalf("password-mode create response: %s", w.Body.String())
	}
	return created.ID
}

func TestPasswordModeCreateAndEmailUniqueness(t *testing.T) {
	env := newAccountEnv(t)

	id := createPasswordUser(t, env, "pw-user", "Pw-User-Pass-1", "viewer", `,"email":"pw@example.com","displayName":"密码用户"`)

	// mustChangePassword is forced; the login itself succeeds.
	cookie := loginAs(t, env.engine, "pw-user", "Pw-User-Pass-1")
	w := apiDo(env.engine, http.MethodGet, "/api/me", "", cookie)
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"mustChangePassword":true`) {
		t.Fatalf("password-mode first login must require a change: %d %s", w.Code, w.Body.String())
	}
	var row model.AdminUser
	if err := mysql.DB.First(&row, id).Error; err != nil {
		t.Fatalf("load password user: %v", err)
	}
	if row.Email == nil || *row.Email != "pw@example.com" || row.DisplayName != "密码用户" {
		t.Fatalf("password user profile: %+v", row)
	}

	// Email uniqueness is case-insensitive at the pre-check (409).
	w = env.do(t, http.MethodPost, "/api/console/users",
		`{"username":"dup-email","mode":"password","password":"Dup-Email-Pass-1","email":"PW@example.com"}`)
	if w.Code != http.StatusConflict || !strings.Contains(w.Body.String(), "邮箱已被使用") {
		t.Fatalf("duplicate email: %d %s", w.Code, w.Body.String())
	}
	// Invalid email format -> 400.
	for _, email := range []string{"not-an-email", "a@b", "@example.com", "a@@example.com"} {
		w = env.do(t, http.MethodPost, "/api/console/users",
			fmt.Sprintf(`{"username":"bad-email-%d","mode":"password","password":"Bad-Email-Pass-1","email":%q}`, len(email), email))
		if w.Code != http.StatusBadRequest {
			t.Fatalf("invalid email %q: %d %s", email, w.Code, w.Body.String())
		}
	}
	// The literal same username is still a 409 (username error wins pre-check).
	if w := env.do(t, http.MethodPost, "/api/console/users",
		`{"username":"pw-user","mode":"password","password":"Pw-User-Pass-2"}`); w.Code != http.StatusConflict {
		t.Fatalf("duplicate username: %d %s", w.Code, w.Body.String())
	}
}

func TestLoginLifecycleRejectionsAndLockout(t *testing.T) {
	env := newAccountEnv(t)

	// Invited account cannot log in until activated.
	if w := env.do(t, http.MethodPost, "/api/console/users",
		`{"username":"invited-user","mode":"invite"}`); w.Code != http.StatusOK {
		t.Fatalf("create invited: %d %s", w.Code, w.Body.String())
	}
	w := apiDo(env.engine, http.MethodPost, "/api/login",
		`{"username":"invited-user","password":"Whatever-Pass-1"}`, nil)
	if w.Code != http.StatusForbidden || !strings.Contains(w.Body.String(), "账户未激活") {
		t.Fatalf("invited login must be 403 with activation hint: %d %s", w.Code, w.Body.String())
	}

	// Disabled account cannot log in; disabling drops live sessions.
	disabledID := createPasswordUser(t, env, "disabled-user", "Disabled-Pass-1", "viewer", "")
	disabledCookie := loginAs(t, env.engine, "disabled-user", "Disabled-Pass-1")
	if w := env.do(t, http.MethodPost, fmt.Sprintf("/api/console/users/%d/status", disabledID),
		`{"status":"disabled","reason":"组织调整"}`); w.Code != http.StatusOK {
		t.Fatalf("disable user: %d %s", w.Code, w.Body.String())
	}
	w = apiDo(env.engine, http.MethodPost, "/api/login",
		`{"username":"disabled-user","password":"Disabled-Pass-1"}`, nil)
	if w.Code != http.StatusForbidden || !strings.Contains(w.Body.String(), "账户已停用") {
		t.Fatalf("disabled login must be 403: %d %s", w.Code, w.Body.String())
	}
	if w := apiDo(env.engine, http.MethodGet, "/api/me", "", disabledCookie); w.Code != http.StatusUnauthorized {
		t.Fatalf("disable must revoke existing sessions, got %d", w.Code)
	}
	// Re-enable restores login.
	if w := env.do(t, http.MethodPost, fmt.Sprintf("/api/console/users/%d/status", disabledID),
		`{"status":"active"}`); w.Code != http.StatusOK {
		t.Fatalf("enable user: %d %s", w.Code, w.Body.String())
	}
	loginAs(t, env.engine, "disabled-user", "Disabled-Pass-1")

	// Attempts from one source must not lock out the account globally.
	lockedID := createPasswordUser(t, env, "lock-user", "Lock-User-Pass-1", "viewer", "")
	for i := 0; i < 5; i++ {
		w = secDo(env.engine, http.MethodPost, "/api/login", `{"username":"lock-user","password":"Wrong-Pass-000"}`, "198.51.100.10:1234", nil, "")
		if w.Code != http.StatusUnauthorized {
			t.Fatalf("attempt %d: %d %s", i+1, w.Code, w.Body.String())
		}
		if i == 2 && !strings.Contains(w.Body.String(), "再失败 2 次") || i == 3 && !strings.Contains(w.Body.String(), "再失败 1 次") || i == 4 && !strings.Contains(w.Body.String(), "当前网络登录已暂时限制") {
			t.Fatalf("attempt %d: unexpected message %s", i+1, w.Body.String())
		}
	}
	w = secDo(env.engine, http.MethodPost, "/api/login", `{"username":"lock-user","password":"Lock-User-Pass-1"}`, "198.51.100.10:1234", nil, "")
	if w.Code != http.StatusTooManyRequests {
		t.Fatalf("same source must be throttled: %d %s", w.Code, w.Body.String())
	}
	// Exhaust the old global account budget from different IPs.
	for i := 11; i < 22; i++ {
		w = secDo(env.engine, http.MethodPost, "/api/login", `{"username":"lock-user","password":"Wrong-Pass-000"}`, fmt.Sprintf("198.51.100.%d:1234", i), nil, "")
		if w.Code != http.StatusUnauthorized {
			t.Fatalf("distributed attempt %d: %d %s", i, w.Code, w.Body.String())
		}
	}
	// A legacy database lock also cannot prevent a legitimate login.
	if err := repo.LockAccount(lockedID, time.Now().Add(time.Minute)); err != nil {
		t.Fatal(err)
	}
	w = secDo(env.engine, http.MethodPost, "/api/login", `{"username":"lock-user","password":"Lock-User-Pass-1"}`, "198.51.100.100:1234", nil, "")
	if w.Code != http.StatusOK {
		t.Fatalf("legitimate source must succeed: %d %s", w.Code, w.Body.String())
	}
	var afterUnlock model.AdminUser
	if err := mysql.DB.First(&afterUnlock, lockedID).Error; err != nil {
		t.Fatal(err)
	}
	if afterUnlock.FailedLogins != 0 || afterUnlock.LockedUntil != nil {
		t.Fatalf("successful login must clear legacy lock: %+v", afterUnlock)
	}

	// Audit trail for the lifecycle transitions.
	for _, action := range []string{"account_disable", "account_enable"} {
		var n int64
		if err := mysql.DB.Model(&model.AdminAudit{}).Where("action = ?", action).Count(&n).Error; err != nil || n == 0 {
			t.Fatalf("expected audit %s, got %d err=%v", action, n, err)
		}
	}
}

func TestProfilePatchAndGuardRails(t *testing.T) {
	env := newAccountEnv(t)
	id := createPasswordUser(t, env, "patch-user", "Patch-User-Pass-1", "viewer", "")

	w := env.do(t, http.MethodPatch, fmt.Sprintf("/api/console/users/%d", id),
		`{"displayName":"改后名称","phone":"13800000000","department":"研发","title":"工程师","remark":"备注"}`)
	if w.Code != http.StatusOK || w.Body.String() != `{"ok":true}` {
		t.Fatalf("patch profile: %d %s", w.Code, w.Body.String())
	}
	var row model.AdminUser
	if err := mysql.DB.First(&row, id).Error; err != nil {
		t.Fatalf("load patched user: %v", err)
	}
	if row.DisplayName != "改后名称" || row.Phone != "13800000000" || row.Department != "研发" ||
		row.Title != "工程师" || row.Remark != "备注" {
		t.Fatalf("patched fields: %+v", row)
	}
	// Invalid profile values -> 400.
	for _, body := range []string{
		`{"displayName":"` + strings.Repeat("名", 65) + `"}`,
		`{"phone":"` + strings.Repeat("1", 33) + `"}`,
		`{"email":"broken"}`,
	} {
		if w := env.do(t, http.MethodPatch, fmt.Sprintf("/api/console/users/%d", id), body); w.Code != http.StatusBadRequest {
			t.Fatalf("invalid patch %q: %d %s", body, w.Code, w.Body.String())
		}
	}

	// The acting admin cannot change their own role / disable / delete self.
	adminID := accountIDByUsername(t, env, "admin")
	if w := env.do(t, http.MethodPatch, fmt.Sprintf("/api/console/users/%d", adminID),
		`{"role":"viewer"}`); w.Code != http.StatusBadRequest || !strings.Contains(w.Body.String(), "不能修改自己的角色") {
		t.Fatalf("self role change: %d %s", w.Code, w.Body.String())
	}
	if w := env.do(t, http.MethodPost, fmt.Sprintf("/api/console/users/%d/status", adminID),
		`{"status":"disabled"}`); w.Code != http.StatusBadRequest || !strings.Contains(w.Body.String(), "不能停用自己的账户") {
		t.Fatalf("self disable: %d %s", w.Code, w.Body.String())
	}
	if w := env.do(t, http.MethodDelete, fmt.Sprintf("/api/console/users/%d", adminID), ""); w.Code != http.StatusBadRequest ||
		!strings.Contains(w.Body.String(), "不能删除自己的账户") {
		t.Fatalf("self delete: %d %s", w.Code, w.Body.String())
	}
	// Invalid status value -> 400.
	if w := env.do(t, http.MethodPost, fmt.Sprintf("/api/console/users/%d/status", id),
		`{"status":"suspended"}`); w.Code != http.StatusBadRequest {
		t.Fatalf("invalid status: %d %s", w.Code, w.Body.String())
	}
	// Unknown account -> 404.
	if w := env.do(t, http.MethodPatch, "/api/console/users/999999", `{"displayName":"x"}`); w.Code != http.StatusNotFound {
		t.Fatalf("patch unknown: %d %s", w.Code, w.Body.String())
	}
}

func TestStatusSessionsAndInviteRotationGuards(t *testing.T) {
	env := newAccountEnv(t)
	id := createPasswordUser(t, env, "session-user", "Session-User-Pass-1", "viewer", "")

	// Two live sessions; revoke-all kills both.
	first := loginAs(t, env.engine, "session-user", "Session-User-Pass-1")
	second := loginAs(t, env.engine, "session-user", "Session-User-Pass-1")
	if w := env.do(t, http.MethodPost, fmt.Sprintf("/api/console/users/%d/sessions", id), ""); w.Code != http.StatusOK {
		t.Fatalf("revoke sessions: %d %s", w.Code, w.Body.String())
	}
	for _, cookie := range []map[string]string{first, second} {
		if w := apiDo(env.engine, http.MethodGet, "/api/me", "", cookie); w.Code != http.StatusUnauthorized {
			t.Fatalf("revoked session must be 401, got %d", w.Code)
		}
	}

	// Invite rotation for an ACTIVE account keeps it active but mints a link.
	w := env.do(t, http.MethodPost, fmt.Sprintf("/api/console/users/%d/invite", id), "")
	if w.Code != http.StatusOK {
		t.Fatalf("invite active account: %d %s", w.Code, w.Body.String())
	}
	var rotated dto.ConsoleUserCreated
	decodeJSON(t, w.Body.String(), &rotated)
	if rotated.Status != model.AdminStatusActive || rotated.ActivationPath == "" {
		t.Fatalf("active invite rotation response: %s", w.Body.String())
	}
	// A disabled account cannot be invited (re-enable first).
	if w := env.do(t, http.MethodPost, fmt.Sprintf("/api/console/users/%d/status", id),
		`{"status":"disabled"}`); w.Code != http.StatusOK {
		t.Fatalf("disable: %d %s", w.Code, w.Body.String())
	}
	if w := env.do(t, http.MethodPost, fmt.Sprintf("/api/console/users/%d/invite", id), ""); w.Code != http.StatusBadRequest ||
		!strings.Contains(w.Body.String(), "账户已停用") {
		t.Fatalf("invite disabled account: %d %s", w.Code, w.Body.String())
	}
	// Invited accounts cannot be force-activated through the status endpoint.
	invitedID := func() int64 {
		if w := env.do(t, http.MethodPost, "/api/console/users", `{"username":"status-invited","mode":"invite"}`); w.Code != http.StatusOK {
			t.Fatalf("create invited: %d %s", w.Code, w.Body.String())
		}
		return accountIDByUsername(t, env, "status-invited")
	}()
	if w := env.do(t, http.MethodPost, fmt.Sprintf("/api/console/users/%d/status", invitedID),
		`{"status":"active"}`); w.Code != http.StatusBadRequest || !strings.Contains(w.Body.String(), "激活链接") {
		t.Fatalf("force-activate invited: %d %s", w.Code, w.Body.String())
	}
}

// Last-admin guards need a single-admin database, so they are exercised at the
// service seam (the HTTP actor is always an admin, making the last-admin branch
// unreachable through the routes in a fresh test DB).
func TestServiceLastAdminAndOwnRoleGuards(t *testing.T) {
	setupConsoleTestDB(t)
	admin := seedConsoleUser(t, "root-admin", "Root-Pass-123", repo.RoleAdmin)
	svc := service.NewConsoleUserService()

	if err := svc.Delete(999, "operator", admin.ID); !errors.Is(err, service.ErrLastAdmin) {
		t.Fatalf("delete last admin: got %v, want ErrLastAdmin", err)
	}
	if err := svc.SetStatus("operator", 999, admin.ID, "disabled", "cleanup"); !errors.Is(err, service.ErrLastAdmin) {
		t.Fatalf("disable last admin: got %v, want ErrLastAdmin", err)
	}
	viewer := repo.RoleViewer
	if err := svc.Update("operator", 999, admin.ID, dto.ConsoleUserUpdateRequest{Role: &viewer}); !errors.Is(err, service.ErrLastAdmin) {
		t.Fatalf("demote last admin: got %v, want ErrLastAdmin", err)
	}
	if err := svc.Update("operator", admin.ID, admin.ID, dto.ConsoleUserUpdateRequest{Role: &viewer}); !errors.Is(err, service.ErrCannotChangeOwnRole) {
		t.Fatalf("own role change: got %v, want ErrCannotChangeOwnRole", err)
	}
	if err := svc.SetStatus("operator", admin.ID, admin.ID, "disabled", ""); !errors.Is(err, service.ErrCannotDisableSelf) {
		t.Fatalf("self disable: got %v, want ErrCannotDisableSelf", err)
	}
	// With a second active admin the demotion is allowed.
	other := seedConsoleUser(t, "second-admin", "Second-Pass-1", repo.RoleAdmin)
	if err := svc.Update("operator", other.ID, admin.ID, dto.ConsoleUserUpdateRequest{Role: &viewer}); err != nil {
		t.Fatalf("demote admin with a second active admin: %v", err)
	}
}

func TestPasswordPolicy(t *testing.T) {
	cases := []struct {
		username, password string
		want               error
	}{
		{"policy-user", "Short-1", service.ErrPasswordLength},
		{"policy-user", strings.Repeat("Aa1!", 19), service.ErrPasswordLength},
		{"policy-user", "alllowercase", service.ErrPasswordClasses},
		{"policy-user", "ALLUPPERCASE", service.ErrPasswordClasses},
		{"policy-user", "Policy-User", service.ErrPasswordSameAsUser},
		{"policy-user", "Policy-User-9", nil},
		{"policy-user", "policy-user", service.ErrPasswordSameAsUser},
	}
	for _, tc := range cases {
		if err := service.ValidatePasswordPolicy(tc.username, tc.password); !errors.Is(err, tc.want) {
			t.Fatalf("policy %q: got %v, want %v", tc.password, err, tc.want)
		}
	}
}
