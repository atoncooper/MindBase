package tests

import (
	"net/http"
	"strings"
	"testing"

	"app-admin/internal/config"
	"app-admin/internal/infra/mysql"
	"app-admin/internal/model"
)

func TestAuditIPUsesTrustedRequestContext(t *testing.T) {
	cfg := &config.Config{}
	cfg.Security.TrustedProxies = []string{"10.0.0.0/8"}
	e := newSecurityTestEnv(t, cfg)
	peer := "10.0.0.2:1234"
	headers := map[string]string{"X-Forwarded-For": "203.0.113.99, 198.51.100.42"}
	token := mustLogin(t, e, peer, headers)
	cookie := "admin_session=" + token
	w := secDo(e, http.MethodPatch, "/api/me/profile", `{"displayName":"测试"}`, peer, headers, cookie)
	if w.Code != http.StatusOK {
		t.Fatalf("profile: %d %s", w.Code, w.Body.String())
	}
	w = secDo(e, http.MethodPost, "/api/console/users", `{"username":"audit-viewer","mode":"password","password":"Viewer-Pass-123"}`, peer, headers, cookie)
	if w.Code != http.StatusOK {
		t.Fatalf("create user: %d %s", w.Code, w.Body.String())
	}
	for _, action := range []string{"login", "profile_update", "account_create"} {
		var audit model.AdminAudit
		if err := mysql.DB.Where("action = ?", action).Order("id desc").First(&audit).Error; err != nil {
			t.Fatalf("audit %s: %v", action, err)
		}
		if audit.ClientIP == nil || *audit.ClientIP != "198.51.100.42" {
			t.Fatalf("audit %s client IP = %v", action, audit.ClientIP)
		}
	}
	w = secDo(e, http.MethodGet, "/api/audit", "", peer, headers, cookie)
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"clientIp":"198.51.100.42"`) {
		t.Fatalf("audit API: %d %s", w.Code, w.Body.String())
	}
}

func TestAuditIPIgnoresUntrustedForwardedHeader(t *testing.T) {
	e := newSecurityTestEnv(t, nil)
	peer := "198.51.100.15:1234"
	headers := map[string]string{"X-Forwarded-For": "203.0.113.20"}
	token := mustLogin(t, e, peer, headers)
	w := secDo(e, http.MethodPatch, "/api/me/profile", `{"location":"北京"}`, peer, headers, "admin_session="+token)
	if w.Code != http.StatusOK {
		t.Fatalf("update profile: %d %s", w.Code, w.Body.String())
	}
	var row model.AdminAudit
	if err := mysql.DB.Where("action = ?", "profile_update").First(&row).Error; err != nil {
		t.Fatal(err)
	}
	if row.ClientIP == nil || *row.ClientIP != "198.51.100.15" {
		t.Fatalf("forwarded header trusted: %v", row.ClientIP)
	}
}

func TestPasswordChangeRevokesOtherSessions(t *testing.T) {
	e := newSecurityTestEnv(t, nil)
	peer := "198.51.100.15:1234"
	current := mustLogin(t, e, peer, nil)
	other := mustLogin(t, e, peer, nil)
	w := secDo(e, http.MethodPost, "/api/me/password", `{"oldPassword":"app-admin","newPassword":"weakpassword"}`, peer, nil, "admin_session="+current)
	if w.Code != http.StatusBadRequest {
		t.Fatalf("weak password: %d %s", w.Code, w.Body.String())
	}
	w = secDo(e, http.MethodPost, "/api/me/password", `{"oldPassword":"app-admin","newPassword":"Strong-Password-123"}`, peer, nil, "admin_session="+current)
	if w.Code != http.StatusOK {
		t.Fatalf("change password: %d %s", w.Code, w.Body.String())
	}
	if w := getMe(e, peer, nil, current); w.Code != http.StatusOK {
		t.Fatalf("current session: %d", w.Code)
	}
	if w := getMe(e, peer, nil, other); w.Code != http.StatusUnauthorized {
		t.Fatalf("other session: %d", w.Code)
	}
	var audit model.AdminAudit
	if err := mysql.DB.Where("action = ?", "change_password").First(&audit).Error; err != nil || audit.ClientIP == nil || *audit.ClientIP != "198.51.100.15" {
		t.Fatalf("password audit: %+v %v", audit, err)
	}
}

func TestPasswordChangeRollsBackWhenAuditFails(t *testing.T) {
	e := newSecurityTestEnv(t, nil)
	peer := "198.51.100.15:1234"
	current := mustLogin(t, e, peer, nil)
	other := mustLogin(t, e, peer, nil)
	if err := mysql.DB.Migrator().DropTable(&model.AdminAudit{}); err != nil {
		t.Fatal(err)
	}
	w := secDo(e, http.MethodPost, "/api/me/password", `{"oldPassword":"app-admin","newPassword":"Strong-Password-123"}`, peer, nil, "admin_session="+current)
	if w.Code != http.StatusInternalServerError {
		t.Fatalf("audit failure: %d %s", w.Code, w.Body.String())
	}
	if w := getMe(e, peer, nil, other); w.Code != http.StatusOK {
		t.Fatalf("other session lost on rollback: %d", w.Code)
	}
	if code, _ := loginAttempt(e, peer, nil); code != http.StatusOK {
		t.Fatalf("original password was changed on rollback: %d", code)
	}
}
