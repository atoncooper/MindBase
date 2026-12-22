package tests

// Console account-management rule tests: self-delete / last-admin guards,
// duplicate handling, password reset side effects (forced change + session
// invalidation) and validation windows. In-memory SQLite, no MySQL.

import (
	"errors"
	"strings"
	"testing"
	"time"

	"app-admin/internal/dto"
	"app-admin/internal/infra/mysql"
	"app-admin/internal/model"
	"app-admin/internal/repo"
	"app-admin/internal/service"

	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
)

func setupConsoleTestDB(t *testing.T) {
	t.Helper()
	prev := mysql.DB
	gdb, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{})
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	sqlDB, err := gdb.DB()
	if err != nil {
		t.Fatalf("sqlite handle: %v", err)
	}
	sqlDB.SetMaxOpenConns(1)
	if err := gdb.AutoMigrate(&model.AdminUser{}, &model.AdminSession{}, &model.AdminAudit{},
		&model.AdminInvite{}); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	mysql.DB = gdb
	t.Cleanup(func() { mysql.DB = prev })
}

func seedConsoleUser(t *testing.T, username, password, role string) *model.AdminUser {
	t.Helper()
	u, err := repo.CreateAdminUser(username, password, role)
	if err != nil {
		t.Fatalf("seed console user %s: %v", username, err)
	}
	return u
}

func TestConsoleDeleteGuards(t *testing.T) {
	setupConsoleTestDB(t)
	admin := seedConsoleUser(t, "root-admin", "root-pass-123", repo.RoleAdmin)
	svc := service.NewConsoleUserService()

	// Last-admin guard: an actor id that is not the target (defensive path —
	// the HTTP route is admin-only, so this protects role transitions/races).
	// Only ONE admin exists at this point, so deletion must be refused.
	if err := svc.Delete(999, "root-admin", admin.ID); !errors.Is(err, service.ErrLastAdmin) {
		t.Fatalf("delete last admin: got %v, want ErrLastAdmin", err)
	}

	// Self-deletion refused even when several admins exist.
	other := seedConsoleUser(t, "second-admin", "second-pass-123", repo.RoleAdmin)
	if err := svc.Delete(other.ID, "root-admin", other.ID); !errors.Is(err, service.ErrCannotDeleteSelf) {
		t.Fatalf("self delete: got %v, want ErrCannotDeleteSelf", err)
	}

	// Deleting one of two admins is allowed.
	if err := svc.Delete(admin.ID, "root-admin", other.ID); err != nil {
		t.Fatalf("delete second admin: %v", err)
	}
	if u, _ := repo.GetUserByID(other.ID); u != nil {
		t.Fatal("deleted admin still present")
	}

	// Unknown account -> repo.ErrUserNotFound (404 at the boundary).
	if err := svc.Delete(admin.ID, "root-admin", 123456); !errors.Is(err, repo.ErrUserNotFound) {
		t.Fatalf("delete unknown: got %v, want ErrUserNotFound", err)
	}
}

func TestConsoleCreateAndResetRules(t *testing.T) {
	setupConsoleTestDB(t)
	svc := service.NewConsoleUserService()
	seedConsoleUser(t, "admin", "admin-pass-123", repo.RoleAdmin)

	// Default role is viewer; must_change_password is forced. mode=password
	// keeps the account active (invite mode is covered by the HTTP suite).
	created, err := svc.Create("root-admin", dto.ConsoleUserCreateRequest{
		Username: "ops-user", Mode: "password", Password: "Ops-Pass-123",
	})
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	if created.Role != repo.RoleViewer {
		t.Fatalf("default role = %q, want viewer", created.Role)
	}
	row, _ := repo.GetUserByID(created.ID)
	if row == nil || !row.MustChangePassword {
		t.Fatal("created account must require a password change")
	}

	// Duplicate username -> repo.ErrUserExists.
	if _, err := svc.Create("root-admin", dto.ConsoleUserCreateRequest{
		Username: "ops-user", Mode: "password", Password: "Ops-Pass-123",
	}); !errors.Is(err, repo.ErrUserExists) {
		t.Fatalf("duplicate create: got %v, want ErrUserExists", err)
	}

	// Validation windows (contract: username 2..64; password policy 10..72
	// bytes / >=3 classes / different from the username).
	cases := []struct {
		name string
		req  dto.ConsoleUserCreateRequest
		want error
	}{
		{"short username", dto.ConsoleUserCreateRequest{Username: "x", Mode: "password", Password: "Ops-Pass-123"}, service.ErrConsoleInvalidUsername},
		{"blank username", dto.ConsoleUserCreateRequest{Username: "   ", Mode: "password", Password: "Ops-Pass-123"}, service.ErrConsoleInvalidUsername},
		{"reserved personal-key actor prefix", dto.ConsoleUserCreateRequest{Username: "user:123", Mode: "password", Password: "Ops-Pass-123"}, service.ErrConsoleReservedUsername},
		{"short password", dto.ConsoleUserCreateRequest{Username: "ok-name", Mode: "password", Password: "short"}, service.ErrPasswordLength},
		{"long password", dto.ConsoleUserCreateRequest{Username: "ok-name", Mode: "password", Password: strings.Repeat("Aa1!", 20)}, service.ErrPasswordLength},
		{"weak classes", dto.ConsoleUserCreateRequest{Username: "ok-name", Mode: "password", Password: "alllowercase"}, service.ErrPasswordClasses},
		{"same as username", dto.ConsoleUserCreateRequest{Username: "same-name-user", Mode: "password", Password: "Same-Name-User"}, service.ErrPasswordSameAsUser},
		{"bad role", dto.ConsoleUserCreateRequest{Username: "ok-name", Mode: "password", Password: "Ops-Pass-123", Role: "superuser"}, service.ErrConsoleInvalidRole},
		{"bad mode", dto.ConsoleUserCreateRequest{Username: "ok-name", Mode: "sms", Password: "Ops-Pass-123"}, service.ErrConsoleInvalidMode},
		{"missing password", dto.ConsoleUserCreateRequest{Username: "ok-name", Mode: "password"}, service.ErrConsolePasswordRequired},
	}
	for _, tc := range cases {
		if _, err := svc.Create("root-admin", tc.req); !errors.Is(err, tc.want) {
			t.Fatalf("%s: got %v, want %v", tc.name, err, tc.want)
		}
	}

	// Reset password: forces a change and drops every session.
	if err := repo.CreateSession("tok-1", created.ID, "127.0.0.1", "ua", "", time.Now().Add(time.Hour)); err != nil {
		t.Fatalf("seed session: %v", err)
	}
	if err := svc.ResetPassword("root-admin", created.ID, "Brand-New-Pass-9"); err != nil {
		t.Fatalf("reset password: %v", err)
	}
	row, _ = repo.GetUserByID(created.ID)
	if row == nil || !row.MustChangePassword {
		t.Fatal("reset must force must_change_password")
	}
	if bundle, _ := repo.GetSession("tok-1"); bundle != nil {
		t.Fatal("reset must invalidate existing sessions")
	}
	// Unknown account -> ErrUserNotFound.
	if err := svc.ResetPassword("root-admin", 424242, "Brand-New-Pass-9"); !errors.Is(err, repo.ErrUserNotFound) {
		t.Fatalf("reset unknown: got %v, want ErrUserNotFound", err)
	}
	// Weak reset password rejected before touching the row.
	if err := svc.ResetPassword("root-admin", created.ID, "short"); !errors.Is(err, service.ErrPasswordLength) {
		t.Fatalf("weak reset: got %v, want service.ErrPasswordLength", err)
	}
	if err := svc.ResetPassword("root-admin", created.ID, "alllowercase"); !errors.Is(err, service.ErrPasswordClasses) {
		t.Fatalf("class-less reset: got %v, want service.ErrPasswordClasses", err)
	}
}
