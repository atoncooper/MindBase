package tests

// Console role split: each domain role may perform only its own writes, while
// the super admin keeps every permission and only the super admin may manage
// console accounts.

import (
	"fmt"
	"net/http"
	"testing"
)

func createRoleUser(t *testing.T, env *productEnv, username, role string) map[string]string {
	t.Helper()
	body := fmt.Sprintf(
		`{"username":%q,"mode":"password","password":"Role-Test-Pass-123","role":%q}`,
		username, role,
	)
	w := env.adminDo(t, "POST", "/api/console/users", body)
	if w.Code != http.StatusOK {
		t.Fatalf("create %s (%s): %d %s", username, role, w.Code, w.Body.String())
	}
	return loginAs(t, env.engine, username, "Role-Test-Pass-123")
}

func TestConsoleRolesDomainWriteGates(t *testing.T) {
	env := newProductEnv(t)

	type actor struct {
		role     string
		headers  map[string]string
		moderate bool
		pay      bool
		sandbox  bool
		mcp      bool
		accounts bool
	}
	actors := []actor{
		{role: "admin", headers: env.admin, moderate: true, pay: true, sandbox: true, mcp: true, accounts: true},
		{role: "viewer", headers: env.viewer},
		{role: "moderator", headers: createRoleUser(t, env, "role-moderator", "moderator"), moderate: true},
		{role: "pay_operator", headers: createRoleUser(t, env, "role-pay", "pay_operator"), pay: true},
		{role: "sandbox_operator", headers: createRoleUser(t, env, "role-sandbox", "sandbox_operator"), sandbox: true},
		{role: "mcp_operator", headers: createRoleUser(t, env, "role-mcp", "mcp_operator"), mcp: true},
	}

	for _, a := range actors {
		do := func(method, path, body string) int {
			w := apiDo(env.engine, method, path, body, a.headers)
			return w.Code
		}
		expect := func(label string, code int, allowed bool) {
			t.Helper()
			if allowed && code == http.StatusForbidden {
				t.Fatalf("%s %s: role should be allowed, got 403", a.role, label)
			}
			if !allowed && code != http.StatusForbidden {
				t.Fatalf("%s %s: role must be denied with 403, got %d", a.role, label, code)
			}
		}

		expect("share moderation", do("POST", "/api/shares/1/ban", `{"reason":"role test"}`), a.moderate)
		expect("pay quota reset", do("POST", "/api/pay/ai-quota-plans/reset", ""), a.pay)
		expect("sandbox cancel", do("POST", "/api/sandbox/executions/test-exec/cancel", `{"reason":"role test"}`), a.sandbox)
		expect("mcp key create", do("POST", "/api/mcp-keys", `{}`), a.mcp)
		expect("console accounts", do("GET", "/api/console/users", ""), a.accounts)
	}
}

func TestConsoleRolesCanBeAssignedBySuperAdmin(t *testing.T) {
	env := newProductEnv(t)

	// Every supported role can be assigned through the account API and echoed
	// back in the list (the frontend role catalogue mirrors this set).
	for _, role := range []string{"moderator", "pay_operator", "sandbox_operator", "mcp_operator", "viewer"} {
		username := "assign-" + role
		headers := createRoleUser(t, env, username, role)
		w := apiDo(env.engine, "GET", "/api/me", "", headers)
		if w.Code != http.StatusOK {
			t.Fatalf("me %s: %d %s", role, w.Code, w.Body.String())
		}
		if !containsString(w.Body.String(), `"role":"`+role+`"`) {
			t.Fatalf("me %s did not echo role: %s", role, w.Body.String())
		}
	}

	// Unknown roles are rejected with the shared validation error.
	w := env.adminDo(t, "POST", "/api/console/users",
		`{"username":"bad-role-user","mode":"password","password":"Role-Test-Pass-123","role":"superuser"}`)
	if w.Code != http.StatusBadRequest {
		t.Fatalf("unknown role must be 400, got %d %s", w.Code, w.Body.String())
	}
}

func containsString(haystack, needle string) bool {
	for i := 0; i+len(needle) <= len(haystack); i++ {
		if haystack[i:i+len(needle)] == needle {
			return true
		}
	}
	return false
}
