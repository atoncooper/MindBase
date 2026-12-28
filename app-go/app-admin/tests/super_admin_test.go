package tests

import (
	"net/http"
	"strconv"
	"strings"
	"testing"

	"app-admin/internal/infra/mysql"
	"app-admin/internal/model"
	"app-admin/internal/repo"
)

func TestSingleSuperAdmin(t *testing.T) {
	env := newProductEnv(t)
	if err := mysql.EnsureSuperAdminConstraint(); err != nil {
		t.Fatal(err)
	}
	if err := mysql.EnsureSuperAdminConstraint(); err != nil {
		t.Fatalf("repeat migration: %v", err)
	}
	w := env.adminDo(t, http.MethodPost, "/api/console/users", `{"username":"another","role":"admin","mode":"password","password":"Another-Pass-123"}`)
	if w.Code != http.StatusConflict {
		t.Fatalf("create super admin: %d %s", w.Code, w.Body.String())
	}
	var viewer model.AdminUser
	if err := mysql.DB.Where("username = ?", "viewer").First(&viewer).Error; err != nil {
		t.Fatal(err)
	}
	w = env.adminDo(t, http.MethodPatch, "/api/console/users/"+strconv.FormatInt(viewer.ID, 10), `{"role":"admin"}`)
	if w.Code != http.StatusConflict {
		t.Fatalf("promote super admin: %d %s", w.Code, w.Body.String())
	}
	if err := mysql.DB.Create(&model.AdminUser{Username: "direct", Role: "admin", Status: model.AdminStatusDisabled}).Error; err == nil {
		t.Fatal("database accepted a second admin")
	}
	if err := repo.EnsureSeedAdmin("changed-seed-name", "new-password"); err != nil {
		t.Fatal(err)
	}
	if user, err := repo.GetUserByUsername("changed-seed-name"); err != nil || user != nil {
		t.Fatalf("seed created another account: %+v %v", user, err)
	}
	if err := mysql.DB.Where("username = ?", "viewer").First(&viewer).Error; err != nil || viewer.Role != "viewer" {
		t.Fatalf("viewer changed: %+v %v", viewer, err)
	}
}

func TestSuperAdminMigrationDoesNotDemoteExistingAccounts(t *testing.T) {
	setupTestDBs(t)
	for _, username := range []string{"old-admin", "other-admin"} {
		if err := mysql.DB.Create(&model.AdminUser{Username: username, Role: "admin", Status: model.AdminStatusActive}).Error; err != nil {
			t.Fatal(err)
		}
	}
	if err := mysql.EnsureSuperAdminConstraint(); err == nil || !strings.Contains(err.Error(), "多个超级管理员") {
		t.Fatalf("migration error: %v", err)
	}
	var count int64
	if err := mysql.DB.Model(&model.AdminUser{}).Where("role = ?", "admin").Count(&count).Error; err != nil || count != 2 {
		t.Fatalf("migration modified existing admins: count %d, %v", count, err)
	}
}
