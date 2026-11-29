package tests

// Payment-console test harness: two in-memory SQLite databases (main admin_*
// tables + app_pay row mappings), seeded admin login and the optional ops
// upstream wiring. Extracted from the former inline internal/router/pay_test.go
// when the suite moved to the single black-box tests package.

import (
	"net/http/httptest"
	"path/filepath"
	"testing"
	"time"

	"app-admin/internal/config"
	"app-admin/internal/infra/mysql"
	"app-admin/internal/model"
	"app-admin/internal/payops"
	"app-admin/internal/repo"
	"app-admin/internal/router"
	"app-admin/internal/service"

	"github.com/gin-gonic/gin"
)

// payTestOptions configures the payment-console test router.
type payTestOptions struct {
	payDisabled   bool // no Pay deps: /api/pay/** must answer 503
	opsBaseURL    string
	opsKey        string
	refundEnabled bool
	grantCaps     service.GrantCaps
}

type payTestEnv struct {
	engine    *gin.Engine
	headers   map[string]string
	auditPath string
	cfg       *config.Config
}

// newPayTestEnv builds the unified console with the payment module wired to
// the SQLite pay DB (or deliberately disabled) and logs in as the seeded admin.
func newPayTestEnv(t *testing.T, opt payTestOptions) *payTestEnv {
	t.Helper()
	setupTestDBs(t)
	if err := repo.EnsureSeedAdmin("admin", "app-admin"); err != nil {
		t.Fatalf("seed admin: %v", err)
	}
	cfg := &config.Config{}
	cfg.Pay.AuditFile = filepath.Join(t.TempDir(), "pay-audit.jsonl")
	cfg.Pay.Ops.BaseURL = opt.opsBaseURL
	cfg.Pay.Ops.Key = opt.opsKey
	cfg.Pay.Ops.RefundReviewEnabled = opt.refundEnabled
	if !opt.payDisabled {
		cfg.PayRDBMS.URL = "mysql+aiomysql://u:p@pay-mysql:3306/app_pay"
	}
	audit := service.NewPayAudit(cfg.Pay.AuditFile)
	t.Cleanup(func() { _ = audit.Close() })

	deps := router.Deps{
		Auth:    service.NewAuthService(0),
		Console: service.NewConsoleUserService(),
	}
	if !opt.payDisabled {
		deps.Pay = service.NewPayQueryService()
		deps.Grants = service.NewPayGrantServiceWithAudit(audit, opt.grantCaps, repo.RecordAudit)
		deps.Ops = payops.New(opt.opsBaseURL, opt.opsKey, 5)
		deps.PayAudit = audit
	}
	e := router.New(cfg, deps)
	return &payTestEnv{
		engine:    e,
		headers:   loginAsAdmin(t, e),
		auditPath: cfg.Pay.AuditFile,
		cfg:       cfg,
	}
}

func (env *payTestEnv) do(t *testing.T, method, path, body string) *httptest.ResponseRecorder {
	t.Helper()
	return apiDo(env.engine, method, path, body, env.headers)
}

// ── seeding helpers ─────────────────────────────────────────────────────

func seedPayOrder(t *testing.T, orderNo string, uid int64, status, channel string, cents int64, createdAt time.Time) *model.PayOrder {
	t.Helper()
	o := &model.PayOrder{
		OrderNo:      orderNo,
		UID:          uid,
		SkuCode:      "VIP_MONTHLY",
		ProductTitle: "VIP 月卡",
		DurationDays: 30,
		AmountCents:  cents,
		Channel:      channel,
		Status:       status,
		Version:      1,
		ExpiresAt:    createdAt.Add(30 * time.Minute),
		CreatedAt:    createdAt,
		UpdatedAt:    createdAt,
	}
	if err := mysql.PayDB.Create(o).Error; err != nil {
		t.Fatalf("seed order: %v", err)
	}
	return o
}

func seedPayCallback(t *testing.T, orderNo, sig, handle string) {
	t.Helper()
	payload := "{\"masked\":\"...\"}"
	cb := &model.PayCallbackLog{
		OrderNo:         orderNo,
		Channel:         "ALIPAY",
		PayloadMasked:   &payload,
		SignatureResult: sig,
		HandleResult:    handle,
		CreatedAt:       time.Now(),
	}
	if err := mysql.PayDB.Create(cb).Error; err != nil {
		t.Fatalf("seed callback: %v", err)
	}
}

func seedPayMembership(t *testing.T, uid int64, tier string, expire time.Time, lastOrder *string) {
	t.Helper()
	now := time.Now()
	if err := mysql.PayDB.Create(&model.PayMembership{
		UID: uid, Tier: tier, ExpireAt: expire, LastOrderNo: lastOrder,
		CreatedAt: now, UpdatedAt: now,
	}).Error; err != nil {
		t.Fatalf("seed membership: %v", err)
	}
}

// contains reports whether values contains want (used by several ledger
// assertions).
func contains(values []string, want string) bool {
	for _, v := range values {
		if v == want {
			return true
		}
	}
	return false
}
