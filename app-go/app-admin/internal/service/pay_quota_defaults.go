package service

// Built-in defaults for the membership quota console. These mirror the
// one-shot seeds in app-pay Flyway V13/V14 so an operator can restore the
// shipped baseline after experimenting with values. Resets are explicit,
// audited writes — they never run implicitly.

import (
	"encoding/json"
	"log/slog"
	"time"

	"app-admin/internal/dto"
	"app-admin/internal/model"
	"app-admin/internal/repo"
)

// defaultAiQuotaReferencePrice is the reference price (yuan per million
// Credits) seeded by V13.
const defaultAiQuotaReferencePrice = 10.0

// defaultAiQuotaPlanSeeds mirrors V13__ai_quota_plans.sql.
func defaultAiQuotaPlanSeeds() []model.PayAiQuotaPlan {
	return []model.PayAiQuotaPlan{
		{Tier: aiQuotaTierFree, FiveHourTokens: 6000, DailyTokens: 30000, MonthlyTokens: 300000, CodingPlanDailyTurns: 0},
		{Tier: aiQuotaTierVIP, FiveHourTokens: 320000, DailyTokens: 1600000, MonthlyTokens: 48000000, CodingPlanDailyTurns: 100},
		{Tier: aiQuotaTierSVIP, FiveHourTokens: 986667, DailyTokens: 4933333, MonthlyTokens: 148000000, CodingPlanDailyTurns: 300},
		{Tier: aiQuotaTierProMax, FiveHourTokens: 1653333, DailyTokens: 8266667, MonthlyTokens: 248000000, CodingPlanDailyTurns: 600},
	}
}

// defaultAiQuotaPolicySeed mirrors the policy JSON seeded by
// V14__quota_policy_and_tier_resources.sql.
const defaultAiQuotaPolicySeedJSON = `{"enabled":false,"fiveHourMinutes":300,"bucketMinutes":5,"degradeAtPercent":{"free":50,"vip":80,"svip":90,"promax":95},"l1MaxOutputTokens":2048,"costSoftMicroYuan":{"free":0,"vip":0,"svip":0,"promax":0},"costGuardEnabled":false,"costGuardMicroYuan":{"free":3000000,"vip":480000000,"svip":1480000000,"promax":2480000000},"prices":{"z-ai/glm-5.3-flash":{"input":0.188,"output":6.48},"z-ai/glm-5.3":{"input":0.5,"output":12},"openai/gpt-6.1-terra":{"input":1.5,"output":20},"openai/gpt-6.1-sol":{"input":2.5,"output":30},"openai/gpt-6.1-terra-pro":{"input":5,"output":60},"anthropic/claude-sonnet-5.5":{"input":2,"output":25},"google/gemini-4-carbon":{"input":1,"output":15},"deepseek/deepseek-v4.1-flash":{"input":0.2,"output":2},"qwen/qwen3.8-max-prime":{"input":1.2,"output":18},"moonshotai/kimi-k3.1-pro":{"input":1.5,"output":20},"x-ai/grok-4.7":{"input":1.5,"output":20}},"modelWeights":{},"kindTokenCost":{"chat_images":2000,"generate":8000,"grade":3000,"ocr":1500,"board":2500,"academic_analysis":12000,"academic_validation":6000,"academic_export":2000,"academic_experiment":30000,"office_export":1500,"coding_plan":0},"externalModels":[]}`

func defaultAiQuotaPolicySeed() dto.PayAiQuotaPolicy {
	var p dto.PayAiQuotaPolicy
	if err := json.Unmarshal([]byte(defaultAiQuotaPolicySeedJSON), &p); err != nil {
		// The literal is compile-time constant; a failure here is a programming
		// error, not a runtime input error.
		panic("invalid built-in AI quota policy seed: " + err.Error())
	}
	return p
}

// defaultTierResourceQuotaSeeds mirrors the rows seeded by
// V14__quota_policy_and_tier_resources.sql.
func defaultTierResourceQuotaSeeds() []model.PayTierResourceQuota {
	return []model.PayTierResourceQuota{
		{
			Tier: aiQuotaTierFree, CloudStorageBytes: 10737418240, SandboxAcademicRun: 20, SandboxConcurrent: 1,
			SandboxCpuSeconds: 300, SandboxArtifactBytes: 52428800, SandboxWorkspaceBytes: 209715200,
			SandboxArtifactQuotaBytes: 209715200, SandboxArtifactTtlSeconds: 604800,
		},
		{
			Tier: aiQuotaTierVIP, CloudStorageBytes: 107374182400, SandboxAcademicRun: 200, SandboxConcurrent: 3,
			SandboxCpuSeconds: 3600, SandboxArtifactBytes: 524288000, SandboxWorkspaceBytes: 2147483648,
			SandboxArtifactQuotaBytes: 2147483648, SandboxArtifactTtlSeconds: 2592000,
		},
		{
			Tier: aiQuotaTierSVIP, CloudStorageBytes: 1099511627776, SandboxAcademicRun: 600, SandboxConcurrent: 5,
			SandboxCpuSeconds: 10800, SandboxArtifactBytes: 2147483648, SandboxWorkspaceBytes: 10737418240,
			SandboxArtifactQuotaBytes: 10737418240, SandboxArtifactTtlSeconds: 7776000,
		},
		{
			Tier: aiQuotaTierProMax, CloudStorageBytes: 2199023255552, SandboxAcademicRun: 1200, SandboxConcurrent: 8,
			SandboxCpuSeconds: 21600, SandboxArtifactBytes: 4294967296, SandboxWorkspaceBytes: 21474836480,
			SandboxArtifactQuotaBytes: 21474836480, SandboxArtifactTtlSeconds: 15552000,
		},
	}
}

// Reset replaces the four tier allowances + reference price with the built-in
// defaults. Admin/pay-operator only (route gate) and fully audited.
func (s *PayAiQuotaService) Reset(operator string) (*dto.PayAiQuotaCatalog, error) {
	before, err := s.Get()
	if err != nil {
		return nil, err
	}
	if err := repo.SaveAiQuotaCatalog(defaultAiQuotaPlanSeeds(), defaultAiQuotaReferencePrice, time.Now()); err != nil {
		return nil, err
	}
	after, err := s.Get()
	if err != nil {
		return nil, err
	}
	if operator == "" {
		operator = "system"
	}
	detail := truncateUTF8Bytes("before="+aiQuotaSnapshot(before)+" after="+aiQuotaSnapshot(after), 500)
	if err := repo.RecordAuditWithIP(s.auditIP, operator, "pay_ai_quota_reset", "pay_ai_quota", "plans", detail); err != nil {
		slog.Error("[PAY_AI_QUOTA] admin_audit write failed after quota reset", "operator", operator, "err", err)
	}
	if s.audit != nil {
		s.audit.Log("AI_QUOTA_RESET", "operator", operator,
			"reference_price_per_mtok", after.ReferencePricePerMTok,
			"plans", aiQuotaSnapshot(after), "source", "app-admin")
	}
	return after, nil
}

// ResetPolicy restores the AI quota policy JSON to the shipped default.
func (s *PayAiQuotaService) ResetPolicy(operator string) (*dto.PayAiQuotaPolicy, error) {
	before, err := s.GetPolicy()
	if err != nil {
		return nil, err
	}
	seed := defaultAiQuotaPolicySeed()
	raw, err := json.Marshal(seed)
	if err != nil {
		return nil, err
	}
	if err := repo.SaveAiQuotaPolicy(string(raw), time.Now()); err != nil {
		return nil, err
	}
	after, err := s.GetPolicy()
	if err != nil {
		return nil, err
	}
	if operator == "" {
		operator = "system"
	}
	beforeJSON, _ := json.Marshal(before)
	afterJSON, _ := json.Marshal(after)
	detail := truncateUTF8Bytes("before="+string(beforeJSON)+" after="+string(afterJSON), 500)
	if err := repo.RecordAuditWithIP(s.auditIP, operator, "pay_ai_quota_policy_reset", "pay_ai_quota_policy", "policy", detail); err != nil {
		slog.Error("[PAY_AI_QUOTA] admin_audit write failed after policy reset", "operator", operator, "err", err)
	}
	if s.audit != nil {
		s.audit.Log("AI_QUOTA_POLICY_RESET", "operator", operator,
			"policy", string(afterJSON), "source", "app-admin")
	}
	return after, nil
}

// ResetTierResources restores the four cloud + sandbox resource quota rows.
func (s *PayAiQuotaService) ResetTierResources(operator string) (*dto.PayTierResourceQuotaList, error) {
	before, err := s.GetTierResources()
	if err != nil {
		return nil, err
	}
	if err := repo.SaveTierResourceQuotas(defaultTierResourceQuotaSeeds(), time.Now()); err != nil {
		return nil, err
	}
	after, err := s.GetTierResources()
	if err != nil {
		return nil, err
	}
	if operator == "" {
		operator = "system"
	}
	beforeJSON, _ := json.Marshal(before)
	afterJSON, _ := json.Marshal(after)
	detail := truncateUTF8Bytes("before="+string(beforeJSON)+" after="+string(afterJSON), 500)
	if err := repo.RecordAuditWithIP(s.auditIP, operator, "pay_tier_resource_quota_reset", "pay_tier_resource_quota", "all", detail); err != nil {
		slog.Error("[PAY_TIER_QUOTA] admin_audit write failed after resource reset", "operator", operator, "err", err)
	}
	if s.audit != nil {
		s.audit.Log("TIER_RESOURCE_QUOTA_RESET", "operator", operator,
			"quota", string(afterJSON), "source", "app-admin")
	}
	return after, nil
}
