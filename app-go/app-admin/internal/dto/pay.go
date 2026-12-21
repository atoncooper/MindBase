package dto

// Payment-operations wire contract.
//
// Two rules from the contract are encoded in the types below:
//   - payment uid is ALWAYS a JSON string (bigint precision safety);
//   - money is integer cents (amountCents / priceCents), never floats;
//   - nullable columns stay pointers so they serialise as null, not "".

// PayOrderItem is one order row / the order detail body.
type PayOrderItem struct {
	OrderNo        string  `json:"orderNo"`
	UID            string  `json:"uid"`
	SkuCode        string  `json:"skuCode"`
	ProductTitle   string  `json:"productTitle"`
	DurationDays   int     `json:"durationDays"`
	AmountCents    int64   `json:"amountCents"`
	Channel        string  `json:"channel"`
	Status         string  `json:"status"`
	Version        int     `json:"version"`
	ChannelTradeNo *string `json:"channelTradeNo"`
	IdempotencyKey *string `json:"idempotencyKey"`
	FailReason     *string `json:"failReason"`
	ExpiresAt      string  `json:"expiresAt"`
	PaidAt         *string `json:"paidAt"`
	ClosedAt       *string `json:"closedAt"`
	CreatedAt      string  `json:"createdAt"`
	UpdatedAt      string  `json:"updatedAt"`
}

// PayOrderPage is the GET /api/pay/orders envelope.
type PayOrderPage struct {
	Items    []PayOrderItem `json:"items"`
	Total    int64          `json:"total"`
	Page     int            `json:"page"`
	PageSize int            `json:"pageSize"`
}

// PayOrderDetail is the GET /api/pay/orders/:orderNo body.
type PayOrderDetail struct {
	Order PayOrderItem `json:"order"`
}

// PayCallbackItem is one channel-callback ledger row.
type PayCallbackItem struct {
	OrderNo         string  `json:"orderNo"`
	Channel         string  `json:"channel"`
	PayloadMasked   *string `json:"payloadMasked"`
	SignatureResult string  `json:"signatureResult"`
	HandleResult    string  `json:"handleResult"`
	Message         *string `json:"message"`
	CreatedAt       string  `json:"createdAt"`
}

// PayCallbackPage is the GET /api/pay/orders/:orderNo/callbacks envelope.
type PayCallbackPage struct {
	Items    []PayCallbackItem `json:"items"`
	Total    int64             `json:"total"`
	Page     int               `json:"page"`
	PageSize int               `json:"pageSize"`
}

// PayMembershipItem is one membership row. Active is the lazy-expiry flag
// (expireAt > now), same semantics as app-pay's isActive.
type PayMembershipItem struct {
	UID         string  `json:"uid"`
	Tier        string  `json:"tier"`
	Active      bool    `json:"active"`
	ExpireAt    string  `json:"expireAt"`
	AutoRenew   bool    `json:"autoRenew"`
	LastOrderNo *string `json:"lastOrderNo"`
	CreatedAt   string  `json:"createdAt"`
	UpdatedAt   string  `json:"updatedAt"`
}

// PayMembershipLookup is the uid-exact GET /api/pay/memberships?uid= body:
// a missing row is null, never a 404.
type PayMembershipLookup struct {
	Membership *PayMembershipItem `json:"membership"`
}

// PayMembershipPage is the unfiltered GET /api/pay/memberships envelope.
type PayMembershipPage struct {
	Items    []PayMembershipItem `json:"items"`
	Total    int64               `json:"total"`
	Page     int                 `json:"page"`
	PageSize int                 `json:"pageSize"`
}

// PayMembershipEventItem is one entitlement-audit row.
type PayMembershipEventItem struct {
	ID           int64   `json:"id"`
	UID          string  `json:"uid"`
	Type         string  `json:"type"`
	OrderNo      *string `json:"orderNo"`
	Days         int     `json:"days"`
	ExpireBefore string  `json:"expireBefore"`
	ExpireAfter  string  `json:"expireAfter"`
	Reason       *string `json:"reason"`
	CreatedAt    string  `json:"createdAt"`
}

// PayMembershipEventPage is the per-member / global event envelope.
type PayMembershipEventPage struct {
	Items    []PayMembershipEventItem `json:"items"`
	Total    int64                    `json:"total"`
	Page     int                      `json:"page"`
	PageSize int                      `json:"pageSize"`
}

// PayProductItem is one SKU row of the authoritative pay_product catalog.
// id is the CRUD handle (PUT/DELETE /api/pay/products/:id); code is immutable
// after creation because pay_order keeps the sku_code snapshot.
type PayProductItem struct {
	ID           int64    `json:"id"`
	Code         string   `json:"code"`
	Title        string   `json:"title"`
	Description  string   `json:"description"`
	Highlights   []string `json:"highlights"`
	Badge        string   `json:"badge"`
	DurationDays int      `json:"durationDays"`
	PriceCents   int64    `json:"priceCents"`
	Tier         string   `json:"tier"`
	Status       string   `json:"status"`
	Sort         int      `json:"sort"`
	CreatedAt    string   `json:"createdAt"`
	UpdatedAt    string   `json:"updatedAt"`
}

// PayProductList is the GET /api/pay/products body.
type PayProductList struct {
	Items []PayProductItem `json:"items"`
}

// PayProductWriteRequest is the POST /api/pay/products body (also the PUT
// /api/pay/products/:id body: PUT is a full replacement except that code must
// equal the existing code). priceCents is integer cents, never floats.
type PayProductWriteRequest struct {
	Code  string `json:"code"`
	Title string `json:"title"`
	// Product introduction (DB-authoritative). Empty description/badge clear the
	// column; an omitted/empty highlights array clears it to [] — PUT is a full
	// replacement so clearing must be expressible.
	Description  string   `json:"description"`
	Highlights   []string `json:"highlights"`
	Badge        string   `json:"badge"`
	DurationDays int      `json:"durationDays"`
	PriceCents   int64    `json:"priceCents"`
	Tier         string   `json:"tier"`
	Status       string   `json:"status"`
	Sort         int      `json:"sort"`
}

// PayProductDetail is the POST / PUT success body.
type PayProductDetail struct {
	Product PayProductItem `json:"product"`
}

// PayProductDeleteResult is the DELETE success body. Result is "deleted" for a
// hard delete (no pay_order references the SKU) or "disabled" when the row was
// kept as history and marked DISABLED instead (orders reference it, or it is
// the last active SKU).
type PayProductDeleteResult struct {
	Result  string          `json:"result"`
	Product *PayProductItem `json:"product,omitempty"`
}

// PayGrantResult is the POST /api/pay/grants success body.
type PayGrantResult struct {
	UID          string `json:"uid"`
	Tier         string `json:"tier"`
	Days         int    `json:"days"`
	ExpireBefore string `json:"expireBefore"`
	ExpireAfter  string `json:"expireAfter"`
	Created      bool   `json:"created"`
	Active       bool   `json:"active"`
}

// PayRefundApprovalItem is one maker-checker approval row.
type PayRefundApprovalItem struct {
	OrderNo     string  `json:"orderNo"`
	Maker       string  `json:"maker"`
	MakerReason string  `json:"makerReason"`
	Status      string  `json:"status"`
	CreatedAt   string  `json:"createdAt"`
	DecidedAt   *string `json:"decidedAt"`
	Checker     *string `json:"checker"`
	CheckReason *string `json:"checkReason"`
}

// PayRefundApprovalPage is the GET /api/pay/refunds envelope.
type PayRefundApprovalPage struct {
	Items    []PayRefundApprovalItem `json:"items"`
	Total    int64                   `json:"total"`
	Page     int                     `json:"page"`
	PageSize int                     `json:"pageSize"`
}

// PayRefundActionResult is the approve/reject success body.
type PayRefundActionResult struct {
	OK        bool   `json:"ok"`
	OrderNo   string `json:"orderNo"`
	Confirmed bool   `json:"confirmed"`
	Checker   string `json:"checker"`
}

// PayAiQuotaPlanItem is one membership tier's AI Credits allowance row.
type PayAiQuotaPlanItem struct {
	Tier                 string `json:"tier"`
	FiveHourTokens       int64  `json:"fiveHourTokens"`
	DailyTokens          int64  `json:"dailyTokens"`
	MonthlyTokens        int64  `json:"monthlyTokens"`
	CodingPlanDailyTurns int    `json:"codingPlanDailyTurns"`
	UpdatedAt            string `json:"updatedAt"`
}

// PayAiQuotaCatalog is the GET /api/pay/ai-quota-plans body.
type PayAiQuotaCatalog struct {
	ReferencePricePerMTok float64              `json:"referencePricePerMTok"`
	Plans                 []PayAiQuotaPlanItem `json:"plans"`
}

// PayAiQuotaPlanWrite is one tier row in the PUT body.
type PayAiQuotaPlanWrite struct {
	Tier                 string `json:"tier"`
	FiveHourTokens       int64  `json:"fiveHourTokens"`
	DailyTokens          int64  `json:"dailyTokens"`
	MonthlyTokens        int64  `json:"monthlyTokens"`
	CodingPlanDailyTurns int    `json:"codingPlanDailyTurns"`
}

// PayAiQuotaCatalogWriteRequest is the full-replacement PUT body: all four tiers
// plus the shared reference price.
type PayAiQuotaCatalogWriteRequest struct {
	ReferencePricePerMTok float64               `json:"referencePricePerMTok"`
	Plans                 []PayAiQuotaPlanWrite `json:"plans"`
}

// AiQuotaModelPrice is one model's list price (yuan per million tokens).
type AiQuotaModelPrice struct {
	Input  float64 `json:"input"`
	Output float64 `json:"output"`
}

// AiQuotaModelWeight is an optional explicit quota weight override.
type AiQuotaModelWeight struct {
	Input  *float64 `json:"input,omitempty"`
	Output *float64 `json:"output,omitempty"`
}

// PayAiQuotaPolicy is the singleton AI quota policy JSON (V14).
type PayAiQuotaPolicy struct {
	Enabled            bool                          `json:"enabled"`
	FiveHourMinutes    int                           `json:"fiveHourMinutes"`
	BucketMinutes      int                           `json:"bucketMinutes"`
	DegradeAtPercent   map[string]float64            `json:"degradeAtPercent"`
	L1MaxOutputTokens  int                           `json:"l1MaxOutputTokens"`
	CostSoftMicroYuan  map[string]int64              `json:"costSoftMicroYuan"`
	CostGuardEnabled   bool                          `json:"costGuardEnabled"`
	CostGuardMicroYuan map[string]int64              `json:"costGuardMicroYuan"`
	Prices             map[string]AiQuotaModelPrice  `json:"prices"`
	ModelWeights       map[string]AiQuotaModelWeight `json:"modelWeights"`
	KindTokenCost      map[string]int64              `json:"kindTokenCost"`
	ExternalModels     []string                      `json:"externalModels"`
}

// PayTierResourceQuotaItem is one tier's cloud + sandbox quota row.
type PayTierResourceQuotaItem struct {
	Tier                      string `json:"tier"`
	CloudStorageBytes         int64  `json:"cloudStorageBytes"`
	SandboxAcademicRun        int64  `json:"sandboxAcademicRun"`
	SandboxConcurrent         int64  `json:"sandboxConcurrent"`
	SandboxCpuSeconds         int64  `json:"sandboxCpuSeconds"`
	SandboxArtifactBytes      int64  `json:"sandboxArtifactBytes"`
	SandboxWorkspaceBytes     int64  `json:"sandboxWorkspaceBytes"`
	SandboxArtifactQuotaBytes int64  `json:"sandboxArtifactQuotaBytes"`
	SandboxArtifactTtlSeconds int64  `json:"sandboxArtifactTtlSeconds"`
	UpdatedAt                 string `json:"updatedAt"`
}

type PayTierResourceQuotaList struct {
	Items []PayTierResourceQuotaItem `json:"items"`
}

type PayTierResourceQuotaWrite struct {
	Tier                      string `json:"tier"`
	CloudStorageBytes         int64  `json:"cloudStorageBytes"`
	SandboxAcademicRun        int64  `json:"sandboxAcademicRun"`
	SandboxConcurrent         int64  `json:"sandboxConcurrent"`
	SandboxCpuSeconds         int64  `json:"sandboxCpuSeconds"`
	SandboxArtifactBytes      int64  `json:"sandboxArtifactBytes"`
	SandboxWorkspaceBytes     int64  `json:"sandboxWorkspaceBytes"`
	SandboxArtifactQuotaBytes int64  `json:"sandboxArtifactQuotaBytes"`
	SandboxArtifactTtlSeconds int64  `json:"sandboxArtifactTtlSeconds"`
}

type PayTierResourceQuotaUpdateRequest struct {
	Items []PayTierResourceQuotaWrite `json:"items"`
}
