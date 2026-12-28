package tests

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"image"
	"image/png"
	"net/http"
	"strconv"
	"strings"
	"testing"

	"app-admin/internal/infra/mysql"
	"app-admin/internal/model"
)

func TestOwnProfile(t *testing.T) {
	env := newProductEnv(t)
	if w := apiDo(env.engine, http.MethodGet, "/api/me/profile", "", nil); w.Code != http.StatusUnauthorized {
		t.Fatalf("anonymous profile: %d", w.Code)
	}
	var img bytes.Buffer
	if err := png.Encode(&img, image.NewRGBA(image.Rect(0, 0, 2, 2))); err != nil {
		t.Fatal(err)
	}
	avatar := "data:image/png;base64," + base64.StdEncoding.EncodeToString(img.Bytes())
	body, _ := json.Marshal(map[string]string{"displayName": "  小明  ", "email": "viewer@example.com", "avatar": avatar, "phone": "+86 13800138000", "location": "上海", "department": "研发", "title": "工程师", "bio": "负责系统运维"})
	w := env.viewerDo(t, http.MethodPatch, "/api/me/profile", string(body))
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"displayName":"小明"`) || !strings.Contains(w.Body.String(), avatar) {
		t.Fatalf("update own profile: %d %s", w.Code, w.Body.String())
	}
	w = env.viewerDo(t, http.MethodGet, "/api/me/profile", "")
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), "viewer@example.com") || w.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("read profile: %d %s", w.Code, w.Body.String())
	}
	for _, value := range []string{"+86 13800138000", "上海", "研发", "工程师", "负责系统运维"} {
		if !strings.Contains(w.Body.String(), value) {
			t.Fatalf("profile missing %s: %s", value, w.Body.String())
		}
	}
	w = env.adminDo(t, http.MethodGet, "/api/me/profile", "")
	if strings.Contains(w.Body.String(), "viewer@example.com") || strings.Contains(w.Body.String(), avatar) {
		t.Fatalf("profile leaked between accounts: %s", w.Body.String())
	}
	for _, invalid := range []string{`{"role":"admin"}`, `{"username":"admin"}`, `{"avatar":"data:image/svg+xml;base64,PHN2Zz4="}`, `{"avatar":"data:image/png;base64,YWJj"}`, `{"email":"not-an-email"}`} {
		w = env.viewerDo(t, http.MethodPatch, "/api/me/profile", invalid)
		if w.Code != http.StatusBadRequest {
			t.Fatalf("invalid %s: %d %s", invalid, w.Code, w.Body.String())
		}
	}
	w = env.viewerDo(t, http.MethodPatch, "/api/me/profile", `{"location":"`+strings.Repeat("地", 129)+`"}`)
	if w.Code != http.StatusBadRequest {
		t.Fatalf("oversized location: %d %s", w.Code, w.Body.String())
	}
	w = env.adminDo(t, http.MethodPatch, "/api/me/profile", `{"email":"VIEWER@example.com"}`)
	if w.Code != http.StatusConflict {
		t.Fatalf("duplicate email: %d %s", w.Code, w.Body.String())
	}
	var viewer model.AdminUser
	if err := mysql.DB.Where("username = ?", "viewer").First(&viewer).Error; err != nil {
		t.Fatal(err)
	}
	if viewer.Role != "viewer" || viewer.Avatar != avatar {
		t.Fatal("role or avatar changed unexpectedly")
	}
	var audit model.AdminAudit
	if err := mysql.DB.Where("admin_name = ? AND action = ?", "viewer", "profile_update").First(&audit).Error; err != nil {
		t.Fatalf("missing audit: %v", err)
	}
	if audit.Detail == nil || strings.Contains(*audit.Detail, "viewer@example.com") || strings.Contains(*audit.Detail, avatar) {
		t.Fatalf("audit leaked profile data: %v", audit.Detail)
	}
	w = env.viewerDo(t, http.MethodPatch, "/api/me/profile", `{"email":"","avatar":"","location":"","phone":""}`)
	if w.Code != http.StatusOK {
		t.Fatalf("clear profile: %d %s", w.Code, w.Body.String())
	}
	if err := mysql.DB.Where("username = ?", "viewer").First(&viewer).Error; err != nil || viewer.Email != nil || viewer.Avatar != "" || viewer.Location != "" || viewer.Phone != "" {
		t.Fatalf("clear failed: %+v %v", viewer, err)
	}
	managedPath := "/api/console/users/" + strconv.FormatInt(viewer.ID, 10) + "/profile"
	w = env.viewerDo(t, http.MethodPatch, managedPath, `{"displayName":"unauthorized"}`)
	if w.Code != http.StatusForbidden {
		t.Fatalf("ordinary admin managed profile: %d %s", w.Code, w.Body.String())
	}
	w = env.adminDo(t, http.MethodPatch, managedPath, `{"displayName":"managed"}`)
	if w.Code != http.StatusOK {
		t.Fatalf("super admin managed profile: %d %s", w.Code, w.Body.String())
	}
	audit = model.AdminAudit{}
	if err := mysql.DB.Where("admin_name = ? AND action = ? AND target_id = ?", "admin", "profile_update", strconv.FormatInt(viewer.ID, 10)).First(&audit).Error; err != nil {
		t.Fatalf("missing acting admin audit: %v", err)
	}
}

func TestProfileAuditFailureRollsBack(t *testing.T) {
	env := newProductEnv(t)
	if err := mysql.DB.Migrator().DropTable(&model.AdminAudit{}); err != nil {
		t.Fatal(err)
	}
	w := env.viewerDo(t, http.MethodPatch, "/api/me/profile", `{"displayName":"changed"}`)
	if w.Code != http.StatusInternalServerError {
		t.Fatalf("audit failure: %d %s", w.Code, w.Body.String())
	}
	var viewer model.AdminUser
	if err := mysql.DB.Where("username = ?", "viewer").First(&viewer).Error; err != nil {
		t.Fatal(err)
	}
	if viewer.DisplayName == "changed" {
		t.Fatal("profile persisted despite audit failure")
	}
}
