package tests

// Black-box coverage for membership AI quota rows (pay_ai_quota_plan /
// pay_ai_quota_setting): seeded GET shape, admin-only full replacement,
// validation, audit trail and the pay-plane 503 gate.

import (
	"encoding/json"
	"strings"
	"testing"

	"app-admin/internal/dto"
	"app-admin/internal/repo"
)

type aiQuotaPlan struct {
	Tier                 string `json:"tier"`
	FiveHourTokens       int64  `json:"fiveHourTokens"`
	DailyTokens          int64  `json:"dailyTokens"`
	MonthlyTokens        int64  `json:"monthlyTokens"`
	CodingPlanDailyTurns int    `json:"codingPlanDailyTurns"`
}

type aiQuotaCatalog struct {
	ReferencePricePerMTok float64       `json:"referencePricePerMTok"`
	Plans                 []aiQuotaPlan `json:"plans"`
}

func aiQuotaWriteBody(ref float64, plans []aiQuotaPlan) string {
	raw, err := json.Marshal(map[string]any{
		"referencePricePerMTok": ref,
		"plans":                 plans,
	})
	if err != nil {
		panic(err)
	}
	return string(raw)
}

func defaultAiQuotaPlans() []aiQuotaPlan {
	return []aiQuotaPlan{
		{Tier: "FREE", FiveHourTokens: 6000, DailyTokens: 30000, MonthlyTokens: 300000, CodingPlanDailyTurns: 0},
		{Tier: "VIP", FiveHourTokens: 320000, DailyTokens: 1600000, MonthlyTokens: 48000000, CodingPlanDailyTurns: 100},
		{Tier: "SVIP", FiveHourTokens: 986667, DailyTokens: 4933333, MonthlyTokens: 148000000, CodingPlanDailyTurns: 300},
		{Tier: "PROMAX", FiveHourTokens: 1653333, DailyTokens: 8266667, MonthlyTokens: 248000000, CodingPlanDailyTurns: 600},
	}
}

func TestAiQuotaPlansGetSynthesizesMissingRows(t *testing.T) {
	env := newProductEnv(t)
	w := env.viewerDo(t, "GET", "/api/pay/ai-quota-plans", "")
	if w.Code != 200 {
		t.Fatalf("viewer get quota plans: got %d body %s", w.Code, w.Body.String())
	}
	var body aiQuotaCatalog
	decodeJSON(t, w.Body.String(), &body)
	if body.ReferencePricePerMTok != 10 {
		t.Fatalf("unseeded reference price must default to 10, got %v", body.ReferencePricePerMTok)
	}
	if len(body.Plans) != 4 || body.Plans[0].Tier != "FREE" || body.Plans[3].Tier != "PROMAX" {
		t.Fatalf("four tiers must be returned FREE..PROMAX: %s", w.Body.String())
	}
	for _, p := range body.Plans {
		if p.FiveHourTokens != 0 || p.DailyTokens != 0 || p.MonthlyTokens != 0 || p.CodingPlanDailyTurns != 0 {
			t.Fatalf("missing rows must be synthesized as zeros: %+v", p)
		}
	}
}

func TestAiQuotaPlansUpdateAdminOnlyAndAudited(t *testing.T) {
	env := newProductEnv(t)
	body := aiQuotaWriteBody(12.5, defaultAiQuotaPlans())

	if w := env.viewerDo(t, "PUT", "/api/pay/ai-quota-plans", body); w.Code != 403 {
		t.Fatalf("viewer update must be 403, got %d body %s", w.Code, w.Body.String())
	}
	if w := env.do(t, nil, "PUT", "/api/pay/ai-quota-plans", body); w.Code != 401 {
		t.Fatalf("anonymous update must be 401, got %d", w.Code)
	}

	w := env.adminDo(t, "PUT", "/api/pay/ai-quota-plans", body)
	if w.Code != 200 {
		t.Fatalf("admin update: got %d body %s", w.Code, w.Body.String())
	}
	var saved aiQuotaCatalog
	decodeJSON(t, w.Body.String(), &saved)
	if saved.ReferencePricePerMTok != 12.5 || len(saved.Plans) != 4 {
		t.Fatalf("update response: %s", w.Body.String())
	}
	if saved.Plans[1].Tier != "VIP" || saved.Plans[1].MonthlyTokens != 48000000 || saved.Plans[1].CodingPlanDailyTurns != 100 {
		t.Fatalf("VIP row not persisted: %+v", saved.Plans[1])
	}

	// DB rows + singleton setting are authoritative.
	rows, err := repo.ListAiQuotaPlans()
	if err != nil || len(rows) != 4 {
		t.Fatalf("stored quota rows: %v %v", rows, err)
	}
	setting, err := repo.GetAiQuotaSetting()
	if err != nil || setting == nil || setting.ReferencePricePerMtok != 12.5 {
		t.Fatalf("stored quota setting: %v %v", setting, err)
	}

	// A second GET reflects the write (viewer can read).
	w = env.viewerDo(t, "GET", "/api/pay/ai-quota-plans", "")
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"monthlyTokens":48000000`) {
		t.Fatalf("get after update: %d %s", w.Code, w.Body.String())
	}

	// admin_audit + pay-audit JSONL trail.
	audits := auditsFor(t, "pay_ai_quota_update")
	if len(audits) != 1 {
		t.Fatalf("expected 1 pay_ai_quota_update audit, got %d", len(audits))
	}
	a := audits[0]
	if a.AdminName != "admin" || a.TargetType == nil || *a.TargetType != "pay_ai_quota" ||
		a.TargetID == nil || *a.TargetID != "plans" || a.Detail == nil ||
		!strings.Contains(*a.Detail, "before=") || !strings.Contains(*a.Detail, "after=") {
		t.Fatalf("quota update audit row: %+v", a)
	}
	jsonl := readAuditJSONL(t, env.auditPath)
	if !strings.Contains(jsonl, `"event":"AI_QUOTA_UPDATED"`) ||
		!strings.Contains(jsonl, `"operator":"admin"`) ||
		!strings.Contains(jsonl, `"reference_price_per_mtok":12.5`) {
		t.Fatalf("AI_QUOTA_UPDATED jsonl missing fields: %s", jsonl)
	}
}

func TestAiQuotaPlansValidation(t *testing.T) {
	env := newProductEnv(t)
	invalid := []struct {
		name string
		body string
	}{
		{"missing tier", aiQuotaWriteBody(10, defaultAiQuotaPlans()[:3])},
		{"duplicate tier", aiQuotaWriteBody(10, []aiQuotaPlan{
			defaultAiQuotaPlans()[0], defaultAiQuotaPlans()[0], defaultAiQuotaPlans()[2], defaultAiQuotaPlans()[3],
		})},
		{"unknown tier", aiQuotaWriteBody(10, []aiQuotaPlan{
			defaultAiQuotaPlans()[0], defaultAiQuotaPlans()[1], defaultAiQuotaPlans()[2],
			{Tier: "GOLD", FiveHourTokens: 1, DailyTokens: 1, MonthlyTokens: 1},
		})},
		{"negative tokens", aiQuotaWriteBody(10, []aiQuotaPlan{
			defaultAiQuotaPlans()[0], {Tier: "VIP", FiveHourTokens: -1, DailyTokens: 1, MonthlyTokens: 1},
			defaultAiQuotaPlans()[2], defaultAiQuotaPlans()[3],
		})},
		{"non-monotonic", aiQuotaWriteBody(10, []aiQuotaPlan{
			defaultAiQuotaPlans()[0], {Tier: "VIP", FiveHourTokens: 10, DailyTokens: 5, MonthlyTokens: 100},
			defaultAiQuotaPlans()[2], defaultAiQuotaPlans()[3],
		})},
		{"bad reference", aiQuotaWriteBody(0, defaultAiQuotaPlans())},
	}
	for _, tc := range invalid {
		w := env.adminDo(t, "PUT", "/api/pay/ai-quota-plans", tc.body)
		if w.Code != 400 {
			t.Fatalf("%s: expected 400, got %d body %s", tc.name, w.Code, w.Body.String())
		}
	}
	if audits := auditsFor(t, "pay_ai_quota_update"); len(audits) != 0 {
		t.Fatalf("invalid writes must not audit, got %d rows", len(audits))
	}
	if rows, _ := repo.ListAiQuotaPlans(); len(rows) != 0 {
		t.Fatalf("invalid writes must not touch the DB: %+v", rows)
	}
}

func TestAiQuotaPlansGateWhenPaymentDisabled(t *testing.T) {
	env := newProductEnvOptions(t, true)
	for _, tc := range []struct{ method, path, body string }{
		{"GET", "/api/pay/ai-quota-plans", ""},
		{"PUT", "/api/pay/ai-quota-plans", aiQuotaWriteBody(10, defaultAiQuotaPlans())},
		{"POST", "/api/pay/ai-quota-plans/reset", ""},
		{"POST", "/api/pay/ai-quota-policy/reset", ""},
		{"POST", "/api/pay/tier-resource-quotas/reset", ""},
	} {
		w := env.adminDo(t, tc.method, tc.path, tc.body)
		if w.Code != 503 || w.Body.String() != `{"detail":"支付管理未配置"}` {
			t.Fatalf("%s %s must answer the 503 gate, got %d %s", tc.method, tc.path, w.Code, w.Body.String())
		}
	}
}

func sampleAiQuotaPolicy() dto.PayAiQuotaPolicy {
	return dto.PayAiQuotaPolicy{
		Enabled:            true,
		FiveHourMinutes:    300,
		BucketMinutes:      5,
		DegradeAtPercent:   map[string]float64{"free": 50, "vip": 80, "svip": 90, "promax": 95},
		L1MaxOutputTokens:  2048,
		CostSoftMicroYuan:  map[string]int64{"free": 0, "vip": 0, "svip": 0, "promax": 0},
		CostGuardEnabled:   false,
		CostGuardMicroYuan: map[string]int64{"free": 3000000, "vip": 480000000, "svip": 1480000000, "promax": 2480000000},
		Prices: map[string]dto.AiQuotaModelPrice{
			"z-ai/glm-5.3-flash":       {Input: 0.188, Output: 6.48},
			"openai/gpt-6.1-terra-pro": {Input: 5, Output: 60},
		},
		ModelWeights:   map[string]dto.AiQuotaModelWeight{},
		KindTokenCost:  map[string]int64{"chat_images": 2000, "generate": 8000},
		ExternalModels: []string{},
	}
}

func TestAiQuotaPolicyRoundTripAndAudit(t *testing.T) {
	env := newProductEnv(t)

	w := env.viewerDo(t, "GET", "/api/pay/ai-quota-policy", "")
	if w.Code != 200 {
		t.Fatalf("viewer get policy: %d %s", w.Code, w.Body.String())
	}
	var initial dto.PayAiQuotaPolicy
	decodeJSON(t, w.Body.String(), &initial)
	if initial.Enabled || initial.FiveHourMinutes != 300 || len(initial.DegradeAtPercent) != 4 {
		t.Fatalf("unseeded policy shape: %+v", initial)
	}

	policy := sampleAiQuotaPolicy()
	raw, _ := json.Marshal(policy)
	if w := env.viewerDo(t, "PUT", "/api/pay/ai-quota-policy", string(raw)); w.Code != 403 {
		t.Fatalf("viewer policy update must be 403, got %d", w.Code)
	}
	w = env.adminDo(t, "PUT", "/api/pay/ai-quota-policy", string(raw))
	if w.Code != 200 {
		t.Fatalf("admin policy update: %d %s", w.Code, w.Body.String())
	}
	var saved dto.PayAiQuotaPolicy
	decodeJSON(t, w.Body.String(), &saved)
	if !saved.Enabled || saved.Prices["z-ai/glm-5.3-flash"].Output != 6.48 || saved.KindTokenCost["generate"] != 8000 {
		t.Fatalf("policy not persisted: %+v", saved)
	}
	stored, err := repo.GetAiQuotaPolicy()
	if err != nil || stored == nil || !strings.Contains(stored.PolicyJSON, `"enabled":true`) {
		t.Fatalf("stored policy row: %+v err=%v", stored, err)
	}
	if a := auditsFor(t, "pay_ai_quota_policy_update"); len(a) != 1 || a[0].TargetID == nil || *a[0].TargetID != "policy" {
		t.Fatalf("policy audit: %+v", a)
	}
	if jsonl := readAuditJSONL(t, env.auditPath); !strings.Contains(jsonl, `"event":"AI_QUOTA_POLICY_UPDATED"`) {
		t.Fatalf("AI_QUOTA_POLICY_UPDATED jsonl missing: %s", jsonl)
	}
}

func TestAiQuotaPolicyValidation(t *testing.T) {
	env := newProductEnv(t)
	missingTier := sampleAiQuotaPolicy()
	delete(missingTier.DegradeAtPercent, "promax")
	negativeCost := sampleAiQuotaPolicy()
	negativeCost.CostGuardMicroYuan["vip"] = -1
	negPrice := sampleAiQuotaPolicy()
	negPrice.Prices["z-ai/glm-5.3-flash"] = dto.AiQuotaModelPrice{Input: -1, Output: 1}
	dupExternal := sampleAiQuotaPolicy()
	dupExternal.ExternalModels = []string{"x", "x"}
	badWindow := sampleAiQuotaPolicy()
	badWindow.BucketMinutes = 301
	for name, p := range map[string]dto.PayAiQuotaPolicy{
		"missing tier": missingTier, "negative cost": negativeCost, "negative price": negPrice,
		"duplicate external": dupExternal, "bucket > window": badWindow,
	} {
		raw, _ := json.Marshal(p)
		if w := env.adminDo(t, "PUT", "/api/pay/ai-quota-policy", string(raw)); w.Code != 400 {
			t.Fatalf("%s: expected 400, got %d %s", name, w.Code, w.Body.String())
		}
	}
	if a := auditsFor(t, "pay_ai_quota_policy_update"); len(a) != 0 {
		t.Fatalf("invalid policy writes must not audit: %+v", a)
	}
}

func sampleTierResources() []dto.PayTierResourceQuotaWrite {
	return []dto.PayTierResourceQuotaWrite{
		{Tier: "FREE", CloudStorageBytes: 10 << 30, SandboxAcademicRun: 20, SandboxConcurrent: 1, SandboxCpuSeconds: 300, SandboxArtifactBytes: 52428800, SandboxWorkspaceBytes: 209715200, SandboxArtifactQuotaBytes: 209715200, SandboxArtifactTtlSeconds: 604800},
		{Tier: "VIP", CloudStorageBytes: 100 << 30, SandboxAcademicRun: 200, SandboxConcurrent: 3, SandboxCpuSeconds: 3600, SandboxArtifactBytes: 524288000, SandboxWorkspaceBytes: 2147483648, SandboxArtifactQuotaBytes: 2147483648, SandboxArtifactTtlSeconds: 2592000},
		{Tier: "SVIP", CloudStorageBytes: 1 << 40, SandboxAcademicRun: 600, SandboxConcurrent: 5, SandboxCpuSeconds: 10800, SandboxArtifactBytes: 2147483648, SandboxWorkspaceBytes: 10737418240, SandboxArtifactQuotaBytes: 10737418240, SandboxArtifactTtlSeconds: 7776000},
		{Tier: "PROMAX", CloudStorageBytes: 2 << 40, SandboxAcademicRun: 1200, SandboxConcurrent: 8, SandboxCpuSeconds: 21600, SandboxArtifactBytes: 4294967296, SandboxWorkspaceBytes: 21474836480, SandboxArtifactQuotaBytes: 21474836480, SandboxArtifactTtlSeconds: 15552000},
	}
}

func TestTierResourceQuotasUpdateAndAudit(t *testing.T) {
	env := newProductEnv(t)
	w := env.viewerDo(t, "GET", "/api/pay/tier-resource-quotas", "")
	if w.Code != 200 {
		t.Fatalf("viewer get resources: %d %s", w.Code, w.Body.String())
	}
	var initial dto.PayTierResourceQuotaList
	decodeJSON(t, w.Body.String(), &initial)
	if len(initial.Items) != 4 || initial.Items[0].Tier != "FREE" || initial.Items[0].CloudStorageBytes != 0 {
		t.Fatalf("unseeded resources shape: %+v", initial)
	}
	body, _ := json.Marshal(dto.PayTierResourceQuotaUpdateRequest{Items: sampleTierResources()})
	if w := env.viewerDo(t, "PUT", "/api/pay/tier-resource-quotas", string(body)); w.Code != 403 {
		t.Fatalf("viewer resources update must be 403, got %d", w.Code)
	}
	w = env.adminDo(t, "PUT", "/api/pay/tier-resource-quotas", string(body))
	if w.Code != 200 {
		t.Fatalf("admin resources update: %d %s", w.Code, w.Body.String())
	}
	var saved dto.PayTierResourceQuotaList
	decodeJSON(t, w.Body.String(), &saved)
	if len(saved.Items) != 4 || saved.Items[3].SandboxArtifactTtlSeconds != 15552000 {
		t.Fatalf("resources not persisted: %+v body=%s", saved, w.Body.String())
	}
	rows, err := repo.ListTierResourceQuotas()
	if err != nil || len(rows) != 4 {
		t.Fatalf("stored resource rows: %v err=%v", rows, err)
	}
	if a := auditsFor(t, "pay_tier_resource_quota_update"); len(a) != 1 {
		t.Fatalf("resource audit rows: %+v", a)
	}
	if jsonl := readAuditJSONL(t, env.auditPath); !strings.Contains(jsonl, `"event":"TIER_RESOURCE_QUOTA_UPDATED"`) {
		t.Fatalf("TIER_RESOURCE_QUOTA_UPDATED jsonl missing: %s", jsonl)
	}
}

func TestTierResourceQuotaValidation(t *testing.T) {
	env := newProductEnv(t)
	missing := sampleTierResources()[:3]
	zeroCloud := sampleTierResources()
	zeroCloud[0].CloudStorageBytes = 0
	negative := sampleTierResources()
	negative[1].SandboxArtifactTtlSeconds = -1
	for name, items := range map[string][]dto.PayTierResourceQuotaWrite{
		"missing tier": missing, "zero cloud": zeroCloud, "negative ttl": negative,
	} {
		body, _ := json.Marshal(dto.PayTierResourceQuotaUpdateRequest{Items: items})
		if w := env.adminDo(t, "PUT", "/api/pay/tier-resource-quotas", string(body)); w.Code != 400 {
			t.Fatalf("%s: expected 400, got %d %s", name, w.Code, w.Body.String())
		}
	}
	if a := auditsFor(t, "pay_tier_resource_quota_update"); len(a) != 0 {
		t.Fatalf("invalid resource writes must not audit: %+v", a)
	}
}

func TestAiQuotaPolicyAndResourceGateWhenPaymentDisabled(t *testing.T) {
	env := newProductEnvOptions(t, true)
	for _, tc := range []struct{ method, path string }{
		{"GET", "/api/pay/ai-quota-policy"},
		{"GET", "/api/pay/tier-resource-quotas"},
		{"POST", "/api/pay/ai-quota-policy/reset"},
		{"POST", "/api/pay/tier-resource-quotas/reset"},
	} {
		w := env.adminDo(t, tc.method, tc.path, "")
		if w.Code != 503 || w.Body.String() != `{"detail":"支付管理未配置"}` {
			t.Fatalf("%s %s must answer the 503 gate, got %d %s", tc.method, tc.path, w.Code, w.Body.String())
		}
	}
}
