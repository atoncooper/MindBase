// AI quota plan service (app_pay.pay_ai_quota_plan + pay_ai_quota_setting).
//
// This is membership policy owned by app-pay (Flyway V13). The console is the
// write path; app-ts and the user membership page read the same rows through
// app-pay's /internal/pay/ai-quota-plans and /pay/ai-quota-plans endpoints.
package service

import (
	"fmt"
	"log/slog"
	"strconv"
	"strings"
	"time"

	"app-admin/internal/dto"
	"app-admin/internal/model"
	"app-admin/internal/repo"
)

const (
	aiQuotaTierFree   = "FREE"
	aiQuotaTierVIP    = "VIP"
	aiQuotaTierSVIP   = "SVIP"
	aiQuotaTierProMax = "PROMAX"

	aiQuotaTokensMax        = int64(1_000_000_000_000_000)
	aiQuotaCodingTurnsMax   = 1_000_000
	aiQuotaReferenceMax     = 1_000_000.0
	aiQuotaDefaultReference = 10.0
)

// aiQuotaTierOrder is the display + validation order (free -> promax).
var aiQuotaTierOrder = []string{aiQuotaTierFree, aiQuotaTierVIP, aiQuotaTierSVIP, aiQuotaTierProMax}

// PayAiQuotaError is a business-rule failure carrying the HTTP status the router
// answers (400 validation).
type PayAiQuotaError struct {
	Status int
	Msg    string
}

func (e *PayAiQuotaError) Error() string { return e.Msg }

// PayAiQuotaService reads and validates the four tier rows + reference price.
type PayAiQuotaService struct {
	audit   *PayAudit
	auditIP string
}

func (s *PayAiQuotaService) WithAuditIP(ip string) *PayAiQuotaService {
	copy := *s
	copy.auditIP = ip
	return &copy
}

// NewPayAiQuotaService wires the fund-adjacent JSONL sink (nil = tests/disabled).
func NewPayAiQuotaService(audit *PayAudit) *PayAiQuotaService {
	return &PayAiQuotaService{audit: audit}
}

// Get returns the full catalog, synthesizing missing tiers as zeros so the
// console can fill a fresh database.
func (s *PayAiQuotaService) Get() (*dto.PayAiQuotaCatalog, error) {
	rows, err := repo.ListAiQuotaPlans()
	if err != nil {
		return nil, err
	}
	byTier := make(map[string]model.PayAiQuotaPlan, len(rows))
	for _, row := range rows {
		byTier[strings.ToUpper(strings.TrimSpace(row.Tier))] = row
	}
	setting, err := repo.GetAiQuotaSetting()
	if err != nil {
		return nil, err
	}
	reference := aiQuotaDefaultReference
	if setting != nil && setting.ReferencePricePerMtok > 0 {
		reference = setting.ReferencePricePerMtok
	}
	plans := make([]dto.PayAiQuotaPlanItem, 0, len(aiQuotaTierOrder))
	for _, tier := range aiQuotaTierOrder {
		row, ok := byTier[tier]
		item := dto.PayAiQuotaPlanItem{Tier: tier}
		if ok {
			item.FiveHourTokens = row.FiveHourTokens
			item.DailyTokens = row.DailyTokens
			item.MonthlyTokens = row.MonthlyTokens
			item.CodingPlanDailyTurns = row.CodingPlanDailyTurns
			item.UpdatedAt = rfc3339Time(row.UpdatedAt)
		}
		plans = append(plans, item)
	}
	return &dto.PayAiQuotaCatalog{ReferencePricePerMTok: reference, Plans: plans}, nil
}

// Update validates and atomically replaces the four rows + reference price.
func (s *PayAiQuotaService) Update(operator string, req dto.PayAiQuotaCatalogWriteRequest) (*dto.PayAiQuotaCatalog, error) {
	ref := req.ReferencePricePerMTok
	if ref <= 0 || ref > aiQuotaReferenceMax {
		return nil, &PayAiQuotaError{Status: 400, Msg: fmt.Sprintf("参考价必须在 (0, %.0f] 元/百万 Credits 之间", aiQuotaReferenceMax)}
	}
	if len(req.Plans) != len(aiQuotaTierOrder) {
		return nil, &PayAiQuotaError{Status: 400, Msg: "必须提交 FREE、VIP、SVIP、PROMAX 四档额度"}
	}
	seen := make(map[string]bool, len(req.Plans))
	plans := make([]model.PayAiQuotaPlan, 0, len(req.Plans))
	for _, p := range req.Plans {
		tier := strings.ToUpper(strings.TrimSpace(p.Tier))
		if !isAiQuotaTier(tier) {
			return nil, &PayAiQuotaError{Status: 400, Msg: "档位必须是 FREE、VIP、SVIP 或 PROMAX"}
		}
		if seen[tier] {
			return nil, &PayAiQuotaError{Status: 400, Msg: "档位不能重复：" + tier}
		}
		seen[tier] = true
		if !validAiQuotaTokens(p.FiveHourTokens) || !validAiQuotaTokens(p.DailyTokens) || !validAiQuotaTokens(p.MonthlyTokens) {
			return nil, &PayAiQuotaError{Status: 400, Msg: "Credits 必须是非负整数（5 小时 / 每日 / 每月）"}
		}
		if p.CodingPlanDailyTurns < 0 || p.CodingPlanDailyTurns > aiQuotaCodingTurnsMax {
			return nil, &PayAiQuotaError{Status: 400, Msg: "Coding Plan 每日轮次必须在 0..1000000 之间"}
		}
		if p.FiveHourTokens > p.DailyTokens || p.DailyTokens > p.MonthlyTokens {
			return nil, &PayAiQuotaError{Status: 400, Msg: "额度需满足 5 小时 ≤ 每日 ≤ 每月：" + tier}
		}
		plans = append(plans, model.PayAiQuotaPlan{
			Tier:                 tier,
			FiveHourTokens:       p.FiveHourTokens,
			DailyTokens:          p.DailyTokens,
			MonthlyTokens:        p.MonthlyTokens,
			CodingPlanDailyTurns: p.CodingPlanDailyTurns,
		})
	}
	before, err := s.Get()
	if err != nil {
		return nil, err
	}
	if err := repo.SaveAiQuotaCatalog(plans, ref, time.Now()); err != nil {
		return nil, err
	}
	after, err := s.Get()
	if err != nil {
		return nil, err
	}
	s.recordAudit(operator, before, after)
	return after, nil
}

func validAiQuotaTokens(v int64) bool {
	return v >= 0 && v <= aiQuotaTokensMax
}

func isAiQuotaTier(tier string) bool {
	for _, t := range aiQuotaTierOrder {
		if t == tier {
			return true
		}
	}
	return false
}

// recordAudit writes the console ledger row + (optional) fund-adjacent JSONL.
func (s *PayAiQuotaService) recordAudit(operator string, before, after *dto.PayAiQuotaCatalog) {
	if operator == "" {
		operator = "system"
	}
	detail := truncateUTF8Bytes("before="+aiQuotaSnapshot(before)+" after="+aiQuotaSnapshot(after), 500)
	if err := repo.RecordAuditWithIP(s.auditIP, operator, "pay_ai_quota_update", "pay_ai_quota", "plans", detail); err != nil {
		slog.Error("[PAY_AI_QUOTA] admin_audit write failed after quota write",
			"operator", operator, "err", err)
	}
	if s.audit == nil {
		return
	}
	s.audit.Log("AI_QUOTA_UPDATED",
		"operator", operator,
		"reference_price_per_mtok", after.ReferencePricePerMTok,
		"plans", aiQuotaSnapshot(after),
		"source", "app-admin")
}

func aiQuotaSnapshot(c *dto.PayAiQuotaCatalog) string {
	if c == nil {
		return "-"
	}
	parts := make([]string, 0, len(c.Plans))
	for _, p := range c.Plans {
		parts = append(parts, fmt.Sprintf("%s:%d/%d/%d/coding=%d", p.Tier,
			p.FiveHourTokens, p.DailyTokens, p.MonthlyTokens, p.CodingPlanDailyTurns))
	}
	return fmt.Sprintf("{reference=%s,plans=%s}", strconv.FormatFloat(c.ReferencePricePerMTok, 'f', -1, 64), strings.Join(parts, ","))
}
