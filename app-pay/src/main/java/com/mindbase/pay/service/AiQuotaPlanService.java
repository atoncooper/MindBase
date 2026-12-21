package com.mindbase.pay.service;

import com.baomidou.mybatisplus.core.conditions.query.LambdaQueryWrapper;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.mindbase.pay.common.TwoLevelCache;
import com.mindbase.pay.dto.PayDtos.AiQuotaPlanCatalog;
import com.mindbase.pay.dto.PayDtos.AiQuotaPlanView;
import com.mindbase.pay.dto.PayDtos.TierResourceQuotaView;
import com.mindbase.pay.mapper.PayAiQuotaPolicyMapper;
import com.mindbase.pay.mapper.PayAiQuotaPlanMapper;
import com.mindbase.pay.mapper.PayAiQuotaSettingMapper;
import com.mindbase.pay.mapper.PayTierResourceQuotaMapper;
import com.mindbase.pay.model.PayAiQuotaPolicy;
import com.mindbase.pay.model.PayAiQuotaPlan;
import com.mindbase.pay.model.PayAiQuotaSetting;
import com.mindbase.pay.model.PayProduct;
import com.mindbase.pay.model.PayTierResourceQuota;
import lombok.RequiredArgsConstructor;
import lombok.extern.slf4j.Slf4j;
import org.springframework.stereotype.Service;

import java.math.BigDecimal;
import java.time.Duration;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/**
 * DB-backed membership AI quota catalog (V13).
 *
 * <p>Membership tier allowances are product policy, not service configuration:
 * app-admin edits the rows directly in {@code pay_ai_quota_plan} /
 * {@code pay_ai_quota_setting}; this service serves them to app-ts (internal
 * face) and to the user membership page. Reads use the same 5s two-level cache
 * as the SKU catalog so a console edit becomes visible without a redeploy.
 */
@Service
@RequiredArgsConstructor
@Slf4j
public class AiQuotaPlanService {

    private static final String PLANS_CACHE_KEY = "pay:cache:v1:ai-quota-plans";
    private static final String SETTING_CACHE_KEY = "pay:cache:v1:ai-quota-setting";
    private static final String POLICY_CACHE_KEY = "pay:cache:v1:ai-quota-policy";
    private static final String RESOURCES_CACHE_KEY = "pay:cache:v1:tier-resource-quota";
    private static final Duration CACHE_TTL = Duration.ofSeconds(5);
    private static final BigDecimal DEFAULT_REFERENCE_PRICE = BigDecimal.TEN;
    private static final List<String> TIER_ORDER = List.of("FREE", "VIP", "SVIP", "PROMAX");
    private static final TypeReference<List<PayAiQuotaPlan>> PLAN_LIST_TYPE = new TypeReference<>() {
    };
    private static final TypeReference<PayAiQuotaSetting> SETTING_TYPE = new TypeReference<>() {
    };
    private static final TypeReference<PayAiQuotaPolicy> POLICY_TYPE = new TypeReference<>() {
    };
    private static final TypeReference<List<PayTierResourceQuota>> RESOURCE_LIST_TYPE = new TypeReference<>() {
    };

    private final PayAiQuotaPlanMapper planMapper;
    private final PayAiQuotaSettingMapper settingMapper;
    private final PayAiQuotaPolicyMapper policyMapper;
    private final PayTierResourceQuotaMapper resourceMapper;
    private final ProductService productService;
    private final TwoLevelCache cache;
    private final ObjectMapper objectMapper;

    /** All tier rows in display order (FREE -> PROMAX). */
    public List<PayAiQuotaPlan> listPlans() {
        List<PayAiQuotaPlan> cached = cache.get(PLANS_CACHE_KEY, PLAN_LIST_TYPE);
        if (cached != null) {
            return cached;
        }
        List<PayAiQuotaPlan> rows = planMapper.selectList(new LambdaQueryWrapper<>());
        List<PayAiQuotaPlan> ordered = new ArrayList<>(TIER_ORDER.size());
        for (String tier : TIER_ORDER) {
            for (PayAiQuotaPlan row : rows) {
                if (tier.equalsIgnoreCase(row.getTier())) {
                    ordered.add(row);
                    break;
                }
            }
        }
        // Unknown extra tiers (operator-inserted) still surface after the four known ones.
        for (PayAiQuotaPlan row : rows) {
            boolean seen = ordered.stream().anyMatch(p -> p.getTier().equalsIgnoreCase(row.getTier()));
            if (!seen) {
                ordered.add(row);
            }
        }
        List<PayAiQuotaPlan> immutable = List.copyOf(ordered);
        cache.put(PLANS_CACHE_KEY, immutable, CACHE_TTL);
        return immutable;
    }

    /** Reference price (yuan per million normalized tokens); defaults to 10 when unseeded. */
    public BigDecimal referencePricePerMTok() {
        PayAiQuotaSetting cached = cache.get(SETTING_CACHE_KEY, SETTING_TYPE);
        if (cached != null) {
            return validateReference(cached.getReferencePricePerMtok());
        }
        PayAiQuotaSetting row = settingMapper.selectById(1);
        if (row == null) {
            return DEFAULT_REFERENCE_PRICE;
        }
        cache.put(SETTING_CACHE_KEY, row, CACHE_TTL);
        return validateReference(row.getReferencePricePerMtok());
    }

    /** AI quota policy JSON (switch, windows, prices, weights, kind costs, degrade/cost rules). */
    public JsonNode policyNode() {
        PayAiQuotaPolicy cached = cache.get(POLICY_CACHE_KEY, POLICY_TYPE);
        if (cached == null) {
            cached = policyMapper.selectById(1);
            if (cached != null) {
                cache.put(POLICY_CACHE_KEY, cached, CACHE_TTL);
            }
        }
        String raw = cached == null ? null : cached.getPolicyJson();
        if (raw == null || raw.isBlank()) {
            return objectMapper.createObjectNode();
        }
        try {
            return objectMapper.readTree(raw);
        } catch (Exception e) {
            log.warn("[PAY] invalid ai quota policy JSON: {}", e.getMessage());
            return objectMapper.createObjectNode();
        }
    }

    /** Per-tier cloud + sandbox quotas (V14). */
    public List<TierResourceQuotaView> resources() {
        List<PayTierResourceQuota> cached = cache.get(RESOURCES_CACHE_KEY, RESOURCE_LIST_TYPE);
        if (cached == null) {
            List<PayTierResourceQuota> rows = resourceMapper.selectList(new LambdaQueryWrapper<>());
            List<PayTierResourceQuota> ordered = new ArrayList<>(TIER_ORDER.size());
            for (String tier : TIER_ORDER) {
                for (PayTierResourceQuota row : rows) {
                    if (tier.equalsIgnoreCase(row.getTier())) {
                        ordered.add(row);
                        break;
                    }
                }
            }
            cached = List.copyOf(ordered);
            cache.put(RESOURCES_CACHE_KEY, cached, CACHE_TTL);
        }
        return cached.stream()
                .map(row -> new TierResourceQuotaView(
                        row.getTier().toLowerCase(Locale.ROOT),
                        row.getCloudStorageBytes(),
                        row.getSandboxAcademicRun(),
                        row.getSandboxConcurrent(),
                        row.getSandboxCpuSeconds(),
                        row.getSandboxArtifactBytes(),
                        row.getSandboxWorkspaceBytes(),
                        row.getSandboxArtifactQuotaBytes(),
                        row.getSandboxArtifactTtlSeconds()))
                .toList();
    }

    /** App-ts + user-facing quota catalog: plans, policy and per-tier non-AI quotas. */
    public AiQuotaPlanCatalog catalog() {
        Map<String, PayProduct> monthly = monthlyProductsByTier();
        List<AiQuotaPlanView> views = listPlans().stream()
                .map(row -> new AiQuotaPlanView(
                        row.getTier().toLowerCase(Locale.ROOT),
                        priceYuan(row, monthly),
                        row.getFiveHourTokens(),
                        row.getDailyTokens(),
                        row.getMonthlyTokens(),
                        row.getCodingPlanDailyTurns()))
                .toList();
        return new AiQuotaPlanCatalog(referencePricePerMTok().doubleValue(), views, policyNode(), resources());
    }

    /** Monthly price (yuan) per tier, derived from the current authoritative SKU catalog. */
    private Map<String, PayProduct> monthlyProductsByTier() {
        Map<String, PayProduct> byTier = new HashMap<>();
        for (PayProduct product : productService.listActive()) {
            String tier = product.getTier() == null ? "" : product.getTier().toUpperCase(Locale.ROOT);
            if (tier.isEmpty() || "FREE".equals(tier)) {
                continue;
            }
            // Prefer the 30-day SKU; otherwise fall back to the cheapest monthly equivalent.
            PayProduct current = byTier.get(tier);
            if (current == null
                    || (product.getDurationDays() == 30 && current.getDurationDays() != 30)
                    || (product.getDurationDays() != 30 && current.getDurationDays() != 30
                        && monthlyEquivalentCents(product) < monthlyEquivalentCents(current))) {
                byTier.put(tier, product);
            }
        }
        return byTier;
    }

    private double priceYuan(PayAiQuotaPlan plan, Map<String, PayProduct> monthly) {
        if ("FREE".equalsIgnoreCase(plan.getTier())) {
            return 0;
        }
        PayProduct product = monthly.get(plan.getTier().toUpperCase(Locale.ROOT));
        if (product == null || product.getPriceCents() <= 0) {
            return 0;
        }
        return monthlyEquivalentCents(product) / 100.0;
    }

    private double monthlyEquivalentCents(PayProduct product) {
        int days = Math.max(1, product.getDurationDays());
        return product.getPriceCents() * 30.0 / days;
    }

    private BigDecimal validateReference(BigDecimal value) {
        if (value == null || value.signum() <= 0) {
            return DEFAULT_REFERENCE_PRICE;
        }
        return value;
    }
}
