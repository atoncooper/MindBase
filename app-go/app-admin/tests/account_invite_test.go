package tests

// Enterprise console-account lifecycle + public activation tests: invite create
// + activate + login, one-time/expired tokens, disabled/invited/locked login
// rejection, failure lockout + admin unlock, email uniqueness, profile PATCH,
// self / last-admin guards, status + session revocation and invite rotation.
// Black box: httptest against router.New with in-memory SQLite.

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"app-admin/internal/dto"
	"app-admin/internal/infra/mysql"
	"app-admin/internal/model"
)

// newAccountEnv builds the console with payments disabled (account management
// must be independent of app_pay) and logs in as the seeded admin.
func newAccountEnv(t *testing.T) *payTestEnv {
	t.Helper()
	return newPayTestEnv(t, payTestOptions{payDisabled: true})
}

// activationToken extracts the one-time token from an activationPath.
func activationToken(t *testing.T, path string) string {
	t.Helper()
	const prefix = "/activate?token="
	if !strings.HasPrefix(path, prefix) {
		t.Fatalf("activationPath %q does not start with %q", path, prefix)
	}
	return strings.TrimPrefix(path, prefix)
}

// activatePost performs the public activation POST (no cookie, no device gate).
func activatePost(e http.Handler, token, password string) *httptest.ResponseRecorder {
	body := fmt.Sprintf(`{"token":%q,"password":%q}`, token, password)
	return apiDo(e, http.MethodPost, "/api/activate", body, nil)
}

// accountIDByUsername looks the id up in the console list.
func accountIDByUsername(t *testing.T, env *payTestEnv, username string) int64 {
	t.Helper()
	w := env.do(t, http.MethodGet, "/api/console/users", "")
	if w.Code != http.StatusOK {
		t.Fatalf("list users: %d %s", w.Code, w.Body.String())
	}
	var list dto.ConsoleUserList
	decodeJSON(t, w.Body.String(), &list)
	for _, item := range list.Items {
		if item.Username == username {
			return item.ID
		}
	}
	t.Fatalf("account %q not found in list: %s", username, w.Body.String())
	return 0
}

func TestInviteCreateActivateLoginFlow(t *testing.T) {
	env := newAccountEnv(t)

	w := env.do(t, http.MethodPost, "/api/console/users",
		`{"username":"invitee","displayName":"邀请用户","email":"invitee@example.com","department":"平台","title":"运营","mode":"invite","remark":"首批"}`)
	if w.Code != http.StatusOK {
		t.Fatalf("invite create: %d %s", w.Code, w.Body.String())
	}
	var created dto.ConsoleUserCreated
	decodeJSON(t, w.Body.String(), &created)
	if created.ID <= 0 || created.Username != "invitee" || created.Role != "viewer" ||
		created.Status != model.AdminStatusInvited || created.ActivationPath == "" || created.ExpiresAt == nil {
		t.Fatalf("invite create response: %s", w.Body.String())
	}
	token := activationToken(t, created.ActivationPath)

	// Persisted state: invited + random unusable password + hashed token only.
	var row model.AdminUser
	if err := mysql.DB.First(&row, created.ID).Error; err != nil {
		t.Fatalf("load invited account: %v", err)
	}
	if row.Status != model.AdminStatusInvited || !row.MustChangePassword {
		t.Fatalf("invited row state: %+v", row)
	}
	if row.PasswordHash == "" {
		t.Fatal("invited account must carry a random bcrypt placeholder hash")
	}
	var invite model.AdminInvite
	if err := mysql.DB.Where("admin_user_id = ?", created.ID).First(&invite).Error; err != nil {
		t.Fatalf("load invite: %v", err)
	}
	if invite.TokenHash == token || len(invite.TokenHash) != 64 || invite.UsedAt != nil {
		t.Fatalf("invite must store only the sha256 hex digest: %+v", invite)
	}
	if invite.CreatedAt == nil || invite.ExpiresAt.Sub(*invite.CreatedAt) < 71*time.Hour ||
		invite.ExpiresAt.Sub(*invite.CreatedAt) > 73*time.Hour {
		t.Fatalf("invite expiry must be ~72h, got %+v", invite)
	}

	// List exposes the enterprise fields and the pending invitation.
	var list dto.ConsoleUserList
	w = env.do(t, http.MethodGet, "/api/console/users", "")
	decodeJSON(t, w.Body.String(), &list)
	var item *dto.ConsoleUserItem
	for i := range list.Items {
		if list.Items[i].Username == "invitee" {
			item = &list.Items[i]
		}
	}
	if item == nil {
		t.Fatalf("invited account missing from list: %s", w.Body.String())
	}
	if item.DisplayName != "邀请用户" || item.Email != "invitee@example.com" || item.Department != "平台" ||
		item.Title != "运营" || item.Remark != "首批" || item.CreatedBy != "admin" ||
		item.Status != model.AdminStatusInvited || item.InvitePending == nil || !*item.InvitePending ||
		item.InviteExpiresAt == nil {
		t.Fatalf("invited list item shape: %+v", *item)
	}

	// Public GET resolves the token without a session.
	w = apiDo(env.engine, http.MethodGet, "/api/activate?token="+token, "", nil)
	if w.Code != http.StatusOK {
		t.Fatalf("activate info: %d %s", w.Code, w.Body.String())
	}
	var info dto.ActivationInfo
	decodeJSON(t, w.Body.String(), &info)
	if info.Username != "invitee" || info.Email != "invitee@example.com" || info.Role != "viewer" || info.ExpiresAt == "" {
		t.Fatalf("activate info body: %s", w.Body.String())
	}

	// Weak password rejected by the policy (400) and the token stays usable.
	if w := activatePost(env.engine, token, "short"); w.Code != http.StatusBadRequest {
		t.Fatalf("weak activation password: %d %s", w.Code, w.Body.String())
	}
	if w := activatePost(env.engine, token, "Invitee-Pass-1"); w.Code != http.StatusOK ||
		w.Body.String() != `{"ok":true}` {
		t.Fatalf("activate: %d %s", w.Code, w.Body.String())
	}

	// The token is single use: info + activate now answer 410.
	if w := apiDo(env.engine, http.MethodGet, "/api/activate?token="+token, "", nil); w.Code != http.StatusGone {
		t.Fatalf("used token info: %d %s", w.Code, w.Body.String())
	}
	if w := activatePost(env.engine, token, "Invitee-Pass-2"); w.Code != http.StatusGone {
		t.Fatalf("used token activate: %d %s", w.Code, w.Body.String())
	}

	// Activated account can log in; activation cleared mustChangePassword.
	if err := mysql.DB.First(&row, created.ID).Error; err != nil {
		t.Fatalf("reload activated account: %v", err)
	}
	if row.Status != model.AdminStatusActive || row.MustChangePassword || row.PasswordUpdatedAt == nil {
		t.Fatalf("activated row state: %+v", row)
	}
	if err := mysql.DB.First(&invite, invite.ID).Error; err != nil {
		t.Fatalf("reload invite: %v", err)
	}
	if invite.UsedAt == nil {
		t.Fatal("activation must consume the invite (used_at)")
	}
	cookie := loginAs(t, env.engine, "invitee", "Invitee-Pass-1")
	if w := apiDo(env.engine, http.MethodGet, "/api/me", "", cookie); w.Code != http.StatusOK {
		t.Fatalf("activated login /me: %d", w.Code)
	}

	// Audit trail: create + activate with account_* actions.
	for _, action := range []string{"account_create", "account_activate"} {
		var n int64
		if err := mysql.DB.Model(&model.AdminAudit{}).Where("action = ?", action).Count(&n).Error; err != nil || n != 1 {
			t.Fatalf("audit %s count = %d err=%v", action, n, err)
		}
	}
}

func TestActivationTokenExpiredAndRotated(t *testing.T) {
	env := newAccountEnv(t)

	create := func(username string) string {
		w := env.do(t, http.MethodPost, "/api/console/users",
			fmt.Sprintf(`{"username":%q,"mode":"invite"}`, username))
		if w.Code != http.StatusOK {
			t.Fatalf("create %s: %d %s", username, w.Code, w.Body.String())
		}
		var created dto.ConsoleUserCreated
		decodeJSON(t, w.Body.String(), &created)
		return activationToken(t, created.ActivationPath)
	}

	// Expired token -> 410 on both endpoints.
	expired := create("expired-user")
	var invite model.AdminInvite
	if err := mysql.DB.Order("id DESC").First(&invite).Error; err != nil {
		t.Fatalf("load invite: %v", err)
	}
	if err := mysql.DB.Model(&model.AdminInvite{}).Where("id = ?", invite.ID).
		Update("expires_at", time.Now().Add(-time.Minute)).Error; err != nil {
		t.Fatalf("expire invite: %v", err)
	}
	if w := apiDo(env.engine, http.MethodGet, "/api/activate?token="+expired, "", nil); w.Code != http.StatusGone ||
		!strings.Contains(w.Body.String(), "过期") {
		t.Fatalf("expired token info: %d %s", w.Code, w.Body.String())
	}
	if w := activatePost(env.engine, expired, "Expired-Pass-1"); w.Code != http.StatusGone {
		t.Fatalf("expired token activate: %d %s", w.Code, w.Body.String())
	}

	// Rotation: a fresh invite invalidates the previous outstanding link.
	oldToken := create("rotate-user")
	id := accountIDByUsername(t, env, "rotate-user")
	w := env.do(t, http.MethodPost, fmt.Sprintf("/api/console/users/%d/invite", id), "")
	if w.Code != http.StatusOK {
		t.Fatalf("rotate invite: %d %s", w.Code, w.Body.String())
	}
	var rotated dto.ConsoleUserCreated
	decodeJSON(t, w.Body.String(), &rotated)
	newToken := activationToken(t, rotated.ActivationPath)
	if newToken == oldToken {
		t.Fatal("rotation must mint a new token")
	}
	if w := apiDo(env.engine, http.MethodGet, "/api/activate?token="+oldToken, "", nil); w.Code != http.StatusBadRequest {
		t.Fatalf("rotated-away token must be invalid (400), got %d %s", w.Code, w.Body.String())
	}
	if w := apiDo(env.engine, http.MethodGet, "/api/activate?token="+newToken, "", nil); w.Code != http.StatusOK {
		t.Fatalf("fresh token must resolve: %d %s", w.Code, w.Body.String())
	}
	// Unknown / empty tokens are 400.
	for _, token := range []string{"", "deadbeef"} {
		if w := apiDo(env.engine, http.MethodGet, "/api/activate?token="+token, "", nil); w.Code != http.StatusBadRequest {
			t.Fatalf("invalid token %q: %d %s", token, w.Code, w.Body.String())
		}
	}
}
