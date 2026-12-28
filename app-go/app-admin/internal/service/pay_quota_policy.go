package service

// Remaining membership quota policy (V14): AI policy JSON + per-tier cloud/
// sandbox quotas. Methods hang off PayAiQuotaService so the console wiring
// stays a single dependency for all quota administration.

import (
	"encoding/json"
	"log/slog"
	"math"
	"strings"
	"time"

	"app-admin/internal/dto"
	"app-admin/internal/model"
	"app-admin/internal/repo"
)

// ── AI quota policy (pay_ai_quota_policy) ──────────────────────────────────

// GetPolicy returns the stored policy JSON decoded into the typed DTO. An
// unseeded row yields a minimal valid policy so the console can still edit it.
func (s *PayAiQuotaService) GetPolicy() (*dto.PayAiQuotaPolicy, error) {
	row, err := repo.GetAiQuotaPolicy()
	if err != nil {
		return nil, err
	}
	if row == nil || strings.TrimSpace(row.PolicyJSON) == "" {
		p := defaultAiQuotaPolicy()
		return &p, nil
	}
	var p dto.PayAiQuotaPolicy
	if err := json.Unmarshal([]byte(row.PolicyJSON), &p); err != nil {
		return nil, &PayAiQuotaError{Status: 500, Msg: "已存储的 AI 额度策略不是合法 JSON"}
	}
	normalizeAiQuotaPolicy(&p)
	return &p, nil
}

func defaultAiQuotaPolicy() dto.PayAiQuotaPolicy {
	return dto.PayAiQuotaPolicy{
		Enabled:            false,
		FiveHourMinutes:    300,
		BucketMinutes:      5,
		DegradeAtPercent:   zeroFloatMap(),
		L1MaxOutputTokens:  0,
		CostSoftMicroYuan:  zeroIntMap(),
		CostGuardEnabled:   false,
		CostGuardMicroYuan: zeroIntMap(),
		Prices:             map[string]dto.AiQuotaModelPrice{},
		ModelWeights:       map[string]dto.AiQuotaModelWeight{},
		KindTokenCost:      map[string]int64{},
		ExternalModels:     []string{},
	}
}

func zeroFloatMap() map[string]float64 {
	m := make(map[string]float64, len(aiQuotaTierOrder))
	for _, tier := range aiQuotaTierOrder {
		m[strings.ToLower(tier)] = 0
	}
	return m
}

func zeroIntMap() map[string]int64 {
	m := make(map[string]int64, len(aiQuotaTierOrder))
	for _, tier := range aiQuotaTierOrder {
		m[strings.ToLower(tier)] = 0
	}
	return m
}

func normalizeAiQuotaPolicy(p *dto.PayAiQuotaPolicy) {
	if p.DegradeAtPercent == nil {
		p.DegradeAtPercent = zeroFloatMap()
	}
	if p.CostSoftMicroYuan == nil {
		p.CostSoftMicroYuan = zeroIntMap()
	}
	if p.CostGuardMicroYuan == nil {
		p.CostGuardMicroYuan = zeroIntMap()
	}
	if p.Prices == nil {
		p.Prices = map[string]dto.AiQuotaModelPrice{}
	}
	if p.ModelWeights == nil {
		p.ModelWeights = map[string]dto.AiQuotaModelWeight{}
	}
	if p.KindTokenCost == nil {
		p.KindTokenCost = map[string]int64{}
	}
	if p.ExternalModels == nil {
		p.ExternalModels = []string{}
	}
}

// UpdatePolicy validates and stores the full policy JSON.
func (s *PayAiQuotaService) UpdatePolicy(operator string, p dto.PayAiQuotaPolicy) (*dto.PayAiQuotaPolicy, error) {
	normalizeAiQuotaPolicy(&p)
	if err := validateAiQuotaPolicy(p); err != nil {
		return nil, err
	}
	before, _ := s.GetPolicy()
	raw, err := json.Marshal(p)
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
	s.recordPolicyAudit(operator, before, after)
	return after, nil
}

func validateAiQuotaPolicy(p dto.PayAiQuotaPolicy) error {
	if p.FiveHourMinutes <= 0 || p.BucketMinutes <= 0 {
		return &PayAiQuotaError{Status: 400, Msg: "5 小时窗口与桶粒度必须是正整数（分钟）"}
	}
	if p.FiveHourMinutes > 10080 {
		return &PayAiQuotaError{Status: 400, Msg: "5 小时窗口不能超过 7 天（10080 分钟）"}
	}
	if p.BucketMinutes > p.FiveHourMinutes {
		return &PayAiQuotaError{Status: 400, Msg: "桶粒度不能大于 5 小时窗口"}
	}
	if (p.FiveHourMinutes+p.BucketMinutes-1)/p.BucketMinutes > 1440 {
		return &PayAiQuotaError{Status: 400, Msg: "窗口桶数量不能超过 1440 个"}
	}
	if p.L1MaxOutputTokens < 0 {
		return &PayAiQuotaError{Status: 400, Msg: "L1 输出上限必须 ≥ 0"}
	}
	if !hasAllFloatTiers(p.DegradeAtPercent) {
		return &PayAiQuotaError{Status: 400, Msg: "degradeAtPercent 必须包含 free/vip/svip/promax 四档"}
	}
	for tier, v := range p.DegradeAtPercent {
		if math.IsNaN(v) || math.IsInf(v, 0) || v < 0 || v > 100 {
			return &PayAiQuotaError{Status: 400, Msg: "degradeAtPercent." + tier + " 必须在 0..100 之间"}
		}
	}
	if !hasAllIntTiers(p.CostSoftMicroYuan) || !hasAllIntTiers(p.CostGuardMicroYuan) {
		return &PayAiQuotaError{Status: 400, Msg: "成本阈值必须包含 free/vip/svip/promax 四档"}
	}
	for tier, v := range p.CostSoftMicroYuan {
		if v < 0 {
			return &PayAiQuotaError{Status: 400, Msg: "costSoftMicroYuan." + tier + " 不能为负"}
		}
	}
	for tier, v := range p.CostGuardMicroYuan {
		if v < 0 {
			return &PayAiQuotaError{Status: 400, Msg: "costGuardMicroYuan." + tier + " 不能为负"}
		}
	}
	for model, price := range p.Prices {
		if strings.TrimSpace(model) == "" {
			return &PayAiQuotaError{Status: 400, Msg: "模型单价表的模型名不能为空"}
		}
		if !finiteNonNegative(price.Input) || !finiteNonNegative(price.Output) {
			return &PayAiQuotaError{Status: 400, Msg: "模型单价必须是非负有限数：" + model}
		}
	}
	for model, weight := range p.ModelWeights {
		if strings.TrimSpace(model) == "" {
			return &PayAiQuotaError{Status: 400, Msg: "模型权重表的模型名不能为空"}
		}
		if weight.Input != nil && !finiteNonNegative(*weight.Input) {
			return &PayAiQuotaError{Status: 400, Msg: "模型权重 input 必须是非负有限数：" + model}
		}
		if weight.Output != nil && !finiteNonNegative(*weight.Output) {
			return &PayAiQuotaError{Status: 400, Msg: "模型权重 output 必须是非负有限数：" + model}
		}
	}
	for kind, cost := range p.KindTokenCost {
		if strings.TrimSpace(kind) == "" || cost < 0 {
			return &PayAiQuotaError{Status: 400, Msg: "按次扣费必须为非空能力和非负整数 token"}
		}
	}
	seen := make(map[string]bool, len(p.ExternalModels))
	for _, model := range p.ExternalModels {
		if strings.TrimSpace(model) == "" {
			return &PayAiQuotaError{Status: 400, Msg: "externalModels 不能包含空模型名"}
		}
		if seen[model] {
			return &PayAiQuotaError{Status: 400, Msg: "externalModels 不能重复：" + model}
		}
		seen[model] = true
	}
	return nil
}

func finiteNonNegative(v float64) bool {
	return !math.IsNaN(v) && !math.IsInf(v, 0) && v >= 0
}

func hasAllFloatTiers(m map[string]float64) bool {
	for _, tier := range aiQuotaTierOrder {
		if _, ok := m[strings.ToLower(tier)]; !ok {
			return false
		}
	}
	return true
}

func hasAllIntTiers(m map[string]int64) bool {
	for _, tier := range aiQuotaTierOrder {
		if _, ok := m[strings.ToLower(tier)]; !ok {
			return false
		}
	}
	return true
}

func (s *PayAiQuotaService) recordPolicyAudit(operator string, before, after *dto.PayAiQuotaPolicy) {
	if operator == "" {
		operator = "system"
	}
	beforeJSON, _ := json.Marshal(before)
	afterJSON, _ := json.Marshal(after)
	detail := truncateUTF8Bytes("before="+string(beforeJSON)+" after="+string(afterJSON), 500)
	if err := repo.RecordAuditWithIP(s.auditIP, operator, "pay_ai_quota_policy_update", "pay_ai_quota_policy", "policy", detail); err != nil {
		slog.Error("[PAY_AI_QUOTA] admin_audit write failed after policy write", "operator", operator, "err", err)
	}
	if s.audit == nil {
		return
	}
	s.audit.Log("AI_QUOTA_POLICY_UPDATED",
		"operator", operator,
		"policy", string(afterJSON),
		"source", "app-admin")
}

// ── Per-tier cloud + sandbox quotas (pay_tier_resource_quota) ──────────────

// GetTierResources returns the four tier rows, synthesizing missing rows as zeros.
func (s *PayAiQuotaService) GetTierResources() (*dto.PayTierResourceQuotaList, error) {
	rows, err := repo.ListTierResourceQuotas()
	if err != nil {
		return nil, err
	}
	byTier := make(map[string]model.PayTierResourceQuota, len(rows))
	for _, row := range rows {
		byTier[strings.ToUpper(strings.TrimSpace(row.Tier))] = row
	}
	items := make([]dto.PayTierResourceQuotaItem, 0, len(aiQuotaTierOrder))
	for _, tier := range aiQuotaTierOrder {
		item := dto.PayTierResourceQuotaItem{Tier: tier}
		if row, ok := byTier[tier]; ok {
			item.CloudStorageBytes = row.CloudStorageBytes
			item.SandboxAcademicRun = row.SandboxAcademicRun
			item.SandboxConcurrent = row.SandboxConcurrent
			item.SandboxCpuSeconds = row.SandboxCpuSeconds
			item.SandboxArtifactBytes = row.SandboxArtifactBytes
			item.SandboxWorkspaceBytes = row.SandboxWorkspaceBytes
			item.SandboxArtifactQuotaBytes = row.SandboxArtifactQuotaBytes
			item.SandboxArtifactTtlSeconds = row.SandboxArtifactTtlSeconds
			item.UpdatedAt = rfc3339Time(row.UpdatedAt)
		}
		items = append(items, item)
	}
	return &dto.PayTierResourceQuotaList{Items: items}, nil
}

// UpdateTierResources validates and atomically replaces the four tier rows.
func (s *PayAiQuotaService) UpdateTierResources(operator string, req dto.PayTierResourceQuotaUpdateRequest) (*dto.PayTierResourceQuotaList, error) {
	if len(req.Items) != len(aiQuotaTierOrder) {
		return nil, &PayAiQuotaError{Status: 400, Msg: "必须提交 FREE、VIP、SVIP、PROMAX 四档资源额度"}
	}
	seen := make(map[string]bool, len(req.Items))
	rows := make([]model.PayTierResourceQuota, 0, len(req.Items))
	for _, it := range req.Items {
		tier := strings.ToUpper(strings.TrimSpace(it.Tier))
		if !isAiQuotaTier(tier) {
			return nil, &PayAiQuotaError{Status: 400, Msg: "档位必须是 FREE、VIP、SVIP 或 PROMAX"}
		}
		if seen[tier] {
			return nil, &PayAiQuotaError{Status: 400, Msg: "档位不能重复：" + tier}
		}
		seen[tier] = true
		if it.CloudStorageBytes <= 0 {
			return nil, &PayAiQuotaError{Status: 400, Msg: "云盘容量必须大于 0：" + tier}
		}
		if it.SandboxAcademicRun < 0 || it.SandboxConcurrent < 0 || it.SandboxCpuSeconds < 0 ||
			it.SandboxArtifactBytes < 0 || it.SandboxWorkspaceBytes < 0 ||
			it.SandboxArtifactQuotaBytes < 0 || it.SandboxArtifactTtlSeconds < 0 {
			return nil, &PayAiQuotaError{Status: 400, Msg: "沙箱额度必须是非负整数：" + tier}
		}
		rows = append(rows, model.PayTierResourceQuota{
			Tier:                      tier,
			CloudStorageBytes:         it.CloudStorageBytes,
			SandboxAcademicRun:        it.SandboxAcademicRun,
			SandboxConcurrent:         it.SandboxConcurrent,
			SandboxCpuSeconds:         it.SandboxCpuSeconds,
			SandboxArtifactBytes:      it.SandboxArtifactBytes,
			SandboxWorkspaceBytes:     it.SandboxWorkspaceBytes,
			SandboxArtifactQuotaBytes: it.SandboxArtifactQuotaBytes,
			SandboxArtifactTtlSeconds: it.SandboxArtifactTtlSeconds,
		})
	}
	before, _ := s.GetTierResources()
	if err := repo.SaveTierResourceQuotas(rows, time.Now()); err != nil {
		return nil, err
	}
	after, err := s.GetTierResources()
	if err != nil {
		return nil, err
	}
	s.recordResourceAudit(operator, before, after)
	return after, nil
}

func (s *PayAiQuotaService) recordResourceAudit(operator string, before, after *dto.PayTierResourceQuotaList) {
	if operator == "" {
		operator = "system"
	}
	beforeJSON, _ := json.Marshal(before)
	afterJSON, _ := json.Marshal(after)
	detail := truncateUTF8Bytes("before="+string(beforeJSON)+" after="+string(afterJSON), 500)
	if err := repo.RecordAuditWithIP(s.auditIP, operator, "pay_tier_resource_quota_update", "pay_tier_resource_quota", "all", detail); err != nil {
		slog.Error("[PAY_TIER_QUOTA] admin_audit write failed after resource write", "operator", operator, "err", err)
	}
	if s.audit == nil {
		return
	}
	s.audit.Log("TIER_RESOURCE_QUOTA_UPDATED",
		"operator", operator,
		"quota", string(afterJSON),
		"source", "app-admin")
}
