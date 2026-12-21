package com.mindbase.pay.controller;

import com.mindbase.pay.common.ApiException;
import com.mindbase.pay.dto.PayDtos;
import com.mindbase.pay.model.PayMembership;
import com.mindbase.pay.model.PayMembershipEvent;
import com.mindbase.pay.model.PayOrder;
import com.mindbase.pay.model.PayRefundApproval;
import com.mindbase.pay.service.GrantService;
import com.mindbase.pay.service.MembershipService;
import com.mindbase.pay.service.RefundService;
import com.mindbase.pay.service.AiQuotaPlanService;
import jakarta.validation.Valid;
import jakarta.validation.constraints.Pattern;
import jakarta.validation.constraints.Size;
import lombok.RequiredArgsConstructor;
import lombok.extern.slf4j.Slf4j;
import org.springframework.validation.annotation.Validated;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

import java.util.List;

import static com.mindbase.pay.dto.PayDtos.GrantRequest;
import static com.mindbase.pay.dto.PayDtos.AiQuotaPlanCatalog;
import static com.mindbase.pay.dto.PayDtos.InternalMembershipView;
import static com.mindbase.pay.dto.PayDtos.MembershipView;
import static com.mindbase.pay.dto.PayDtos.OrderView;
import static com.mindbase.pay.dto.PayDtos.RefundRequest;
import static com.mindbase.pay.dto.PayDtos.RejectRefundRequest;

/**
 * Internal endpoints (/internal/pay/*), protected by APISIX key-auth. 网关侧已按 consumer 分权：
 * membership 读 = 共享 internal / pay-readonly；grant 与 refund = 仅 pay-ops（见 apisix.yaml）。
 * Callers: main app membership consumption, operations compensation, operations refund.
 */
@Slf4j
@Validated
@RestController
@RequestMapping("/internal/pay")
@RequiredArgsConstructor
public class PayInternalController {

    private final MembershipService membershipService;
    private final RefundService refundService;
    private final GrantService grantService;
    private final AiQuotaPlanService aiQuotaPlanService;

    /** A non-member returns active=false instead of 404, so the main app needs no null checks. */
    @GetMapping("/membership/{uid}")
    public InternalMembershipView membership(@PathVariable long uid) {
        return membershipService.findByUid(uid)
                .map(m -> new InternalMembershipView(uid, m.getTier(),
                        membershipService.isActive(m), m.getExpireAt()))
                .orElse(new InternalMembershipView(uid, null, false, null));
    }

    /**
     * AI Credits allowance per membership tier (V13, admin-editable). app-ts
     * loads this catalog (60s cache) instead of carrying tier budgets in its
     * own config; the same payload backs the membership page.
     */
    @GetMapping({"/ai-quota-plans", "/quota-catalog"})
    public AiQuotaPlanCatalog aiQuotaPlans() {
        return aiQuotaPlanService.catalog();
    }

    /** Operations compensation activation/extension: reason is required and recorded as an ADMIN_GRANT audit event. */
    @PostMapping("/grant")
    public MembershipView grant(@Valid @RequestBody GrantRequest req) {
        // tier optional: blank = keep existing/default; only VIP|SVIP|PROMAX accepted
        String tier = req.tier() == null || req.tier().isBlank() ? null : req.tier().trim().toUpperCase();
        if (tier != null && !"VIP".equals(tier) && !"SVIP".equals(tier) && !"PROMAX".equals(tier)) {
            // 400 contract error (previously an IllegalArgumentException was swallowed into a 500, polluting 5xx monitoring)
            throw ApiException.badRequest("INVALID_TIER", "tier must be VIP, SVIP or PROMAX");
        }
        // 幂等（requestId）+ 日额度原子熔断 + 会员扩展：同一事务，超限 429、重放不重复加天数
        log.info("[PAY] admin_grant uid={} days={} tier={} request_id={} reason={}",
                req.uid(), req.durationDays(), tier,
                com.mindbase.pay.common.LogSanitizer.safe(req.requestId(), 64),
                com.mindbase.pay.common.LogSanitizer.safe(req.reason(), 200));
        PayMembership membership = grantService.grant(req.uid(), req.durationDays(),
                req.reason(), tier, req.requestId());
        return MembershipView.from(membership, membershipService.isActive(membership));
    }

    /**
     * Operations refund (reverse flow) with maker-checker: require-approval=true（生产）时
     * 第一次调用只登记 PENDING 审批（operator=maker），必须由第二操作人（服务端强制 != maker）
     * 携 confirm=true 再次调用才执行渠道退款；审批留痕见 pay_refund_approval。
     * Idempotent -- a repeated call on an already refunded order returns immediately; an order
     * stuck in REFUNDING (crash/timeout) can be replayed to continue.
     */
    @PostMapping("/orders/{orderNo}/refund")
    public OrderView refund(@PathVariable @Pattern(regexp = "^PO[A-Za-z0-9]{1,62}$",
                                    message = "invalid orderNo") String orderNo,
                            @Valid @RequestBody RefundRequest req) {
        boolean revokeMembership = req.revokeMembership() == null || req.revokeMembership();
        boolean confirm = Boolean.TRUE.equals(req.confirm());
        log.info("[PAY] admin_refund order_no={} revoke_membership={} confirm={} operator={} reason={}",
                orderNo, revokeMembership, confirm,
                com.mindbase.pay.common.LogSanitizer.safe(req.operator()),
                com.mindbase.pay.common.LogSanitizer.safe(req.reason(), 200));
        PayOrder order = refundService.refundByOps(orderNo, req.reason(), revokeMembership,
                req.operator(), confirm);
        return OrderView.from(order);
    }

    /** Reject a pending refund request (second person; server-side enforced != maker). */
    @PostMapping("/orders/{orderNo}/refund/reject")
    public OrderView rejectRefund(@PathVariable @Pattern(regexp = "^PO[A-Za-z0-9]{1,62}$",
                                          message = "invalid orderNo") String orderNo,
                                  @Valid @RequestBody RejectRefundRequest req) {
        log.info("[PAY] admin_refund_reject order_no={} operator={}", orderNo,
                com.mindbase.pay.common.LogSanitizer.safe(req.operator()));
        PayOrder order = refundService.rejectRefundRequest(orderNo, req.operator());
        return OrderView.from(order);
    }

    /** Ops visibility over refund approvals (default: PENDING). */
    @GetMapping("/refund-requests")
    public List<PayRefundApproval> refundRequests(
            @RequestParam(value = "status", defaultValue = "PENDING") @Size(max = 20) String status) {
        return refundService.listRefundRequests(status);
    }
}
