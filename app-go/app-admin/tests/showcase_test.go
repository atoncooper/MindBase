package tests

// Showcase CMS tests: admin CRUD contract, public read projection (enabled only,
// sorted, no sensitive fields, no auth), reorder exact-set semantics and
// validation. Black-box httptest against router.New with in-memory SQLite.

import (
	"fmt"
	"net/http"
	"strings"
	"testing"

	"app-admin/internal/dto"
)

// showcaseBody builds a valid create/update payload.
func showcaseBody(key, title string, enabled bool, sortOrder int) string {
	return fmt.Sprintf(`{"key":%q,"eyebrow":"眉题","title":%q,"description":"段落描述","bullets":["要点一","要点二"],"visualKey":"chat","ctaLabel":"点击","ctaHref":"/chat","tone":"light","flip":false,"sortOrder":%d,"enabled":%t}`,
		key, title, sortOrder, enabled)
}

func createShowcase(t *testing.T, env *payTestEnv, payload string) dto.ShowcaseItem {
	t.Helper()
	w := env.do(t, http.MethodPost, "/api/showcase", payload)
	if w.Code != http.StatusOK {
		t.Fatalf("create showcase: %d %s", w.Code, w.Body.String())
	}
	var item dto.ShowcaseItem
	decodeJSON(t, w.Body.String(), &item)
	if item.ID <= 0 {
		t.Fatalf("create response must include id: %s", w.Body.String())
	}
	return item
}

func listShowcase(t *testing.T, env *payTestEnv) []dto.ShowcaseItem {
	t.Helper()
	w := env.do(t, http.MethodGet, "/api/showcase", "")
	if w.Code != http.StatusOK {
		t.Fatalf("list showcase: %d %s", w.Code, w.Body.String())
	}
	var list dto.ShowcaseList
	decodeJSON(t, w.Body.String(), &list)
	return list.Items
}

func publicShowcase(t *testing.T, env *payTestEnv) (dto.ShowcasePublicList, string) {
	t.Helper()
	// No cookie, no auth headers — the endpoint is public.
	w := apiDo(env.engine, http.MethodGet, "/api/showcase/public", "", nil)
	if w.Code != http.StatusOK {
		t.Fatalf("public showcase: %d %s", w.Code, w.Body.String())
	}
	var list dto.ShowcasePublicList
	decodeJSON(t, w.Body.String(), &list)
	return list, w.Body.String()
}

func TestShowcaseCRUDAndPublicContract(t *testing.T) {
	env := newAccountEnv(t)

	if got := listShowcase(t, env); len(got) != 0 {
		t.Fatalf("fresh catalog must be empty, got %d", len(got))
	}

	first := createShowcase(t, env, showcaseBody("second-section", "第二段", true, 2))
	second := createShowcase(t, env, showcaseBody("first-section", "第一段", false, 1))
	if first.Key != "second-section" || second.Key != "first-section" {
		t.Fatalf("create keys: %+v / %+v", first, second)
	}
	if first.CreatedAt == "" || first.UpdatedAt == "" || !first.Enabled || first.SortOrder != 2 {
		t.Fatalf("admin item shape: %+v", first)
	}

	// Admin list is sortOrder ASC (disabled rows included).
	items := listShowcase(t, env)
	if len(items) != 2 || items[0].Key != "first-section" || items[1].Key != "second-section" {
		t.Fatalf("admin ordering: %+v", items)
	}

	// Public projection: enabled only, sorted, no ids / flags / timestamps.
	public, raw := publicShowcase(t, env)
	if len(public.Items) != 1 || public.Items[0].Key != "second-section" {
		t.Fatalf("public projection: %+v", public)
	}
	if public.Items[0].Title != "第二段" || public.Items[0].VisualKey != "chat" ||
		len(public.Items[0].Bullets) != 2 || public.Items[0].CTAHref != "/chat" {
		t.Fatalf("public fields: %+v", public.Items[0])
	}
	for _, forbidden := range []string{`"id"`, `"enabled"`, `"sortOrder"`, `"createdAt"`, `"updatedAt"`} {
		if strings.Contains(raw, forbidden) {
			t.Fatalf("public payload must not expose %s: %s", forbidden, raw)
		}
	}

	// Update (full replacement, key unchanged) -> enable + reorder visible.
	w := env.do(t, http.MethodPut, fmt.Sprintf("/api/showcase/%d", second.ID),
		showcaseBody("first-section", "第一段改", true, 1))
	if w.Code != http.StatusOK {
		t.Fatalf("update showcase: %d %s", w.Code, w.Body.String())
	}
	public, _ = publicShowcase(t, env)
	if len(public.Items) != 2 || public.Items[0].Key != "first-section" || public.Items[1].Key != "second-section" {
		t.Fatalf("public after update: %+v", public)
	}

	// Delete removes the row from both views.
	if w := env.do(t, http.MethodDelete, fmt.Sprintf("/api/showcase/%d", first.ID), ""); w.Code != http.StatusOK ||
		w.Body.String() != `{"ok":true}` {
		t.Fatalf("delete showcase: %d %s", w.Code, w.Body.String())
	}
	if items := listShowcase(t, env); len(items) != 1 {
		t.Fatalf("catalog after delete: %+v", items)
	}
	if public, _ := publicShowcase(t, env); len(public.Items) != 1 {
		t.Fatalf("public after delete: %+v", public)
	}
	if w := env.do(t, http.MethodDelete, fmt.Sprintf("/api/showcase/%d", first.ID), ""); w.Code != http.StatusNotFound {
		t.Fatalf("delete missing showcase: %d", w.Code)
	}

	// viewer: read yes, write 403.
	if w := env.do(t, http.MethodPost, "/api/console/users",
		`{"username":"showcase-viewer","mode":"password","password":"Showcase-Viewer-1","role":"viewer"}`); w.Code != http.StatusOK {
		t.Fatalf("seed showcase viewer: %d %s", w.Code, w.Body.String())
	}
	viewer := loginAs(t, env.engine, "showcase-viewer", "Showcase-Viewer-1")
	if w := apiDo(env.engine, http.MethodGet, "/api/showcase", "", viewer); w.Code != http.StatusOK {
		t.Fatalf("viewer showcase read: %d", w.Code)
	}
	for _, route := range []struct{ method, path, body string }{
		{http.MethodPost, "/api/showcase", showcaseBody("viewer-created", "x", true, 1)},
		{http.MethodPut, fmt.Sprintf("/api/showcase/%d", second.ID), showcaseBody("first-section", "x", true, 1)},
		{http.MethodDelete, fmt.Sprintf("/api/showcase/%d", second.ID), ""},
		{http.MethodPost, "/api/showcase/reorder", fmt.Sprintf(`{"ids":[%d]}`, second.ID)},
	} {
		if w := apiDo(env.engine, route.method, route.path, route.body, viewer); w.Code != http.StatusForbidden {
			t.Fatalf("viewer %s %s: got %d, want 403", route.method, route.path, w.Code)
		}
	}
}

func TestShowcaseReorderExactSet(t *testing.T) {
	env := newAccountEnv(t)
	a := createShowcase(t, env, showcaseBody("alpha", "A", true, 1))
	b := createShowcase(t, env, showcaseBody("beta", "B", true, 2))
	c := createShowcase(t, env, showcaseBody("gamma", "C", true, 3))

	// Wrong set sizes / duplicates / unknown ids are rejected.
	for _, body := range []string{
		fmt.Sprintf(`{"ids":[%d,%d]}`, a.ID, b.ID),
		fmt.Sprintf(`{"ids":[%d,%d,%d,%d]}`, a.ID, b.ID, c.ID, c.ID),
		fmt.Sprintf(`{"ids":[%d,%d,%d]}`, a.ID, b.ID, 999999),
		`{"ids":[]}`,
	} {
		if w := env.do(t, http.MethodPost, "/api/showcase/reorder", body); w.Code != http.StatusBadRequest {
			t.Fatalf("invalid reorder %q: %d %s", body, w.Code, w.Body.String())
		}
	}

	// Exact set applies the new order (1-based sortOrder) and is audited.
	w := env.do(t, http.MethodPost, "/api/showcase/reorder",
		fmt.Sprintf(`{"ids":[%d,%d,%d]}`, c.ID, a.ID, b.ID))
	if w.Code != http.StatusOK || w.Body.String() != `{"ok":true}` {
		t.Fatalf("reorder: %d %s", w.Code, w.Body.String())
	}
	items := listShowcase(t, env)
	if len(items) != 3 || items[0].Key != "gamma" || items[1].Key != "alpha" || items[2].Key != "beta" {
		t.Fatalf("reordered catalog: %+v", items)
	}
	for i, item := range items {
		if item.SortOrder != i+1 {
			t.Fatalf("item %s sortOrder = %d, want %d", item.Key, item.SortOrder, i+1)
		}
	}
	public, _ := publicShowcase(t, env)
	if len(public.Items) != 3 || public.Items[0].Key != "gamma" {
		t.Fatalf("public reordered: %+v", public)
	}
}

func TestShowcaseValidation(t *testing.T) {
	env := newAccountEnv(t)
	created := createShowcase(t, env, showcaseBody("valid-key", "有效", true, 1))

	// Duplicate slug -> 409.
	if w := env.do(t, http.MethodPost, "/api/showcase",
		showcaseBody("valid-key", "重复", true, 2)); w.Code != http.StatusConflict ||
		!strings.Contains(w.Body.String(), "key 已存在") {
		t.Fatalf("duplicate key: %d %s", w.Code, w.Body.String())
	}

	// Field validation -> 400 with a readable Chinese detail.
	bad := []string{
		`{"key":"Bad Key","title":"x","visualKey":"chat","ctaHref":"/chat","tone":"light"}`,
		`{"key":"no-title","title":" ","visualKey":"chat","ctaHref":"/chat","tone":"light"}`,
		`{"key":"bad-visual","title":"x","visualKey":"hologram","ctaHref":"/chat","tone":"light"}`,
		`{"key":"bad-tone","title":"x","visualKey":"chat","ctaHref":"/chat","tone":"dark"}`,
		`{"key":"bad-cta","title":"x","visualKey":"chat","ctaHref":"javascript:alert(1)","tone":"light"}`,
		`{"key":"too-many","title":"x","visualKey":"chat","ctaHref":"/chat","tone":"light","bullets":["1","2","3","4","5","6","7","8","9"]}`,
		`{"key":"bad-sort","title":"x","visualKey":"chat","ctaHref":"/chat","tone":"light","sortOrder":-1}`,
		fmt.Sprintf(`{"key":"long-bullet","title":"x","visualKey":"chat","ctaHref":"/chat","tone":"light","bullets":[%q]}`,
			strings.Repeat("长", 201)),
		fmt.Sprintf(`{"key":"long-title","title":%q,"visualKey":"chat","ctaHref":"/chat","tone":"light"}`,
			strings.Repeat("标", 256)),
	}
	for _, body := range bad {
		if w := env.do(t, http.MethodPost, "/api/showcase", body); w.Code != http.StatusBadRequest {
			t.Fatalf("invalid showcase %q: %d %s", body, w.Code, w.Body.String())
		}
	}

	// key is immutable on update; unknown id -> 404.
	if w := env.do(t, http.MethodPut, fmt.Sprintf("/api/showcase/%d", created.ID),
		showcaseBody("renamed-key", "x", true, 1)); w.Code != http.StatusBadRequest ||
		!strings.Contains(w.Body.String(), "不可修改") {
		t.Fatalf("rename key: %d %s", w.Code, w.Body.String())
	}
	if w := env.do(t, http.MethodPut, "/api/showcase/999999", showcaseBody("whatever", "x", true, 1)); w.Code != http.StatusNotFound {
		t.Fatalf("update missing showcase: %d %s", w.Code, w.Body.String())
	}
}
