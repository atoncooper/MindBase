package tests

// Membership quota reset: the operator can restore the shipped V13/V14
// baseline for each of the three quota sections, and the reset is audited.

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestAiQuotaResetRestoresDefaultsAndAudits(t *testing.T) {
	env := newProductEnv(t)

	// Change the persisted values first so the reset has something to undo.
	plans := defaultAiQuotaPlans()
	plans[1].MonthlyTokens = 123
	plans[1].DailyTokens = 100
	plans[1].FiveHourTokens = 10
	if w := env.adminDo(t, "PUT", "/api/pay/ai-quota-plans", aiQuotaWriteBody(12.5, plans)); w.Code != 200 {
		t.Fatalf("mutate plans: %d %s", w.Code, w.Body.String())
	}

	if w := env.viewerDo(t, "POST", "/api/pay/ai-quota-plans/reset", ""); w.Code != 403 {
		t.Fatalf("viewer reset must be 403, got %d %s", w.Code, w.Body.String())
	}
	if w := env.do(t, nil, "POST", "/api/pay/ai-quota-plans/reset", ""); w.Code != 401 {
		t.Fatalf("anonymous reset must be 401, got %d", w.Code)
	}
	w := env.adminDo(t, "POST", "/api/pay/ai-quota-plans/reset", "")
	if w.Code != 200 {
		t.Fatalf("admin reset plans: %d %s", w.Code, w.Body.String())
	}
	var got aiQuotaCatalog
	decodeJSON(t, w.Body.String(), &got)
	if got.ReferencePricePerMTok != 10 {
		t.Fatalf("reset reference price: got %v, want 10", got.ReferencePricePerMTok)
	}
	wantPlans := defaultAiQuotaPlans()
	if len(got.Plans) != len(wantPlans) {
		t.Fatalf("reset plans len: %d", len(got.Plans))
	}
	for i, want := range wantPlans {
		gotPlan := got.Plans[i]
		if gotPlan.Tier != want.Tier || gotPlan.FiveHourTokens != want.FiveHourTokens ||
			gotPlan.DailyTokens != want.DailyTokens || gotPlan.MonthlyTokens != want.MonthlyTokens ||
			gotPlan.CodingPlanDailyTurns != want.CodingPlanDailyTurns {
			t.Fatalf("reset plan[%d]: got %+v want %+v", i, gotPlan, want)
		}
	}
	if a := auditsFor(t, "pay_ai_quota_reset"); len(a) != 1 || a[0].AdminName != "admin" {
		t.Fatalf("quota reset audit: %+v", a)
	}
	jsonl := readAuditJSONL(t, env.auditPath)
	if !strings.Contains(jsonl, `"event":"AI_QUOTA_RESET"`) {
		t.Fatalf("AI_QUOTA_RESET jsonl missing: %s", jsonl)
	}
}

func TestAiQuotaPolicyResetRestoresDefaultsAndAudits(t *testing.T) {
	env := newProductEnv(t)
	raw, _ := json.Marshal(sampleAiQuotaPolicy())
	if w := env.adminDo(t, "PUT", "/api/pay/ai-quota-policy", string(raw)); w.Code != 200 {
		t.Fatalf("mutate policy: %d %s", w.Code, w.Body.String())
	}
	if w := env.viewerDo(t, "POST", "/api/pay/ai-quota-policy/reset", ""); w.Code != 403 {
		t.Fatalf("viewer policy reset must be 403, got %d", w.Code)
	}
	w := env.adminDo(t, "POST", "/api/pay/ai-quota-policy/reset", "")
	if w.Code != 200 {
		t.Fatalf("admin reset policy: %d %s", w.Code, w.Body.String())
	}
	var got dtoPolicy
	decodeJSON(t, w.Body.String(), &got)
	if got.Enabled || got.FiveHourMinutes != 300 || got.BucketMinutes != 5 || got.L1MaxOutputTokens != 2048 {
		t.Fatalf("reset policy base fields: %+v", got)
	}
	if got.DegradeAtPercent["free"] != 50 || got.DegradeAtPercent["promax"] != 95 {
		t.Fatalf("reset policy thresholds: %+v", got.DegradeAtPercent)
	}
	if got.Prices["z-ai/glm-5.3-flash"].Input != 0.188 || got.Prices["x-ai/grok-4.7"].Output != 20 {
		t.Fatalf("reset policy prices: %+v", got.Prices)
	}
	if got.KindTokenCost["academic_experiment"] != 30000 || got.KindTokenCost["coding_plan"] != 0 {
		t.Fatalf("reset policy kind costs: %+v", got.KindTokenCost)
	}
	if a := auditsFor(t, "pay_ai_quota_policy_reset"); len(a) != 1 {
		t.Fatalf("policy reset audit: %+v", a)
	}
	jsonl := readAuditJSONL(t, env.auditPath)
	if !strings.Contains(jsonl, `"event":"AI_QUOTA_POLICY_RESET"`) {
		t.Fatalf("AI_QUOTA_POLICY_RESET jsonl missing: %s", jsonl)
	}
}

// dtoPolicy mirrors the subset of dto.PayAiQuotaPolicy used by the reset test.
type dtoPolicy struct {
	Enabled           bool               `json:"enabled"`
	FiveHourMinutes   int                `json:"fiveHourMinutes"`
	BucketMinutes     int                `json:"bucketMinutes"`
	DegradeAtPercent  map[string]float64 `json:"degradeAtPercent"`
	L1MaxOutputTokens int                `json:"l1MaxOutputTokens"`
	Prices            map[string]struct {
		Input  float64 `json:"input"`
		Output float64 `json:"output"`
	} `json:"prices"`
	KindTokenCost map[string]int64 `json:"kindTokenCost"`
}

func TestTierResourceQuotaResetRestoresDefaultsAndAudits(t *testing.T) {
	env := newProductEnv(t)
	items := sampleTierResources()
	items[0].CloudStorageBytes = 1 << 20
	body, _ := json.Marshal(map[string]any{"items": items})
	if w := env.adminDo(t, "PUT", "/api/pay/tier-resource-quotas", string(body)); w.Code != 200 {
		t.Fatalf("mutate resources: %d %s", w.Code, w.Body.String())
	}
	if w := env.viewerDo(t, "POST", "/api/pay/tier-resource-quotas/reset", ""); w.Code != 403 {
		t.Fatalf("viewer resource reset must be 403, got %d", w.Code)
	}
	w := env.adminDo(t, "POST", "/api/pay/tier-resource-quotas/reset", "")
	if w.Code != 200 {
		t.Fatalf("admin reset resources: %d %s", w.Code, w.Body.String())
	}
	var got struct {
		Items []struct {
			Tier                      string `json:"tier"`
			CloudStorageBytes         int64  `json:"cloudStorageBytes"`
			SandboxConcurrent         int64  `json:"sandboxConcurrent"`
			SandboxArtifactTtlSeconds int64  `json:"sandboxArtifactTtlSeconds"`
		} `json:"items"`
	}
	decodeJSON(t, w.Body.String(), &got)
	if len(got.Items) != 4 || got.Items[0].Tier != "FREE" || got.Items[0].CloudStorageBytes != 10737418240 ||
		got.Items[0].SandboxConcurrent != 1 || got.Items[3].Tier != "PROMAX" ||
		got.Items[3].SandboxArtifactTtlSeconds != 15552000 {
		t.Fatalf("reset resources: %+v", got.Items)
	}
	if a := auditsFor(t, "pay_tier_resource_quota_reset"); len(a) != 1 {
		t.Fatalf("resource reset audit: %+v", a)
	}
	jsonl := readAuditJSONL(t, env.auditPath)
	if !strings.Contains(jsonl, `"event":"TIER_RESOURCE_QUOTA_RESET"`) {
		t.Fatalf("TIER_RESOURCE_QUOTA_RESET jsonl missing: %s", jsonl)
	}
}
