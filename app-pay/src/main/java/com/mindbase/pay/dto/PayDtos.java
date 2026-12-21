package com.mindbase.pay.dto;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.mindbase.pay.model.PayMembership;
import com.mindbase.pay.model.PayOrder;
import com.mindbase.pay.model.PayProduct;
import jakarta.validation.constraints.Max;
import jakarta.validation.constraints.Min;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Pattern;
import jakarta.validation.constraints.Positive;
import jakarta.validation.constraints.Size;

import java.time.LocalDateTime;
import java.util.List;
import java.util.Map;

/**
 * Central request/response DTO definitions (records). Dates serialize as ISO-8601 (Jackson default;
 * see application.yaml for the time zone). String length limits match the corresponding column widths
 * in the Flyway migrations: over-long input is rejected at the 400 layer rather than passing through to the DB
 * and becoming a 500.
 */
public final class PayDtos {

    private PayDtos() {
    }

    private static final ObjectMapper JSON = new ObjectMapper();

    /**
     * Highlights are persisted as a JSON array of strings (owned/validated by the
     * app-admin write path). Parsing here is deliberately defensive: legacy rows,
     * hand-edited data or a stale Redis cache entry must never break the public
     * product list, so anything that is not a JSON array of plain strings
     * degrades to an empty list (no coercion, e.g. [1,2] -> []).
     */
    private static List<String> parseHighlights(String raw) {
        if (raw == null || raw.isBlank()) {
            return List.of();
        }
        try {
            JsonNode node = JSON.readTree(raw);
            if (node == null || !node.isArray()) {
                return List.of();
            }
            List<String> out = new java.util.ArrayList<>(node.size());
            for (JsonNode item : node) {
                if (!item.isTextual()) {
                    return List.of();
                }
                out.add(item.asText());
            }
            return List.copyOf(out);
        } catch (Exception e) {
            return List.of();
        }
    }

    // ---------- User-facing ----------

    /** Public SKU view. description/highlights/badge are the DB-backed product introduction. */
    public record ProductView(String code, String title, int durationDays, long priceCents, String status,
                              String description, List<String> highlights, String badge) {
        public static ProductView from(PayProduct p) {
            return new ProductView(p.getCode(), p.getTitle(), p.getDurationDays(),
                    p.getPriceCents(), p.getStatus().name(),
                    p.getDescription() == null ? "" : p.getDescription(),
                    parseHighlights(p.getHighlights()),
                    p.getBadge() == null ? "" : p.getBadge());
        }
    }

    public record CreateOrderRequest(@NotBlank @Size(max = 50) String skuCode,
                                     @NotNull PayOrder.PayChannel channel,
                                     @Size(max = 64) String idempotencyKey) {
    }

    public record OrderView(String orderNo, String skuCode, String productTitle, int durationDays,
                            long amountCents, PayOrder.PayChannel channel, PayOrder.OrderStatus status,
                            LocalDateTime paidAt, LocalDateTime expiresAt, LocalDateTime createdAt,
                            String tier, LocalDateTime refundedAt, String channelTradeNo,
                            String buyerLogonId, String buyerUserId) {
        public static OrderView from(PayOrder o) {
            // 买家账号对外统一掩码（DB 与 app-pay-admin 直连库保留全值）
            return new OrderView(o.getOrderNo(), o.getSkuCode(), o.getProductTitle(), o.getDurationDays(),
                    o.getAmountCents(), o.getChannel(), o.getStatus(),
                    o.getPaidAt(), o.getExpiresAt(), o.getCreatedAt(),
                    o.getTier(), o.getRefundedAt(), o.getChannelTradeNo(),
                    com.mindbase.pay.common.Masking.maskLogonId(o.getBuyerLogonId()),
                    com.mindbase.pay.common.Masking.maskUserId(o.getBuyerUserId()));
        }
    }

    /** Paginated order history (dedicated /orders page). */
    public record OrderPageView(List<OrderView> items, int page, int pageSize, long total, boolean hasMore) {
    }

    /** Available payment channels (the frontend renders from this: MOCK local simulation / ALIPAY QR code). */
    public record ChannelView(String code, boolean enabled) {
    }

    /** payParams differ by channel: MOCK is {type,orderNo,confirmEndpoint}; real channels use {type,codeUrl}, etc. */
    public record CreateOrderResponse(String orderNo, PayOrder.OrderStatus status, long amountCents,
                                      LocalDateTime expiresAt, Map<String, Object> payParams) {
    }

    public record MembershipView(String tier, boolean active, LocalDateTime expireAt, boolean autoRenew) {
        public static MembershipView from(PayMembership m, boolean active) {
            return new MembershipView(m.getTier(), active, m.getExpireAt(), m.isAutoRenew());
        }
    }

    /** 会员档位简介（内容由 TierCatalog 在 Java 侧维护，前端只渲染）。 */
    public record TierView(String tier, String name, String tagline, List<String> benefits,
                           String markdown) {
    }

    /** 权益对照表的一行（feature = 能力名，三列 = 各档位权益）。 */
    public record ComparisonRow(String feature, String free, String vip, String svip, String promax) {
    }

    /** One tier's AI Credits allowance (backend-owned; loaded by app-ts and the membership page). */
    public record AiQuotaPlanView(String tier, double priceYuan, long fiveHourTokens, long dailyTokens,
                                   long monthlyTokens, int codingPlanDailyTurns) {
    }

    /** Full catalog: per-tier allowances plus the reference price used for the yuan-value display. */
    public record AiQuotaPlanCatalog(double referencePricePerMTok, List<AiQuotaPlanView> plans,
                                     JsonNode policy, List<TierResourceQuotaView> resources) {
    }

    /** Per-tier cloud + sandbox quotas (V14; admin-editable). */
    public record TierResourceQuotaView(String tier, long cloudStorageBytes, long sandboxAcademicRun,
                                        long sandboxConcurrent, long sandboxCpuSeconds,
                                        long sandboxArtifactBytes, long sandboxWorkspaceBytes,
                                        long sandboxArtifactQuotaBytes, long sandboxArtifactTtlSeconds) {
    }

    public record MockConfirmRequest(
            @NotBlank @Size(max = 64) @Pattern(regexp = "^PO[A-Za-z0-9]{1,62}$",
                    message = "orderNo must match PO[A-Za-z0-9]{1,62}") String orderNo) {
    }

    // ---------- Internal endpoints (main app / operations) ----------

    public record InternalMembershipView(long uid, String tier, boolean active, LocalDateTime expireAt) {
    }

    public record GrantRequest(@Positive long uid,
                               @Min(1) @Max(3650) int durationDays,
                               @NotBlank @Size(max = 200) String reason,
                               @Size(max = 20) String tier,
                               /**
                                * 幂等键（可选）：同一 requestId 只生效一次。运营后台/网关重试/人工重放
                                * 必须复用同一个值；为空时按非幂等处理（仅用于内部手工调试）。
                                */
                               @Size(max = 64) String requestId) {
        /** 兼容旧调用方（无 requestId）：按非幂等处理。 */
        public GrantRequest(long uid, int durationDays, String reason, String tier) {
            this(uid, durationDays, reason, tier, null);
        }
    }

    /**
     * Operations refund (/internal/pay/orders/{orderNo}/refund, key-auth). maker-checker:
     * operator = maker on the first call (records a PENDING approval), operator = checker on the
     * confirm call (server-side enforced != maker). confirm=false is an explicit "still pending" probe.
     */
    public record RefundRequest(@NotBlank @Size(max = 200) String reason,
                                Boolean revokeMembership,
                                @Size(max = 64) String operator,
                                Boolean confirm) {
    }

    /** Reject a pending refund request (second person; must differ from the maker). */
    public record RejectRefundRequest(@NotBlank @Size(max = 64) String operator) {
    }

    /** 升级换购报价（同档补差价）：amountCents = 新 SKU 价 − 基准订单价。 */
    public record UpgradeQuote(String skuCode, String productTitle, String tier,
                               int durationDays, long amountCents,
                               long oldPriceCents, long newPriceCents, String newExpireAt) {
    }
    // ---------- Local test entry points (/test/pay/*, off by default + token double gate) ----------

    public record TestCreateOrderRequest(@Positive long uid, @NotBlank @Size(max = 50) String skuCode,
                                         @NotNull PayOrder.PayChannel channel) {
    }

    public record TestMockPayRequest(@Positive long uid,
                                     @NotBlank @Size(max = 64) @Pattern(regexp = "^PO[A-Za-z0-9]{1,62}$",
                                             message = "orderNo must match PO[A-Za-z0-9]{1,62}") String orderNo) {
    }

    /** High-concurrency simulation (server-side burst): PAY_SAME=pay the same order concurrently; CREATE_ORDERS=create orders concurrently. */
    public record BurstRequest(@NotBlank String mode,
                               @Min(1) @Max(500) int count,
                               @Positive long uid,
                               String skuCode,
                               String orderNo) {
    }
}
